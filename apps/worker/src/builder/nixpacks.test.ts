// apps/worker/src/builder/nixpacks.test.ts
import assert from 'node:assert/strict';
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildMinimalNixpacksEnv,
  extractSafePlanBuildArgs,
  generateNixpacksBuild,
  parseEnableAutobuild,
  patchGeneratedNixpacksDockerfile,
  stageNixpacksDirSafely,
} from './nixpacks.js';
import { execFileSync } from 'node:child_process';
import { runProcess, type RunProcessOptions } from './run-process.js';

void test('parseEnableAutobuild defaults to false and fails closed on invalid operator values', () => {
  const prev = process.env['REAPD_ENABLE_AUTOBUILD'];
  delete process.env['REAPD_ENABLE_AUTOBUILD'];
  try {
    assert.equal(parseEnableAutobuild(undefined), false);
    assert.equal(parseEnableAutobuild(''), false);
    assert.equal(parseEnableAutobuild('false'), false);
    assert.equal(parseEnableAutobuild('0'), false);
    assert.equal(parseEnableAutobuild('  FALSE '), false);
    assert.equal(parseEnableAutobuild('true'), true);
    assert.equal(parseEnableAutobuild('TRUE'), true);
    assert.equal(parseEnableAutobuild('1'), true);

    for (const invalid of ['yes', 'on', 'enabled', 'treu']) {
      assert.throws(
        () => parseEnableAutobuild(invalid),
        /Invalid REAPD_ENABLE_AUTOBUILD/,
      );
    }
  } finally {
    if (prev !== undefined) process.env['REAPD_ENABLE_AUTOBUILD'] = prev;
  }
});

void test('buildMinimalNixpacksEnv exposes only PATH, HOME, TMPDIR, NO_COLOR and omits all secrets', () => {
  const env = buildMinimalNixpacksEnv('/tmp/nixpacks-work', {
    PATH: '/usr/local/bin:/usr/bin',
    GITHUB_PRIVATE_KEY: '-----BEGIN RSA PRIVATE KEY-----',
    DATABASE_URL: 'postgres://reapd:secret@postgres/reapd',
    REDIS_URL: 'redis://:secret@redis:6379',
    REAPD_ENV_ENCRYPTION_KEY: '0'.repeat(64),
    DOCKER_HOST: 'tcp://socket-proxy:2375',
    CUSTOM_REPO_SECRET: 'supersecret123',
  });

  assert.deepEqual(env, {
    PATH: '/usr/local/bin:/usr/bin',
    HOME: '/tmp/nixpacks-work',
    TMPDIR: '/tmp/nixpacks-work',
    NO_COLOR: '1',
  });
});

void test('extractSafePlanBuildArgs keeps safe Nixpacks variables, omits PORT, and rejects reserved keys', () => {
  const safe = extractSafePlanBuildArgs(
    JSON.stringify({
      variables: {
        CI: 'true',
        CGO_ENABLED: '0',
        NPM_CONFIG_PRODUCTION: 'false',
        PORT: '9999',
      },
    }),
  );
  assert.deepEqual(safe, {
    CI: 'true',
    CGO_ENABLED: '0',
    NPM_CONFIG_PRODUCTION: 'false',
  });

  for (const reserved of ['BUILDKIT_SYNTAX', 'BUILDKIT_CACHE_MOUNT_NS', 'DOCKER_HOST', 'REAPD_ADMIN_TOKEN', 'LD_PRELOAD']) {
    assert.throws(
      () => extractSafePlanBuildArgs(JSON.stringify({ variables: { [reserved]: 'evil' } })),
      /invalid or reserved build variable/,
    );
  }

  assert.throws(() => extractSafePlanBuildArgs('{not json'), /invalid JSON/);
});

void test('patchGeneratedNixpacksDockerfile injects extra ARGs after first FROM and ENV PORT in final stage', () => {
  const multiStageGo = [
    'FROM ghcr.io/railwayapp/nixpacks:ubuntu-1745885067',
    'WORKDIR /app/',
    'ARG CGO_ENABLED PORT',
    'ENV CGO_ENABLED=$CGO_ENABLED PORT=$PORT',
    'RUN go build -o out',
    '',
    'FROM ubuntu:noble',
    'WORKDIR /app/',
    'COPY --from=0 /app/ /app/',
    'CMD ["./out"]',
    '',
  ].join('\n');

  const patched = patchGeneratedNixpacksDockerfile(multiStageGo, {
    port: 8081,
    extraBuildArgKeys: ['NEXT_PUBLIC_API_URL', 'CGO_ENABLED'],
  });

  const lines = patched.trimEnd().split('\n');
  // Extra ARG injected right after first FROM (CGO_ENABLED not duplicated)
  assert.equal(lines[0], 'FROM ghcr.io/railwayapp/nixpacks:ubuntu-1745885067');
  assert.equal(lines[1], 'ARG NEXT_PUBLIC_API_URL');
  assert.equal(lines.filter((l) => l === 'ARG CGO_ENABLED').length, 0);

  // Final stage (after `FROM ubuntu:noble`) contains `ENV PORT=8081`
  const lastFromIdx = lines.lastIndexOf('FROM ubuntu:noble');
  const envPortIdx = lines.lastIndexOf('ENV PORT=8081');
  assert.ok(lastFromIdx > 0 && envPortIdx > lastFromIdx, `Expected ENV PORT=8081 after final FROM:\n${patched}`);

  assert.throws(
    () => patchGeneratedNixpacksDockerfile(multiStageGo, { port: 8081, extraBuildArgKeys: ['BUILDKIT_SYNTAX'] }),
    /Invalid or reserved build argument key/,
  );
});

void test('stageNixpacksDirSafely refuses pre-existing .nixpacks (including dangling symlinks), rejects output symlinks, and skips build.sh', async () => {
  const work = await mkdtemp(join(tmpdir(), 'reapd-nixpacks-stage-'));
  try {
    const repo = join(work, 'repo');
    const src = join(work, 'out', '.nixpacks');
    await mkdir(repo, { recursive: true });
    await mkdir(src, { recursive: true });
    await writeFile(join(src, 'Dockerfile'), 'FROM scratch\nENV PORT=3000\n');
    await writeFile(join(src, 'nixpkgs-abc.nix'), '{ }\n');
    await writeFile(join(src, 'build.sh'), '#!/bin/sh\necho bad\n');

    const resolvedRepo = await realpath(repo);

    // Pre-existing dangling symlink at repo/.nixpacks must fail closed
    await symlink('/etc/nonexistent-escape-target', join(repo, '.nixpacks'));
    await assert.rejects(
      () => stageNixpacksDirSafely({ srcNixpacksDir: src, targetDir: resolvedRepo, resolvedRepoRoot: resolvedRepo }),
      /already contains a "\.nixpacks" path/,
    );
    await rm(join(repo, '.nixpacks'), { force: true });

    // Symlink inside Nixpacks output must fail closed
    await symlink('/etc/hosts', join(src, 'evil-link'));
    await assert.rejects(
      () => stageNixpacksDirSafely({ srcNixpacksDir: src, targetDir: resolvedRepo, resolvedRepoRoot: resolvedRepo }),
      /Refusing to stage symlink/,
    );
    await rm(join(src, 'evil-link'), { force: true });
    await rm(join(repo, '.nixpacks'), { recursive: true, force: true });

    // Clean staging copies Dockerfile + nixpkgs-*.nix and omits build.sh
    const stagedDf = await stageNixpacksDirSafely({
      srcNixpacksDir: src,
      targetDir: resolvedRepo,
      resolvedRepoRoot: resolvedRepo,
    });
    assert.equal(stagedDf, join(resolvedRepo, '.nixpacks', 'Dockerfile'));
    await access(join(resolvedRepo, '.nixpacks', 'nixpkgs-abc.nix'));
    await assert.rejects(() => access(join(resolvedRepo, '.nixpacks', 'build.sh')));
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

void test('generateNixpacksBuild invokes nixpacks with inheritEnv=false, patches Dockerfile, stages safely, and cleans up', async () => {
  const repoDir = await mkdtemp(join(tmpdir(), 'reapd-nixpacks-gen-'));
  const resolvedRepo = await realpath(repoDir);
  const invocations: RunProcessOptions[] = [];

  try {
    const res = await generateNixpacksBuild({
      targetDir: resolvedRepo,
      resolvedRepoRoot: resolvedRepo,
      port: 4100,
      extraBuildArgKeys: ['NEXT_PUBLIC_APP_NAME'],
      signal: new AbortController().signal,
      runProcessImpl: async (opts) => {
        invocations.push(opts);
        if (opts.args[0] === 'plan') {
          opts.onLog?.(
            'stdout',
            JSON.stringify({
              variables: { CI: 'true', NODE_ENV: 'production', NPM_CONFIG_PRODUCTION: 'false', PORT: '4100' },
            }),
          );
          return;
        }
        if (opts.args[0] === 'build') {
          const outIdx = opts.args.indexOf('--out');
          const outDir = opts.args[outIdx + 1]!;
          await mkdir(join(outDir, '.nixpacks'), { recursive: true });
          await writeFile(
            join(outDir, '.nixpacks', 'Dockerfile'),
            'FROM ghcr.io/railwayapp/nixpacks:ubuntu-1\nARG PORT\nCMD ["npm start"]\n',
          );
          await writeFile(join(outDir, '.nixpacks', 'nixpkgs-1.nix'), '{ }\n');
          await writeFile(join(outDir, '.nixpacks', 'build.sh'), 'docker build ...\n');
          return;
        }
        throw new Error(`Unexpected command: ${opts.cmd} ${opts.args.join(' ')}`);
      },
    });

    assert.equal(invocations.length, 2);
    for (const call of invocations) {
      assert.equal(call.inheritEnv, false);
      assert.deepEqual(Object.keys(call.env ?? {}).sort(), ['HOME', 'NO_COLOR', 'PATH', 'TMPDIR']);
    }
    assert.deepEqual(res.planBuildArgs, {
      CI: 'true',
      NODE_ENV: 'production',
      NPM_CONFIG_PRODUCTION: 'false',
    });

    const stagedDockerfile = await readFile(res.dockerfilePath, 'utf8');
    assert.ok(stagedDockerfile.includes('ARG NEXT_PUBLIC_APP_NAME'));
    assert.ok(stagedDockerfile.includes('ENV PORT=4100'));

    await res.cleanup();
    await assert.rejects(() => access(join(resolvedRepo, '.nixpacks')));
  } finally {
    await rm(repoDir, { recursive: true, force: true });
  }
});

void test('all 6 autobuild fixtures exist without a committed Dockerfile', async () => {
  const repoRoot = join(import.meta.dirname, '..', '..', '..', '..');
  for (const fw of ['express', 'nextjs', 'vite', 'fastapi', 'django', 'go']) {
    const dir = join(repoRoot, 'fixtures', 'autobuild', fw);
    await access(dir);
    await assert.rejects(
      () => access(join(dir, 'Dockerfile')),
      `Fixture ${fw} must not commit a Dockerfile`,
    );
  }
});

function resolveRealNixpacksBinForTest(): string | null {
  const configured = process.env['REAPD_NIXPACKS_BIN']?.trim();
  const candidates = [...(configured ? [configured] : []), 'nixpacks', '/tmp/reapd-np-bin/nixpacks'];
  for (const bin of candidates) {
    try {
      execFileSync(bin, ['--version'], { stdio: 'ignore' });
      return bin;
    } catch {
      // try next candidate
    }
  }
  return null;
}

void test('stageNixpacksDirSafely removes partially created .nixpacks directory when staging fails partway', async () => {
  const work = await mkdtemp(join(tmpdir(), 'reapd-nixpacks-partial-'));
  try {
    const repo = join(work, 'repo');
    const src = join(work, 'out', '.nixpacks');
    await mkdir(repo, { recursive: true });
    await mkdir(src, { recursive: true });
    // Copy first regular file, then fail because Dockerfile is missing (and/or later symlink)
    await writeFile(join(src, 'aaa-first.nix'), '{ }\n');
    const resolvedRepo = await realpath(repo);

    await assert.rejects(
      () =>
        stageNixpacksDirSafely({
          srcNixpacksDir: src,
          targetDir: resolvedRepo,
          resolvedRepoRoot: resolvedRepo,
        }),
      /ENOENT|Dockerfile/,
    );

    // Partial `<repo>/.nixpacks` MUST have been cleaned up
    await assert.rejects(
      () => access(join(resolvedRepo, '.nixpacks')),
      'Expected partial .nixpacks directory to be removed on staging failure',
    );
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

void test('real nixpacks binary: rejects Procfile symlink outside repo and dangling symlinks BEFORE invoking nixpacks', async (t) => {
  const bin = resolveRealNixpacksBinForTest();
  if (!bin) {
    if (process.env['CI'] === 'true') {
      assert.fail('Real nixpacks binary must be installed in CI');
    }
    t.skip('nixpacks binary not installed locally');
    return;
  }

  const work = await mkdtemp(join(tmpdir(), 'reapd-real-np-symlink-'));
  try {
    const outsideSecret = join(work, 'worker-secret.txt');
    await writeFile(outsideSecret, 'web: EXFILTRATED_WORKER_SECRET_VALUE\n');

    const repo = join(work, 'repo');
    await mkdir(repo, { recursive: true });
    await writeFile(join(repo, 'package.json'), '{"name":"sym","scripts":{"start":"node a.js"}}\n');
    await symlink(outsideSecret, join(repo, 'Procfile'));
    const resolvedRepo = await realpath(repo);

    let nixpacksCalls = 0;
    await assert.rejects(
      () =>
        generateNixpacksBuild({
          targetDir: resolvedRepo,
          resolvedRepoRoot: resolvedRepo,
          port: 3000,
          signal: new AbortController().signal,
          nixpacksBin: bin,
          runProcessImpl: async (opts) => {
            nixpacksCalls += 1;
            return runProcess(opts);
          },
        }),
      /symlink/i,
    );
    assert.equal(nixpacksCalls, 0, 'Must fail on external Procfile symlink before invoking nixpacks');

    // Replace with a dangling symlink inside repo -> must also fail before invoking nixpacks
    await rm(join(repo, 'Procfile'), { force: true });
    await symlink(join(resolvedRepo, 'does-not-exist.txt'), join(repo, 'dangling-link'));

    await assert.rejects(
      () =>
        generateNixpacksBuild({
          targetDir: resolvedRepo,
          resolvedRepoRoot: resolvedRepo,
          port: 3000,
          signal: new AbortController().signal,
          nixpacksBin: bin,
          runProcessImpl: async (opts) => {
            nixpacksCalls += 1;
            return runProcess(opts);
          },
        }),
      /dangling|unresolvable|symlink/i,
    );
    assert.equal(nixpacksCalls, 0, 'Must fail on dangling symlink before invoking nixpacks');
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

void test('extractSafePlanBuildArgs rejects empty, absolute, "..", "\\\\", and NUL staticAssets keys', () => {
  for (const badKey of ['', '   ', '/etc/passwd', '../../escaped.txt', 'a/../b', '..', 'sub\\evil.txt', 'bad\0key']) {
    assert.throws(
      () =>
        extractSafePlanBuildArgs(
          JSON.stringify({
            variables: { CI: 'true' },
            staticAssets: { [badKey]: 'content' },
          }),
        ),
      /staticAssets/i,
      `Expected staticAssets key ${JSON.stringify(badKey)} to be rejected`,
    );
  }

  // Safe relative staticAssets keys remain permitted
  const ok = extractSafePlanBuildArgs(
    JSON.stringify({
      variables: { CI: 'true' },
      staticAssets: { Caddyfile: ':3000', 'conf/nginx.conf': 'events {}' },
    }),
  );
  assert.deepEqual(ok, { CI: 'true' });
});

void test('real nixpacks binary: rejects staticAssets traversal key after plan and before build --out', async (t) => {
  const bin = resolveRealNixpacksBinForTest();
  if (!bin) {
    if (process.env['CI'] === 'true') {
      assert.fail('Real nixpacks binary must be installed in CI');
    }
    t.skip('nixpacks binary not installed locally');
    return;
  }

  const work = await mkdtemp(join(tmpdir(), 'reapd-real-np-assets-'));
  try {
    const repo = join(work, 'repo');
    await mkdir(repo, { recursive: true });
    await writeFile(join(repo, 'package.json'), '{"name":"assets","scripts":{"start":"node a.js"}}\n');
    await writeFile(
      join(repo, 'nixpacks.toml'),
      '[staticAssets]\n"../../escaped_from_real_nixpacks.txt" = "traversal"\n',
    );
    const resolvedRepo = await realpath(repo);

    const subcommands: string[] = [];
    await assert.rejects(
      () =>
        generateNixpacksBuild({
          targetDir: resolvedRepo,
          resolvedRepoRoot: resolvedRepo,
          port: 3000,
          signal: new AbortController().signal,
          nixpacksBin: bin,
          runProcessImpl: async (opts) => {
            subcommands.push(opts.args[0] ?? '');
            return runProcess(opts);
          },
        }),
      /staticAssets/i,
    );
    assert.deepEqual(
      subcommands,
      ['plan'],
      'Expected nixpacks plan to run and nixpacks build --out to be blocked on traversal staticAssets',
    );
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});
