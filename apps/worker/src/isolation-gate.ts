// apps/worker/src/isolation-gate.ts
// Fail-closed production host network isolation gate.
//
// When `REAPD_ISOLATION_MARKER` is set (e.g. `/run/reapd/isolation-ok` in production),
// the BullMQ worker starts with `autorun: false` and consumes jobs ONLY while the host
// firewall verifier reports active `DOCKER-USER` + `INPUT` + `br_netfilter` isolation.
// In addition, `assertIsolationVerified` provides defense-in-depth inside `buildJobHandler`
// so a job already popped by `BZPOPMIN` or mid-build when isolation drops refuses to start
// an unisolated preview container.

import { existsSync } from 'node:fs';

export interface GatedWorkerLike {
  run: () => Promise<unknown>;
  pause: (doNotWaitActive?: boolean) => Promise<void>;
  resume: () => void;
  isPaused: () => boolean;
}

export interface IsolationGateOptions {
  markerPath: string;
  worker: GatedWorkerLike;
  pollIntervalMs?: number;
  checkMarker?: (path: string) => boolean;
  onLog?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

export interface IsolationGateHandle {
  /** Runs one immediate marker check (useful for deterministic unit tests). */
  syncNow: () => Promise<void>;
  /** Stops the background polling timer. */
  stop: () => void;
}

function defaultCheckMarker(path: string): boolean {
  try {
    return existsSync(path);
  } catch {
    return false;
  }
}

function defaultLog(level: 'info' | 'warn' | 'error', message: string): void {
  if (level === 'error') {
    console.error(message);
  } else if (level === 'warn') {
    console.warn(message);
  } else {
    console.log(message);
  }
}

/**
 * Throws if `REAPD_ISOLATION_MARKER` (or `markerPath`) is configured and the marker file
 * is absent. No-op in local development when `REAPD_ISOLATION_MARKER` is unset/empty.
 */
export function assertIsolationVerified(
  markerPath: string | undefined = process.env['REAPD_ISOLATION_MARKER'],
  checkMarker: (path: string) => boolean = defaultCheckMarker,
): void {
  const trimmed = markerPath?.trim();
  if (!trimmed) return;
  if (!checkMarker(trimmed)) {
    throw new Error(
      `Host network isolation is not verified (missing ${trimmed}) — refusing to run preview without active firewall rules`,
    );
  }
}

/**
 * Polls `markerPath` and starts, pauses, or resumes a `autorun: false` BullMQ worker
 * so build jobs are only dequeued while verified host firewall isolation is active.
 */
export function startIsolationGate(opts: IsolationGateOptions): IsolationGateHandle {
  const markerPath = opts.markerPath.trim();
  const pollIntervalMs = opts.pollIntervalMs ?? 2_000;
  const checkMarker = opts.checkMarker ?? defaultCheckMarker;
  const log = opts.onLog ?? defaultLog;

  let started = false;
  let stopped = false;
  let pausing = false;
  let loggedWaiting = false;

  const syncNow = async (): Promise<void> => {
    if (stopped || pausing) return;

    const isolated = checkMarker(markerPath);

    if (!isolated && !started) {
      if (!loggedWaiting) {
        loggedWaiting = true;
        log(
          'warn',
          `⏳ Waiting for verified host network isolation (${markerPath}) before consuming builds...`,
        );
      }
      return;
    }

    if (isolated && !started) {
      started = true;
      loggedWaiting = false;
      log('info', `🔒 Host network isolation verified (${markerPath}) — starting build intake`);
      // BullMQ `worker.run()` resolves only when the main loop exits; attach `.catch` so a
      // connection failure never triggers an unhandled rejection crash in Node 22.
      opts.worker.run().catch((err: unknown) => {
        if (!stopped) {
          const msg = err instanceof Error ? err.message : String(err);
          log('error', `❌ BullMQ worker run loop exited with error: ${msg}`);
        }
      });
      return;
    }

    if (!isolated && started && !opts.worker.isPaused()) {
      pausing = true;
      log(
        'error',
        `⛔ Host network isolation marker missing (${markerPath}) — pausing build intake`,
      );
      try {
        await opts.worker.pause(true);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        log('error', `⚠️  Failed to pause worker after isolation loss: ${msg}`);
      } finally {
        pausing = false;
      }
      return;
    }

    if (isolated && started && opts.worker.isPaused()) {
      log('info', `🔒 Host network isolation restored (${markerPath}) — resuming build intake`);
      opts.worker.resume();
    }
  };

  void syncNow();
  const timer = setInterval(() => {
    void syncNow();
  }, pollIntervalMs);

  return {
    syncNow,
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
  };
}
