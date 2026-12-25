import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const PLUGIN_DIR = path.resolve(import.meta.dirname, '..', 'plugin');
const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@e', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@e' };

let outDir;
let cfgMod;
let stateMod;
let schedMod;
let mtMod;
let wdMod;
let toolsMod;

before(() => {
  const req = createRequire(path.join(PLUGIN_DIR, 'package.json'));
  const ts = req('typescript');
  outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-gps-build-'));
  fs.symlinkSync(path.join(PLUGIN_DIR, 'node_modules'), path.join(outDir, 'node_modules'));
  fs.mkdirSync(path.join(outDir, 'server'));
  fs.copyFileSync(path.join(PLUGIN_DIR, 'server', 'roles.json'), path.join(outDir, 'server', 'roles.json'));
  fs.copyFileSync(path.join(PLUGIN_DIR, 'server', 'policy.json'), path.join(outDir, 'server', 'policy.json'));
  for (const name of ['config', 'state', 'guards', 'merge-train', 'scheduler', 'watchdog', 'tools']) {
    const src = fs.readFileSync(path.join(PLUGIN_DIR, 'server', `${name}.ts`), 'utf8');
    const out = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } });
    fs.writeFileSync(path.join(outDir, 'server', `${name}.js`), out.outputText, 'utf8');
  }
  const load = createRequire(path.join(PLUGIN_DIR, 'package.json'));
  cfgMod = load(path.join(outDir, 'server', 'config.js'));
  stateMod = load(path.join(outDir, 'server', 'state.js'));
  schedMod = load(path.join(outDir, 'server', 'scheduler.js'));
  mtMod = load(path.join(outDir, 'server', 'merge-train.js'));
  wdMod = load(path.join(outDir, 'server', 'watchdog.js'));
  toolsMod = load(path.join(outDir, 'server', 'tools.js'));
});

after(() => { if (outDir) fs.rmSync(outDir, { recursive: true, force: true }); });

function setupEnv(t) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-gps-')));
  const home = path.join(tmp, 'home');
  const repo = path.join(tmp, 'repo');
  const wt = path.join(tmp, 'repo-wt-sched');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({
    daemon: {
      agentProfiles: [
        { id: 'agent_profile_gongbu', provider: 'claude', model: 'flash', modeId: 'auto' },
        { id: 'agent_profile_anchasi', provider: 'codex', model: 'gpt', modeId: 'full-access' },
        { id: 'agent_profile_hanlin', provider: 'antigravity', model: 'gemini-4-neon', modeId: 'full-access' },
        { id: 'agent_profile_gaogong', provider: 'claude', model: 'glm', modeId: 'auto' },
      ],
    },
    plugins: { 'paseo-pipeline-control': { path: PLUGIN_DIR } },
  }));
  const saved = { PASEO_HOME: process.env.PASEO_HOME, PIPELINE_CONTROL_STATE_FILE: process.env.PIPELINE_CONTROL_STATE_FILE, PIPELINE_PROVIDER_HEALTH_FILE: process.env.PIPELINE_PROVIDER_HEALTH_FILE, PIPELINE_MAX_CONCURRENT_WRITERS: process.env.PIPELINE_MAX_CONCURRENT_WRITERS };
  process.env.PASEO_HOME = home;
  process.env.PIPELINE_CONTROL_STATE_FILE = path.join(home, 'state.json');
  process.env.PIPELINE_PROVIDER_HEALTH_FILE = path.join(home, 'health.json');
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const g = (dir, ...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: GIT_ENV }).trim();
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  for (const f of ['a.mjs', 'b.mjs', 'c.mjs']) fs.writeFileSync(path.join(repo, 'src', f), `export const ${f[0]} = 1;\n`);
  g(repo, 'init', '-b', 'main'); g(repo, 'add', '.'); g(repo, 'commit', '-m', 'init');
  g(repo, 'worktree', 'add', '-b', 'feat/sched', wt, 'main');
  return { tmp, home, repo, wt, g };
}

test('SCEN-GPS-01: selectProviderPair honors quota, diagnostic, family heterogeneity, and graceful SDK fallback', async (t) => {
  setupEnv(t);
  assert.equal(schedMod.providerFamily('codex/gpt'), 'openai');
  assert.equal(schedMod.providerFamily('claude/sonnet'), 'anthropic');
  assert.equal(schedMod.providerFamily('antigravity/gemini-4-neon'), 'google');

  // Exhaust primary codex/gpt via SDK listUsage -> must pick healthy non-openai, non-anthropic reviewer!
  const sel = await schedMod.selectProviderPair({
    role: 'anchasi',
    excludedPairs: ['claude/opus'],
    requireHeterogeneousFrom: ['claude/sonnet', 'codex/gpt'],
    paseo: {
      providers: {
        listUsage: async () => [{ pair: 'codex/gpt', remainingPct: 1, exhausted: true }, { pair: 'antigravity/gemini-4-neon', remainingPct: 80 }],
        diagnostic: async () => [{ provider: 'claude', available: true }, { provider: 'antigravity', available: true }],
      },
    },
  });
  assert.ok(sel);
  assert.equal(sel.pair, 'antigravity/gemini-4-neon');
  assert.equal(sel.family, 'google');
  assert.equal(sel.source, 'sdk');

  // Diagnostic marks codex unavailable; listUsage throws -> graceful fallback without crashing
  const selFallback = await schedMod.selectProviderPair({
    role: 'anchasi',
    excludedPairs: [],
    requireHeterogeneousFrom: ['claude/flash'],
    paseo: {
      providers: {
        diagnostic: async () => [{ provider: 'codex', status: 'unavailable' }],
        listUsage: async () => { throw new Error('SDK timeout'); },
      },
    },
  });
  assert.ok(selFallback);
  assert.notEqual(selFallback.pair, 'codex/gpt');
  assert.notEqual(selFallback.family, 'anthropic');

  // Missing providers SDK degrades cleanly to profile default
  const selNoSdk = await schedMod.selectProviderPair({ role: 'anchasi', excludedPairs: ['claude/flash'], requireHeterogeneousFrom: ['claude/flash'] });
  assert.equal(selNoSdk.pair, 'codex/gpt');
  assert.equal(selNoSdk.family, 'openai');

  // Exhausted router MUST fail closed in dispatchLeasedWorker (never silently dispatch onto exhausted profile)
  const { home, wt } = setupEnv(t);
  const failStore = new stateMod.ControlStateStore(home);
  let createCalls = 0;
  const failRes = await schedMod.dispatchLeasedWorker({
    store: failStore,
    paseo: {
      providers: { diagnostic: async () => [{ provider: 'claude', available: false }, { provider: 'codex', available: false }, { provider: 'antigravity', available: false }] },
      workspaces: { open: async () => ({ id: 'ws-x', agents: { create: async () => { createCalls += 1; return { id: 'bad' }; } } }) },
    },
    parentAgentId: 'coord-1',
    wt: cfgMod.inspectWorktreeFast(wt),
    bound: null,
    item: { slug: 'fail-closed', goal: 'x', scopes: ['src/a.mjs'], role: 'gongbu', change: null },
    enqueuedAt: Date.now(),
  });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.stage, 'provider-unavailable');
  assert.equal(createCalls, 0);
});

test('SCEN-GPS-02: wave_dispatch queues under backpressure & dependsOn, drains automatically, and emits single wave-complete wake', async (t) => {
  const { home, wt } = setupEnv(t);
  process.env.PIPELINE_MAX_CONCURRENT_WRITERS = '1';
  const store = new stateMod.ControlStateStore(home);
  const created = [];
  const sent = [];
  const paseo = {
    workspaces: {
      open: async () => ({
        id: 'ws-1',
        agents: {
          create: async (spec) => {
            const id = `w-${created.length + 1}`;
            created.push({ id, ...spec });
            return { id, workspaceId: 'ws-1' };
          },
        },
      }),
    },
    agents: { ref: (id) => ({ send: async (msg) => { sent.push({ id, msg }); } }) },
  };
  const tools = toolsMod.createPipelineTools(store, new mtMod.MergeTrain(store, { send: async () => {} }));
  const waveDispatch = tools.find((x) => x.name === 'wave_dispatch');
  const waveStatus = tools.find((x) => x.name === 'wave_status');
  const parent = { id: 'coord-1', cwd: wt, background: false, metadata: {} };

  const res = await waveDispatch.execute(waveDispatch.input.parse({
    tasks: [
      { slug: 't-a', goal: 'edit a', scope: ['src/a.mjs'] },
      { slug: 't-b', goal: 'edit b after a', scope: ['src/b.mjs'], dependsOn: ['t-a'] },
    ],
  }), { agent: parent, paseo });
  assert.equal(Boolean(res.isError), false, res.text);
  assert.equal(res.structuredContent.dispatched.length, 1);
  assert.equal(res.structuredContent.queued.length, 1);
  assert.equal(res.structuredContent.queueDepth, 1);

  const st1 = await waveStatus.execute({}, { agent: parent, paseo });
  assert.equal(st1.structuredContent.queueDepth, 1);
  assert.equal(st1.structuredContent.routing.mode, 'delegated_wave');

  // Finish t-a -> must auto-drain t-b and NOT fire Wave complete yet!
  await wdMod.auditLeaseTurn(store.findLeaseByAgent('w-1'), { kind: 'completed' }, paseo, store);
  assert.equal(created.length, 2, 't-b should auto-dispatch after t-a completes');
  assert.equal(sent.some((s) => /Wave complete/.test(s.msg)), false);
  const drainedTask = store.listQueuedTasks(wt, true).find((q) => q.slug === 't-b');
  assert.equal(drainedTask.status, 'dispatched');
  assert.equal(typeof drainedTask.queueWaitMs, 'number');

  // Finish t-b -> NOW emit single Wave complete wakeup
  await wdMod.auditLeaseTurn(store.findLeaseByAgent('w-2'), { kind: 'completed' }, paseo, store);
  assert.equal(sent.filter((s) => /Wave complete/.test(s.msg)).length, 1);

  // Concurrent completions must reserve queued task t-c exactly once (no duplicate dispatch race)
  process.env.PIPELINE_MAX_CONCURRENT_WRITERS = '2';
  const beforeCount = created.length;
  await waveDispatch.execute(waveDispatch.input.parse({
    tasks: [
      { slug: 'p-1', goal: 'p1', scope: ['src/a.mjs'] },
      { slug: 'p-2', goal: 'p2', scope: ['src/b.mjs'] },
      { slug: 't-c', goal: 'c after backpressure', scope: ['src/c.mjs'] },
    ],
  }), { agent: parent, paseo });
  assert.equal(created.length, beforeCount + 2);
  const l1 = store.listLeases(wt, false).find((l) => l.slug === 'p-1');
  const l2 = store.listLeases(wt, false).find((l) => l.slug === 'p-2');
  await Promise.all([
    wdMod.auditLeaseTurn(l1, { kind: 'completed' }, paseo, store),
    wdMod.auditLeaseTurn(l2, { kind: 'completed' }, paseo, store),
  ]);
  const cDispatches = created.filter((c) => c.labels?.['pipeline.lease-slug'] === 't-c');
  assert.equal(cDispatches.length, 1, 'queued task t-c must be dispatched exactly once under concurrent completions');
});

test('SCEN-GPS-03: slice_review persists structured BLOCKED findings and warm-reuses prior anchasi on R2', async (t) => {
  const { home, repo, wt, g } = setupEnv(t);
  const store = new stateMod.ControlStateStore(home);
  const sent = [];
  const created = [];
  const archived = [];
  let prevStatus = 'idle';
  const paseo = {
    workspaces: {
      open: async () => ({
        id: 'ws-rev-2',
        agents: {
          create: async (spec) => {
            const id = `rev-${created.length + 1}`;
            created.push({ id, ...spec });
            return { id, workspaceId: 'ws-rev-2' };
          },
        },
      }),
      ref: (id) => ({ archive: async () => { archived.push(id); } }),
    },
    agents: {
      ref: (id) => ({
        refresh: async () => ({ agent: { id, status: prevStatus } }),
        send: async (msg) => { sent.push({ id, msg }); },
      }),
    },
  };

  // Verify structured findings parser extracts P0/P1 items cleanly
  const findings = wdMod.parseReviewFindingsText('BLOCKED\nAdvisory\nCounts: P0=0 P1=1 P2=0\n- [P1] src/a.mjs:1: wrong initial value\n');
  assert.equal(findings.length, 1);
  assert.equal(findings[0].severity, 'P1');
  assert.equal(findings[0].location, 'src/a.mjs:1');

  // Bind Tier 2-Lite so slice_review doesn't require OpenSpec closure
  const gDir = path.resolve(wt, g(wt, 'rev-parse', '--git-dir'));
  fs.writeFileSync(path.join(gDir, 'paseo-change-binding.json'), JSON.stringify({ mode: 'none', reason: 'fix a' }));
  fs.writeFileSync(path.join(wt, 'src/a.mjs'), 'export const a = 2;\n');
  g(wt, 'add', '.'); g(wt, 'commit', '-m', 'r1 commit');
  const r1Sha = g(wt, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(gDir, 'paseo-reviews.jsonl'), `${JSON.stringify({ ts: Date.now() - 1000, mode: 'tier2', branch: 'feat/sched', sha: r1Sha, verdict: 'BLOCKED', reviewer: 'rev-prev', counts: { p0: 0, p1: 1, p2: 0 } })}\n`);
  store.upsertReview({
    key: store.reviewKey(repo, 'feat/sched', r1Sha), repoRoot: repo, sourceWorktree: wt, reviewWorktree: wt,
    workspaceId: 'ws-rev-1', branch: 'feat/sched', baseBranch: 'main', sha: r1Sha, change: null,
    agentId: 'rev-prev', parentAgentId: 'coord-1', providerPair: 'codex/gpt', status: 'completed', verdict: 'BLOCKED',
    round: 1, findings, result: { report: 'BLOCKED', counts: { p0: 0, p1: 1, p2: 0 }, findings, budgetExhausted: false, hardCapReached: false, converging: false, completedAt: Date.now() - 1000 },
    createdAt: Date.now() - 2000, updatedAt: Date.now() - 1000,
  });

  // R2 fix commit + matching verify receipt
  fs.writeFileSync(path.join(wt, 'src/a.mjs'), 'export const a = 3;\n');
  g(wt, 'add', '.'); g(wt, 'commit', '-m', 'r2 fix');
  const r2Sha = g(wt, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(gDir, 'paseo-tier2-verify.json'), JSON.stringify({ tip: r2Sha, allVerifyPassed: true }));

  const tools = toolsMod.createPipelineTools(store, new mtMod.MergeTrain(store, { send: async () => {} }));
  const sliceReview = tools.find((x) => x.name === 'slice_review');
  const r2Res = await sliceReview.execute(sliceReview.input.parse({ cwd: wt }), { agent: { id: 'coord-1', cwd: wt, provider: 'claude', metadata: {} }, paseo });
  assert.equal(Boolean(r2Res.isError), false, r2Res.text);
  assert.equal(r2Res.structuredContent.reviewerReused, true);
  assert.equal(r2Res.structuredContent.round, 2);
  assert.equal(r2Res.structuredContent.agentId, 'rev-prev');
  assert.equal(created.length, 0, 'warm reuse must NOT cold-start a new agent');
  assert.match(sent[0].msg, /DELTA RECHECK/);
  assert.match(sent[0].msg, /wrong initial value/);
  assert.match(sent[0].msg, /\+export const a = 3;/);

  // Warm reuse MUST reject same-family contributor (codex/gpt-5.4 excludes prior codex/gpt)
  assert.equal(schedMod.getWarmReviewer(store, repo, 'feat/sched', r2Sha, new Set(['codex/gpt-5.4'])), null);

  // Consume R1 first, then complete R2 PASS on reused rev-prev -> wave_status MUST consume R2!
  const r1Key = store.reviewKey(repo, 'feat/sched', r1Sha);
  const r2Key = store.reviewKey(repo, 'feat/sched', r2Sha);
  store.updateReview(r1Key, { consumedAt: Date.now() - 500 });
  store.updateReview(r2Key, {
    status: 'completed',
    verdict: 'PASS',
    result: { report: 'PASS\nAdvisory\nCounts: P0=0 P1=0 P2=0', counts: { p0: 0, p1: 0, p2: 0 }, budgetExhausted: false, hardCapReached: false, converging: false, completedAt: Date.now() },
  });
  const waveStatus = tools.find((x) => x.name === 'wave_status');
  const consumed = await waveStatus.execute({ consumeReviewAgentId: 'rev-prev' }, { agent: { id: 'coord-1', cwd: wt, metadata: {} }, paseo });
  assert.equal(consumed.structuredContent.ok, true);
  assert.equal(consumed.structuredContent.verdict, 'PASS');
  assert.equal(consumed.structuredContent.sha, r2Sha);

  // SCEN-GPS-04: archiveWorkspaceSafe invokes workspace.archive and tolerates failures
  assert.equal(await schedMod.archiveWorkspaceSafe(paseo, 'ws-rev-1'), true);
  assert.deepEqual(archived, ['ws-rev-1']);
  assert.equal(await schedMod.archiveWorkspaceSafe({ workspaces: { ref: () => ({ archive: async () => { throw new Error('gone'); } }) } }, 'ws-bad'), false);
});
