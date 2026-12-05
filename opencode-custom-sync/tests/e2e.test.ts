import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { syncSessions } from '../src/session-sync.js';
import { syncWorkspace } from '../src/workspace-sync.js';
import type { SyncConfig } from '../src/types.js';

/**
 * Helper to create a temporary directory and clean it up.
 */
function createTempDir(prefix: string): string {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix + '-'));
  return tmp;
}

const testConfig: SyncConfig = {
  repo: { url: 'https://github.com/test/repo', branch: 'main' },
  auth: { method: 'token', token: 'test-token' },
  encryption: { method: 'aes-256-gcm', key: 'test-key-12345678901234567890123456789012' },
  tracks: {
    configs: true,
    secrets: true,
    sessions: true,
    sessionsDir: '',
    workspace: {
      include: ['./'],
      exclude: ['node_modules/', '*.exe'],
    },
  },
  conflict: { strategy: 'merge', onUnresolvable: 'keep-local' },
  polling: { enabled: true, scanInterval: '30s' },
  autoPull: true,
  autoPush: true,
};

describe('e2e — syncSessions', () => {
  let localDir: string;
  let repoDir: string;

  beforeEach(() => {
    localDir = createTempDir('opencode-sync-local');
    repoDir = createTempDir('opencode-sync-repo');

    // Create session files in local dir
    fs.mkdirSync(path.join(localDir, 'session'), { recursive: true });
    fs.mkdirSync(path.join(localDir, 'message'), { recursive: true });
    fs.mkdirSync(path.join(localDir, 'part'), { recursive: true });

    fs.writeFileSync(
      path.join(localDir, 'session', 'sess-001.json'),
      JSON.stringify({ id: 'sess-001', messages: [] })
    );
    fs.writeFileSync(
      path.join(localDir, 'message', 'msg-001.json'),
      JSON.stringify({ id: 'msg-001', role: 'user', content: 'Hello' })
    );
    fs.writeFileSync(path.join(localDir, 'opencode.db'), 'fake-db-content');
    fs.writeFileSync(path.join(localDir, 'opencode.db-wal'), 'fake-wal-content');
  });

  afterEach(() => {
    fs.rmSync(localDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  });

  it('syncs sessions from local to repo', async () => {
    const result = await syncSessions(localDir, repoDir, testConfig, 'local-to-repo');

    expect(result.success).toBe(true);
    expect(result.filesProcessed).toBeGreaterThan(0);
    expect(result.errors).toHaveLength(0);

    // Verify files exist in repo
    expect(fs.existsSync(path.join(repoDir, 'sessions', 'session', 'sess-001.json'))).toBe(true);
    expect(fs.existsSync(path.join(repoDir, 'sessions', 'message', 'msg-001.json'))).toBe(true);
    // .db files are excluded from sync
    expect(fs.existsSync(path.join(repoDir, 'sessions', 'opencode.db'))).toBe(false);
  });

  it('syncs sessions from repo to local (adds only)', async () => {
    // First push to repo
    await syncSessions(localDir, repoDir, testConfig, 'local-to-repo');

    // Create a new local dir
    const newLocalDir = createTempDir('opencode-sync-new-local');
    fs.mkdirSync(path.join(newLocalDir, 'session'), { recursive: true });
    fs.mkdirSync(path.join(newLocalDir, 'message'), { recursive: true });
    fs.writeFileSync(
      path.join(newLocalDir, 'session', 'sess-new.json'),
      JSON.stringify({ id: 'sess-new', messages: [] })
    );

    // Sync from repo (should add existing + new)
    const result = await syncSessions(newLocalDir, repoDir, testConfig, 'repo-to-local');

    expect(result.success).toBe(true);

    // Both old and new sessions should exist
    expect(fs.existsSync(path.join(newLocalDir, 'session', 'sess-001.json'))).toBe(true);
    expect(fs.existsSync(path.join(newLocalDir, 'session', 'sess-new.json'))).toBe(true);

    fs.rmSync(newLocalDir, { recursive: true, force: true });
  });
});

describe('e2e — syncWorkspace', () => {
  let workspaceDir: string;
  let repoDir: string;

  beforeEach(() => {
    workspaceDir = createTempDir('opencode-sync-ws');
    repoDir = createTempDir('opencode-sync-repo');

    // Create workspace files
    fs.mkdirSync(path.join(workspaceDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, 'README.md'), '# My Project');
    fs.writeFileSync(path.join(workspaceDir, 'src', 'main.ts'), 'console.log("hello");');
    fs.writeFileSync(path.join(workspaceDir, 'src', 'app.exe'), 'fake-binary');
  });

  afterEach(() => {
    fs.rmSync(workspaceDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  });

  it('syncs workspace files to repo, excluding binaries', () => {
    const result = syncWorkspace(workspaceDir, repoDir, testConfig, 'local-to-repo');

    expect(result.success).toBe(true);

    // Text files should be synced
    expect(fs.existsSync(path.join(repoDir, 'workspace', 'README.md'))).toBe(true);
    expect(fs.existsSync(path.join(repoDir, 'workspace', 'src', 'main.ts'))).toBe(true);

    // .exe should be excluded
    expect(fs.existsSync(path.join(repoDir, 'workspace', 'src', 'app.exe'))).toBe(false);

    // .gitignore should be created (without *.enc)
    expect(fs.existsSync(path.join(repoDir, '.gitignore'))).toBe(true);
    const gitignore = fs.readFileSync(path.join(repoDir, '.gitignore'), 'utf8');
    expect(gitignore).not.toContain('*.enc');
    expect(gitignore).toContain('.sync-state.json');
  });
});
