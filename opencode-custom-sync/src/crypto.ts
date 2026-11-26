// ============================================================
// Module 4: crypto.ts — AES-256-GCM encryption for secrets
// ============================================================
// Fixes applied:
//   🟠2.4  — scrypt KDF (N=2^12, r=8, p=1) instead of bare SHA-256
//   🔵     — salt added to payload header (stored openly, needed for KDF)
// ============================================================

import * as crypto from 'node:crypto';

/** Encrypted file format */
export interface EncryptedPayload {
  v: number;      // version
  salt: string;   // base64 salt for KDF
  iv: string;     // base64 initialization vector
  ct: string;     // base64 ciphertext
  tag: string;    // base64 authentication tag
}

const VERSION = 2; // Bumped from 1 (old format still readable for backward compat)
const KEY_SIZE = 32;  // 256 bits
const IV_SIZE = 12;   // 96 bits (recommended for GCM)
const SALT_SIZE = 16; // 128 bits

// scrypt parameters — balanced for security + Node.js memory limits
// Node.js has a built-in maxMem limit (~1GB), but we stay well below it
const SCRYPT_N = 4096;     // 2^12
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_DERIVE_BYTES = 32;

/**
 * Derive a stable key from the user-provided key string + salt.
 * Uses scrypt KDF for brute-force resistance.
 * Fixes: 🟠2.4
 */
function deriveKey(rawKey: string, salt: Buffer): Buffer {
  return crypto.scryptSync(rawKey, salt, SCRYPT_DERIVE_BYTES, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  });
}

/**
 * Encrypt plaintext using AES-256-GCM.
 * @param text — Plaintext string to encrypt
 * @param key — Encryption key string
 * @returns EncryptedPayload as JSON string
 */
export function encrypt(text: string, key: string): string {
  const salt = crypto.randomBytes(SALT_SIZE);
  const derivedKey = deriveKey(key, salt);
  const iv = crypto.randomBytes(IV_SIZE);

  const cipher = crypto.createCipheriv('aes-256-gcm', derivedKey, iv);

  let ciphertext = cipher.update(text, 'utf8', 'base64');
  ciphertext += cipher.final('base64');
  const tag = cipher.getAuthTag();

  const payload: EncryptedPayload = {
    v: VERSION,
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    ct: ciphertext,
    tag: tag.toString('base64'),
  };

  return JSON.stringify(payload);
}

/**
 * Decrypt an encrypted payload.
 * @param payload — EncryptedPayload object or JSON string
 * @param key — Decryption key string (must match the encryption key)
 * @returns Decrypted plaintext string
 * @throws Error if decryption fails (wrong key, tampered data)
 */
export function decrypt(payload: EncryptedPayload | string, key: string): string {
  const p = typeof payload === 'string' ? JSON.parse(payload) as EncryptedPayload : payload;

  // Support both v1 (no salt) and v2 (with salt)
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

    let plaintext = decipher.update(ciphertext, undefined, 'utf8');
    plaintext += decipher.final('utf8');
    return plaintext;
  }

  if (p.v !== VERSION) {
    throw new Error(`sync: Unsupported encryption version: ${p.v} (expected ${VERSION})`);
  }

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

  let plaintext = decipher.update(ciphertext, undefined, 'utf8');
  plaintext += decipher.final('utf8');

  return plaintext;
}

/**
 * Encrypt a file's content if encryption is requested.
 */
export function maybeEncrypt(
  content: string,
  key: string | undefined,
  shouldEncrypt: boolean
): string {
  if (!shouldEncrypt || !key) return content;
  return encrypt(content, key);
}

/**
 * Decrypt a file's content if it was encrypted.
 * Returns original content unchanged if not encrypted format.
 * Re-throws errors for wrong key or tampered data.
 */
export function maybeDecrypt(content: string, key: string | undefined): string {
  if (!key) return content;
  try {
    const parsed = JSON.parse(content);
    if (parsed && typeof parsed.v === 'number') {
      return decrypt(parsed, key);
    }
  } catch (err) {
    // Only ignore "not JSON" parse errors — re-throw crypto errors (wrong key, tampered)
    if (err instanceof SyntaxError) {
      return content;
    }
    throw err;
  }
  return content;
}
