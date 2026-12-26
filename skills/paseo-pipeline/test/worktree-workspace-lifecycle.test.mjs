import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { buildScorecard } from '../lib/scorecard.mjs';
import { runEntropyGcData } from '../lib/entropy-gc.mjs';
import { runTier2Ship } from '../lib/merge-ops.mjs';

const SKILL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = path.resolve(SKILL_ROOT, '..', '..');
const PLUGIN_DIR = path.join(SKILL_ROOT, 'plugin');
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

function makeFakePaseoBin(tmp, wsEntries = []) {
  const binDir = path.join(tmp, 'fake-bin');
  const logFile = path.join(tmp, 'fake-paseo.log');
  fs.mkdirSync(binDir, { recursive: true });
  const script = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n');
if (args[0] === 'workspace' && args[1] === 'ls') {
  process.stdout.write(JSON.stringify(${JSON.stringify(wsEntries)}));
  process.exit(0);
}
if (args[0] === 'workspace' && args[1] === 'archive') {
  process.stdout.write(JSON.stringify({ ok: true, workspaceId: args[2] }));
  process.exit(0);
}
process.exit(1);
`;
  const exe = path.join(binDir, 'paseo');
  fs.writeFileSync(exe, script, { mode: 0o755 });
  return { binDir, logFile, readCalls: () => readJsonl(logFile) };
}

function makeTempRepoWithWt(t, name = 'wwl', branch = 'feat/wwl-test') {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `paseo-${name}-`));
  const repo = path.join(tmp, 'myrepo');
  const wt = path.join(tmp, `myrepo-wt-${name}`);
  const home = path.join(tmp, 'home');
  const tel = path.join(tmp, 'metrics.jsonl');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  git(repo, ['init', '-b', 'main']);
  write(repo, 'src/index.mjs', 'export const base = 1;\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-qm', 'init']);
  git(repo, ['worktree', 'add', '-b', branch, wt, 'main']);
  return { tmp, repo, wt, home, tel };
}

let outDir;
let stateMod;
let schedulerMod;
let watchdogMod;

before(() => {
  const req = createRequire(path.join(PLUGIN_DIR, 'package.json'));
  const ts = req('typescript');
  outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-wwl-build-'));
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
  schedulerMod = load(path.join(outDir, 'server', 'scheduler.js'));
  watchdogMod = load(path.join(outDir, 'server', 'watchdog.js'));
});

after(() => { if (outDir) fs.rmSync(outDir, { recursive: true, force: true }); });

test('SCEN-WWL-01: openOrCreateWorktreeWorkspace reuses, attaches to projectId, retries without background, and falls back to open', async (t) => {
  const { repo, wt } = makeTempRepoWithWt(t, 'open');
  const realRepo = fs.realpathSync(repo);
  const realWt = fs.realpathSync(wt);

  // 1) Reuse existing non-archived workspace directly via ref() (including background workspaces)
  const existingHandle = { id: 'ws-existing' };
  const calls1 = [];
  const p1 = {
    workspaces: {
      list: async (opts) => { calls1.push(['list', opts]); return { entries: [{ id: 'ws-existing', workspaceDirectory: realWt, status: 'done' }] }; },
      ref: (id) => { calls1.push(['ref', id]); return existingHandle; },
      create: async () => { calls1.push(['create']); throw new Error('should not create'); },
      open: async () => { calls1.push(['open']); throw new Error('should not open'); },
    },
    projects: { list: async () => ({ projects: [{ projectId: 'prj-1', projectRootPath: realRepo }] }) },
  };
  assert.equal(await schedulerMod.openOrCreateWorktreeWorkspace(p1, { wtRoot: wt, primaryRoot: repo, title: 'feat/open' }), existingHandle);
  assert.deepEqual(calls1, [['list', { includeBackground: true }], ['ref', 'ws-existing']]);

  // 2) Create under primary projectId (with background: true), skipping archived entry
  const createdCalls = [];
  const createdHandle = { id: 'ws-created' };
  const p2 = {
    workspaces: {
      list: async () => ({ entries: [{ id: 'ws-old', workspaceDirectory: realWt, status: 'archived' }] }),
      ref: () => { throw new Error('should not reuse archived'); },
      create: async (opts) => { createdCalls.push(opts); return createdHandle; },
      open: async () => { throw new Error('should not fallback'); },
    },
    projects: { list: async () => ({ projects: [{ projectId: 'prj-main', projectRootPath: realRepo }] }) },
  };
  assert.equal(await schedulerMod.openOrCreateWorktreeWorkspace(p2, { wtRoot: wt, primaryRoot: repo, title: 'review:feat/open', background: true }), createdHandle);
  assert.deepEqual(createdCalls, [{ source: { kind: 'directory', path: wt, projectId: 'prj-main' }, title: 'review:feat/open', background: true }]);

  // 3) Retry once without background if unsupported
  const retryCalls = [];
  const p3 = {
    workspaces: {
      list: async () => ({ entries: [] }),
      ref: () => null,
      create: async (opts) => {
        retryCalls.push(opts);
        if (opts.background) throw new Error('background unsupported');
        return { id: 'ws-retried' };
      },
      open: async () => { throw new Error('should not fallback after retry succeeds'); },
    },
    projects: { list: async () => ({ projects: [{ projectId: 'prj-main', projectRootPath: realRepo }] }) },
  };
  assert.equal((await schedulerMod.openOrCreateWorktreeWorkspace(p3, { wtRoot: wt, primaryRoot: repo, title: 'review:x', background: true })).id, 'ws-retried');
  assert.equal(retryCalls.length, 2);
  assert.equal(retryCalls[0].background, true);
  assert.equal('background' in retryCalls[1], false);

  // 4) Fallback to workspaces.open when create unavailable or fails
  const openCalls = [];
  const p4 = {
    workspaces: { open: async (dir) => { openCalls.push(dir); return { id: 'ws-opened' }; } },
  };
  assert.equal((await schedulerMod.openOrCreateWorktreeWorkspace(p4, { wtRoot: wt, primaryRoot: repo })).id, 'ws-opened');
  assert.deepEqual(openCalls, [wt]);
});

test('SCEN-WWL-02: reapOrphanManagedWorkspaces reaps only missing derived pipeline workspaces; isOrchestrator peer suppresses auto-continue', async (t) => {
  const { tmp, repo, wt, home, tel } = makeTempRepoWithWt(t, 'reap');
  const prevTel = process.env.PIPELINE_TELEMETRY_FILE;
  process.env.PIPELINE_TELEMETRY_FILE = tel;
  t.after(() => { if (prevTel === undefined) delete process.env.PIPELINE_TELEMETRY_FILE; else process.env.PIPELINE_TELEMETRY_FILE = prevTel; });

  const store = new stateMod.ControlStateStore(home);
  const now = Date.now();
  const missingWt = path.join(tmp, 'myrepo-wt-gone');
  const missingRev = path.join(os.tmpdir(), `paseo-review-gone-${Date.now()}`);
  const missingBase = path.join(os.tmpdir(), `paseo-baseline-gone-${Date.now()}`);
  const missingPrimary = path.join(tmp, 'unrelated-project');
  const missingActiveAgent = path.join(tmp, 'myrepo-wt-agent');
  const missingActiveWt = path.join(tmp, 'myrepo-wt-pinned');
  const missingRunningRev = path.join(os.tmpdir(), `paseo-review-run-${Date.now()}`);
  const missingRunningStatus = path.join(tmp, 'myrepo-wt-live');

  store.upsertAgent({
    agentId: 'ag-active', parentAgentId: null, workspaceId: 'ws-active', cwd: missingActiveAgent,
    repoRoot: fs.realpathSync(repo), wtRoot: missingActiveAgent, branch: 'feat/a', role: 'gongbu',
    access: 'writer', isOrchestrator: false, managed: true, providerPair: 'claude/sonnet', title: 'active',
    startedAt: now, lastActivityAt: now, inTurn: true, stallHandled: false,
  });
  store.upsertAgent({
    agentId: 'ag-pinned', parentAgentId: null, workspaceId: 'ws-primary-home', cwd: fs.realpathSync(repo),
    repoRoot: fs.realpathSync(repo), wtRoot: fs.realpathSync(repo), activeWorktree: missingActiveWt, branch: 'main',
    role: null, access: 'writer', isOrchestrator: true, managed: false, providerPair: 'claude/sonnet', title: 'caller',
    startedAt: now, lastActivityAt: now, inTurn: true, stallHandled: false,
  });
  store.upsertReview({
    key: 'r1', repoRoot: fs.realpathSync(repo), sourceWorktree: wt, reviewWorktree: missingRunningRev,
    workspaceId: 'ws-rev-run', branch: 'feat/b', baseBranch: 'main', sha: 'abc1234', change: null,
    agentId: 'rev-1', parentAgentId: 'p1', providerPair: 'codex/gpt-5', status: 'running',
    createdAt: now, updatedAt: now,
  });

  const archived = [];
  const entries = [
    { id: 'ws-gone-wt', workspaceDirectory: missingWt, status: 'done' },
    { id: 'ws-gone-rev', workspaceDirectory: missingRev, status: 'done' },
    { id: 'ws-gone-base', workspaceDirectory: missingBase, status: 'done' },
    { id: 'ws-existing', workspaceDirectory: wt, status: 'done' },
    { id: 'ws-primary', workspaceDirectory: missingPrimary, status: 'done' },
    { id: 'ws-active', workspaceDirectory: missingActiveAgent, status: 'done' },
    { id: 'ws-pinned', workspaceDirectory: missingActiveWt, status: 'done' },
    { id: 'ws-rev-run', workspaceDirectory: missingRunningRev, status: 'done' },
    { id: 'ws-running', workspaceDirectory: missingRunningStatus, status: 'running' },
    { id: 'ws-archived', workspaceDirectory: path.join(tmp, 'myrepo-wt-arch'), status: 'archived' },
  ];
  const listOpts = [];
  const paseo = {
    workspaces: {
      list: async (opts) => { listOpts.push(opts); return { entries }; },
      ref: (id) => ({ archive: async () => { archived.push(id); } }),
    },
  };
  const count = await watchdogMod.reapOrphanManagedWorkspaces(store, paseo);
  assert.deepEqual(listOpts, [{ includeBackground: true }]);
  assert.equal(count, 3);
  assert.deepEqual(archived.sort(), ['ws-gone-base', 'ws-gone-rev', 'ws-gone-wt']);
  const telEvents = readJsonl(tel).filter((r) => r.event === 'watchdog' && r.action === 'orphan_workspace_reaped');
  assert.equal(telEvents.length, 3);

  // Unavailable workspaces.list() returns 0 safely
  assert.equal(await watchdogMod.reapOrphanManagedWorkspaces(store, { workspaces: {} }), 0);

  // Bonus regression: detached isOrchestrator: true peer with activeWorktree: null suppresses false Auto-continue
  const realRepo = fs.realpathSync(repo);
  const realWt = fs.realpathSync(wt);
  const parentStore = new stateMod.ControlStateStore(path.join(tmp, 'home-orch'));
  parentStore.upsertAgent({
    agentId: 'coord-peer', parentAgentId: 'parent-1', workspaceId: 'ws-wt', cwd: realWt,
    repoRoot: realRepo, wtRoot: realWt, branch: 'feat/wwl-test', role: null,
    access: 'writer', isOrchestrator: true, managed: false, providerPair: 'antigravity/gemini-helium',
    title: '[coordinator] sub-orch', activeWorktree: null, startedAt: now, lastActivityAt: now,
    inTurn: true, stallHandled: false,
  });
  const sent = [];
  const auditRes = await watchdogMod.auditMainSessionTurn(
    { id: 'parent-1', cwd: realRepo, provider: 'claude', metadata: {} },
    { agentId: 'parent-1', activeWorktree: realWt, activeWorktreeUpdatedAt: now, lastTurnHead: null, hasLocalEdits: true, wtRoot: realRepo, cwd: realRepo },
    now,
    { agents: { ref: () => ({ send: async (m) => sent.push(m), timeline: { refetch: async () => ({ entries: [] }) } }) } },
    parentStore,
  );
  assert.equal(auditRes.audited, false);
  assert.equal(auditRes.continued, false);
  assert.equal(sent.length, 0);
});

test('SCEN-WWL-03: tier2-ship --cleanup deletes merged branch via -d (respecting --keep-branch), prunes, archives non-fatally, and logs primary repo', async (t) => {
  const { tmp, repo, wt, tel } = makeTempRepoWithWt(t, 'ship1', 'feat/ship-del');
  write(wt, 'src/feat.mjs', 'export const a = 2;\n');
  write(wt, 'test/smoke.test.mjs', "import test from 'node:test'; import assert from 'node:assert/strict'; test('ok', () => assert.equal(1, 1));\n");
  git(wt, ['add', '.']);
  git(wt, ['commit', '-qm', 'feat change']);

  const realWt = fs.realpathSync(wt);
  const fake = makeFakePaseoBin(tmp, [
    { workspaceId: 'ws-wt-1', cwd: realWt, status: 'done' },
    { workspaceId: 'ws-other', cwd: fs.realpathSync(repo), status: 'done' },
  ]);
  const prevEnv = { tel: process.env.PIPELINE_TELEMETRY_FILE, path: process.env.PATH, skip: process.env.PIPELINE_SKIP_PASEO_ARCHIVE };
  process.env.PIPELINE_TELEMETRY_FILE = tel;
  process.env.PATH = `${fake.binDir}:${prevEnv.path || ''}`;
  delete process.env.PIPELINE_SKIP_PASEO_ARCHIVE;
  t.after(() => {
    if (prevEnv.tel === undefined) delete process.env.PIPELINE_TELEMETRY_FILE; else process.env.PIPELINE_TELEMETRY_FILE = prevEnv.tel;
    process.env.PATH = prevEnv.path;
    if (prevEnv.skip === undefined) delete process.env.PIPELINE_SKIP_PASEO_ARCHIVE; else process.env.PIPELINE_SKIP_PASEO_ARCHIVE = prevEnv.skip;
  });

  const res = await runTier2Ship(['main', '--contract-none', 'test ship', '--verify', 'node --test test/smoke.test.mjs', '--cleanup', '--cwd', wt, '--json'], { cwd: wt, quiet: true });
  assert.equal(res.status, 0, JSON.stringify(res.data));
  assert.equal(res.data.cleanup.removedWorktree, true);
  assert.equal(res.data.cleanup.deletedBranch, true);
  assert.equal(res.data.cleanup.prunedMetadata, true);
  assert.deepEqual(res.data.cleanup.archivedWorkspaces, ['ws-wt-1']);
  assert.equal(fs.existsSync(wt), false);
  const branches = git(repo, ['branch', '--list', 'feat/ship-del']);
  assert.equal(branches, '');
  const shipRows = readJsonl(tel).filter((r) => r.event === 'tier2_ship');
  assert.ok(shipRows.length >= 1);
  assert.equal(shipRows.at(-1).repo, 'myrepo');

  // --keep-branch keeps merged branch; PIPELINE_SKIP_PASEO_ARCHIVE=1 skips archive call
  const wt2 = path.join(tmp, 'myrepo-wt-keep');
  git(repo, ['worktree', 'add', '-b', 'feat/ship-keep', wt2, 'main']);
  write(wt2, 'src/keep.mjs', 'export const b = 3;\n');
  write(wt2, 'test/smoke.test.mjs', "import test from 'node:test'; import assert from 'node:assert/strict'; test('ok', () => assert.equal(1, 1));\n");
  git(wt2, ['add', '.']);
  git(wt2, ['commit', '-qm', 'keep branch change']);
  const callsBefore = fake.readCalls().length;
  process.env.PIPELINE_SKIP_PASEO_ARCHIVE = '1';
  const res2 = await runTier2Ship(['main', '--contract-none', 'test keep', '--verify', 'node --test test/smoke.test.mjs', '--cleanup', '--keep-branch', '--cwd', wt2, '--json'], { cwd: wt2, quiet: true });
  assert.equal(res2.status, 0, JSON.stringify(res2.data));
  assert.equal(res2.data.cleanup.removedWorktree, true);
  assert.equal(res2.data.cleanup.deletedBranch, false);
  assert.deepEqual(res2.data.cleanup.archivedWorkspaces, []);
  assert.equal(fake.readCalls().length, callsBefore);
  assert.match(git(repo, ['branch', '--list', 'feat/ship-keep']), /feat\/ship-keep/);
});

test('SCEN-WWL-04: entropy-gc handles paseo-baseline-*, unlinks only ephemeral scratch on clean-merged worktrees, refuses real-dirty/unmerged, archives best-effort', (t) => {
  const { tmp, repo, wt } = makeTempRepoWithWt(t, 'gc-clean', 'feat/gc-clean');
  const wtDirty = path.join(tmp, 'myrepo-wt-dirty');
  const wtUnmerged = path.join(tmp, 'myrepo-wt-unmerged');
  const snapBase = path.join(os.tmpdir(), `paseo-baseline-wwl-${Date.now()}`);
  git(repo, ['worktree', 'add', '-b', 'feat/gc-dirty', wtDirty, 'main']);
  git(repo, ['worktree', 'add', '-b', 'feat/gc-unmerged', wtUnmerged, 'main']);
  git(repo, ['worktree', 'add', '--detach', snapBase, 'main']);
  t.after(() => { if (fs.existsSync(snapBase)) fs.rmSync(snapBase, { recursive: true, force: true }); });

  // Clean-merged with only ephemeral scratch files
  write(wt, 'handoff-progress.md', 'temp handoff\n');
  write(wt, '.DS_Store', 'junk');
  // Real-dirty merged worktree
  write(wtDirty, 'src/real.mjs', 'dirty\n');
  // Unmerged worktree
  write(wtUnmerged, 'src/unm.mjs', 'unmerged\n');
  git(wtUnmerged, ['add', '.']);
  git(wtUnmerged, ['commit', '-qm', 'unmerged']);

  const fake = makeFakePaseoBin(tmp, [
    { workspaceId: 'ws-gc-clean', cwd: fs.realpathSync(wt), status: 'done' },
    { workspaceId: 'ws-gc-base', cwd: fs.realpathSync(snapBase), status: 'done' },
  ]);
  const prevEnv = { path: process.env.PATH, skip: process.env.PIPELINE_SKIP_PASEO_ARCHIVE, home: process.env.PIPELINE_CONTROL_STATE_FILE };
  process.env.PATH = `${fake.binDir}:${prevEnv.path || ''}`;
  process.env.PIPELINE_CONTROL_STATE_FILE = path.join(tmp, 'no-control-state.json');
  delete process.env.PIPELINE_SKIP_PASEO_ARCHIVE;
  t.after(() => {
    process.env.PATH = prevEnv.path;
    if (prevEnv.skip === undefined) delete process.env.PIPELINE_SKIP_PASEO_ARCHIVE; else process.env.PIPELINE_SKIP_PASEO_ARCHIVE = prevEnv.skip;
    if (prevEnv.home === undefined) delete process.env.PIPELINE_CONTROL_STATE_FILE; else process.env.PIPELINE_CONTROL_STATE_FILE = prevEnv.home;
  });

  const dry = runEntropyGcData({ repo, apply: false, ttlMin: 0 });
  assert.equal(dry.candidates.staleSnapshots.some((s) => path.basename(s.path).startsWith('paseo-baseline-')), true);
  assert.equal(dry.candidates.mergedWorktrees.length, 1);
  assert.equal(fs.existsSync(path.join(wt, 'handoff-progress.md')), true);

  const applied = runEntropyGcData({ repo, apply: true, ttlMin: 0 });
  assert.equal(applied.removed.mergedWorktrees.length, 1);
  assert.equal(applied.removed.staleSnapshots.length, 1);
  assert.equal(applied.removed.cleanedScratchFiles.length, 2);
  assert.deepEqual(applied.removed.archivedWorkspaces.sort(), ['ws-gc-base', 'ws-gc-clean']);
  assert.equal(fs.existsSync(wt), false);
  assert.equal(fs.existsSync(snapBase), false);
  assert.equal(fs.existsSync(wtDirty), true);
  assert.equal(fs.existsSync(wtUnmerged), true);
  assert.equal(applied.skippedWorktrees.some((s) => s.branch === 'feat/gc-dirty' && s.reason === 'dirty'), true);
  assert.equal(applied.skippedWorktrees.some((s) => s.branch === 'feat/gc-unmerged' && s.reason === 'unmerged'), true);
});

test('SCEN-WWL-05: scorecard matchesRepoFilter folds <repo>-wt-* and <repo>-fix-* without matching unrelated prefixes', (t) => {
  const { tmp, repo, tel } = makeTempRepoWithWt(t, 'sc');
  const now = Date.now();
  const rows = [
    { ts: now, event: 'tier2_ship', ok: true, repo: 'myrepo' },
    { ts: now, event: 'tier2_ship', ok: true, repo: 'myrepo-wt-harness-parity' },
    { ts: now, event: 'tier2_ship', ok: true, repo: 'myrepo-fix-hotfix' },
    { ts: now, event: 'tier2_ship', ok: true, repo: 'myrepo-other' },
    { ts: now, event: 'tier2_ship', ok: true, repo: 'myrepo2' },
    { ts: now, event: 'tier2_ship', ok: true, repo: 'other-myrepo-wt-x' },
  ];
  fs.writeFileSync(tel, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  const card = buildScorecard({ repo, telemetryFile: tel, now });
  assert.equal(card.d4.tier2Ship.total, 3);
  assert.equal(card.telemetry.filteredOtherRepoRows, 3);
});

test('SCEN-WWL-06: lifecycle docs align with valid relative links, ARCHITECTURE.md untouched, D7 LOC <= 13333, no new server .ts files', () => {
  const docs = [
    path.join(SKILL_ROOT, 'SKILL.md'),
    path.join(PLUGIN_DIR, 'OVERVIEW.md'),
    path.join(REPO_ROOT, 'docs', 'architecture', 'harness-principles-and-north-star.md'),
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
  const skill = fs.readFileSync(docs[0], 'utf8');
  const overview = fs.readFileSync(docs[1], 'utf8');
  const principles = fs.readFileSync(docs[2], 'utf8');
  assert.match(skill, /--keep-branch/);
  assert.match(skill, /paseo-baseline-/);
  assert.match(overview, /openOrCreateWorktreeWorkspace/);
  assert.match(overview, /reapOrphanManagedWorkspaces/);
  assert.match(principles, /openOrCreateWorktreeWorkspace/);
  assert.match(fs.readFileSync(path.join(REPO_ROOT, 'docs', 'ARCHITECTURE.md'), 'utf8'), /2026-12-25/);

  const card = buildScorecard({ cwd: REPO_ROOT, telemetryFile: path.join(os.tmpdir(), 'wwl-nonexistent.jsonl') });
  assert.ok(card.d7.productionLoc <= 13333, `D7 LOC exceeded budget: ${card.d7.productionLoc} > 13333`);

  const baseTs = spawnSync('git', ['ls-tree', '--name-only', 'main', 'skills/paseo-pipeline/plugin/server/'], { cwd: REPO_ROOT, encoding: 'utf8' })
    .stdout.split('\n').filter((f) => f.endsWith('.ts')).sort();
  const curTs = fs.readdirSync(path.join(PLUGIN_DIR, 'server')).filter((f) => f.endsWith('.ts'))
    .map((f) => `skills/paseo-pipeline/plugin/server/${f}`).sort();
  assert.deepEqual(curTs, baseTs);
});
