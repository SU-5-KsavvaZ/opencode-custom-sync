import { describe, it, expect } from 'vitest';
import * as path from 'node:path';
import * as os from 'node:os';
import * as fs from 'node:fs';
import { resolveEnvRefs, expandTilde, getScanIntervalMs, loadConfig } from '../src/config.js';

describe('config.ts — resolveEnvRefs', () => {
  it('replaces {env:VAR} with process.env value', () => {
    process.env.TEST_SYNC_VAR_12345 = 'hello-world';
    expect(resolveEnvRefs('token:{env:TEST_SYNC_VAR_12345}')).toBe('token:hello-world');
    delete process.env.TEST_SYNC_VAR_12345;
  });

  it('throws error for missing vars', () => {
    expect(() => resolveEnvRefs('prefix-{env:NONEXISTENT_VAR_12345}')).toThrow(
      'sync: Environment variable NONEXISTENT_VAR_12345 is referenced but not set'
    );
  });

  it('returns non-string values unchanged', () => {
    expect(resolveEnvRefs(123 as unknown as string)).toBe(123);
  });

  it('handles multiple env refs in same string', () => {
    process.env.A_REF_TEST = 'A';
    process.env.B_REF_TEST = 'B';
    const result = resolveEnvRefs('{env:A_REF_TEST}::{env:B_REF_TEST}');
    expect(result).toBe('A::B');
    delete process.env.A_REF_TEST;
    delete process.env.B_REF_TEST;
  });

  it('handles no env refs', () => {
    expect(resolveEnvRefs('plain-string')).toBe('plain-string');
  });

  it('throws on empty env var value', () => {
    process.env.EMPTY_VAR_TEST = '';
    expect(() => resolveEnvRefs('{env:EMPTY_VAR_TEST}')).toThrow(
      'sync: Environment variable EMPTY_VAR_TEST is set to empty string'
    );
    delete process.env.EMPTY_VAR_TEST;
  });
});

describe('config.ts — expandTilde', () => {
  it('expands ~/path to home directory', () => {
    const home = os.homedir();
    expect(expandTilde('~/some/path')).toBe(path.join(home, 'some', 'path'));
  });

  it('returns unchanged for non-tilde paths', () => {
    expect(expandTilde('/absolute/path')).toBe('/absolute/path');
    expect(expandTilde('relative/path')).toBe('relative/path');
  });

  it('returns tilde as home directory', () => {
    expect(expandTilde('~')).toBe(os.homedir());
  });

  it('returns non-string unchanged', () => {
    expect(expandTilde(123 as unknown as string)).toBe(123);
  });
});

describe('config.ts — loadConfig', () => {
  it('throws when repo.url is missing', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-test-'));
    try {
      expect(() => loadConfig(dir)).toThrow('sync: repo.url is required');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses env vars for auth and encryption', () => {
    const origToken = process.env.SYNC_GITHUB_TOKEN;
    const origKey = process.env.SYNC_ENCRYPTION_KEY;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-test-'));
    try {
      process.env.SYNC_GITHUB_TOKEN = 'test-token-123';
      process.env.SYNC_ENCRYPTION_KEY = 'test-key-12345678901234567890123456789012';
      const config = loadConfig(dir, { repo: { url: 'https://github.com/test/repo.git' } });
      expect(config.auth.token).toBe('test-token-123');
      expect(config.encryption.key).toBe('test-key-12345678901234567890123456789012');
    } finally {
      process.env.SYNC_GITHUB_TOKEN = origToken;
      process.env.SYNC_ENCRYPTION_KEY = origKey;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ignores encryption.key from config when env var is set', () => {
    const origKey = process.env.SYNC_ENCRYPTION_KEY;
    const origToken = process.env.SYNC_GITHUB_TOKEN;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-test-'));
    try {
      process.env.SYNC_GITHUB_TOKEN = 'test-token';
      process.env.SYNC_ENCRYPTION_KEY = 'env-key-12345678901234567890123456789012';
      const config = loadConfig(dir, {
        repo: { url: 'https://github.com/test/repo.git' },
        encryption: { key: 'config-key-should-be-ignored-12345678901' },
      });
      // Config key should be ignored (env takes priority)
      expect(config.encryption.key).not.toBe('config-key-should-be-ignored-12345678901');
      expect(config.encryption.key).toBe('env-key-12345678901234567890123456789012');
    } finally {
      process.env.SYNC_ENCRYPTION_KEY = origKey;
      process.env.SYNC_GITHUB_TOKEN = origToken;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('respects polling.scanInterval from config', () => {
    const origKey = process.env.SYNC_ENCRYPTION_KEY;
    const origToken = process.env.SYNC_GITHUB_TOKEN;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-test-'));
    try {
      process.env.SYNC_GITHUB_TOKEN = 'test-token';
      process.env.SYNC_ENCRYPTION_KEY = 'test-key-12345678901234567890123456789012';
      const config = loadConfig(dir, {
        repo: { url: 'https://github.com/test/repo.git' },
        polling: { scanInterval: '5m' },
      });
      expect(getScanIntervalMs(config)).toBe(5 * 60_000);
    } finally {
      process.env.SYNC_ENCRYPTION_KEY = origKey;
      process.env.SYNC_GITHUB_TOKEN = origToken;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('defaults scanInterval to 2 minutes', () => {
    const origKey = process.env.SYNC_ENCRYPTION_KEY;
    const origToken = process.env.SYNC_GITHUB_TOKEN;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-test-'));
    try {
      process.env.SYNC_GITHUB_TOKEN = 'test-token';
      process.env.SYNC_ENCRYPTION_KEY = 'test-key-12345678901234567890123456789012';
      const config = loadConfig(dir, {
        repo: { url: 'https://github.com/test/repo.git' },
      });
      expect(getScanIntervalMs(config)).toBe(120_000); // 2 minutes
    } finally {
      process.env.SYNC_ENCRYPTION_KEY = origKey;
      process.env.SYNC_GITHUB_TOKEN = origToken;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('applies tracks config overrides', () => {
    const origKey = process.env.SYNC_ENCRYPTION_KEY;
    const origToken = process.env.SYNC_GITHUB_TOKEN;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-test-'));
    try {
      process.env.SYNC_GITHUB_TOKEN = 'test-token';
      process.env.SYNC_ENCRYPTION_KEY = 'test-key-12345678901234567890123456789012';
      const config = loadConfig(dir, {
        repo: { url: 'https://github.com/test/repo.git' },
        tracks: { configs: false, secrets: false, sessions: false },
        autoPull: false,
        autoPush: false,
      });
      expect(config.tracks.configs).toBe(false);
      expect(config.tracks.secrets).toBe(false);
      expect(config.tracks.sessions).toBe(false);
      expect(config.autoPull).toBe(false);
      expect(config.autoPush).toBe(false);
    } finally {
      process.env.SYNC_ENCRYPTION_KEY = origKey;
      process.env.SYNC_GITHUB_TOKEN = origToken;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
