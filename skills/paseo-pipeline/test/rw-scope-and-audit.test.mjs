import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { dispatchSlice, landSlice } from '../lib/slice-dispatch.mjs';

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

function makeRepo(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rw-audit-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'repo');
  const wtRoot = path.join(dir, 'slices');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'rw-fixture', type: 'module', scripts: { test: 'node -e "process.exit(0)"' } }));
  fs.writeFileSync(path.join(repo, 'src/types.mjs'), 'export const VERSION = 1;\n');
  fs.writeFileSync(path.join(repo, 'src/service.mjs'), 'import { VERSION } from "./types.mjs";\nexport const getVersion = () => VERSION;\n');
  fs.writeFileSync(path.join(repo, 'src/independent.mjs'), 'export const ok = true;\n');
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo, env: GIT_ENV });
  execFileSync('git', ['add', '.'], { cwd: repo, env: GIT_ENV });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: repo, env: GIT_ENV });
  return { dir, repo, wtRoot };
}

test('RW-Scope radar blocks reads-active-writes and writes-active-reads while allowing disjoint slices', (t) => {
  const { repo, wtRoot } = makeRepo(t);
  const s1 = dispatchSlice({
    slug: 'contract', goal: 'update VERSION contract', scope: ['src/types.mjs'],
    cwd: repo, worktreeRoot: wtRoot, prepareOnly: true,
  });
  assert.equal(s1.ok, true);
  assert.deepEqual(s1.readScopes, []);

  // service.mjs imports types.mjs -> blocked with code 41 (reads-active-writes)
  const s2 = dispatchSlice({
    slug: 'consumer', goal: 'update service', scope: ['src/service.mjs'],
    cwd: repo, worktreeRoot: wtRoot, prepareOnly: true,
  });
  assert.equal(s2.ok, false);
  assert.equal(s2.code, 41);
  assert.equal(s2.stage, 'rw-radar');
  assert.equal(s2.rwDependencies[0].direction, 'reads-active-writes');
  assert.deepEqual(s2.rwDependencies[0].files, ['src/types.mjs']);

  // independent.mjs has neither WW nor RW coupling -> allowed
  const s3 = dispatchSlice({
    slug: 'indep', goal: 'update independent module', scope: ['src/independent.mjs'],
    cwd: repo, worktreeRoot: wtRoot, prepareOnly: true,
  });
  assert.equal(s3.ok, true);

  // Override allows dispatch when explicitly requested
  const s2Override = dispatchSlice({
    slug: 'consumer', goal: 'update service', scope: ['src/service.mjs'],
    cwd: repo, worktreeRoot: wtRoot, prepareOnly: true, allowOverlap: true,
  });
  assert.equal(s2Override.ok, true);
  assert.deepEqual(s2Override.readScopes, ['src/types.mjs']);

  // Reverse check: clean up contract slice, keep consumer (reads src/types.mjs), try dispatching a writer to src/types.mjs
  execFileSync('git', ['worktree', 'remove', '--force', s1.worktree], { cwd: repo, env: GIT_ENV });
  const s4 = dispatchSlice({
    slug: 'contract-v2', goal: 'touch types while consumer active', scope: ['src/types.mjs'],
    cwd: repo, worktreeRoot: wtRoot, prepareOnly: true,
  });
  assert.equal(s4.ok, false);
  assert.equal(s4.code, 41);
  assert.equal(s4.stage, 'rw-radar');
  assert.equal(s4.rwDependencies[0].direction, 'writes-active-reads');
  assert.deepEqual(s4.rwDependencies[0].files, ['src/types.mjs']);
});

test('landSlice diff-scope audit blocks out-of-scope edits (cross-provider enforcement)', async (t) => {
  const { repo, wtRoot } = makeRepo(t);
  const prep = dispatchSlice({
    slug: 'strict-scope', goal: 'edit independent only', scope: ['src/independent.mjs'],
    cwd: repo, worktreeRoot: wtRoot, prepareOnly: true,
  });
  assert.equal(prep.ok, true);

  // Simulate Codex/Antigravity worker writing outside frozen Write scope
  fs.writeFileSync(path.join(prep.worktree, 'src/independent.mjs'), 'export const ok = "v2";\n');
  fs.writeFileSync(path.join(prep.worktree, 'src/types.mjs'), 'export const VERSION = 99;\n');
  execFileSync('git', ['add', '.'], { cwd: prep.worktree, env: GIT_ENV });
  execFileSync('git', ['commit', '-qm', 'feat: escaped edit'], { cwd: prep.worktree, env: GIT_ENV });

  const blocked = await landSlice({ branch: prep.branch, base: 'main', cwd: repo, noArchive: true, cleanup: true });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 42);
  assert.equal(blocked.stage, 'scope-audit');
  assert.deepEqual(blocked.escapedFiles, ['src/types.mjs']);

  // Explicit opt-out allows landing when human approves
  const approved = await landSlice({
    branch: prep.branch, base: 'main', cwd: repo, noArchive: true, cleanup: true,
    skipScopeAudit: true, verify: ['npm test'],
  });
  assert.equal(approved.ok, true);
  assert.equal(approved.cleanup.removedWorktree, true);
  assert.equal(approved.cleanup.deletedBranch, true);
});

test('SCEN-HH-02: RW-Scope radar resolves explicit scopes beyond 250-file walk cap', (t) => {
  const { repo, wtRoot } = makeRepo(t);
  fs.mkdirSync(path.join(repo, 'src', 'aaa'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'src', 'zzz'), { recursive: true });
  for (let i = 0; i < 260; i += 1) {
    fs.writeFileSync(path.join(repo, 'src', 'aaa', `pad-${String(i).padStart(3, '0')}.mjs`), `export const p${i} = ${i};\n`);
  }
  fs.writeFileSync(path.join(repo, 'src', 'zzz', 'types.mjs'), 'export const LATE_VER = 1;\n');
  fs.writeFileSync(path.join(repo, 'src', 'zzz', 'service.mjs'), 'import { LATE_VER } from "./types.mjs";\nexport const getLate = () => LATE_VER;\n');
  execFileSync('git', ['add', '.'], { cwd: repo, env: GIT_ENV });
  execFileSync('git', ['commit', '-qm', 'add >250 files'], { cwd: repo, env: GIT_ENV });

  const s1 = dispatchSlice({
    slug: 'late-types', goal: 'update late types', scope: ['src/zzz/types.mjs'],
    cwd: repo, worktreeRoot: wtRoot, prepareOnly: true,
  });
  assert.equal(s1.ok, true);

  const s2 = dispatchSlice({
    slug: 'late-service', goal: 'update late service', scope: ['src/zzz/service.mjs'],
    cwd: repo, worktreeRoot: wtRoot, prepareOnly: true,
  });
  assert.equal(s2.ok, false);
  assert.equal(s2.code, 41);
  assert.equal(s2.stage, 'rw-radar');
  assert.equal(s2.rwDependencies[0].direction, 'reads-active-writes');
  assert.deepEqual(s2.rwDependencies[0].files, ['src/zzz/types.mjs']);
});
