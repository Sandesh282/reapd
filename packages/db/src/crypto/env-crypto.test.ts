// packages/db/src/crypto/env-crypto.test.ts
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import {
  decryptRepoEnvValue,
  encryptRepoEnvValue,
  EnvEncryptionConfigError,
  parseEnvEncryptionKey,
} from './env-crypto.js';

const REPO_A = '11111111-1111-4111-8111-111111111111';
const REPO_B = '22222222-2222-4222-8222-222222222222';

void test('parseEnvEncryptionKey accepts 64-char hex and 32-byte base64 and rejects placeholders/zeros/short keys', () => {
  const raw = randomBytes(32);
  assert.deepEqual(parseEnvEncryptionKey(raw.toString('hex')), raw);
  assert.deepEqual(parseEnvEncryptionKey(`  ${raw.toString('base64')}  `), raw);
  assert.deepEqual(parseEnvEncryptionKey(raw.toString('base64url')), raw);

  const prevEncKey = process.env['REAPD_ENV_ENCRYPTION_KEY'];
  delete process.env['REAPD_ENV_ENCRYPTION_KEY'];
  try {
    assert.throws(
      () => parseEnvEncryptionKey(undefined),
      (err: unknown) => err instanceof EnvEncryptionConfigError,
      'Expected undefined (with env unset) to fail key validation',
    );
  } finally {
    if (prevEncKey !== undefined) {
      process.env['REAPD_ENV_ENCRYPTION_KEY'] = prevEncKey;
    }
  }

  for (const invalid of [
    '',
    'change-me',
    '0'.repeat(64),
    Buffer.alloc(32, 0).toString('base64'),
    'abcd1234',
    'z'.repeat(64),
  ]) {
    assert.throws(
      () => parseEnvEncryptionKey(invalid),
      (err: unknown) => err instanceof EnvEncryptionConfigError,
      `Expected ${JSON.stringify(invalid)} to fail key validation`,
    );
  }
});

void test('encryptRepoEnvValue and decryptRepoEnvValue round-trip and reject AAD or ciphertext tampering', () => {
  const keyBytes = randomBytes(32);
  const secret = 'postgresql://user:s3cr3t!@staging.db.internal:5432/app';

  const enc1 = encryptRepoEnvValue({
    keyBytes,
    repoId: REPO_A,
    envKey: 'DATABASE_URL',
    plaintext: secret,
  });
  const enc2 = encryptRepoEnvValue({
    keyBytes,
    repoId: REPO_A,
    envKey: 'DATABASE_URL',
    plaintext: secret,
  });

  // Fresh random IV produces distinct ciphertexts for identical plaintext
  assert.notDeepEqual(enc1.iv, enc2.iv);
  assert.notDeepEqual(enc1.encryptedValue, enc2.encryptedValue);

  const dec = decryptRepoEnvValue({
    keyBytes,
    repoId: REPO_A.toUpperCase(), // case-insensitive UUID normalization in AAD
    envKey: 'DATABASE_URL',
    ...enc1,
  });
  assert.equal(dec, secret);

  // Empty string value round-trips cleanly
  const emptyEnc = encryptRepoEnvValue({
    keyBytes,
    repoId: REPO_A,
    envKey: 'EMPTY_VAR',
    plaintext: '',
  });
  assert.equal(
    decryptRepoEnvValue({ keyBytes, repoId: REPO_A, envKey: 'EMPTY_VAR', ...emptyEnc }),
    '',
  );

  // Cross-repository AAD transplant -> rejected
  assert.throws(() =>
    decryptRepoEnvValue({
      keyBytes,
      repoId: REPO_B,
      envKey: 'DATABASE_URL',
      ...enc1,
    }),
  );

  // Cross-key AAD rename -> rejected
  assert.throws(() =>
    decryptRepoEnvValue({
      keyBytes,
      repoId: REPO_A,
      envKey: 'OTHER_KEY',
      ...enc1,
    }),
  );

  // Ciphertext bit flip -> rejected
  const tamperedCipher = Buffer.from(enc1.encryptedValue);
  tamperedCipher[0] = (tamperedCipher[0] ?? 0) ^ 0xff;
  assert.throws(() =>
    decryptRepoEnvValue({
      keyBytes,
      repoId: REPO_A,
      envKey: 'DATABASE_URL',
      encryptedValue: tamperedCipher,
      iv: enc1.iv,
      authTag: enc1.authTag,
    }),
  );

  // Truncated authTag -> rejected before decipher.final()
  assert.throws(
    () =>
      decryptRepoEnvValue({
        keyBytes,
        repoId: REPO_A,
        envKey: 'DATABASE_URL',
        encryptedValue: enc1.encryptedValue,
        iv: enc1.iv,
        authTag: enc1.authTag.subarray(0, 12),
      }),
    /Invalid AES-GCM auth tag length/,
  );
});
