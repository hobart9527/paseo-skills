import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { extractFailingTestNames } from '../lib/verify-runner.mjs';
import { recordReview, findReviewSignoff, inspectCleanDriftMerge, isCleanDisjointDriftMerge } from '../lib/review-record.mjs';
import { runTier2Verify } from '../tier2-verify.mjs';
import { runTier2Ship } from '../lib/merge-ops.mjs';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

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

test('tier2-ship allows unrelated dirty files on base and fails fast on overlapping dirty files', async (t) => {
  const { repo, wt } = initRepoWithWorktree(t, 'pipe-dirty-');
  fs.writeFileSync(path.join(wt, 'ok.test.mjs'), "import test from 'node:test'; import assert from 'node:assert/strict'; test('ok', () => assert.equal(1, 1));\n");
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

  // New overlapping change on src/b.js while main has dirty src/b.js -> fails fast at precheck BEFORE verify runs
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
  assert.equal(failRes.data.reasonCode, 'MAIN_DIRTY_OVERLAP');
  assert.deepEqual(failRes.data.overlappingFiles, ['src/b.js']);
  assert.equal(fs.existsSync(marker), false, 'verify must not run when main has overlapping dirty files');
});

test('tier2-ship with drifted main does not treat main-only dirty files as overlaps; branch-changed dirty file still blocks', async (t) => {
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
  assert.equal(okRes.data.merge.driftedSynced, true);
  assert.deepEqual(okRes.data.merge.untouchedBaseDirtyFiles, ['e2e/run.js']);
  assert.equal(fs.readFileSync(path.join(repo, 'e2e/run.js'), 'utf8'), 'export const run = 2;\n// wip\n');

  // Drift again, but this time the branch itself changes the file main has dirty -> real overlap, still blocked
  fs.writeFileSync(path.join(repo, 'DESIGN.md'), '# Design v2\n');
  git(repo, 'add', 'DESIGN.md');
  git(repo, 'commit', '-qm', 'main: design drift');
  fs.writeFileSync(path.join(wt, 'e2e/run.js'), 'export const run = 3;\n');
  git(wt, 'add', 'e2e/run.js');
  git(wt, 'commit', '-qm', 'feat: change e2e run');

  const failRes = await ship();
  assert.equal(failRes.status, 3);
  assert.equal(failRes.data.stage, 'precheck');
  assert.equal(failRes.data.reasonCode, 'MAIN_DIRTY_OVERLAP');
  assert.deepEqual(failRes.data.overlappingFiles, ['e2e/run.js']);
  assert.equal(fs.readFileSync(path.join(repo, 'e2e/run.js'), 'utf8'), 'export const run = 2;\n// wip\n');
});

test('clean disjoint merge-tree sync carries PASS forward; overlapping merge emits scopedReviewHint; manual edits invalidate', async (t) => {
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

  git(wtOverlap, 'merge', '--no-edit', 'main');
  const ver = await runTier2Verify(['main', '--verify', 'node --test ok.test.mjs', '--cwd', wtOverlap, '--json'], { cwd: wtOverlap, quiet: true });
  assert.equal(ver.data.verdict, 'REVIEW_REQUIRED');
  assert.equal(ver.data.reasonCode, 'REVIEW_REQUIRED');
  assert.deepEqual(ver.data.scopedReviewHint?.overlapFiles, ['src/b.js']);
  assert.equal(ver.data.scopedReviewHint?.priorReviewedSha, overlapReviewed);
  assert.ok(ver.data.advisories.some((a) => a.startsWith('SCOPED_MERGE_REVIEW:')));
});

test('tier2-verify --allow-preexisting-baseline-fail waives only failures reproduced on base and rejects new failures', async (t) => {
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

  // Without flag -> fails with structured reasonCode and actionable nextAction
  const strictRes = await runTier2Verify(['main', '--verify', 'node --test suite.test.mjs', '--cwd', wtFeat, '--json'], { cwd: wtFeat, quiet: true });
  assert.equal(strictRes.status, 1);
  assert.equal(strictRes.data.reasonCode, 'VERIFY_FAILED');
  assert.deepEqual(strictRes.data.verifyResults[0].failingTests, ['preexisting red']);
  assert.match(strictRes.data.nextAction, /--allow-preexisting-baseline-fail/);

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
