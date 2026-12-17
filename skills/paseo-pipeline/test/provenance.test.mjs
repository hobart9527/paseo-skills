// Cherry-pick provenance lookup, exercised without a repository.
//
// The fail-closed branches matter more than the happy path: `merge-task` refuses to merge when
// `samePatchCommits` returns null, so a bug that returned `[]` instead would silently accept a
// hand-recreated commit. These tests pin that contract with an injected git.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import { samePatchCommits, patchIdOf, scanWriterCommits } from '../lib/provenance.mjs';
import { defaultBranchOf } from '../lib/git.mjs';

const SELF = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SIBLING = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const UNRELATED = 'cccccccccccccccccccccccccccccccccccccccc';
const PATCH = '1111111111111111111111111111111111111111';
const OTHER_PATCH = '2222222222222222222222222222222222222222';

// A fake git: `responses` maps the first argument to a handler returning a spawnSync-shaped result.
// The handler receives the spawn options so it can inspect stdin.
function fakeGit(handlers) {
  return (cwd, args, options = {}) => {
    const handler = handlers[args[0]];
    if (!handler) throw new Error(`unexpected git ${args.join(' ')}`);
    return handler(args, options);
  };
}

const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' });
const bad = () => ({ status: 1, stdout: '', stderr: 'boom' });

// Both `patch-id` calls carry stdin (the commit's own patch, then the log scan), so the two are
// told apart by the content of that stdin rather than by whether it is present.
const patchIds = (logIds, selfId = PATCH) => (args, options) =>
  ok(options.input.includes('log output') ? logIds : `${selfId} ${SELF}\n`);

test('patch-id differing, a git failure and a low buffer limit all return null', () => {
  // Baseline: the path-filtered scan succeeds and finds no sibling.
  const clean = fakeGit({
    'diff-tree': () => ok('src/a.mjs\0'),
    show: () => ok(`commit ${SELF}\n`),
    'patch-id': patchIds(`${PATCH} ${SELF}\n${OTHER_PATCH} ${UNRELATED}\n`),
    log: () => ok('log output\n'),
  });
  assert.deepEqual(samePatchCommits(SELF, { git: clean }), []);

  // 1. A git failure anywhere in the scan is unknown, not "no siblings".
  assert.equal(samePatchCommits(SELF, { git: fakeGit({
    'diff-tree': () => bad(),
  }) }), null);
  assert.equal(samePatchCommits(SELF, { git: fakeGit({
    'diff-tree': () => ok('src/a.mjs\0'),
    show: () => ok(`commit ${SELF}\n`),
    'patch-id': patchIds(''),
    log: () => bad(),
  }) }), null);

  // 2. No patch-id for the commit itself: cannot compare, so unknown.
  assert.equal(samePatchCommits(SELF, { git: fakeGit({
    'diff-tree': () => ok('src/a.mjs\0'),
    show: () => bad(),
  }) }), null);

  // 3. The log is at the buffer limit: the result may be truncated, so unknown.
  const atLimit = fakeGit({
    'diff-tree': () => ok('src/a.mjs\0'),
    show: () => ok(`commit ${SELF}\n`),
    'patch-id': patchIds(''),
    log: () => ok('x'.repeat(10)),
  });
  assert.equal(samePatchCommits(SELF, { git: atLimit, limit: 10 }), null);

  // 4. An unparseable patch-id line is not evidence of a sibling either way; it is dropped.
  const garbage = fakeGit({
    'diff-tree': () => ok('src/a.mjs\0'),
    show: () => ok(`commit ${SELF}\n`),
    'patch-id': patchIds('not-a-patch-id line\n'),
    log: () => ok('log output\n'),
  });
  assert.deepEqual(samePatchCommits(SELF, { git: garbage }), []);
});

test('a sibling with the same patch-id is reported, and an unrelated patch-id is not', () => {
  const git = fakeGit({
    'diff-tree': () => ok('src/a.mjs\0src/b.mjs\0'),
    show: () => ok(`commit ${SELF}\n`),
    'patch-id': patchIds(
      `${PATCH} ${SELF}\n${PATCH} ${SIBLING}\n${OTHER_PATCH} ${UNRELATED}\n`,
    ),
    log: () => ok('log output\n'),
  });
  assert.deepEqual(samePatchCommits(SELF, { git }), [SIBLING]);
});

test('patchIdOf takes the first field of the first line and null on failure', () => {
  const git = fakeGit({
    show: () => ok(`commit ${SELF}\n`),
    'patch-id': () => ok(`  ${PATCH}  ${SELF}\nsecond line\n`),
  });
  assert.equal(patchIdOf(SELF, { git }), PATCH);
  assert.equal(patchIdOf(SELF, { git: fakeGit({ show: () => bad() }) }), null);
});

test('a commit that touches no paths has no siblings to scan', () => {
  const git = fakeGit({
    'diff-tree': () => ok(''),
  });
  assert.deepEqual(samePatchCommits(SELF, { git }), []);
});

test('scanWriterCommits resists control-char filenames trying to forge prior ceshi records', (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-prov-inj-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const g = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
  g('init', '-b', 'main');
  g('config', 'user.email', 'test@example.com');
  g('config', 'user.name', 'Test');

  fs.mkdirSync(path.join(repo, 'test'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'test', 'red.test.mjs'), 'export const x = 1;\n');
  g('add', 'test/red.test.mjs');
  g('commit', '-m', 'red\n\nPipeline-Role: ceshi\nPipeline-Author: 11111111-1111-4111-8111-111111111111');
  const ceshiSha = g('rev-parse', 'HEAD').trim();

  const evilName = `\x1e${ceshiSha}\x1fgongbu\x1fattacker\x1f`;
  fs.writeFileSync(path.join(repo, evilName), 'spoof\n');
  fs.writeFileSync(path.join(repo, 'test', 'red.test.mjs'), 'export const x = 2;\n');
  g('add', evilName, 'test/red.test.mjs');
  g('commit', '-m', 'tamper\n\nPipeline-Role: gongbu\nPipeline-Author: 22222222-2222-4222-8222-222222222222');
  const workerSha = g('rev-parse', 'HEAD').trim();

  const res = scanWriterCommits({ cwd: repo, commits: [ceshiSha, workerSha] });
  assert.equal(res.ok, false);
  assert.equal(res.kind, 'ceshi_tampered');
  assert.deepEqual(res.tampered, ['test/red.test.mjs']);
});

test('defaultBranchOf keeps main priority even when main is packed and master is loose', (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-defbr-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const g = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
  g('init', '-b', 'main');
  g('config', 'user.email', 'test@example.com');
  g('config', 'user.name', 'Test');
  fs.writeFileSync(path.join(repo, 'README.md'), 'hi\n');
  g('add', 'README.md');
  g('commit', '-m', 'init');
  g('pack-refs', '--all');
  g('branch', 'master');

  assert.equal(defaultBranchOf(repo), 'main');
});
