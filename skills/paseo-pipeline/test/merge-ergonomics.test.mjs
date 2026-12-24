import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { extractFailingTestNames } from '../lib/verify-runner.mjs';
import { recordReview, findReviewSignoff, inspectCleanDriftMerge, isCleanDisjointDriftMerge, cleanDriftMergeCarry } from '../lib/review-record.mjs';
import { runTier2Verify } from '../tier2-verify.mjs';
import { runTier2Ship } from '../lib/merge-ops.mjs';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const GATE_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'pre-merge-commit-gate.mjs');
const OK_TEST = "import test from 'node:test'; import assert from 'node:assert/strict'; test('ok', () => assert.equal(1, 1));\n";
const PAD = ['export const b = 2;', ...Array.from({ length: 8 }, (_, i) => `export const pad${i} = ${i};`), 'export const tail = 0;'].join('\n') + '\n';

function initRepoWithWorktree(t, prefix) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repo = path.join(tmp, 'repo');
  const wt = path.join(tmp, 'wt-feat');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'DESIGN.md'), '# Design\n');
  fs.writeFileSync(path.join(repo, 'src/a.js'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(repo, 'src/b.js'), 'export const b = 2;\n');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 't');
  git(repo, 'config', 'user.email', 't@t');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'init');
  git(repo, 'worktree', 'add', '-q', '-b', 'feat/demo', wt, 'main');
  return { tmp, repo, wt };
}

test('extractFailingTestNames parses node:test, vitest/jest, pytest, and go test outputs', () => {
  const out = [
    '\x1b[31m✖ failing tests:\x1b[0m',
    '✖ SCEN-VIC-18 文件卡片：四态 (37.36ms)',
    'not ok 2 - legacy fallback mismatch # fail',
    '--- FAIL: TestSettlementRound (0.01s)',
    'FAILED tests/test_billing.py::test_tax - AssertionError',
    'FAIL packages/web/test/foo.test.tsx',
    '● Invoice tooltip shows reason',
  ].join('\n');
  assert.deepEqual(extractFailingTestNames(out), [
    'Invoice tooltip shows reason',
    'SCEN-VIC-18 文件卡片：四态',
    'TestSettlementRound',
    'legacy fallback mismatch',
    'packages/web/test/foo.test.tsx',
    'tests/test_billing.py::test_tax',
  ]);
});

// A numbered multi-line file; `edit` maps 1-based line numbers to replacement values.
const numbered = (edit = {}, count = 20) => Array.from({ length: count }, (_, i) => `l${i + 1}=${edit[i + 1] ?? i + 1}`).join('\n') + '\n';

test('chained drift syncs compare against the newest synced base: a later overlap with a changed patch never carries PASS', (t) => {
  const { repo, wt } = initRepoWithWorktree(t, 'pipe-chain-carry-');
  fs.writeFileSync(path.join(repo, 'src/shared.js'), numbered());
  git(repo, 'add', 'src/shared.js');
  git(repo, 'commit', '-qm', 'main: add shared');
  git(wt, 'merge', '-q', '--ff-only', 'main');
  fs.writeFileSync(path.join(wt, 'src/shared.js'), numbered({ 12: 'branch' }));
  git(wt, 'commit', '-qam', 'feat: line 12');
  const reviewed = git(wt, 'rev-parse', 'HEAD');
  recordReview({ cwd: wt, mode: 'tier2', verdict: 'PASS', reviewer: 'anchasi-chain', sha: reviewed });

  // Sync 1: base touches an unrelated file -> disjoint, PASS carries
  fs.writeFileSync(path.join(repo, 'src/other.js'), 'export const other = 1;\n');
  git(repo, 'add', 'src/other.js');
  git(repo, 'commit', '-qm', 'main: unrelated');
  git(wt, 'merge', '-q', '--no-edit', 'main');
  assert.equal(cleanDriftMergeCarry(wt, reviewed, git(wt, 'rev-parse', 'HEAD'), { baseRef: 'main' })?.overlapFiles.length, 0);

  // Sync 2: base edits line 10, inside the reviewed hunk's context -> overlap must be seen through the FIRST sync's disjoint files
  fs.writeFileSync(path.join(repo, 'src/shared.js'), numbered({ 10: 'base' }));
  git(repo, 'commit', '-qam', 'main: line 10');
  git(wt, 'merge', '-q', '--no-edit', 'main');
  const chained = git(wt, 'rev-parse', 'HEAD');
  const info = inspectCleanDriftMerge(wt, reviewed, chained, { baseRef: 'main' });
  assert.equal(info.clean, true);
  assert.equal(info.syncs, 2);
  assert.deepEqual(info.overlapFiles, ['src/shared.js']);
  assert.equal(info.patchUnchanged, false);
  assert.equal(cleanDriftMergeCarry(wt, reviewed, chained, { baseRef: 'main' }), null);
  assert.equal(findReviewSignoff({ cwd: wt, sha: chained, mode: 'tier2', baseRef: 'main' }), null, 'the changed patch must go to scoped review, not inherit PASS');
});

test('autostash preview also covers the index: a staged edit the landing would clobber stops at precheck with nothing modified', async (t) => {
  const { repo, wt } = initRepoWithWorktree(t, 'pipe-index-preview-');
  fs.writeFileSync(path.join(repo, 'src/pad.js'), numbered({}, 14));
  git(repo, 'add', 'src/pad.js');
  git(repo, 'commit', '-qm', 'main: add pad');
  git(wt, 'merge', '-q', '--ff-only', 'main');
  fs.writeFileSync(path.join(wt, 'src/pad.js'), numbered({ 1: 'incoming' }, 14));
  fs.writeFileSync(path.join(wt, 'ok.test.mjs'), OK_TEST);
  git(wt, 'add', '.');
  git(wt, 'commit', '-qm', 'feat: line 1');

  // Another session staged a line-1 edit, then put line 1 back in the worktree and kept editing line 12 there.
  // The worktree half merges cleanly; the staged half collides with the incoming line-1 change.
  fs.writeFileSync(path.join(repo, 'src/pad.js'), numbered({ 1: 'staged' }, 14));
  git(repo, 'add', 'src/pad.js');
  const wip = numbered({ 12: 'wip' }, 14);
  fs.writeFileSync(path.join(repo, 'src/pad.js'), wip);
  assert.deepEqual([git(repo, 'diff', '--cached', '--name-only'), git(repo, 'diff', '--name-only')], ['src/pad.js', 'src/pad.js']);

  const res = await runTier2Ship(['main', '--verify', 'node --test ok.test.mjs', '--cwd', wt, '--json'], { cwd: wt, quiet: true });
  assert.equal(res.status, 3, JSON.stringify(res.data));
  assert.equal(res.data.stage, 'precheck');
  assert.equal(res.data.reasonCode, 'MAIN_DIRTY_CONFLICT');
  assert.deepEqual(res.data.overlappingFiles, ['src/pad.js']);
  assert.equal(fs.readFileSync(path.join(repo, 'src/pad.js'), 'utf8'), wip, 'the other session\'s worktree edits stay as found');
  assert.deepEqual([git(repo, 'diff', '--cached', '--name-only'), git(repo, 'diff', '--name-only')], ['src/pad.js', 'src/pad.js'], 'staged and unstaged halves stay as found');
  assert.equal(git(repo, 'stash', 'list'), '');
  assert.notEqual(git(repo, 'rev-parse', 'HEAD'), git(wt, 'rev-parse', 'HEAD'), 'base did not move');
});

test('an unstaged-only overlap in the base worktree lands via autostash and comes back unstaged', async (t) => {
  const { repo, wt } = initRepoWithWorktree(t, 'pipe-autostash-unstaged-');
  fs.writeFileSync(path.join(repo, 'src/pad.js'), numbered());
  git(repo, 'add', 'src/pad.js');
  git(repo, 'commit', '-qm', 'main: add pad');
  git(wt, 'merge', '-q', '--ff-only', 'main');
  fs.writeFileSync(path.join(wt, 'src/pad.js'), numbered({ 20: 'incoming' }));
  fs.writeFileSync(path.join(wt, 'ok.test.mjs'), OK_TEST);
  git(wt, 'add', '.');
  git(wt, 'commit', '-qm', 'feat: line 20');

  // Nothing staged: the stash still carries an (empty) index commit, which must not read as an index conflict
  const wip = numbered({ 1: 'wip' });
  fs.writeFileSync(path.join(repo, 'src/pad.js'), wip);
  // [staged files, unstaged files] — `git status --porcelain` loses its leading column to the trimmed `git` helper
  const stagedVsUnstaged = () => [git(repo, 'diff', '--cached', '--name-only'), git(repo, 'diff', '--name-only')];
  assert.deepEqual(stagedVsUnstaged(), ['', 'src/pad.js']);

  const res = await runTier2Ship(['main', '--verify', 'node --test ok.test.mjs', '--cwd', wt, '--json'], { cwd: wt, quiet: true });
  assert.equal(res.status, 0, JSON.stringify(res.data));
  assert.equal(res.data.stage, 'shipped');
  assert.equal(res.data.merge.baseAutostash.reapplied, true);
  assert.equal(git(repo, 'rev-parse', 'HEAD'), res.data.merge.mergedSha);
  assert.equal(fs.readFileSync(path.join(repo, 'src/pad.js'), 'utf8'), numbered({ 1: 'wip', 20: 'incoming' }));
  assert.deepEqual(stagedVsUnstaged(), ['', 'src/pad.js'], "the other session's edit comes back unstaged");
  assert.equal(git(repo, 'stash', 'list'), '');
});

test('an untracked file the landing would create stops at precheck: stash cannot set untracked files aside', async (t) => {
  const { repo, wt } = initRepoWithWorktree(t, 'pipe-untracked-collision-');
  fs.writeFileSync(path.join(wt, 'ok.test.mjs'), OK_TEST);
  git(wt, 'add', '.');
  git(wt, 'commit', '-qm', 'feat: add test');
  fs.writeFileSync(path.join(repo, 'ok.test.mjs'), 'mine\n');
  const marker = path.join(path.dirname(wt), 'should-not-run.log');
  const res = await runTier2Ship(['main', '--verify', `node -e "require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')"`, '--cwd', wt, '--json'], { cwd: wt, quiet: true });
  assert.equal(res.status, 3, JSON.stringify(res.data));
  assert.equal(res.data.stage, 'precheck');
  assert.equal(res.data.reasonCode, 'MAIN_DIRTY_CONFLICT');
  assert.deepEqual(res.data.overlappingFiles, ['ok.test.mjs']);
  assert.equal(fs.existsSync(marker), false, 'verify must not run when the fast-forward is certain to be refused');
  assert.equal(fs.readFileSync(path.join(repo, 'ok.test.mjs'), 'utf8'), 'mine\n');
  assert.equal(git(repo, 'stash', 'list'), '');
});

test('a HUMAN_ACCEPT tip keeps the merge-time sync, so recorded acceptance survives drift that changes the patch', async (t) => {
  const { repo, wt } = initRepoWithWorktree(t, 'pipe-accept-drift-');
  fs.writeFileSync(path.join(repo, 'src/shared.js'), numbered());
  git(repo, 'add', 'src/shared.js');
  git(repo, 'commit', '-qm', 'main: add shared');
  git(wt, 'merge', '-q', '--ff-only', 'main');
  fs.writeFileSync(path.join(wt, 'src/shared.js'), numbered({ 12: 'branch' }));
  fs.writeFileSync(path.join(wt, 'ok.test.mjs'), OK_TEST);
  git(wt, 'add', '.');
  git(wt, 'commit', '-qm', 'feat: line 12');
  recordReview({ cwd: wt, mode: 'tier2', verdict: 'HUMAN_ACCEPT', reviewer: 'human', sha: git(wt, 'rev-parse', 'HEAD'), reason: 'User explicitly accepted the remaining finding in chat' });

  // Base edits line 10, inside the accepted hunk's context: a machine PASS would need a scoped review here
  fs.writeFileSync(path.join(repo, 'src/shared.js'), numbered({ 10: 'base' }));
  git(repo, 'commit', '-qam', 'main: line 10');

  const res = await runTier2Ship(['main', '--verify', 'node --test ok.test.mjs', '--cwd', wt, '--json'], { cwd: wt, quiet: true });
  assert.equal(res.status, 0, JSON.stringify(res.data));
  assert.equal(Boolean(res.data.preSyncedDrift), false);
  assert.equal(res.data.merge.driftedSynced, true);
  assert.equal(res.data.merge.driftVerified, true);
  assert.equal(git(repo, 'rev-parse', 'HEAD'), res.data.merge.mergedSha);
});

test('dirty-base preview runs against the drift-synced landing tree, not the pre-sync branch tip', async (t) => {
  const { repo, wt } = initRepoWithWorktree(t, 'pipe-preview-sync-');
  fs.writeFileSync(path.join(repo, 'src/pad.js'), numbered());
  git(repo, 'add', 'src/pad.js');
  git(repo, 'commit', '-qm', 'main: add pad');
  git(wt, 'merge', '-q', '--ff-only', 'main');
  fs.writeFileSync(path.join(wt, 'src/pad.js'), numbered({ 20: 'incoming' }));
  fs.writeFileSync(path.join(wt, 'ok.test.mjs'), OK_TEST);
  git(wt, 'add', '.');
  git(wt, 'commit', '-qm', 'feat: line 20');

  // Base drifts on line 2; the other session stages a line-1 edit whose context includes that line-2 drift.
  // Against the pre-sync branch tip that context is missing (false conflict); on the landing tree it fits.
  fs.writeFileSync(path.join(repo, 'src/pad.js'), numbered({ 2: 'base-drift' }));
  git(repo, 'commit', '-qam', 'main: line 2 drift');
  fs.writeFileSync(path.join(repo, 'src/pad.js'), numbered({ 1: 'staged', 2: 'base-drift' }));
  git(repo, 'add', 'src/pad.js');

  const res = await runTier2Ship(['main', '--verify', 'node --test ok.test.mjs', '--cwd', wt, '--json'], { cwd: wt, quiet: true });
  assert.equal(res.status, 0, JSON.stringify(res.data));
  assert.equal(res.data.preSyncedDrift, true);
  assert.equal(res.data.merge.baseAutostash.reapplied, true);
  assert.equal(git(repo, 'rev-parse', 'HEAD'), res.data.merge.mergedSha);
  assert.equal(fs.readFileSync(path.join(repo, 'src/pad.js'), 'utf8'), numbered({ 1: 'staged', 2: 'base-drift', 20: 'incoming' }));
  assert.deepEqual([git(repo, 'diff', '--cached', '--name-only'), git(repo, 'diff', '--name-only')], ['src/pad.js', ''], 'the edit stays staged');
  assert.equal(git(repo, 'stash', 'list'), '');
});

test('tier2-ship allows unrelated dirty files on base; conflicting dirty overlap stops at precheck untouched; reconcilable overlap lands via autostash', async (t) => {
  const { repo, wt } = initRepoWithWorktree(t, 'pipe-dirty-');
  fs.writeFileSync(path.join(wt, 'ok.test.mjs'), OK_TEST);
  fs.writeFileSync(path.join(wt, 'src/a.js'), 'export const a = 10;\n');
  git(wt, 'add', '.');
  git(wt, 'commit', '-qm', 'feat: update a');

  // Unrelated dirty doc on main -> allowed and preserved untouched
  fs.writeFileSync(path.join(repo, 'DESIGN.md'), '# Design (WIP unrelated)\n');
  const okRes = await runTier2Ship(['main', '--verify', 'node --test ok.test.mjs', '--cwd', wt, '--json'], { cwd: wt, quiet: true });
  assert.equal(okRes.status, 0, JSON.stringify(okRes.data));
  assert.equal(okRes.data.ok, true);
  assert.deepEqual(okRes.data.merge.untouchedBaseDirtyFiles, ['DESIGN.md']);
  assert.equal(fs.readFileSync(path.join(repo, 'DESIGN.md'), 'utf8'), '# Design (WIP unrelated)\n');

  // Same-line overlap with another session's uncommitted edit: Git could only resolve it as a conflict, so fail fast
  // at precheck BEFORE verify runs and leave the base worktree exactly as found
  const wt2 = path.join(path.dirname(wt), 'wt-feat2');
  git(repo, 'worktree', 'add', '-q', '-b', 'feat/overlap', wt2, 'main');
  fs.writeFileSync(path.join(wt2, 'src/b.js'), 'export const b = 20;\n');
  git(wt2, 'add', 'src/b.js');
  git(wt2, 'commit', '-qm', 'feat: update b');

  fs.writeFileSync(path.join(repo, 'src/b.js'), 'export const b = 999;\n');
  const marker = path.join(path.dirname(wt), 'should-not-run.log');
  const failRes = await runTier2Ship(['main', '--verify', `node -e "require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')"`, '--cwd', wt2, '--json'], { cwd: wt2, quiet: true });
  assert.equal(failRes.status, 3);
  assert.equal(failRes.data.stage, 'precheck');
  assert.equal(failRes.data.reasonCode, 'MAIN_DIRTY_CONFLICT');
  assert.deepEqual(failRes.data.overlappingFiles, ['src/b.js']);
  assert.equal(fs.existsSync(marker), false, 'verify must not run when main has conflicting dirty files');
  assert.equal(fs.readFileSync(path.join(repo, 'src/b.js'), 'utf8'), 'export const b = 999;\n');
  assert.equal(git(repo, 'stash', 'list'), '', 'a predicted conflict must not create a stash');

  // Overlap Git can reconcile: the branch edits the last line of src/pad.js while another session keeps a STAGED edit on its first line
  fs.writeFileSync(path.join(repo, 'src/pad.js'), PAD);
  git(repo, 'add', 'src/pad.js');
  git(repo, 'commit', '-qm', 'main: add pad');
  const wt3 = path.join(path.dirname(wt), 'wt-autostash');
  git(repo, 'worktree', 'add', '-q', '-b', 'feat/autostash', wt3, 'main');
  fs.writeFileSync(path.join(wt3, 'src/pad.js'), PAD.replace('export const tail = 0;', 'export const tail = 1;'));
  fs.writeFileSync(path.join(wt3, 'ok.test.mjs'), OK_TEST);
  git(wt3, 'add', '.');
  git(wt3, 'commit', '-qm', 'feat: tail of pad');
  fs.writeFileSync(path.join(repo, 'src/pad.js'), PAD.replace('export const b = 2;', 'export const b = 99;'));
  git(repo, 'add', 'src/pad.js');

  const landRes = await runTier2Ship(['main', '--verify', 'node --test ok.test.mjs', '--cwd', wt3, '--json'], { cwd: wt3, quiet: true });
  assert.equal(landRes.status, 0, JSON.stringify(landRes.data));
  assert.equal(landRes.data.stage, 'shipped');
  assert.deepEqual(landRes.data.merge.baseAutostash, { files: 1, reapplied: true, stashSha: landRes.data.merge.baseAutostash.stashSha });
  assert.equal(git(repo, 'rev-parse', 'HEAD'), landRes.data.merge.mergedSha);
  const landed = fs.readFileSync(path.join(repo, 'src/pad.js'), 'utf8');
  assert.ok(landed.startsWith('export const b = 99;\n') && landed.endsWith('export const tail = 1;\n'), landed);
  assert.equal(git(repo, 'status', '--porcelain', '--', 'src/pad.js'), 'M  src/pad.js', "the other session's edit stays staged");
  assert.equal(fs.readFileSync(path.join(repo, 'src/b.js'), 'utf8'), 'export const b = 999;\n', 'unrelated dirty files survive the round trip');
  assert.equal(git(repo, 'stash', 'list'), '', 'the autostash entry is dropped after a clean re-apply');
});

test('tier2-ship with drifted main does not treat main-only dirty files as overlaps; a conflicting branch-changed dirty file still stops at precheck', async (t) => {
  const { repo, wt } = initRepoWithWorktree(t, 'pipe-dirty-drift-');
  fs.writeFileSync(path.join(wt, 'ok.test.mjs'), "import test from 'node:test'; import assert from 'node:assert/strict'; test('ok', () => assert.equal(1, 1));\n");
  git(wt, 'add', '.');
  git(wt, 'commit', '-qm', 'feat: add test');

  // Main drifts on e2e/run.js (the branch never touches it), then keeps editing that same file uncommitted
  fs.mkdirSync(path.join(repo, 'e2e'));
  fs.writeFileSync(path.join(repo, 'e2e/run.js'), 'export const run = 2;\n');
  git(repo, 'add', 'e2e/run.js');
  git(repo, 'commit', '-qm', 'main: e2e drift');
  fs.appendFileSync(path.join(repo, 'e2e/run.js'), '// wip\n');

  const ship = () => runTier2Ship(['main', '--verify', 'node --test ok.test.mjs', '--cwd', wt, '--json'], { cwd: wt, quiet: true });
  const okRes = await ship();
  assert.equal(okRes.status, 0, JSON.stringify(okRes.data));
  assert.equal(okRes.data.preSyncedDrift, true, 'drift is synced before verify instead of failing the merge afterwards');
  assert.equal(okRes.data.verify.tip, okRes.data.merge.mergedSha);
  assert.deepEqual(okRes.data.merge.untouchedBaseDirtyFiles, ['e2e/run.js']);
  assert.equal(fs.readFileSync(path.join(repo, 'e2e/run.js'), 'utf8'), 'export const run = 2;\n// wip\n');

  // Drift again, and this time the branch edits the same line main has dirty -> real conflict, still stopped at precheck
  fs.writeFileSync(path.join(repo, 'DESIGN.md'), '# Design v2\n');
  git(repo, 'add', 'DESIGN.md');
  git(repo, 'commit', '-qm', 'main: design drift');
  fs.writeFileSync(path.join(repo, 'e2e/run.js'), 'export const run = 999;\n// wip\n');
  fs.writeFileSync(path.join(wt, 'e2e/run.js'), 'export const run = 3;\n');
  git(wt, 'add', 'e2e/run.js');
  git(wt, 'commit', '-qm', 'feat: change e2e run');
  const featTip = git(wt, 'rev-parse', 'HEAD');

  const failRes = await ship();
  assert.equal(failRes.status, 3);
  assert.equal(failRes.data.stage, 'precheck');
  assert.equal(failRes.data.reasonCode, 'MAIN_DIRTY_CONFLICT');
  assert.deepEqual(failRes.data.overlappingFiles, ['e2e/run.js']);
  assert.equal(fs.readFileSync(path.join(repo, 'e2e/run.js'), 'utf8'), 'export const run = 999;\n// wip\n');
  assert.equal(git(wt, 'rev-parse', 'HEAD'), featTip, 'nothing is synced when the base worktree conflict is predicted');
});

test('clean merge-tree sync carries PASS forward while the patch-id holds (disjoint or same-file), a context-changing sync emits scopedReviewHint, manual edits invalidate', async (t) => {
  const { repo, wt } = initRepoWithWorktree(t, 'pipe-merge-carry-');

  // Branch touches src/a.js and gets PASS
  fs.writeFileSync(path.join(wt, 'src/a.js'), 'export const a = 2;\n');
  git(wt, 'add', 'src/a.js');
  git(wt, 'commit', '-qm', 'feat: change a');
  const reviewedSha = git(wt, 'rev-parse', 'HEAD');
  recordReview({ cwd: wt, mode: 'tier2', verdict: 'PASS', reviewer: 'anchasi-1', sha: reviewedSha });

  // Main advances on disjoint file src/b.js
  fs.writeFileSync(path.join(repo, 'src/b.js'), 'export const b = 3;\n');
  git(repo, 'add', 'src/b.js');
  git(repo, 'commit', '-qm', 'main: change b');

  // Clean disjoint merge into feat/demo
  git(wt, 'merge', '--no-edit', 'main');
  const disjointMergeSha = git(wt, 'rev-parse', 'HEAD');
  assert.equal(isCleanDisjointDriftMerge(wt, reviewedSha, disjointMergeSha), false, 'missing baseRef must fail closed');
  assert.equal(isCleanDisjointDriftMerge(wt, reviewedSha, disjointMergeSha, { baseRef: 'main' }), true);
  const carried = findReviewSignoff({ cwd: wt, sha: disjointMergeSha, mode: 'tier2', baseRef: 'main' });
  assert.equal(carried?.verdict, 'PASS');
  assert.equal(carried?.carriedVia, 'clean-drift-merge');

  // Clean disjoint merge from an unrelated side branch (NOT an ancestor of main) -> must FAIL CLOSED
  const wtSide = path.join(path.dirname(wt), 'wt-side');
  git(repo, 'worktree', 'add', '-q', '-b', 'feat/side-unreviewed', wtSide, `${reviewedSha}~1`);
  fs.writeFileSync(path.join(wtSide, 'src/side.js'), 'export const unreviewed = true;\n');
  git(wtSide, 'add', 'src/side.js');
  git(wtSide, 'commit', '-qm', 'side: unreviewed commit');
  const sideSha = git(wtSide, 'rev-parse', 'HEAD');
  const wtMergedSide = path.join(path.dirname(wt), 'wt-merged-side');
  git(repo, 'worktree', 'add', '-q', '-b', 'feat/merge-side', wtMergedSide, reviewedSha);
  git(wtMergedSide, 'merge', '--no-edit', sideSha);
  const mergedSideSha = git(wtMergedSide, 'rev-parse', 'HEAD');
  assert.equal(inspectCleanDriftMerge(wtMergedSide, reviewedSha, mergedSideSha, { baseRef: 'main' }).reason, 'non-base-merge');
  assert.equal(findReviewSignoff({ cwd: wtMergedSide, sha: mergedSideSha, mode: 'tier2', baseRef: 'main' }), null);

  // Now simulate a manual edit inside a merge commit -> must NOT carry PASS
  const wtManual = path.join(path.dirname(wt), 'wt-manual');
  git(repo, 'worktree', 'add', '-q', '-b', 'feat/manual', wtManual, `${reviewedSha}`);
  fs.writeFileSync(path.join(wtManual, 'src/c.js'), 'export const c = 1;\n');
  git(wtManual, 'add', 'src/c.js');
  git(wtManual, 'commit', '-qm', 'feat: add c');
  const manualReviewedSha = git(wtManual, 'rev-parse', 'HEAD');
  recordReview({ cwd: wtManual, mode: 'tier2', verdict: 'PASS', reviewer: 'anchasi-2', sha: manualReviewedSha });
  git(wtManual, 'merge', '--no-commit', '--no-ff', 'main');
  fs.writeFileSync(path.join(wtManual, 'src/a.js'), 'export const a = 999;\n'); // smuggled edit
  git(wtManual, 'add', 'src/a.js');
  git(wtManual, 'commit', '-qm', 'merge with smuggled edit');
  const manualMergeSha = git(wtManual, 'rev-parse', 'HEAD');
  assert.equal(inspectCleanDriftMerge(wtManual, manualReviewedSha, manualMergeSha, { baseRef: 'main' }).reason, 'manual-merge-edits');
  assert.equal(findReviewSignoff({ cwd: wtManual, sha: manualMergeSha, mode: 'tier2', baseRef: 'main' }), null);

  // Overlapping clean auto-merge -> must NOT auto-PASS, but emits scopedReviewHint with exact overlap file
  const padBase = 'export const b = 2;\n' + Array.from({ length: 8 }, (_, i) => `export const pad${i} = ${i};`).join('\n') + '\nexport const tail = 0;\n';
  fs.writeFileSync(path.join(repo, 'src/b.js'), padBase);
  git(repo, 'add', 'src/b.js');
  git(repo, 'commit', '-qm', 'main: pad b for non-conflicting overlap');
  const overlapBase = git(repo, 'rev-parse', 'HEAD');

  const wtOverlap = path.join(path.dirname(wt), 'wt-overlap');
  git(repo, 'worktree', 'add', '-q', '-b', 'feat/overlap-merge', wtOverlap, overlapBase);
  fs.writeFileSync(path.join(wtOverlap, 'src/b.js'), padBase.replace('export const tail = 0;', 'export const tail = 1;'));
  fs.writeFileSync(path.join(wtOverlap, 'src/only-feat.js'), 'export const only = 1;\n');
  fs.writeFileSync(path.join(wtOverlap, 'src/auth.js'), 'export const authorize = () => true;\n');
  fs.writeFileSync(path.join(wtOverlap, 'ok.test.mjs'), "import test from 'node:test'; import assert from 'node:assert/strict'; test('ok', () => assert.equal(1, 1));\n");
  git(wtOverlap, 'add', '.');
  git(wtOverlap, 'commit', '-qm', 'feat: overlap tail of b and add auth');
  const overlapReviewed = git(wtOverlap, 'rev-parse', 'HEAD');
  recordReview({ cwd: wtOverlap, mode: 'tier2', verdict: 'PASS', reviewer: 'anchasi-3', sha: overlapReviewed });

  // Advance main on the TOP of src/b.js (disjoint hunk, overlapping file)
  fs.writeFileSync(path.join(repo, 'src/b.js'), padBase.replace('export const b = 2;', 'export const b = 99;'));
  git(repo, 'add', 'src/b.js');
  git(repo, 'commit', '-qm', 'main: update top of b');

  // Same file on both sides, different hunks: clean auto-merge AND the branch patch is unchanged -> PASS carries, no re-review
  git(wtOverlap, 'merge', '--no-edit', 'main');
  const carriedSha = git(wtOverlap, 'rev-parse', 'HEAD');
  assert.equal(cleanDriftMergeCarry(wtOverlap, overlapReviewed, carriedSha, { baseRef: 'main' })?.patchUnchanged, true);
  const carriedOverlap = findReviewSignoff({ cwd: wtOverlap, sha: carriedSha, mode: 'tier2', baseRef: 'main' });
  assert.equal(carriedOverlap?.carriedVia, 'clean-drift-merge');
  assert.equal(carriedOverlap?.patchUnchanged, true);
  const ver = await runTier2Verify(['main', '--verify', 'node --test ok.test.mjs', '--cwd', wtOverlap, '--json'], { cwd: wtOverlap, quiet: true });
  assert.equal(ver.data.verdict, 'PASS', JSON.stringify(ver.data.advisories));
  assert.equal(ver.data.reviewSignoff?.carriedVia, 'clean-drift-merge');
  assert.equal(ver.data.scopedReviewHint, undefined);
  assert.ok(ver.data.advisories.some((a) => a.startsWith('REVIEW_CARRIED_CLEAN_MERGE:') && a.includes('patch-id unchanged')));

  // Base then edits a line INSIDE the reviewed hunk's context (second sync in a row): still a clean auto-merge, but the
  // branch patch is no longer the reviewed one -> scoped review on the overlap file only
  fs.writeFileSync(path.join(repo, 'src/b.js'), padBase.replace('export const b = 2;', 'export const b = 99;').replace('export const pad6 = 6;', 'export const pad6 = 60;'));
  git(repo, 'add', 'src/b.js');
  git(repo, 'commit', '-qm', 'main: pad6 next to tail');
  git(wtOverlap, 'merge', '--no-edit', 'main');
  const contextSha = git(wtOverlap, 'rev-parse', 'HEAD');
  const contextInfo = inspectCleanDriftMerge(wtOverlap, overlapReviewed, contextSha, { baseRef: 'main' });
  assert.equal(contextInfo.clean, true);
  assert.equal(contextInfo.syncs, 2, 'the carry check walks the whole chain of drift syncs');
  assert.equal(contextInfo.patchUnchanged, false);
  const scoped = await runTier2Verify(['main', '--verify', 'node --test ok.test.mjs', '--cwd', wtOverlap, '--json'], { cwd: wtOverlap, quiet: true });
  assert.equal(scoped.data.verdict, 'REVIEW_REQUIRED');
  assert.equal(scoped.data.reasonCode, 'REVIEW_REQUIRED');
  assert.deepEqual(scoped.data.scopedReviewHint?.overlapFiles, ['src/b.js']);
  assert.equal(scoped.data.scopedReviewHint?.priorReviewedSha, carriedSha);
  assert.ok(scoped.data.advisories.some((a) => a.startsWith('SCOPED_MERGE_REVIEW:')));
});

test('tier2-ship syncs drift before verify, carries PASS over the unchanged patch, verifies once, and the pre-push gate lets the landed merge through', async (t) => {
  const { repo, wt } = initRepoWithWorktree(t, 'pipe-sync-first-');
  // A padded shared file so base and branch can edit different ends of it without conflicting
  fs.writeFileSync(path.join(repo, 'src/b.js'), PAD);
  git(repo, 'add', 'src/b.js');
  git(repo, 'commit', '-qm', 'main: pad b');
  git(wt, 'merge', '-q', '--ff-only', 'main');
  const counter = path.join(path.dirname(wt), 'verify-runs.log');
  fs.writeFileSync(path.join(wt, 'count.test.mjs'), `import test from 'node:test'; import fs from 'node:fs'; test('counts verify runs', () => fs.appendFileSync(${JSON.stringify(counter)}, 'run\\n'));\n`);
  fs.writeFileSync(path.join(wt, 'src/b.js'), PAD.replace('export const tail = 0;', 'export const tail = 1;'));
  fs.writeFileSync(path.join(wt, 'src/auth.js'), 'export const authorize = () => true;\n'); // hard-risk class: review is required
  git(wt, 'add', '.');
  git(wt, 'commit', '-qm', 'feat: tail of b plus auth');
  const reviewed = git(wt, 'rev-parse', 'HEAD');
  recordReview({ cwd: wt, mode: 'tier2', verdict: 'PASS', reviewer: 'anchasi-sync', sha: reviewed });
  const remoteBase = git(repo, 'rev-parse', 'HEAD');

  // Base moves on the same file, other end, and that commit is still local-only (never pushed)
  fs.writeFileSync(path.join(repo, 'src/b.js'), PAD.replace('export const b = 2;', 'export const b = 99;'));
  git(repo, 'add', 'src/b.js');
  git(repo, 'commit', '-qm', 'main: top of b');
  const baseDrift = git(repo, 'rev-parse', 'HEAD');

  const res = await runTier2Ship(['main', '--verify', 'node --test count.test.mjs', '--cwd', wt, '--json'], { cwd: wt, quiet: true });
  assert.equal(res.status, 0, JSON.stringify(res.data));
  assert.equal(res.data.stage, 'shipped');
  assert.equal(res.data.preSyncedDrift, true);
  assert.equal(res.data.verify.tip, res.data.merge.mergedSha, 'verify ran on the exact commit that landed');
  assert.equal(res.data.verify.reviewSignoff?.carriedVia, 'clean-drift-merge');
  assert.equal(fs.readFileSync(counter, 'utf8').trim().split('\n').length, 1, 'verify runs exactly once, on the synced tree');
  assert.equal(git(repo, 'rev-parse', 'HEAD'), res.data.merge.mergedSha);
  assert.equal(git(repo, 'rev-list', '--parents', '-1', 'HEAD'), `${res.data.merge.mergedSha} ${reviewed} ${baseDrift}`);

  // pre-push sees remote..local = the sync merge plus the unpushed base commit; the pre-sync PASS must still count
  const gate = spawnSync(process.execPath, [GATE_SCRIPT, '--hook=pre-push'], {
    cwd: repo,
    input: `refs/heads/main ${res.data.merge.mergedSha} refs/heads/main ${remoteBase}\n`,
    encoding: 'utf8',
  });
  assert.equal(gate.status, 0, gate.stderr);
});

test('tier2-verify proves failures against base on every run; --allow-preexisting-baseline-fail waives only with the user\'s reason and never a new failure', async (t) => {
  const { repo, wt } = initRepoWithWorktree(t, 'pipe-baseline-');
  // Put one pre-existing failing test on main
  fs.writeFileSync(
    path.join(repo, 'suite.test.mjs'),
    `import test from 'node:test';
import assert from 'node:assert/strict';
test('preexisting red', () => assert.equal(1, 2));
test('always green', () => assert.equal(1, 1));
`
  );
  git(repo, 'add', 'suite.test.mjs');
  git(repo, 'commit', '-qm', 'main: add red baseline test');

  const wtFeat = path.join(path.dirname(wt), 'wt-base-ok');
  git(repo, 'worktree', 'add', '-q', '-b', 'feat/base-ok', wtFeat, 'main');
  fs.writeFileSync(path.join(wtFeat, 'src/a.js'), 'export const a = 42;\n');
  git(wtFeat, 'add', 'src/a.js');
  git(wtFeat, 'commit', '-qm', 'feat: unrelated change');

  // Without the flag the base comparison still runs, so the stop carries its own proof, but nothing is waived without the user
  const strictRes = await runTier2Verify(['main', '--verify', 'node --test suite.test.mjs', '--cwd', wtFeat, '--json'], { cwd: wtFeat, quiet: true });
  assert.equal(strictRes.status, 1);
  assert.equal(strictRes.data.verdict, 'FAIL');
  assert.equal(strictRes.data.reasonCode, 'VERIFY_FAILED');
  assert.deepEqual(strictRes.data.verifyResults[0].failingTests, ['preexisting red']);
  assert.equal(strictRes.data.verifyResults[0].baselineWaived, undefined);
  assert.equal(strictRes.data.verifyResults[0].baselineCheck.matched, true);
  assert.match(strictRes.data.nextAction, /Ask the user whether to land over them/);
  assert.match(strictRes.data.nextAction, /--allow-preexisting-baseline-fail/);
  assert.ok(strictRes.data.advisories.some((a) => a.startsWith('PRE_EXISTING_BASELINE_FAIL:') && a.includes("user's explicit acceptance")));

  // Bare reason rejected
  const badReason = await runTier2Verify(['main', '--verify', 'node --test suite.test.mjs', '--allow-preexisting-baseline-fail', 'ok', '--cwd', wtFeat, '--json'], { cwd: wtFeat, quiet: true });
  assert.equal(badReason.status, 2);

  // Explicit reason + failure reproduced on base -> PASS with baselineWaived advisory
  const waivedRes = await runTier2Verify(['main', '--verify', 'node --test suite.test.mjs', '--allow-preexisting-baseline-fail', 'User accepted pre-existing baseline failure on main', '--cwd', wtFeat, '--json'], { cwd: wtFeat, quiet: true });
  assert.equal(waivedRes.status, 0, JSON.stringify(waivedRes.data));
  assert.equal(waivedRes.data.verdict, 'PASS');
  assert.equal(waivedRes.data.verifyResults[0].baselineWaived, true);
  assert.ok(waivedRes.data.advisories.some((a) => a.startsWith('PRE_EXISTING_BASELINE_FAIL:')));

  // Subsequent strict run WITHOUT flag must NOT reuse baseline-waived cache
  const strictAgain = await runTier2Verify(['main', '--verify', 'node --test suite.test.mjs', '--cwd', wtFeat, '--json'], { cwd: wtFeat, quiet: true });
  assert.equal(strictAgain.status, 1);
  assert.equal(strictAgain.data.reasonCode, 'VERIFY_FAILED');
  assert.equal(strictAgain.data.verifyCached, false);

  // Adding a NEW failing test must NOT be waived
  fs.writeFileSync(
    path.join(wtFeat, 'suite.test.mjs'),
    `import test from 'node:test';
import assert from 'node:assert/strict';
test('preexisting red', () => assert.equal(1, 2));
test('new regression', () => assert.equal(3, 4));
`
  );
  git(wtFeat, 'add', 'suite.test.mjs');
  git(wtFeat, 'commit', '-qm', 'feat: introduce new failure');
  // ...and without the flag the new failure is named outright instead of hiding behind "ask the user"
  const newFailStrict = await runTier2Verify(['main', '--verify', 'node --test suite.test.mjs', '--cwd', wtFeat, '--json'], { cwd: wtFeat, quiet: true });
  assert.equal(newFailStrict.status, 1);
  assert.equal(newFailStrict.data.reasonCode, 'NEW_FAILURES_VS_BASELINE');
  assert.deepEqual(newFailStrict.data.verifyResults[0].baselineCheck.newFailures, ['new regression']);
  const newFailRes = await runTier2Verify(['main', '--verify', 'node --test suite.test.mjs', '--allow-preexisting-baseline-fail', 'User accepted pre-existing baseline failure on main', '--cwd', wtFeat, '--json'], { cwd: wtFeat, quiet: true });
  assert.equal(newFailRes.status, 1);
  assert.equal(newFailRes.data.reasonCode, 'NEW_FAILURES_VS_BASELINE');
  assert.deepEqual(newFailRes.data.verifyResults[0].baselineCheck.newFailures, ['new regression']);
});

test('recordReview exposes hardCapReached without magic numbers', (t) => {
  const { wt } = initRepoWithWorktree(t, 'pipe-hardcap-');
  const makeCommit = (n) => {
    fs.writeFileSync(path.join(wt, 'src/a.js'), `export const a = ${n};\n`);
    git(wt, 'add', 'src/a.js');
    git(wt, 'commit', '-qm', `c${n}`);
    return git(wt, 'rev-parse', 'HEAD');
  };
  const s1 = makeCommit(10);
  const s2 = makeCommit(20);
  const s3 = makeCommit(30);
  const r1 = recordReview({ cwd: wt, mode: 'tier2', verdict: 'BLOCKED', reviewer: 'a1', sha: s1, counts: { p0: 0, p1: 2, p2: 0 } });
  const r2 = recordReview({ cwd: wt, mode: 'tier2', verdict: 'BLOCKED', reviewer: 'a1', sha: s2, counts: { p0: 0, p1: 1, p2: 0 } });
  const r3 = recordReview({ cwd: wt, mode: 'tier2', verdict: 'BLOCKED', reviewer: 'a1', sha: s3, counts: { p0: 0, p1: 1, p2: 0 } });
  assert.equal(r1.hardCapReached, false);
  assert.equal(r2.hardCapReached, false);
  assert.equal(r2.converging, true);
  assert.equal(r3.hardCapReached, true);
  assert.equal(r3.budgetExhausted, true);
});

test('pre-push gate avoids receipt/scale deadlocks while keeping hard-risk and BLOCKED checks strict', (t) => {
  const { repo } = initRepoWithWorktree(t, 'pipe-gate-deadlock-');
  const gateScript = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'pre-merge-commit-gate.mjs');
  const baseSha = git(repo, 'rev-parse', 'HEAD');

  // 1) Pure scale-only commit (6 plain files, no hard risk) -> WARN and allow push
  for (let i = 1; i <= 6; i += 1) {
    fs.writeFileSync(path.join(repo, `src/scale${i}.js`), `export const s${i} = ${i};\n`);
  }
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'chore: 6 plain helper files');
  const scaleSha = git(repo, 'rev-parse', 'HEAD');
  const scaleRes = spawnSync(process.execPath, [gateScript, '--hook=pre-push'], {
    cwd: repo,
    input: `refs/heads/main ${scaleSha} refs/heads/main ${baseSha}\n`,
    encoding: 'utf8',
  });
  assert.equal(scaleRes.status, 0, scaleRes.stderr);
  assert.match(scaleRes.stderr, /WARN.*scale-only/);

  // 2) Unsigned high-risk auth commit -> still blocked
  fs.mkdirSync(path.join(repo, 'src/auth'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src/auth/check.js'), 'export const authorize = () => true;\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'feat(auth): add authorize');
  const authSha = git(repo, 'rev-parse', 'HEAD');
  const authBlocked = spawnSync(process.execPath, [gateScript, '--hook=pre-push'], {
    cwd: repo,
    input: `refs/heads/main ${authSha} refs/heads/main ${scaleSha}\n`,
    encoding: 'utf8',
  });
  assert.equal(authBlocked.status, 1);
  assert.match(authBlocked.stderr, /risk: auth/);

  // 3) Signed-off high-risk commit WITHOUT paseo-tier2-verify.json -> allowed (Deadlock 1 fixed)
  recordReview({ cwd: repo, mode: 'tier2', verdict: 'PASS', reviewer: 'anchasi-gate', sha: authSha });
  const authSigned = spawnSync(process.execPath, [gateScript, '--hook=pre-push'], {
    cwd: repo,
    input: `refs/heads/main ${authSha} refs/heads/main ${scaleSha}\n`,
    encoding: 'utf8',
  });
  assert.equal(authSigned.status, 0, authSigned.stderr);

  // 4) Subsequent BLOCKED verdict on the same branch -> blocked again
  recordReview({ cwd: repo, mode: 'tier2', verdict: 'BLOCKED', reviewer: 'anchasi-gate', sha: authSha });
  const reBlocked = spawnSync(process.execPath, [gateScript, '--hook=pre-push'], {
    cwd: repo,
    input: `refs/heads/main ${authSha} refs/heads/main ${scaleSha}\n`,
    encoding: 'utf8',
  });
  assert.equal(reBlocked.status, 1);
});
