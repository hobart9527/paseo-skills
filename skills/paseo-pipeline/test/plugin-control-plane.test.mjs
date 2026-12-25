import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { ROLES } from '../lib/roles.mjs';

const SKILL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN_DIR = path.join(SKILL_ROOT, 'plugin');

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

let outDir;
let cfgMod;
let stateMod;
let guardsMod;
let mergeTrainMod;
let watchdogMod;

before(() => {
  const req = createRequire(path.join(PLUGIN_DIR, 'package.json'));
  const ts = req('typescript');
  outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-plugin-build-'));
  fs.symlinkSync(path.join(PLUGIN_DIR, 'node_modules'), path.join(outDir, 'node_modules'));
  fs.mkdirSync(path.join(outDir, 'server'));
  fs.copyFileSync(path.join(PLUGIN_DIR, 'server', 'roles.json'), path.join(outDir, 'server', 'roles.json'));
  fs.copyFileSync(path.join(PLUGIN_DIR, 'server', 'policy.json'), path.join(outDir, 'server', 'policy.json'));
  for (const name of ['index.server', ...['config', 'state', 'guards', 'scheduler', 'watchdog', 'tools'].map(n => `server/${n}`)]) {
    const src = fs.readFileSync(path.join(PLUGIN_DIR, `${name}.ts`), 'utf8');
    const out = ts.transpileModule(src, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    });
    fs.writeFileSync(path.join(outDir, `${name}.js`), out.outputText, 'utf8');
  }
  const load = createRequire(path.join(PLUGIN_DIR, 'package.json'));
  cfgMod = load(path.join(outDir, 'server', 'config.js'));
  stateMod = load(path.join(outDir, 'server', 'state.js'));
  guardsMod = load(path.join(outDir, 'server', 'guards.js'));
  watchdogMod = load(path.join(outDir, 'server', 'watchdog.js'));
});

after(() => {
  if (outDir) fs.rmSync(outDir, { recursive: true, force: true });
});

test('plugin ROLE_META mirrors the shared canonical roles registry', () => {
  assert.deepEqual(Object.keys(cfgMod.ROLE_META).sort(), Object.keys(ROLES).sort());
  for (const [role, meta] of Object.entries(ROLES)) {
    assert.equal(cfgMod.ROLE_META[role].profileId, `agent_profile_${role}`);
    assert.equal(cfgMod.ROLE_META[role].isWriter, Boolean(meta.isWriter), role);
    assert.deepEqual([...cfgMod.ROLE_META[role].fallback], meta.fallbacks, role);
  }
  assert.equal(ROLES.hanlin.isWriter, true);
  assert.equal(ROLES.shangshu.isWriter, false);
});

test('maxConcurrentWriters defaults to 3 when env is unset', (t) => {
  const prev = process.env.PIPELINE_MAX_CONCURRENT_WRITERS;
  delete process.env.PIPELINE_MAX_CONCURRENT_WRITERS;
  t.after(() => {
    if (prev === undefined) delete process.env.PIPELINE_MAX_CONCURRENT_WRITERS;
    else process.env.PIPELINE_MAX_CONCURRENT_WRITERS = prev;
  });
  assert.equal(cfgMod.maxConcurrentWriters(), 3);
});

function makeRepoWithWorktrees(t, branches = ['slice/s1', 'slice/s2', 'slice/s3']) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plg-wt-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repo = path.join(tmp, 'repo');
  const home = path.join(tmp, 'paseo');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(repo, 'src/a.ts'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(repo, 'a.test.mjs'), `import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
test('a stays exported', () => assert.match(readFileSync('src/a.ts', 'utf8'), /export const a = 1;/));\n`);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo, env: GIT_ENV });
  execFileSync('git', ['add', '.'], { cwd: repo, env: GIT_ENV });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: repo, env: GIT_ENV });
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({
    daemon: {
      agentProfiles: [
        { id: 'agent_profile_gongbu', name: '开发（工部）', provider: 'claude', model: 'flash', modeId: 'auto', thinkingOptionId: 'medium' },
        { id: 'agent_profile_gaogong', name: '攻坚（高工）', provider: 'claude', model: 'opus', modeId: 'auto', thinkingOptionId: 'high' },
        { id: 'agent_profile_anchasi', name: '审查（按察司）', provider: 'codex', model: 'gpt-5', modeId: 'full-access' },
      ],
    },
  }));
  const worktrees = {};
  for (const br of branches) {
    const wt = path.join(tmp, br.replace('/', '-'));
    execFileSync('git', ['worktree', 'add', '-q', '-b', br, wt, 'main'], { cwd: repo, env: GIT_ENV });
    worktrees[br] = fs.realpathSync(wt);
  }
  return { tmp, repo: fs.realpathSync(repo), home, worktrees };
}

test('installed local plugin uses sibling CLI even when shell points to another checkout', t => {
  const { home, tmp } = makeRepoWithWorktrees(t, []);
  fs.writeFileSync(path.join(tmp, 'pipeline-run.mjs'), 'throw Error("wrong checkout");');
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({
    plugins: { 'paseo-pipeline-control': { path: PLUGIN_DIR, enabled: true } },
  }));
  for (const [key, value] of Object.entries({ PASEO_HOME: home, PIPELINE_HOME: tmp })) {
    const old = process.env[key];
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
    process.env[key] = value;
  }
  assert.equal(cfgMod.resolvePipelineHome(), SKILL_ROOT);
});

function runtime(t) {
  const { repo, home, worktrees } = makeRepoWithWorktrees(t, ['feature', 'slice/s1', 'slice/s2']);
  const env = { ...process.env };
  const stateFile = path.join(home, 'state.json');
  Object.assign(process.env, { PASEO_HOME: home, PIPELINE_CONTROL_STATE_FILE: stateFile,
    PIPELINE_HOME: SKILL_ROOT, PIPELINE_TELEMETRY: 'off', PIPELINE_MAX_CONCURRENT_WRITERS: '1',
    PIPELINE_PROVIDER_HEALTH_FILE: path.join(home, 'health.json'), PIPELINE_PLUGIN_BYPASS: '0',
    PIPELINE_REVIEW_STALL_MS: '240000', PATH: `${home}:${env.PATH}` });
  const stops = path.join(home, 'stops');
  fs.writeFileSync(path.join(home, 'paseo'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${stops}"\nexit 1\n`, { mode: 0o755 });
  const hooks = {};
  const notices = [];
  const ctx = { paseo: { agents: { ref: () => ({ send: async msg => notices.push(msg) }) } } };
  const contribute = createRequire(import.meta.url)(path.join(outDir, 'index.server.js')).default;
  const dispose = contribute({ addHook(key, fn) { hooks[key] = data => fn(data, ctx); return () => {}; }, notifications: { send: async () => {} } });
  t.after(async () => { await dispose(); for (const k of Object.keys(process.env)) if (!(k in env)) delete process.env[k]; Object.assign(process.env, env); });
  async function create(id, role, cwd) {
    const config = { provider: role === 'anchasi' ? 'codex' : 'claude', title: `[Pipeline] ${role}`, cwd };
    const { metadata } = await hooks['agent.create.before']({ request: { config } });
    const agent = { ...config, id, metadata, parentAgentId: 'caller' };
    await hooks['agent.create.after']({ agent });
    await hooks['agent.turn.before']({ agent });
    return agent;
  }
  const open = agent => hooks['agent.open.before']({ request: { ...agent, agentId: agent.id, purpose: 'interactive', reason: 'resume', capabilities: { tools: true } } });
  return { repo, home, worktrees, stops, create, open, hooks, ctx, notices, state: () => JSON.parse(fs.readFileSync(stateFile)) };
}

test('registered hooks recheck writer resume against review and cap; failed stop retains exclusion', async t => {
  const { hooks, create, open, worktrees, stops, state, notices } = runtime(t);
  const writer = await create('w', 'gongbu', worktrees['slice/s1']);
  const end = agent => hooks['agent.turn.after']({ agent, outcome: { kind: 'completed' } });
  await end(writer);
  const reviewer = await create('r', 'anchasi', writer.cwd);
  await assert.rejects(open(writer), { code: 'worktree_concurrency_conflict' });
  await hooks['agent.turn.before']({ agent: writer });
  assert.match(fs.readFileSync(stops, 'utf8'), /stop w/);
  assert.equal(state().agents.w.inTurn, true);
  assert.equal(state().agents.r.inTurn, true);
  assert.match(notices.join(' '), /conflict/);
  await end(writer); await end(reviewer);
  const second = await create('w2', 'gongbu', worktrees['slice/s2']);
  await assert.rejects(open(writer), { code: 'max_concurrent_writers' });
  await end(second);
  await open(writer);
});

test('registered review snapshot rejects writers, hides tools and charges only the source branch budget', async t => {
  const { create, repo, open, worktrees } = runtime(t);
  const { prepareReviewSnapshot, releaseReviewSnapshot } = await import('../lib/review-record.mjs');
  const tip = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  const dir = prepareReviewSnapshot(worktrees.feature, tip);
  try {
    await assert.rejects(create('writer', 'gongbu', dir), /reviewer-only/);
    const ledger = path.join(repo, '.git', 'paseo-reviews.jsonl');
    const exhaust = branch => fs.appendFileSync(ledger, [1, 2].map(ts => JSON.stringify({ ts, branch, mode: 'tier2', verdict: 'BLOCKED', sha: tip })).join('\n') + '\n');
    exhaust('unrelated');
    const reviewer = await create('review', 'anchasi', dir);
    assert.equal(await open(reviewer), undefined);
    exhaust('feature');
    await assert.rejects(open(reviewer), { code: 'review_budget_exceeded' });
  } finally { assert.ok(releaseReviewSnapshot(dir)); }
});

test('watchdog uses real timeline activity and keeps lock on failed stop', async t => {
  const { create, worktrees, stops, state, ctx, home } = runtime(t);
  await create('review-test', 'anchasi', worktrees.feature);
  const store = new stateMod.ControlStateStore(home);
  const old = Date.now() - 263000;
  let timestamp = new Date(Date.now() - 15000).toISOString();
  const ref = { refresh: async () => ({ agent: { status: 'running' } }),
    timeline: { refetch: async () => ({ entries: [{ timestamp }] }) }, send: async () => {} };
  ctx.paseo.agents.ref = () => ref;
  const tick = () => watchdogMod.checkReviewers(store, { send: async () => {} }, ctx.paseo);
  store.touchAgent('review-test', { lastActivityAt: old });
  await tick();
  assert.equal(fs.existsSync(stops), false);
  assert.equal(state().agents['review-test'].lastActivityAt, Date.parse(timestamp));
  timestamp = new Date(old).toISOString();
  store.touchAgent('review-test', { lastActivityAt: old });
  await tick();
  assert.match(fs.readFileSync(stops, 'utf8'), /stop review-test/);
  assert.equal(state().agents['review-test'].inTurn, true);
  assert.equal(fs.existsSync(path.join(home, 'health.json')), false);
});

test('plugin agent.create.before enforces cross-provider concurrency lock, per-repo writer cap, and 1+1 review budget', (t) => {
  const { repo, home, worktrees } = makeRepoWithWorktrees(t);
  const prevEnv = {
    PASEO_HOME: process.env.PASEO_HOME,
    PIPELINE_CONTROL_STATE_FILE: process.env.PIPELINE_CONTROL_STATE_FILE,
    PIPELINE_MAX_CONCURRENT_WRITERS: process.env.PIPELINE_MAX_CONCURRENT_WRITERS,
    PIPELINE_TELEMETRY: process.env.PIPELINE_TELEMETRY,
  };
  process.env.PASEO_HOME = home;
  process.env.PIPELINE_CONTROL_STATE_FILE = path.join(home, 'state.json');
  process.env.PIPELINE_MAX_CONCURRENT_WRITERS = '2';
  process.env.PIPELINE_TELEMETRY = 'off';
  t.after(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const store = new stateMod.ControlStateStore(home);
  const now = Date.now();
  store.upsertAgent({
    agentId: 'w1', parentAgentId: 'orch', workspaceId: 'ws1', cwd: worktrees['slice/s1'],
    repoRoot: repo, wtRoot: worktrees['slice/s1'], branch: 'slice/s1',
    role: 'gongbu', access: 'writer', isOrchestrator: false, providerPair: 'codex/gpt-5',
    title: '[Slice] gongbu s1', sliceKey: null, startedAt: now, lastActivityAt: now, inTurn: true, stallHandled: false,
  });

  // Same-worktree writer conflict (cross-provider)
  assert.throws(
    () => guardsMod.evaluateAgentCreateBefore({ config: { provider: 'codex', model: 'gpt-5', cwd: worktrees['slice/s1'], title: '[Slice] gongbu s1-dup' }, workspaceId: 'ws1', metadata: {} }, store, home),
    (err) => err instanceof cfgMod.PolicyError && err.code === 'worktree_concurrency_conflict',
  );

  // Same-worktree reviewer while writer active -> blocked
  assert.throws(
    () => guardsMod.evaluateAgentCreateBefore({ config: { provider: 'codex', model: 'gpt-5', cwd: worktrees['slice/s1'], title: '[Review] anchasi s1' }, workspaceId: 'ws1', metadata: { 'pipeline.control': { role: 'anchasi' } } }, store, home),
    (err) => err instanceof cfgMod.PolicyError && err.code === 'worktree_concurrency_conflict',
  );

  // Second writer in disjoint slice/s2 -> allowed (slot 2/2)
  const ok2 = guardsMod.evaluateAgentCreateBefore({ config: { provider: 'claude', model: 'flash', cwd: worktrees['slice/s2'], title: '[Slice] gongbu s2' }, workspaceId: 'ws2', metadata: {} }, store, home);
  assert.equal(ok2.metadata['pipeline.control'].access, 'writer');

  // Register w2 as active -> 3rd concurrent writer in slice/s3 hits global per-repo cap (2)
  store.upsertAgent({
    agentId: 'w2', parentAgentId: 'orch', workspaceId: 'ws2', cwd: worktrees['slice/s2'],
    repoRoot: repo, wtRoot: worktrees['slice/s2'], branch: 'slice/s2',
    role: 'gongbu', access: 'writer', isOrchestrator: false, providerPair: 'claude/flash',
    title: '[Slice] gongbu s2', sliceKey: null, startedAt: now, lastActivityAt: now, inTurn: true, stallHandled: false,
  });
  assert.throws(
    () => guardsMod.evaluateAgentCreateBefore({ config: { provider: 'claude', model: 'flash', cwd: worktrees['slice/s3'], title: '[Slice] gongbu s3' }, workspaceId: 'ws3', metadata: {} }, store, home),
    (err) => err instanceof cfgMod.PolicyError && err.code === 'max_concurrent_writers',
  );

  // 1+1 review budget on slice/s3 (no active writer in s3)
  const ledger = path.join(repo, '.git', 'paseo-reviews.jsonl');
  fs.writeFileSync(ledger, [
    JSON.stringify({ ts: 1, mode: 'tier2', verdict: 'BLOCKED', reviewer: 'a1', sha: '0'.repeat(40), branch: 'slice/s3' }),
    JSON.stringify({ ts: 2, mode: 'tier2', verdict: 'BLOCKED', reviewer: 'a2', sha: '1'.repeat(40), branch: 'slice/s3' }),
  ].join('\n') + '\n');
  assert.throws(
    () => guardsMod.evaluateAgentCreateBefore({ config: { provider: 'codex', model: 'gpt-5', cwd: worktrees['slice/s3'], title: '[Review] tier2 r3' }, workspaceId: 'ws3', metadata: { 'pipeline.control': { role: 'anchasi' } } }, store, home),
    (err) => err instanceof cfgMod.PolicyError && err.code === 'review_budget_exceeded',
  );

  // HUMAN_ACCEPT resets budget
  fs.appendFileSync(ledger, JSON.stringify({ ts: 3, mode: 'tier2', verdict: 'HUMAN_ACCEPT', reviewer: 'human', sha: '1'.repeat(40), branch: 'slice/s3' }) + '\n');
  const revOk = guardsMod.evaluateAgentCreateBefore({ config: { provider: 'codex', model: 'gpt-5', cwd: worktrees['slice/s3'], title: '[Review] tier2 r4' }, workspaceId: 'ws3', metadata: { 'pipeline.control': { role: 'anchasi' } } }, store, home);
  assert.equal(revOk.metadata['pipeline.control'].access, 'reviewer');
});

test('plugin circuit breaker fails over cooling-down provider and respects PIPELINE_PLUGIN_BYPASS kill switch', (t) => {
  const { home, worktrees } = makeRepoWithWorktrees(t, ['slice/cb1']);
  const healthFile = path.join(home, 'provider-health.json');
  const prevHealth = process.env.PIPELINE_PROVIDER_HEALTH_FILE;
  const prevBypass = process.env.PIPELINE_PLUGIN_BYPASS;
  const prevTel = process.env.PIPELINE_TELEMETRY;
  process.env.PIPELINE_PROVIDER_HEALTH_FILE = healthFile;
  process.env.PIPELINE_TELEMETRY = 'off';
  t.after(() => {
    if (prevHealth === undefined) delete process.env.PIPELINE_PROVIDER_HEALTH_FILE; else process.env.PIPELINE_PROVIDER_HEALTH_FILE = prevHealth;
    if (prevBypass === undefined) delete process.env.PIPELINE_PLUGIN_BYPASS; else process.env.PIPELINE_PLUGIN_BYPASS = prevBypass;
    if (prevTel === undefined) delete process.env.PIPELINE_TELEMETRY; else process.env.PIPELINE_TELEMETRY = prevTel;
  });

  cfgMod.markProviderUnhealthy('claude/flash', { reason: '429 Too Many Requests', home });
  const store = new stateMod.ControlStateStore(home);
  const res = guardsMod.evaluateAgentCreateBefore(
    { config: { provider: 'claude', model: 'flash', cwd: worktrees['slice/cb1'], title: '[Slice] gongbu cb1' }, workspaceId: 'ws1', metadata: {} },
    store,
    home,
  );
  assert.equal(res.config.provider, 'claude');
  assert.equal(res.config.model, 'opus');

  // Bypass kill switch disables all waiting guards immediately
  process.env.PIPELINE_PLUGIN_BYPASS = '1';
  const bypassed = guardsMod.evaluateAgentCreateBefore(
    { config: { provider: 'claude', model: 'flash', cwd: worktrees['slice/cb1'], title: '[Slice] gongbu cb1' }, workspaceId: 'ws1', metadata: { 'pipeline.control': { parentIsWorker: true } } },
    store,
    home,
  );
  assert.equal(bypassed, undefined);
});

test('plugin agent.open.before attaches 1-hop tools to interactive orchestrators and scope guardrails to slice workers', (t) => {
  const { repo, worktrees } = makeRepoWithWorktrees(t, ['slice/s1']);
  const gdirRaw = execFileSync('git', ['rev-parse', '--git-dir'], { cwd: worktrees['slice/s1'], env: GIT_ENV, encoding: 'utf8' }).trim();
  const gitDir = path.isAbsolute(gdirRaw) ? gdirRaw : path.resolve(worktrees['slice/s1'], gdirRaw);
  fs.writeFileSync(path.join(gitDir, 'paseo-task-guard.json'), JSON.stringify({ taskId: 'slice:s1', scopes: ['src/a.ts'] }));

  const fakeTools = [{ name: 'slice_dispatch' }, { name: 'slice_land' }, { name: 'wave_status' }];

  const orchRes = guardsMod.evaluateAgentOpenBefore({
    agentId: 'a1', workspaceId: 'ws0', provider: 'claude', cwd: repo, reason: 'create', purpose: 'interactive',
    title: 'Main', background: false, labels: {}, metadata: {},
    capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: true },
    tools: [], env: {}, mcpServers: {},
  }, fakeTools);
  assert.deepEqual(orchRes.tools.map((x) => x.name), ['slice_dispatch', 'slice_land', 'wave_status']);

  const workerRes = guardsMod.evaluateAgentOpenBefore({
    agentId: 'a2', workspaceId: 'ws1', provider: 'codex', cwd: worktrees['slice/s1'], reason: 'create', purpose: 'interactive',
    title: '[Slice] gongbu s1', background: false, labels: { 'pipeline.slice': 's1' }, metadata: {},
    capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: true },
    tools: [], env: {}, mcpServers: {},
  }, fakeTools);
  assert.deepEqual(workerRes.tools, []);
  assert.match(workerRes.appendSystemPrompt[0], /Frozen Write scope: src\/a\.ts/);
});

test('plugin handleTurnAfter trips provider circuit breaker on 429/503 and notifies parent via queue', async (t) => {
  const { home, repo } = makeRepoWithWorktrees(t, []);
  const healthFile = path.join(home, 'provider-health.json');
  const prevHealth = process.env.PIPELINE_PROVIDER_HEALTH_FILE;
  const prevTel = process.env.PIPELINE_TELEMETRY;
  process.env.PIPELINE_PROVIDER_HEALTH_FILE = healthFile;
  process.env.PIPELINE_TELEMETRY = 'off';
  t.after(() => {
    if (prevHealth === undefined) delete process.env.PIPELINE_PROVIDER_HEALTH_FILE; else process.env.PIPELINE_PROVIDER_HEALTH_FILE = prevHealth;
    if (prevTel === undefined) delete process.env.PIPELINE_TELEMETRY; else process.env.PIPELINE_TELEMETRY = prevTel;
  });

  const store = new stateMod.ControlStateStore(home);
  const now = Date.now();
  store.upsertAgent({
    agentId: 'rev-1', parentAgentId: 'parent-1', workspaceId: 'ws1', cwd: repo,
    repoRoot: repo, wtRoot: repo, branch: 'main',
    role: 'anchasi', access: 'reviewer', isOrchestrator: false, providerPair: 'codex/gpt-5',
    title: '[Review] anchasi', sliceKey: null, startedAt: now, lastActivityAt: now, inTurn: true, stallHandled: false,
  });

  const sent = [];
  const fakePaseo = {
    agents: {
      ref: (id) => ({
        send: async (msg, opts) => { sent.push({ id, msg, opts }); },
      }),
    },
  };

  await watchdogMod.handleTurnAfter(
    {
      agent: { id: 'rev-1', workspaceId: 'ws1', parentAgentId: 'parent-1', provider: 'codex/gpt-5', cwd: repo, title: '[Review]', background: false, metadata: {} },
      outcome: { kind: 'failed', error: { message: '429 Too Many Requests: quota exceeded' } },
    },
    fakePaseo,
    store,
    { enqueue: () => {} },
  );

  assert.equal(cfgMod.isProviderCoolingDown('codex/gpt-5', home), true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].id, 'parent-1');
  assert.equal(sent[0].opts.activeTurnBehavior, 'queue');
  assert.match(sent[0].msg, /Provider fault on `codex\/gpt-5`/);
});

test('SCEN-HH-03: emitTelemetry skips default file under NODE_TEST_CONTEXT unless PIPELINE_TELEMETRY_FILE is set', (t) => {
  const { home } = makeRepoWithWorktrees(t, []);
  const prev = {
    PASEO_HOME: process.env.PASEO_HOME,
    PIPELINE_TELEMETRY: process.env.PIPELINE_TELEMETRY,
    PIPELINE_TELEMETRY_FILE: process.env.PIPELINE_TELEMETRY_FILE,
    NODE_TEST_CONTEXT: process.env.NODE_TEST_CONTEXT,
  };
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });

  process.env.PASEO_HOME = home;
  delete process.env.PIPELINE_TELEMETRY;
  delete process.env.PIPELINE_TELEMETRY_FILE;
  process.env.NODE_TEST_CONTEXT = 'child-v8';

  cfgMod.emitTelemetry({ event: 'test_isolation_check' });
  const defaultFile = path.join(home, 'harness-metrics.jsonl');
  assert.equal(fs.existsSync(defaultFile), false);

  const explicitFile = path.join(home, 'explicit-metrics.jsonl');
  process.env.PIPELINE_TELEMETRY_FILE = explicitFile;
  cfgMod.emitTelemetry({ event: 'test_explicit_write' });
  assert.equal(fs.existsSync(defaultFile), false);
  const rows = fs.readFileSync(explicitFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].event, 'test_explicit_write');
});

test('SCEN-HH-04: cooldown matches bare provider prefix and guards resolve full provider/model pair', (t) => {
  const { home, worktrees } = makeRepoWithWorktrees(t, ['slice/hh04']);
  const healthFile = path.join(home, 'provider-health.json');
  const prev = {
    PASEO_HOME: process.env.PASEO_HOME,
    PIPELINE_CONTROL_STATE_FILE: process.env.PIPELINE_CONTROL_STATE_FILE,
    PIPELINE_PROVIDER_HEALTH_FILE: process.env.PIPELINE_PROVIDER_HEALTH_FILE,
    PIPELINE_TELEMETRY: process.env.PIPELINE_TELEMETRY,
    PIPELINE_PLUGIN_BYPASS: process.env.PIPELINE_PLUGIN_BYPASS,
  };
  Object.assign(process.env, {
    PASEO_HOME: home,
    PIPELINE_CONTROL_STATE_FILE: path.join(home, 'state.json'),
    PIPELINE_PROVIDER_HEALTH_FILE: healthFile,
    PIPELINE_TELEMETRY: 'off',
    PIPELINE_PLUGIN_BYPASS: '0',
  });
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });

  // resolveProviderPair preserves full pair from profile metadata when model is omitted
  assert.equal(cfgMod.resolveProviderPair('codex', undefined, 'anchasi', home), 'codex/gpt-5');
  assert.equal(cfgMod.resolveProviderPair('codex', undefined, null, home), 'codex/gpt-5');
  assert.equal(cfgMod.resolveProviderPair('claude', undefined, 'gaogong', home), 'claude/opus');
  // Ambiguous provider with 2 claude profiles and no role stays bare instead of guessing
  assert.equal(cfgMod.resolveProviderPair('claude', undefined, null, home), 'claude');
  // Explicit model always wins; mismatched role provider must not override explicit provider
  assert.equal(cfgMod.resolveProviderPair('codex', 'custom', 'anchasi', home), 'codex/custom');
  assert.equal(cfgMod.resolveProviderPair('codex', undefined, 'gongbu', home), 'codex/gpt-5');

  // classifyCreateIntent resolves bare codex + anchasi -> codex/gpt-5
  const intent = guardsMod.classifyCreateIntent(
    { config: { provider: 'codex', cwd: worktrees['slice/hh04'], title: '[Review] anchasi hh04' }, metadata: { 'pipeline.control': { role: 'anchasi' } } },
    home,
  );
  assert.equal(intent.role, 'anchasi');
  assert.equal(intent.access, 'reviewer');
  assert.equal(intent.providerPair, 'codex/gpt-5');

  // evaluateAgentCreateBefore preserves resolved providerPair when healthy
  const store = new stateMod.ControlStateStore(home);
  const healthyRes = guardsMod.evaluateAgentCreateBefore(
    { config: { provider: 'codex', cwd: worktrees['slice/hh04'], title: '[Review] anchasi hh04' }, workspaceId: 'ws1', metadata: { 'pipeline.control': { role: 'anchasi' } } },
    store,
    home,
  );
  assert.equal(healthyRes.metadata['pipeline.control'].providerPair, 'codex/gpt-5');

  // Bare provider cooldown matches exact pair and provider/model queries
  cfgMod.markProviderUnhealthy('codex', { reason: '429 Too Many Requests', home });
  assert.equal(cfgMod.isProviderCoolingDown('codex', home), true);
  assert.equal(cfgMod.isProviderCoolingDown('codex/gpt-5', home), true);
  assert.equal(cfgMod.isProviderCoolingDown('codex/gpt', home), true);
  assert.equal(cfgMod.isProviderCoolingDown('claude/flash', home), false);

  // Exact pair cooldown matches exact pair only, not sibling models
  fs.rmSync(healthFile, { force: true });
  cfgMod.markProviderUnhealthy('claude/flash', { reason: '503 Service Unavailable', home });
  assert.equal(cfgMod.isProviderCoolingDown('claude/flash', home), true);
  assert.equal(cfgMod.isProviderCoolingDown('claude/opus', home), false);
});

test('SCEN-HH-05: shangshu is reader and checkStaleWriters reconciles idle/closed/error/missing writers', async (t) => {
  const { repo, home, worktrees } = makeRepoWithWorktrees(t, ['slice/sw1', 'slice/sw2', 'slice/sw3', 'slice/sw4', 'slice/sw5', 'slice/sw6']);
  const telFile = path.join(home, 'watchdog-metrics.jsonl');
  const prev = {
    PASEO_HOME: process.env.PASEO_HOME,
    PIPELINE_CONTROL_STATE_FILE: process.env.PIPELINE_CONTROL_STATE_FILE,
    PIPELINE_TELEMETRY_FILE: process.env.PIPELINE_TELEMETRY_FILE,
    PIPELINE_WRITER_STALL_MS: process.env.PIPELINE_WRITER_STALL_MS,
  };
  Object.assign(process.env, {
    PASEO_HOME: home,
    PIPELINE_CONTROL_STATE_FILE: path.join(home, 'state.json'),
    PIPELINE_TELEMETRY_FILE: telFile,
  });
  delete process.env.PIPELINE_WRITER_STALL_MS;
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });

  // writerStallMs default and min clamp
  assert.equal(cfgMod.writerStallMs(), 10 * 60_000);
  process.env.PIPELINE_WRITER_STALL_MS = '500';
  assert.equal(cfgMod.writerStallMs(), 10 * 60_000);
  process.env.PIPELINE_WRITER_STALL_MS = '15000';
  assert.equal(cfgMod.writerStallMs(), 15_000);

  // shangshu / orchestrator must always classify as reader, never writer
  for (const req of [
    { config: { provider: 'claude', model: 'opus', modeId: 'auto', title: 'Main', cwd: repo }, metadata: { 'pipeline.control': { role: 'shangshu' } } },
    { config: { provider: 'claude', model: 'opus', modeId: 'full-access', title: '[Pipeline] shangshu main', cwd: repo }, metadata: {} },
    { config: { provider: 'claude', model: 'opus', modeId: 'auto', title: 'Orchestrator session', cwd: repo }, metadata: {} },
    { config: { provider: 'claude', model: 'opus', modeId: 'auto', title: 'Plain', cwd: repo }, metadata: { 'pipeline.control': { isOrchestrator: true } } },
  ]) {
    const intent = guardsMod.classifyCreateIntent(req, home);
    assert.equal(intent.isOrchestrator, true);
    assert.equal(intent.access, 'reader');
  }

  const store = new stateMod.ControlStateStore(home);
  const old = Date.now() - 20_000;
  const baseAgent = (id, br, extra = {}) => ({
    agentId: id, parentAgentId: 'orch', workspaceId: `ws-${id}`, cwd: worktrees[br],
    repoRoot: repo, wtRoot: worktrees[br], branch: br, role: 'gongbu', access: 'writer',
    isOrchestrator: false, providerPair: 'claude/flash', title: `[Slice] ${id}`, sliceKey: null,
    startedAt: old, lastActivityAt: old, inTurn: true, stallHandled: false, ...extra,
  });
  store.upsertAgent(baseAgent('w-idle', 'slice/sw1'));
  store.upsertAgent(baseAgent('w-closed', 'slice/sw2'));
  store.upsertAgent(baseAgent('w-404', 'slice/sw3'));
  store.upsertAgent(baseAgent('w-running', 'slice/sw4'));
  store.upsertAgent(baseAgent('w-fresh', 'slice/sw5', { lastActivityAt: Date.now(), startedAt: Date.now() }));
  store.upsertAgent(baseAgent('w-neterr', 'slice/sw6'));
  store.upsertAgent(baseAgent('w-missing', 'slice/sw1', { cwd: repo, wtRoot: repo, branch: 'main' }));
  store.upsertAgent(baseAgent('w-orch', 'slice/sw4', { access: 'writer', isOrchestrator: true, role: 'shangshu' }));

  const fakePaseo = {
    agents: {
      ref: (id) => ({
        refresh: async () => {
          if (id === 'w-idle') return { agent: { status: 'idle' } };
          if (id === 'w-closed') return { agent: { status: 'closed' } };
          if (id === 'w-missing') return null;
          if (id === 'w-404') throw Object.assign(new Error('Agent not found'), { status: 404 });
          if (id === 'w-neterr') throw new Error('ECONNRESET transient');
          return { agent: { status: 'running' } };
        },
      }),
    },
  };

  await watchdogMod.checkStaleWriters(store, fakePaseo);

  assert.equal(store.getAgent('w-idle').inTurn, false);
  assert.equal(store.getAgent('w-closed').inTurn, false);
  assert.equal(store.getAgent('w-404').inTurn, false);
  assert.equal(store.getAgent('w-missing').inTurn, false);
  assert.equal(store.getAgent('w-running').inTurn, true);
  assert.equal(store.getAgent('w-fresh').inTurn, true);
  assert.equal(store.getAgent('w-neterr').inTurn, true);
  assert.equal(store.getAgent('w-orch').inTurn, true);

  // Released slots unblock findActiveInWorktree and countActiveWritersForRepo
  assert.equal(store.findActiveInWorktree(worktrees['slice/sw1']).length, 0);
  assert.deepEqual(store.countActiveWritersForRepo(repo).map(a => a.agentId).sort(), ['w-fresh', 'w-neterr', 'w-running']);

  const events = fs.readFileSync(telFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(events.length, 4);
  for (const ev of events) {
    assert.equal(ev.event, 'watchdog');
    assert.equal(ev.action, 'stale_writer_reconciled');
  }
});

test('SCEN-HH-07: state store review CRUD/pruning and handleTurnAfter async review lifecycle', async (t) => {
  const { home, repo, worktrees } = makeRepoWithWorktrees(t, ['feature']);
  const { prepareReviewSnapshot, releaseReviewSnapshot, countActiveBlockedReviews } = await import('../lib/review-record.mjs');
  const prev = {
    PASEO_HOME: process.env.PASEO_HOME,
    PIPELINE_CONTROL_STATE_FILE: process.env.PIPELINE_CONTROL_STATE_FILE,
    PIPELINE_HOME: process.env.PIPELINE_HOME,
    PIPELINE_TELEMETRY: process.env.PIPELINE_TELEMETRY,
    PIPELINE_PLUGIN_BYPASS: process.env.PIPELINE_PLUGIN_BYPASS,
    PIPELINE_PROVIDER_HEALTH_FILE: process.env.PIPELINE_PROVIDER_HEALTH_FILE,
  };
  Object.assign(process.env, {
    PASEO_HOME: home,
    PIPELINE_CONTROL_STATE_FILE: path.join(home, 'state.json'),
    PIPELINE_HOME: SKILL_ROOT,
    PIPELINE_TELEMETRY: 'off',
    PIPELINE_PLUGIN_BYPASS: '0',
    PIPELINE_PROVIDER_HEALTH_FILE: path.join(home, 'health.json'),
  });
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });

  const store = new stateMod.ControlStateStore(home);
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: worktrees.feature, env: GIT_ENV, encoding: 'utf8' }).trim();
  const oldTs = Date.now() - 25 * 60 * 60_000;

  // Review CRUD + stale pruning
  const staleKey = store.reviewKey(repo, 'feature', 'a'.repeat(40));
  store.upsertReview({
    key: staleKey, repoRoot: repo, sourceWorktree: worktrees.feature, reviewWorktree: '/tmp/old',
    workspaceId: null, branch: 'feature', baseBranch: 'main', sha: 'a'.repeat(40), change: null,
    agentId: 'rev-old', parentAgentId: 'p', providerPair: 'codex/gpt-5', status: 'completed',
    verdict: 'PASS', createdAt: oldTs, updatedAt: oldTs,
  });
  assert.equal(store.listReviews(repo, false).length, 0);
  assert.equal(store.getReview(staleKey), null);

  // parseReviewVerdictText handles markdown, JSON, and ignores lowercase prose
  assert.equal(watchdogMod.parseReviewVerdictText('All tests should pass now').verdict, null);
  assert.equal(watchdogMod.parseReviewVerdictText('Findings...\n**VERDICT: BLOCKED** — missing null check').verdict, 'BLOCKED');
  assert.equal(watchdogMod.parseReviewVerdictText(JSON.stringify({ verdict: 'PASS', reason: 'clean' })).verdict, 'PASS');

  // 1) Completed BLOCKED review records verdict, releases snapshot, and notifies parent with repair brief command
  const snap1 = prepareReviewSnapshot(worktrees.feature, sha);
  const rKey1 = store.reviewKey(repo, 'feature', sha);
  const now1 = Date.now();
  store.upsertReview({
    key: rKey1, repoRoot: repo, sourceWorktree: worktrees.feature, reviewWorktree: snap1,
    workspaceId: 'ws-r1', branch: 'feature', baseBranch: 'main', sha, change: 'demo-change',
    agentId: 'rev-blocked', parentAgentId: 'parent-r', providerPair: 'codex/gpt-5', status: 'running',
    createdAt: now1, updatedAt: now1,
  });
  store.upsertAgent({
    agentId: 'rev-blocked', parentAgentId: 'parent-r', workspaceId: 'ws-r1', cwd: snap1,
    repoRoot: repo, wtRoot: snap1, branch: null, role: 'anchasi', access: 'reviewer',
    isOrchestrator: false, providerPair: 'codex/gpt-5', title: '[Review] anchasi', sliceKey: null,
    startedAt: now1, lastActivityAt: now1, inTurn: true, stallHandled: false,
  });
  const sent = [];
  const makePaseo = (text) => ({
    agents: {
      ref: () => ({
        send: async (msg, opts) => sent.push({ msg, opts }),
        timeline: {
          refetch: async () => ({
            entries: [{ timestamp: new Date(Date.now() + 50).toISOString(), item: { type: 'assistant_message', text } }],
          }),
        },
      }),
    },
  });
  await watchdogMod.handleTurnAfter(
    { agent: { id: 'rev-blocked', parentAgentId: 'parent-r', provider: 'codex/gpt-5', cwd: snap1, metadata: {} }, outcome: { kind: 'completed' } },
    makePaseo('1. Bug in src/a.ts line 1.\nVERDICT: BLOCKED — missing validation'),
    store,
    { enqueue: () => assert.fail('review must not enqueue merge train') },
  );
  assert.equal(store.getReview(rKey1).status, 'completed');
  assert.equal(store.getReview(rKey1).verdict, 'BLOCKED');
  // ADR-0021: non-exhausted BLOCKED retains snapshot for warm R2 delta recheck.
  assert.equal(fs.existsSync(snap1), true);
  t.after(() => { if (fs.existsSync(snap1)) releaseReviewSnapshot(snap1); });
  assert.equal(countActiveBlockedReviews({ cwd: worktrees.feature, branch: 'feature' }), 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].opts.activeTurnBehavior, 'queue');
  assert.match(sent[0].msg, /BLOCKED/);
  assert.doesNotMatch(sent[0].msg, /missing validation|brief\.mjs repair/);
  assert.match(sent[0].msg, /consumeReviewAgentId.*rev-blocked/);
  const { createPipelineTools } = createRequire(import.meta.url)(path.join(outDir, 'server', 'tools.js'));
  const wave = createPipelineTools(store).find(x => x.name === 'wave_status');
  const result = await wave.execute(wave.input.parse({ consumeReviewAgentId: 'rev-blocked' }), { agent: { id: 'parent-r', cwd: repo } });
  assert.equal(result.structuredContent.report, '1. Bug in src/a.ts line 1.\nVERDICT: BLOCKED — missing validation');
  assert.match(result.structuredContent.repairBrief, /brief\.mjs repair/);
  assert.match(result.structuredContent.repairBrief, /--change demo-change/);

  // 2) Failed and canceled reviews do NOT charge budget
  const rKey2 = store.reviewKey(repo, 'feature', 'b'.repeat(40));
  store.upsertReview({
    key: rKey2, repoRoot: repo, sourceWorktree: worktrees.feature, reviewWorktree: '/tmp/snap2',
    workspaceId: 'ws-r2', branch: 'feature', baseBranch: 'main', sha: 'b'.repeat(40), change: null,
    agentId: 'rev-fail', parentAgentId: 'parent-r', providerPair: 'codex/gpt-5', status: 'running',
    createdAt: now1, updatedAt: now1,
  });
  await watchdogMod.handleTurnAfter(
    { agent: { id: 'rev-fail', parentAgentId: 'parent-r', provider: 'codex/gpt-5', cwd: worktrees.feature, metadata: {} }, outcome: { kind: 'failed', error: { message: 'boom' } } },
    makePaseo(''),
    store,
    { enqueue: () => {} },
  );
  assert.equal(store.getReview(rKey2).status, 'failed');
  assert.equal(countActiveBlockedReviews({ cwd: worktrees.feature, branch: 'feature' }), 1);
  assert.match(sent.at(-1).msg, /No review budget charged/);

  store.updateReview(rKey2, { status: 'running', agentId: 'rev-cancel' });
  await watchdogMod.handleTurnAfter(
    { agent: { id: 'rev-cancel', parentAgentId: 'parent-r', provider: 'codex/gpt-5', cwd: worktrees.feature, metadata: {} }, outcome: { kind: 'canceled', reason: 'user aborted' } },
    makePaseo(''),
    store,
    { enqueue: () => {} },
  );
  assert.equal(store.getReview(rKey2).status, 'canceled');
  assert.equal(countActiveBlockedReviews({ cwd: worktrees.feature, branch: 'feature' }), 1);
  assert.match(sent.at(-1).msg, /canceled/);

  // 3) Completed PASS review records PASS, releases snapshot, and resets blocked budget
  const snap3 = prepareReviewSnapshot(worktrees.feature, sha);
  try {
    store.upsertReview({
      key: rKey1, repoRoot: repo, sourceWorktree: worktrees.feature, reviewWorktree: snap3,
      workspaceId: 'ws-r3', branch: 'feature', baseBranch: 'main', sha, change: null,
      agentId: 'rev-pass', parentAgentId: 'parent-r', providerPair: 'codex/gpt-5', status: 'running',
      createdAt: Date.now(), updatedAt: Date.now(),
    });
    store.upsertAgent({
      agentId: 'rev-pass', parentAgentId: 'parent-r', workspaceId: 'ws-r3', cwd: snap3,
      repoRoot: repo, wtRoot: snap3, branch: null, role: 'anchasi', access: 'reviewer',
      isOrchestrator: false, providerPair: 'codex/gpt-5', title: '[Review] anchasi pass', sliceKey: null,
      startedAt: Date.now(), lastActivityAt: Date.now(), inTurn: true, stallHandled: false,
    });
    await watchdogMod.handleTurnAfter(
      { agent: { id: 'rev-pass', parentAgentId: 'parent-r', provider: 'codex/gpt-5', cwd: snap3, metadata: {} }, outcome: { kind: 'completed' } },
      makePaseo('All checks look good.\n**VERDICT: PASS**'),
      store,
      { enqueue: () => assert.fail('review must not enqueue merge train') },
    );
    assert.equal(store.getReview(rKey1).status, 'completed');
    assert.equal(store.getReview(rKey1).verdict, 'PASS');
    assert.equal(fs.existsSync(snap3), false);
    assert.equal(countActiveBlockedReviews({ cwd: worktrees.feature, branch: 'feature' }), 0);
    assert.match(sent.at(-1).msg, /Async review PASS/);
  } finally {
    if (fs.existsSync(snap3)) releaseReviewSnapshot(snap3);
  }
  store.removeReview(rKey1);
  assert.equal(store.getReview(rKey1), null);
});

test('SCEN-HH-04/05/07: index.server resolves providerPair, forces shangshu reader access, and attaches all 4 tools', async (t) => {
  const { hooks, open, worktrees, state } = runtime(t);

  // agent.create.after with bare "codex" + role anchasi resolves to "codex/gpt-5"
  await hooks['agent.create.after']({
    agent: {
      id: 'bare-rev', parentAgentId: 'caller', workspaceId: 'ws-r', provider: 'codex',
      cwd: worktrees.feature, title: '[Review] bare', background: false,
      metadata: { 'pipeline.control': { role: 'anchasi', access: 'reviewer' } },
    },
  });
  assert.equal(state().agents['bare-rev'].providerPair, 'codex/gpt-5');

  // shangshu / isOrchestrator MUST record access: "reader" even if metadata claims "writer"
  await hooks['agent.create.after']({
    agent: {
      id: 'orch-1', parentAgentId: null, workspaceId: 'ws-o', provider: 'claude',
      cwd: worktrees.feature, title: 'Main', background: false,
      metadata: { 'pipeline.control': { role: 'shangshu', access: 'writer', isOrchestrator: true } },
    },
  });
  assert.equal(state().agents['orch-1'].isOrchestrator, true);
  assert.equal(state().agents['orch-1'].access, 'reader');

  await hooks['agent.create.after']({
    agent: {
      id: 'orch-title', parentAgentId: null, workspaceId: 'ws-o2', provider: 'claude',
      cwd: worktrees.feature, title: 'Shangshu orchestrator session', background: false,
      metadata: { 'pipeline.control': { access: 'writer' } },
    },
  });
  assert.equal(state().agents['orch-title'].isOrchestrator, true);
  assert.equal(state().agents['orch-title'].access, 'reader');

  // Interactive non-worker receives all 4 plugin tools including slice_review
  const { tools } = await open({ id: 'orch-1', cwd: worktrees.feature });
  assert.deepEqual(
    tools.map((tool) => tool.name).sort(),
    ['change_start', 'slice_review', 'wave_dispatch', 'wave_extend_lease', 'wave_status'],
  );
});

test('SCEN-HH-07: slice_review dispatches 1-hop anchasi, enforces budget before snapshot, fails over, cleans up on error, and completes via handleTurnAfter', async (t) => {
  const { open, ctx, repo, home, worktrees, hooks, state, notices } = runtime(t);
  const caller = { id: 'caller', cwd: worktrees.feature };
  const { tools } = await open(caller);
  const reviewTool = tools.find((tool) => tool.name === 'slice_review');
  assert.ok(reviewTool);
  assert.equal(reviewTool.input.safeParse({ extra: true }).success, false);
  const call = (input) => reviewTool.execute(reviewTool.input.parse(input), { ...ctx, agent: caller, signal: new AbortController().signal });
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();

  // Add one commit on feature branch so base main differs from tip
  fs.appendFileSync(path.join(worktrees.feature, 'src/a.ts'), '// feature change\n');
  git(worktrees.feature, 'commit', '-qam', 'feat: review target');
  const tip = git(worktrees.feature, 'rev-parse', 'HEAD');

  // Dirty worktree rejected before snapshot creation
  const dirtyFile = path.join(worktrees.feature, 'dirty.tmp');
  fs.writeFileSync(dirtyFile, 'uncommitted');
  const dirtyRes = await call({ base: 'main' });
  assert.equal(dirtyRes.isError, true);
  assert.equal(dirtyRes.structuredContent.stage, 'dirty-worktree');
  fs.unlinkSync(dirtyFile);

  // sha mismatch against HEAD rejected before snapshot creation
  const mainSha = git(repo, 'rev-parse', 'main');
  const mismatchRes = await call({ base: 'main', sha: mainSha });
  assert.equal(mismatchRes.isError, true);
  assert.equal(mismatchRes.structuredContent.stage, 'sha-mismatch');

  // Failed workspaces.open cleans up snapshot worktree
  let leakedSnap = null;
  ctx.paseo.workspaces = {
    open: async (directory) => { leakedSnap = directory; throw new Error('open failed'); },
  };
  const openFail = await call({ base: 'main' });
  assert.equal(openFail.isError, true);
  assert.equal(openFail.structuredContent.stage, 'workspace-open');
  assert.equal(openFail.structuredContent.releasedSnapshot, true);
  assert.ok(leakedSnap);
  assert.equal(fs.existsSync(leakedSnap), false);

  // Failed agents.create cleans up snapshot worktree
  let leakedSnap2 = null;
  ctx.paseo.workspaces = {
    open: async (directory) => {
      leakedSnap2 = directory;
      return { id: 'ws-rf', directory, agents: { create: async () => { throw new Error('create failed'); } } };
    },
  };
  const createFail = await call({ base: 'main' });
  assert.equal(createFail.isError, true);
  assert.equal(createFail.structuredContent.stage, 'agent-create');
  assert.equal(createFail.structuredContent.releasedSnapshot, true);
  assert.ok(leakedSnap2);
  assert.equal(fs.existsSync(leakedSnap2), false);

  // Healthy 1-hop dispatch + failover when codex/gpt-5 is cooling down
  cfgMod.markProviderUnhealthy('codex/gpt-5', { reason: '429 Too Many Requests', home });
  let createdReq = null;
  ctx.paseo.workspaces = {
    open: async (directory) => ({
      id: 'ws-rev-ok', directory,
      agents: {
        create: async (req) => {
          createdReq = { ...req, id: 'rev-1hop', cwd: directory };
          await hooks['agent.create.after']({ agent: createdReq });
          return createdReq;
        },
      },
    }),
  };
  const okRes = await call({ base: 'main' });
  assert.equal(okRes.isError, undefined, okRes.text);
  assert.equal(okRes.structuredContent.ok, true);
  assert.equal(okRes.structuredContent.sha, tip);
  assert.equal(okRes.structuredContent.branch, 'feature');
  const expectedFallback = ROLES.anchasi.fallbacks[0];
  assert.equal(okRes.structuredContent.provider, expectedFallback);
  assert.equal(createdReq.metadata['pipeline.control'].role, 'anchasi');
  assert.equal(createdReq.metadata['pipeline.control'].access, 'reviewer');
  assert.equal(createdReq.metadata['pipeline.control'].providerPair, expectedFallback);
  const snapDir = okRes.structuredContent.reviewWorktree;
  assert.ok(fs.existsSync(snapDir));
  const reviewKey = okRes.structuredContent.reviewKey;
  assert.equal(state().reviews[reviewKey].status, 'running');
  assert.equal(state().reviews[reviewKey].agentId, 'rev-1hop');

  // Complete review via registered agent.turn.after -> records PASS, releases snapshot, notifies parent
  ctx.paseo.agents.ref = () => ({
    send: async (msg) => notices.push(msg),
    timeline: {
      refetch: async () => ({
        entries: [{ timestamp: new Date(Date.now() + 50).toISOString(), item: { type: 'assistant_message', text: 'Verified.\n**VERDICT: PASS**' } }],
      }),
    },
  });
  await hooks['agent.turn.after']({ agent: createdReq, outcome: { kind: 'completed' } });
  assert.equal(state().reviews[reviewKey].status, 'completed');
  assert.equal(state().reviews[reviewKey].verdict, 'PASS');
  assert.equal(fs.existsSync(snapDir), false);
  assert.match(notices.at(-1), /Async review PASS/);

  // Budget enforcement BEFORE snapshot creation (2 BLOCKED verdicts on feature)
  const wtCountBefore = git(repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).length;
  const ledger = path.join(repo, '.git', 'paseo-reviews.jsonl');
  fs.appendFileSync(ledger, [
    JSON.stringify({ ts: Date.now() + 100, mode: 'tier2', verdict: 'BLOCKED', reviewer: 'r1', sha: tip, branch: 'feature' }),
    JSON.stringify({ ts: Date.now() + 200, mode: 'tier2', verdict: 'BLOCKED', reviewer: 'r2', sha: tip, branch: 'feature' }),
  ].join('\n') + '\n');
  const budgetRes = await call({ base: 'main' });
  assert.equal(budgetRes.isError, true);
  assert.equal(budgetRes.structuredContent.stage, 'review-budget');
  const wtCountAfter = git(repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).length;
  assert.equal(wtCountAfter, wtCountBefore);
});

test('R1 Blocker 1: parseReviewVerdictText honors first-line BLOCKED over fenced/later PASS and records BLOCKED', async (t) => {
  const { home, repo, worktrees } = makeRepoWithWorktrees(t, ['feature']);
  const { prepareReviewSnapshot, releaseReviewSnapshot, countActiveBlockedReviews } = await import('../lib/review-record.mjs');
  const prev = {
    PASEO_HOME: process.env.PASEO_HOME,
    PIPELINE_CONTROL_STATE_FILE: process.env.PIPELINE_CONTROL_STATE_FILE,
    PIPELINE_HOME: process.env.PIPELINE_HOME,
    PIPELINE_TELEMETRY: process.env.PIPELINE_TELEMETRY,
    PIPELINE_PLUGIN_BYPASS: process.env.PIPELINE_PLUGIN_BYPASS,
  };
  Object.assign(process.env, {
    PASEO_HOME: home,
    PIPELINE_CONTROL_STATE_FILE: path.join(home, 'state.json'),
    PIPELINE_HOME: SKILL_ROOT,
    PIPELINE_TELEMETRY: 'off',
    PIPELINE_PLUGIN_BYPASS: '0',
  });
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });

  // First-line BLOCKED followed by fenced code block containing PASS
  const fencedBackticks = 'BLOCKED — missing check\n\nExample expected output:\n```md\nVERDICT: PASS\n```\nLater prose mentions PASS.';
  assert.equal(watchdogMod.parseReviewVerdictText(fencedBackticks).verdict, 'BLOCKED');

  const fencedTildes = '**BLOCKED**\n\n~~~text\nPASS\n~~~';
  assert.equal(watchdogMod.parseReviewVerdictText(fencedTildes).verdict, 'BLOCKED');

  // Fenced PASS before first non-fenced BLOCKED line is ignored
  assert.equal(watchdogMod.parseReviewVerdictText('```md\nVERDICT: PASS\n```\nBLOCKED — real issue').verdict, 'BLOCKED');

  // First-line BLOCKED beats explicit VERDICT: PASS later in body
  assert.equal(watchdogMod.parseReviewVerdictText('BLOCKED\n\nVERDICT: PASS').verdict, 'BLOCKED');

  // Fallback scan (when first non-empty line is not a verdict): BLOCKED wins over PASS regardless of order
  assert.equal(watchdogMod.parseReviewVerdictText('Review notes:\nVERDICT: BLOCKED — real bug\nVERDICT: PASS').verdict, 'BLOCKED');
  assert.equal(watchdogMod.parseReviewVerdictText('Review notes:\nVERDICT: PASS\nVERDICT: BLOCKED — real bug').verdict, 'BLOCKED');

  // Full handleTurnAfter path records BLOCKED (never PASS)
  const store = new stateMod.ControlStateStore(home);
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: worktrees.feature, env: GIT_ENV, encoding: 'utf8' }).trim();
  const snap = prepareReviewSnapshot(worktrees.feature, sha);
  const rKey = store.reviewKey(repo, 'feature', sha);
  const now = Date.now();
  try {
    store.upsertReview({
      key: rKey, repoRoot: repo, sourceWorktree: worktrees.feature, reviewWorktree: snap,
      workspaceId: 'ws-b1', branch: 'feature', baseBranch: 'main', sha, change: null,
      agentId: 'rev-b1', parentAgentId: 'parent-b1', providerPair: 'codex/gpt-5', status: 'running',
      createdAt: now, updatedAt: now,
    });
    const sent = [];
    await watchdogMod.handleTurnAfter(
      { agent: { id: 'rev-b1', parentAgentId: 'parent-b1', provider: 'codex/gpt-5', cwd: snap, metadata: {} }, outcome: { kind: 'completed' } },
      {
        agents: {
          ref: () => ({
            send: async (msg) => sent.push(msg),
            timeline: {
              refetch: async () => ({
                entries: [{ timestamp: new Date(now + 50).toISOString(), item: { type: 'assistant_message', text: fencedBackticks } }],
              }),
            },
          }),
        },
      },
      store,
      { enqueue: () => assert.fail('review must not enqueue merge train') },
    );
    assert.equal(store.getReview(rKey).status, 'completed');
    assert.equal(store.getReview(rKey).verdict, 'BLOCKED');
    assert.equal(countActiveBlockedReviews({ cwd: worktrees.feature, branch: 'feature' }), 1);
    assert.match(sent.at(-1), /Async review BLOCKED/);
    // ADR-0021: non-exhausted BLOCKED retains snapshot for warm R2 delta recheck (cleaned up in finally below).
    assert.equal(fs.existsSync(snap), true);
  } finally {
    if (fs.existsSync(snap)) releaseReviewSnapshot(snap);
  }
});

test('R1 Blocker 2: repeated slice_review rejects while first review is still running without overwriting state', async (t) => {
  const { open, ctx, repo, home, worktrees, hooks } = runtime(t);
  const caller = { id: 'caller', cwd: worktrees.feature };
  const { tools } = await open(caller);
  const reviewTool = tools.find((tool) => tool.name === 'slice_review');
  const call = (input) => reviewTool.execute(reviewTool.input.parse(input), { ...ctx, agent: caller, signal: new AbortController().signal });
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();

  fs.appendFileSync(path.join(worktrees.feature, 'src/a.ts'), '// blocker 2\n');
  git(worktrees.feature, 'commit', '-qam', 'feat: blocker 2');

  let createCalls = 0;
  ctx.paseo.workspaces = {
    open: async (directory) => ({
      id: `ws-b2-${createCalls + 1}`, directory,
      agents: {
        create: async (req) => {
          createCalls += 1;
          const created = { ...req, id: `rev-first-${createCalls}`, cwd: directory };
          await hooks['agent.create.after']({ agent: created });
          return created;
        },
      },
    }),
  };

  const first = await call({ base: 'main' });
  assert.equal(first.isError, undefined, first.text);
  assert.equal(first.structuredContent.ok, true);
  assert.equal(createCalls, 1);

  const wtCountBefore = git(repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).length;
  const second = await call({ base: 'main' });
  assert.equal(second.isError, true);
  assert.equal(second.structuredContent.ok, false);
  assert.equal(second.structuredContent.stage, 'review-in-progress');
  assert.equal(second.structuredContent.agentId, 'rev-first-1');
  assert.equal(second.structuredContent.sha, first.structuredContent.sha);
  assert.equal(second.structuredContent.reviewWorktree, first.structuredContent.reviewWorktree);
  assert.equal(createCalls, 1);

  const wtCountAfter = git(repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).length;
  assert.equal(wtCountAfter, wtCountBefore);

  const store = new stateMod.ControlStateStore(home);
  const kept = store.findReviewByAgent('rev-first-1');
  assert.ok(kept);
  assert.equal(kept.status, 'running');
  assert.equal(kept.reviewWorktree, first.structuredContent.reviewWorktree);
});

test('R2 Blocker 2: concurrent Promise.all slice_review calls on same branch reserve synchronously and dispatch only once', async (t) => {
  const { open, ctx, repo, home, worktrees, hooks } = runtime(t);
  const caller = { id: 'caller', cwd: worktrees.feature };
  const { tools } = await open(caller);
  const reviewTool = tools.find((tool) => tool.name === 'slice_review');
  const call = (input) => reviewTool.execute(reviewTool.input.parse(input), { ...ctx, agent: caller, signal: new AbortController().signal });
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();

  fs.appendFileSync(path.join(worktrees.feature, 'src/a.ts'), '// r2 concurrent blocker 2\n');
  git(worktrees.feature, 'commit', '-qam', 'feat: r2 concurrent blocker 2');

  const wtCountBefore = git(repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).length;
  let createCalls = 0;
  ctx.paseo.workspaces = {
    open: async (directory) => {
      await new Promise((r) => setTimeout(r, 25));
      return {
        id: `ws-r2-${createCalls + 1}`, directory,
        agents: {
          create: async (req) => {
            createCalls += 1;
            const created = { ...req, id: `rev-conc-${createCalls}`, cwd: directory };
            await hooks['agent.create.after']({ agent: created });
            return created;
          },
        },
      };
    },
  };

  const [res1, res2] = await Promise.all([call({ base: 'main' }), call({ base: 'main' })]);
  const okList = [res1, res2].filter((r) => !r.isError);
  const errList = [res1, res2].filter((r) => r.isError);
  assert.equal(okList.length, 1, 'exactly one concurrent slice_review should succeed');
  assert.equal(errList.length, 1, 'second concurrent slice_review must be rejected');
  assert.equal(errList[0].structuredContent.stage, 'review-in-progress');
  assert.equal(createCalls, 1, 'must dispatch exactly one reviewer');

  const wtCountAfter = git(repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).length;
  assert.equal(wtCountAfter, wtCountBefore + 1, 'only one review snapshot worktree should be created');

  const store = new stateMod.ControlStateStore(home);
  const kept = store.findReviewByAgent('rev-conc-1');
  assert.ok(kept);
  assert.equal(kept.status, 'running');
});

test('R1 Blocker 3: slice_review enforces heterogeneous reviewer selection and fails closed when only implementer fallback remains', async (t) => {
  // Backward-compatibility check for single-string excludePair
  const { home: bcHome } = makeRepoWithWorktrees(t, []);
  assert.equal(cfgMod.resolveHealthyFallback('gongbu', 'claude/opus', bcHome)?.pair, undefined);
  assert.equal(cfgMod.resolveHealthyFallback('gongbu', 'claude/flash', bcHome)?.pair, 'claude/opus');
  assert.equal(cfgMod.resolveHealthyFallback('gongbu', ['claude/opus'], bcHome), null);

  // Case A: gaogong implemented & landed on feature, anchasi primary + direct Gemini fallback cooling down -> skip gaogong and fail closed
  const rtA = runtime(t);
  const gitA = (cwd, ...args) => execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();
  const callerA = { id: 'caller', cwd: rtA.worktrees.feature, background: false, metadata: {} };
  const { tools: toolsA } = await rtA.open(callerA);
  const reviewA = toolsA.find((tool) => tool.name === 'slice_review');
  fs.appendFileSync(path.join(rtA.worktrees.feature, 'src/a.ts'), '// blocker 3a\n');
  gitA(rtA.worktrees.feature, 'commit', '-qam', 'feat: blocker 3a\n\nPipeline-Role: gaogong');

  cfgMod.markProviderUnhealthy('codex/gpt-5', { reason: '429 Too Many Requests', home: rtA.home });
  cfgMod.markProviderUnhealthy('antigravity/gemini-4-hydrogen', { reason: '503 Service Unavailable', home: rtA.home });

  const wtCountBefore = gitA(rtA.repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).length;
  const failRes = await reviewA.execute(reviewA.input.parse({ base: 'main' }), {
    ...rtA.ctx, agent: callerA, signal: new AbortController().signal,
  });
  assert.equal(failRes.isError, true);
  assert.equal(failRes.structuredContent.ok, false);
  assert.equal(failRes.structuredContent.stage, 'heterogeneity');
  assert.ok(failRes.structuredContent.excludedPairs.includes('claude/opus'));
  const wtCountAfter = gitA(rtA.repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).length;
  assert.equal(wtCountAfter, wtCountBefore);

  // Case B: distinct healthy hanlin fallback IS available -> skips gaogong and picks hanlin
  const rtB = runtime(t);
  const cfgPath = path.join(rtB.home, 'config.json');
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  cfg.daemon.agentProfiles.push({ id: 'agent_profile_hanlin', name: '文书（翰林）', provider: 'deepseek', model: 'r1', modeId: 'auto' });
  fs.writeFileSync(cfgPath, JSON.stringify(cfg));
  const future = new Date(Date.now() + 2000);
  fs.utimesSync(cfgPath, future, future);

  const gitB = (cwd, ...args) => execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();
  const callerB = { id: 'caller', cwd: rtB.worktrees.feature, background: false, metadata: {} };
  const { tools: toolsB } = await rtB.open(callerB);
  const reviewB = toolsB.find((tool) => tool.name === 'slice_review');
  rtB.ctx.paseo.workspaces = {
    open: async (directory) => ({
      id: 'ws-b3b', directory,
      agents: {
        create: async (req) => {
          const created = { ...req, id: 'rev-b3b', cwd: directory };
          await rtB.hooks['agent.create.after']({ agent: created });
          return created;
        },
      },
    }),
  };
  fs.appendFileSync(path.join(rtB.worktrees.feature, 'src/a.ts'), '// blocker 3b\n');
  gitB(rtB.worktrees.feature, 'commit', '-qam', 'feat: blocker 3b\n\nPipeline-Role: gaogong');
  cfgMod.markProviderUnhealthy('codex/gpt-5', { reason: '429 Too Many Requests', home: rtB.home });
  cfgMod.markProviderUnhealthy('antigravity/gemini-4-hydrogen', { reason: '503 Service Unavailable', home: rtB.home });

  const okRes = await reviewB.execute(reviewB.input.parse({ base: 'main' }), {
    ...rtB.ctx, agent: callerB, signal: new AbortController().signal,
  });
  assert.equal(okRes.isError, undefined, okRes.text);
  assert.equal(okRes.structuredContent.ok, true);
  assert.equal(okRes.structuredContent.provider, 'deepseek/r1');
});

test('write-mode sessions mentioning review words are not misclassified and review parent bypasses self-budget block', (t) => {
  assert.equal(
    guardsMod.recoverSessionIntent({ title: 'Wave 1: 两阶段审查、前馈 Linter 与 D5 埋点', modeId: 'full-access' }).access,
    'writer',
  );
  assert.equal(
    guardsMod.recoverSessionIntent({ title: 'Add audit log table', modeId: 'auto' }).access,
    'writer',
  );
  assert.equal(
    guardsMod.recoverSessionIntent({ title: '[Review] tier2 feat/x', modeId: 'full-access' }).access,
    'reviewer',
  );
  assert.equal(
    guardsMod.recoverSessionIntent({ title: '普通标题', role: 'anchasi', modeId: 'full-access' }).access,
    'reviewer',
  );
  assert.equal(
    guardsMod.recoverSessionIntent({ title: '审查 PR' }).access,
    'reviewer',
  );

  const { repo, home, worktrees } = makeRepoWithWorktrees(t, ['feat/parent-wake']);
  const wt = worktrees['feat/parent-wake'];
  const tip = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: wt, encoding: 'utf8' }).trim();
  const ledger = path.join(repo, '.git', 'paseo-reviews.jsonl');
  fs.writeFileSync(ledger, [
    JSON.stringify({ ts: 1, mode: 'tier2', verdict: 'BLOCKED', reviewer: 'r1', sha: '0'.repeat(40), branch: 'feat/parent-wake' }),
    JSON.stringify({ ts: 2, mode: 'tier2', verdict: 'BLOCKED', reviewer: 'r2', sha: '1'.repeat(40), branch: 'feat/parent-wake' }),
  ].join('\n') + '\n');

  const store = new stateMod.ControlStateStore(home);
  const now = Date.now();
  store.upsertReview({
    key: store.reviewKey(repo, 'feat/parent-wake', tip),
    repoRoot: repo,
    sourceWorktree: wt,
    reviewWorktree: wt,
    workspaceId: null,
    branch: 'feat/parent-wake',
    baseBranch: 'main',
    sha: tip,
    change: null,
    agentId: 'rev-1',
    parentAgentId: 'parent-1',
    providerPair: 'codex/gpt-5',
    status: 'completed',
    verdict: 'BLOCKED',
    round: 2,
    createdAt: now,
    updatedAt: now,
  });

  // Dispatching parent waking on its own branch must NOT self-block with review_budget_exceeded.
  assert.doesNotThrow(() =>
    guardsMod.checkAdmission(wt, { access: 'reviewer', isOrchestrator: false }, store, 'parent-1'),
  );
  // Actual reviewer on the exhausted branch MUST still be rejected.
  assert.throws(
    () => guardsMod.checkAdmission(wt, { access: 'reviewer', isOrchestrator: false }, store, 'rev-2'),
    (err) => err instanceof cfgMod.PolicyError && err.code === 'review_budget_exceeded',
  );
});
