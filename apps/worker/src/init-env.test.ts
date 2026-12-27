// apps/worker/src/init-env.test.ts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

void test('init-env.sh preserves existing export KEY=... credentials without overwriting or duplicating them', async () => {
  const workRoot = await mkdtemp(join(tmpdir(), 'reapd-init-env-test-'));
  try {
    await mkdir(join(workRoot, 'infra', 'scripts'), { recursive: true });
    await copyFile(
      join(REPO_ROOT, 'infra', 'scripts', 'init-env.sh'),
      join(workRoot, 'infra', 'scripts', 'init-env.sh'),
    );
    await copyFile(join(REPO_ROOT, '.env.example'), join(workRoot, '.env.example'));

    const existingEncKey = 'a'.repeat(64);
    const existingAdminToken = 'b'.repeat(64);
    await writeFile(
      join(workRoot, '.env'),
      [
        'POSTGRES_PASSWORD=existing_pg_pass',
        'REDIS_PASSWORD=existing_redis_pass',
        `export REAPD_ENV_ENCRYPTION_KEY=${existingEncKey}`,
        `export REAPD_ADMIN_TOKEN="${existingAdminToken}"`,
        'DATABASE_URL=postgres://reapd:existing_pg_pass@localhost:5432/reapd',
        'REDIS_URL=redis://:existing_redis_pass@localhost:6379',
        '',
      ].join('\n'),
      { mode: 0o600 },
    );

    execFileSync('bash', [join(workRoot, 'infra', 'scripts', 'init-env.sh')], {
      cwd: workRoot,
      stdio: 'pipe',
    });

    const after = await readFile(join(workRoot, '.env'), 'utf8');
    const encLines = after
      .split('\n')
      .filter((line) => /^\s*(export\s+)?REAPD_ENV_ENCRYPTION_KEY=/.test(line));
    const adminLines = after
      .split('\n')
      .filter((line) => /^\s*(export\s+)?REAPD_ADMIN_TOKEN=/.test(line));

    assert.deepEqual(
      encLines,
      [`export REAPD_ENV_ENCRYPTION_KEY=${existingEncKey}`],
      `Expected existing export REAPD_ENV_ENCRYPTION_KEY to remain untouched, got: ${JSON.stringify(encLines)}`,
    );
    assert.deepEqual(
      adminLines,
      [`export REAPD_ADMIN_TOKEN="${existingAdminToken}"`],
      `Expected existing export REAPD_ADMIN_TOKEN to remain untouched, got: ${JSON.stringify(adminLines)}`,
    );

    // Also verify `export KEY=change-me` placeholder IS replaced cleanly without duplicating the key
    await writeFile(
      join(workRoot, '.env'),
      [
        'POSTGRES_PASSWORD=existing_pg_pass',
        'REDIS_PASSWORD=existing_redis_pass',
        'export REAPD_ENV_ENCRYPTION_KEY=change-me',
        `export REAPD_ADMIN_TOKEN="${existingAdminToken}"`,
        'DATABASE_URL=postgres://reapd:existing_pg_pass@localhost:5432/reapd',
        'REDIS_URL=redis://:existing_redis_pass@localhost:6379',
        '',
      ].join('\n'),
      { mode: 0o600 },
    );

    execFileSync('bash', [join(workRoot, 'infra', 'scripts', 'init-env.sh')], {
      cwd: workRoot,
      stdio: 'pipe',
    });

    const replaced = await readFile(join(workRoot, '.env'), 'utf8');
    const replacedEncLines = replaced
      .split('\n')
      .filter((line) => /^\s*(export\s+)?REAPD_ENV_ENCRYPTION_KEY=/.test(line));
    assert.equal(replacedEncLines.length, 1, 'Placeholder export line must be replaced, not duplicated');
    assert.match(replacedEncLines[0] ?? '', /^REAPD_ENV_ENCRYPTION_KEY=[0-9a-f]{64}$/);
  } finally {
    await rm(workRoot, { recursive: true, force: true });
  }
});
