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
  for (const name of ['index.server', ...['config', 'state', 'guards', 'merge-train', 'watchdog', 'tools'].map(n => `server/${n}`)]) {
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
  mergeTrainMod = load(path.join(outDir, 'server', 'merge-train.js'));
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

test('registered dispatch and land tools run real CLI, refuse overrides and default branch', async t => {
  const { open, ctx, repo, worktrees, hooks } = runtime(t);
  const agent = { id: 'caller', cwd: worktrees.feature };
  const { tools } = await open(agent);
  const dispatch = tools.find(tool => tool.name === 'slice_dispatch');
  const land = tools.find(tool => tool.name === 'slice_land');
  const call = (tool, input) => tool.execute(tool.input.parse(input), { ...ctx, agent, signal: new AbortController().signal });
  const input = { slug: 'real', goal: 'update a', scope: ['src/a.ts'], contractNone: 'mechanical update', autoLand: false };
  assert.equal(land.input.safeParse({ branch: 'slice/real', skipScopeAudit: true }).success, false);
  assert.equal(dispatch.input.safeParse({ ...input, cleanup: true }).success, false);
  let worker;
  ctx.paseo.workspaces = { open: async directory => ({ id: 'ws', directory, agents: {
    create: async req => (worker = { ...req, cwd: directory, id: 'worker' }),
  } }) };
  ctx.paseo.agents.create = async () => assert.fail('unbound create can inherit parent workspace');
  const result = await call(dispatch, input);
  assert.equal(result.structuredContent.ok, true, result.text);
  assert.equal(result.structuredContent.autoLand, false);
  assert.equal(worker.cwd, result.structuredContent.worktree);
  assert.match(worker.prompt, /src\/a.ts/);
  const branch = result.structuredContent.branch;
  const git = (...args) => execFileSync('git', args, { cwd: worker.cwd, env: GIT_ENV, encoding: 'utf8' }).trim();
  const main = git('rev-parse', 'main');
  fs.appendFileSync(path.join(worker.cwd, 'src/a.ts'), '// test\n');
  git('commit', '-qam', 'test: update a');
  await hooks['agent.turn.after']({ agent: worker, outcome: { kind: 'completed' } });
  const blocked = await call(land, { branch, base: 'main' });
  assert.equal(blocked.isError, true);
  assert.equal(git('rev-parse', 'main'), main);
  const result2 = await call(land, { branch, verify: ['node --test'], noArchive: true });
  assert.equal(result2.isError, false, JSON.stringify(result2.structuredContent));
  assert.equal(git('rev-parse', 'feature'), git('rev-parse', branch));
  assert.ok(fs.existsSync(worker.cwd));
  assert.ok(fs.existsSync(repo));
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

test('SCEN-SDD-08: slice_dispatch forwards contractNone and wave_status reports boundChange', async t => {
  const { open, ctx, worktrees } = runtime(t);
  const caller = { id: 'caller', cwd: worktrees.feature };
  const { tools } = await open(caller);
  const dispatch = tools.find(tool => tool.name === 'slice_dispatch');
  const wave = tools.find(tool => tool.name === 'wave_status');
  const call = (tool, input) => tool.execute(tool.input.parse(input), { ...ctx, agent: caller, signal: new AbortController().signal });

  assert.equal(dispatch.input.safeParse({ slug: 'x', goal: 'y', scope: ['src/a.ts'], contractNone: '' }).success, false);
  ctx.paseo.workspaces = { open: async directory => ({ id: 'ws-cn', directory, agents: {
    create: async req => ({ ...req, cwd: directory, id: 'worker-cn' }),
  } }) };

  const dispatched = await call(dispatch, {
    slug: 'cn', goal: 'mechanical rename', scope: ['src/a.ts'], contractNone: 'mechanical rename', cwd: worktrees.feature,
  });
  assert.equal(dispatched.structuredContent.ok, true, dispatched.text);

  fs.mkdirSync(path.join(worktrees.feature, 'openspec/changes/demo-sdd'), { recursive: true });
  fs.writeFileSync(path.join(worktrees.feature, 'openspec/changes/demo-sdd/.openspec.yaml'), 'schema: paseo-tier2\ncreated: 2026-12-20\n');
  const bind = spawnSync('node', [path.join(SKILL_ROOT, 'pipeline-run.mjs'), 'bind-change', 'demo-sdd', '--json'], {
    cwd: worktrees.feature, encoding: 'utf8', env: { ...GIT_ENV, ...process.env },
  });
  assert.equal(bind.status, 0, bind.stderr + bind.stdout);

  const status = await call(wave, { cwd: worktrees.feature });
  assert.deepEqual(status.structuredContent.boundChange, { mode: 'openspec', change: 'demo-sdd', reason: '' });
  assert.match(status.text, /boundChange=demo-sdd/);
});

test('SCEN-SDD-08: silent empty exit fails slice, cools provider 5m, and notifies parent with fallback', async (t) => {
  const { home, repo, worktrees } = makeRepoWithWorktrees(t, ['slice/empty']);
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

  const store = new stateMod.ControlStateStore(home);
  const sliceKey = store.sliceKey(repo, 'slice/empty');
  const now = Date.now();
  store.upsertSlice({
    key: sliceKey, slug: 'empty', repoRoot: repo, branch: 'slice/empty', baseBranch: 'main',
    worktree: worktrees['slice/empty'], workspaceId: 'ws-e', role: 'gongbu', scopes: ['src/a.ts'], readScopes: [],
    agentId: 'worker-e', parentAgentId: 'parent-1', status: 'running', autoLand: false, verify: [],
    createdAt: now, updatedAt: now,
  });
  store.upsertAgent({
    agentId: 'worker-e', parentAgentId: 'parent-1', workspaceId: 'ws-e', cwd: worktrees['slice/empty'],
    repoRoot: repo, wtRoot: worktrees['slice/empty'], branch: 'slice/empty', role: 'gongbu', access: 'writer',
    isOrchestrator: false, providerPair: 'claude/flash', title: '[Slice] gongbu empty', sliceKey,
    startedAt: now, lastActivityAt: now, inTurn: true, stallHandled: false,
  });

  const sent = [];
  const refIds = [];
  const timelineCalls = [];
  const ref = {
    refresh: async () => ({ agent: { status: 'idle' } }),
    send: async (msg, opts) => sent.push({ msg, opts }),
    timeline: { refetch: async (opts) => { timelineCalls.push(opts); return { entries: [] }; } },
  };
  const fakePaseo = { agents: { ref: id => { refIds.push(id); return ref; } } };
  let enqueued = 0;
  await watchdogMod.handleTurnAfter(
    { agent: { id: 'worker-e', parentAgentId: 'parent-1', provider: 'claude/flash', cwd: worktrees['slice/empty'], metadata: {} }, outcome: { kind: 'completed' } },
    fakePaseo, store, { enqueue: () => { enqueued += 1; } },
  );

  assert.equal(enqueued, 0);
  assert.deepEqual(timelineCalls, [{ direction: 'tail', limit: 20 }]);
  const health = cfgMod.readProviderHealth(home);
  assert.equal(health['claude/flash'].reason, 'silent_empty_exit');
  const remaining = health['claude/flash'].cooldownUntil - Date.now();
  assert.ok(remaining > 4 * 60_000 && remaining <= 5 * 60_000 + 2_000, `cooldown remaining ${remaining}`);
  assert.equal(store.getSlice(sliceKey).status, 'failed');
  assert.equal(store.getSlice(sliceKey).lastError, 'silent_empty_exit');
  assert.ok(refIds.includes('parent-1'));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].opts.activeTurnBehavior, 'queue');
  assert.match(sent[0].msg, /exited silently/);
  assert.match(sent[0].msg, /claude\/opus/);
});

test('SCEN-SDD-08: completed non-autoLand slice wakes parent with completion summary', async (t) => {
  const { home, repo, worktrees } = makeRepoWithWorktrees(t, ['slice/done']);
  const wt = worktrees['slice/done'];
  fs.appendFileSync(path.join(wt, 'src/a.ts'), '// done\n');
  execFileSync('git', ['commit', '-qam', 'feat: done'], { cwd: wt, env: GIT_ENV });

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

  const store = new stateMod.ControlStateStore(home);
  const sliceKey = store.sliceKey(repo, 'slice/done');
  const now = Date.now();
  store.upsertSlice({
    key: sliceKey, slug: 'done', repoRoot: repo, branch: 'slice/done', baseBranch: 'main',
    worktree: wt, workspaceId: 'ws-d', role: 'gongbu', scopes: ['src/a.ts'], readScopes: [],
    agentId: 'worker-d', parentAgentId: 'parent-2', status: 'running', autoLand: false, verify: [],
    createdAt: now, updatedAt: now,
  });
  store.upsertAgent({
    agentId: 'worker-d', parentAgentId: 'parent-2', workspaceId: 'ws-d', cwd: wt,
    repoRoot: repo, wtRoot: wt, branch: 'slice/done', role: 'gongbu', access: 'writer',
    isOrchestrator: false, providerPair: 'claude/flash', title: '[Slice] gongbu done', sliceKey,
    startedAt: now, lastActivityAt: now, inTurn: true, stallHandled: false,
  });

  const sent = [];
  const ref = {
    refresh: async () => ({ agent: { status: 'idle' } }),
    send: async (msg, opts) => sent.push({ msg, opts }),
    timeline: { refetch: async () => ({ entries: [] }) },
  };
  await watchdogMod.handleTurnAfter(
    { agent: { id: 'worker-d', parentAgentId: 'parent-2', provider: 'claude/flash', cwd: wt, metadata: {} }, outcome: { kind: 'completed' } },
    { agents: { ref: () => ref } },
    store,
    { enqueue: () => assert.fail('non-autoLand slice must not enqueue') },
  );

  assert.equal(store.getSlice(sliceKey).status, 'ready_to_land');
  assert.equal(fs.existsSync(healthFile), false);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].opts.activeTurnBehavior, 'queue');
  assert.match(sent[0].msg, /slice\/done/);
  assert.match(sent[0].msg, /1 commit\(s\) ahead of `main`/);
  assert.match(sent[0].msg, /slice_land/);
});

test('SCEN-SDD-08 regression: silent empty exit scopes to current turn and ignores prior turn history', async (t) => {
  const { home, repo, worktrees } = makeRepoWithWorktrees(t, ['slice/empty-turn2']);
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

  const store = new stateMod.ControlStateStore(home);
  const sliceKey = store.sliceKey(repo, 'slice/empty-turn2');
  const turn2Start = Date.now();
  store.upsertSlice({
    key: sliceKey, slug: 'empty-turn2', repoRoot: repo, branch: 'slice/empty-turn2', baseBranch: 'main',
    worktree: worktrees['slice/empty-turn2'], workspaceId: 'ws-e2', role: 'gongbu', scopes: ['src/a.ts'], readScopes: [],
    agentId: 'worker-e2', parentAgentId: 'parent-1', status: 'running', autoLand: false, verify: [],
    createdAt: turn2Start - 60_000, updatedAt: turn2Start,
  });
  store.upsertAgent({
    agentId: 'worker-e2', parentAgentId: 'parent-1', workspaceId: 'ws-e2', cwd: worktrees['slice/empty-turn2'],
    repoRoot: repo, wtRoot: worktrees['slice/empty-turn2'], branch: 'slice/empty-turn2', role: 'gongbu', access: 'writer',
    isOrchestrator: false, providerPair: 'claude/flash', title: '[Slice] gongbu empty-turn2', sliceKey,
    startedAt: turn2Start - 60_000, lastActivityAt: turn2Start, inTurn: true, stallHandled: false,
  });

  const sent = [];
  const ref = {
    refresh: async () => ({ agent: { status: 'idle' } }),
    send: async (msg, opts) => sent.push({ msg, opts }),
    timeline: {
      refetch: async () => ({
        entries: [
          { timestamp: new Date(turn2Start - 30_000).toISOString(), item: { type: 'tool_call', name: 'Read' } },
          { timestamp: new Date(turn2Start - 20_000).toISOString(), item: { type: 'assistant_message', text: 'earlier turn output' } },
          { timestamp: new Date(turn2Start + 100).toISOString(), item: { type: 'user_message', text: 'retry now' } },
          { timestamp: new Date(turn2Start + 500).toISOString(), item: { type: 'assistant_message', text: '   ' } },
        ],
      }),
    },
  };
  await watchdogMod.handleTurnAfter(
    { agent: { id: 'worker-e2', parentAgentId: 'parent-1', provider: 'claude/flash', cwd: worktrees['slice/empty-turn2'], metadata: {} }, outcome: { kind: 'completed' } },
    { agents: { ref: () => ref } },
    store,
    { enqueue: () => assert.fail('silent empty exit must not enqueue') },
  );

  assert.equal(store.getSlice(sliceKey).status, 'failed');
  assert.equal(store.getSlice(sliceKey).lastError, 'silent_empty_exit');
  assert.ok(fs.existsSync(healthFile));
  assert.equal(sent.length, 1);
  assert.match(sent[0].msg, /exited silently/);

  // Current-turn tool_call carrying agentMessage (not an inbound paseo-agent-message: delivery) must count as tool activity
  const sliceKey2 = store.sliceKey(repo, 'slice/non-empty-msg-tool');
  store.upsertSlice({
    key: sliceKey2, slug: 'non-empty-msg-tool', repoRoot: repo, branch: 'slice/non-empty-msg-tool', baseBranch: 'main',
    worktree: worktrees['slice/empty-turn2'], workspaceId: 'ws-e3', role: 'gongbu', scopes: ['src/a.ts'], readScopes: [],
    agentId: 'worker-e3', parentAgentId: 'parent-1', status: 'running', autoLand: false, verify: [],
    createdAt: turn2Start, updatedAt: turn2Start,
  });
  store.upsertAgent({
    agentId: 'worker-e3', parentAgentId: 'parent-1', workspaceId: 'ws-e3', cwd: worktrees['slice/empty-turn2'],
    repoRoot: repo, wtRoot: worktrees['slice/empty-turn2'], branch: 'slice/non-empty-msg-tool', role: 'gongbu', access: 'writer',
    isOrchestrator: false, providerPair: 'claude/flash', title: '[Slice] gongbu non-empty-msg-tool', sliceKey: sliceKey2,
    startedAt: turn2Start, lastActivityAt: turn2Start, inTurn: true, stallHandled: false,
  });
  const sent2 = [];
  const ref2 = {
    refresh: async () => ({ agent: { status: 'idle' } }),
    send: async (msg, opts) => sent2.push({ msg, opts }),
    timeline: {
      refetch: async () => ({
        entries: [
          { timestamp: new Date(turn2Start + 100).toISOString(), item: { type: 'tool_call', callId: 'call_123', name: 'send_agent_prompt', agentMessage: { event: 'sent' } } },
          { timestamp: new Date(turn2Start + 500).toISOString(), item: { type: 'assistant_message', text: '' } },
        ],
      }),
    },
  };
  await watchdogMod.handleTurnAfter(
    { agent: { id: 'worker-e3', parentAgentId: 'parent-1', provider: 'claude/flash', cwd: worktrees['slice/empty-turn2'], metadata: {} }, outcome: { kind: 'completed' } },
    { agents: { ref: () => ref2 } },
    store,
    { enqueue: () => assert.fail('non-autoLand slice must not enqueue') },
  );
  assert.equal(store.getSlice(sliceKey2).status, 'ready_to_land');
  assert.equal(sent2.length, 1);
  assert.match(sent2[0].msg, /completed turn/);
});

test('slice_dispatch defaults autoLand to true on linked feature worktree and honors explicit opt-out', async (t) => {
  const { open, ctx, worktrees, state } = runtime(t);
  const caller = { id: 'caller', cwd: worktrees.feature };
  const { tools } = await open(caller);
  const dispatch = tools.find(tool => tool.name === 'slice_dispatch');
  const call = (tool, input) => tool.execute(tool.input.parse(input), { ...ctx, agent: caller, signal: new AbortController().signal });
  let idx = 0;
  ctx.paseo.workspaces = { open: async directory => ({ id: `ws-auto-${++idx}`, directory, agents: {
    create: async req => ({ ...req, cwd: directory, id: `worker-auto-${idx}` }),
  } }) };

  const defRes = await call(dispatch, { slug: 'auto-def', goal: 'default autoLand', scope: ['src/a.ts'], contractNone: 'mechanical' });
  assert.equal(defRes.isError, undefined, defRes.text);
  assert.equal(defRes.structuredContent.autoLand, true);
  assert.match(defRes.text, /\[auto-land enabled\]/);
  const defKey = Object.keys(state().slices).find(k => k.endsWith('::slice/auto-def'));
  assert.equal(state().slices[defKey].autoLand, true);

  const optOutRes = await call(dispatch, { slug: 'auto-off', goal: 'opt out autoLand', scope: ['src/b.ts'], contractNone: 'mechanical', autoLand: false });
  assert.equal(optOutRes.isError, undefined, optOutRes.text);
  assert.equal(optOutRes.structuredContent.autoLand, false);
  assert.doesNotMatch(optOutRes.text, /\[auto-land enabled\]/);
  const offKey = Object.keys(state().slices).find(k => k.endsWith('::slice/auto-off'));
  assert.equal(state().slices[offKey].autoLand, false);
});

test('checkOrphanSlices nudges idle parent once after threshold, skips running parent, and never double-nudges', async (t) => {
  const { home, repo, worktrees } = makeRepoWithWorktrees(t, ['slice/orphan-idle', 'slice/orphan-busy', 'slice/orphan-fresh', 'slice/orphan-merged', 'slice/orphan-race']);
  for (const name of ['slice/orphan-idle', 'slice/orphan-busy', 'slice/orphan-fresh', 'slice/orphan-race']) {
    const wt = worktrees[name];
    fs.appendFileSync(path.join(wt, 'src/a.ts'), `// ${name}\n`);
    execFileSync('git', ['commit', '-qam', `feat: ${name}`], { cwd: wt, env: GIT_ENV });
  }
  const prev = {
    PASEO_HOME: process.env.PASEO_HOME,
    PIPELINE_CONTROL_STATE_FILE: process.env.PIPELINE_CONTROL_STATE_FILE,
    PIPELINE_TELEMETRY: process.env.PIPELINE_TELEMETRY,
  };
  Object.assign(process.env, {
    PASEO_HOME: home,
    PIPELINE_CONTROL_STATE_FILE: path.join(home, 'state.json'),
    PIPELINE_TELEMETRY: 'off',
  });
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });

  const store = new stateMod.ControlStateStore(home);
  const now = Date.now();
  const base = {
    repoRoot: repo, baseBranch: 'main', workspaceId: 'ws', role: 'gongbu',
    scopes: ['src/a.ts'], readScopes: [], agentId: 'w', status: 'ready_to_land',
    autoLand: false, verify: [], createdAt: now - 200_000,
  };
  const idleKey = store.sliceKey(repo, 'slice/orphan-idle');
  const busyKey = store.sliceKey(repo, 'slice/orphan-busy');
  const freshKey = store.sliceKey(repo, 'slice/orphan-fresh');
  const goneKey = store.sliceKey(repo, 'slice/orphan-gone');
  const mergedKey = store.sliceKey(repo, 'slice/orphan-merged');
  const raceKey = store.sliceKey(repo, 'slice/orphan-race');
  store.upsertSlice({ ...base, key: idleKey, slug: 'orphan-idle', branch: 'slice/orphan-idle', worktree: worktrees['slice/orphan-idle'], parentAgentId: 'p-idle', updatedAt: now - 120_000 });
  store.upsertSlice({ ...base, key: busyKey, slug: 'orphan-busy', branch: 'slice/orphan-busy', worktree: worktrees['slice/orphan-busy'], parentAgentId: 'p-busy', updatedAt: now - 120_000 });
  store.upsertSlice({ ...base, key: freshKey, slug: 'orphan-fresh', branch: 'slice/orphan-fresh', worktree: worktrees['slice/orphan-fresh'], parentAgentId: 'p-idle', updatedAt: now - 10_000 });
  store.upsertSlice({ ...base, key: goneKey, slug: 'orphan-gone', branch: 'slice/orphan-gone', worktree: path.join(home, 'removed-worktree'), parentAgentId: 'p-idle', updatedAt: now - 120_000 });
  store.upsertSlice({ ...base, key: mergedKey, slug: 'orphan-merged', branch: 'slice/orphan-merged', worktree: worktrees['slice/orphan-merged'], parentAgentId: 'p-idle', updatedAt: now - 120_000 });
  store.upsertSlice({ ...base, key: raceKey, slug: 'orphan-race', branch: 'slice/orphan-race', worktree: worktrees['slice/orphan-race'], parentAgentId: 'p-race', updatedAt: now - 120_000 });

  const sent = [];
  const fakePaseo = {
    agents: {
      ref: (id) => ({
        refresh: async () => {
          if (id === 'p-race') {
            store.updateSlice(raceKey, { status: 'landed' });
            return { agent: { status: 'idle' } };
          }
          return { agent: { status: id === 'p-idle' ? 'idle' : 'running' } };
        },
        send: async (msg, opts) => { sent.push({ id, msg, opts }); },
      }),
    },
  };

  await watchdogMod.checkOrphanSlices(store, fakePaseo, { idleThresholdMs: 90_000 });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].id, 'p-idle');
  assert.equal(sent[0].opts.activeTurnBehavior, 'queue');
  assert.match(sent[0].msg, /slice\/orphan-idle/);
  assert.match(sent[0].msg, /ready_to_land/);
  assert.ok(store.getSlice(idleKey).nudgeSentAt);
  assert.equal(store.getSlice(busyKey).nudgeSentAt ?? null, null);
  assert.equal(store.getSlice(freshKey).nudgeSentAt ?? null, null);
  assert.equal(store.getSlice(goneKey).status, 'landed');
  assert.equal(store.getSlice(mergedKey).status, 'landed');
  assert.equal(store.getSlice(raceKey).nudgeSentAt ?? null, null);

  // Calling again must not double-nudge
  await watchdogMod.checkOrphanSlices(store, fakePaseo, { idleThresholdMs: 90_000 });
  assert.equal(sent.length, 1);
});

test('computeWaveNextCue reports ready tasks, closure task, and all-checked cue from bound OpenSpec', async (t) => {
  const { repo, worktrees } = makeRepoWithWorktrees(t, ['feat/cue']);
  const wt = worktrees['feat/cue'];
  const changeDir = path.join(wt, 'openspec/changes/demo-cue');
  fs.mkdirSync(changeDir, { recursive: true });
  fs.writeFileSync(path.join(changeDir, '.openspec.yaml'), 'schema: paseo-tier2\ncreated: 2026-12-20\n');
  const bind = spawnSync('node', [path.join(SKILL_ROOT, 'pipeline-run.mjs'), 'bind-change', 'demo-cue', '--json'], {
    cwd: wt, encoding: 'utf8', env: { ...GIT_ENV, ...process.env },
  });
  assert.equal(bind.status, 0, bind.stderr + bind.stdout);

  const tasksPath = path.join(changeDir, 'tasks.md');
  fs.writeFileSync(tasksPath, `# Tier 2 Tasks
- [x] 1.1 T-01 Wave 0
  - Depends on: none
- [ ] 1.2 T-02 Ready A
  - Depends on: T-01
- [ ] 1.3 T-03 Ready B
  - Depends on: T-01
- [ ] 2.1 T-04 Feature-level closure and independent review
  - Depends on: T-02, T-03
`);
  const cue1 = await mergeTrainMod.computeWaveNextCue(repo, 'feat/cue');
  assert.match(cue1, /Next ready tasks: T-02, T-03/);

  fs.writeFileSync(tasksPath, fs.readFileSync(tasksPath, 'utf8').replace('- [ ] 1.2 T-02', '- [x] 1.2 T-02').replace('- [ ] 1.3 T-03', '- [x] 1.3 T-03'));
  const cue2 = await mergeTrainMod.computeWaveNextCue(repo, 'feat/cue');
  assert.match(cue2, /Next: T-04 \(closure\)/);

  fs.writeFileSync(tasksPath, fs.readFileSync(tasksPath, 'utf8').replace('- [ ] 2.1 T-04', '- [x] 2.1 T-04'));
  const cue3 = await mergeTrainMod.computeWaveNextCue(repo, 'feat/cue');
  assert.match(cue3, /All tasks checked/);
});
