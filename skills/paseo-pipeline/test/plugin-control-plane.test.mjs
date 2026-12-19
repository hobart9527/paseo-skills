import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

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
let watchdogMod;

before(() => {
  const req = createRequire(path.join(PLUGIN_DIR, 'package.json'));
  const ts = req('typescript');
  outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-plugin-build-'));
  fs.symlinkSync(path.join(PLUGIN_DIR, 'node_modules'), path.join(outDir, 'node_modules'));
  for (const name of ['config', 'state', 'guards', 'merge-train', 'watchdog']) {
    const src = fs.readFileSync(path.join(PLUGIN_DIR, 'server', `${name}.ts`), 'utf8');
    const out = ts.transpileModule(src, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    });
    fs.writeFileSync(path.join(outDir, `${name}.js`), out.outputText, 'utf8');
  }
  const load = createRequire(path.join(PLUGIN_DIR, 'package.json'));
  cfgMod = load(path.join(outDir, 'config.js'));
  stateMod = load(path.join(outDir, 'state.js'));
  guardsMod = load(path.join(outDir, 'guards.js'));
  watchdogMod = load(path.join(outDir, 'watchdog.js'));
});

after(() => {
  if (outDir) fs.rmSync(outDir, { recursive: true, force: true });
});

function makeRepoWithWorktrees(t, branches = ['slice/s1', 'slice/s2', 'slice/s3']) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plg-wt-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repo = path.join(tmp, 'repo');
  const home = path.join(tmp, 'paseo');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(repo, 'src/a.ts'), 'export const a = 1;\n');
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
