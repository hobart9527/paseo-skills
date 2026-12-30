import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { discoverIncrementalVerifyCommands } from '../lib/verify-runner.mjs';
import { buildScorecard } from '../lib/scorecard.mjs';

const SKILL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN_DIR = path.join(SKILL_ROOT, 'plugin');
const TIER2_VERIFY = path.join(SKILL_ROOT, 'tier2-verify.mjs');
const HOOK = path.join(SKILL_ROOT, 'hooks', 'tool-guard-hook.mjs');
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  PIPELINE_TELEMETRY: '0',
};

let outDir, stateMod, schedMod, watchdogMod, toolsMod;

before(() => {
  const req = createRequire(path.join(PLUGIN_DIR, 'package.json'));
  const ts = req('typescript');
  outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-fp-build-'));
  fs.symlinkSync(path.join(PLUGIN_DIR, 'node_modules'), path.join(outDir, 'node_modules'));
  fs.mkdirSync(path.join(outDir, 'server'));
  for (const j of ['roles.json', 'policy.json']) fs.copyFileSync(path.join(PLUGIN_DIR, 'server', j), path.join(outDir, 'server', j));
  for (const name of ['config', 'state', 'guards', 'scheduler', 'watchdog', 'tools']) {
    const src = fs.readFileSync(path.join(PLUGIN_DIR, 'server', `${name}.ts`), 'utf8');
    const out = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } });
    fs.writeFileSync(path.join(outDir, 'server', `${name}.js`), out.outputText, 'utf8');
  }
  const load = createRequire(path.join(PLUGIN_DIR, 'package.json'));
  stateMod = load(path.join(outDir, 'server', 'state.js'));
  schedMod = load(path.join(outDir, 'server', 'scheduler.js'));
  watchdogMod = load(path.join(outDir, 'server', 'watchdog.js'));
  toolsMod = load(path.join(outDir, 'server', 'tools.js'));
});

after(() => { if (outDir) fs.rmSync(outDir, { recursive: true, force: true }); });

const git = (cwd, args) => execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();
const mkTmp = (t, prefix) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const write = (root, rel, content) => {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
};
const initRepo = (dir, files = {}) => {
  fs.mkdirSync(dir, { recursive: true });
  for (const [k, v] of Object.entries(files)) write(dir, k, v);
  if (!Object.keys(files).length) write(dir, 'README.md', '# init\n');
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['add', '.']);
  git(dir, ['commit', '-qm', 'init']);
};
const withEnv = (t, overrides) => {
  const prev = {};
  for (const [k, v] of Object.entries(overrides)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
};

test('Fix 1: selectProviderPair keeps healthy primary instead of slow same-provider fallback', async (t) => {
  const dir = mkTmp(t, 'paseo-fp1-');
  const home = path.join(dir, 'home');
  fs.mkdirSync(home, { recursive: true });
  withEnv(t, { PASEO_HOME: home });

  // Same underlying provider (claude): must NOT spread from healthy flash to glm/kimi
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({
    daemon: {
      agentProfiles: [
        { id: 'agent_profile_gongbu', name: 'gongbu', provider: 'claude', model: 'flash' },
        { id: 'agent_profile_gaogong', name: 'gaogong', provider: 'claude', model: 'glm' },
        { id: 'agent_profile_jiangzuo', name: 'jiangzuo', provider: 'claude', model: 'kimi' },
      ],
    },
  }));
  const paseoHealthy = {
    providers: {
      listAvailable: async () => ({ providers: [{ provider: 'claude', available: true }] }),
      listUsage: async () => ({ providers: [{ providerId: 'claude', windows: [{ remainingPct: 80 }] }] }),
    },
  };
  const sameProv = await schedMod.selectProviderPair({ paseo: paseoHealthy, role: 'gongbu', preferDifferentFrom: ['claude/flash'] });
  assert.equal(sameProv.pair, 'claude/flash');

  // Cross-provider fallback available (codex): still spreads
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({
    daemon: {
      agentProfiles: [
        { id: 'agent_profile_gongbu', name: 'gongbu', provider: 'claude', model: 'flash' },
        { id: 'agent_profile_gaogong', name: 'gaogong', provider: 'codex', model: 'codex' },
      ],
    },
  }));
  const paseoCross = {
    providers: {
      listAvailable: async () => ({ providers: [{ provider: 'claude', available: true }, { provider: 'codex', available: true }] }),
      listUsage: async () => ({ providers: [{ providerId: 'claude', windows: [{ remainingPct: 80 }] }, { providerId: 'codex', windows: [{ remainingPct: 80 }] }] }),
    },
  };
  const crossProv = await schedMod.selectProviderPair({ paseo: paseoCross, role: 'gongbu', preferDifferentFrom: ['claude/flash'] });
  assert.equal(crossProv.pair, 'codex/codex');

  // Primary low quota (<=20%): falls back even on same provider
  const paseoLow = {
    providers: {
      listAvailable: async () => ({ providers: [{ provider: 'claude', available: true }, { provider: 'codex', available: true }] }),
      listUsage: async () => ({ providers: [{ providerId: 'claude', windows: [{ remainingPct: 10 }] }, { providerId: 'codex', windows: [{ remainingPct: 80 }] }] }),
    },
  };
  const lowFallback = await schedMod.selectProviderPair({ paseo: paseoLow, role: 'gongbu', preferDifferentFrom: ['claude/flash'] });
  assert.equal(lowFallback.pair, 'codex/codex');

  // Mixed fallback pool (claude/glm 80% + codex/gpt-5 60%): must pick cross-provider codex/gpt-5, NOT claude/glm
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({
    daemon: {
      agentProfiles: [
        { id: 'agent_profile_gongbu', name: 'gongbu', provider: 'claude', model: 'flash' },
        { id: 'agent_profile_gaogong', name: 'gaogong', provider: 'claude', model: 'glm' },
        { id: 'agent_profile_jiangzuo', name: 'jiangzuo', provider: 'codex', model: 'gpt-5' },
      ],
    },
  }));
  const paseoMixed = {
    providers: {
      listAvailable: async () => ({ providers: [{ provider: 'claude', available: true }, { provider: 'codex', available: true }] }),
      listUsage: async () => ({ providers: [{ providerId: 'claude', windows: [{ remainingPct: 80 }] }, { providerId: 'codex', windows: [{ remainingPct: 60 }] }] }),
    },
  };
  const mixedPick = await schedMod.selectProviderPair({ paseo: paseoMixed, role: 'gongbu', preferDifferentFrom: ['claude/flash'] });
  assert.equal(mixedPick.pair, 'codex/gpt-5');
});

test('Fix 2: sortBlockedReviewsNewestFirst and getWarmReviewer ignore consumedAt-bumped updatedAt', (t) => {
  const dir = mkTmp(t, 'paseo-fp2-');
  const home = path.join(dir, 'home');
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(home, { recursive: true });
  initRepo(repo);
  withEnv(t, { PASEO_HOME: home, PIPELINE_CONTROL_STATE_FILE: path.join(home, 'state.json') });
  const store = new stateMod.ControlStateStore(home);
  const realRepo = fs.realpathSync(repo);

  const now = Date.now();
  const r1Key = store.reviewKey(realRepo, 'feat/r3', 'sha-r1');
  const r2Key = store.reviewKey(realRepo, 'feat/r3', 'sha-r2');
  store.upsertReview({
    key: r1Key, repoRoot: realRepo, sourceWorktree: realRepo, reviewWorktree: dir, workspaceId: 'ws1',
    branch: 'feat/r3', baseBranch: 'main', sha: 'sha-r1', change: null, agentId: 'rev-1', parentAgentId: 'p1',
    providerPair: 'codex/gpt-5', status: 'completed', verdict: 'BLOCKED', round: 1,
    findingsReportSummary: 'R1 old finding', result: { report: 'R1 old', budgetExhausted: false, hardCapReached: false, converging: false, completedAt: now - 20_000 },
    createdAt: now - 20_000, updatedAt: now - 20_000,
  });
  store.upsertReview({
    key: r2Key, repoRoot: realRepo, sourceWorktree: realRepo, reviewWorktree: dir, workspaceId: 'ws1',
    branch: 'feat/r3', baseBranch: 'main', sha: 'sha-r2', change: null, agentId: 'rev-1', parentAgentId: 'p1',
    providerPair: 'codex/gpt-5', status: 'completed', verdict: 'BLOCKED', round: 2,
    findingsReportSummary: 'R2 newest finding', result: { report: 'R2 newest', budgetExhausted: false, hardCapReached: false, converging: true, completedAt: now - 10_000 },
    createdAt: now - 10_000, updatedAt: now - 10_000,
  });
  // Simulate consuming R1 later so R1.updatedAt > R2.updatedAt
  store.updateReview(r1Key, { consumedAt: now + 60_000 });

  const sorted = schedMod.sortBlockedReviewsNewestFirst(store.listReviews(realRepo, true));
  assert.equal(sorted[0].sha, 'sha-r2');
  assert.equal(sorted[1].sha, 'sha-r1');
  const warm = schedMod.getWarmReviewer(store, realRepo, 'feat/r3', 'sha-r3', new Set(['claude/flash']));
  assert.equal(warm?.sha, 'sha-r2');
  assert.equal(warm?.findingsReportSummary, 'R2 newest finding');
});

test('Fix 2b: slice_review R3 uses latest R2 findings and cold-starts instead of reusing older R1 reviewer', async (t) => {
  const dir = mkTmp(t, 'paseo-fp2b-');
  const home = path.join(dir, 'home');
  const repo = path.join(dir, 'app');
  const wt = path.join(dir, 'wt');
  const r2Snap = path.join(dir, 'snap-r2');
  fs.mkdirSync(home, { recursive: true });
  initRepo(repo, { 'src/a.mjs': 'export const a = 1;\n' });
  git(repo, ['worktree', 'add', '-q', '-b', 'feat/r3-decouple', wt, 'main']);
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({
    daemon: {
      agentProfiles: [
        { id: 'agent_profile_gongbu', name: 'gongbu', provider: 'claude', model: 'flash' },
        { id: 'agent_profile_anchasi', name: 'anchasi', provider: 'codex', model: 'gpt-5' },
      ],
    },
  }));
  withEnv(t, { PASEO_HOME: home, PIPELINE_CONTROL_STATE_FILE: path.join(home, 'state.json'), PIPELINE_TELEMETRY: '0' });
  const store = new stateMod.ControlStateStore(home);
  const realRepo = fs.realpathSync(repo);
  const realWt = fs.realpathSync(wt);
  const now = Date.now();

  write(wt, 'src/a.mjs', 'export const a = 2;\n');
  git(wt, ['add', '.']);
  git(wt, ['commit', '-qm', 'r1']);
  const sha1 = git(wt, ['rev-parse', 'HEAD']);

  write(wt, 'src/a.mjs', 'export const a = 3;\n');
  git(wt, ['add', '.']);
  git(wt, ['commit', '-qm', 'r2']);
  const sha2 = git(wt, ['rev-parse', 'HEAD']);
  git(repo, ['worktree', 'add', '-q', '--detach', r2Snap, sha2]);

  write(wt, 'src/a.mjs', 'export const a = 4;\n');
  git(wt, ['add', '.']);
  git(wt, ['commit', '-qm', 'r3']);
  const sha3 = git(wt, ['rev-parse', 'HEAD']);

  // Seed review ledger with R1 (codex) and R2 (antigravity - later excluded via implementer pair)
  fs.writeFileSync(path.join(realRepo, '.git', 'paseo-reviews.jsonl'), [
    JSON.stringify({ ts: now - 20_000, mode: 'tier2', branch: 'feat/r3-decouple', verdict: 'BLOCKED', reviewer: 'rev-r1', sha: sha1, counts: { p0: 0, p1: 2, p2: 0 } }),
    JSON.stringify({ ts: now - 10_000, mode: 'tier2', branch: 'feat/r3-decouple', verdict: 'BLOCKED', reviewer: 'rev-r2', sha: sha2, counts: { p0: 0, p1: 1, p2: 0 } }),
  ].join('\n') + '\n', 'utf8');

  // R1 reviewer is healthy codex/gpt-5 (reusable), R2 reviewer is cooling down / excluded providerPair
  const r1Key = store.reviewKey(realRepo, 'feat/r3-decouple', sha1);
  const r2Key = store.reviewKey(realRepo, 'feat/r3-decouple', sha2);
  store.upsertReview({
    key: r1Key, repoRoot: realRepo, sourceWorktree: realWt, reviewWorktree: r2Snap, workspaceId: 'ws-r1',
    branch: 'feat/r3-decouple', baseBranch: 'main', sha: sha1, change: null, agentId: 'rev-r1', parentAgentId: 'orch',
    providerPair: 'codex/gpt-5', status: 'completed', verdict: 'BLOCKED', round: 1,
    findings: [{ severity: 'P1', location: 'src/a.mjs:1', summary: 'R1_STALE_FINDING' }],
    result: { report: 'R1_STALE_FINDING', budgetExhausted: false, hardCapReached: false, converging: true, completedAt: now - 20_000 },
    createdAt: now - 20_000, updatedAt: now - 20_000,
  });
  store.upsertReview({
    key: r2Key, repoRoot: realRepo, sourceWorktree: realWt, reviewWorktree: r2Snap, workspaceId: 'ws-r2',
    branch: 'feat/r3-decouple', baseBranch: 'main', sha: sha2, change: null, agentId: 'rev-r2', parentAgentId: 'orch',
    providerPair: 'antigravity/gemini-4-hydrogen', status: 'completed', verdict: 'BLOCKED', round: 2,
    findings: [{ severity: 'P1', location: 'src/a.mjs:2', summary: 'R2_ACTIVE_FINDING' }],
    result: { report: 'R2_ACTIVE_FINDING', budgetExhausted: false, hardCapReached: false, converging: true, completedAt: now - 10_000 },
    createdAt: now - 10_000, updatedAt: now - 10_000,
  });
  // Exclude antigravity via cooldown so getWarmReviewer returns R1 while latestBlockedReview is R2
  fs.writeFileSync(path.join(home, 'provider-health.json'), JSON.stringify({
    'antigravity/gemini-4-hydrogen': { cooldownUntil: Date.now() + 60_000, reason: 'quota' },
  }));

  let sentWarm = 0;
  let createdPrompt = '';
  const paseo = {
    providers: {
      listAvailable: async () => ({ providers: [{ provider: 'codex', available: true }] }),
      listUsage: async () => ({ providers: [{ providerId: 'codex', windows: [{ remainingPct: 80 }] }] }),
    },
    workspaces: {
      open: async (directory) => ({ id: 'ws-r3', directory, agents: { create: async (req) => { createdPrompt = req.prompt || req.initialPrompt || ''; return { id: 'rev-r3', workspaceId: 'ws-r3' }; } } }),
      ref: () => ({ archive: async () => {} }),
    },
    agents: {
      ref: () => ({
        refresh: async () => ({ agent: { status: 'idle' } }),
        send: async () => { sentWarm += 1; },
      }),
    },
  };
  const sliceReview = toolsMod.createPipelineTools(store).find((x) => x.name === 'slice_review');
  const res = await sliceReview.execute(sliceReview.input.parse({ cwd: wt, sha: sha3 }), {
    agent: { id: 'orch', cwd: wt, provider: 'claude', metadata: {} },
    paseo,
  });
  assert.equal(Boolean(res.isError), false, res.text);
  assert.equal(sentWarm, 0, 'must NOT warm-reuse older R1 reviewer when latest R2 reviewer is ineligible');
  assert.equal(res.structuredContent.reviewerReused, false);
  assert.match(createdPrompt, /R2_ACTIVE_FINDING/);
  assert.doesNotMatch(createdPrompt, /R1_STALE_FINDING/);
  assert.match(createdPrompt, new RegExp(sha2.slice(0, 7)));
  assert.equal(fs.existsSync(r2Snap), false, 'unusable latest R2 retained snapshot must be released on cold fallback');
});

test('Fix 3: invariants are preserved by default and deduplicated only when fullIncludesInvariants=true', (t) => {
  const dir = mkTmp(t, 'paseo-fp3-');
  const repo = path.join(dir, 'app');
  const wt = path.join(dir, 'wt');
  const tel = path.join(dir, 'metrics.jsonl');
  const makeHarness = (extra = {}) => JSON.stringify({
    verify: {
      fast: 'npm run typecheck',
      domains: {
        'src/bill*': 'node --test test/a.test.mjs',
        'src/*validation*': 'node --test test/b.test.mjs',
        'src/*svc*': 'node --test test/c.test.mjs',
        'src/single*': 'node --test test/a.test.mjs',
      },
      invariants: 'node --test test/inv.test.mjs',
      full: ['npm test'],
      ...extra,
    },
  });
  initRepo(repo, {
    'package.json': JSON.stringify({ name: 'fp3', type: 'module', scripts: { test: 'node --test test/a.test.mjs', typecheck: 'node --check src/bill-validation-svc.mjs' } }),
    '.paseo/harness.json': makeHarness(),
    'src/bill-validation-svc.mjs': 'export const v = 1;\n',
    'src/single.mjs': 'export const s = 1;\n',
    'test/a.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; test("a", () => assert.equal(1, 1));\n',
    'test/b.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; test("b", () => assert.equal(1, 1));\n',
    'test/c.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; test("c", () => assert.equal(1, 1));\n',
    'test/inv.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; test("inv", () => assert.equal(1, 1));\n',
  });
  git(repo, ['worktree', 'add', '-q', '-b', 'feat/fp3', wt, 'main']);

  // Default (fail-closed): 3 overlapping domains fold to fast + full + invariants
  const multiDefault = discoverIncrementalVerifyCommands(wt, 'main', { files: ['src/bill-validation-svc.mjs'] });
  assert.equal(multiDefault.fallbackToFull, true);
  assert.deepEqual(multiDefault.commands, ['npm run typecheck', 'npm test', 'node --test test/inv.test.mjs']);

  // Default (fail-closed): full tier2-verify MUST still run invariants and FAIL if an invariant fails
  write(wt, 'src/single.mjs', 'export const s = 2;\n');
  write(wt, 'test/inv.test.mjs', 'import test from "node:test"; import assert from "node:assert/strict"; test("inv", () => assert.equal(1, 2));\n');
  git(wt, ['add', '.']);
  git(wt, ['commit', '-qm', 'break invariant']);
  const failRes = spawnSync(process.execPath, [TIER2_VERIFY, 'main', '--auto-verify', '--closure', '--no-fail-fast', '--json'], {
    cwd: wt, encoding: 'utf8', env: { ...GIT_ENV, PIPELINE_TELEMETRY_FILE: tel },
  });
  assert.notEqual(failRes.status, 0, 'failing independent invariant must fail full tier2-verify');
  assert.deepEqual(JSON.parse(failRes.stdout).verifyResults.map((r) => r.command), ['node --test test/inv.test.mjs', 'npm test']);

  // Explicit opt-in (fullIncludesInvariants: true) must STILL run invariants when explicit --verify omits verify.full
  write(wt, '.paseo/harness.json', makeHarness({ fullIncludesInvariants: true }));
  git(wt, ['add', '.']);
  git(wt, ['commit', '-qm', 'opt in fullIncludesInvariants with failing invariant']);

  const explicitRes = spawnSync(process.execPath, [TIER2_VERIFY, 'main', '--verify', 'node --check src/single.mjs', '--closure', '--no-fail-fast', '--json'], {
    cwd: wt, encoding: 'utf8', env: { ...GIT_ENV, PIPELINE_TELEMETRY_FILE: tel },
  });
  assert.notEqual(explicitRes.status, 0, 'explicit --verify omitting verify.full must still fail on failing invariant');
  assert.ok(JSON.parse(explicitRes.stdout).verifyResults.map((r) => r.command).includes('node --test test/inv.test.mjs'));

  // Explicit opt-in (fullIncludesInvariants: true) with actual verify.full execution: skips duplicate invariants in full and folded incremental
  write(wt, 'test/inv.test.mjs', 'import test from "node:test"; import assert from "node:assert/strict"; test("inv", () => assert.equal(1, 1));\n');
  git(wt, ['add', '.']);
  git(wt, ['commit', '-qm', 'restore passing invariant']);

  const multiOptIn = discoverIncrementalVerifyCommands(wt, 'main', { files: ['src/bill-validation-svc.mjs'] });
  assert.equal(multiOptIn.fallbackToFull, true);
  assert.deepEqual(multiOptIn.commands, ['npm run typecheck', 'npm test']);

  const single = discoverIncrementalVerifyCommands(wt, 'main', { files: ['src/single.mjs'] });
  assert.equal(single.fallbackToFull, false);
  assert.deepEqual(single.commands, ['npm run typecheck', 'node --test test/a.test.mjs', 'node --test test/inv.test.mjs']);

  const fullOptIn = spawnSync(process.execPath, [TIER2_VERIFY, 'main', '--auto-verify', '--closure', '--json'], {
    cwd: wt, encoding: 'utf8', env: { ...GIT_ENV, PIPELINE_TELEMETRY_FILE: tel },
  });
  assert.equal(fullOptIn.status, 0, fullOptIn.stdout + fullOptIn.stderr);
  const fullJson = JSON.parse(fullOptIn.stdout);
  assert.equal(fullJson.verifyLayer, 'full');
  assert.deepEqual(fullJson.verifyResults.map((r) => r.command), ['npm test']);
});

test('Fix 4: scorecard --all-repos merges review ledgers across distinct repos without branch collisions', (t) => {
  const dir = mkTmp(t, 'paseo-fp4-');
  const alpha = path.join(dir, 'alpha');
  const beta = path.join(dir, 'beta');
  initRepo(alpha);
  initRepo(beta);
  const now = Date.now();
  fs.writeFileSync(path.join(alpha, '.git', 'paseo-reviews.jsonl'), [
    JSON.stringify({ ts: now - 5000, mode: 'tier2', branch: 'feat/shared', verdict: 'PASS', reviewer: 'codex', sha: 'a1' }),
  ].join('\n') + '\n', 'utf8');
  fs.writeFileSync(path.join(beta, '.git', 'paseo-reviews.jsonl'), [
    JSON.stringify({ ts: now - 4000, mode: 'tier2', branch: 'feat/shared', verdict: 'BLOCKED', reviewer: 'codex', sha: 'b1' }),
    JSON.stringify({ ts: now - 3000, mode: 'tier2', branch: 'feat/shared', verdict: 'PASS', reviewer: 'codex', sha: 'b2' }),
  ].join('\n') + '\n', 'utf8');
  // Real telemetry stores bare repo names without cwd; allRepos resolves sibling repos under path.dirname(root).
  const tel = path.join(dir, 'metrics.jsonl');
  fs.writeFileSync(tel, [
    JSON.stringify({ ts: now - 2000, event: 'change_start', verdict: 'lite', dispatchMode: 'fast_path_inline', repo: 'alpha' }),
    JSON.stringify({ ts: now - 1000, event: 'change_start', verdict: 'lite', dispatchMode: 'fast_path_inline', repo: 'beta' }),
  ].join('\n') + '\n', 'utf8');

  const single = buildScorecard({ allRepos: false, cwd: alpha, telemetryFile: tel, days: 7, now });
  assert.equal(single.d3.reviews.totalRounds, 1);
  assert.equal(single.d3.reviews.branches, 1);

  const all = buildScorecard({ allRepos: true, cwd: alpha, telemetryFile: tel, days: 7, now });
  assert.equal(all.repoFilter, null);
  assert.equal(all.d3.reviews.branches, 2);
  assert.equal(all.d3.reviews.totalRounds, 3);
  assert.equal(all.d3.reviews.r1Pass, 1);
  assert.equal(all.d3.reviews.recheckConvergedPass, 1);
});

test('Fix 5: auditMainSessionTurn emits change_turn_audit with usage on own running review and review_handoff', async (t) => {
  const dir = mkTmp(t, 'paseo-fp5-');
  const home = path.join(dir, 'home');
  const repo = path.join(dir, 'app');
  const wt = path.join(dir, 'wt');
  const tel = path.join(dir, 'metrics.jsonl');
  fs.mkdirSync(home, { recursive: true });
  initRepo(repo, { 'src/a.mjs': 'export const a = 1;\n' });
  git(repo, ['worktree', 'add', '-q', '-b', 'feat/fp5', wt, 'main']);
  withEnv(t, { PASEO_HOME: home, PIPELINE_CONTROL_STATE_FILE: path.join(home, 'state.json'), PIPELINE_TELEMETRY: '1', PIPELINE_TELEMETRY_FILE: tel });
  const store = new stateMod.ControlStateStore(home);
  const realRepo = fs.realpathSync(repo);
  const realWt = fs.realpathSync(wt);
  const now = Date.now();
  const sent = [];
  const paseo = {
    agents: {
      ref: (id) => ({
        refresh: async () => ({ agent: { id, status: 'idle', lastUsage: { inputTokens: 1000, cachedInputTokens: 4000, outputTokens: 200, totalCostUsd: 1.25 } } }),
        send: async (msg) => { sent.push(msg); },
        timeline: { refetch: async () => ({ entries: [{ item: { type: 'assistant_message', text: '继续。' } }] }) },
      }),
    },
  };

  store.upsertAgent({
    agentId: 'orch-5', parentAgentId: null, workspaceId: 'ws-p', cwd: repo,
    repoRoot: realRepo, wtRoot: realRepo, branch: 'main', role: 'shangshu', access: 'reader', isOrchestrator: true,
    providerPair: 'claude/flash', title: 'orch', startedAt: now, lastActivityAt: now, inTurn: true, stallHandled: false,
    activeWorktree: realWt, activeWorktreeUpdatedAt: now, lastTurnHead: null,
  });

  // Case 1: Own running review on feat/fp5 suppresses Auto-continue but still records change_turn_audit + usage
  write(wt, 'src/a.mjs', 'export const a = 2;\n');
  git(wt, ['add', '.']);
  git(wt, ['commit', '-qm', 'feat: step 1']);
  const sha1 = git(wt, ['rev-parse', 'HEAD']);
  const rKey1 = store.reviewKey(realRepo, 'feat/fp5', sha1);
  store.upsertReview({
    key: rKey1, repoRoot: realRepo, sourceWorktree: realWt, reviewWorktree: dir, workspaceId: 'ws-r',
    branch: 'feat/fp5', baseBranch: 'main', sha: sha1, change: null, agentId: 'rev-5', parentAgentId: 'orch-5',
    providerPair: 'codex/gpt-5', status: 'running', round: 1, createdAt: now, updatedAt: now,
  });
  const res1 = await watchdogMod.auditMainSessionTurn({ id: 'orch-5', cwd: repo }, store.getAgent('orch-5'), now - 1000, paseo, store);
  assert.deepEqual(res1, { audited: false, continued: false });
  assert.equal(sent.length, 0);
  const audits1 = fs.readFileSync(tel, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.event === 'change_turn_audit');
  assert.equal(audits1.length, 1);
  assert.equal(audits1[0].delegated, true);
  assert.equal(audits1[0].usage?.totalCostUsd, 1.25);

  // Case 2: Fast completed review (review_handoff) still records change_turn_audit + usage
  store.updateReview(rKey1, { status: 'completed', verdict: 'PASS', result: { report: 'PASS', completedAt: now + 500, budgetExhausted: false, hardCapReached: false, converging: false } });
  const res2 = await watchdogMod.auditMainSessionTurn({ id: 'orch-5', cwd: repo }, store.getAgent('orch-5'), now - 500, paseo, store);
  assert.deepEqual(res2, { audited: true, continued: false, reason: 'review_handoff' });
  assert.equal(sent.length, 0);
  const audits2 = fs.readFileSync(tel, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.event === 'change_turn_audit');
  assert.equal(audits2.length, 2);
  assert.equal(audits2[1].usage?.totalCostUsd, 1.25);
});

test('Fix 6: tool-guard-hook emits non-blocking warning on primary main behavioral source edits in managed repo', (t) => {
  const dir = mkTmp(t, 'paseo-fp6-');
  const repo = path.join(dir, 'managed');
  initRepo(repo, {
    'openspec/config.yaml': 'schema: paseo-tier2\n',
    'src/app.ts': 'export const x = 1;\n',
    'docs/note.md': '# doc\n',
  });
  const callHook = (filePath, envExtra = {}) => {
    const res = spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify({ tool_name: 'Write', cwd: repo, tool_input: { file_path: filePath } }),
      encoding: 'utf8',
      env: { ...GIT_ENV, ...envExtra },
    });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim() ? JSON.parse(res.stdout).hookSpecificOutput : {};
  };

  const warned = callHook(path.join(repo, 'src/app.ts'));
  assert.equal(warned.permissionDecision, undefined, 'warning must stay non-blocking');
  assert.match(warned.additionalContext, /Warning: editing behavioral source on primary `main`\/`master` \(src\/app\.ts\)/);

  assert.deepEqual(callHook(path.join(repo, 'docs/note.md')), {});
  assert.deepEqual(callHook(path.join(repo, 'openspec/config.yaml')), {});
  assert.deepEqual(callHook(path.join(repo, 'src/app.ts'), { PIPELINE_ALLOW_PRIMARY_MAIN_EDIT: '1' }), {});
});
