import { describe, it, expect } from 'vitest';
import { encrypt, decrypt, maybeEncrypt, maybeDecrypt } from '../src/crypto.js';

const TEST_KEY = 'test-encryption-key-12345';

describe('crypto.ts — encrypt/decrypt', () => {
  it('encrypts and decrypts text correctly', () => {
    const plaintext = 'Hello, this is a secret message!';
    const encrypted = encrypt(plaintext, TEST_KEY);
    const decrypted = decrypt(encrypted, TEST_KEY);
    expect(decrypted).toBe(plaintext);
  });

  it('produces different ciphertext for same plaintext', () => {
    const plaintext = 'Same message';
    const enc1 = encrypt(plaintext, TEST_KEY);
    const enc2 = encrypt(plaintext, TEST_KEY);
    expect(enc1).not.toBe(enc2); // Random IV ensures different output
  });

  it('rejects wrong key', () => {
    const plaintext = 'Secret';
    const encrypted = encrypt(plaintext, TEST_KEY);
    expect(() => decrypt(encrypted, 'wrong-key')).toThrow();
  });

  it('rejects tampered ciphertext', () => {
    const plaintext = 'Secret';
    const encrypted = encrypt(plaintext, TEST_KEY);
    const tampered = JSON.parse(encrypted);
    tampered.ct = 'dXNhbWVsdGF0YWw='; // base64 of 'usametal'
    expect(() => decrypt(tampered, TEST_KEY)).toThrow();
  });

  it('handles empty string', () => {
    expect(decrypt(encrypt('', TEST_KEY), TEST_KEY)).toBe('');
  });

  it('handles unicode characters', () => {
    const unicodeText = 'Привет мир! 你好世界! 🌍';
    expect(decrypt(encrypt(unicodeText, TEST_KEY), TEST_KEY)).toBe(unicodeText);
  });
});

describe('crypto.ts — maybeEncrypt/maybeDecrypt', () => {
  it('encrypts when flag is true', () => {
    const content = 'should-be-encrypted';
    const encrypted = maybeEncrypt(content, TEST_KEY, true);
    expect(encrypted).not.toBe(content);
  });

  it('leaves content unchanged when flag is false', () => {
    const content = 'should-not-be-encrypted';
    const result = maybeEncrypt(content, TEST_KEY, false);
    expect(result).toBe(content);
  });

  it('decrypts encrypted content', () => {
    const encrypted = encrypt('secret', TEST_KEY);
    expect(maybeDecrypt(encrypted, TEST_KEY)).toBe('secret');
  });

  it('leaves non-encrypted content unchanged', () => {
    const normal = '{"key": "value"}';
    expect(maybeDecrypt(normal, TEST_KEY)).toBe(normal);
  });

  it('returns unchanged when key is undefined', () => {
    const content = 'anything';
    expect(maybeEncrypt(content, undefined, true)).toBe(content);
    expect(maybeDecrypt(content, undefined)).toBe(content);
  });
});
