// apps/worker/src/jobs/build.ts
// BullMQ job handler for the `build` queue.
// Orchestrates the full deployment lifecycle:
//   QUEUED → BUILDING → STARTING → TESTING → LIVE (or SUPERSEDED / FAILED)
// with a single AbortController wired to the `cancel:deploy:<id>` Redis pub/sub channel.

import type { Job } from 'bullmq';
import { UnrecoverableError } from 'bullmq';
import { Redis } from 'ioredis';
import {
  db,
  DeploymentNotFoundError,
  getDecryptedRepositoryEnvVars,
  getDeploymentWithRepo,
  getPullRequestStickyCommentState,
  parseEnvEncryptionKey,
  setPullRequestStickyCommentId,
  transitionDeploymentStatus,
  upsertTestRun,
  type DeploymentWithRepo,
} from '@reapd/db';
import {
  AbortError,
  createDockerClient,
  createPreviewContainer,
  forceRemoveContainer,
  isContainerRunning,
  listManagedImages,
  pollUntilHealthy,
  removeImage,
} from '@reapd/docker-client';
import type { BuildLogEndStatus, DeploymentStatus, ResolvedReapdConfig } from '@reapd/types';
import { cloneRepoAtSha } from '../builder/git-clone.js';
import { buildDockerImage } from '../builder/image-builder.js';
import { loadRepoReapdConfig } from '../builder/reapd-config.js';
import { getInstallationToken } from '../github/auth.js';
import { upsertPrComment } from '../github/pr-comment.js';
import { assertIsolationVerified } from '../isolation-gate.js';
import {
  createLogSink,
  type LogSink,
  normalizeDynamicSecrets,
  redactSecrets,
} from '../logs/log-sink.js';
import {
  buildDurationSeconds,
  deploymentsTotal,
  smokeResultsTotal,
} from '../metrics.js';
import {
  runPlaywrightSmokeCheck,
  shouldFailSmoke,
  type SmokeTestRunSummary,
} from '../smoke/smoke-runner.js';

export interface BuildJobPayload {
  deploymentId: string;
  /** Optional override for local smoke tests; defaults to https://github.com/<owner>/<name>.git */
  repoUrl?: string;
  /** Optional subdirectory inside the repo containing the Dockerfile */
  subpath?: string;
}

const docker = createDockerClient();
const activeBuildControllers = new Map<string, AbortController>();

/**
 * Aborts all currently running build jobs in this worker process (e.g. on SIGTERM / SIGINT).
 * Passes `'worker_shutdown'` as the abort reason so the job catch block marks the deployment
 * `FAILED` rather than `SUPERSEDED`.
 */
export function abortAllActiveBuilds(): void {
  for (const [deploymentId, ac] of activeBuildControllers.entries()) {
    console.log(`🛑 Aborting active build ${deploymentId} due to worker shutdown`);
    ac.abort('worker_shutdown');
  }
}

/**
 * Extracts the generation number from an image tag like `reapd-pr-104:g2-a1b2c3d`.
 * Returns `null` if the tag does not carry a generation prefix.
 */
export function parseGenerationFromTag(repoTag: string): number | null {
  const match = /:g(\d+)-[0-9a-f]+$/i.exec(repoTag);
  return match?.[1] ? Number(match[1]) : null;
}

/**
 * Builds a fresh, sanitized `Error` for rethrowing to BullMQ / worker event listeners
 * without leaking the original error's unredacted message, stack frames, or `cause`.
 */
export function createSanitizedBuildError(
  err: unknown,
  secretValues: readonly string[] = [],
): { reason: string; error: Error } {
  const rawReason = err instanceof Error ? err.message : String(err);
  const reason = redactSecrets(rawReason, secretValues).slice(0, 512);
  const error = new Error(reason);
  error.name = 'BuildJobError';
  error.stack = `BuildJobError: ${reason}`;
  return { reason, error };
}

export interface BuildIsolationPolicy {
  loadRepoEnvVars: boolean;
  requireIsolatedBuildkit: boolean;
  allowAutobuild: boolean;
  cacheNamespace: string;
  fetchRef?: string;
}

/**
 * Computes build-time isolation settings for a deployment.
 * External fork PR builds never receive repository env vars, never invoke Nixpacks autobuild,
 * always require an isolated BuildKit daemon (`REAPD_BUILDKIT_HOST`), fetch via
 * `refs/pull/<n>/head`, and use a per-PR BuildKit cache namespace so a fork cannot poison
 * the shared repository cache.
 */
export function resolveBuildIsolationPolicy(params: {
  owner: string;
  name: string;
  prNumber: number;
  isFork: boolean;
}): BuildIsolationPolicy {
  if (params.isFork) {
    return {
      loadRepoEnvVars: false,
      requireIsolatedBuildkit: true,
      allowAutobuild: false,
      cacheNamespace: `${params.owner}/${params.name}/pr-${params.prNumber}`,
      fetchRef: `refs/pull/${params.prNumber}/head`,
    };
  }
  return {
    loadRepoEnvVars: true,
    requireIsolatedBuildkit: false,
    allowAutobuild: true,
    cacheNamespace: `${params.owner}/${params.name}`,
  };
}

function toBuildLogEndStatus(status: DeploymentStatus): BuildLogEndStatus {
  if (status === 'LIVE' || status === 'SUPERSEDED') return status;
  return 'FAILED';
}

async function bestEffortPostStickyPrComment(params: {
  deployment: DeploymentWithRepo;
  status: 'LIVE' | 'FAILED';
  previewUrl?: string;
  testedPath?: string;
  buildDurationMs: number | null;
  smokeResult: SmokeTestRunSummary | null;
  failureReason?: string | null;
  secretValues?: readonly string[];
  signal: AbortSignal;
}): Promise<void> {
  const {
    deployment,
    status,
    previewUrl,
    testedPath,
    buildDurationMs,
    smokeResult,
    failureReason,
    secretValues,
    signal,
  } = params;
  try {
    const res = await upsertPrComment({
      deploymentId: deployment.id,
      pullRequestId: deployment.pullRequestId,
      prNumber: deployment.prNumber,
      owner: deployment.owner,
      repo: deployment.name,
      installationId: deployment.installationId,
      commitSha: deployment.commitSha,
      generation: deployment.generation,
      status,
      previewUrl: (previewUrl ?? deployment.previewUrl).replace(/\/+$/, '') || deployment.previewUrl,
      buildDurationMs,
      ...(failureReason ? { failureReason } : {}),
      smoke: smokeResult
        ? {
            ...smokeResult,
            ...(testedPath ? { testedPath } : {}),
          }
        : null,
      getStickyState: (prId) => getPullRequestStickyCommentState(db, prId),
      setStickyCommentId: (prId, commentId, gen) =>
        setPullRequestStickyCommentId(db, prId, commentId, gen),
      signal,
    });
    if (res.action === 'created' || res.action === 'updated') {
      console.log(
        `💬 Sticky PR comment ${res.action} on PR #${deployment.prNumber} (comment_id=${res.commentId})`,
      );
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(
      `⚠️  Failed to upsert sticky PR comment for deployment ${deployment.id} (PR #${deployment.prNumber}): ${redactSecrets(msg, secretValues)}`,
    );
  }
}

export async function buildJobHandler(job: Job<BuildJobPayload>): Promise<void> {
  const redisUrl = process.env['REDIS_URL'];
  if (!redisUrl) {
    throw new UnrecoverableError('REDIS_URL is not set — run `npm run env:init`');
  }
  const { deploymentId } = job.data;
  const ac = new AbortController();
  activeBuildControllers.set(deploymentId, ac);
  const sub = new Redis(redisUrl);
  let sink: LogSink | null = null;
  let finalBuildStatus: BuildLogEndStatus = 'FAILED';
  let deployment: DeploymentWithRepo | null = null;
  let buildDurationMs: number | null = null;
  let smokeResult: SmokeTestRunSummary | null = null;
  let publishedPreviewUrl: string | undefined;
  let configuredSmokePath: string | undefined;
  let secretValues: string[] = [];

  try {
    // ── Subscribe to cancel channel BEFORE reading state or starting work ────
    // Attach listener prior to `subscribe` so a message arriving in the same
    // socket read as the subscribe confirmation is never missed.
    sub.on('message', () => {
      console.log(`🛑 Cancel signal received for deployment ${deploymentId}`);
      ac.abort();
    });
    await sub.subscribe(`cancel:deploy:${deploymentId}`);

    deployment = await getDeploymentWithRepo(db, deploymentId);
    if (!deployment) {
      throw new UnrecoverableError(`Deployment not found: ${deploymentId}`);
    }

    const { subdomain, previewUrl, commitSha, generation, owner, name, installationId } =
      deployment;
    const basePreviewUrl = previewUrl.replace(/\/+$/, '');
    const shortSha = commitSha.slice(0, 7);
    // Include generation in the image tag so two generations building the same SHA
    // never delete each other's image tag during cleanup.
    const imageTag = `reapd-${subdomain}:g${generation}-${shortSha}`;
    const containerName = `reapd-${subdomain}`;

    const envOverride =
      process.env['NODE_ENV'] !== 'production'
        ? process.env['REAPD_REPO_URL_OVERRIDE']
        : undefined;
    const repoUrl =
      job.data.repoUrl ?? envOverride ?? `https://github.com/${owner}/${name}.git`;

    // ── Phase 1: QUEUED → BUILDING ───────────────────────────────────────────
    // Note: if a worker process crashes mid-build and BullMQ re-runs a stalled job,
    // `BUILDING → BUILDING` is rejected by `assertValidTransition` and the deployment
    // transitions cleanly to `FAILED` (Phase 4 reconciler cleans up any leftovers).
    const buildTrans = await transitionDeploymentStatus(db, {
      deploymentId,
      toStatus: 'BUILDING',
    });
    if (!buildTrans.transitioned) {
      console.log(`⏭️  Deployment ${deploymentId} already ${buildTrans.finalStatus} — skipping build`);
      return;
    }

    // Initialize log sink ONLY after QUEUED → BUILDING succeeds so early-return jobs
    // on already-terminal deployments never create an empty stream key in Redis.
    // `createLogSink` falls back to a no-op sink with a warning if Redis config is missing/invalid.
    sink = createLogSink({ deploymentId, redisUrl });
    sink.write(
      'system',
      'stdout',
      `[reapd] Deployment ${deploymentId} (gen ${generation}, commit ${shortSha}) -> BUILDING`,
    );

    // Defense-in-depth: fail closed if a job was already in flight when host firewall isolation dropped.
    assertIsolationVerified();

    const buildPolicy = resolveBuildIsolationPolicy({
      owner,
      name,
      prNumber: deployment.prNumber,
      isFork: deployment.isFork,
    });

    const repoEnvVars = buildPolicy.loadRepoEnvVars
      ? await getDecryptedRepositoryEnvVars(db, {
          repoId: deployment.repoId,
          resolveEncryptionKey: () => parseEnvEncryptionKey(process.env['REAPD_ENV_ENCRYPTION_KEY']),
        })
      : [];
    secretValues = normalizeDynamicSecrets(repoEnvVars.map((v) => v.value));
    if (secretValues.length > 0) {
      sink.addSecrets(secretValues);
    }

    const buildArgs: Record<string, string> = {};
    const containerEnv: Record<string, string> = {};
    for (const item of repoEnvVars) {
      containerEnv[item.key] = item.value;
      if (item.isBuildArg) {
        buildArgs[item.key] = item.value;
      }
    }
    // Platform metadata is applied last (and REAPD_* keys are reserved against user overrides)
    Object.assign(containerEnv, {
      REAPD_PREVIEW: 'true',
      REAPD_DEPLOYMENT_ID: deploymentId,
      REAPD_PR_NUMBER: String(deployment.prNumber),
      REAPD_COMMIT_SHA: commitSha,
      REAPD_SUBDOMAIN: subdomain,
      REAPD_PREVIEW_URL: basePreviewUrl,
    });

    if (deployment.isFork) {
      sink.write(
        'system',
        'stdout',
        `[reapd] Fork PR #${deployment.prNumber} build: repository env vars withheld; using isolated cache namespace (${buildPolicy.cacheNamespace})`,
      );
    } else if (repoEnvVars.length > 0) {
      const buildArgCount = Object.keys(buildArgs).length;
      sink.write(
        'system',
        'stdout',
        `[reapd] Loaded ${repoEnvVars.length} repository env var(s) (${buildArgCount} build arg(s))`,
      );
    }

    const authToken = repoUrl.startsWith('https://github.com/')
      ? await getInstallationToken({
          installationId,
          repoName: name,
          signal: ac.signal,
        })
      : undefined;

    sink.write('system', 'stdout', `[reapd] Cloning ${owner}/${name}@${shortSha}...`);
    const cloned = await cloneRepoAtSha({
      repoUrl,
      commitSha,
      ...(buildPolicy.fetchRef ? { fetchRef: buildPolicy.fetchRef } : {}),
      deploymentId,
      ...(authToken ? { authToken } : {}),
      signal: ac.signal,
      onLog: (stream, line) => {
        console.log(`[git:${subdomain}] ${redactSecrets(line, secretValues)}`);
        sink?.write('git', stream, line);
      },
    });

    let repoConfig!: ResolvedReapdConfig;
    try {
      const loadedConfig = await loadRepoReapdConfig(cloned.workDir);
      repoConfig = loadedConfig.config;
      configuredSmokePath = repoConfig.smokePath;
      publishedPreviewUrl =
        repoConfig.smokePath === '/'
          ? basePreviewUrl
          : `${basePreviewUrl}${repoConfig.smokePath}`;
      if (loadedConfig.found) {
        sink.write(
          'system',
          'stdout',
          `[reapd] Loaded reapd.json (context=${repoConfig.context}, dockerfile=${repoConfig.dockerfile ?? 'Dockerfile'}, port=${repoConfig.port}, health=${repoConfig.healthPath}, memory=${Math.round(repoConfig.memoryBytes / (1024 * 1024))}MB)`,
        );
      }
      for (const clamped of loadedConfig.clampedFields) {
        sink.write('system', 'stderr', `[reapd] Clamped reapd.json ${clamped} to host ceiling`);
      }

      const effectiveSubpath =
        job.data.subpath ?? (repoConfig.context !== '.' ? repoConfig.context : undefined);
      const effectiveDockerfile = job.data.subpath ? undefined : repoConfig.dockerfile;
      // Ensure runtime container PORT always matches Traefik's loadbalancer.server.port
      containerEnv['PORT'] = String(repoConfig.port);

      const buildStartMs = Date.now();
      let buildResultLabel: 'succeeded' | 'failed' | 'aborted' = 'failed';
      try {
        sink.write('system', 'stdout', `[reapd] Building image ${imageTag} with BuildKit...`);
        const built = await buildDockerImage({
          contextDir: cloned.workDir,
          ...(effectiveSubpath ? { subpath: effectiveSubpath } : {}),
          ...(effectiveDockerfile ? { dockerfile: effectiveDockerfile } : {}),
          port: repoConfig.port,
          buildTimeoutMs: repoConfig.buildTimeoutMs,
          cacheNamespace: buildPolicy.cacheNamespace,
          requireIsolatedBuildkit: buildPolicy.requireIsolatedBuildkit,
          allowAutobuild: buildPolicy.allowAutobuild,
          ...(Object.keys(buildArgs).length > 0 ? { buildArgs } : {}),
          ...(secretValues.length > 0 ? { secretValues } : {}),
          imageTag,
          deploymentId,
          subdomain,
          signal: ac.signal,
          onLog: (stream, line) => {
            console.log(`[build:${subdomain}] ${redactSecrets(line, secretValues)}`);
            sink?.write('build', stream, line);
          },
        });
        buildDurationMs = built.buildDurationMs;
        buildResultLabel = 'succeeded';
        sink.write('system', 'stdout', `[reapd] Image ${imageTag} built in ${buildDurationMs}ms`);
      } catch (buildErr) {
        if (ac.signal.aborted || buildErr instanceof AbortError) {
          buildResultLabel = 'aborted';
        }
        throw buildErr;
      } finally {
        const measuredMs =
          buildResultLabel === 'succeeded' && buildDurationMs !== null
            ? buildDurationMs
            : Date.now() - buildStartMs;
        buildDurationSeconds.observe({ result: buildResultLabel }, Math.max(0, measuredMs / 1000));
      }
    } finally {
      await cloned.cleanup().catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`⚠️  Failed to remove temp clone dir: ${msg}`);
      });
    }

    // ── Phase 2: BUILDING → STARTING ─────────────────────────────────────────
    if (ac.signal.aborted) {
      await removeImage(docker, imageTag).catch(() => {});
      throw new AbortError('Deployment superseded before container start');
    }

    // Check host firewall isolation BEFORE recording STARTING or destructively replacing
    // an existing LIVE preview container/image from a prior generation on the same PR.
    try {
      assertIsolationVerified();
    } catch (isoErr) {
      await removeImage(docker, imageTag).catch(() => {});
      throw isoErr;
    }

    const startTrans = await transitionDeploymentStatus(db, {
      deploymentId,
      toStatus: 'STARTING',
      imageTag,
      buildDurationMs,
      ...(repoConfig.smokePath !== '/'
        ? { reason: `Preview path: ${repoConfig.smokePath}` }
        : {}),
    });
    if (!startTrans.transitioned) {
      await removeImage(docker, imageTag).catch(() => {});
      finalBuildStatus = toBuildLogEndStatus(startTrans.finalStatus);
      sink.write('system', 'stderr', `[reapd] Transition to STARTING fenced (${startTrans.finalStatus})`);
      await sink.flush();
      return;
    }

    sink.write('system', 'stdout', `[reapd] Starting preview container ${containerName}...`);

    if (ac.signal.aborted) {
      await removeImage(docker, imageTag).catch(() => {});
      throw new AbortError('Deployment superseded after STARTING transition');
    }

    // Replace any previous container on the same PR subdomain and prune only OLDER
    // generation images (never delete a newer generation's image if running concurrently).
    // Check abort signal before touching Docker so an aborted Gen N worker never removes
    // a container just started by Gen N+1.
    const oldImages = await listManagedImages(docker, { subdomain });
    if (ac.signal.aborted) {
      await removeImage(docker, imageTag).catch(() => {});
      throw new AbortError('Deployment superseded before removing previous container');
    }
    await forceRemoveContainer(docker, containerName);
    for (const img of oldImages) {
      const imgGen = parseGenerationFromTag(img.repoTag);
      if (imgGen !== null && imgGen < generation) {
        await removeImage(docker, img.repoTag).catch(() => {});
      }
    }

    if (ac.signal.aborted) {
      await removeImage(docker, imageTag).catch(() => {});
      throw new AbortError('Deployment superseded before creating preview container');
    }

    try {
      assertIsolationVerified();
    } catch (isoErr) {
      await removeImage(docker, imageTag).catch(() => {});
      throw isoErr;
    }

    const container = await createPreviewContainer(docker, {
      deploymentId,
      imageTag,
      subdomain,
      appPort: repoConfig.port,
      memoryBytes: repoConfig.memoryBytes,
      nanoCpus: repoConfig.nanoCpus,
      pidsLimit: repoConfig.pidsLimit,
      env: containerEnv,
    });

    const healthUrl = `${basePreviewUrl}${repoConfig.healthPath}`;
    sink.write('system', 'stdout', `[reapd] Probing health endpoint ${healthUrl}...`);
    try {
      await pollUntilHealthy(healthUrl, ac.signal, {
        maxWaitMs: repoConfig.healthTimeoutMs,
        verifyTarget: () => isContainerRunning(docker, container.id, container.name),
      });
    } catch (err) {
      // Remove by unique `container.id` (never `container.name`) so an aborting
      // worker can never destroy a newer generation's container on the same PR.
      await forceRemoveContainer(docker, container.id).catch(() => {});
      throw err;
    }
    sink.write('system', 'stdout', `[reapd] Health check passed for ${healthUrl}`);

    // ── Phase 3: STARTING → TESTING (Playwright smoke runner) ────────────────
    const testTrans = await transitionDeploymentStatus(db, {
      deploymentId,
      toStatus: 'TESTING',
      containerId: container.id,
      reason: `Smoke check path: ${repoConfig.smokePath}`,
    });
    if (!testTrans.transitioned) {
      await forceRemoveContainer(docker, container.id).catch(() => {});
      finalBuildStatus = toBuildLogEndStatus(testTrans.finalStatus);
      sink.write('system', 'stderr', `[reapd] Transition to TESTING fenced (${testTrans.finalStatus})`);
      await sink.flush();
      return;
    }

    const smokeTargetUrl = publishedPreviewUrl ?? basePreviewUrl;

    try {
      smokeResult = await runPlaywrightSmokeCheck({
        previewUrl: smokeTargetUrl,
        signal: ac.signal,
        ...(secretValues.length > 0 ? { extraSecrets: secretValues } : {}),
        onLog: (stream, line) => {
          console.log(`[smoke:${subdomain}] ${redactSecrets(line, secretValues)}`);
          sink?.write('system', stream, line);
        },
      });
    } catch (err) {
      await forceRemoveContainer(docker, container.id).catch(() => {});
      throw err;
    }

    await upsertTestRun(db, {
      deploymentId,
      status: smokeResult.status,
      durationMs: smokeResult.durationMs,
      consoleErrorCount: smokeResult.consoleErrorCount,
      failureMessage: smokeResult.failureMessage,
    }).catch((dbErr: unknown) => {
      console.warn(`⚠️  Failed to record test_run for ${deploymentId}:`, dbErr);
    });

    smokeResultsTotal.inc({ result: smokeResult.status });

    if (shouldFailSmoke(smokeResult.status)) {
      await forceRemoveContainer(docker, container.id).catch(() => {});
      throw new Error(
        smokeResult.failureMessage ?? `Playwright smoke check ${smokeResult.status}`,
      );
    }

    // ── Phase 4: TESTING → LIVE ──────────────────────────────────────────────
    // Flush all pending log lines BEFORE committing `LIVE` in Postgres so when the worker
    // itself commits `LIVE`, all build output is already in Redis (`end:LIVE` follows
    // immediately in `finally`).
    await sink.flush();

    const liveTrans = await transitionDeploymentStatus(db, {
      deploymentId,
      toStatus: 'LIVE',
    });
    if (!liveTrans.transitioned) {
      await forceRemoveContainer(docker, container.id).catch(() => {});
      finalBuildStatus = toBuildLogEndStatus(liveTrans.finalStatus);
      sink.write('system', 'stderr', `[reapd] Transition to LIVE fenced (${liveTrans.finalStatus})`);
      await sink.flush();
      return;
    }

    // Increment immediately after `liveTrans.transitioned === true` is confirmed, and guard
    // post-LIVE log sealing so no error after commit can enter the catch block.
    deploymentsTotal.inc({ status: 'LIVE' });
    finalBuildStatus = 'LIVE';
    sink.write('system', 'stdout', `[reapd] Preview LIVE at ${smokeTargetUrl}`);
    await sink.end('LIVE').catch(() => {});
    console.log(`🟢 LIVE: ${smokeTargetUrl} (deployment ${deploymentId})`);

    // Post sticky PR comment AFTER sealing `end:LIVE` in Redis so GitHub API latency
    // never keeps the dashboard SSE log stream open in "Live tailing" state.
    await bestEffortPostStickyPrComment({
      deployment,
      status: 'LIVE',
      previewUrl: smokeTargetUrl,
      testedPath: repoConfig.smokePath,
      buildDurationMs,
      smokeResult,
      ...(secretValues.length > 0 ? { secretValues } : {}),
      signal: ac.signal,
    });
  } catch (err) {
    if (err instanceof AbortError || (err instanceof Error && err.name === 'AbortError')) {
      const isShutdown = ac.signal.reason === 'worker_shutdown';
      const targetStatus: BuildLogEndStatus = isShutdown ? 'FAILED' : 'SUPERSEDED';
      const abortReason = isShutdown
        ? 'Build aborted due to worker shutdown'
        : 'Aborted via cancel signal';

      finalBuildStatus = targetStatus;
      if (sink) {
        sink.write('system', 'stderr', `[reapd] ${abortReason} -> ${targetStatus}`);
        await sink.flush();
      }

      const abortTrans = await transitionDeploymentStatus(db, {
        deploymentId,
        toStatus: targetStatus,
        reason: abortReason,
      }).catch((dbErr: unknown) => {
        console.warn(`⚠️  Failed to record ${targetStatus} status for ${deploymentId}:`, dbErr);
        return null;
      });
      if (abortTrans?.transitioned) {
        deploymentsTotal.inc({ status: targetStatus });
      }
      return;
    }

    if (err instanceof DeploymentNotFoundError || err instanceof UnrecoverableError) {
      throw err;
    }

    const { reason, error: sanitizedErr } = createSanitizedBuildError(err, secretValues);
    finalBuildStatus = 'FAILED';
    if (sink) {
      sink.write('system', 'stderr', `[reapd] Build failed: ${reason}`);
      await sink.flush();
    }

    const failTrans = await transitionDeploymentStatus(db, {
      deploymentId,
      toStatus: 'FAILED',
      reason,
    }).catch((dbErr: unknown) => {
      console.warn(`⚠️  Failed to record FAILED status for ${deploymentId}:`, dbErr);
      return null;
    });

    if (failTrans) {
      finalBuildStatus = toBuildLogEndStatus(failTrans.finalStatus);
      if (failTrans.transitioned) {
        deploymentsTotal.inc({ status: finalBuildStatus });
      }
    }

    // Seal the build log stream AFTER committing the DB status and BEFORE calling GitHub
    // (`sink.end()` is idempotent via its internal `ended` flag, so the `finally` call is a no-op).
    if (sink) {
      await sink.end(finalBuildStatus);
    }

    if (deployment && failTrans?.finalStatus === 'FAILED') {
      await bestEffortPostStickyPrComment({
        deployment,
        status: 'FAILED',
        ...(publishedPreviewUrl ? { previewUrl: publishedPreviewUrl } : {}),
        ...(configuredSmokePath ? { testedPath: configuredSmokePath } : {}),
        buildDurationMs,
        smokeResult,
        failureReason: reason,
        ...(secretValues.length > 0 ? { secretValues } : {}),
        signal: ac.signal,
      });
    }

    throw sanitizedErr;
  } finally {
    if (sink) {
      await sink.end(finalBuildStatus);
    }
    activeBuildControllers.delete(deploymentId);
    await sub.unsubscribe().catch(() => {});
    await sub.quit().catch(() => {});
  }
}
