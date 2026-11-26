import { describe, it, expect } from 'vitest';
import * as path from 'node:path';
import { resolveEnvRefs, expandTilde, parseDuration } from '../src/config.js';
import * as os from 'node:os';

describe('config.ts — resolveEnvRefs', () => {
  it('replaces {env:VAR} with process.env value', () => {
    process.env.TEST_SYNC_VAR = 'hello-world';
    expect(resolveEnvRefs('token:{env:TEST_SYNC_VAR}')).toBe('token:hello-world');
  });

  it('throws error for missing vars', () => {
    expect(() => resolveEnvRefs('prefix-{env:NONEXISTENT_VAR_12345}')).toThrow(
      'sync: Environment variable NONEXISTENT_VAR_12345 is referenced but not set'
    );
  });

  it('returns non-string values unchanged', () => {
    expect(resolveEnvRefs(123 as unknown as string)).toBe(123);
  });
});

describe('config.ts — expandTilde', () => {
  it('expands ~/path to home directory', () => {
    const home = os.homedir();
    expect(expandTilde('~/some/path')).toBe(path.join(home, 'some', 'path'));
  });

  it('returns unchanged for non-tilde paths', () => {
    expect(expandTilde('/absolute/path')).toBe('/absolute/path');
  });
});

describe('config.ts — parseDuration', () => {
  it('parses seconds', () => {
    expect(parseDuration('30s')).toBe(30_000);
  });

  it('parses minutes', () => {
    expect(parseDuration('5m')).toBe(300_000);
  });

  it('parses hours', () => {
    expect(parseDuration('1h')).toBe(3_600_000);
  });

  it('defaults for invalid format', () => {
    expect(parseDuration('invalid')).toBe(30_000);
  });
});
