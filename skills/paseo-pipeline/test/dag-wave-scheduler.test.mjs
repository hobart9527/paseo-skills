import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { parseTier2Tasks, checkContractStructure } from '../lib/openspec.mjs';
import { compileWavePlan } from '../lib/wave-plan.mjs';
import { buildScorecard, renderScorecardMarkdown } from '../lib/scorecard.mjs';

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
  PIPELINE_TELEMETRY: '0',
};

let outDir, stateMod, schedMod, watchdogMod, toolsMod;

before(() => {
  const req = createRequire(path.join(PLUGIN_DIR, 'package.json'));
  const ts = req('typescript');
  outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-dag-build-'));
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

function makeTempEnv(t, { profiles } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-dag-env-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'repo-main');
  const home = path.join(dir, 'home');
  const telemetryFile = path.join(dir, 'metrics.jsonl');
  const stateFile = path.join(home, 'pipeline-control-state.json');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'a.mjs'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(repo, 'src', 'b.mjs'), 'export const b = 2;\n');
  fs.writeFileSync(path.join(repo, 'src', 'c.mjs'), 'export const c = 3;\n');
  fs.writeFileSync(path.join(repo, 'src', 'd.mjs'), 'export const d = 4;\n');
  git(repo, ['init', '-b', 'main']);
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'init']);
  const wt = path.join(dir, 'repo-wt-dag');
  git(repo, ['worktree', 'add', '-q', '-b', 'feat/dag', wt, 'main']);
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({
    daemon: {
      agentProfiles: profiles || [
        { id: 'agent_profile_gongbu', name: 'gongbu', provider: 'claude', model: 'flash' },
        { id: 'agent_profile_gaogong', name: 'gaogong', provider: 'codex', model: 'codex' },
        { id: 'agent_profile_anchasi', name: 'anchasi', provider: 'codex', model: 'gpt-5' },
      ],
    },
  }));
  const prev = {
    PASEO_HOME: process.env.PASEO_HOME,
    PIPELINE_CONTROL_STATE_FILE: process.env.PIPELINE_CONTROL_STATE_FILE,
    PIPELINE_TELEMETRY: process.env.PIPELINE_TELEMETRY,
    PIPELINE_TELEMETRY_FILE: process.env.PIPELINE_TELEMETRY_FILE,
    PIPELINE_MAX_CONCURRENT_WRITERS: process.env.PIPELINE_MAX_CONCURRENT_WRITERS,
  };
  process.env.PASEO_HOME = home;
  process.env.PIPELINE_CONTROL_STATE_FILE = stateFile;
  process.env.PIPELINE_TELEMETRY = '1';
  process.env.PIPELINE_TELEMETRY_FILE = telemetryFile;
  delete process.env.PIPELINE_MAX_CONCURRENT_WRITERS;
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });
  return { dir, repo, wt, home, telemetryFile };
}

test('SCEN-DAG-01: static DAG validation fails closed and valid Wave 0 launches in parallel with cascade block on failure', async (t) => {
  const { wt, home } = makeTempEnv(t);
  const store = new stateMod.ControlStateStore(home);
  const waveDispatch = toolsMod.createPipelineTools(store).find((x) => x.name === 'wave_dispatch');
  const coord = { id: 'coord-1', cwd: wt, provider: 'claude', metadata: {} };
  const paseo = {
    workspaces: { open: async () => ({ id: 'ws-1', agents: { create: async () => ({ id: 'noop', workspaceId: 'ws-1' }) } }) },
    agents: { ref: () => ({ send: async () => {} }) },
  };

  // Duplicate slug
  const dup = await waveDispatch.execute({ cwd: wt, tasks: [{ slug: 't1', goal: 'g1', scope: ['src/a.mjs'] }, { slug: 'T1', goal: 'g2', scope: ['src/b.mjs'] }] }, { agent: coord, paseo });
  assert.equal(dup.isError, true);
  assert.equal(dup.structuredContent.stage, 'validate-dag');
  assert.equal(dup.structuredContent.reasonCode, 'DAG_DUPLICATE_SLUG');

  // Dangling dependency
  const dang = await waveDispatch.execute({ cwd: wt, tasks: [{ slug: 't1', goal: 'g1', scope: ['src/a.mjs'], dependsOn: ['missing'] }] }, { agent: coord, paseo });
  assert.equal(dang.isError, true);
  assert.equal(dang.structuredContent.stage, 'validate-dag');
  assert.equal(dang.structuredContent.reasonCode, 'DAG_DANGLING_DEPENDENCY');

  // Cycle
  const cyc = await waveDispatch.execute({
    cwd: wt,
    tasks: [
      { slug: 't1', goal: 'g1', scope: ['src/a.mjs'], dependsOn: ['t2'] },
      { slug: 't2', goal: 'g2', scope: ['src/b.mjs'], dependsOn: ['t1'] },
    ],
  }, { agent: coord, paseo });
  assert.equal(cyc.isError, true);
  assert.equal(cyc.structuredContent.stage, 'validate-dag');
  assert.equal(cyc.structuredContent.reasonCode, 'DAG_CYCLE_DETECTED');
  assert.equal(store.listQueuedTasks(wt, true).length, 0);

  // Atomic parallel Wave 0 launch: verify both create calls start concurrently and share reservations
  let inFlight = 0;
  let maxConcurrent = 0;
  let releaseBoth;
  const barrier = new Promise((r) => { releaseBoth = r; });
  const created = [];
  const parallelPaseo = {
    workspaces: {
      open: async () => ({
        id: 'ws-p',
        agents: {
          create: async (opts) => {
            const slug = opts.labels['pipeline.lease-slug'];
            inFlight += 1;
            maxConcurrent = Math.max(maxConcurrent, inFlight);
            if (inFlight >= 2) releaseBoth();
            await barrier;
            inFlight -= 1;
            if (slug === 'w0-fail') throw new Error('boom');
            const id = `ag-${created.length + 1}`;
            created.push({ id, slug, provider: opts.config.provider });
            return { id, workspaceId: 'ws-p' };
          },
        },
      }),
    },
    agents: { ref: () => ({ send: async () => {} }) },
  };
  const diamond = await waveDispatch.execute({
    cwd: wt,
    tasks: [
      { slug: 'w0-ok', goal: 'ok', scope: ['src/a.mjs'] },
      { slug: 'w0-fail', goal: 'fail', scope: ['src/b.mjs'] },
      { slug: 'w1-dep', goal: 'dep', scope: ['src/c.mjs'], dependsOn: ['w0-fail'] },
    ],
  }, { agent: coord, paseo: parallelPaseo });
  assert.equal(diamond.isError, undefined);
  assert.equal(maxConcurrent, 2, 'Wave 0 tasks must launch concurrently via Promise.all');
  assert.equal(created.length, 1);
  assert.equal(store.listQueuedTasks(wt, true).find((q) => q.slug === 'w1-dep').status, 'blocked');
  assert.deepEqual(store.listQueuedTasks(wt, true).find((q) => q.slug === 'w1-dep').blockedBy, ['w0-fail']);
  assert.equal(schedMod.listImmediateReservations(wt).length, 0);

  // R1 P1-2: new task depending on an existing running lease must queue, not fail as DAG_DANGLING_DEPENDENCY
  const depOnRunning = await waveDispatch.execute({
    cwd: wt,
    tasks: [{ slug: 'w2-after-ok', goal: 'after running', scope: ['src/d.mjs'], dependsOn: ['w0-ok'] }],
  }, { agent: coord, paseo: parallelPaseo });
  assert.equal(depOnRunning.isError, undefined, depOnRunning.text);
  assert.equal(store.listQueuedTasks(wt, true).find((q) => q.slug === 'w2-after-ok').status, 'queued');

  // R1 P1-1: cap=1 Wave 0 creation failure blocks child and immediately backfills independent ready task
  const envBf = makeTempEnv(t);
  process.env.PIPELINE_MAX_CONCURRENT_WRITERS = '1';
  const bfStore = new stateMod.ControlStateStore(envBf.home);
  const bfDispatch = toolsMod.createPipelineTools(bfStore).find((x) => x.name === 'wave_dispatch');
  const bfCreated = [];
  const bfPaseo = {
    workspaces: {
      open: async () => ({
        id: 'ws-bf',
        agents: {
          create: async (opts) => {
            const slug = opts.labels['pipeline.lease-slug'];
            if (slug === 'bf-root') throw new Error('spawn failed');
            const id = `bf-${bfCreated.length + 1}`;
            bfCreated.push(slug);
            return { id, workspaceId: 'ws-bf' };
          },
        },
      }),
    },
    agents: { ref: () => ({ send: async () => {} }) },
  };
  const bfRes = await bfDispatch.execute({
    cwd: envBf.wt,
    tasks: [
      { slug: 'bf-root', goal: 'root fails', scope: ['src/a.mjs'] },
      { slug: 'bf-child', goal: 'child', scope: ['src/b.mjs'], dependsOn: ['bf-root'] },
      { slug: 'bf-indep', goal: 'independent', scope: ['src/c.mjs'] },
    ],
  }, { agent: { id: 'coord-bf', cwd: envBf.wt, provider: 'claude', metadata: {} }, paseo: bfPaseo });
  assert.equal(bfRes.isError, undefined, bfRes.text);
  assert.deepEqual(bfCreated, ['bf-indep'], 'independent ready task must backfill when Wave 0 fails creation');
  assert.equal(bfStore.listQueuedTasks(envBf.wt, true).find((q) => q.slug === 'bf-child').status, 'blocked');
  assert.equal(bfRes.structuredContent.queueDepth, 0);

  // R2 P1-1: backfill preserves original queued task parentAgentId rather than caller
  const ownEnv = makeTempEnv(t);
  process.env.PIPELINE_MAX_CONCURRENT_WRITERS = '1';
  const ownStore = new stateMod.ControlStateStore(ownEnv.home);
  const ownDispatch = toolsMod.createPipelineTools(ownStore).find((x) => x.name === 'wave_dispatch');
  const ownGitDir = path.resolve(ownEnv.wt, git(ownEnv.wt, ['rev-parse', '--git-dir']));
  const ownNow = Date.now();
  ownStore.upsertQueuedTask({
    key: ownStore.queueKey(ownEnv.wt, 'owner-a-task'), slug: 'owner-a-task', repoRoot: ownEnv.repo,
    worktree: ownEnv.wt, gitDir: ownGitDir, branch: 'feat/dag', role: 'gongbu', goal: 'from A',
    scopes: ['src/d.mjs'], dependsOn: [], priority: 100, parentAgentId: 'original-parent',
    status: 'queued', enqueuedAt: ownNow - 1000, updatedAt: ownNow - 1000,
  });
  const ownParents = [];
  const ownPaseo = {
    workspaces: {
      open: async () => ({
        id: 'ws-own',
        agents: {
          create: async (opts) => {
            if (opts.labels['pipeline.lease-slug'] === 'b-fail') throw new Error('spawn failed');
            ownParents.push(opts.parent);
            return { id: 'own-1', workspaceId: 'ws-own' };
          },
        },
      }),
    },
    agents: { ref: () => ({ send: async () => {} }) },
  };
  await ownDispatch.execute({
    cwd: ownEnv.wt,
    tasks: [
      { slug: 'b-fail', goal: 'b fails', scope: ['src/a.mjs'] },
      { slug: 'b-child', goal: 'b child', scope: ['src/b.mjs'], dependsOn: ['b-fail'] },
    ],
  }, { agent: { id: 'current-parent', cwd: ownEnv.wt, provider: 'claude', metadata: {} }, paseo: ownPaseo });
  assert.deepEqual(ownParents, ['original-parent']);
  assert.equal(ownStore.listLeases(ownEnv.wt, false)[0].parentAgentId, 'original-parent');
});

test('SCEN-DAG-02: Critical-Path First + worktree fair-share queue drain and dead pickReadyQueuedTasks removed', async (t) => {
  assert.equal(schedMod.pickReadyQueuedTasks, undefined, 'dead pickReadyQueuedTasks export must be removed');
  const { repo, wt, home } = makeTempEnv(t);
  const wt2 = path.join(path.dirname(repo), 'repo-wt-two');
  git(repo, ['worktree', 'add', '-q', '-b', 'feat/two', wt2, 'main']);
  const store = new stateMod.ControlStateStore(home);
  const now = Date.now();
  const baseTask = (worktree, slug, scopes, enqueuedAt, dependsOn = []) => ({
    key: store.queueKey(worktree, slug), slug, repoRoot: repo, worktree,
    gitDir: path.resolve(worktree, git(worktree, ['rev-parse', '--git-dir'])),
    branch: 'feat/dag', role: 'gongbu', goal: slug, scopes, dependsOn,
    parentAgentId: 'coord-1', status: 'queued', enqueuedAt, updatedAt: enqueuedAt,
  });

  // Active lease on wt -> wt2 has 0 active leases (fair-share winner)
  store.upsertLease({
    key: store.leaseKey(wt, 'ag-run'), slug: 'running-wt1', repoRoot: repo, worktree: wt,
    gitDir: path.resolve(wt, git(wt, ['rev-parse', '--git-dir'])), branch: 'feat/dag', role: 'gongbu',
    agentId: 'ag-run', parentAgentId: 'coord-1', scopes: ['src/x.mjs'], baselineHashes: {}, baselineDirty: [],
    status: 'running', createdAt: now, updatedAt: now,
  });
  store.upsertQueuedTask(baseTask(wt, 'wt1-short', ['src/a.mjs'], now - 500));
  store.upsertQueuedTask(baseTask(wt, 'wt1-crit', ['src/b.mjs'], now - 100));
  store.upsertQueuedTask(baseTask(wt, 'wt1-child', ['src/c.mjs'], now, ['wt1-crit']));
  store.upsertQueuedTask(baseTask(wt2, 'wt2-idle', ['src/d.mjs'], now + 100));

  const picked = schedMod.pickReadyQueuedTasksForRepo(store, repo, 2);
  assert.deepEqual(picked.map((p) => p.slug), ['wt2-idle', 'wt1-crit']);
});

test('SCEN-DAG-03: cascadeBlockDependents propagates transitive blocked state, prunes under STALE_DONE_MS, and excludes from queueDepth', async (t) => {
  const { repo, wt, home } = makeTempEnv(t);
  const store = new stateMod.ControlStateStore(home);
  const gitDir = path.resolve(wt, git(wt, ['rev-parse', '--git-dir']));
  const now = Date.now();
  const mk = (slug, deps = [], status = 'queued', updatedAt = now) => ({
    key: store.queueKey(wt, slug), slug, repoRoot: repo, worktree: wt, gitDir, branch: 'feat/dag',
    role: 'gongbu', goal: slug, scopes: [`src/${slug}.mjs`], dependsOn: deps, parentAgentId: 'coord-1',
    status, enqueuedAt: now, updatedAt,
  });
  store.upsertQueuedTask(mk('mid', ['root']));
  store.upsertQueuedTask(mk('leaf', ['mid']));
  store.upsertQueuedTask(mk('unrelated', []));

  const blocked = watchdogMod.cascadeBlockDependents(store, wt, 'root');
  assert.deepEqual(blocked, ['mid', 'leaf']);
  assert.equal(store.listQueuedTasks(wt, true).find((q) => q.slug === 'mid').status, 'blocked');
  assert.equal(store.listQueuedTasks(wt, true).find((q) => q.slug === 'leaf').status, 'blocked');
  assert.equal(store.listQueuedTasks(wt, true).find((q) => q.slug === 'unrelated').status, 'queued');

  const waveStatus = toolsMod.createPipelineTools(store).find((x) => x.name === 'wave_status');
  const st = await waveStatus.execute({ cwd: wt }, { agent: { id: 'coord-1', cwd: wt, metadata: {} } });
  assert.equal(st.structuredContent.queueDepth, 1, 'queueDepth must exclude blocked tasks');

  // Verify prune expires blocked entries older than STALE_DONE_MS (6h)
  store.prune(Date.now() + 7 * 60 * 60_000);
  assert.equal(store.listQueuedTasks(wt, true).find((q) => q.slug === 'mid'), undefined);
});

test('SCEN-DAG-04: provider spread, conflict-graph isWaveConcurrentReady, and serial-chain assessWaveOverload', async (t) => {
  const { wt, home } = makeTempEnv(t);
  const paseoHealthy = {
    providers: {
      listAvailable: async () => ({ providers: [{ provider: 'claude', available: true }, { provider: 'codex', available: true }] }),
      listUsage: async () => ({ providers: [{ providerId: 'claude', windows: [{ remainingPct: 80 }] }, { providerId: 'codex', windows: [{ remainingPct: 75 }] }] }),
    },
  };
  const first = await schedMod.selectProviderPair({ paseo: paseoHealthy, role: 'gongbu' });
  const second = await schedMod.selectProviderPair({ paseo: paseoHealthy, role: 'gongbu', preferDifferentFrom: [first.pair] });
  assert.equal(first.pair, 'claude/flash');
  assert.notEqual(second.pair, first.pair, 'parallel workers must spread across healthy providers');

  // Conflict-graph concurrency checks
  assert.equal(schedMod.isWaveConcurrentReady([{ dependsOn: [] }, { dependsOn: [] }]), true);
  assert.equal(schedMod.isWaveConcurrentReady([{ dependsOn: ['t01'] }, { dependsOn: ['t01'] }]), true);
  assert.equal(schedMod.isWaveConcurrentReady([{ dependsOn: [] }, { dependsOn: ['t01'] }]), false);
  assert.equal(schedMod.isWaveConcurrentReady([{ dependsOn: [] }]), false);
  assert.equal(schedMod.isWaveConcurrentReady([
    { slug: 'a', scopes: ['src/shared.ts'], dependsOn: [] },
    { slug: 'b', scopes: ['src/shared.ts'], dependsOn: [] },
  ]), false);
  assert.equal(schedMod.isWaveConcurrentReady([
    { slug: 't1', scopes: ['src/c.ts'], dependsOn: [] },
    { slug: 't2', scopes: ['src/a.ts'], dependsOn: ['t1'] },
    { slug: 't3', scopes: ['src/b.ts'], dependsOn: ['t1'] },
  ]), true);

  // Serial-chain overload guidance via wave_dispatch
  const ov = schedMod.assessWaveOverload([
    { slug: 's1', scopes: ['packages/server/a.ts', 'packages/web/b.tsx'], role: 'gongbu', dependsOn: [] },
    { slug: 's2', scopes: ['packages/server/c.ts'], role: 'gongbu', dependsOn: ['s1'] },
  ]);
  assert.equal(ov.overloaded, true);
  assert.equal(ov.serialChain, true);

  const store = new stateMod.ControlStateStore(home);
  const waveDispatch = toolsMod.createPipelineTools(store).find((x) => x.name === 'wave_dispatch');
  const blocked = await waveDispatch.execute({
    cwd: wt,
    tasks: [
      { slug: 's1', goal: 's1', scope: ['packages/server/a.ts', 'packages/web/b.tsx'] },
      { slug: 's2', goal: 's2', scope: ['packages/server/c.ts'], dependsOn: ['s1'] },
    ],
  }, { agent: { id: 'coord-1', cwd: wt, provider: 'claude', metadata: {} }, paseo: paseoHealthy });
  assert.equal(blocked.isError, true);
  assert.equal(blocked.structuredContent.reasonCode, 'SINGLE_WRITER_OVERLOAD_GUIDANCE');

  // R1 P1-3: Wave 0 spreads across actual fallback selections when configured primary is unavailable
  const fbEnv = makeTempEnv(t, {
    profiles: [
      { id: 'agent_profile_gongbu', name: 'gongbu', provider: 'claude', model: 'flash' },
      { id: 'agent_profile_gaogong', name: 'gaogong', provider: 'codex', model: 'gpt-5' },
      { id: 'agent_profile_jiangzuo', name: 'jiangzuo', provider: 'antigravity', model: 'gemini-helium' },
    ],
  });
  const fbProviders = [];
  const fbPaseo = {
    providers: {
      listAvailable: async () => ({ providers: [{ provider: 'claude', available: false }, { provider: 'codex', available: true }, { provider: 'antigravity', available: true }] }),
      listUsage: async () => ({ providers: [{ providerId: 'codex', windows: [{ remainingPct: 80 }] }, { providerId: 'antigravity', windows: [{ remainingPct: 85 }] }] }),
    },
    workspaces: {
      open: async () => ({
        id: 'ws-spread',
        agents: {
          create: async (opts) => {
            fbProviders.push(opts.config.provider);
            return { id: `sp-${fbProviders.length}`, workspaceId: 'ws-spread' };
          },
        },
      }),
    },
    agents: { ref: () => ({ send: async () => {} }) },
  };
  const fbStore = new stateMod.ControlStateStore(fbEnv.home);
  const fbDispatch = toolsMod.createPipelineTools(fbStore).find((x) => x.name === 'wave_dispatch');
  const spRes = await fbDispatch.execute({
    cwd: fbEnv.wt,
    tasks: [
      { slug: 'sp-1', goal: 'one', scope: ['src/a.mjs'] },
      { slug: 'sp-2', goal: 'two', scope: ['src/b.mjs'] },
    ],
  }, { agent: { id: 'coord-sp', cwd: fbEnv.wt, provider: 'claude', metadata: {} }, paseo: fbPaseo });
  assert.equal(spRes.isError, undefined, spRes.text);
  assert.deepEqual(fbProviders.sort(), ['antigravity/gemini-helium', 'codex/gpt-5'], 'Wave 0 must spread across actual healthy fallback providers');
});

test('SCEN-DAG-05: parseTier2Tasks, plan-wave CLI, and checkContractStructure hard-fail DAG errors', (t) => {
  const md = [
    '## 1. Phase',
    '- [ ] 1.1 T-01 Contract',
    '  - Wave: 0 (freeze API)',
    '  - Depends on: none',
    '  - Role: gaogong',
    '  - Write scope: src/contract.mjs',
    '- [ ] 1.2 T-02 Server',
    '  - Wave: 1',
    '  - Depends on: T-01',
    '  - Write scope: packages/server/index.mjs',
    '- [ ] 1.3 T-03 Web',
    '  - Wave: 1',
    '  - Depends on: T-01, none',
    '  - Write scope: packages/web/index.tsx',
  ].join('\n');
  const parsed = parseTier2Tasks(md);
  assert.equal(parsed[0].wave, 0);
  assert.equal(parsed[0].role, 'gaogong');
  assert.deepEqual(parsed[0].dependsOnList, []);
  assert.equal(parsed[0].dependsOn, null);
  assert.deepEqual(parsed[2].dependsOnList, ['T-01']);

  const plan = compileWavePlan(parsed);
  assert.equal(plan.ok, true);
  assert.equal(plan.maxParallelWidth, 2);
  assert.equal(plan.speedupRatio, 1.5);
  assert.equal(plan.dispatchTasks.length, 3);
  assert.equal(plan.dispatchTasks[0].role, 'gaogong');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-dag-cli-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const chgDir = path.join(tmp, 'openspec', 'changes', 'bad-dag');
  fs.mkdirSync(path.join(chgDir, 'specs', 'cap'), { recursive: true });
  fs.writeFileSync(path.join(chgDir, 'specs', 'cap', 'spec.md'), '#### Scenario: SCEN-BD-01 ok\n- **WHEN** x\n- **THEN** y\n');
  fs.writeFileSync(path.join(chgDir, 'tasks.md'), [
    '## Design Seams',
    '- Reused owners: none',
    '## 1. Phase',
    '- [ ] T-01 A',
    '  - Depends on: T-02',
    '  - Write scope: src/a.mjs',
    '  - Scenarios: SCEN-BD-01',
    '- [ ] T-02 B',
    '  - Depends on: T-01',
    '  - Write scope: src/b.mjs',
  ].join('\n'));
  const cc = checkContractStructure({ dir: chgDir, repoRoot: tmp });
  assert.equal(cc.ok, false);
  assert.ok(cc.errors.some((e) => e.code === 'ERR_DAG_CYCLE'));
  assert.ok(cc.wavePlan);

  git(tmp, ['init', '-b', 'main']);
  const cliBad = spawnSync(process.execPath, [CLI, 'plan-wave', 'bad-dag', '--cwd', tmp, '--json'], { env: GIT_ENV, encoding: 'utf8' });
  assert.equal(cliBad.status, 1);
  assert.ok(JSON.parse(cliBad.stdout).errors.some((e) => e.code === 'ERR_DAG_CYCLE'));
});

test('SCEN-DAG-06: verticality/hotspot advisories and wave_dispatch({ fromTasks: true })', async (t) => {
  const hotspotPlan = compileWavePlan([
    { id: 'T-01', title: 'one', wave: 1, writeScope: ['src/shared.mjs', 'src/a.mjs'], dependsOnList: [] },
    { id: 'T-02', title: 'two', wave: 1, writeScope: ['src/shared.mjs', 'src/b.mjs'], dependsOnList: [] },
  ]);
  assert.deepEqual(hotspotPlan.hotspotFiles, ['src/shared.mjs']);
  assert.ok(hotspotPlan.advisories.some((a) => a.startsWith('ADVISORY_HOTSPOT_BOTTLENECK')));

  const falseSerial = compileWavePlan([
    { id: 'T-01', title: 'srv', wave: 1, writeScope: ['packages/server/a.ts', 'packages/server/b.ts', 'packages/server/c.ts'], dependsOnList: [] },
    { id: 'T-02', title: 'web', wave: 1, writeScope: ['packages/web/a.tsx'], dependsOnList: ['T-01'] },
    { id: 'T-03', title: 'api', wave: 1, writeScope: ['packages/api/a.ts'], dependsOnList: ['T-02'] },
  ]);
  assert.ok(falseSerial.advisories.some((a) => a.startsWith('ADVISORY_FALSE_SERIALIZATION')));
  assert.ok(falseSerial.advisories.some((a) => a.startsWith('ADVISORY_HORIZONTAL_SINGLE_LAYER')));

  // Real wave_dispatch({ fromTasks: true }) compiling bound tasks.md
  const { wt, home } = makeTempEnv(t);
  const chgDir = path.join(wt, 'openspec', 'changes', 'from-tasks-demo');
  fs.mkdirSync(path.join(chgDir, 'specs', 'cap'), { recursive: true });
  fs.writeFileSync(path.join(chgDir, 'tasks.md'), [
    '## 1. Wave',
    '- [ ] T-01 Alpha',
    '  - Wave: 0',
    '  - Depends on: none',
    '  - Write scope: src/a.mjs',
    '- [ ] T-02 Beta',
    '  - Wave: 0',
    '  - Depends on: none',
    '  - Write scope: src/b.mjs',
  ].join('\n'));
  const store = new stateMod.ControlStateStore(home);
  const waveDispatch = toolsMod.createPipelineTools(store).find((x) => x.name === 'wave_dispatch');
  const created = [];
  const paseo = {
    workspaces: {
      open: async () => ({
        id: 'ws-ft',
        agents: {
          create: async (opts) => {
            const id = `ft-${created.length + 1}`;
            created.push(opts.labels['pipeline.lease-slug']);
            return { id, workspaceId: 'ws-ft' };
          },
        },
      }),
    },
    agents: { ref: () => ({ send: async () => {} }) },
  };
  const prevPipelineHome = process.env.PIPELINE_HOME;
  process.env.PIPELINE_HOME = SKILL_ROOT;
  t.after(() => { if (prevPipelineHome === undefined) delete process.env.PIPELINE_HOME; else process.env.PIPELINE_HOME = prevPipelineHome; });
  const res = await waveDispatch.execute({ fromTasks: true, change: 'from-tasks-demo', cwd: wt }, { agent: { id: 'coord-1', cwd: wt, provider: 'claude', metadata: {} }, paseo });
  assert.equal(res.isError, undefined, res.text);
  assert.deepEqual(created.sort(), ['t-01', 't-02']);
});

test('SCEN-DAG-07: scorecard default current-repo scoping, --all-repos, outside git repo, and LOC budget <= 13338', (t) => {
  const { repo, dir, telemetryFile } = makeTempEnv(t);
  const now = Date.now();
  fs.writeFileSync(telemetryFile, [
    { ts: now, event: 'spec_amended', repo: 'repo-main', cwd: '/Users/demo/repo-main' },
    { ts: now, event: 'spec_amended', repo: 'other-repo', cwd: '/Users/demo/other-repo' },
  ].map((r) => JSON.stringify(r)).join('\n') + '\n');

  const scoped = buildScorecard({ cwd: repo, telemetryFile, days: 7, now });
  assert.equal(scoped.repoFilter, repo);
  assert.equal(scoped.telemetry.cleanRows, 1);
  assert.equal(scoped.telemetry.filteredOtherRepoRows, 1);
  assert.match(renderScorecardMarkdown(scoped), /filteredOtherRepo=1/);

  const globalFlag = buildScorecard({ cwd: repo, telemetryFile, days: 7, now, allRepos: true });
  assert.equal(globalFlag.repoFilter, null);
  assert.equal(globalFlag.telemetry.cleanRows, 2);
  assert.match(renderScorecardMarkdown(globalFlag), /\(all-repos\)/);

  const nonGitDir = path.join(dir, 'outside');
  fs.mkdirSync(nonGitDir, { recursive: true });
  const outside = buildScorecard({ cwd: nonGitDir, telemetryFile, days: 7, now });
  assert.equal(outside.repoFilter, null);
  assert.equal(outside.telemetry.cleanRows, 2);

  const selfCard = buildScorecard({ cwd: REPO_ROOT, telemetryFile, days: 7, now });
  assert.ok(selfCard.d7.productionLoc <= 13338, `expected productionLoc <= 13338, got ${selfCard.d7.productionLoc}`);
});
