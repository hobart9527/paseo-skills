import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { patchChangeState, readChangeState, CHANGE_STATE_FILE, LEGACY_STATE_FILES } from '../lib/change-state.mjs';
import { loadRepoMap } from '../lib/code-context.mjs';

const SKILL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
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

let outDir;
let cfgMod;
let stateMod;
let guardsMod;
let toolsMod;

before(() => {
  const req = createRequire(path.join(PLUGIN_DIR, 'package.json'));
  const ts = req('typescript');
  outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-w2a2-build-'));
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
  cfgMod = load(path.join(outDir, 'server', 'config.js'));
  stateMod = load(path.join(outDir, 'server', 'state.js'));
  guardsMod = load(path.join(outDir, 'server', 'guards.js'));
  toolsMod = load(path.join(outDir, 'server', 'tools.js'));
});

after(() => { if (outDir) fs.rmSync(outDir, { recursive: true, force: true }); });

function git(cwd, args) {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();
}

function makeTempRepo(t, prefix = 'paseo-w2a2-') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'repo');
  const home = path.join(dir, 'home');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'app.mjs'), 'export const answer = () => 42;\n');
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'demo', scripts: { test: 'node -e "process.exit(0)"' } }));
  git(repo, ['init', '-b', 'main']);
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'init']);
  return { dir, repo, home };
}

function runCli(cwd, args, env = {}) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd, env: { ...GIT_ENV, ...env }, encoding: 'utf8' });
}

test('SCEN-W2A2-01: only 5 Golden Path tools exposed and legacy slices stripped on save', (t) => {
  const { home } = makeTempRepo(t);
  const stateFile = path.join(home, 'pipeline-control-state.json');
  fs.writeFileSync(stateFile, JSON.stringify({
    version: 1,
    agents: {},
    slices: { 'repo::slice/old': { key: 'repo::slice/old', status: 'running' } },
    reviews: {},
    leases: {},
    continuations: {},
    queue: {},
  }));
  const prevStateFile = process.env.PIPELINE_CONTROL_STATE_FILE;
  process.env.PIPELINE_CONTROL_STATE_FILE = stateFile;
  t.after(() => { if (prevStateFile === undefined) delete process.env.PIPELINE_CONTROL_STATE_FILE; else process.env.PIPELINE_CONTROL_STATE_FILE = prevStateFile; });

  const store = new stateMod.ControlStateStore(home);
  const tools = toolsMod.createPipelineTools(store);
  assert.deepEqual(tools.map((x) => x.name), ['change_start', 'wave_dispatch', 'wave_extend_lease', 'slice_review', 'wave_status']);
  assert.equal(fs.existsSync(path.join(SKILL_ROOT, 'lib', 'slice-dispatch.mjs')), false);
  assert.equal(fs.existsSync(path.join(PLUGIN_DIR, 'server', 'merge-train.ts')), false);
  assert.equal(typeof store.upsertSlice, 'undefined');
  assert.equal(typeof store.listSlices, 'undefined');

  const persisted = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(Object.hasOwn(persisted, 'slices'), false);
});

test('SCEN-W2A2-02: unified paseo-change-state.json round-trips all 4 fields with transparent legacy fallback', (t) => {
  const { repo, home } = makeTempRepo(t);
  const wt = path.join(path.dirname(repo), 'repo-wt-state');
  git(repo, ['worktree', 'add', '-q', '-b', 'feat/state', wt, 'main']);
  const gitDir = path.resolve(wt, git(wt, ['rev-parse', '--git-dir']));
  const tip = git(wt, ['rev-parse', 'HEAD']);

  // Seed legacy individual files first and verify fallback in both CLI & plugin config helpers.
  fs.writeFileSync(path.join(gitDir, LEGACY_STATE_FILES.binding), JSON.stringify({ mode: 'none', reason: 'legacy lite' }));
  fs.writeFileSync(path.join(gitDir, LEGACY_STATE_FILES.verify), JSON.stringify({ tip, allVerifyPassed: true, closureRequested: true, closureOk: true }));
  fs.writeFileSync(path.join(gitDir, LEGACY_STATE_FILES.verifyIncremental), JSON.stringify({ tip, allVerifyPassed: true }));
  fs.writeFileSync(path.join(gitDir, LEGACY_STATE_FILES.risk), JSON.stringify({ tip, reviewRequired: false, classes: [] }));

  assert.equal(cfgMod.readBoundChange(gitDir).mode, 'none');
  assert.equal(cfgMod.readVerifyReceipt(gitDir).tip, tip);
  assert.equal(cfgMod.readIncrementalVerifyReceipt(gitDir).tip, tip);
  assert.equal(cfgMod.readRiskState(gitDir).tip, tip);
  assert.equal(readChangeState(gitDir).binding.reason, 'legacy lite');

  // Writing via CLI (bind-change, risk-scan, tier2-verify) converges into paseo-change-state.json and deletes legacy files.
  assert.equal(runCli(wt, ['bind-change', '--none', 'unified lite', '--cwd', wt], { PASEO_HOME: home }).status, 0);
  assert.equal(fs.existsSync(path.join(gitDir, LEGACY_STATE_FILES.binding)), false);
  assert.equal(runCli(wt, ['risk-scan', 'main', '--cwd', wt], { PASEO_HOME: home }).status, 0);
  assert.equal(fs.existsSync(path.join(gitDir, LEGACY_STATE_FILES.risk)), false);

  fs.mkdirSync(path.join(wt, 'test'), { recursive: true });
  fs.writeFileSync(path.join(wt, 'test', 'smoke.test.mjs'), 'import test from "node:test"; import assert from "node:assert/strict"; test("smoke", () => assert.equal(1, 1));\n');
  git(wt, ['add', '.']);
  git(wt, ['commit', '-m', 'add smoke test']);
  const tip2 = git(wt, ['rev-parse', 'HEAD']);
  const verifyRes = runCli(wt, ['tier2-verify', 'main', '--verify', 'node --test test/smoke.test.mjs', '--cwd', wt, '--json'], { PASEO_HOME: home });
  assert.equal(verifyRes.status, 0, verifyRes.stderr + verifyRes.stdout);
  assert.equal(fs.existsSync(path.join(gitDir, LEGACY_STATE_FILES.verify)), false);
  const incRes = runCli(wt, ['tier2-verify', 'main', '--incremental', '--no-cache', '--verify', 'node --test test/smoke.test.mjs', '--cwd', wt, '--json'], { PASEO_HOME: home });
  assert.equal(incRes.status, 0, incRes.stderr + incRes.stdout);
  assert.equal(fs.existsSync(path.join(gitDir, LEGACY_STATE_FILES.verifyIncremental)), false);

  const unified = JSON.parse(fs.readFileSync(path.join(gitDir, CHANGE_STATE_FILE), 'utf8'));
  assert.equal(unified.version, 1);
  assert.equal(unified.binding.reason, 'unified lite');
  assert.equal(unified.verify.tip, tip2);
  assert.equal(unified.verifyIncremental.tip, tip2);
  assert.equal(unified.risk.tip, tip);

  assert.equal(cfgMod.readBoundChange(gitDir).reason, 'unified lite');
  assert.equal(cfgMod.readVerifyReceipt(gitDir).allVerifyPassed, true);
  assert.equal(cfgMod.readIncrementalVerifyReceipt(gitDir).allVerifyPassed, true);
  assert.equal(cfgMod.readRiskState(gitDir).reviewRequired, false);

  const powRes = runCli(wt, ['proof-of-work', 'main', '--cwd', wt, '--json'], { PASEO_HOME: home });
  assert.equal(powRes.status, 0, powRes.stderr);
  const pow = JSON.parse(powRes.stdout);
  assert.equal(pow.verify.main.status, 'MATCH');
  assert.equal(pow.verify.incremental.status, 'MATCH');
});

test('SCEN-W2A2-02 (concurrency): overlapping patchChangeState child processes do not lose unrelated updates', async (t) => {
  const { repo } = makeTempRepo(t);
  const gitDir = path.join(repo, '.git');
  const modUrl = new URL('../lib/change-state.mjs', import.meta.url).href;
  const runWriter = (key, count) => new Promise((resolve, reject) => {
    const code = `import { patchChangeState } from ${JSON.stringify(modUrl)}; for (let i = 0; i < ${count}; i += 1) patchChangeState(${JSON.stringify(gitDir)}, { ${key}: { seq: i, tip: 'abc' } });`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: 'inherit' });
    child.on('exit', (status) => (status === 0 ? resolve() : reject(new Error(`${key} exited ${status}`))));
  });
  await Promise.all([
    runWriter('binding', 25),
    runWriter('verify', 25),
    runWriter('verifyIncremental', 25),
    runWriter('risk', 25),
  ]);
  const finalState = JSON.parse(fs.readFileSync(path.join(gitDir, CHANGE_STATE_FILE), 'utf8'));
  assert.equal(finalState.binding?.seq, 24);
  assert.equal(finalState.verify?.seq, 24);
  assert.equal(finalState.verifyIncremental?.seq, 24);
  assert.equal(finalState.risk?.seq, 24);
  assert.equal(fs.existsSync(path.join(gitDir, `${CHANGE_STATE_FILE}.lock`)), false);
});

test('SCEN-W2A2-03: ControlStateStore prunes 6h completed records, 24h continuations, and clears findingsReportSummary on terminal consume', async (t) => {
  const { repo, home } = makeTempRepo(t);
  const stateFile = path.join(home, 'pipeline-control-state.json');
  const prev = process.env.PIPELINE_CONTROL_STATE_FILE;
  process.env.PIPELINE_CONTROL_STATE_FILE = stateFile;
  t.after(() => { if (prev === undefined) delete process.env.PIPELINE_CONTROL_STATE_FILE; else process.env.PIPELINE_CONTROL_STATE_FILE = prev; });

  const now = Date.now();
  const sevenHoursAgo = now - 7 * 60 * 60_000;
  const twentyFiveHoursAgo = now - 25 * 60 * 60_000;
  const tip = git(repo, ['rev-parse', 'HEAD']);
  const featWt = path.join(path.dirname(repo), 'repo-wt-rev');
  git(repo, ['worktree', 'add', '-q', '-b', 'feat/rev', featWt, 'main']);

  fs.writeFileSync(stateFile, JSON.stringify({
    version: 1,
    agents: {},
    reviews: {
      oldDone: { key: 'oldDone', repoRoot: repo, sourceWorktree: featWt, reviewWorktree: featWt, workspaceId: null, branch: 'feat/rev', baseBranch: 'main', sha: '111', change: null, agentId: 'a1', parentAgentId: 'p1', providerPair: 'codex/gpt', status: 'completed', verdict: 'PASS', createdAt: sevenHoursAgo, updatedAt: sevenHoursAgo },
      freshPass: { key: 'freshPass', repoRoot: repo, sourceWorktree: featWt, reviewWorktree: featWt, workspaceId: null, branch: 'feat/rev', baseBranch: 'main', sha: tip, change: null, agentId: 'rev-pass', parentAgentId: 'parent-1', providerPair: 'codex/gpt', status: 'completed', verdict: 'PASS', findingsReportSummary: 'OLD BLOB', result: { report: 'PASS', budgetExhausted: false, hardCapReached: false, converging: false, completedAt: now }, createdAt: now, updatedAt: now },
      freshBlocked: { key: 'freshBlocked', repoRoot: repo, sourceWorktree: featWt, reviewWorktree: featWt, workspaceId: null, branch: 'feat/rev', baseBranch: 'main', sha: tip, change: null, agentId: 'rev-blk', parentAgentId: 'parent-1', providerPair: 'codex/gpt', status: 'completed', verdict: 'BLOCKED', findingsReportSummary: 'KEEP ME', result: { report: 'BLOCKED', budgetExhausted: false, hardCapReached: false, converging: false, completedAt: now }, createdAt: now, updatedAt: now },
    },
    leases: {
      oldLease: { key: 'oldLease', slug: 'old', repoRoot: repo, worktree: featWt, gitDir: '', branch: 'feat/rev', role: 'gongbu', agentId: 'la', parentAgentId: 'p1', scopes: ['src/app.mjs'], baselineHashes: {}, baselineDirty: [], status: 'completed', createdAt: sevenHoursAgo, updatedAt: sevenHoursAgo },
    },
    queue: {
      oldQ: { key: 'oldQ', slug: 'oldq', repoRoot: repo, worktree: featWt, gitDir: '', branch: 'feat/rev', role: 'gongbu', goal: 'g', scopes: ['src/app.mjs'], parentAgentId: 'p1', status: 'completed', enqueuedAt: sevenHoursAgo, updatedAt: sevenHoursAgo },
    },
    continuations: {
      [`${repo}::feat/old`]: { branch: 'feat/old', count: 1, lastSha: 'abc', updatedAt: twentyFiveHoursAgo },
      [`${repo}::feat/fresh`]: { branch: 'feat/fresh', count: 1, lastSha: tip, updatedAt: now },
    },
  }));

  const store = new stateMod.ControlStateStore(home);
  assert.equal(store.getReview('oldDone'), null);
  assert.equal(store.getLease('oldLease'), null);
  assert.equal(store.listQueuedTasks(featWt, true).length, 0);
  assert.equal(store.getContinuation(`${repo}::feat/old`), null);
  assert.ok(store.getContinuation(`${repo}::feat/fresh`));

  const waveStatus = toolsMod.createPipelineTools(store).find((x) => x.name === 'wave_status');
  const consumedPass = await waveStatus.execute({ consumeReviewAgentId: 'rev-pass' }, { agent: { id: 'parent-1', cwd: featWt } });
  assert.equal(consumedPass.structuredContent.ok, true);
  assert.equal(store.getReview('freshPass').findingsReportSummary, undefined);

  const consumedBlk = await waveStatus.execute({ consumeReviewAgentId: 'rev-blk' }, { agent: { id: 'parent-1', cwd: featWt } });
  assert.equal(consumedBlk.structuredContent.ok, true);
  assert.equal(store.getReview('freshBlocked').findingsReportSummary, 'KEEP ME');
});

test('SCEN-W2A2-04: write-mode antigravity/gemini-helium session is NOT misclassified as chanpin reader', (t) => {
  const { home, repo } = makeTempRepo(t);
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({
    daemon: {
      agentProfiles: [
        { id: 'agent_profile_chanpin', name: '产品调研（中书）', provider: 'antigravity', model: 'gemini-helium', modeId: 'plan' },
      ],
    },
  }));

  const writeIntent = guardsMod.classifyCreateIntent({
    config: { provider: 'antigravity', model: 'gemini-helium', modeId: 'full-access', cwd: repo, title: 'Implement feature X' },
    metadata: {},
  }, home);
  assert.equal(writeIntent.access, 'writer');
  assert.notEqual(writeIntent.role, 'chanpin');

  const explicitLabel = guardsMod.classifyCreateIntent({
    config: { provider: 'antigravity', model: 'gemini-helium', modeId: 'full-access', cwd: repo, title: 'Inspect module', labels: { 'pipeline.role': 'chanpin' } },
    metadata: {},
  }, home);
  assert.equal(explicitLabel.role, 'chanpin');
  assert.equal(explicitLabel.access, 'reader');

  const reconTitle = guardsMod.classifyCreateIntent({
    config: { provider: 'antigravity', model: 'gemini-helium', modeId: 'full-access', cwd: repo, title: '[Recon] Trace auth flow' },
    metadata: {},
  }, home);
  assert.equal(reconTitle.role, 'chanpin');
  assert.equal(reconTitle.access, 'reader');

  const readOnlyMode = guardsMod.classifyCreateIntent({
    config: { provider: 'antigravity', model: 'gemini-helium', modeId: 'plan', cwd: repo, title: 'Check layout' },
    metadata: {},
  }, home);
  assert.equal(readOnlyMode.role, 'chanpin');
  assert.equal(readOnlyMode.access, 'reader');
});

test('SCEN-W2A2-05: prepare-author writes repo map to <commonGitDir>/paseo-repo-map.md with fallback to committed openspec/repo-map.md', (t) => {
  const { repo } = makeTempRepo(t);
  const res = runCli(repo, ['prepare-author', 'openspec/changes/rm-demo', '--schema', 'paseo-tier2', '--scaffold', '--json']);
  assert.equal(res.status, 0, res.stderr + res.stdout);
  const commonMap = path.join(repo, '.git', 'paseo-repo-map.md');
  assert.equal(fs.existsSync(commonMap), true);
  assert.equal(fs.existsSync(path.join(repo, 'openspec', 'repo-map.md')), false);
  assert.match(loadRepoMap(repo), /Living Repo Map/);

  // Removing commonGitDir repo map falls back to committed openspec/repo-map.md.
  fs.unlinkSync(commonMap);
  fs.mkdirSync(path.join(repo, 'openspec'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'openspec', 'repo-map.md'), '# Fallback Map\n- committed\n');
  assert.match(loadRepoMap(repo), /Fallback Map/);
});

test('SCEN-W2A2-06: change_start emits sessionHygieneWarning on 2nd distinct feature branch in same session', async (t) => {
  const { repo, home } = makeTempRepo(t);
  const stateFile = path.join(home, 'pipeline-control-state.json');
  const prev = process.env.PIPELINE_CONTROL_STATE_FILE;
  process.env.PIPELINE_CONTROL_STATE_FILE = stateFile;
  t.after(() => { if (prev === undefined) delete process.env.PIPELINE_CONTROL_STATE_FILE; else process.env.PIPELINE_CONTROL_STATE_FILE = prev; });

  const store = new stateMod.ControlStateStore(home);
  const now = Date.now();
  store.upsertAgent({
    agentId: 'orch-1', parentAgentId: null, workspaceId: 'ws-0', cwd: repo, repoRoot: repo, wtRoot: repo,
    branch: 'main', role: 'shangshu', access: 'reader', isOrchestrator: true, providerPair: 'claude/opus',
    title: 'Coordinator', startedAt: now, lastActivityAt: now, inTurn: true, stallHandled: false,
  });
  const changeStart = toolsMod.createPipelineTools(store).find((x) => x.name === 'change_start');
  const fakePaseo = { workspaces: { open: async (p) => ({ id: `ws-${path.basename(p)}` }) } };

  const wt1 = path.join(path.dirname(repo), 'wt-one');
  const wt2 = path.join(path.dirname(repo), 'wt-two');
  t.after(() => {
    for (const w of [wt1, wt2]) if (fs.existsSync(w)) try { git(repo, ['worktree', 'remove', '--force', w]); } catch {}
  });

  const r1 = await changeStart.execute({ slug: 'one', goal: 'first', size: 'lite', path: wt1, cwd: repo }, { agent: { id: 'orch-1', cwd: repo }, paseo: fakePaseo });
  assert.equal(r1.structuredContent.ok, true);
  assert.equal(r1.structuredContent.sessionChangesCount, 1);
  assert.equal(r1.structuredContent.sessionHygieneWarning, undefined);

  const r2 = await changeStart.execute({ slug: 'two', goal: 'second', size: 'lite', path: wt2, cwd: repo }, { agent: { id: 'orch-1', cwd: repo }, paseo: fakePaseo });
  assert.equal(r2.structuredContent.ok, true);
  assert.equal(r2.structuredContent.sessionChangesCount, 2);
  assert.match(r2.text, /Session hygiene warning/);
  assert.match(r2.structuredContent.sessionHygieneWarning, /2 distinct feature branches/);
});

test('SCEN-W2A2-07: entropy-gc reports candidates in dry-run and --apply removes only clean merged worktrees and expired review snapshots', (t) => {
  const { dir, repo, home } = makeTempRepo(t);
  const mergedWt = path.join(dir, 'repo-wt-merged');
  const pinnedWt = path.join(dir, 'repo-wt-pinned');
  const dirtyWt = path.join(dir, 'repo-wt-dirty');
  const unmergedWt = path.join(dir, 'repo-wt-unmerged');
  const snapWt = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-review-gc-')));
  fs.rmSync(snapWt, { recursive: true, force: true });

  // Unarchived openspec change on default branch (advisory only, never deleted).
  fs.mkdirSync(path.join(repo, 'openspec', 'changes', 'still-open'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'openspec', 'changes', 'still-open', 'proposal.md'), '# Open\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'add open change']);

  git(repo, ['worktree', 'add', '-q', '-b', 'feat/merged', mergedWt, 'main']);
  git(repo, ['worktree', 'add', '-q', '-b', 'feat/pinned', pinnedWt, 'main']);
  git(repo, ['worktree', 'add', '-q', '-b', 'feat/dirty', dirtyWt, 'main']);
  fs.writeFileSync(path.join(dirtyWt, 'src', 'app.mjs'), 'dirty\n');
  git(repo, ['worktree', 'add', '-q', '-b', 'feat/unmerged', unmergedWt, 'main']);
  fs.writeFileSync(path.join(unmergedWt, 'src', 'extra.mjs'), 'export const x = 1;\n');
  git(unmergedWt, ['add', '.']);
  git(unmergedWt, ['commit', '-m', 'unmerged commit']);
  git(repo, ['worktree', 'add', '-q', '--detach', snapWt, 'HEAD']);
  const twoHoursAgo = new Date(Date.now() - 120 * 60_000);
  fs.utimesSync(snapWt, twoHoursAgo, twoHoursAgo);

  const stateFile = path.join(home, 'state.json');
  fs.writeFileSync(stateFile, JSON.stringify({
    version: 1,
    agents: {
      'coord-1': { agentId: 'coord-1', cwd: repo, wtRoot: repo, activeWorktree: pinnedWt, inTurn: false },
    },
    reviews: {},
    leases: {},
    queue: {},
    continuations: {},
  }));
  const env = { PASEO_HOME: home, PIPELINE_CONTROL_STATE_FILE: stateFile };
  const dry = runCli(repo, ['entropy-gc', '--repo', repo, '--ttl-min', '60', '--json'], env);
  assert.equal(dry.status, 0, dry.stderr);
  const dryData = JSON.parse(dry.stdout);
  assert.equal(dryData.mode, 'dry-run');
  assert.equal(dryData.candidates.mergedWorktrees.length, 1);
  assert.equal(dryData.candidates.mergedWorktrees[0].branch, 'feat/merged');
  assert.equal(dryData.candidates.staleSnapshots.length, 1);
  assert.deepEqual(dryData.advisories.unarchivedChangesOnDefault, ['still-open']);
  assert.equal(fs.existsSync(mergedWt), true);
  assert.equal(fs.existsSync(snapWt), true);

  const app = runCli(repo, ['entropy-gc', '--repo', repo, '--ttl-min', '60', '--apply', '--json'], env);
  assert.equal(app.status, 0, app.stderr);
  const appData = JSON.parse(app.stdout);
  assert.equal(appData.removed.mergedWorktrees.length, 1);
  assert.equal(appData.removed.staleSnapshots.length, 1);
  assert.equal(fs.existsSync(mergedWt), false);
  assert.equal(fs.existsSync(snapWt), false);
  // Coordinator's pinned activeWorktree, dirty, unmerged, branches, and openspec/changes/* are all spared.
  assert.equal(fs.existsSync(pinnedWt), true);
  assert.equal(fs.existsSync(dirtyWt), true);
  assert.equal(fs.existsSync(unmergedWt), true);
  assert.equal(fs.existsSync(path.join(repo, 'openspec', 'changes', 'still-open')), true);
  assert.equal(git(repo, ['branch', '--list', 'feat/merged']), '* feat/merged'.replace('* ', ''));
});
