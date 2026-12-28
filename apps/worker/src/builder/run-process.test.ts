// apps/worker/src/builder/run-process.test.ts
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { redactSecrets } from '../logs/log-sink.js';
import { runProcess } from './run-process.js';

void test('runProcess redacts stderr lines BEFORE slicing the 2048-char error tail (default & dynamic secrets)', async () => {
  const token = 'ghs_BoundaryTokenSecret1234567890';
  // Put the token right across the 2048-char tail boundary:
  // `token` (33 chars) + '\n' + 2030 padding chars -> `.slice(-2048)` cuts `token` in half!
  const defaultScript = `process.stderr.write(${JSON.stringify(token)} + "\\n" + "x".repeat(2030) + "\\n"); process.exit(1);`;

  await assert.rejects(
    () =>
      runProcess({
        cmd: process.execPath,
        args: ['-e', defaultScript],
        cwd: tmpdir(),
        signal: new AbortController().signal,
        onLog: undefined,
      }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.ok(
        !err.message.includes('Secret1234567890') && !err.message.includes('BoundaryToken'),
        `Expected built-in token spanning 2048-char boundary to be redacted before slicing, got: ${err.message.slice(0, 120)}`,
      );
      return true;
    },
  );

  const dynamicSecret = 'repo_dynamic_boundary_secret_987654';
  const dynamicScript = `process.stderr.write(${JSON.stringify(dynamicSecret)} + "\\n" + "y".repeat(2030) + "\\n"); process.exit(1);`;

  await assert.rejects(
    () =>
      runProcess({
        cmd: process.execPath,
        args: ['-e', dynamicScript],
        cwd: tmpdir(),
        signal: new AbortController().signal,
        onLog: undefined,
        redactLine: (line) => redactSecrets(line, [dynamicSecret]),
      }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.ok(
        !err.message.includes('secret_987654') && !err.message.includes('repo_dynamic'),
        `Expected dynamic secret spanning 2048-char boundary to be redacted before slicing, got: ${err.message.slice(0, 120)}`,
      );
      return true;
    },
  );
});

void test('runProcess with inheritEnv=false strips host process.env secrets while passing explicit env', async () => {
  const prevSecret = process.env['REAPD_TEST_INHERIT_SECRET'];
  process.env['REAPD_TEST_INHERIT_SECRET'] = 'super-secret-host-value';
  const stdoutLines: string[] = [];
  try {
    await runProcess({
      cmd: process.execPath,
      args: [
        '-e',
        'console.log(JSON.stringify({ secret: process.env.REAPD_TEST_INHERIT_SECRET ?? null, explicit: process.env.EXPLICIT_ONLY ?? null }))',
      ],
      cwd: tmpdir(),
      env: { EXPLICIT_ONLY: 'allowed' },
      inheritEnv: false,
      signal: new AbortController().signal,
      onLog: (stream, line) => {
        if (stream === 'stdout') stdoutLines.push(line);
      },
    });
    assert.deepEqual(JSON.parse(stdoutLines.join('')), {
      secret: null,
      explicit: 'allowed',
    });
  } finally {
    if (prevSecret === undefined) delete process.env['REAPD_TEST_INHERIT_SECRET'];
    else process.env['REAPD_TEST_INHERIT_SECRET'] = prevSecret;
  }
});
