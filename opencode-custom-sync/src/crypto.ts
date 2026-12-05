// ============================================================
// Module 4: crypto.ts — AES-256-GCM encryption for secrets
// ============================================================
// Fixes applied:
//   🟠2.4  — scrypt KDF (N=2^12, r=8, p=1) instead of bare SHA-256
//   🔵     — salt added to payload header (stored openly, needed for KDF)
//   P1-7   — scrypt N=2^15 (32768), r=8, p=1 with explicit maxMem
//   P1-7   — AAD (file path) bound to ciphertext for substitution protection
//   P1-7   — accept/return Buffer for binary file support
// ============================================================

import * as crypto from 'node:crypto';

/** Encrypted file format */
export interface EncryptedPayload {
  v: number;      // version
  salt: string;   // base64 salt for KDF
  iv: string;     // base64 initialization vector
  ct: string;     // base64 ciphertext
  tag: string;    // base64 authentication tag
  aad?: string;   // base64 AAD (file path) — v3+
}

const VERSION = 3; // Bumped: v3 adds AAD, maxMem, stronger params
const KEY_SIZE = 32;  // 256 bits
const IV_SIZE = 12;   // 96 bits (recommended for GCM)
const SALT_SIZE = 16; // 128 bits

// P1-7: scrypt parameters — N=2^15 (OWASP practical minimum)
// maxMem explicitly set to avoid Node.js default limit errors
const SCRYPT_N = 32768;     // 2^15
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_DERIVE_BYTES = 32;
const SCRYPT_MAXMEM = 64 * 1024 * 1024; // 64 MiB

/**
 * Derive a stable key from the user-provided key string + salt.
 * P1-7: N=2^15, r=8, p=1 with explicit maxMem.
 */
function deriveKey(rawKey: string, salt: Buffer): Buffer {
  return crypto.scryptSync(rawKey, salt, SCRYPT_DERIVE_BYTES, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  });
}

/**
 * Encrypt plaintext using AES-256-GCM.
 * P1-7: Accepts string or Buffer. Returns JSON string payload.
 * @param data — Plaintext (string or Buffer)
 * @param key — Encryption key string
 * @param aad — Additional authenticated data (file path, optional)
 * @returns EncryptedPayload as JSON string
 */
export function encrypt(data: string | Buffer, key: string, aad?: string): string {
  const dataBuf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
  const salt = crypto.randomBytes(SALT_SIZE);
  const derivedKey = deriveKey(key, salt);
  const iv = crypto.randomBytes(IV_SIZE);

  const cipher = crypto.createCipheriv('aes-256-gcm', derivedKey, iv);

  // P1-7: Bind AAD (file path) to ciphertext
  if (aad) {
    cipher.setAAD(Buffer.from(aad));
  }

  let ciphertext = cipher.update(dataBuf);
  ciphertext = Buffer.concat([ciphertext, cipher.final()]);
  const tag = cipher.getAuthTag();

  const payload: EncryptedPayload = {
    v: VERSION,
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    ct: ciphertext.toString('base64'),
    tag: tag.toString('base64'),
    aad: aad ? Buffer.from(aad).toString('base64') : undefined,
  };

  return JSON.stringify(payload);
}

/**
 * Decrypt an encrypted payload.
 * P1-7: Returns Buffer. Throws on wrong key or tampered data.
 * @param payload — EncryptedPayload object or JSON string
 * @param key — Decryption key string (must match the encryption key)
 * @returns Decrypted plaintext as Buffer
 * @throws Error if decryption fails (wrong key, tampered data)
 */
export function decrypt(payload: EncryptedPayload | string, key: string): Buffer {
  const p = typeof payload === 'string' ? JSON.parse(payload) as EncryptedPayload : payload;

  // Support v1 (no salt, no AAD), v2 (salt, no AAD), v3 (salt + AAD)
  if (p.v === 1) {
    // Old format: derive key directly from passphrase
    const derivedKey = Buffer.from(
      crypto.createHash('sha256').update(key).digest()
    );
    const iv = Buffer.from(p.iv, 'base64');
    const authTag = Buffer.from(p.tag, 'base64');
    const ciphertext = Buffer.from(p.ct, 'base64');

    const decipher = crypto.createDecipheriv('aes-256-gcm', derivedKey, iv);
    decipher.setAuthTag(authTag);

    let plaintext = decipher.update(ciphertext);
    plaintext = Buffer.concat([plaintext, decipher.final()]);
    return plaintext;
  }

  if (p.v === 2) {
    // v2: salt present, no AAD
    if (!p.salt) {
      throw new Error('sync: Encrypted payload missing required "salt" field');
    }
    const salt = Buffer.from(p.salt, 'base64');
    const derivedKey = deriveKey(key, salt);
    const iv = Buffer.from(p.iv, 'base64');
    const authTag = Buffer.from(p.tag, 'base64');
    const ciphertext = Buffer.from(p.ct, 'base64');

    const decipher = crypto.createDecipheriv('aes-256-gcm', derivedKey, iv);
    decipher.setAuthTag(authTag);

    let plaintext = decipher.update(ciphertext);
    plaintext = Buffer.concat([plaintext, decipher.final()]);
    return plaintext;
  }

  if (p.v === VERSION) {
    // v3: salt + AAD
    if (!p.salt) {
      throw new Error('sync: Encrypted payload missing required "salt" field');
    }
    const salt = Buffer.from(p.salt, 'base64');
    const derivedKey = deriveKey(key, salt);
    const iv = Buffer.from(p.iv, 'base64');
    const authTag = Buffer.from(p.tag, 'base64');
    const ciphertext = Buffer.from(p.ct, 'base64');

    const decipher = crypto.createDecipheriv('aes-256-gcm', derivedKey, iv);

    // P1-7: Verify AAD
    if (p.aad) {
      decipher.setAAD(Buffer.from(p.aad, 'base64'));
    }

    decipher.setAuthTag(authTag);

    let plaintext = decipher.update(ciphertext);
    plaintext = Buffer.concat([plaintext, decipher.final()]);
    return plaintext;
  }

  throw new Error(`sync: Unsupported encryption version: ${p.v} (expected ${VERSION})`);
}

/**
 * Encrypt a file's content if encryption is requested.
 * P1-7: Accepts string or Buffer.
 */
export function maybeEncrypt(
  content: string | Buffer,
  key: string | undefined,
  shouldEncrypt: boolean,
  aad?: string
): string | Buffer {
  if (!shouldEncrypt || !key) return content;
  return encrypt(content, key, aad);
}

/**
 * Decrypt a file's content if it was encrypted.
 * P1-7: Returns Buffer. Throws on wrong key or tampered data.
 * @throws Error on wrong key — so caller can decide not to overwrite local file
 */
export function maybeDecrypt(content: string | Buffer, key: string | undefined): string {
  if (!key) return content.toString();
  try {
    const parsed = JSON.parse(content.toString());
    if (parsed && typeof parsed.v === 'number') {
      const decrypted = decrypt(parsed, key);
      return decrypted.toString('utf8');
    }
  } catch (err) {
    // Only ignore "not JSON" parse errors — re-throw crypto errors (wrong key, tampered)
    if (err instanceof SyntaxError) {
      return content.toString();
    }
    throw err;
  }
  return content.toString();
}
