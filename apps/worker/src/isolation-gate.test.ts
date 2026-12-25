// apps/worker/src/isolation-gate.test.ts
// Unit tests for the production host network isolation marker gate (`startIsolationGate`
// and `assertIsolationVerified`).

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertIsolationVerified,
  startIsolationGate,
  type GatedWorkerLike,
} from './isolation-gate.js';

void test('assertIsolationVerified is a no-op when marker env is unset and throws when marker is missing', () => {
  assert.doesNotThrow(() => assertIsolationVerified(undefined, () => false));
  assert.doesNotThrow(() => assertIsolationVerified('   ', () => false));
  assert.doesNotThrow(() => assertIsolationVerified('/run/reapd/isolation-ok', () => true));

  assert.throws(
    () => assertIsolationVerified('/run/reapd/isolation-ok', () => false),
    /Host network isolation is not verified/,
  );
});

void test('startIsolationGate holds worker stopped until marker appears, pauses on loss, and resumes on restore', async () => {
  let isolated = false;
  let paused = false;
  let runCalls = 0;
  let pauseCalls = 0;
  let resumeCalls = 0;
  const logs: Array<{ level: string; message: string }> = [];

  const fakeWorker: GatedWorkerLike = {
    run: async () => {
      runCalls += 1;
    },
    pause: async () => {
      pauseCalls += 1;
      paused = true;
    },
    resume: () => {
      resumeCalls += 1;
      paused = false;
    },
    isPaused: () => paused,
  };

  const gate = startIsolationGate({
    markerPath: '/run/reapd/isolation-ok',
    worker: fakeWorker,
    pollIntervalMs: 60_000,
    checkMarker: () => isolated,
    onLog: (level, message) => logs.push({ level, message }),
  });

  try {
    // 1. Marker absent on startup -> does NOT call run(), logs waiting once
    await gate.syncNow();
    await gate.syncNow();
    assert.equal(runCalls, 0);
    assert.equal(pauseCalls, 0);
    assert.equal(logs.filter((l) => l.level === 'warn').length, 1);

    // 2. Marker appears -> calls run() once
    isolated = true;
    await gate.syncNow();
    await gate.syncNow();
    assert.equal(runCalls, 1);
    assert.equal(pauseCalls, 0);

    // 3. Marker disappears -> calls pause(true) once
    isolated = false;
    await gate.syncNow();
    await gate.syncNow();
    assert.equal(pauseCalls, 1);
    assert.equal(paused, true);

    // 4. Marker reappears -> calls resume() once
    isolated = true;
    await gate.syncNow();
    await gate.syncNow();
    assert.equal(resumeCalls, 1);
    assert.equal(paused, false);
  } finally {
    gate.stop();
  }
});

void test('startIsolationGate catches worker.run() rejections without unhandled rejection crash', async () => {
  const logs: Array<{ level: string; message: string }> = [];
  const rejectingWorker: GatedWorkerLike = {
    run: async () => {
      throw new Error('simulated redis disconnect');
    },
    pause: async () => {},
    resume: () => {},
    isPaused: () => false,
  };

  const gate = startIsolationGate({
    markerPath: '/run/reapd/isolation-ok',
    worker: rejectingWorker,
    pollIntervalMs: 60_000,
    checkMarker: () => true,
    onLog: (level, message) => logs.push({ level, message }),
  });

  try {
    // Allow microtask rejection handler on `worker.run().catch(...)` to settle
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(
      logs.some((l) => l.level === 'error' && l.message.includes('simulated redis disconnect')),
    );
  } finally {
    gate.stop();
  }
});
