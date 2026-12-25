// packages/db/src/crypto/env-crypto.ts
// AES-256-GCM at-rest encryption for `repository_env_vars` (#32).
//
// Cryptographic invariants:
//   1. 256-bit key (`REAPD_ENV_ENCRYPTION_KEY`) accepted as 64 hex chars or base64 encoding 32 bytes;
//      placeholder (`change-me`), all-zero, or wrong-length keys are rejected immediately.
//   2. Fresh 96-bit (12-byte) random IV per encryption (`randomBytes(12)`).
//   3. 128-bit (16-byte) authentication tag enforced explicitly via `{ authTagLength: 16 }` on both
//      cipher and decipher so truncated tags are always rejected.
//   4. Additional Authenticated Data (AAD) binds `${repoId.toLowerCase()}:${envKey}` into the GCM tag
//      so encrypted rows cannot be transplanted across repositories or renamed across variable keys.

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const KEY_BYTES = 32;
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const HEX_64_REGEX = /^[0-9a-fA-F]{64}$/;
const BASE64_32B_REGEX = /^(?:[A-Za-z0-9+/]{43}=|[A-Za-z0-9_-]{43}=?)$/;

export class EnvEncryptionConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EnvEncryptionConfigError';
  }
}

export interface EncryptedEnvPayload {
  encryptedValue: Buffer;
  iv: Buffer;
  authTag: Buffer;
}

function buildEnvVarAad(repoId: string, envKey: string): Buffer {
  return Buffer.from(`reapd:env:v1:${repoId.trim().toLowerCase()}:${envKey}`, 'utf8');
}

/**
 * Parses and validates `REAPD_ENV_ENCRYPTION_KEY` into a 32-byte `Buffer`.
 * Throws `EnvEncryptionConfigError` if missing, placeholder (`change-me`), all-zero, or malformed.
 */
export function parseEnvEncryptionKey(
  raw: string | undefined = process.env['REAPD_ENV_ENCRYPTION_KEY'],
): Buffer {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed || trimmed.includes('change-me')) {
    throw new EnvEncryptionConfigError(
      'REAPD_ENV_ENCRYPTION_KEY is not configured (run `npm run env:init` or provide a 32-byte hex/base64 key)',
    );
  }

  let buf: Buffer;
  if (HEX_64_REGEX.test(trimmed)) {
    buf = Buffer.from(trimmed, 'hex');
  } else if (BASE64_32B_REGEX.test(trimmed)) {
    const normalized = trimmed.replace(/-/g, '+').replace(/_/g, '/');
    buf = Buffer.from(normalized, 'base64');
  } else {
    throw new EnvEncryptionConfigError(
      'Invalid REAPD_ENV_ENCRYPTION_KEY: expected 64 hex characters or 44 base64 characters (32 bytes)',
    );
  }

  if (buf.byteLength !== KEY_BYTES) {
    throw new EnvEncryptionConfigError(
      `Invalid REAPD_ENV_ENCRYPTION_KEY: decoded ${buf.byteLength} bytes, expected ${KEY_BYTES}`,
    );
  }

  let nonZero = 0;
  for (const byte of buf) {
    nonZero |= byte;
  }
  if (nonZero === 0) {
    throw new EnvEncryptionConfigError(
      'Invalid REAPD_ENV_ENCRYPTION_KEY: all-zero key is not permitted',
    );
  }

  return buf;
}

export function encryptRepoEnvValue(params: {
  keyBytes: Buffer;
  repoId: string;
  envKey: string;
  plaintext: string;
}): EncryptedEnvPayload {
  const { keyBytes, repoId, envKey, plaintext } = params;
  if (keyBytes.byteLength !== KEY_BYTES) {
    throw new EnvEncryptionConfigError(`Encryption key must be ${KEY_BYTES} bytes`);
  }

  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', keyBytes, iv, {
    authTagLength: AUTH_TAG_BYTES,
  });
  cipher.setAAD(buildEnvVarAad(repoId, envKey));

  const encryptedValue = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();

  return { encryptedValue, iv, authTag };
}

export function decryptRepoEnvValue(params: {
  keyBytes: Buffer;
  repoId: string;
  envKey: string;
  encryptedValue: Buffer;
  iv: Buffer;
  authTag: Buffer;
}): string {
  const { keyBytes, repoId, envKey, encryptedValue, iv, authTag } = params;
  if (keyBytes.byteLength !== KEY_BYTES) {
    throw new EnvEncryptionConfigError(`Encryption key must be ${KEY_BYTES} bytes`);
  }
  if (iv.byteLength !== IV_BYTES) {
    throw new Error(`Invalid AES-GCM IV length (${iv.byteLength} bytes, expected ${IV_BYTES})`);
  }
  if (authTag.byteLength !== AUTH_TAG_BYTES) {
    throw new Error(
      `Invalid AES-GCM auth tag length (${authTag.byteLength} bytes, expected ${AUTH_TAG_BYTES})`,
    );
  }

  const decipher = createDecipheriv('aes-256-gcm', keyBytes, iv, {
    authTagLength: AUTH_TAG_BYTES,
  });
  decipher.setAAD(buildEnvVarAad(repoId, envKey));
  decipher.setAuthTag(authTag);

  const decrypted = Buffer.concat([
    decipher.update(encryptedValue),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}
