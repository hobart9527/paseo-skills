import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PIPELINE_ROOT = path.resolve(TEST_DIR, '..');
const REPO_ROOT = path.resolve(PIPELINE_ROOT, '..', '..');
const CLI = path.join(PIPELINE_ROOT, 'pipeline-run.mjs');

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runCli(args, { cwd = REPO_ROOT, env = {} } = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, PIPELINE_TELEMETRY: '0', ...env },
  });
}

function git(cwd, args) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout.trim();
}

function initGitRepo(dir) {
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test User']);
  fs.writeFileSync(path.join(dir, 'README.md'), '# Sample\n', 'utf8');
  git(dir, ['add', 'README.md']);
  git(dir, ['commit', '-m', 'init']);
}

test('SCEN-HSP-01 scorecard aggregates real telemetry/reviews and filters dirty fixture rows', () => {
  const tmp = mkTmp('paseo-hsp01-');
  const repo = path.join(tmp, 'real-app');
  fs.mkdirSync(repo, { recursive: true });
  initGitRepo(repo);

  const now = Date.now();
  const telFile = path.join(tmp, 'metrics.jsonl');
  const rows = [
    // Polluted fixture rows (must be filtered out)
    { ts: now - 1000, event: 'spec_amended', repo: 'repo' },
    { ts: now - 1000, event: 'change_start', verdict: 'spec', dispatchMode: 'delegated_wave', cwd: '/tmp/paseo-test-123/proj' },
    { ts: now - 1000, event: 'tool_guard', action: 'deny', reasonCode: 'worktree_concurrency_conflict', cwd: '/var/folders/xx/fixtures/proj' },
    { ts: now - 1000, event: 'watchdog', repo: 'paseo-test-abc' },
    // Out-of-window row (10 days old)
    { ts: now - 10 * 86_400_000, event: 'spec_amended', repo: 'real-app' },
    // Valid clean rows
    { ts: now - 3600_000, event: 'spec_amended', repo: 'real-app' },
    { ts: now - 3500_000, event: 'unbound_feature_drift', repo: 'real-app' },
    { ts: now - 3400_000, event: 'lite_high_risk', repo: 'real-app' },
    { ts: now - 3300_000, event: 'change_start', verdict: 'lite', dispatchMode: 'fast_path_inline', repo: 'real-app' },
    { ts: now - 3200_000, event: 'change_start', verdict: 'spec', dispatchMode: 'delegated_wave', repo: 'real-app' },
    { ts: now - 3100_000, event: 'change_turn_audit', sourceFilesAhead: 2, delegated: false, repo: 'real-app' },
    { ts: now - 3000_000, event: 'change_turn_audit', sourceFilesAhead: 6, delegated: true, repo: 'real-app' },
    { ts: now - 2900_000, event: 'wave_dispatch', dispatchMode: 'parallel_reader', repo: 'real-app' },
    { ts: now - 2800_000, event: 'wave_dispatch', dispatchMode: 'queued_dag', repo: 'real-app' },
    { ts: now - 2750_000, event: 'tool_guard', action: 'allow', reasonCode: 'same_worktree_lease_admitted', dispatchMode: 'queued_dag', repo: 'real-app' },
    { ts: now - 2700_000, event: 'tool_guard', action: 'allow', reasonCode: 'same_worktree_lease_admitted', dispatchMode: 'direct_lease', repo: 'real-app' },
    { ts: now - 2600_000, event: 'tool_guard', action: 'deny', reasonCode: 'worktree_concurrency_conflict', repo: 'real-app' },
    { ts: now - 2500_000, event: 'tool_guard', action: 'rewrite', reasonCode: 'sanitize_paseo', repo: 'real-app' },
    { ts: now - 2400_000, event: 'provider_circuit_breaker', action: 'trip', repo: 'real-app' },
    { ts: now - 2300_000, event: 'tier2_verify', ok: true, durationMs: 1200, repo: 'real-app' },
    { ts: now - 2200_000, event: 'tier2_verify', ok: true, durationMs: 3800, repo: 'real-app' },
    { ts: now - 2100_000, event: 'watchdog', action: 'reviewer_stalled', repo: 'real-app' },
    { ts: now - 2000_000, event: 'merge_train', verdict: 'landed', ok: true, repo: 'real-app' },
    { ts: now - 1900_000, event: 'step_budget_exceeded', count: 90, repo: 'real-app' },
    // Legitimate repo names starting with "repo" must NOT be falsely filtered (even when run from /tmp)
    { ts: now - 1800_000, event: 'change_start', verdict: 'spec', dispatchMode: 'delegated_wave', repo: 'reporting-service' },
    { ts: now - 1700_000, event: 'change_start', verdict: 'lite', dispatchMode: 'fast_path_inline', repo: 'repository-api' },
  ];
  fs.writeFileSync(telFile, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');

  const reviewLedger = path.join(repo, '.git', 'paseo-reviews.jsonl');
  const reviews = [
    // Branch A: R1 PASS
    { ts: now - 5000_000, mode: 'tier2', branch: 'feat/a', verdict: 'PASS', reviewer: 'codex', sha: 'aaa1' },
    // Branch B: R1 BLOCKED -> R2 PASS (warm convergence)
    { ts: now - 4000_000, mode: 'tier2', branch: 'feat/b', verdict: 'BLOCKED', reviewer: 'codex', sha: 'bbb1' },
    { ts: now - 3900_000, mode: 'tier2', branch: 'feat/b', verdict: 'PASS', reviewer: 'codex', sha: 'bbb2' },
    // Branch C: R1 BLOCKED -> R2 HUMAN_ACCEPT (escape)
    { ts: now - 3000_000, mode: 'tier2', branch: 'feat/c', verdict: 'BLOCKED', reviewer: 'codex', sha: 'ccc1' },
    { ts: now - 2900_000, mode: 'tier2', branch: 'feat/c', verdict: 'HUMAN_ACCEPT', reviewer: 'human', sha: 'ccc2' },
    // Incremental watermark (excluded from final rounds)
    { ts: now - 2800_000, mode: 'tier2', branch: 'feat/c', verdict: 'PASS', reviewer: 'codex', sha: 'ccc0', incremental: true },
  ];
  fs.writeFileSync(reviewLedger, `${reviews.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');

  try {
    const before = fs.readFileSync(telFile, 'utf8');
    // Global mode (no --repo) run from tmp dir verifies bare repo names are not resolved against /tmp and dropped.
    const globalRes = runCli(['scorecard', '--telemetry', telFile, '--days', '7', '--json'], { cwd: tmp });
    assert.equal(globalRes.status, 0, globalRes.stderr);
    const globalData = JSON.parse(globalRes.stdout);
    assert.equal(globalData.repoFilter, null);
    assert.equal(globalData.telemetry.filteredFixtureRows, 4);
    assert.equal(globalData.telemetry.filteredOtherRepoRows, 0);
    assert.equal(globalData.telemetry.outOfWindowRows, 1);
    assert.equal(globalData.telemetry.cleanRows, 21);
    assert.deepEqual(globalData.d2.changeStart, { total: 4, lite: 2, spec: 2, fastPathInline: 2, delegatedWave: 2 });

    // Explicit --repo isolates telemetry to the target repository while keeping its review ledger stats.
    const res = runCli(['scorecard', '--telemetry', telFile, '--repo', repo, '--days', '7', '--json'], { cwd: tmp });
    assert.equal(res.status, 0, res.stderr);
    const data = JSON.parse(res.stdout);
    assert.equal(data.repoFilter, fs.realpathSync(repo));
    assert.equal(data.telemetry.filteredFixtureRows, 4);
    assert.equal(data.telemetry.filteredOtherRepoRows, 2);
    assert.equal(data.telemetry.outOfWindowRows, 1);
    assert.equal(data.telemetry.cleanRows, 19);
    assert.deepEqual(data.d1, { specAmended: 1, unboundFeatureDrift: 1, liteHighRisk: 1 });
    assert.deepEqual(data.d2.changeStart, { total: 2, lite: 1, spec: 1, fastPathInline: 1, delegatedWave: 1 });
    assert.equal(data.d2.changeTurnAudit.delegationRate, 50);
    assert.equal(data.d2.changeTurnAudit.largeDelegationRate, 100);
    assert.deepEqual(data.d2.waveDispatch, { total: 3, directLease: 1, queuedDag: 1, queuedEnqueued: 1, parallelReader: 1 });
    assert.equal(data.d2.leaseConflicts, 1);
    assert.equal(data.d2.providerCircuitBreaker, 1);
    assert.equal(data.d3.reviews.totalRounds, 5);
    assert.equal(data.d3.reviews.branches, 3);
    assert.equal(data.d3.reviews.incrementalWatermarks, 1);
    assert.equal(data.d3.reviews.r1PassRate, 33.3);
    assert.equal(data.d3.reviews.warmConvergenceRate, 50);
    assert.equal(data.d3.reviews.humanAcceptEscapeRate, 33.3);
    assert.equal(data.d3.reviews.avgRoundsToClose, 1.67);
    assert.equal(data.d3.tier2Verify.count, 2);
    assert.equal(data.d3.tier2Verify.p50Ms, 1200);
    assert.equal(data.d3.tier2Verify.p90Ms, 3800);
    assert.equal(data.d4.watchdogEvents, 1);
    assert.deepEqual(data.d4.mergeTrain, { total: 1, landed: 1, failed: 0 });
    assert.equal(data.d5.stepBudgetExceeded, 1);
    assert.equal(data.d5.toolGuard.deny, 1);
    assert.equal(data.d5.toolGuard.rewrite, 1);
    assert.equal(fs.readFileSync(telFile, 'utf8'), before, 'scorecard must remain read-only');

    const mdRes = runCli(['scorecard', '--telemetry', telFile, '--repo', repo, '--days', '7']);
    assert.equal(mdRes.status, 0, mdRes.stderr);
    assert.match(mdRes.stdout, /\| Dim \| Metric \| Value \| Note \|/);
    assert.match(mdRes.stdout, /filteredFixtureRows=4/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('SCEN-HSP-02 scorecard honestly reports null/UNVERIFIED when empty and counts D7 LOC only in paseo-skills', () => {
  const tmp = mkTmp('paseo-hsp02-');
  const otherRepo = path.join(tmp, 'other-repo');
  fs.mkdirSync(otherRepo, { recursive: true });
  initGitRepo(otherRepo);

  try {
    const emptyRes = runCli(['scorecard', '--telemetry', path.join(tmp, 'missing.jsonl'), '--repo', otherRepo, '--json']);
    assert.equal(emptyRes.status, 0, emptyRes.stderr);
    const d = JSON.parse(emptyRes.stdout);
    assert.equal(d.telemetry.exists, false);
    assert.equal(d.d2.changeTurnAudit.delegationRate, null);
    assert.equal(d.d3.reviews.r1PassRate, null);
    assert.equal(d.d3.tier2Verify.p50Ms, null);
    assert.equal(d.d5.tokenCostPerChange, null);
    assert.equal(d.d7.productionLoc, null);

    const mdRes = runCli(['scorecard', '--telemetry', path.join(tmp, 'missing.jsonl'), '--repo', otherRepo]);
    assert.equal(mdRes.status, 0);
    assert.match(mdRes.stdout, /UNVERIFIED/);

    const selfRes = runCli(['scorecard', '--telemetry', path.join(tmp, 'missing.jsonl'), '--repo', REPO_ROOT, '--json']);
    assert.equal(selfRes.status, 0, selfRes.stderr);
    const selfData = JSON.parse(selfRes.stdout);
    assert.equal(selfData.d7.targetLoc, 7000);
    assert.equal(typeof selfData.d7.productionLoc, 'number');
    assert.ok(selfData.d7.productionLoc > 1000);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('SCEN-HSP-03 proof-of-work assembles complete evidence packet for clean verified branch', () => {
  const tmp = mkTmp('paseo-hsp03-');
  const repo = path.join(tmp, 'pow-clean');
  fs.mkdirSync(repo, { recursive: true });
  initGitRepo(repo);
  git(repo, ['checkout', '-b', 'feat/demo']);

  const changeDir = path.join(repo, 'openspec', 'changes', 'demo-chg');
  fs.mkdirSync(path.join(changeDir, 'specs', 'demo'), { recursive: true });
  fs.writeFileSync(path.join(changeDir, 'proposal.md'), '# Demo\n\n## Amendments\n- adjusted threshold\n', 'utf8');
  fs.writeFileSync(path.join(changeDir, 'specs', 'demo', 'spec.md'), '#### Scenario: SCEN-DM-01 works\n- **WHEN** called\n- **THEN** ok\n', 'utf8');
  fs.writeFileSync(path.join(changeDir, 'tasks.md'), '## 1. Phase\n- [x] 1.1 T-01 Done\n  - Write scope: src/app.mjs\n  - Verify with: node --test\n  - Scenarios: SCEN-DM-01\n', 'utf8');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'test'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'app.mjs'), 'export const authToken = true;\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'test', 'app.test.mjs'), '// SCEN-DM-01\nimport assert from "node:assert"; assert.ok(true);\n', 'utf8');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'feat: demo']);
  const headSha = git(repo, ['rev-parse', 'HEAD']);
  const treeSha = git(repo, ['rev-parse', 'HEAD^{tree}']);

  fs.writeFileSync(path.join(repo, '.git', 'paseo-change-binding.json'), JSON.stringify({ mode: 'openspec', change: 'demo-chg', amendmentCount: 1 }), 'utf8');
  fs.writeFileSync(path.join(repo, '.git', 'paseo-tier2-verify.json'), JSON.stringify({
    tip: headSha,
    treeSha,
    allVerifyPassed: true,
    closureRequested: true,
    closureOk: true,
    verifyResults: [{ command: 'node --test', durationMs: 420, ok: true }],
  }), 'utf8');
  fs.writeFileSync(path.join(repo, '.git', 'paseo-reviews.jsonl'), `${JSON.stringify({
    ts: Date.now(), mode: 'tier2', branch: 'feat/demo', verdict: 'PASS', reviewer: 'codex', sha: headSha, counts: { p0: 0, p1: 0, p2: 1 },
  })}\n`, 'utf8');

  const outFile = path.join(tmp, 'pow.md');
  try {
    const res = runCli(['proof-of-work', 'main', '--cwd', repo, '--write', outFile, '--json']);
    assert.equal(res.status, 0, res.stderr);
    const pow = JSON.parse(res.stdout);
    assert.equal(pow.readyToShip, true);
    assert.equal(pow.identity.branch, 'feat/demo');
    assert.equal(pow.identity.commitsAhead, 1);
    assert.equal(pow.identity.clean, true);
    assert.equal(pow.identity.bindingMode, 'openspec');
    assert.equal(pow.identity.change, 'demo-chg');
    assert.equal(pow.identity.amendmentCount, 1);
    assert.deepEqual(pow.contract.tasks, { done: 1, total: 1, deferred: 0, uncheckedIds: [] });
    assert.deepEqual(pow.contract.scenarios, [{ id: 'SCEN-DM-01', testFiles: ['test/app.test.mjs'] }]);
    assert.equal(pow.verify.main.status, 'MATCH');
    assert.equal(pow.verify.main.closureRequested, true);
    assert.equal(pow.verify.main.durationMs, 420);
    assert.equal(pow.riskAndReview.signoff.ok, true);
    assert.equal(pow.riskAndReview.reviews.length, 1);
    assert.ok(pow.diffFootprint.fileCount >= 2);
    assert.ok(fs.existsSync(outFile));
    assert.match(fs.readFileSync(outFile, 'utf8'), /SCEN-DM-01/);

    // Non-closure HEAD receipt must NOT advertise readyToShip: true.
    fs.writeFileSync(path.join(repo, '.git', 'paseo-tier2-verify.json'), JSON.stringify({
      tip: headSha,
      treeSha,
      allVerifyPassed: true,
      closureRequested: false,
      closureOk: null,
      verifyResults: [{ command: 'node --test', durationMs: 420, ok: true }],
    }), 'utf8');
    const noClosureRes = runCli(['proof-of-work', 'main', '--cwd', repo, '--json']);
    assert.equal(noClosureRes.status, 0, noClosureRes.stderr);
    const noClosurePow = JSON.parse(noClosureRes.stdout);
    assert.equal(noClosurePow.readyToShip, false);
    assert.ok(noClosurePow.warnings.some((w) => w.code === 'VERIFY_CLOSURE_MISSING'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('SCEN-HSP-04 proof-of-work surfaces blocking warnings for dirty tree, stale receipt, missing review, incomplete tasks, and UI changes', () => {
  const tmp = mkTmp('paseo-hsp04-');
  const repo = path.join(tmp, 'pow-gaps');
  fs.mkdirSync(repo, { recursive: true });
  initGitRepo(repo);
  git(repo, ['checkout', '-b', 'feat/gaps']);

  const changeDir = path.join(repo, 'openspec', 'changes', 'gaps-chg');
  fs.mkdirSync(path.join(changeDir, 'specs', 'gaps'), { recursive: true });
  fs.writeFileSync(path.join(changeDir, 'tasks.md'), '## 1. Phase\n- [ ] 1.1 T-01 Pending\n  - Write scope: src/auth.tsx\n  - Verify with: node --test\n', 'utf8');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'auth.tsx'), 'export const Login = () => null;\n', 'utf8');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'feat: gaps']);
  fs.writeFileSync(path.join(repo, '.git', 'paseo-change-binding.json'), JSON.stringify({ mode: 'openspec', change: 'gaps-chg' }), 'utf8');
  fs.writeFileSync(path.join(repo, '.git', 'paseo-tier2-verify.json'), JSON.stringify({ tip: '0000000000000000000000000000000000000000', allVerifyPassed: true }), 'utf8');
  // Dirty worktree
  fs.writeFileSync(path.join(repo, 'src', 'dirty.ts'), 'export const x = 1;\n', 'utf8');

  try {
    const res = runCli(['proof-of-work', 'main', '--cwd', repo, '--json']);
    assert.equal(res.status, 0, res.stderr);
    const pow = JSON.parse(res.stdout);
    assert.equal(pow.readyToShip, false);
    const codes = new Set(pow.warnings.map((w) => w.code));
    assert.ok(codes.has('DIRTY_WORKTREE'));
    assert.ok(codes.has('VERIFY_STALE'));
    assert.ok(codes.has('REVIEW_UNSATISFIED'));
    assert.ok(codes.has('INCOMPLETE_TASKS'));
    assert.ok(codes.has('UI_EVIDENCE_MISSING'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('SCEN-HSP-05 architecture principles doc, entry docs, and SKILL.md stay aligned', () => {
  const principles = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'architecture', 'harness-principles-and-north-star.md'), 'utf8');
  for (const needle of [
    'github/spec-kit',
    'OpenSpec',
    'obra/superpowers',
    'Stripe Minions',
    'mini-SWE-agent',
    'BMAD-METHOD',
    'gastown',
    'beads',
    'symphony',
    'OpenHands',
    'Guides & Sensors',
    'D1', 'D2', 'D3', 'D4', 'D5', 'D6', 'D7', 'D8',
    '7,000',
    'Wave 1', 'Wave 2', 'Wave 3',
  ]) {
    assert.ok(principles.includes(needle), `principles doc missing "${needle}"`);
  }

  const arch = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'ARCHITECTURE.md'), 'utf8');
  assert.match(arch, /ADR-0021/);
  assert.match(arch, /harness-principles-and-north-star\.md/);
  assert.match(arch, /2026-12-25/);

  const adrReadme = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'adr', 'README.md'), 'utf8');
  assert.match(adrReadme, /harness-principles-and-north-star\.md/);

  const skill = fs.readFileSync(path.join(PIPELINE_ROOT, 'SKILL.md'), 'utf8');
  assert.match(skill, /`scorecard/);
  assert.match(skill, /`proof-of-work/);
});

test('proof-of-work blocks unresolved BLOCKED review rounds even when risk-scan is clean and clears after PASS', () => {
  const tmp = mkTmp('paseo-pow-blocked-');
  const repo = path.join(tmp, 'pow-blocked');
  fs.mkdirSync(repo, { recursive: true });
  initGitRepo(repo);
  git(repo, ['checkout', '-b', 'feat/low-risk']);

  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'greet.mjs'), 'export const greet = () => "hi";\n', 'utf8');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'feat: add greet helper']);
  const headSha = git(repo, ['rev-parse', 'HEAD']);
  const treeSha = git(repo, ['rev-parse', 'HEAD^{tree}']);

  fs.writeFileSync(path.join(repo, '.git', 'paseo-change-binding.json'), JSON.stringify({ mode: 'none', reason: 'low-risk helper' }), 'utf8');
  fs.writeFileSync(path.join(repo, '.git', 'paseo-tier2-verify.json'), JSON.stringify({
    tip: headSha,
    treeSha,
    allVerifyPassed: true,
    closureRequested: true,
    closureOk: true,
    verifyResults: [{ command: 'node --test', durationMs: 120, ok: true }],
  }), 'utf8');
  const ledgerPath = path.join(repo, '.git', 'paseo-reviews.jsonl');
  fs.writeFileSync(ledgerPath, `${JSON.stringify({
    ts: Date.now() - 1000, mode: 'tier2', branch: 'feat/low-risk', verdict: 'BLOCKED', reviewer: 'codex', sha: '1'.repeat(40), counts: { p0: 0, p1: 1, p2: 0 },
  })}\n`, 'utf8');

  try {
    const blockedRes = runCli(['proof-of-work', 'main', '--cwd', repo, '--json']);
    assert.equal(blockedRes.status, 0, blockedRes.stderr);
    const blockedPow = JSON.parse(blockedRes.stdout);
    assert.equal(blockedPow.riskAndReview.reviewRequired, false);
    assert.equal(blockedPow.readyToShip, false);
    assert.ok(blockedPow.warnings.some((w) => w.code === 'REVIEW_BLOCKED_UNRESOLVED'));

    // An incremental checkpoint PASS watermark must NOT retire an unresolved final BLOCKED verdict.
    fs.appendFileSync(ledgerPath, `${JSON.stringify({
      ts: Date.now() - 500, mode: 'tier2', branch: 'feat/low-risk', verdict: 'PASS', incremental: true, reviewer: 'codex', sha: headSha, counts: { p0: 0, p1: 0, p2: 0 },
    })}\n`, 'utf8');
    const incRes = runCli(['proof-of-work', 'main', '--cwd', repo, '--json']);
    assert.equal(incRes.status, 0, incRes.stderr);
    const incPow = JSON.parse(incRes.stdout);
    assert.equal(incPow.riskAndReview.reviewRequired, false);
    assert.equal(incPow.readyToShip, false);
    assert.ok(incPow.warnings.some((w) => w.code === 'REVIEW_BLOCKED_UNRESOLVED'));

    fs.appendFileSync(ledgerPath, `${JSON.stringify({
      ts: Date.now(), mode: 'tier2', branch: 'feat/low-risk', verdict: 'PASS', reviewer: 'codex', sha: headSha, counts: { p0: 0, p1: 0, p2: 0 },
    })}\n`, 'utf8');
    const passRes = runCli(['proof-of-work', 'main', '--cwd', repo, '--json']);
    assert.equal(passRes.status, 0, passRes.stderr);
    const passPow = JSON.parse(passRes.stdout);
    assert.equal(passPow.readyToShip, true);
    assert.equal(passPow.warnings.some((w) => w.code === 'REVIEW_BLOCKED_UNRESOLVED'), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
