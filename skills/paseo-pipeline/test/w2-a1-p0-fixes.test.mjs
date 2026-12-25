import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { checkContractStructure } from '../lib/openspec.mjs';
import { buildScorecard, summarizeUsageRows, renderScorecardMarkdown } from '../lib/scorecard.mjs';
import { prepareReviewSnapshot, recordReview } from '../lib/review-record.mjs';

const PIPELINE_DIR = path.resolve(import.meta.dirname, '..');
const PLUGIN_DIR = path.join(PIPELINE_DIR, 'plugin');
const TOOL_GUARD_HOOK = path.join(PIPELINE_DIR, 'hooks', 'tool-guard-hook.mjs');
const PRE_MERGE_GATE = path.join(PIPELINE_DIR, 'hooks', 'pre-merge-commit-gate.mjs');
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  PIPELINE_TELEMETRY: '0',
};

let outDir;
let cfgMod;
let stateMod;
let guardsMod;
let mtMod;
let wdMod;
let toolsMod;

before(() => {
  const req = createRequire(path.join(PLUGIN_DIR, 'package.json'));
  const ts = req('typescript');
  outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-w2a1-build-'));
  fs.symlinkSync(path.join(PLUGIN_DIR, 'node_modules'), path.join(outDir, 'node_modules'));
  fs.mkdirSync(path.join(outDir, 'server'));
  fs.copyFileSync(path.join(PLUGIN_DIR, 'server', 'roles.json'), path.join(outDir, 'server', 'roles.json'));
  fs.copyFileSync(path.join(PLUGIN_DIR, 'server', 'policy.json'), path.join(outDir, 'server', 'policy.json'));
  for (const name of ['config', 'state', 'guards', 'merge-train', 'scheduler', 'watchdog', 'tools']) {
    const src = fs.readFileSync(path.join(PLUGIN_DIR, 'server', `${name}.ts`), 'utf8');
    const out = ts.transpileModule(src, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    });
    fs.writeFileSync(path.join(outDir, 'server', `${name}.js`), out.outputText, 'utf8');
  }
  const load = createRequire(path.join(PLUGIN_DIR, 'package.json'));
  cfgMod = load(path.join(outDir, 'server', 'config.js'));
  stateMod = load(path.join(outDir, 'server', 'state.js'));
  guardsMod = load(path.join(outDir, 'server', 'guards.js'));
  mtMod = load(path.join(outDir, 'server', 'merge-train.js'));
  wdMod = load(path.join(outDir, 'server', 'watchdog.js'));
  toolsMod = load(path.join(outDir, 'server', 'tools.js'));
});

after(() => { if (outDir) fs.rmSync(outDir, { recursive: true, force: true }); });

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV }).trim();
}

function setupEnv(t, { withFeatureWt = true } = {}) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-w2a1-')));
  const home = path.join(tmp, 'home');
  const repo = path.join(tmp, 'app-main');
  const wt = path.join(tmp, 'app-main-wt-feat');
  const telFile = path.join(home, 'test-telemetry.jsonl');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({
    daemon: {
      agentProfiles: [
        { id: 'agent_profile_gongbu', provider: 'claude', model: 'flash', modeId: 'auto' },
        { id: 'agent_profile_ceshi', provider: 'claude', model: 'flash', modeId: 'auto' },
        { id: 'agent_profile_chanpin', provider: 'claude', model: 'flash', modeId: 'read-only' },
        { id: 'agent_profile_anchasi', provider: 'codex', model: 'gpt', modeId: 'full-access' },
      ],
    },
    plugins: { 'paseo-pipeline-control': { path: PLUGIN_DIR } },
  }));
  git(repo, 'init', '-b', 'main');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'test'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'a.mjs'), 'export const a = 1;\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'src', 'b.mjs'), 'export const b = 2;\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'src', 'c.mjs'), 'export const c = 3;\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'test', 'a.test.mjs'), 'export const ok = true;\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'handoff-progress.md'), '# Handoff\ninitial\n', 'utf8');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'init');
  if (withFeatureWt) {
    git(repo, 'worktree', 'add', '-q', '-b', 'feat/w2', wt, 'main');
  }
  const saved = {
    PASEO_HOME: process.env.PASEO_HOME,
    PIPELINE_CONTROL_STATE_FILE: process.env.PIPELINE_CONTROL_STATE_FILE,
    PIPELINE_PROVIDER_HEALTH_FILE: process.env.PIPELINE_PROVIDER_HEALTH_FILE,
    PIPELINE_TELEMETRY: process.env.PIPELINE_TELEMETRY,
    PIPELINE_TELEMETRY_FILE: process.env.PIPELINE_TELEMETRY_FILE,
    PIPELINE_HOME: process.env.PIPELINE_HOME,
    PIPELINE_RETAINED_SNAPSHOT_TTL_MS: process.env.PIPELINE_RETAINED_SNAPSHOT_TTL_MS,
  };
  process.env.PASEO_HOME = home;
  process.env.PIPELINE_CONTROL_STATE_FILE = path.join(home, 'pipeline-control-state.json');
  process.env.PIPELINE_PROVIDER_HEALTH_FILE = path.join(home, 'health.json');
  process.env.PIPELINE_TELEMETRY = '1';
  process.env.PIPELINE_TELEMETRY_FILE = telFile;
  process.env.PIPELINE_HOME = PIPELINE_DIR;
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  return { tmp, home, repo, wt, telFile };
}

function readTelemetry(telFile) {
  if (!fs.existsSync(telFile)) return [];
  return fs.readFileSync(telFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

function makeFakePaseo({ createIdPrefix = 'agent-', refreshImpl = null, sendImpl = null } = {}) {
  let seq = 0;
  const created = [];
  const sent = [];
  const archived = [];
  const paseo = {
    providers: { listAvailable: async () => ({ providers: [] }), listUsage: async () => ({ providers: [] }) },
    workspaces: {
      open: async (p) => ({
        id: `ws-${path.basename(p)}-${++seq}`,
        agents: {
          create: async (opts) => {
            const id = `${createIdPrefix}${++seq}`;
            created.push({ id, ...opts });
            return { id, workspaceId: `ws-${path.basename(p)}-${seq}` };
          },
        },
      }),
      ref: (id) => ({ archive: async () => { archived.push(id); } }),
    },
    agents: {
      ref: (id) => ({
        refresh: async () => (refreshImpl ? refreshImpl(id) : { agent: { id, status: 'idle', lastUsage: { inputTokens: 100, outputTokens: 20 } } }),
        send: async (msg, opts) => {
          sent.push({ id, msg, opts });
          if (sendImpl) return sendImpl(id, msg, opts);
        },
        timeline: { refetch: async () => ({ entries: [] }) },
      }),
    },
    _created: created,
    _sent: sent,
    _archived: archived,
  };
  return paseo;
}

test('SCEN-W2A1-01 (SCEN-GPS-02, SCEN-GPS-06): wave_dispatch allows chanpin on main, blocks writers on main, and rejects frozen OpenSpec change scope upfront', async (t) => {
  const { home, repo, wt } = setupEnv(t);
  const store = new stateMod.ControlStateStore(home);
  const tools = toolsMod.createPipelineTools(store, new mtMod.MergeTrain(store, { send: async () => {} }));
  const waveDispatch = tools.find((x) => x.name === 'wave_dispatch');
  const paseo = makeFakePaseo();
  const parentMain = { id: 'parent-main', cwd: repo, provider: 'claude/flash', metadata: {} };
  const parentWt = { id: 'parent-wt', cwd: wt, provider: 'claude/flash', metadata: {} };

  // Pure read-only chanpin single & batch succeed on main without writer slot or lease
  const reconOne = await waveDispatch.execute(
    waveDispatch.input.parse({ slug: 'recon-main', goal: 'inspect repo', role: 'chanpin', cwd: repo }),
    { agent: parentMain, paseo },
  );
  assert.equal(reconOne.isError, undefined);
  assert.equal(reconOne.structuredContent.role, 'chanpin');
  assert.equal(reconOne.structuredContent.access, 'reader');
  assert.equal(store.listLeases(repo, false).length, 0);

  const reconBatch = await waveDispatch.execute(
    waveDispatch.input.parse({
      cwd: repo,
      tasks: [
        { slug: 'r1', goal: 'check auth', role: 'chanpin' },
        { slug: 'r2', goal: 'check store', role: 'chanpin' },
      ],
    }),
    { agent: parentMain, paseo },
  );
  assert.equal(reconBatch.isError, undefined);
  assert.equal(reconBatch.structuredContent.dispatched.length, 2);

  // Writer task on main remains blocked
  const writerOnMain = await waveDispatch.execute(
    waveDispatch.input.parse({ slug: 'w-main', goal: 'edit a', scope: ['src/a.mjs'], cwd: repo }),
    { agent: parentMain, paseo },
  );
  assert.equal(writerOnMain.isError, true);
  assert.match(writerOnMain.text, /non-default feature branch/);

  // Mixed batch with writer task on main remains blocked
  const mixedOnMain = await waveDispatch.execute(
    waveDispatch.input.parse({
      cwd: repo,
      tasks: [
        { slug: 'r-ok', goal: 'read', role: 'chanpin' },
        { slug: 'w-bad', goal: 'write', scope: ['src/a.mjs'] },
      ],
    }),
    { agent: parentMain, paseo },
  );
  assert.equal(mixedOnMain.isError, true);

  // Frozen OpenSpec change directory rejected upfront with FROZEN_CONTRACT_IN_SCOPE
  const wtGitDir = path.resolve(wt, git(wt, 'rev-parse', '--git-dir'));
  fs.writeFileSync(path.join(wtGitDir, 'paseo-change-binding.json'), JSON.stringify({
    mode: 'openspec',
    change: 'my-chg',
    specHash: 'abc123',
    immutableTests: ['test/locked.test.mjs'],
  }));
  const frozenExact = await waveDispatch.execute(
    waveDispatch.input.parse({ slug: 'bad-spec', goal: 'edit spec', scope: ['openspec/changes/my-chg/tasks.md'], cwd: wt }),
    { agent: parentWt, paseo },
  );
  assert.equal(frozenExact.isError, true);
  assert.equal(frozenExact.structuredContent?.reasonCode, 'FROZEN_CONTRACT_IN_SCOPE');

  const frozenDir = await waveDispatch.execute(
    waveDispatch.input.parse({ slug: 'bad-spec-dir', goal: 'edit dir', scope: ['openspec/changes/my-chg'], cwd: wt }),
    { agent: parentWt, paseo },
  );
  assert.equal(frozenDir.isError, true);
  assert.equal(frozenDir.structuredContent?.reasonCode, 'FROZEN_CONTRACT_IN_SCOPE');
});

test('SCEN-W2A1-02: atomic wave_extend_lease, tracked scratch exemption in auditLeaseTurn, and active_child_lease_parent_write guard', async (t) => {
  const { home, wt } = setupEnv(t);
  const store = new stateMod.ControlStateStore(home);
  const tools = toolsMod.createPipelineTools(store, new mtMod.MergeTrain(store, { send: async () => {} }));
  const waveDispatch = tools.find((x) => x.name === 'wave_dispatch');
  const waveExtend = tools.find((x) => x.name === 'wave_extend_lease');
  assert.ok(waveExtend, 'wave_extend_lease tool must be registered');
  const paseo = makeFakePaseo({ createIdPrefix: 'child-' });
  const parent = { id: 'parent-1', cwd: wt, provider: 'claude/flash', metadata: {} };

  const wtGitDir = path.resolve(wt, git(wt, 'rev-parse', '--git-dir'));
  fs.writeFileSync(path.join(wtGitDir, 'paseo-change-binding.json'), JSON.stringify({
    mode: 'openspec',
    change: 'chg-ext',
    specHash: 'def456',
    immutableTests: ['test/locked.test.mjs'],
  }));

  const dispA = await waveDispatch.execute(
    waveDispatch.input.parse({ slug: 'lease-a', goal: 'edit a', scope: ['src/a.mjs'], cwd: wt }),
    { agent: parent, paseo },
  );
  assert.equal(dispA.isError, undefined);
  const childAId = dispA.structuredContent.agentId;
  const dispB = await waveDispatch.execute(
    waveDispatch.input.parse({ slug: 'lease-b', goal: 'edit b', scope: ['src/b.mjs'], cwd: wt }),
    { agent: parent, paseo },
  );
  assert.equal(dispB.isError, undefined);
  store.upsertAgent({
    agentId: childAId,
    parentAgentId: parent.id,
    workspaceId: 'ws-1',
    cwd: wt,
    repoRoot: path.dirname(wt) + '/app-main',
    wtRoot: wt,
    branch: 'feat/w2',
    role: 'gongbu',
    access: 'writer',
    isOrchestrator: false,
    managed: true,
    providerPair: 'claude/flash',
    title: '[Lease] gongbu lease-a',
    sliceKey: null,
    writeScope: ['src/a.mjs'],
    startedAt: Date.now(),
    lastActivityAt: Date.now(),
    inTurn: true,
    stallHandled: false,
  });

  // Reject overlap with active sibling
  const overlapRes = await waveExtend.execute(
    waveExtend.input.parse({ slug: 'lease-a', addScope: ['src/b.mjs'], cwd: wt }),
    { agent: parent, paseo },
  );
  assert.equal(overlapRes.isError, true);
  assert.equal(overlapRes.structuredContent?.stage, 'lease-overlap');

  // Reject frozen contract dir & immutable test
  const frozenRes = await waveExtend.execute(
    waveExtend.input.parse({ agentId: childAId, addScope: ['openspec/changes/chg-ext/tasks.md'], cwd: wt }),
    { agent: parent, paseo },
  );
  assert.equal(frozenRes.isError, true);
  assert.equal(frozenRes.structuredContent?.reasonCode, 'FROZEN_CONTRACT_IN_SCOPE');

  const immRes = await waveExtend.execute(
    waveExtend.input.parse({ agentId: childAId, addScope: ['test/locked.test.mjs'], cwd: wt }),
    { agent: parent, paseo },
  );
  assert.equal(immRes.isError, true);
  assert.equal(immRes.structuredContent?.reasonCode, 'IMMUTABLE_TEST_IN_SCOPE');

  // Valid extension atomically updates store lease, guard file, and tracked writeScope
  const extOk = await waveExtend.execute(
    waveExtend.input.parse({ agentId: childAId, addScope: ['src/c.mjs'], cwd: wt }),
    { agent: parent, paseo },
  );
  assert.equal(extOk.isError, undefined);
  assert.deepEqual(extOk.structuredContent.scopes, ['src/a.mjs', 'src/c.mjs']);
  const leaseAfter = store.findLeaseByAgent(childAId);
  assert.deepEqual(leaseAfter.scopes, ['src/a.mjs', 'src/c.mjs']);
  const guardAfter = JSON.parse(fs.readFileSync(extOk.structuredContent.guardPath, 'utf8'));
  assert.deepEqual(guardAfter.scopes, ['src/a.mjs', 'src/c.mjs']);
  assert.equal(guardAfter.change, 'chg-ext');
  assert.equal(guardAfter.role, 'gongbu');
  assert.equal(guardAfter.sharedWorktree, true);
  assert.deepEqual(guardAfter.immutablePaths, ['test/locked.test.mjs']);
  assert.deepEqual(store.getAgent(childAId).writeScope, ['src/a.mjs', 'src/c.mjs']);

  // tool-guard-hook denies unleased parent Edit to source file, permits handoff-progress.md, permits leased child
  const runHook = (filePath, extraEnv = {}) => spawnSync(process.execPath, [TOOL_GUARD_HOOK], {
    input: JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: filePath }, cwd: wt }),
    encoding: 'utf8',
    env: { ...process.env, PASEO_HOME: home, PIPELINE_CONTROL_STATE_FILE: path.join(home, 'pipeline-control-state.json'), PIPELINE_TELEMETRY: '0', ...extraEnv },
  });

  const parentDeny = runHook(path.join(wt, 'src', 'a.mjs'), { PASEO_AGENT_ID: 'parent-1' });
  assert.equal(parentDeny.status, 0);
  const parentDenyOut = JSON.parse(parentDeny.stdout);
  assert.equal(parentDenyOut.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(parentDenyOut.hookSpecificOutput.permissionDecisionReason, /active_child_lease|Active child file-lease/);

  const scratchAllow = runHook(path.join(wt, 'handoff-progress.md'), { PASEO_AGENT_ID: 'parent-1' });
  assert.equal(scratchAllow.status, 0);
  assert.equal(scratchAllow.stdout.trim(), '');

  const childAllow = runHook(path.join(wt, 'src', 'c.mjs'), { PASEO_AGENT_ID: childAId });
  assert.equal(childAllow.status, 0);
  assert.equal(childAllow.stdout.trim(), '');

  // Modify extended scope + TRACKED handoff-progress.md; auditLeaseTurn must report completed (0 false violations)
  assert.equal(cfgMod.isEphemeralScratchPath('handoff-progress.md'), true);
  assert.equal(cfgMod.isEphemeralScratchPath('nested/.DS_Store'), true);
  fs.writeFileSync(path.join(wt, 'src', 'c.mjs'), 'export const c = 30;\n', 'utf8');
  fs.writeFileSync(path.join(wt, 'handoff-progress.md'), '# Handoff\nupdated tracked scratch\n', 'utf8');
  await wdMod.auditLeaseTurn(store.findLeaseByAgent(childAId), { kind: 'completed' }, paseo, store);
  const doneLease = store.findLeaseByAgent(childAId);
  assert.equal(doneLease.status, 'completed');
  assert.deepEqual(doneLease.escapedFiles, []);
});

test('SCEN-W2A1-03: pre-merge-commit-gate blocks raw git merge when bound OpenSpec change is still unarchived', (t) => {
  const { repo, wt } = setupEnv(t);
  const changeDir = path.join(wt, 'openspec', 'changes', 'open-chg');
  fs.mkdirSync(path.join(changeDir, 'specs', 'demo'), { recursive: true });
  fs.writeFileSync(path.join(changeDir, 'tasks.md'), '- [x] 1.1 T-01 done\n', 'utf8');
  fs.writeFileSync(path.join(wt, 'src', 'a.mjs'), 'export const a = 2;\n', 'utf8');
  git(wt, 'add', '.');
  git(wt, 'commit', '-m', 'feat: unarchived openspec');
  const tipSha = git(wt, 'rev-parse', 'HEAD');
  const treeSha = git(wt, 'rev-parse', 'HEAD^{tree}');
  const wtGitDir = path.resolve(wt, git(wt, 'rev-parse', '--git-dir'));
  fs.writeFileSync(path.join(wtGitDir, 'paseo-change-binding.json'), JSON.stringify({ mode: 'openspec', change: 'open-chg' }));
  fs.writeFileSync(path.join(wtGitDir, 'paseo-tier2-verify.json'), JSON.stringify({ tip: tipSha, treeSha, allVerifyPassed: true, closureRequested: true, closureOk: true }));
  fs.writeFileSync(path.join(repo, '.git', 'paseo-reviews.jsonl'), `${JSON.stringify({ ts: Date.now(), mode: 'tier2', branch: 'feat/w2', verdict: 'PASS', reviewer: 'codex', sha: tipSha })}\n`);

  // Simulate git merge --no-ff --no-commit state on main
  const mainGitDir = path.resolve(repo, git(repo, 'rev-parse', '--git-dir'));
  fs.writeFileSync(path.join(mainGitDir, 'MERGE_HEAD'), `${tipSha}\n`);
  const msgFile = path.join(mainGitDir, 'MERGE_MSG');
  fs.writeFileSync(msgFile, "Merge branch 'feat/w2'\n");

  const blocked = spawnSync(process.execPath, [PRE_MERGE_GATE, msgFile, 'merge'], {
    cwd: repo,
    encoding: 'utf8',
    env: { ...process.env, PIPELINE_TELEMETRY: '0' },
  });
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /still unarchived/);
  assert.match(blocked.stderr, /tier2-ship/);

  // Override permits emergency raw merge
  const override = spawnSync(process.execPath, [PRE_MERGE_GATE, msgFile, 'merge'], {
    cwd: repo,
    encoding: 'utf8',
    env: { ...process.env, PIPELINE_TELEMETRY: '0', PIPELINE_ALLOW_RAW_MAIN_MERGE: '1' },
  });
  assert.equal(override.status, 0);

  // Once archived in targetSha, raw merge gate allows it
  const archDir = path.join(wt, 'openspec', 'changes', 'archive', '2026-12-25-open-chg');
  fs.mkdirSync(path.dirname(archDir), { recursive: true });
  fs.renameSync(changeDir, archDir);
  git(wt, 'add', '-A');
  git(wt, 'commit', '-m', 'chore(openspec): archive open-chg');
  const archSha = git(wt, 'rev-parse', 'HEAD');
  const archTree = git(wt, 'rev-parse', 'HEAD^{tree}');
  fs.writeFileSync(path.join(wtGitDir, 'paseo-tier2-verify.json'), JSON.stringify({ tip: archSha, treeSha: archTree, allVerifyPassed: true, closureRequested: true, closureOk: true }));
  fs.appendFileSync(path.join(repo, '.git', 'paseo-reviews.jsonl'), `${JSON.stringify({ ts: Date.now() + 10, mode: 'tier2', branch: 'feat/w2', verdict: 'PASS', reviewer: 'codex', sha: archSha })}\n`);
  fs.writeFileSync(path.join(mainGitDir, 'MERGE_HEAD'), `${archSha}\n`);

  const allowed = spawnSync(process.execPath, [PRE_MERGE_GATE, msgFile, 'merge'], {
    cwd: repo,
    encoding: 'utf8',
    env: { ...process.env, PIPELINE_TELEMETRY: '0' },
  });
  assert.equal(allowed.status, 0, allowed.stderr);
});

test('SCEN-W2A1-04 (SCEN-ISGP-01, SCEN-ISGP-06, SCEN-ISGP-07): wave_status hints on PASS/BLOCKED and checkContractStructure emitSizeTelemetry gate', async (t) => {
  const { home, repo, wt, telFile } = setupEnv(t);
  const store = new stateMod.ControlStateStore(home);
  const tools = toolsMod.createPipelineTools(store, new mtMod.MergeTrain(store, { send: async () => {} }));
  const waveStatus = tools.find((x) => x.name === 'wave_status');
  const headSha = git(wt, 'rev-parse', 'HEAD');

  // Final PASS attaches ready_for_delivery_confirmation + proofOfWorkCommand
  const passKey = store.reviewKey(repo, 'feat/w2', headSha);
  store.upsertReview({
    key: passKey, repoRoot: repo, sourceWorktree: wt, reviewWorktree: wt, workspaceId: null,
    branch: 'feat/w2', baseBranch: 'main', sha: headSha, change: null, agentId: 'rev-pass',
    parentAgentId: 'parent-1', providerPair: 'codex/gpt', status: 'completed', verdict: 'PASS',
    incremental: false,
    result: { report: 'PASS', budgetExhausted: false, hardCapReached: false, converging: false, completedAt: Date.now() },
    createdAt: Date.now(), updatedAt: Date.now(),
  });
  const passRes = await waveStatus.execute(
    waveStatus.input.parse({ consumeReviewAgentId: 'rev-pass' }),
    { agent: { id: 'parent-1', cwd: wt } },
  );
  assert.equal(passRes.structuredContent.ok, true);
  assert.equal(passRes.structuredContent.nextAction, 'ready_for_delivery_confirmation');
  assert.match(passRes.structuredContent.proofOfWorkCommand, /proof-of-work main/);

  // Non-exhausted BLOCKED attaches incrementalVerifyHint
  const blkKey = store.reviewKey(repo, 'feat/w2', 'deadbeef');
  store.upsertReview({
    key: blkKey, repoRoot: repo, sourceWorktree: wt, reviewWorktree: wt, workspaceId: null,
    branch: 'feat/w2', baseBranch: 'main', sha: headSha, change: null, agentId: 'rev-blk',
    parentAgentId: 'parent-1', providerPair: 'codex/gpt', status: 'completed', verdict: 'BLOCKED',
    incremental: false,
    result: { report: 'BLOCKED', budgetExhausted: false, hardCapReached: false, converging: false, completedAt: Date.now() },
    createdAt: Date.now(), updatedAt: Date.now(),
  });
  const blkRes = await waveStatus.execute(
    waveStatus.input.parse({ consumeReviewAgentId: 'rev-blk' }),
    { agent: { id: 'parent-1', cwd: wt } },
  );
  assert.equal(blkRes.structuredContent.ok, true);
  assert.match(blkRes.structuredContent.incrementalVerifyHint, /--incremental/);

  // checkContractStructure suppresses sizing telemetry unless emitSizeTelemetry === true
  const chgDir = path.join(wt, 'openspec', 'changes', 'wide-chg');
  fs.mkdirSync(path.join(chgDir, 'specs', 'demo'), { recursive: true });
  fs.writeFileSync(path.join(chgDir, 'specs', 'demo', 'spec.md'), '#### Scenario: SCEN-WD-01 ok\n- **WHEN** run\n- **THEN** ok\n');
  fs.writeFileSync(path.join(chgDir, 'tasks.md'), [
    '# Tasks',
    '- [ ] 1.1 T-01 wide',
    '  - Write scope: src/1.mjs, src/2.mjs, src/3.mjs, src/4.mjs, src/5.mjs, src/6.mjs',
    '  - Scenarios: SCEN-WD-01',
  ].join('\n'));
  const silentRes = checkContractStructure({ dir: chgDir, repoRoot: wt });
  assert.ok(silentRes.advisories.some((a) => a.startsWith('ADVISORY_TASK_WIDE')));
  assert.equal(readTelemetry(telFile).filter((r) => r.event === 'contract_scope_override').length, 0);

  const emitRes = checkContractStructure({ dir: chgDir, repoRoot: wt, emitSizeTelemetry: true });
  assert.ok(emitRes.advisories.some((a) => a.startsWith('ADVISORY_TASK_WIDE')));
  assert.equal(readTelemetry(telFile).filter((r) => r.event === 'contract_scope_override').length, 1);
});

test('SCEN-W2A1-05 (SCEN-HSP-01, SCEN-HSP-02): scorecard repo filter, agentId cost dedup with PARTIAL status, waveDispatch dedup, and branch delegation rate', (t) => {
  const { tmp, repo } = setupEnv(t, { withFeatureWt: false });
  const now = Date.now();
  const telFile = path.join(tmp, 'sc.jsonl');
  const rows = [
    // Other repo row (excluded by --repo)
    { ts: now - 1000, event: 'spec_amended', repo: 'other-service' },
    // Same agentId across two branches: cumulative USD cost MUST NOT double-count
    { ts: now - 5000, event: 'change_turn_audit', repo: 'app-main', branch: 'feat/x', agentId: 'shared-agent', sourceFilesAhead: 5, delegated: true, usage: { totalCostUsd: 1.5, contextPct: 22 } },
    { ts: now - 4000, event: 'change_turn_audit', repo: 'app-main', branch: 'feat/y', agentId: 'shared-agent', sourceFilesAhead: 2, delegated: false, usage: { totalCostUsd: 2.0, contextPct: 35 } },
    // Non-USD provider sample -> PARTIAL status
    { ts: now - 3500, event: 'review_completed', repo: 'app-main', branch: 'feat/x', agentId: 'codex-rev', usage: { inputTokens: 500, contextPct: 18 } },
    // Branch feat/x second turn (non-delegated) still counts as delegated at branch level
    { ts: now - 3000, event: 'change_turn_audit', repo: 'app-main', branch: 'feat/x', agentId: 'other-agent', sourceFilesAhead: 5, delegated: false },
    // Branch feat/z large & non-delegated
    { ts: now - 2500, event: 'change_turn_audit', repo: 'app-main', branch: 'feat/z', agentId: 'solo-agent', sourceFilesAhead: 6, delegated: false },
    // Paired queued enqueue + admission rows MUST count as 1 queuedDag dispatch, not 2
    { ts: now - 2000, event: 'wave_dispatch', repo: 'app-main', dispatchMode: 'queued_dag' },
    { ts: now - 1900, event: 'tool_guard', repo: 'app-main', action: 'allow', reasonCode: 'same_worktree_lease_admitted', dispatchMode: 'queued_dag' },
    { ts: now - 1800, event: 'tool_guard', repo: 'app-main', action: 'allow', reasonCode: 'same_worktree_lease_admitted', dispatchMode: 'direct_lease' },
    { ts: now - 1700, event: 'wave_dispatch', repo: 'app-main', dispatchMode: 'parallel_reader' },
  ];
  fs.writeFileSync(telFile, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');

  const d5Only = summarizeUsageRows(rows.filter((r) => r.repo === 'app-main'));
  assert.equal(d5Only.totalCostUsd, 2);
  assert.equal(d5Only.usageSamples, 2);
  assert.equal(d5Only.usageSamplesWithoutCost, 1);
  assert.equal(d5Only.tokenCostStatus, 'PARTIAL (some providers omit USD)');

  const sc = buildScorecard({ repo, telemetryFile: telFile, days: 7, now });
  assert.equal(sc.repoFilter, repo);
  assert.equal(sc.d1.specAmended, 0);
  assert.equal(sc.telemetry.filteredOtherRepoRows, 1);
  assert.equal(sc.d5.totalCostUsd, 2);
  assert.equal(sc.d5.tokenCostStatus, 'PARTIAL (some providers omit USD)');
  assert.deepEqual(sc.d2.waveDispatch, { total: 3, directLease: 1, queuedDag: 1, queuedEnqueued: 1, parallelReader: 1 });
  assert.equal(sc.d2.changeTurnAudit.uniqueBranches, 3);
  assert.equal(sc.d2.changeTurnAudit.delegatedBranches, 1);
  assert.equal(sc.d2.changeTurnAudit.largeUniqueBranches, 2);
  assert.equal(sc.d2.changeTurnAudit.largeDelegatedBranches, 1);
  assert.equal(sc.d2.changeTurnAudit.branchDelegationRate, 33.3);
  assert.equal(sc.d2.changeTurnAudit.largeBranchDelegationRate, 50);
  assert.match(renderScorecardMarkdown(sc), /branches=33\.3%\/50\.0%/);

  // Linked worktree passed as --repo must resolve primary repo basename so plugin telemetry (without cwd) is NOT dropped
  const linkedWt = path.join(tmp, 'app-main-wt-scorecard');
  git(repo, 'worktree', 'add', '-q', '-b', 'feat/sc-wt', linkedWt, 'main');
  const scFromWt = buildScorecard({ repo: linkedWt, telemetryFile: telFile, days: 7, now });
  assert.equal(scFromWt.repoFilter, repo);
  assert.equal(scFromWt.telemetry.filteredOtherRepoRows, 1);
  assert.equal(scFromWt.telemetry.cleanRows, 9);
  assert.equal(scFromWt.d2.changeTurnAudit.largeBranchDelegationRate, 50);
  assert.equal(scFromWt.d5.totalCostUsd, 2);
});

test('SCEN-W2A1-06 (SCEN-HH-05, SCEN-HH-06, SCEN-HH-15): guards.ts skips duplicate same_worktree_lease_admitted telemetry for managed wave_dispatch agents', (t) => {
  const { home, repo, wt, telFile } = setupEnv(t);
  const store = new stateMod.ControlStateStore(home);
  store.upsertAgent({
    agentId: 'existing-worker',
    parentAgentId: 'parent-1',
    workspaceId: 'ws-1',
    cwd: wt,
    repoRoot: repo,
    wtRoot: wt,
    branch: 'feat/w2',
    role: 'gongbu',
    access: 'writer',
    isOrchestrator: false,
    managed: true,
    providerPair: 'claude/flash',
    title: '[Lease] gongbu a',
    sliceKey: null,
    writeScope: ['src/a.mjs'],
    startedAt: Date.now(),
    lastActivityAt: Date.now(),
    inTurn: true,
    stallHandled: false,
  });

  // Managed wave_dispatch admission: guards.ts skips duplicate telemetry
  guardsMod.checkAdmission(wt, {
    access: 'writer',
    isOrchestrator: false,
    managed: true,
    role: 'gongbu',
    via: 'wave_dispatch',
    parentAgentId: 'parent-1',
    writeScope: ['src/b.mjs'],
  }, store);
  assert.equal(readTelemetry(telFile).filter((r) => r.reasonCode === 'same_worktree_lease_admitted').length, 0);

  // Unmanaged direct admission still logs once
  guardsMod.checkAdmission(wt, {
    access: 'writer',
    isOrchestrator: false,
    managed: false,
    role: 'gongbu',
    writeScope: ['src/c.mjs'],
  }, store);
  assert.equal(readTelemetry(telFile).filter((r) => r.reasonCode === 'same_worktree_lease_admitted').length, 1);
});

test('SCEN-W2A1-07 (SCEN-W1-01): parseReviewFindingsText handles Two-Stage Review headings without splitting sub-bullets', () => {
  const twoStageReport = [
    'BLOCKED',
    "Advisory evidence for the human's merge decision, not an autonomous loop; an unresolved BLOCKED verdict requires explicit human acceptance or fix before merge.",
    'Counts: P0=0 P1=2 P2=1',
    '## Stage 1: Spec & Contract Compliance',
    '- T-01: MET',
    '### Stage 2: Engineering Quality & 4 Safety Baselines',
    '#### Finding 1 (P1)',
    '- 触发：当 `wave_dispatch` 在 `main` 上执行只读调研时',
    '- 根因：`skills/paseo-pipeline/plugin/server/tools.ts:429` 提前检查默认分支',
    '- 错误结果：返回错误拒绝 `chanpin` 任务',
    '- 验证：执行测试复现失败',
    '- **Finding 2 [P1]**: Missing guard on parent edit in `skills/paseo-pipeline/hooks/tool-guard-hook.mjs:268`',
    '  - Trigger: parent calls Edit during child lease',
    '  - Impact: concurrent worktree corruption',
    '#### P1: Ordinary severity heading in `skills/paseo-pipeline/plugin/server/watchdog.ts:311`',
    'Location: `skills/paseo-pipeline/plugin/server/watchdog.ts:311`',
    '- Trigger: reviewer returns `#### P1: ...`',
    '- Root cause: regex group mismatch',
    '- Wrong outcome: crashes `finishReview`',
    '- Verification: reproduced TypeError',
    '**P2 — Minor wording nit in `skills/paseo-pipeline/SKILL.md:50`**',
    '1. [P2] Clarify hint text at `skills/paseo-pipeline/plugin/server/guards.ts:500`',
  ].join('\n');

  const findings = wdMod.parseReviewFindingsText(twoStageReport);
  assert.equal(findings.length, 5, `unexpected findings: ${JSON.stringify(findings)}`);
  assert.equal(findings[0].severity, 'P1');
  assert.equal(findings[0].location, 'skills/paseo-pipeline/plugin/server/tools.ts:429');
  assert.equal(findings[1].severity, 'P1');
  assert.equal(findings[1].location, 'skills/paseo-pipeline/hooks/tool-guard-hook.mjs:268');
  assert.equal(findings[2].severity, 'P1');
  assert.equal(findings[2].location, 'skills/paseo-pipeline/plugin/server/watchdog.ts:311');
  assert.equal(findings[3].severity, 'P2');
  assert.equal(findings[3].location, 'skills/paseo-pipeline/SKILL.md:50');
  assert.equal(findings[4].severity, 'P2');
  assert.equal(findings[4].location, 'skills/paseo-pipeline/plugin/server/guards.ts:500');
  // Sub-bullets must NOT be split into standalone empty-location findings
  assert.equal(findings.some((f) => /^(?:触发|根因|错误结果|验证|Trigger|Root cause|Wrong outcome|Verification|Impact)/.test(f.summary)), false);
});

test('SCEN-W2A1-08: R2 budgetExhausted retains snapshot for R3 extraRound, R3 hardCapReached releases, TTL reaper cleans stale snapshots, and warmFallbackReason logs', async (t) => {
  const { home, repo, wt, telFile } = setupEnv(t);
  const commit = (msg, val) => {
    fs.writeFileSync(path.join(wt, 'src', 'a.mjs'), `export const a = ${val};\n`, 'utf8');
    git(wt, 'add', 'src/a.mjs');
    git(wt, 'commit', '-m', msg);
    return git(wt, 'rev-parse', 'HEAD');
  };

  // R1 BLOCKED (P0=1) -> retained
  const s1 = commit('r1', 10);
  const snap1 = prepareReviewSnapshot(wt, s1);
  const r1 = recordReview({ cwd: snap1, mode: 'tier2', verdict: 'BLOCKED', reviewer: 'codex-1', sha: s1, counts: { p0: 1, p1: 0, p2: 0 } });
  assert.equal(r1.snapshotRetained, true);
  assert.equal(r1.snapshotReleased, false);
  assert.equal(fs.existsSync(snap1), true);

  // R2 non-converging BLOCKED (P0=1, budgetExhausted=true, hardCapReached=false) -> STILL retained for R3 extraRound!
  const s2 = commit('r2', 20);
  const snap2 = prepareReviewSnapshot(wt, s2);
  const r2 = recordReview({ cwd: snap2, mode: 'tier2', verdict: 'BLOCKED', reviewer: 'codex-2', sha: s2, counts: { p0: 1, p1: 0, p2: 0 } });
  assert.equal(r2.budgetExhausted, true);
  assert.equal(r2.hardCapReached, false);
  assert.equal(r2.snapshotRetained, true);
  assert.equal(r2.snapshotReleased, false);
  assert.equal(fs.existsSync(snap2), true);

  // R3 user-authorized extraRound BLOCKED (hardCapReached=true) -> RELEASED!
  const s3 = commit('r3', 30);
  const snap3 = prepareReviewSnapshot(wt, s3, { extraRound: true });
  const r3 = recordReview({ cwd: snap3, mode: 'tier2', verdict: 'BLOCKED', reviewer: 'codex-3', sha: s3, extraRound: true, counts: { p0: 0, p1: 1, p2: 0 } });
  assert.equal(r3.hardCapReached, true);
  assert.equal(r3.snapshotReleased, true);
  assert.equal(fs.existsSync(snap3), false);

  // TTL reaper MUST NOT archive/remove a snapshot shared by a newer running warm-reused review,
  // and MUST reap it once no active/fresh review references that worktree/workspace.
  const store = new stateMod.ControlStateStore(home);
  const oldRevKey = store.reviewKey(repo, 'feat/w2', s1);
  const activeRevKey = store.reviewKey(repo, 'feat/w2', s2);
  store.upsertReview({
    key: oldRevKey, repoRoot: repo, sourceWorktree: wt, reviewWorktree: snap1, workspaceId: 'ws-stale',
    branch: 'feat/w2', baseBranch: 'main', sha: s1, change: null, agentId: 'codex-1', parentAgentId: 'parent-1',
    providerPair: 'codex/gpt', status: 'completed', verdict: 'BLOCKED',
    createdAt: Date.now() - 10_000, updatedAt: Date.now() - 10_000,
  });
  store.upsertReview({
    key: activeRevKey, repoRoot: repo, sourceWorktree: wt, reviewWorktree: snap1, workspaceId: 'ws-stale',
    branch: 'feat/w2', baseBranch: 'main', sha: s2, change: null, agentId: 'codex-1', parentAgentId: 'parent-1',
    providerPair: 'codex/gpt', status: 'running',
    createdAt: Date.now(), updatedAt: Date.now(),
  });
  process.env.PIPELINE_RETAINED_SNAPSHOT_TTL_MS = '50';
  const paseo = makeFakePaseo();
  const skippedReap = await wdMod.reapExpiredRetainedSnapshots(store, paseo, Date.now());
  assert.equal(skippedReap, 0);
  assert.equal(fs.existsSync(snap1), true);
  assert.equal(paseo._archived.includes('ws-stale'), false);

  // Once the newer review finishes and also expires past TTL, the shared snapshot is safely reaped.
  store.updateReview(activeRevKey, { status: 'completed', verdict: 'PASS' });
  const reaped = await wdMod.reapExpiredRetainedSnapshots(store, paseo, Date.now() + 1_000);
  assert.equal(reaped, 1);
  assert.equal(fs.existsSync(snap1), false);
  assert.ok(paseo._archived.includes('ws-stale'));

  // Warm-reuse fallback logs warmFallbackReason into slice_review telemetry
  const repoFb = path.join(path.dirname(repo), 'fb-repo');
  const wtFb = path.join(path.dirname(repo), 'fb-repo-wt');
  fs.mkdirSync(repoFb, { recursive: true });
  git(repoFb, 'init', '-b', 'main');
  fs.mkdirSync(path.join(repoFb, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repoFb, 'src', 'x.mjs'), 'export const x = 1;\n');
  git(repoFb, 'add', '.');
  git(repoFb, 'commit', '-m', 'init');
  git(repoFb, 'worktree', 'add', '-q', '-b', 'feat/fb', wtFb, 'main');
  fs.writeFileSync(path.join(wtFb, 'src', 'x.mjs'), 'export const x = 2;\n');
  git(wtFb, 'add', '.');
  git(wtFb, 'commit', '-m', 'r1');
  const fbS1 = git(wtFb, 'rev-parse', 'HEAD');
  const fbSnap = prepareReviewSnapshot(wtFb, fbS1);
  recordReview({ cwd: fbSnap, mode: 'tier2', verdict: 'BLOCKED', reviewer: 'warm-rev-1', sha: fbS1, counts: { p0: 0, p1: 1, p2: 0 } });
  fs.writeFileSync(path.join(wtFb, 'src', 'x.mjs'), 'export const x = 3;\n');
  git(wtFb, 'add', '.');
  git(wtFb, 'commit', '-m', 'r2');
  const fbS2 = git(wtFb, 'rev-parse', 'HEAD');
  store.upsertReview({
    key: store.reviewKey(repoFb, 'feat/fb', fbS1), repoRoot: repoFb, sourceWorktree: wtFb, reviewWorktree: fbSnap, workspaceId: 'ws-warm',
    branch: 'feat/fb', baseBranch: 'main', sha: fbS1, change: null, agentId: 'warm-rev-1', parentAgentId: 'parent-fb',
    providerPair: 'codex/gpt', status: 'completed', verdict: 'BLOCKED',
    createdAt: Date.now(), updatedAt: Date.now(),
  });
  const fbPaseo = makeFakePaseo({
    createIdPrefix: 'cold-',
    sendImpl: async () => { throw new Error('warm session disconnected'); },
  });
  const tools = toolsMod.createPipelineTools(store, new mtMod.MergeTrain(store, { send: async () => {} }));
  const sliceReview = tools.find((x) => x.name === 'slice_review');
  const revRes = await sliceReview.execute(
    sliceReview.input.parse({ cwd: wtFb, base: 'main', sha: fbS2 }),
    { agent: { id: 'parent-fb', cwd: wtFb, provider: 'claude/flash', metadata: {} }, paseo: fbPaseo },
  );
  assert.equal(revRes.isError, undefined, revRes.text);
  assert.equal(revRes.structuredContent.reviewerReused, false);
  assert.match(revRes.structuredContent.warmFallbackReason, /warm session disconnected/);
  const srEvent = readTelemetry(telFile).filter((r) => r.event === 'slice_review').at(-1);
  assert.match(srEvent.warmFallbackReason, /warm session disconnected/);

  // Clean up remaining retained snap2 worktree
  if (fs.existsSync(snap2)) git(repo, 'worktree', 'remove', '--force', snap2);
});
