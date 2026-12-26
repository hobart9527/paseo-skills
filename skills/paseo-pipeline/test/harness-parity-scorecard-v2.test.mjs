import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { buildScorecard, renderScorecardMarkdown, summarizeUsageRows } from '../lib/scorecard.mjs';
import { compileWavePlan } from '../lib/wave-plan.mjs';
import { runEntropyGcData } from '../lib/entropy-gc.mjs';
import { buildProofOfWork } from '../lib/proof-of-work.mjs';

const SKILL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = path.resolve(SKILL_ROOT, '..', '..');
const PLUGIN_DIR = path.join(SKILL_ROOT, 'plugin');
const CLI = path.join(SKILL_ROOT, 'pipeline-run.mjs');
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...GIT_ENV, PIPELINE_TELEMETRY: '0' } }).trim();
const write = (root, rel, content) => {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  return full;
};
const readJsonl = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

function makeTempRepoWithFeat(t, name = 'hps', branch = 'feat/hps') {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `paseo-${name}-`));
  const repo = path.join(tmp, 'app');
  const wt = path.join(tmp, 'wt');
  const home = path.join(tmp, 'home');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  git(repo, ['init', '-b', 'main']);
  write(repo, 'src/index.mjs', 'export const ok = true;\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-qm', 'init']);
  git(repo, ['worktree', 'add', '-b', branch, wt, 'main']);
  return { tmp, repo, wt, home };
}

let outDir;
let stateMod;
let guardsMod;
let watchdogMod;

before(() => {
  const req = createRequire(path.join(PLUGIN_DIR, 'package.json'));
  const ts = req('typescript');
  outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-hps-build-'));
  fs.symlinkSync(path.join(PLUGIN_DIR, 'node_modules'), path.join(outDir, 'node_modules'));
  fs.mkdirSync(path.join(outDir, 'server'));
  for (const j of ['roles.json', 'policy.json']) {
    fs.copyFileSync(path.join(PLUGIN_DIR, 'server', j), path.join(outDir, 'server', j));
  }
  for (const name of ['config', 'state', 'guards', 'scheduler', 'watchdog', 'tools']) {
    const src = fs.readFileSync(path.join(PLUGIN_DIR, 'server', `${name}.ts`), 'utf8');
    const out = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } });
    fs.writeFileSync(path.join(outDir, 'server', `${name}.js`), out.outputText, 'utf8');
  }
  const load = createRequire(path.join(PLUGIN_DIR, 'package.json'));
  stateMod = load(path.join(outDir, 'server', 'state.js'));
  guardsMod = load(path.join(outDir, 'server', 'guards.js'));
  watchdogMod = load(path.join(outDir, 'server', 'watchdog.js'));
});

after(() => { if (outDir) fs.rmSync(outDir, { recursive: true, force: true }); });

test('SCEN-HPS-01: classifyCreateIntent propagates parentAgentId/via and checkAdmission honors parent-child exemption', (t) => {
  const { repo, wt, home } = makeTempRepoWithFeat(t, 'hps01');
  const store = new stateMod.ControlStateStore(home);
  const now = Date.now();
  // Active non-coordinator caller on feat/hps (title omits coordinator/尚书)
  store.upsertAgent({
    agentId: 'caller-1', parentAgentId: null, workspaceId: 'ws-1', cwd: wt,
    repoRoot: fs.realpathSync(repo), wtRoot: fs.realpathSync(wt), branch: 'feat/hps',
    role: null, access: 'writer', isOrchestrator: false, managed: false,
    providerPair: 'claude/sonnet', title: 'Investigate bug on feat/hps',
    startedAt: now, lastActivityAt: now, inTurn: true, stallHandled: false,
  });

  const intent = guardsMod.classifyCreateIntent({
    config: { cwd: wt, provider: 'codex', model: 'gpt-5', modeId: 'auto', title: '[Pipeline] gongbu fix a' },
    metadata: {
      'pipeline.control': {
        role: 'gongbu',
        via: 'wave_dispatch',
        parentAgentId: 'caller-1',
        writeScope: ['src/a.mjs'],
      },
    },
  }, home);

  assert.equal(intent.parentAgentId, 'caller-1');
  assert.equal(intent.via, 'wave_dispatch');
  assert.deepEqual(intent.writeScope, ['src/a.mjs']);
  assert.doesNotThrow(() => guardsMod.checkAdmission(wt, intent, store));

  // Unrelated writer without parentAgentId still hits worktree_concurrency_conflict
  const unrelated = guardsMod.classifyCreateIntent({
    config: { cwd: wt, provider: 'codex', model: 'gpt-5', modeId: 'auto', title: '[Pipeline] gongbu fix b' },
    metadata: { 'pipeline.control': { role: 'gongbu', via: 'wave_dispatch', writeScope: ['src/b.mjs'] } },
  }, home);
  assert.equal(unrelated.parentAgentId, undefined);
  assert.throws(() => guardsMod.checkAdmission(wt, unrelated, store), (err) => err.code === 'worktree_concurrency_conflict');
});

test('SCEN-HPS-02: active peer occupying wtRoot suppresses false Auto-continue while preserving single-agent behavior', async (t) => {
  const { tmp, repo, wt, home } = makeTempRepoWithFeat(t, 'hps02');
  const store = new stateMod.ControlStateStore(home);
  const telFile = path.join(tmp, 'metrics.jsonl');
  const prevTel = process.env.PIPELINE_TELEMETRY_FILE;
  process.env.PIPELINE_TELEMETRY_FILE = telFile;
  t.after(() => {
    if (prevTel === undefined) delete process.env.PIPELINE_TELEMETRY_FILE;
    else process.env.PIPELINE_TELEMETRY_FILE = prevTel;
  });

  write(wt, 'src/a.mjs', 'export const a = 1;\n');
  git(wt, ['add', '.']);
  git(wt, ['commit', '-qm', 'feat: add a']);
  const realRepo = fs.realpathSync(repo);
  const realWt = fs.realpathSync(wt);
  const now = Date.now();
  const sent = [];
  const paseo = {
    agents: {
      ref: (id) => ({
        send: async (msg) => { sent.push({ id, msg }); },
        timeline: { refetch: async () => ({ entries: [{ item: { type: 'assistant_message', text: '继续执行。' } }] }) },
      }),
    },
  };

  store.upsertAgent({
    agentId: 'parent-1', parentAgentId: null, workspaceId: 'ws-p', cwd: repo,
    repoRoot: realRepo, wtRoot: realRepo, branch: 'main', role: 'shangshu', access: 'reader', isOrchestrator: true,
    providerPair: 'claude/sonnet', title: 'main', startedAt: now, lastActivityAt: now, inTurn: true, stallHandled: false,
    activeWorktree: realWt, activeWorktreeUpdatedAt: now, lastTurnHead: null,
  });

  // Case A: peer active writer via findActiveInWorktree
  store.upsertAgent({
    agentId: 'peer-writer', parentAgentId: 'parent-1', workspaceId: 'ws-w', cwd: wt,
    repoRoot: realRepo, wtRoot: realWt, branch: 'feat/hps', role: 'gongbu', access: 'writer', isOrchestrator: false,
    providerPair: 'codex/gpt-5', title: 'worker', startedAt: now, lastActivityAt: now, inTurn: true, stallHandled: false,
  });
  const suppressedA = await watchdogMod.auditMainSessionTurn({ id: 'parent-1', cwd: repo }, store.getAgent('parent-1'), null, paseo, store);
  assert.deepEqual(suppressedA, { audited: false, continued: false });

  // Case B: detached sub-orchestrator occupying activeWorktree (isOrchestrator: true)
  store.touchAgent('peer-writer', { inTurn: false });
  store.upsertAgent({
    agentId: 'sub-orch', parentAgentId: 'parent-1', workspaceId: 'ws-s', cwd: repo,
    repoRoot: realRepo, wtRoot: realRepo, branch: 'main', role: 'shangshu', access: 'reader', isOrchestrator: true,
    providerPair: 'claude/sonnet', title: 'sub-coordinator', startedAt: now, lastActivityAt: now, inTurn: true, stallHandled: false,
    activeWorktree: realWt, activeWorktreeUpdatedAt: now,
  });
  const suppressedB = await watchdogMod.auditMainSessionTurn({ id: 'parent-1', cwd: repo }, store.getAgent('parent-1'), null, paseo, store);
  assert.deepEqual(suppressedB, { audited: false, continued: false });
  assert.equal(sent.length, 0);

  // Case C: single-agent sub-orchestrator alone proceeds and attributes delegated: true
  store.touchAgent('parent-1', { inTurn: false });
  const subRes = await watchdogMod.auditMainSessionTurn({ id: 'sub-orch', cwd: repo, parentAgentId: 'parent-1' }, store.getAgent('sub-orch'), null, paseo, store);
  assert.equal(subRes.audited, true);
  const audits = readJsonl(telFile).filter((r) => r.event === 'change_turn_audit');
  assert.equal(audits.at(-1)?.delegated, true);

  // Case D: dirty-tree single-agent parent Auto-continue still triggers when peers are idle
  store.touchAgent('sub-orch', { inTurn: false });
  store.touchAgent('parent-1', { lastTurnHead: git(wt, ['rev-parse', 'HEAD']) });
  write(wt, 'src/a.mjs', 'export const a = 2;\n');
  const contRes = await watchdogMod.auditMainSessionTurn({ id: 'parent-1', cwd: repo }, store.getAgent('parent-1'), null, paseo, store);
  assert.equal(contRes.continued, true);
  assert.equal(sent.length, 1);
  assert.match(sent[0].msg, /Auto-continue/);
});

test('SCEN-HPS-03: updated toolReminder names plan-wave, fromTasks, and continuous: true', () => {
  const opened = guardsMod.evaluateAgentOpenBefore(
    {
      agentId: 'coord-hps', cwd: REPO_ROOT, provider: 'claude', background: false, purpose: 'interactive',
      capabilities: { tools: true, appendSystemPrompt: true }, tools: [], appendSystemPrompt: [], metadata: {},
    },
    [{ name: 'change_start' }, { name: 'wave_dispatch' }, { name: 'wave_extend_lease' }, { name: 'slice_review' }, { name: 'wave_status' }],
  );
  const reminder = opened.appendSystemPrompt.join('\n');
  assert.match(reminder, /plan-wave/);
  assert.match(reminder, /fromTasks/);
  assert.match(reminder, /continuous:\s*true/);
  assert.match(reminder, /ADR-0021/);
  assert.match(reminder, /After slice_review or wave_dispatch succeeds, end your turn/i);
});

test('SCEN-HPS-04: Scorecard v2 computes calibrated D2-D7 metrics with backward-compatible legacy keys', (t) => {
  const { tmp, repo } = makeTempRepoWithFeat(t, 'hps04');
  // One unarchived OpenSpec change on repoRoot
  fs.mkdirSync(path.join(repo, 'openspec', 'changes', 'active-chg'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'openspec', 'changes', 'archive', 'old-chg'), { recursive: true });

  const now = Date.now();
  const telFile = path.join(tmp, 'metrics.jsonl');
  const rows = [
    // D2 overlapping leases on feat/a (overlap 10s > 2s), non-overlapping on feat/b
    { ts: now - 10_000, event: 'lease_turn_completed', repo: 'app', branch: 'feat/a', turnDurationMs: 20_000 },
    { ts: now - 15_000, event: 'lease_turn_completed', repo: 'app', branch: 'feat/a', turnDurationMs: 15_000 },
    { ts: now - 50_000, event: 'lease_turn_completed', repo: 'app', branch: 'feat/b', turnDurationMs: 5_000 },
    { ts: now - 20_000, event: 'lease_turn_completed', repo: 'app', branch: 'feat/b', turnDurationMs: 5_000 },
    // D3 warm reuse from slice_review + incremental verify ratio
    { ts: now - 9_000, event: 'slice_review', repo: 'app', reviewRound: 1, reviewerReused: false },
    { ts: now - 8_000, event: 'slice_review', repo: 'app', reviewRound: 2, reviewerReused: true },
    { ts: now - 7_000, event: 'slice_review', repo: 'app', reviewRound: 3, reviewerReused: false },
    { ts: now - 6_000, event: 'tier2_verify', repo: 'app', ok: true, durationMs: 1000, verifyLayer: 'incremental' },
    { ts: now - 5_000, event: 'tier2_verify', repo: 'app', ok: true, durationMs: 3000, verifyLayer: 'full' },
    // D4 tier2_ship + lease_diff_violation + legacy merge_train
    { ts: now - 4_000, event: 'tier2_ship', repo: 'app', ok: true, stage: 'shipped' },
    { ts: now - 3_500, event: 'tier2_ship', repo: 'app', ok: false, stage: 'tier2-verify' },
    { ts: now - 3_000, event: 'lease_diff_violation', repo: 'app' },
    { ts: now - 2_500, event: 'merge_train', repo: 'app', verdict: 'landed', ok: true },
    // D5 both provider token/cache conventions:
    // a1 (cached <= input): in=1000, cached=400 -> den=1000
    // a2 (cached > input):  in=200,  cached=800 -> den=1000
    // total: cached=1200, den=2000 -> 60.0%
    { ts: now - 2_000, event: 'change_turn_audit', repo: 'app', agentId: 'a1', usage: { inputTokens: 1000, cachedInputTokens: 400, outputTokens: 100, totalCostUsd: 0.5 } },
    { ts: now - 1_500, event: 'change_turn_audit', repo: 'app', agentId: 'a2', usage: { inputTokens: 200, cachedInputTokens: 800, outputTokens: 50 } },
    // D6 proof_of_work
    { ts: now - 1_000, event: 'proof_of_work', repo: 'app', ok: true },
  ];
  fs.writeFileSync(telFile, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');

  // Review ledger spanning >48h and <48h
  write(repo, '.git/paseo-reviews.jsonl', [
    { ts: now - 72 * 3_600_000, mode: 'tier2', branch: 'feat/old', verdict: 'BLOCKED', sha: 'o1' },
    { ts: now - 71 * 3_600_000, mode: 'tier2', branch: 'feat/old', verdict: 'HUMAN_ACCEPT', sha: 'o2' },
    { ts: now - 12 * 3_600_000, mode: 'tier2', branch: 'feat/new', verdict: 'PASS', sha: 'n1' },
  ].map((r) => JSON.stringify(r)).join('\n') + '\n');

  const sc = buildScorecard({ days: 7, cwd: repo, telemetryFile: telFile, now });
  assert.deepEqual(sc.d2.concurrency, { branchesWithLeases: 2, branchesWithRealOverlap: 1, realOverlapConcurrencyRate: 50, totalOverlappingPairs: 1 });
  assert.equal(sc.d3.reviews.recheckAttempts, 2);
  assert.equal(sc.d3.reviews.warmReusedCount, 1);
  assert.equal(sc.d3.reviews.warmReuseRate, 50);
  assert.equal(sc.d3.tier2Verify.incrementalCount, 1);
  assert.equal(sc.d3.tier2Verify.fullCount, 1);
  assert.equal(sc.d3.tier2Verify.incrementalVerifyRatio, 50);
  assert.equal(sc.d3.recent48h.branches, 1);
  assert.equal(sc.d3.recent48h.r1PassRate, 100);
  assert.equal(sc.d3.recent48h.humanAcceptEscapeRate, 0);
  assert.deepEqual(sc.d4.tier2Ship, { total: 2, ok: 1, failed: 1, successRate: 50 });
  assert.equal(sc.d4.leaseDiffViolations, 1);
  assert.deepEqual(sc.d4.unarchivedChanges, { count: 1, names: ['active-chg'] });
  assert.deepEqual(sc.d4.mergeTrain, { total: 1, landed: 1, failed: 0 });
  assert.equal(sc.d5.totalInputTokens, 1200);
  assert.equal(sc.d5.totalCachedInputTokens, 1200);
  assert.equal(sc.d5.totalOutputTokens, 150);
  assert.equal(sc.d5.cacheHitRate, 60);
  assert.equal(sc.d5.totalCostUsd, 0.5);
  assert.equal(sc.d6.humanReviewSec, null);
  assert.equal(sc.d6.proofOfWorkRuns, 1);
  assert.equal(sc.d6.powCoverageRate, 50);
  assert.equal(sc.d7.targetLoc, 7000);
  assert.equal(sc.d7.milestoneLoc, 9500);
  assert.equal(sc.d7.featureActivation.tier2_ship, 2);
  assert.equal(sc.d7.featureActivation.proof_of_work, 1);
  assert.equal(sc.d7.featureActivation.incremental_verify, 1);
  assert.ok(sc.d7.zeroCallFeatures.includes('plan_wave'));
  assert.ok(sc.d7.zeroCallFeatures.includes('entropy_gc'));

  const md = renderScorecardMarkdown(sc);
  assert.match(md, /legacy merge_train=1/);
  assert.match(md, /proof-of-work coverage/);
  assert.match(md, /zeroCall=.*plan_wave/);
  assert.match(md, /cache=60\.0%/);

  // review_completed fallback when slice_review count is 0
  const fbFile = path.join(tmp, 'fb.jsonl');
  fs.writeFileSync(fbFile, `${JSON.stringify({ ts: now - 1000, event: 'review_completed', repo: 'app', reviewRound: 2, reviewerReused: true })}\n`);
  const scFb = buildScorecard({ days: 7, cwd: repo, telemetryFile: fbFile, now });
  assert.equal(scFb.d3.reviews.warmReuseRate, 100);
  assert.equal(scFb.d6.powCoverageRate, null);

  // summarizeUsageRows handles authoritative cache-exclusive low-hit, cache-inclusive, and legacy fallback
  const excLow = summarizeUsageRows([{ ts: now, agentId: 'e1', providerPair: 'claude/sonnet', usage: { inputTokens: 1000, cachedInputTokens: 400 } }]);
  assert.equal(excLow.cacheHitRate, 28.6);
  const excFlag = summarizeUsageRows([{ ts: now, agentId: 'e2', usage: { inputTokens: 1000, cachedInputTokens: 400, inputIncludesCached: false } }]);
  assert.equal(excFlag.cacheHitRate, 28.6);
  const incFlag = summarizeUsageRows([{ ts: now, agentId: 'i1', providerPair: 'codex/gpt-5', usage: { inputTokens: 1000, cachedInputTokens: 400 } }]);
  assert.equal(incFlag.cacheHitRate, 40);
  const incExplicit = summarizeUsageRows([{ ts: now, agentId: 'i2', usage: { inputTokens: 1000, cachedInputTokens: 400, cacheConvention: 'inclusive' } }]);
  assert.equal(incExplicit.cacheHitRate, 40);
  // Strict precedence: explicit flag / cacheConvention outrank conflicting providerPair hints
  const flagBeatsProv = summarizeUsageRows([{ ts: now, agentId: 'p1', providerPair: 'claude/sonnet', usage: { inputTokens: 1000, cachedInputTokens: 400, inputIncludesCached: true } }]);
  assert.equal(flagBeatsProv.cacheHitRate, 40);
  const convBeatsProv = summarizeUsageRows([{ ts: now, agentId: 'p2', providerPair: 'claude/sonnet', usage: { inputTokens: 1000, cachedInputTokens: 400, cacheConvention: 'inclusive' } }]);
  assert.equal(convBeatsProv.cacheHitRate, 40);
  // Earlier explicit flag is not downgraded by a later provider-hint-only row for the same agentId
  const stickyFlag = summarizeUsageRows([
    { ts: now - 1000, agentId: 'p3', usage: { inputTokens: 1000, cachedInputTokens: 400, inputIncludesCached: true } },
    { ts: now, agentId: 'p3', providerPair: 'claude/sonnet', usage: { inputTokens: 1000, cachedInputTokens: 400 } },
  ]);
  assert.equal(stickyFlag.cacheHitRate, 40);
  // Legacy untagged rows intentionally retain cached > input fallback
  const legacyUntagged = summarizeUsageRows([
    { ts: now, agentId: 'l1', usage: { inputTokens: 1000, cachedInputTokens: 400 } },
    { ts: now, agentId: 'l2', usage: { inputTokens: 200, cachedInputTokens: 800 } },
  ]);
  assert.equal(legacyUntagged.cacheHitRate, 60);
  // summarizeUsageRows returns null cacheHitRate when no token samples exist
  const noTok = summarizeUsageRows([{ ts: now, agentId: 'x', usage: { totalCostUsd: 0.2 } }]);
  assert.equal(noTok.cacheHitRate, null);
  assert.equal(noTok.totalInputTokens, null);
});

test('SCEN-HPS-05: CLI entrypoints emit telemetry while pure builders and PIPELINE_TELEMETRY=0 emit zero rows', (t) => {
  const { tmp, repo, wt } = makeTempRepoWithFeat(t, 'hps05');
  const chgDir = path.join(wt, 'openspec', 'changes', 'cli-tel');
  write(wt, 'openspec/changes/cli-tel/.openspec.yaml', 'schema: paseo-tier2\n');
  write(wt, 'openspec/changes/cli-tel/tasks.md', [
    '# Tier 2 Tasks',
    '- [ ] 1.1 T-01 sample',
    '  - Wave: 1',
    '  - Depends on: none',
    '  - Write scope: src/index.mjs',
    '  - Verify with: node --version',
  ].join('\n'));
  git(wt, ['add', '.']);
  git(wt, ['commit', '-qm', 'add change']);

  const telFile = path.join(tmp, 'cli.jsonl');
  const prevTel = process.env.PIPELINE_TELEMETRY_FILE;
  process.env.PIPELINE_TELEMETRY_FILE = telFile;
  t.after(() => {
    if (prevTel === undefined) delete process.env.PIPELINE_TELEMETRY_FILE;
    else process.env.PIPELINE_TELEMETRY_FILE = prevTel;
  });

  // Pure builders must emit 0 rows
  compileWavePlan([{ id: 'T-01', writeScope: ['src/a.mjs'] }]);
  runEntropyGcData({ repo });
  buildProofOfWork({ base: 'main', cwd: wt, telemetryFile: telFile });
  assert.equal(readJsonl(telFile).length, 0);

  // CLI entrypoints emit telemetry
  const runCli = (args, extraEnv = {}) => spawnSync(process.execPath, [CLI, ...args], { cwd: wt, encoding: 'utf8', env: { ...GIT_ENV, PIPELINE_TELEMETRY_FILE: telFile, ...extraEnv } });
  assert.equal(runCli(['plan-wave', 'cli-tel', '--cwd', wt, '--json']).status, 0);
  assert.equal(runCli(['entropy-gc', '--repo', repo, '--json']).status, 0);
  assert.equal(runCli(['proof-of-work', 'main', '--cwd', wt, '--json']).status, 0);
  // tier2-ship fails at tier2-verify (no verify receipt / open task) and still emits tier2_ship
  runCli(['tier2-ship', 'main', '--cwd', wt, '--json']);

  const events = readJsonl(telFile).map((r) => r.event);
  for (const expected of ['plan_wave', 'entropy_gc', 'proof_of_work', 'tier2_ship']) {
    assert.ok(events.includes(expected), `missing CLI telemetry event ${expected}; got ${events.join(', ')}`);
  }

  // PIPELINE_TELEMETRY=0 emits 0 rows
  const optOutFile = path.join(tmp, 'optout.jsonl');
  runCli(['plan-wave', 'cli-tel', '--cwd', wt, '--json'], { PIPELINE_TELEMETRY_FILE: optOutFile, PIPELINE_TELEMETRY: '0' });
  runCli(['entropy-gc', '--repo', repo, '--json'], { PIPELINE_TELEMETRY_FILE: optOutFile, PIPELINE_TELEMETRY: '0' });
  runCli(['proof-of-work', 'main', '--cwd', wt, '--json'], { PIPELINE_TELEMETRY_FILE: optOutFile, PIPELINE_TELEMETRY: '0' });
  assert.equal(readJsonl(optOutFile).length, 0);
  assert.ok(fs.existsSync(chgDir));
});

test('SCEN-HPS-06: principles, SKILL.md, and plugin OVERVIEW.md align with valid relative links', () => {
  const docs = [
    path.join(REPO_ROOT, 'docs', 'architecture', 'harness-principles-and-north-star.md'),
    path.join(SKILL_ROOT, 'SKILL.md'),
    path.join(PLUGIN_DIR, 'OVERVIEW.md'),
  ];
  for (const docPath of docs) {
    const text = fs.readFileSync(docPath, 'utf8');
    const dir = path.dirname(docPath);
    for (const m of text.matchAll(/\]\(([^)#]+)(?:#[^)]*)?\)/g)) {
      const target = m[1].trim();
      if (/^(?:https?:|mailto:|file:)/.test(target)) continue;
      assert.ok(fs.existsSync(path.resolve(dir, target)), `broken link "${target}" in ${path.relative(REPO_ROOT, docPath)}`);
    }
  }
  const principles = fs.readFileSync(docs[0], 'utf8');
  const skill = fs.readFileSync(docs[1], 'utf8');
  const overview = fs.readFileSync(docs[2], 'utf8');
  assert.match(principles, /harness-parity-and-scorecard-v2/);
  assert.match(principles, /warmReuseRate/);
  assert.match(principles, /cacheHitRate/);
  assert.match(principles, /G1/);
  assert.match(principles, /G4–G7|G4–G6/);
  assert.match(skill, /plan_wave/);
  assert.match(skill, /powCoverageRate/);
  assert.match(overview, /parentAgentId/);
  assert.match(overview, /fromTasks/);
  assert.match(fs.readFileSync(path.join(REPO_ROOT, 'docs', 'ARCHITECTURE.md'), 'utf8'), /2026-12-25/);
});
