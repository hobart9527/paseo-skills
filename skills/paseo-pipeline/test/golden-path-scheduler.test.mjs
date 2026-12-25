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
  const idxSrc = fs.readFileSync(path.join(PLUGIN_DIR, 'index.server.ts'), 'utf8');
  const idxOut = ts.transpileModule(idxSrc, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } });
  fs.writeFileSync(path.join(outDir, 'index.server.js'), idxOut.outputText, 'utf8');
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
  const wtB = path.join(tmp, 'repo-wt-other');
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
  const saved = {
    PASEO_HOME: process.env.PASEO_HOME,
    PIPELINE_CONTROL_STATE_FILE: process.env.PIPELINE_CONTROL_STATE_FILE,
    PIPELINE_PROVIDER_HEALTH_FILE: process.env.PIPELINE_PROVIDER_HEALTH_FILE,
    PIPELINE_MAX_CONCURRENT_WRITERS: process.env.PIPELINE_MAX_CONCURRENT_WRITERS,
    PIPELINE_HOME: process.env.PIPELINE_HOME,
  };
  process.env.PASEO_HOME = home;
  process.env.PIPELINE_CONTROL_STATE_FILE = path.join(home, 'state.json');
  process.env.PIPELINE_PROVIDER_HEALTH_FILE = path.join(home, 'health.json');
  process.env.PIPELINE_HOME = path.resolve(PLUGIN_DIR, '..');
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const g = (dir, ...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: GIT_ENV }).trim();
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  for (const f of ['a.mjs', 'b.mjs', 'c.mjs']) fs.writeFileSync(path.join(repo, 'src', f), `export const ${f[0]} = 1;\n`);
  g(repo, 'init', '-b', 'main'); g(repo, 'add', '.'); g(repo, 'commit', '-m', 'init');
  g(repo, 'worktree', 'add', '-b', 'feat/sched', wt, 'main');
  g(repo, 'worktree', 'add', '-b', 'feat/other', wtB, 'main');
  return { tmp, home, repo, wt, wtB, g };
}

test('SCEN-GPS-01: selectProviderPair honors quota, diagnostic, family heterogeneity, fallback, and fail-closed dispatch', async (t) => {
  const { home, wt } = setupEnv(t);
  assert.equal(schedMod.providerFamily('codex/gpt'), 'openai');
  assert.equal(schedMod.providerFamily('claude/sonnet'), 'anthropic');
  assert.equal(schedMod.providerFamily('antigravity/gemini-4-neon'), 'google');

  // P1 #1: exact @getpaseo/protocol ProviderUsageListResponse & ListAvailableProvidersResponse shapes
  const sel = await schedMod.selectProviderPair({
    role: 'anchasi',
    excludedPairs: ['claude/opus'],
    requireHeterogeneousFrom: ['claude/sonnet', 'codex/gpt'],
    paseo: {
      providers: {
        listUsage: async () => ({
          requestId: 'req-1',
          fetchedAt: new Date().toISOString(),
          providers: [
            { providerId: 'codex', displayName: 'Codex', status: 'available', planLabel: 'Pro', windows: [{ id: '5h', label: '5h', usedPct: 100, remainingPct: 0, tone: 'danger' }] },
            { providerId: 'antigravity', displayName: 'Antigravity', status: 'available', planLabel: 'Pro', windows: [{ id: 'w1', label: 'daily', usedPct: 20, remainingPct: 80 }] },
            { providerId: 'claude', displayName: 'Claude', status: 'unavailable', planLabel: null, windows: [] },
          ],
        }),
        listAvailable: async () => ({
          requestId: 'req-2',
          fetchedAt: new Date().toISOString(),
          providers: [
            { provider: 'codex', available: true },
            { provider: 'antigravity', available: true },
            { provider: 'claude', available: true },
          ],
        }),
      },
    },
  });
  assert.equal(sel.pair, 'antigravity/gemini-4-hydrogen');
  assert.equal(sel.family, 'google');
  assert.equal(sel.remainingPct, 80);
  assert.equal(sel.source, 'sdk');

  // Usage status "unavailable" (no usage source) MUST NOT mark a provider offline!
  const selNoUsageSource = await schedMod.selectProviderPair({
    role: 'gongbu',
    paseo: {
      providers: {
        listUsage: async () => ({
          requestId: 'req-u',
          fetchedAt: new Date().toISOString(),
          providers: [{ providerId: 'claude', displayName: 'Claude', status: 'unavailable', planLabel: null, windows: [] }],
        }),
        listAvailable: async () => ({
          requestId: 'req-a',
          fetchedAt: new Date().toISOString(),
          providers: [{ provider: 'claude', available: true }],
        }),
      },
    },
  });
  assert.equal(selNoUsageSource.pair, 'claude/flash');

  // Diagnostic fallback accepts concrete provider string and returns { provider, diagnostic: string }; listUsage throws -> graceful fallback
  const diagCalls = [];
  const selFallback = await schedMod.selectProviderPair({
    role: 'anchasi', excludedPairs: [], requireHeterogeneousFrom: ['claude/flash'],
    paseo: {
      providers: {
        diagnostic: async (provider) => {
          diagCalls.push(provider);
          return { requestId: 'd-1', provider, diagnostic: provider === 'codex' ? 'codex: not available (missing binary)' : 'ok' };
        },
        listUsage: async () => { throw new Error('SDK timeout'); },
      },
    },
  });
  assert.ok(diagCalls.includes('codex'), 'diagnostic must be called with concrete provider name');
  assert.ok(selFallback);
  assert.notEqual(selFallback.pair, 'codex/gpt');
  assert.notEqual(selFallback.family, 'anthropic');

  const selNoSdk = await schedMod.selectProviderPair({ role: 'anchasi', excludedPairs: ['claude/flash'], requireHeterogeneousFrom: ['claude/flash'] });
  assert.equal(selNoSdk.pair, 'codex/gpt');
  assert.equal(selNoSdk.family, 'openai');

  const failStore = new stateMod.ControlStateStore(home);
  let createCalls = 0;
  const failRes = await schedMod.dispatchLeasedWorker({
    store: failStore,
    paseo: {
      providers: {
        listAvailable: async () => ({
          requestId: 'req-f',
          fetchedAt: new Date().toISOString(),
          providers: [{ provider: 'claude', available: false }, { provider: 'codex', available: false }, { provider: 'antigravity', available: false }],
        }),
      },
      workspaces: { open: async () => ({ id: 'ws-x', agents: { create: async () => { createCalls += 1; return { id: 'bad' }; } } }) },
    },
    parentAgentId: 'coord-1', wt: cfgMod.inspectWorktreeFast(wt), bound: null,
    item: { slug: 'fail-closed', goal: 'x', scopes: ['src/a.mjs'], role: 'gongbu', change: null }, enqueuedAt: Date.now(),
  });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.stage, 'provider-unavailable');
  assert.equal(createCalls, 0);
});

test('SCEN-GPS-02: cross-worktree queue drain & no premature wave-complete wake while dispatched create is in flight', async (t) => {
  const { home, wt, wtB } = setupEnv(t);
  process.env.PIPELINE_MAX_CONCURRENT_WRITERS = '1';
  const store = new stateMod.ControlStateStore(home);
  const created = [];
  const sent = [];
  let createGate = null;
  const paseo = {
    workspaces: {
      open: async () => ({
        id: 'ws-1',
        agents: {
          create: async (spec) => {
            if (createGate && spec.labels?.['pipeline.lease-slug'] === 't-c') await createGate;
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
  const parentA = { id: 'coord-a', cwd: wt, background: false, metadata: {} };
  const parentB = { id: 'coord-b', cwd: wtB, background: false, metadata: {} };

  // P1 #1: cap=1, worker active in wt A, task queued in wt B -> finishing A MUST auto-drain B!
  const dA = await waveDispatch.execute(waveDispatch.input.parse({ slug: 'wt-a', goal: 'a', scope: ['src/a.mjs'] }), { agent: parentA, paseo });
  assert.equal(Boolean(dA.isError), false, dA.text);
  const dB = await waveDispatch.execute(waveDispatch.input.parse({ slug: 'wt-b', goal: 'b', scope: ['src/b.mjs'] }), { agent: parentB, paseo });
  assert.equal(Boolean(dB.isError), false, dB.text);
  assert.equal(dB.structuredContent.queueDepth, 1);

  await wdMod.auditLeaseTurn(store.findLeaseByAgent('w-1'), { kind: 'completed' }, paseo, store);
  assert.equal(created.filter((c) => c.labels?.['pipeline.lease-slug'] === 'wt-b').length, 1, 'wt-b must drain after wt-a finishes');
  assert.equal(store.listQueuedTasks(wtB, true).find((q) => q.slug === 'wt-b').status, 'dispatched');
  await wdMod.auditLeaseTurn(store.findLeaseByAgent('w-2'), { kind: 'completed' }, paseo, store);

  // P1 #2: concurrent sibling completion MUST NOT emit Wave complete while queued t-c create is in flight!
  process.env.PIPELINE_MAX_CONCURRENT_WRITERS = '2';
  sent.length = 0;
  let releaseGate;
  createGate = new Promise((res) => { releaseGate = res; });
  await waveDispatch.execute(waveDispatch.input.parse({
    tasks: [
      { slug: 'p-1', goal: 'p1', scope: ['src/a.mjs'] },
      { slug: 'p-2', goal: 'p2', scope: ['src/b.mjs'] },
      { slug: 't-c', goal: 'c', scope: ['src/c.mjs'] },
    ],
  }), { agent: parentA, paseo });
  const l1 = store.listLeases(wt, false).find((l) => l.slug === 'p-1');
  const l2 = store.listLeases(wt, false).find((l) => l.slug === 'p-2');
  const pDone = Promise.all([
    wdMod.auditLeaseTurn(l1, { kind: 'completed' }, paseo, store),
    wdMod.auditLeaseTurn(l2, { kind: 'completed' }, paseo, store),
  ]);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(sent.some((s) => /Wave complete/.test(s.msg)), false, 'must NOT wake Wave complete while t-c create is in flight');
  releaseGate();
  await pDone;
  createGate = null;
  const cCreated = created.filter((c) => c.labels?.['pipeline.lease-slug'] === 't-c');
  assert.equal(cCreated.length, 1, 't-c must be dispatched exactly once');
  await wdMod.auditLeaseTurn(store.findLeaseByAgent(cCreated[0].id), { kind: 'completed' }, paseo, store);
  assert.equal(sent.filter((s) => /Wave complete/.test(s.msg)).length, 1, 'must emit single Wave complete once t-c finishes');

  // R3 P1 #2: concurrent immediate wave_dispatch with cap=1 and identical scope creates ONLY 1 worker
  process.env.PIPELINE_MAX_CONCURRENT_WRITERS = '1';
  let releaseImm;
  const immGate = new Promise((r) => { releaseImm = r; });
  const immCreated = [];
  const immPaseo = {
    workspaces: {
      open: async () => ({
        id: 'ws-imm',
        agents: {
          create: async (spec) => {
            await immGate;
            const id = `imm-${immCreated.length + 1}`;
            immCreated.push({ id, ...spec });
            return { id, workspaceId: 'ws-imm' };
          },
        },
      }),
    },
    agents: { ref: (id) => ({ send: async (msg) => { sent.push({ id, msg }); } }) },
  };
  const bothPromise = Promise.all([
    waveDispatch.execute(waveDispatch.input.parse({ slug: 'same-1', goal: 'first', scope: ['src/a.mjs'] }), { agent: parentA, paseo: immPaseo }),
    waveDispatch.execute(waveDispatch.input.parse({ slug: 'same-2', goal: 'second', scope: ['src/a.mjs'] }), { agent: parentA, paseo: immPaseo }),
  ]);
  await new Promise((r) => setTimeout(r, 30));
  releaseImm();
  const [imm1, imm2] = await bothPromise;
  assert.equal(immCreated.length, 1, 'concurrent immediate wave_dispatch must only create 1 worker for same.txt');
  assert.ok([imm1, imm2].some((r) => r.isError || r.structuredContent?.queued?.length === 1 || r.structuredContent?.queueDepth >= 1));
  await wdMod.auditLeaseTurn(store.findLeaseByAgent(immCreated[0].id), { kind: 'completed' }, immPaseo, store);
  for (const q of store.listQueuedTasks(wt, false)) store.updateQueuedTask(q.key, { status: 'canceled' });

  // R3 P1 #3: queued B fails creation -> C automatically backfills; when only D (depends on failed B) remains -> parent is woken!
  process.env.PIPELINE_MAX_CONCURRENT_WRITERS = '1';
  sent.length = 0;
  const backfillCreated = [];
  const bfPaseo = {
    workspaces: {
      open: async () => ({
        id: 'ws-bf',
        agents: {
          create: async (spec) => {
            const slug = spec.labels?.['pipeline.lease-slug'];
            if (slug === 'bf-b') throw new Error('simulated spawn failure');
            const id = `bf-${backfillCreated.length + 1}`;
            backfillCreated.push({ id, slug });
            return { id, workspaceId: 'ws-bf' };
          },
        },
      }),
    },
    agents: { ref: (id) => ({ send: async (msg) => { sent.push({ id, msg }); } }) },
  };
  await waveDispatch.execute(waveDispatch.input.parse({
    tasks: [
      { slug: 'bf-a', goal: 'a', scope: ['src/a.mjs'] },
      { slug: 'bf-b', goal: 'b fails', scope: ['src/b.mjs'] },
      { slug: 'bf-c', goal: 'c backfills', scope: ['src/c.mjs'] },
      { slug: 'bf-d', goal: 'd blocked on b', scope: ['src/d.mjs'], dependsOn: ['bf-b'] },
    ],
  }), { agent: parentA, paseo: bfPaseo });
  await wdMod.auditLeaseTurn(store.listLeases(wt, false).find((l) => l.slug === 'bf-a'), { kind: 'completed' }, bfPaseo, store);
  assert.equal(backfillCreated.filter((x) => x.slug === 'bf-c').length, 1, 'bf-c must automatically backfill after bf-b fails creation');
  assert.equal(store.listQueuedTasks(wt, true).find((q) => q.slug === 'bf-b').status, 'failed');
  assert.ok(sent.some((s) => /bf-b.*failed/i.test(s.msg)), 'parent must be notified of bf-b creation failure');

  await wdMod.auditLeaseTurn(store.listLeases(wt, false).find((l) => l.slug === 'bf-c'), { kind: 'completed' }, bfPaseo, store);
  assert.ok(sent.some((s) => /Wave complete/.test(s.msg) && /bf-d/.test(s.msg)), 'parent must be woken with blocked bf-d summary when no runnable tasks remain');
});

test('SCEN-GPS-03: real end-to-end warm snapshot retention, in-place retarget, PASS release/archive, and missing-snapshot cold fallback', async (t) => {
  const { home, wt, g } = setupEnv(t);
  const store = new stateMod.ControlStateStore(home);
  const sent = [];
  const created = [];
  const archived = [];
  const replies = new Map();
  const openedWs = [];
  const paseo = {
    workspaces: {
      open: async (dir) => {
        const wsId = `ws-rev-${openedWs.length + 1}`;
        openedWs.push({ wsId, dir });
        return {
          id: wsId,
          agents: {
            create: async (spec) => {
              const id = `rev-${created.length + 1}`;
              created.push({ id, wsId, ...spec });
              return { id, workspaceId: wsId };
            },
          },
        };
      },
      ref: (id) => ({ archive: async () => { archived.push(id); } }),
    },
    agents: {
      ref: (id) => ({
        refresh: async () => ({ agent: { id, status: 'idle' } }),
        send: async (msg) => { sent.push({ id, msg }); },
        timeline: { refetch: async () => ({ entries: [{ item: { type: 'assistant_message', text: replies.get(id) || '' }, timestamp: Date.now() }] }) },
      }),
    },
  };

  const gDir = path.resolve(wt, g(wt, 'rev-parse', '--git-dir'));
  fs.writeFileSync(path.join(gDir, 'paseo-change-binding.json'), JSON.stringify({ mode: 'none', reason: 'fix a' }));
  fs.writeFileSync(path.join(wt, 'src/a.mjs'), 'export const a = 2;\n');
  g(wt, 'add', '.'); g(wt, 'commit', '-m', 'r1 commit');
  const r1Sha = g(wt, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(gDir, 'paseo-tier2-verify.json'), JSON.stringify({ tip: r1Sha, allVerifyPassed: true }));

  const tools = toolsMod.createPipelineTools(store, new mtMod.MergeTrain(store, { send: async () => {} }));
  const sliceReview = tools.find((x) => x.name === 'slice_review');
  const waveStatus = tools.find((x) => x.name === 'wave_status');
  const caller = { id: 'coord-1', cwd: wt, provider: 'claude', metadata: {} };

  // R1 dispatch creates real detached snapshot
  const r1 = await sliceReview.execute(sliceReview.input.parse({ cwd: wt }), { agent: caller, paseo });
  assert.equal(Boolean(r1.isError), false, r1.text);
  const snapDir = r1.structuredContent.reviewWorktree;
  const wsId1 = r1.structuredContent.workspaceId;
  const agentId1 = r1.structuredContent.agentId;
  assert.equal(fs.existsSync(snapDir), true);

  // R1 finishes BLOCKED via real handleTurnAfter -> record-review
  replies.set(agentId1, 'BLOCKED\nAdvisory evidence for the human\'s merge decision, not an autonomous loop; an unresolved BLOCKED verdict requires explicit human acceptance or fix before merge.\nCounts: P0=0 P1=1 P2=0\n- [P1] src/a.mjs:1: expected a = 3\n');
  await wdMod.handleTurnAfter({ agent: { id: agentId1, cwd: snapDir, provider: 'codex/gpt', parentAgentId: 'coord-1', workspaceId: wsId1, title: '[Review] anchasi', background: true, metadata: {} }, outcome: { kind: 'completed' } }, paseo, store, new mtMod.MergeTrain(store, { send: async () => {} }));
  assert.equal(fs.existsSync(snapDir), true, 'snapshot dir MUST be retained on non-exhausted BLOCKED');
  assert.equal(archived.includes(wsId1), false, 'workspace MUST NOT be archived on non-exhausted BLOCKED');
  const r1Claim = await waveStatus.execute({ consumeReviewAgentId: agentId1 }, { agent: caller, paseo });
  assert.equal(r1Claim.structuredContent.verdict, 'BLOCKED');

  // R2 fix commit on source branch
  fs.writeFileSync(path.join(wt, 'src/a.mjs'), 'export const a = 3;\n');
  g(wt, 'add', '.'); g(wt, 'commit', '-m', 'r2 fix');
  const r2Sha = g(wt, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(gDir, 'paseo-tier2-verify.json'), JSON.stringify({ tip: r2Sha, allVerifyPassed: true }));

  // R2 MUST warm-reuse SAME snapshot dir, SAME workspaceId, SAME agentId, retargeted in-place to r2Sha!
  sent.length = 0;
  const r2 = await sliceReview.execute(sliceReview.input.parse({ cwd: wt }), { agent: caller, paseo });
  assert.equal(Boolean(r2.isError), false, r2.text);
  assert.equal(r2.structuredContent.reviewerReused, true);
  assert.equal(r2.structuredContent.reviewWorktree, snapDir);
  assert.equal(r2.structuredContent.workspaceId, wsId1);
  assert.equal(r2.structuredContent.agentId, agentId1);
  assert.equal(created.length, 1, 'warm reuse must NOT create a second agent');
  assert.equal(g(snapDir, 'rev-parse', 'HEAD'), r2Sha, 'retained snapshot HEAD must be retargeted to r2Sha');
  assert.match(fs.readFileSync(path.join(snapDir, 'src/a.mjs'), 'utf8'), /export const a = 3;/);
  const snapGuard = JSON.parse(fs.readFileSync(path.join(path.resolve(snapDir, g(snapDir, 'rev-parse', '--git-dir')), 'paseo-task-guard.json'), 'utf8'));
  assert.equal(snapGuard.reviewSha, r2Sha);
  assert.ok(sent.some((s) => s.id === agentId1 && /DELTA RECHECK/.test(s.msg) && /expected a = 3/.test(s.msg)));

  // R2 finishes PASS -> snapshot dir MUST be deleted and workspace MUST be archived!
  replies.set(agentId1, 'PASS\nAdvisory evidence for the human\'s merge decision, not an autonomous loop; an unresolved BLOCKED verdict requires explicit human acceptance or fix before merge.\nCounts: P0=0 P1=0 P2=0\n');
  await wdMod.handleTurnAfter({ agent: { id: agentId1, cwd: snapDir, provider: 'codex/gpt', parentAgentId: 'coord-1', workspaceId: wsId1, title: '[Review] anchasi', background: true, metadata: {} }, outcome: { kind: 'completed' } }, paseo, store, new mtMod.MergeTrain(store, { send: async () => {} }));
  assert.equal(fs.existsSync(snapDir), false, 'snapshot dir MUST be removed after PASS');
  assert.equal(archived.includes(wsId1), true, 'workspace MUST be archived after PASS');
  const r2Claim = await waveStatus.execute({ consumeReviewAgentId: agentId1 }, { agent: caller, paseo });
  assert.equal(r2Claim.structuredContent.ok, true);
  assert.equal(r2Claim.structuredContent.verdict, 'PASS');
  assert.equal(r2Claim.structuredContent.sha, r2Sha);

  // Fallback check: missing prior snapshot cleanly cold-starts new snapshot & agent carrying delta constraint
  fs.writeFileSync(path.join(wt, 'src/a.mjs'), 'export const a = 4;\n');
  g(wt, 'add', '.'); g(wt, 'commit', '-m', 'r3 change');
  const r3Sha = g(wt, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(gDir, 'paseo-tier2-verify.json'), JSON.stringify({ tip: r3Sha, allVerifyPassed: true }));
  fs.appendFileSync(path.join(gDir, 'paseo-reviews.jsonl'), `${JSON.stringify({ ts: Date.now() + 10, mode: 'tier2', branch: 'feat/sched', sha: r2Sha, verdict: 'BLOCKED', reviewer: agentId1, counts: { p0: 0, p1: 1, p2: 0 } })}\n`);
  store.upsertReview({
    key: store.reviewKey(path.resolve(wt, '..', 'repo'), 'feat/sched', r2Sha), repoRoot: path.resolve(wt, '..', 'repo'),
    sourceWorktree: wt, reviewWorktree: path.join(os.tmpdir(), 'nonexistent-deleted-snap-' + Date.now()),
    workspaceId: 'ws-gone', branch: 'feat/sched', baseBranch: 'main', sha: r2Sha, change: null,
    agentId: agentId1, parentAgentId: 'coord-1', providerPair: 'codex/gpt', status: 'completed', verdict: 'BLOCKED',
    round: 1, findings: [{ severity: 'P1', location: 'src/a.mjs:1', summary: 'expected a = 4' }],
    createdAt: Date.now(), updatedAt: Date.now() + 20,
  });
  const r3 = await sliceReview.execute(sliceReview.input.parse({ cwd: wt }), { agent: caller, paseo });
  assert.equal(Boolean(r3.isError), false, r3.text);
  assert.equal(r3.structuredContent.reviewerReused, false);
  assert.equal(created.length, 2, 'missing snapshot must fall back to cold start');
  assert.match(created[1].prompt, /Recheck Delta Scope/);
  assert.match(created[1].prompt, /expected a = 4/);
  assert.equal(archived.includes('ws-gone'), true);
  // Cleanup r3 snapshot
  execFileSync('git', ['worktree', 'remove', '--force', r3.structuredContent.reviewWorktree], { cwd: wt });

  // SCEN-GPS-04: archiveWorkspaceSafe tolerates archive errors and change_start/wave_status expose routing metadata
  assert.equal(await schedMod.archiveWorkspaceSafe({ workspaces: { ref: () => ({ archive: async () => { throw new Error('gone'); } }) } }, 'ws-bad'), false);
  const st = await waveStatus.execute({}, { agent: caller, paseo });
  assert.ok(st.structuredContent.routing);
  assert.equal(typeof st.structuredContent.queueDepth, 'number');
  assert.ok(Array.isArray(st.structuredContent.reviewerPool));
});

test('SCEN-GPS-05: section-heading parseReviewFindingsText and findingsReportSummary surviving consumeReviewAgentId', async (t) => {
  const g = (dir, ...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: GIT_ENV }).trim();
  const { home, wt } = setupEnv(t);
  const store = new stateMod.ControlStateStore(home);
  const report = [
    'BLOCKED',
    'Counts: P0=0 P1=2 P2=1',
    '## Requirement Matrix',
    '- R1: satisfied by tests',
    '## P1 Blockers',
    '1. **Quota routing drops fallback** in skills/paseo-pipeline/plugin/server/scheduler.ts:140 when usage throws.',
    '- Missing persistent summary at skills/paseo-pipeline/plugin/server/tools.ts:1012.',
    '```md',
    '- [P0] fake finding inside fenced block src/fake.ts:1',
    '```',
    '**P0 Blockers**',
    '- Crash on null repoRoot in src/crash.ts:9.',
    '## P2 Advisories',
    '- Minor wording nit in docs/note.md:4.',
    '## Baseline',
    '- Unrelated baseline bullet in src/ignore.ts:2.',
  ].join('\n');
  const parsed = wdMod.parseReviewFindingsText(report);
  assert.equal(parsed.some((f) => f.severity === 'P1' && f.location.includes('scheduler.ts:140')), true);
  assert.equal(parsed.some((f) => f.severity === 'P1' && f.location.includes('tools.ts:1012')), true);
  assert.equal(parsed.some((f) => f.severity === 'P0' && f.location.includes('crash.ts:9')), true);
  assert.equal(parsed.some((f) => f.severity === 'P2' && f.location.includes('note.md:4')), true);
  assert.equal(parsed.some((f) => f.location.includes('fake.ts')), false);
  assert.equal(parsed.some((f) => f.location.includes('ignore.ts')), false);
  assert.equal(parsed.some((f) => /satisfied by tests/.test(f.summary)), false);

  // Simulate R1 BLOCKED -> consumeReviewAgentId clears result -> findingsReportSummary still feeds R2 cold/warm recheck
  const gDir = path.resolve(wt, g(wt, 'rev-parse', '--git-dir'));
  const r1Sha = g(wt, 'rev-parse', 'HEAD');
  const repoRoot = path.resolve(wt, '..', 'repo');
  const revKey = store.reviewKey(repoRoot, 'feat/sched', r1Sha);
  store.upsertReview({
    key: revKey, repoRoot, sourceWorktree: wt, reviewWorktree: wt, workspaceId: 'ws-r1',
    branch: 'feat/sched', baseBranch: 'main', sha: r1Sha, change: null,
    agentId: 'rev-sum-1', parentAgentId: 'coord-1', providerPair: 'codex/gpt',
    status: 'completed', verdict: 'BLOCKED', round: 1,
    findingsReportSummary: 'P1 blocker summary surviving consumeReviewAgentId (scheduler.ts:140)',
    result: { report: 'full report cleared on consume', budgetExhausted: false, hardCapReached: false, converging: false, completedAt: Date.now() },
    createdAt: Date.now(), updatedAt: Date.now(),
  });
  const mt = new mtMod.MergeTrain(store);
  const tools = toolsMod.createPipelineTools(store, mt);
  const waveStatus = tools.find((x) => x.name === 'wave_status');
  const sliceReview = tools.find((x) => x.name === 'slice_review');
  const caller = { id: 'coord-1', cwd: wt, provider: 'claude/flash', background: false, metadata: {} };
  const claim = await waveStatus.execute({ consumeReviewAgentId: 'rev-sum-1' }, { agent: caller, paseo: {} });
  assert.equal(claim.structuredContent.ok, true);
  assert.equal(store.getReview(revKey).result, undefined, 'consumeReviewAgentId must clear result');
  assert.match(store.getReview(revKey).findingsReportSummary || '', /P1 blocker summary surviving consumeReviewAgentId/);

  fs.writeFileSync(path.join(wt, 'src/a.mjs'), 'export const a = 2;\n');
  g(wt, 'add', '.'); g(wt, 'commit', '-m', 'r2 summary fallback fix');
  const r2Sha = g(wt, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(gDir, 'paseo-tier2-verify.json'), JSON.stringify({ tip: r2Sha, allVerifyPassed: true }));
  fs.appendFileSync(path.join(gDir, 'paseo-reviews.jsonl'), `${JSON.stringify({ ts: Date.now(), mode: 'tier2', branch: 'feat/sched', sha: r1Sha, verdict: 'BLOCKED', reviewer: 'rev-sum-1', counts: { p0: 0, p1: 1, p2: 0 } })}\n`);
  const sent = [];
  const paseo = {
    providers: { listUsage: async () => ({ providers: [] }), listAvailable: async () => ({ providers: [] }) },
    workspaces: { open: async (dir) => ({ id: 'ws-r2', directory: dir, agents: { create: async (req) => ({ id: 'rev-r2', ...req }) } }) },
    agents: { ref: (id) => ({ refresh: async () => ({ agent: { id, status: 'idle' } }), send: async (msg) => { sent.push(msg); } }) },
  };
  const r2 = await sliceReview.execute(sliceReview.input.parse({ cwd: wt }), { agent: caller, paseo });
  assert.equal(Boolean(r2.isError), false, r2.text);
  assert.equal(r2.structuredContent.reviewerReused, true);
  assert.match(sent[0], /P1 blocker summary surviving consumeReviewAgentId/);
});

test('SCEN-HH-15: reconcileOnBoot resets dispatched queue, close/archive drains via auditLeaseTurn, immediate reservation blocks queue overlap, and sibling window is temporal', async (t) => {
  // Traceability: preserves SCEN-HH-05 and SCEN-HH-06 invariants (verified in plugin-control-plane.test.mjs).
  const g = (dir, ...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: GIT_ENV }).trim();
  const { home, repo, wt } = setupEnv(t);
  const store = new stateMod.ControlStateStore(home);
  const gDir = path.resolve(wt, g(wt, 'rev-parse', '--git-dir'));
  const now = Date.now();

  // 1. reconcileOnBoot resets stale dispatched queue entries to failed
  const qDispatchedKey = store.queueKey(wt, 'stale-disp');
  store.upsertQueuedTask({
    key: qDispatchedKey, slug: 'stale-disp', repoRoot: repo, worktree: wt, gitDir: gDir, branch: 'feat/sched',
    role: 'gongbu', goal: 'stale', scopes: ['src/a.mjs'], parentAgentId: 'coord-1',
    status: 'dispatched', enqueuedAt: now - 5000, updatedAt: now - 5000,
  });
  store.reconcileOnBoot(now);
  assert.equal(store.listQueuedTasks(wt, true).find((q) => q.key === qDispatchedKey).status, 'failed');

  // 2. pickReadyQueuedTasksForRepo excludes tasks overlapping listImmediateReservations
  const qResKey = store.queueKey(wt, 'overlap-res');
  store.upsertQueuedTask({
    key: qResKey, slug: 'overlap-res', repoRoot: repo, worktree: wt, gitDir: gDir, branch: 'feat/sched',
    role: 'gongbu', goal: 'wait', scopes: ['src/hot.mjs'], parentAgentId: 'coord-1',
    status: 'queued', enqueuedAt: now, updatedAt: now,
  });
  const resId = schedMod.reserveImmediateLease({ repoRoot: repo, worktree: wt, slug: 'imm-hot', scopes: ['src/hot.mjs'] });
  try {
    const picked = schedMod.pickReadyQueuedTasksForRepo(store, repo, 2);
    assert.equal(picked.length, 0, 'queued task overlapping immediate reservation must not be picked');
  } finally {
    schedMod.releaseImmediateLease(resId);
  }
  assert.equal(schedMod.pickReadyQueuedTasksForRepo(store, repo, 2).length, 1);
  store.updateQueuedTask(qResKey, { status: 'canceled' });

  // 3. Temporal sibling lease window: earlier completed lease does NOT hide out-of-scope edit
  store.upsertLease({
    key: store.leaseKey(wt, 'old-w'), slug: 'old-w', repoRoot: repo, worktree: wt, gitDir: gDir, branch: 'feat/sched',
    role: 'gongbu', agentId: 'old-w', parentAgentId: 'coord-1', scopes: ['src/old.mjs'],
    baselineHashes: {}, baselineDirty: [], status: 'completed', createdAt: now - 10_000, updatedAt: now - 5_000,
  });
  const newLease = {
    key: store.leaseKey(wt, 'new-w'), slug: 'new-w', repoRoot: repo, worktree: wt, gitDir: gDir, branch: 'feat/sched',
    role: 'gongbu', agentId: 'new-w', parentAgentId: 'coord-1', scopes: ['src/new.mjs'],
    baselineHashes: {}, baselineDirty: [], status: 'running', createdAt: now, updatedAt: now,
  };
  store.upsertLease(newLease);
  fs.writeFileSync(path.join(wt, 'src/old.mjs'), 'export const tampered = true;\n');
  const msgs = [];
  const mockPaseo = {
    agents: { ref: (id) => ({ send: async (msg) => { msgs.push({ id, msg }); } }) },
    workspaces: { open: async (dir) => ({ id: 'ws-d', directory: dir, agents: { create: async (req) => ({ id: 'drain-w', ...req }) } }) },
  };
  await wdMod.auditLeaseTurn(newLease, { kind: 'completed' }, mockPaseo, store);
  assert.equal(store.getLease(newLease.key).status, 'violation', 'tampering earlier completed lease file must be flagged');
  assert.deepEqual(store.getLease(newLease.key).escapedFiles, ['src/old.mjs']);
  fs.rmSync(path.join(wt, 'src/old.mjs'), { force: true });

  // 4. agent.close.after on running lease delegates to auditLeaseTurn -> cancels queue row, drains next queued task
  process.env.PIPELINE_MAX_CONCURRENT_WRITERS = '1';
  const load = createRequire(path.join(PLUGIN_DIR, 'package.json'));
  const { default: registerPlugin } = load(path.join(outDir, 'index.server.js'));
  const hooks = new Map();
  const fakeServer = {
    addHook: (name, fn) => { hooks.set(name, fn); return () => hooks.delete(name); },
    notifications: { send: async () => {} },
  };
  const stop = registerPlugin(fakeServer);
  t.after(() => stop());

  const drainedIds = [];
  const closePaseo = {
    providers: { listUsage: async () => ({ providers: [] }), listAvailable: async () => ({ providers: [] }) },
    agents: { ref: (id) => ({ send: async (msg) => { msgs.push({ id, msg }); } }) },
    workspaces: { open: async (dir) => ({ id: 'ws-next', directory: dir, agents: { create: async (req) => { const id = `w-close-${drainedIds.length + 1}`; drainedIds.push(req.title); return { id, workspaceId: 'ws-next', ...req }; } } }) },
  };
  const opened = await hooks.get('agent.open.before')(
    { request: { agentId: 'coord-1', purpose: 'interactive', cwd: wt, background: false, capabilities: { tools: true, appendSystemPrompt: true }, tools: [], appendSystemPrompt: [], metadata: {} } },
    { paseo: closePaseo },
  );
  const liveWave = opened.tools.find((x) => x.name === 'wave_dispatch');
  const disp = await liveWave.execute(liveWave.input.parse({
    cwd: wt,
    tasks: [
      { slug: 'close-slug', goal: 'running', scope: ['src/close.mjs'] },
      { slug: 'next-after-close', goal: 'queued next', scope: ['src/next.mjs'] },
    ],
  }), { agent: { id: 'coord-1', cwd: wt, provider: 'claude/flash', background: false, metadata: {} }, paseo: closePaseo });
  assert.equal(disp.structuredContent.dispatched.length, 1);
  assert.equal(disp.structuredContent.queued.length, 1);
  const runningAgentId = disp.structuredContent.dispatched[0].agentId;
  const runLeaseKey = store.leaseKey(wt, runningAgentId);
  const nextQKey = store.queueKey(wt, 'next-after-close');
  // Simulate live tracked writer agent (inTurn: true, access: "writer") before abnormal close.
  const turnBefore = hooks.get('agent.turn.before');
  if (turnBefore) {
    await turnBefore({ agent: { id: runningAgentId, cwd: wt, provider: 'claude/flash', parentAgentId: 'coord-1', workspaceId: 'ws-next', title: '[Lease] gongbu close-slug', background: true, labels: { 'pipeline.role': 'gongbu', 'pipeline.lease': 'src/close.mjs' }, metadata: { 'pipeline.control': { via: 'wave_dispatch', managed: true, role: 'gongbu', access: 'writer', isOrchestrator: false, parentAgentId: 'coord-1', repoRoot: repo, wtRoot: wt, branch: 'feat/sched', writeScope: ['src/close.mjs'] } } } }, { paseo: closePaseo });
  }

  await hooks.get('agent.close.after')({ agent: { id: runningAgentId, cwd: wt } }, { paseo: closePaseo });
  const afterStore = new stateMod.ControlStateStore(home);
  assert.equal(afterStore.getLease(runLeaseKey).status, 'canceled');
  assert.equal(afterStore.listQueuedTasks(wt, true).find((q) => q.key === nextQKey).status, 'dispatched');
  assert.equal(drainedIds.length, 2, 'abnormal close must drain next ready queued task even when tracked writer was inTurn=true');
});

test('SCEN-GPS-06: wave_dispatch allows constrained module globs, rejects overbroad globs/dirs, and runs parallel read-only chanpin recon', async (t) => {
  const { home, wt } = setupEnv(t);
  fs.mkdirSync(path.join(wt, 'src', 'components', 'modal'), { recursive: true });
  const store = new stateMod.ControlStateStore(home);
  const mt = new mtMod.MergeTrain(store);
  const tools = toolsMod.createPipelineTools(store, mt);
  const waveDispatch = tools.find((x) => x.name === 'wave_dispatch');
  const caller = { id: 'coord-gps06', cwd: wt, provider: 'claude/flash', background: false, metadata: {} };
  const created = [];
  const parentMsgs = [];
  const paseo = {
    providers: { listUsage: async () => ({ providers: [] }), listAvailable: async () => ({ providers: [] }) },
    agents: { ref: (id) => ({ send: async (msg) => { parentMsgs.push({ id, msg }); } }) },
    workspaces: { open: async (dir) => ({ id: 'ws-r', directory: dir, agents: { create: async (req) => { const id = `ag-${created.length + 1}`; created.push({ id, ...req }); return { id, workspaceId: 'ws-r' }; } } }) },
  };

  // Overbroad globs and bare directories are rejected
  for (const bad of ['*', '**', 'src/**', 'src/*', 'src/components/modal']) {
    const res = await waveDispatch.execute(waveDispatch.input.parse({ slug: 'bad', goal: 'nope', scope: [bad], cwd: wt }), { agent: caller, paseo });
    assert.equal(res.isError, true, `scope "${bad}" must be rejected`);
  }

  // Constrained module glob is admitted
  const globOk = await waveDispatch.execute(waveDispatch.input.parse({ slug: 'modal-glob', goal: 'edit modal', scope: ['src/components/modal/*'], cwd: wt }), { agent: caller, paseo });
  assert.equal(Boolean(globOk.isError), false, globOk.text);
  assert.equal(globOk.structuredContent.role, 'gongbu');

  // Parallel read-only chanpin recon batch omits scope, uses zero writer slots/leases/guards, and wakes parent once all complete
  process.env.PIPELINE_MAX_CONCURRENT_WRITERS = '1';
  const chanpinRes = await waveDispatch.execute(waveDispatch.input.parse({
    cwd: wt,
    tasks: [
      { slug: 'recon-a', goal: 'inspect auth', role: 'chanpin' },
      { slug: 'recon-b', goal: 'inspect queue', role: 'chanpin', scope: [] },
    ],
  }), { agent: caller, paseo });
  assert.equal(Boolean(chanpinRes.isError), false, chanpinRes.text);
  assert.equal(chanpinRes.structuredContent.dispatched.length, 2);
  assert.equal(chanpinRes.structuredContent.queued.length, 0);
  const cpAgents = created.filter((c) => c.labels?.['pipeline.role'] === 'chanpin');
  assert.equal(cpAgents.length, 2);
  assert.ok(cpAgents.every((c) => c.metadata['pipeline.control'].access === 'reader'));
  assert.ok(cpAgents.every((c) => ['read-only', 'plan'].includes(String(c.config.modeId || '').toLowerCase())));
  assert.equal(store.listLeases(wt, false).length, 1, 'chanpin must not register writer leases');
  assert.equal(store.countActiveWritersForRepo(path.resolve(wt, '..', 'repo')).length, 0, 'chanpin must not consume writer slots');

  // Complete first chanpin -> no batch wake yet; complete second -> single batch wake
  await wdMod.handleTurnAfter({ agent: { id: cpAgents[0].id, cwd: wt, provider: 'claude/flash', parentAgentId: 'coord-gps06', workspaceId: 'ws-r', title: cpAgents[0].title, background: true, metadata: cpAgents[0].metadata }, outcome: { kind: 'completed' } }, paseo, store, mt);
  assert.equal(parentMsgs.some((m) => /Read-only chanpin recon batch/.test(m.msg)), false);
  await wdMod.handleTurnAfter({ agent: { id: cpAgents[1].id, cwd: wt, provider: 'claude/flash', parentAgentId: 'coord-gps06', workspaceId: 'ws-r', title: cpAgents[1].title, background: true, metadata: cpAgents[1].metadata }, outcome: { kind: 'completed' } }, paseo, store, mt);
  assert.equal(parentMsgs.filter((m) => /Read-only chanpin recon batch/.test(m.msg)).length, 1);

  // Verify failed and canceled final chanpin readers also wake batch parent
  for (const terminal of [{ kind: 'failed', error: { message: 'boom' } }, { kind: 'canceled', reason: 'stopped' }]) {
    const beforeWakes = parentMsgs.filter((m) => /Read-only chanpin recon batch/.test(m.msg)).length;
    const bRes = await waveDispatch.execute(waveDispatch.input.parse({
      cwd: wt,
      tasks: [
        { slug: `term-a-${terminal.kind}`, goal: 'a', role: 'chanpin' },
        { slug: `term-b-${terminal.kind}`, goal: 'b', role: 'chanpin' },
      ],
    }), { agent: caller, paseo });
    const [aId, bId] = bRes.structuredContent.dispatched.map((d) => d.agentId);
    const aMeta = created.find((c) => c.id === aId).metadata;
    const bMeta = created.find((c) => c.id === bId).metadata;
    await wdMod.handleTurnAfter({ agent: { id: aId, cwd: wt, provider: 'claude/flash', parentAgentId: 'coord-gps06', workspaceId: 'ws-r', title: 'a', background: true, metadata: aMeta }, outcome: { kind: 'completed' } }, paseo, store, mt);
    assert.equal(parentMsgs.filter((m) => /Read-only chanpin recon batch/.test(m.msg)).length, beforeWakes);
    await wdMod.handleTurnAfter({ agent: { id: bId, cwd: wt, provider: 'claude/flash', parentAgentId: 'coord-gps06', workspaceId: 'ws-r', title: 'b', background: true, metadata: bMeta }, outcome: terminal }, paseo, store, mt);
    assert.equal(parentMsgs.filter((m) => /Read-only chanpin recon batch/.test(m.msg)).length, beforeWakes + 1, `${terminal.kind} final reader must wake batch parent`);
  }

  // toolReminder reflects ADR-0021 routing
  const load = createRequire(path.join(PLUGIN_DIR, 'package.json'));
  const guardsMod = load(path.join(outDir, 'server', 'guards.js'));
  const openRes = guardsMod.evaluateAgentOpenBefore(
    { purpose: 'interactive', cwd: wt, background: false, capabilities: { tools: true, appendSystemPrompt: true }, tools: [], appendSystemPrompt: [], metadata: {} },
    [{ name: 'change_start' }, { name: 'wave_dispatch' }, { name: 'slice_review' }, { name: 'wave_status' }],
  );
  assert.ok(openRes.appendSystemPrompt.some((p) => /ADR-0021/.test(p) && /fast_path_inline/.test(p) && /chanpin/.test(p)));
});
