import { describe, it, expect } from 'vitest';
import {
  computeHash,
  isJsonContent,
  deepMerge,
  resolveConflict,
} from '../src/conflict.js';

describe('conflict.ts — computeHash', () => {
  it('produces consistent hash for same content', () => {
    const h1 = computeHash('test content');
    const h2 = computeHash('test content');
    expect(h1).toBe(h2);
  });

  it('produces different hashes for different content', () => {
    expect(computeHash('hello')).not.toBe(computeHash('world'));
  });

  it('produces 64-char hex string (SHA-256)', () => {
    const hash = computeHash('test');
    expect(hash).toHaveLength(64);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('conflict.ts — isJsonContent', () => {
  it('returns true for valid JSON', () => {
    expect(isJsonContent('{"key": "value"}')).toBe(true);
    expect(isJsonContent('[1, 2, 3]')).toBe(true);
    expect(isJsonContent('"string"')).toBe(true);
    expect(isJsonContent('123')).toBe(true);
    expect(isJsonContent('null')).toBe(true);
  });

  it('returns false for invalid JSON', () => {
    expect(isJsonContent('{invalid}')).toBe(false);
    expect(isJsonContent('just text')).toBe(false);
    expect(isJsonContent('{"unclosed"')).toBe(false);
  });
});

describe('conflict.ts — deepMerge', () => {
  it('merges two objects', () => {
    const local = { a: 1, b: 2 };
    const remote = { b: 3, c: 4 };
    const result = deepMerge(local, remote);
    expect(result).toEqual({ a: 1, b: 2, c: 4 }); // local 'b' wins
  });

  it('deeply merges nested objects', () => {
    const local = { a: { x: 1, y: 2 } };
    const remote = { a: { y: 3, z: 4 } };
    const result = deepMerge(local, remote);
    expect(result).toEqual({ a: { x: 1, y: 2, z: 4 } }); // local 'y' wins
  });

  it('prefers local for primitives on conflict', () => {
    const local = { name: 'local' };
    const remote = { name: 'remote' };
    expect((deepMerge(local, remote) as Record<string, string>).name).toBe('local');
  });

  it('handles arrays as primitives (local wins)', () => {
    const local = { items: [1, 2] };
    const remote = { items: [3, 4] };
    const result = deepMerge(local, remote) as Record<string, number[]>;
    expect(result.items).toEqual([1, 2]); // local wins
  });
});

describe('conflict.ts — resolveConflict', () => {
  const localFile = {
    path: 'test.json',
    content: JSON.stringify({ version: 2, name: 'local' }),
    hash: 'abc123',
    timestamp: 1000,
    size: 50,
  };

  const remoteFile = {
    path: 'test.json',
    content: JSON.stringify({ version: 1, name: 'remote' }),
    hash: 'def456',
    timestamp: 900,
    size: 48,
  };

  it('skips when no changes', () => {
    const result = resolveConflict('none', undefined, undefined, 'merge', 'keep-local');
    expect(result.action).toBe('skip');
  });

  it('accepts local-only changes', () => {
    const result = resolveConflict('local-only', localFile, undefined, 'merge', 'keep-local');
    expect(result.action).toBe('accept');
    expect(result.data?.content).toContain('local');
  });

  it('accepts remote-only changes', () => {
    const result = resolveConflict('remote-only', undefined, remoteFile, 'merge', 'keep-local');
    expect(result.action).toBe('accept');
    expect(result.data?.content).toContain('remote');
  });

  it('merges both-changed JSON', () => {
    const result = resolveConflict('both-changed', localFile, remoteFile, 'merge', 'keep-local');
    expect(result.action).toBe('merge');
    const merged = JSON.parse(result.data!.content as string);
    expect(merged.name).toBe('local'); // local wins on conflict
    expect(merged.version).toBe(2);
  });

  it('warns on both-changed binary', () => {
    const localBin = { ...localFile, content: Buffer.from([0x89, 0x50, 0x4e, 0x47]) };
    const remoteBin = { ...remoteFile, content: Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]) };
    const result = resolveConflict('both-changed', localBin, remoteBin, 'last-write-wins', 'keep-local');
    expect(result.action).toBe('warn');
  });

  it('creates backup for non-mergeable both-changed', () => {
    const localBin = { ...localFile, content: Buffer.from([0x89, 0x50]) };
    const remoteBin = { ...remoteFile, content: Buffer.from([0xFF, 0xD8]) };
    const result = resolveConflict('both-changed', localBin, remoteBin, 'merge', 'keep-local');
    expect(result.action).toBe('backup');
    expect(result.data).toBe(localBin);
    expect(result.backup).toBe(remoteBin);
  });
});
