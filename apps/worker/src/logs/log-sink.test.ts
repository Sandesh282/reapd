// apps/worker/src/logs/log-sink.test.ts
// Unit tests for `createLogSink`, `redactSecrets`, `sanitizeAndTruncateLine`, and `parseBuildLogEndMarker`.

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import {
  formatBuildLogEndMarker,
  LOG_FINAL_TTL_SECONDS,
  LOG_SAFETY_TTL_SECONDS,
  LOG_STREAM_MAXLEN,
  logBuildStreamKey,
  parseBuildLogEndMarker,
} from '@reapd/types';
import {
  createLogSink,
  type LogRedisClient,
  type LogRedisPipeline,
  normalizeDynamicSecrets,
  type PipelineExecResult,
  redactSecrets,
  sanitizeAndTruncateLine,
} from './log-sink.js';

interface RecordedXadd {
  key: string;
  maxLen: string;
  source: string;
  stream: string;
  ts: string;
  text: string;
}

interface RecordedExpire {
  key: string;
  seconds: number;
}

function createFakeRedis(opts?: {
  failExecCount?: number;
  tupleErrorCount?: number;
  delayMs?: number;
  initialStatus?: 'ready' | 'connecting';
  readyAfterMs?: number;
}): {
  client: LogRedisClient;
  xadds: RecordedXadd[];
  expires: RecordedExpire[];
  execCalls: number;
  emitError: (err: Error) => void;
} {
  const xadds: RecordedXadd[] = [];
  const expires: RecordedExpire[] = [];
  let remainingRejections = opts?.failExecCount ?? 0;
  let remainingTupleErrors = opts?.tupleErrorCount ?? 0;
  const state = {
    execCalls: 0,
    status: opts?.initialStatus ?? 'ready',
  };
  const emitter = new EventEmitter();

  if (state.status === 'connecting' && opts?.readyAfterMs !== undefined) {
    setTimeout(() => {
      state.status = 'ready';
      emitter.emit('ready');
    }, opts.readyAfterMs);
  }

  const client: LogRedisClient = {
    get status() {
      return state.status;
    },
    on(event: string, listener: (...args: unknown[]) => void) {
      emitter.on(event, listener);
      return client;
    },
    once(event: string, listener: (...args: unknown[]) => void) {
      emitter.once(event, listener);
      return client;
    },
    off(event: string, listener: (...args: unknown[]) => void) {
      emitter.off(event, listener);
      return client;
    },
    pipeline(): LogRedisPipeline {
      const stagedXadds: RecordedXadd[] = [];
      const stagedExpires: RecordedExpire[] = [];
      return {
        xadd(key: string, ...args: Array<string | number>) {
          // Expected call: xadd(key, 'MAXLEN', '~', maxLen, '*', 'source', s, 'stream', st, 'ts', ts, 'text', text)
          stagedXadds.push({
            key,
            maxLen: String(args[2]),
            source: String(args[5]),
            stream: String(args[7]),
            ts: String(args[9]),
            text: String(args[11]),
          });
        },
        expire(key: string, seconds: number) {
          stagedExpires.push({ key, seconds });
        },
        async exec(): Promise<PipelineExecResult> {
          state.execCalls += 1;
          if (opts?.delayMs) {
            await new Promise((r) => setTimeout(r, opts.delayMs));
          }
          if (remainingRejections > 0) {
            remainingRejections -= 1;
            throw new Error('simulated Redis socket rejection');
          }
          if (remainingTupleErrors > 0) {
            remainingTupleErrors -= 1;
            return [[new Error("OOM command not allowed when used memory > 'maxmemory'"), null]];
          }
          xadds.push(...stagedXadds);
          expires.push(...stagedExpires);
          return stagedXadds.map((_, idx) => [null, `1000-${idx}`]);
        },
      };
    },
    async quit() {
      return 'OK';
    },
    disconnect() {
      // no-op
    },
  };

  return {
    client,
    xadds,
    expires,
    get execCalls() {
      return state.execCalls;
    },
    emitError(err: Error) {
      emitter.emit('error', err);
    },
  };
}

test('redactSecrets strips GitHub tokens, Authorization headers, Basic/Bearer credentials, and URL passwords before truncation', () => {
  const ghsToken = `ghs_${'a1B2c3D4e5'.repeat(4)}`;
  const patToken = `github_pat_${'Z9y8X7w6'.repeat(4)}`;
  const raw = [
    `token=${ghsToken}`,
    `pat=${patToken}`,
    'GIT_CONFIG_VALUE_1=Authorization: Basic dXNlcjpzZWNyZXRfcGFzc3dvcmQ=',
    'Header: Bearer eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.secret',
    'Cloning https://x-access-token:ghs_supersecret@github.com/Sandesh282/reapd.git',
    'Redis connect failed at redis://:hunter2secret@127.0.0.1:6379/0',
    'Basic configuration loaded',
  ].join(' | ');

  const redacted = redactSecrets(raw);
  assert.ok(!redacted.includes(ghsToken), 'ghs_ token must be redacted');
  assert.ok(!redacted.includes(patToken), 'github_pat_ token must be redacted');
  assert.ok(!redacted.includes('dXNlcjpzZWNyZXRfcGFzc3dvcmQ='), 'Basic base64 payload must be redacted');
  assert.ok(!redacted.includes('eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9'), 'Bearer token must be redacted');
  assert.ok(!redacted.includes('ghs_supersecret'), 'HTTPS URL password must be redacted');
  assert.ok(!redacted.includes('hunter2secret'), 'redis://:password@host password must be redacted');
  assert.ok(redacted.includes('redis://:[REDACTED]@127.0.0.1:6379/0'), 'redis:// URL structure must be preserved');
  assert.ok(redacted.includes('Basic configuration loaded'), 'ordinary "Basic configuration" prose must not be redacted');

  // Redaction happens BEFORE truncation so a token spanning the maxBytes boundary cannot leak its prefix
  const prefixPadding = 'x '.repeat(35);
  const boundaryInput = `${prefixPadding}${ghsToken} ${'y'.repeat(40)}`;
  const truncated = sanitizeAndTruncateLine(boundaryInput, 100);
  assert.ok(!truncated.includes('ghs_'), 'token crossing truncation boundary must be redacted prior to slice');
  assert.ok(Buffer.byteLength(truncated, 'utf8') <= 100, 'truncated line must respect byte cap');
  assert.ok(truncated.endsWith(' ... [truncated]'), 'truncated line must end with marker');
});

test('redactSecrets/sanitizeAndTruncateLine stay fast on pathological long dotted lines (no quadratic regex rescans)', () => {
  const startMs = Date.now();
  for (const filler of ['a.', 'a-', 'a+']) {
    sanitizeAndTruncateLine(filler.repeat(500_000));
    redactSecrets(filler.repeat(100_000));
  }
  const elapsedMs = Date.now() - startMs;
  assert.ok(elapsedMs < 1000, `pathological long-line redaction took ${elapsedMs}ms`);
});

test('parseBuildLogEndMarker requires source === "system" and rejects forged git/build lines', () => {
  assert.equal(
    parseBuildLogEndMarker({ source: 'system', text: 'end:LIVE' }),
    'LIVE',
  );
  assert.equal(
    parseBuildLogEndMarker({ source: 'system', text: 'end:FAILED' }),
    'FAILED',
  );
  assert.equal(
    parseBuildLogEndMarker({ source: 'system', text: 'end:SUPERSEDED' }),
    'SUPERSEDED',
  );
  // Repo-controlled git/build output with literal `end:LIVE` must NEVER be treated as an end marker
  assert.equal(
    parseBuildLogEndMarker({ source: 'build', text: 'end:LIVE' }),
    null,
  );
  assert.equal(
    parseBuildLogEndMarker({ source: 'git', text: 'end:FAILED' }),
    null,
  );
  assert.equal(
    parseBuildLogEndMarker({ source: 'system', text: 'end:EXPIRED' }),
    null,
  );
});

test('createLogSink waits for Redis ready before first flush so early lines are never lost, refreshes 6h safety TTL, writes end marker with 24h TTL, and seals after end()', async () => {
  const deploymentId = '00000000-0000-0000-0000-000000000501';
  // Simulate ioredis socket still connecting when the first write() fires
  const fake = createFakeRedis({ initialStatus: 'connecting', readyAfterMs: 25 });
  const sink = createLogSink({
    deploymentId,
    redis: fake.client,
  });

  sink.write('system', 'stdout', '[reapd] Deployment -> BUILDING', 999);
  sink.write('git', 'stdout', 'Cloning repository...', 1000);
  sink.write('build', 'stderr', '#1 [internal] load build definition', 1001);
  await sink.flush();

  const expectedKey = logBuildStreamKey(deploymentId);
  assert.equal(fake.xadds.length, 3, 'all 3 initial lines (including -> BUILDING) must be preserved while connecting');
  assert.equal(fake.xadds[0]?.text, '[reapd] Deployment -> BUILDING');
  assert.equal(fake.xadds[0]?.maxLen, String(LOG_STREAM_MAXLEN));
  assert.equal(fake.expires.length, 1);
  assert.deepEqual(fake.expires[0], { key: expectedKey, seconds: LOG_SAFETY_TTL_SECONDS });

  await sink.end('LIVE');

  assert.equal(fake.xadds.length, 4);
  const endEntry = fake.xadds[3];
  assert.ok(endEntry);
  assert.equal(endEntry.source, 'system');
  assert.equal(endEntry.text, formatBuildLogEndMarker('LIVE'));
  assert.equal(parseBuildLogEndMarker({ source: endEntry.source, text: endEntry.text }), 'LIVE');

  assert.equal(fake.expires.length, 2);
  assert.deepEqual(fake.expires[1], { key: expectedKey, seconds: LOG_FINAL_TTL_SECONDS });

  // Writes and duplicate end() calls after seal must be ignored
  sink.write('build', 'stdout', 'late line after end');
  await sink.flush();
  await sink.end('FAILED');
  assert.equal(fake.xadds.length, 4);
});

test('createLogSink handles a 1,500-line synchronous stdout burst with zero drops against a healthy fake', async () => {
  const deploymentId = '00000000-0000-0000-0000-000000000503';
  const fake = createFakeRedis();
  const sink = createLogSink({
    deploymentId,
    redis: fake.client,
  });

  for (let i = 1; i <= 1500; i++) {
    sink.write('build', 'stderr', `burst-line-${i}`, 3000 + i);
  }
  await sink.flush();

  assert.equal(fake.xadds.length, 1500, 'all 1,500 synchronous burst lines must be flushed without drops');
  assert.ok(
    !fake.xadds.some((x) => x.text.includes('dropped due to backpressure')),
    'zero drop notices expected for 1,500-line burst',
  );
  assert.equal(fake.xadds[0]?.text, 'burst-line-1');
  assert.equal(fake.xadds[1499]?.text, 'burst-line-1500');
});

test('createLogSink drops oldest lines when maxQueueSize is exceeded and surfaces both rejected and tuple-level pipeline.exec() errors without throwing', async (t) => {
  const deploymentId = '00000000-0000-0000-0000-000000000502';
  const fake = createFakeRedis({ delayMs: 25 });
  const sink = createLogSink({
    deploymentId,
    redis: fake.client,
    maxQueueSize: 3,
    maxBatchSize: 2,
  });

  for (let i = 1; i <= 6; i++) {
    sink.write('build', 'stderr', `line-${i}`, 2000 + i);
  }
  await sink.flush();

  const texts = fake.xadds.map((x) => x.text);
  assert.ok(
    texts.some((line) => line.includes('log line(s) dropped due to backpressure')),
    'expected backpressure drop notice in stream',
  );
  assert.equal(texts.at(-1), 'line-6', 'newest lines must be preserved when oldest are dropped');

  // Verify both rejected promises (`failExecCount: 1`) and tuple-level OOM errors (`tupleErrorCount: 4`)
  // are caught, rate-limited during batch flushes, and always reported with suppressed count on `end()`.
  const warnings: string[] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  });

  const tupleErrorFake = createFakeRedis({ failExecCount: 1, tupleErrorCount: 4 });
  const resilientSink = createLogSink({
    deploymentId,
    redis: tupleErrorFake.client,
    maxBatchSize: 1,
  });
  for (let i = 0; i < 4; i++) {
    resilientSink.write('system', 'stdout', `fail-line-${i}`);
  }
  await assert.doesNotReject(() => resilientSink.flush());
  await assert.doesNotReject(() => resilientSink.end('FAILED'));

  assert.equal(warnings.length, 2, 'expected 1 rate-limited batch warning + 1 unthrottled end-marker warning');
  assert.match(
    warnings[0] ?? '',
    /simulated Redis socket rejection/,
    'first batch warning must surface rejected pipeline.exec() error',
  );
  // After 2 consecutive batch failures (batch 1 rejected + batch 2 tuple error), the remaining 2 queued lines
  // are abandoned immediately so a hung/OOM Redis cannot stall `flush()` across 50 sequential batches.
  assert.equal(tupleErrorFake.execCalls, 3, 'expected 2 batch execs + 1 end-marker exec (remaining queue abandoned after 2 consecutive batch failures)');
  assert.match(
    warnings[1] ?? '',
    /Failed to write end marker \(FAILED\).*OOM command not allowed.*\(\+1 earlier warning\(s\) suppressed\)/,
    'end() warning must bypass rate limiter, surface tuple-level OOM error, and report suppressed batch warning count',
  );
});

test('createLogSink handles Redis ready timeout gracefully, includes lastRedisError, and fast-fails subsequent flushes without re-waiting', async (t) => {
  const deploymentId = '00000000-0000-0000-0000-000000000504';
  const warnings: string[] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  });

  // Fake stays in 'connecting' forever (`readyAfterMs` omitted) and emits an auth error mid-wait (after 50ms)
  const stuckFake = createFakeRedis({ initialStatus: 'connecting' });
  const sink = createLogSink({
    deploymentId,
    redis: stuckFake.client,
    readyTimeoutMs: 200,
  });
  setTimeout(() => {
    stuckFake.emitError(new Error('NOAUTH Authentication required at redis://:supersecretpass@127.0.0.1:6379'));
  }, 50);

  sink.write('system', 'stdout', 'line-1');
  sink.write('system', 'stdout', 'line-2');
  await assert.doesNotReject(() => sink.flush());
  assert.equal(stuckFake.xadds.length, 0, 'no entries should be written when Redis never reaches ready');

  // Subsequent flush + end should fail immediately via `readyTimedOut` without waiting another 200ms each
  const startMs = Date.now();
  sink.write('system', 'stdout', 'line-3');
  await assert.doesNotReject(() => sink.flush());
  await assert.doesNotReject(() => sink.end('FAILED'));
  const elapsedMs = Date.now() - startMs;

  assert.ok(elapsedMs < 100, `expected fast-fail after initial ready timeout, took ${elapsedMs}ms`);
  assert.equal(warnings.length, 2);
  assert.match(warnings[0] ?? '', /Redis not ready \(dropped 2 line\(s\)\).*lastError=NOAUTH Authentication required at redis:\/\/:\[REDACTED\]@127\.0\.0\.1:6379/);
  assert.ok(!warnings.join(' ').includes('supersecretpass'), 'lastRedisError must be redacted');
  assert.match(
    warnings[1] ?? '',
    /Failed to write end marker \(FAILED\).*remains unavailable.*lastError=NOAUTH.*\(\+1 earlier warning\(s\) suppressed\)/,
  );
});

void test('normalizeDynamicSecrets and createLogSink.addSecrets scrub custom repo secrets (including regex metachars and boundary splits) before truncation', async () => {
  const shortIgnored = 'short77';
  const prefixSecret = 'my_api_secret_12345';
  const longerSecret = 'my_api_secret_12345_extended';
  const regexMetaSecret = 'sk$live[prod]*(a+b)?\\token99';

  const normalized = normalizeDynamicSecrets([
    shortIgnored,
    prefixSecret,
    longerSecret,
    `  ${regexMetaSecret}  `,
  ]);
  // Sorted longest-first; short (<8 chars) excluded
  assert.ok(!normalized.includes(shortIgnored));
  assert.ok(normalized.indexOf(longerSecret) < normalized.indexOf(prefixSecret));

  // Superset secret is masked cleanly without leaving `_extended` trailing
  assert.equal(
    redactSecrets(`key1=${longerSecret} key2=${regexMetaSecret}`, normalized),
    'key1=[REDACTED] key2=[REDACTED]',
  );

  // Secret sitting across the 1024-byte truncation boundary is redacted BEFORE slicing
  const pad = 'a'.repeat(1015);
  const truncated = sanitizeAndTruncateLine(`${pad}${longerSecret}`, 1024, normalized);
  assert.ok(!truncated.includes('my_api_secret'));

  const fake = createFakeRedis();
  const sink = createLogSink({ deploymentId: 'dep-dyn-secrets', redis: fake.client });
  sink.addSecrets([longerSecret, regexMetaSecret]);
  sink.write('build', 'stdout', `Echoing ${longerSecret} and ${regexMetaSecret}`);
  await sink.end('LIVE');

  assert.equal(fake.xadds[0]?.text, 'Echoing [REDACTED] and [REDACTED]');
});

void test('normalizeDynamicSecrets masks >=8-char multiline lines and checks raw vs trimmed length separately', () => {
  const multiline = [
    '-----BEGIN PRIVATE KEY-----',
    'line8chr',
    'line11chars',
    'short7c',
    '  pad8ch  ',
    '-----END PRIVATE KEY-----',
  ].join('\n');

  const normalized = normalizeDynamicSecrets([
    multiline,
    '  123456', // raw length 8, trimmed length 6 -> raw included, trimmed excluded
    '        ', // all whitespace -> excluded
  ]);

  // 8-char and 11-char lines in multiline secrets must be masked
  assert.ok(normalized.includes('line8chr'), '8-char multiline line must be masked');
  assert.ok(normalized.includes('line11chars'), '11-char multiline line must be masked');
  assert.ok(!normalized.includes('short7c'), '7-char multiline line must remain unmasked');
  assert.ok(!normalized.includes('-----BEGIN PRIVATE KEY-----'), 'PEM headers must be skipped');

  // Raw vs trimmed checked separately: raw "  123456" (len 8) is masked, trimmed "123456" (len 6) is NOT
  assert.ok(normalized.includes('  123456'), '8-char raw value with non-whitespace must be masked');
  assert.ok(!normalized.includes('123456'), '6-char trimmed value must NOT be masked');
  assert.ok(normalized.includes('  pad8ch  '), '10-char raw multiline line must be masked');
  assert.ok(!normalized.includes('pad8ch'), '6-char trimmed multiline line must NOT be masked');
  assert.ok(!normalized.includes('        '), 'All-whitespace string must NEVER be masked');

  assert.equal(
    redactSecrets('a=line8chr b=line11chars c=123456 d="  123456"', normalized),
    'a=[REDACTED] b=[REDACTED] c=123456 d="[REDACTED]"',
  );
});

void test('sanitizeAndTruncateLine masks dynamic secrets before the 64 KiB regex input cap', () => {
  // Case 1: oversized dynamic secret (> 64 KiB) at default 1024-byte output cap
  const hugeSecret = `secret_${'S'.repeat(70_000)}`;
  const maskedDefault = sanitizeAndTruncateLine(`token=${hugeSecret}`, undefined, [hugeSecret]);
  assert.equal(maskedDefault, 'token=[REDACTED]');

  // Case 2: normal secret straddling the 64 KiB cap boundary
  const boundarySecret = 'boundary_secret_value_987654';
  const straddlingLine = `${'a'.repeat(65_530)}${boundarySecret}`;
  const maskedBoundary = sanitizeAndTruncateLine(straddlingLine, 70_000, [boundarySecret]);
  assert.ok(!maskedBoundary.includes('bounda'), 'secret straddling 64 KiB cap must be masked before slicing');
});
