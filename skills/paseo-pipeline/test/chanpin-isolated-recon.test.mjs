import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { assessBashWriteEscape } from '../lib/bash-guard.mjs';
import { runEntropyGcData } from '../lib/entropy-gc.mjs';
import { buildScorecard } from '../lib/scorecard.mjs';

const SKILL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = path.resolve(SKILL_ROOT, '..', '..');
const PLUGIN_DIR = path.join(SKILL_ROOT, 'plugin');

let outDir;
let configMod, stateMod, guardsMod, schedulerMod, toolsMod, watchdogMod, contribute;

before(() => {
  const req = createRequire(path.join(PLUGIN_DIR, 'package.json'));
  const ts = req('typescript');
  outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-cir-mod-'));
  fs.symlinkSync(path.join(PLUGIN_DIR, 'node_modules'), path.join(outDir, 'node_modules'));
  fs.mkdirSync(path.join(outDir, 'server'));
  fs.copyFileSync(path.join(PLUGIN_DIR, 'server', 'roles.json'), path.join(outDir, 'server', 'roles.json'));
  fs.copyFileSync(path.join(PLUGIN_DIR, 'server', 'policy.json'), path.join(outDir, 'server', 'policy.json'));
  for (const name of ['index.server', ...['config', 'state', 'guards', 'scheduler', 'watchdog', 'tools'].map((n) => `server/${n}`)]) {
    const out = ts.transpileModule(fs.readFileSync(path.join(PLUGIN_DIR, `${name}.ts`), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    });
    fs.writeFileSync(path.join(outDir, `${name}.js`), out.outputText, 'utf8');
  }
  const load = createRequire(path.join(PLUGIN_DIR, 'package.json'));
  configMod = load(path.join(outDir, 'server', 'config.js'));
  stateMod = load(path.join(outDir, 'server', 'state.js'));
  guardsMod = load(path.join(outDir, 'server', 'guards.js'));
  schedulerMod = load(path.join(outDir, 'server', 'scheduler.js'));
  toolsMod = load(path.join(outDir, 'server', 'tools.js'));
  watchdogMod = load(path.join(outDir, 'server', 'watchdog.js'));
  contribute = load(path.join(outDir, 'index.server.js')).default;
});

after(() => { if (outDir) fs.rmSync(outDir, { recursive: true, force: true }); });

function git(cwd, args) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout.trim();
}

function makeTempRepo(t, prefix) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const repo = path.join(base, 'repo');
  const home = path.join(base, 'home');
  const tel = path.join(base, 'tel.jsonl');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  git(repo, ['init', '-q', '-b', 'main']);
  git(repo, ['config', 'user.email', 'test@example.com']);
  git(repo, ['config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-qm', 'init']);
  const profiles = [
    { id: 'agent_profile_chanpin', name: '产品', provider: 'antigravity', model: 'gemini-4-hydrogen', modeId: 'plan' },
  ];
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ daemon: { agentProfiles: profiles } }));
  const prev = { ...process.env };
  Object.assign(process.env, {
    PASEO_HOME: home,
    PIPELINE_HOME: SKILL_ROOT,
    PIPELINE_CONTROL_STATE_FILE: path.join(home, 'state.json'),
    PIPELINE_PROVIDER_HEALTH_FILE: path.join(home, 'health.json'),
    PIPELINE_TELEMETRY_FILE: tel,
    PIPELINE_TELEMETRY: '',
    PIPELINE_PLUGIN_BYPASS: '0',
  });
  t.after(() => {
    for (const k of Object.keys(process.env)) if (!(k in prev)) delete process.env[k];
    Object.assign(process.env, prev);
    fs.rmSync(base, { recursive: true, force: true });
  });
  return { base, repo, home, tel };
}

function readTelEvents(telFile, eventName) {
  if (!fs.existsSync(telFile)) return [];
  return fs.readFileSync(telFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.event === eventName);
}

test('SCEN-CIR-01: clean-worktree chanpin recon uses shared detached paseo-recon-* snapshot, blocks writers, cleans idempotently, preserves policy SSOT', async (t) => {
  const { repo, home, tel } = makeTempRepo(t, 'paseo-cir-01-');
  assert.equal(configMod.resolveIsolatedReconMode('antigravity/gemini-4-hydrogen'), 'full-access');
  assert.equal(configMod.resolveIsolatedReconMode('codex/gpt-5'), 'full-access');
  assert.equal(configMod.resolveIsolatedReconMode('claude/sonnet'), 'bypassPermissions');
  assert.equal(configMod.resolveIsolatedReconMode('unknown/model', 'read-only'), 'read-only');
  assert.equal(configMod.resolveIsolatedReconMode('unknown/model'), 'plan');

  const policy = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'server', 'policy.json'), 'utf8'));
  assert.deepEqual(policy.readOnlyModeByProvider, { antigravity: 'plan', claude: 'plan', codex: 'auto' });

  const store = new stateMod.ControlStateStore(home);
  const tools = toolsMod.createPipelineTools(store);
  const waveDispatch = tools.find((x) => x.name === 'wave_dispatch');
  const createdWs = [];
  const createdAgents = [];
  const archivedWs = [];
  const parentMsgs = [];
  const makeWsHandle = (id, dir) => ({
    id,
    workspaceDirectory: dir,
    agents: {
      async create(opts) {
        const aid = `reader-${createdAgents.length + 1}`;
        createdAgents.push({ id: aid, wsId: id, wsDir: dir, ...opts });
        return { id: aid, workspaceId: id };
      },
    },
    async archive() { archivedWs.push(id); },
  });
  const paseo = {
    projects: { async list() { return { projects: [{ projectId: 'proj-1', projectRootPath: repo }] }; } },
    workspaces: {
      async list() { return { entries: createdWs.map((w) => ({ id: w.id, workspaceDirectory: w.dir })) }; },
      async create(opts) {
        const id = `ws-recon-${createdWs.length + 1}`;
        const dir = opts.source.path;
        createdWs.push({ id, dir, title: opts.title, background: opts.background, projectId: opts.source.projectId });
        return makeWsHandle(id, dir);
      },
      ref(id) {
        const hit = createdWs.find((w) => w.id === id);
        return hit ? makeWsHandle(hit.id, hit.dir) : { async archive() { archivedWs.push(id); } };
      },
      async open(dir) { return makeWsHandle('ws-fallback', dir); },
    },
    agents: {
      ref(id) {
        return {
          async send(msg) { if (id === 'parent-1') parentMsgs.push(msg); },
          async refresh() { return { agent: null }; },
        };
      },
    },
  };

  const res = await waveDispatch.execute(
    {
      tasks: [
        { slug: 'r1', role: 'chanpin', goal: 'inspect a' },
        { slug: 'r2', role: 'chanpin', goal: 'inspect b' },
      ],
    },
    { agent: { id: 'parent-1', cwd: repo, provider: 'antigravity' }, paseo },
  );
  assert.equal(res.isError, undefined, res.text);
  assert.equal(res.structuredContent.snapshotMode, 'isolated');
  assert.equal(createdWs.length, 1, 'must open exactly one shared background workspace');
  assert.equal(createdWs[0].background, true);
  assert.equal(createdWs[0].title, '[Recon] main');
  assert.equal(createdWs[0].projectId, 'proj-1');
  const snapDir = createdWs[0].dir;
  assert.match(path.basename(snapDir), /^paseo-recon-[0-9a-f]{6}$/);
  assert.equal(fs.existsSync(snapDir), true);
  assert.equal(createdAgents.length, 2);
  assert.equal(createdAgents[0].config.modeId, 'full-access');
  assert.equal(createdAgents[1].config.modeId, 'full-access');
  assert.equal(createdAgents[0].wsId, createdAgents[1].wsId);

  const snapWt = configMod.inspectWorktreeFast(snapDir);
  assert.equal(snapWt.branch, null, 'snapshot must be detached HEAD');
  const guard = configMod.readTaskGuard(snapWt.gitDir);
  assert.equal(guard.readOnly, true);
  assert.equal(guard.role, 'chanpin');
  assert.match(guard.taskId, /^recon:recon-/);

  // checkAdmission rejects non-readers entering recon: snapshot
  assert.throws(
    () => guardsMod.checkAdmission(snapDir, { access: 'writer', isOrchestrator: false, role: 'gongbu' }, store),
    (err) => err.code === 'worktree_concurrency_conflict',
  );
  assert.throws(
    () => guardsMod.checkAdmission(snapDir, { access: 'reviewer', isOrchestrator: false, role: 'anchasi' }, store),
    (err) => err.code === 'worktree_concurrency_conflict',
  );
  assert.doesNotThrow(() => guardsMod.checkAdmission(snapDir, { access: 'reader', isOrchestrator: false, role: 'chanpin' }, store));

  // Mutate snapshot to verify reader_dirty_violation telemetry + warning, then settle both concurrently
  fs.writeFileSync(path.join(snapDir, 'mutated.txt'), 'oops\n');
  const a1 = store.getAgent(createdAgents[0].id);
  const a2 = store.getAgent(createdAgents[1].id);
  store.touchAgent(a1.agentId, { inTurn: false });
  store.touchAgent(a2.agentId, { inTurn: false });
  const settles = await Promise.all([
    watchdogMod.maybeWakeReaderBatchComplete(a1, { kind: 'completed' }, paseo, store),
    watchdogMod.maybeWakeReaderBatchComplete(a2, { kind: 'completed' }, paseo, store),
  ]);
  assert.equal(settles.filter(Boolean).length, 1, 'idempotent cleanup must settle batch at most once');
  assert.equal(archivedWs.filter((id) => id === createdWs[0].id).length, 1);
  assert.equal(fs.existsSync(snapDir), false, 'snapshot directory must be removed after batch settles');
  const viols = readTelEvents(tel, 'reader_dirty_violation');
  assert.equal(viols.length, 1);
  assert.match(parentMsgs[0], /WARNING: recon snapshot was mutated/);

  // P1-1 regression: fast reader settlement while sibling reader is still launching must NOT delete snapshot prematurely
  let releaseSecondCreate, markBothStarted, markFirstCreated;
  const secondCreatePending = new Promise((res) => { releaseSecondCreate = res; });
  const bothCreatesStarted = new Promise((res) => { markBothStarted = res; });
  const firstCreated = new Promise((res) => { markFirstCreated = res; });
  let raceCreateCount = 0;
  const raceWs = [];
  const raceArchived = [];
  const raceParentMsgs = [];
  const racePaseo = {
    projects: { async list() { return { projects: [{ projectId: 'proj-1', projectRootPath: repo }] }; } },
    workspaces: {
      async list() { return { entries: raceWs.map((w) => ({ id: w.id, workspaceDirectory: w.dir })) }; },
      async create(opts) {
        const id = `ws-race-${raceWs.length + 1}`;
        raceWs.push({ id, dir: opts.source.path });
        const handle = {
          id,
          agents: {
            async create() {
              const n = ++raceCreateCount;
              if (n === 2) { markBothStarted(); await secondCreatePending; }
              else queueMicrotask(() => markFirstCreated());
              return { id: `race-r${n}`, workspaceId: id };
            },
          },
          async archive() { raceArchived.push(id); },
        };
        raceWs[raceWs.length - 1].handle = handle;
        return handle;
      },
      ref(id) { return raceWs.find((w) => w.id === id)?.handle ?? { async archive() { raceArchived.push(id); } }; },
    },
    agents: { ref(id) { return { async send(msg) { if (id === 'parent-race') raceParentMsgs.push(msg); }, async refresh() { return { agent: null }; } }; } },
  };
  const racePromise = waveDispatch.execute(
    { tasks: [{ slug: 'rr1', role: 'chanpin', goal: 'fast' }, { slug: 'rr2', role: 'chanpin', goal: 'slow' }] },
    { agent: { id: 'parent-race', cwd: repo, provider: 'antigravity' }, paseo: racePaseo },
  );
  await Promise.all([bothCreatesStarted, firstCreated]);
  assert.equal(raceCreateCount, 2);
  let rr1 = store.getAgent('race-r1');
  for (let i = 0; !rr1 && i < 20; i += 1) { await new Promise((r) => setTimeout(r, 5)); rr1 = store.getAgent('race-r1'); }
  assert.ok(rr1);
  store.touchAgent('race-r1', { inTurn: false });
  const earlySettle = await watchdogMod.maybeWakeReaderBatchComplete(rr1, { kind: 'completed' }, racePaseo, store);
  assert.equal(earlySettle, false, 'must NOT settle batch while sibling reader launch is still in flight');
  assert.equal(fs.existsSync(raceWs[0].dir), true, 'snapshot must survive while sibling launch is pending');
  assert.equal(raceArchived.length, 0);
  releaseSecondCreate();
  const raceRes = await racePromise;
  assert.equal(raceRes.isError, undefined, raceRes.text);
  assert.equal(fs.existsSync(raceWs[0].dir), true);
  store.touchAgent('race-r2', { inTurn: false });
  const finalSettle = await watchdogMod.maybeWakeReaderBatchComplete(store.getAgent('race-r2'), { kind: 'completed' }, racePaseo, store);
  assert.equal(finalSettle, true);
  assert.equal(fs.existsSync(raceWs[0].dir), false);
  assert.equal(raceArchived.filter((id) => id === raceWs[0].id).length, 1);

  // 0 succeeded readers cleans up snapshot + workspace immediately
  const failWs = [];
  const failArchived = [];
  const failPaseo = {
    projects: { async list() { return { projects: [{ projectId: 'proj-1', projectRootPath: repo }] }; } },
    workspaces: {
      async list() { return { entries: [] }; },
      async create(opts) {
        const id = `ws-fail-${failWs.length + 1}`;
        failWs.push({ id, dir: opts.source.path });
        return { id, agents: { async create() { throw new Error('boom'); } }, async archive() { failArchived.push(id); } };
      },
      ref(id) { return { id, agents: { async create() { throw new Error('boom'); } }, async archive() { failArchived.push(id); } }; },
    },
  };
  const failRes = await waveDispatch.execute({ slug: 'rf', role: 'chanpin', goal: 'fail' }, { agent: { id: 'parent-2', cwd: repo }, paseo: failPaseo });
  assert.equal(failRes.isError, true);
  assert.equal(failWs.length, 1);
  assert.equal(failArchived.includes(failWs[0].id), true);
  assert.equal(fs.existsSync(failWs[0].dir), false);
});

test('SCEN-CIR-02: dirty-worktree fallback uses resolveReadOnlyModeForProvider, shared baseline, auditReaderTurn, and native tool prompt', async (t) => {
  const { repo, home, tel } = makeTempRepo(t, 'paseo-cir-02-');
  fs.writeFileSync(path.join(repo, 'baseline-dirty.txt'), 'v1\n');

  const store = new stateMod.ControlStateStore(home);
  const tools = toolsMod.createPipelineTools(store);
  const waveDispatch = tools.find((x) => x.name === 'wave_dispatch');
  const created = [];
  const parentMsgs = [];
  const paseo = {
    workspaces: {
      async open(dir) {
        return { id: 'ws-shared', agents: { async create(opts) { const id = `d-reader-${created.length + 1}`; created.push({ id, dir, ...opts }); return { id, workspaceId: 'ws-shared' }; } } };
      },
    },
    agents: { ref(id) { return { async send(msg) { if (id === 'parent-d') parentMsgs.push(msg); }, async refresh() { return { agent: null }; } }; } },
  };
  const res = await waveDispatch.execute({ slug: 'dr1', role: 'chanpin', goal: 'check dirty' }, { agent: { id: 'parent-d', cwd: repo }, paseo });
  assert.equal(res.isError, undefined, res.text);
  assert.equal(res.structuredContent.snapshotMode, 'shared');
  assert.equal(created[0].dir, repo);
  assert.equal(created[0].config.modeId, 'plan', 'dirty fallback must keep resolveReadOnlyModeForProvider');
  assert.match(created[0].prompt, /Prefer native read\/search tools \(read_file\/Read\/Grep\/Glob\)/);

  const rec = store.getAgent(created[0].id);
  assert.ok(rec.readerBaselineHashes && 'baseline-dirty.txt' in rec.readerBaselineHashes);

  // Untouched baseline dirty + ephemeral scratch -> 0 violations
  fs.writeFileSync(path.join(repo, 'handoff-progress.md'), 'scratch\n');
  const cleanMut = await watchdogMod.auditReaderTurn(rec, { kind: 'completed' }, paseo, store);
  assert.deepEqual(cleanMut, []);

  // Real mutation outside baseline -> reader_dirty_violation + parent notification
  fs.writeFileSync(path.join(repo, 'oops.txt'), 'mutated\n');
  const mut = await watchdogMod.auditReaderTurn(rec, { kind: 'completed' }, paseo, store);
  assert.deepEqual(mut, ['oops.txt']);
  assert.equal(readTelEvents(tel, 'reader_dirty_violation').length, 1);
  assert.match(parentMsgs[0], /mutated file\(s\).*oops\.txt/);

  // Dedupe: second audit on same mutation doesn't emit a second violation
  await watchdogMod.auditReaderTurn(rec, { kind: 'completed' }, paseo, store);
  assert.equal(readTelEvents(tel, 'reader_dirty_violation').length, 1);

  // P1-2 regression: deleting a pre-existing baseline untracked file must be flagged
  fs.unlinkSync(path.join(repo, 'baseline-dirty.txt'));
  const delMut = await watchdogMod.auditReaderTurn(rec, { kind: 'completed' }, paseo, store);
  assert.deepEqual(delMut, ['baseline-dirty.txt', 'oops.txt']);
  assert.equal(readTelEvents(tel, 'reader_dirty_violation').length, 2);

  // Direct dispatchReadOnlyWorker without snapshot args keeps antigravity -> plan
  const wt = configMod.inspectWorktreeFast(repo);
  const direct = await schedulerMod.dispatchReadOnlyWorker({ store, paseo, parentAgentId: 'p-x', wt, item: { slug: 'x', goal: 'g', change: null }, batchId: 'b-x' });
  assert.equal(direct.modeId, 'plan');
});

test('SCEN-CIR-03: entropy-gc and reapOrphanManagedWorkspaces reclaim orphaned paseo-recon-* and spare active recon batches', async (t) => {
  const { repo, home } = makeTempRepo(t, 'paseo-cir-03-');
  const wt = configMod.inspectWorktreeFast(repo);
  const activeSnap = await schedulerMod.createReconSnapshot(wt, 'active-batch');
  const orphanSnap = await schedulerMod.createReconSnapshot(wt, 'orphan-batch');
  assert.ok(activeSnap && orphanSnap);
  const past = new Date(Date.now() - 120 * 60_000);
  fs.utimesSync(activeSnap.snapDir, past, past);
  fs.utimesSync(orphanSnap.snapDir, past, past);

  const store = new stateMod.ControlStateStore(home);
  const now = Date.now();
  store.upsertAgent({
    agentId: 'active-r', parentAgentId: 'p1', workspaceId: 'ws-active-recon', cwd: activeSnap.snapDir,
    repoRoot: repo, wtRoot: activeSnap.snapDir, branch: null, role: 'chanpin', access: 'reader', isOrchestrator: false,
    providerPair: 'antigravity/gemini-4-hydrogen', title: '[Recon] active', readerBatchId: 'active-batch',
    readerSnapshotWorktree: activeSnap.snapDir, readerSnapshotWorkspaceId: 'ws-active-recon',
    startedAt: now, lastActivityAt: now, inTurn: true, stallHandled: false,
  });

  const gc = runEntropyGcData({ repo, apply: true, ttlMin: 60 });
  assert.equal(gc.removed.staleSnapshots.includes(orphanSnap.snapDir), true, 'expired orphan recon snapshot must be removed');
  assert.equal(gc.skippedWorktrees.some((w) => w.path === activeSnap.snapDir), true, 'active recon snapshot must be spared');
  assert.equal(fs.existsSync(activeSnap.snapDir), true);
  assert.equal(fs.existsSync(orphanSnap.snapDir), false);

  // reapOrphanManagedWorkspaces reaps missing-dir paseo-recon-* workspace and spares active
  const archived = [];
  const missingReconDir = path.join(os.tmpdir(), 'paseo-recon-deadbe');
  const paseo = {
    workspaces: {
      async list() {
        return {
          entries: [
            { id: 'ws-orphan-recon', workspaceDirectory: missingReconDir, status: 'idle' },
            { id: 'ws-active-recon', workspaceDirectory: path.join(os.tmpdir(), 'paseo-recon-000001'), status: 'idle' },
          ],
        };
      },
      ref(id) { return { async archive() { archived.push(id); } }; },
    },
  };
  const reaped = await watchdogMod.reapOrphanManagedWorkspaces(store, paseo);
  assert.equal(reaped, 1);
  assert.deepEqual(archived, ['ws-orphan-recon']);
  await schedulerMod.removeReconSnapshot(repo, activeSnap.snapDir);
});

test('SCEN-CIR-04: upgraded isSafeReadOnlyShellCommand approves all 8 real 68ee2024 commands and new safe tools while rejecting bypasses', () => {
  const REAL_68EE2024 = [
    `ls -la openspec/changes/projection-retirement/ && for f in openspec/changes/projection-retirement/*.md; do echo "=== $f ==="; cat "$f"; done`,
    `for s in unified-finding-projection validation-prod-alignment remove-validation-stale-ux finance-compliance-legacy-console-retirement; do echo "===== SPEC: $s ====="; wc -l openspec/specs/$s/spec.md; done`,
    `for s in single-finding-conclusion-system validation-conclusion-ux finance-rule-gate-policy-consistency finance-compliance-findings-ui; do echo "===== SPEC: $s ====="; wc -l openspec/specs/$s/spec.md; done`,
    `echo "=== REFS: lib/compliance-rules ===" && grep -rn "compliance-rules" packages/web/ packages/server/ --include='*.ts' --include='*.tsx' | sort\necho "=== REFS: lib/compliance-categories ===" && grep -rn "compliance-categories" packages/web/ packages/server/ --include='*.ts' --include='*.tsx' | sort`,
    `for sym in AttachmentVerdictPanel FinanceRulePrecheckPanel FinanceRuleConfigView FinanceRuleStageMatrix SubmitConclusionPanel mergeVerdictsIntoSummary evaluatePreflightCompliance; do\n  echo "=== REFS: $sym ==="\n  grep -rn "$sym" packages/web/ packages/server/ --include='*.ts' --include='*.tsx' | sort\ndone`,
    `echo "=== REFS: ruleGroups ===" && grep -rn "ruleGroups" packages/web/ --include='*.ts' --include='*.tsx' | sort\necho "=== REFS: FindingRootCauseCard ===" && grep -rn "FindingRootCauseCard" packages/web/ --include='*.ts' --include='*.tsx' | sort`,
    `echo "=== REFS: lib/approve-interception ===" && grep -rn "lib/approve-interception\\|'\\./approve-interception\\|'../lib/approve-interception\\|'../src/lib/approve-interception" packages/web/ --include='*.ts' --include='*.tsx' | sort`,
    `echo "=== SPEC: validation-prod-alignment (full) ===" && cat openspec/specs/validation-prod-alignment/spec.md\necho "=== SPEC: finance-rule-gate-policy-consistency (full) ===" && cat openspec/specs/finance-rule-gate-policy-consistency/spec.md`,
  ];
  for (const cmd of [...REAL_68EE2024, 'ls\nls', 'ls\r\npwd', 'git -C /tmp/repo check-ignore foo', 'git -C /tmp/repo show-ref', 'git -C /tmp/repo for-each-ref', "sed -n '1,10p;20,30p' file", 'test -f a.md', '[ -f a.md ]', 'command -v node', 'command -V rg', 'type ls', 'tree -L 2', 'fd -t f foo', 'ag foo', 'ack foo', 'date -u', 'date +%Y-%m-%d', 'uname -a', 'du -sh .', 'df -h', '/usr/bin/grep foo bar', '/bin/ls -la', '/opt/homebrew/bin/rg foo', 'node --version', 'node -v', 'npm -v', 'python3 --version', 'python3 -V']) {
    assert.equal(guardsMod.isSafeReadOnlyShellCommand(cmd), true, `expected safe: ${cmd}`);
  }
  for (const cmd of ['cat <<EOF\nhello\nEOF', 'ls\nrm -rf x', 'for x in -O; do echo $x; done', 'for x in *.md; do echo $x; done', 'for x in a; do echo $x; done; echo $x', 'for x in a; do; done', 'for x in a; do echo $x', 'for x in a | do echo $x; done', 'for x in a; do echo -$x; done', 'for x in a; do $x; done', 'for x in a; do git $x; done', 'for x in 1p; do sed -n $x file; done', 'echo $GREP_OPTS', 'command rm foo', 'tree -o out', 'fd -x rm', 'fd -X rm', 'ag --pager=less', 'date -s 2020', "sed 's/a/b/' file", 'uniq - -out', 'git grep -1O foo', 'GIT_CONFIG_COUNT=1 git status', 'node -e "1"', 'node -V', 'npm -V', 'python3 -v', 'awk "1" f', 'xargs ls', 'env ls', 'unknowncmd', '/tmp/evil/ls']) {
    assert.equal(guardsMod.isSafeReadOnlyShellCommand(cmd), false, `expected unsafe: ${cmd}`);
  }
});

test('SCEN-CIR-05: bash-guard tracks literal cd per segment for ephemeral /tmp writes while blocking outside and variable cd', (t) => {
  const { base, repo } = makeTempRepo(t, 'paseo-cir-05-');
  const wt = path.join(base, 'wt-feat');
  git(repo, ['worktree', 'add', '-qb', 'feat/bg', wt]);
  const gitDir = git(wt, ['rev-parse', '--git-dir']);
  const absGit = path.isAbsolute(gitDir) ? gitDir : path.resolve(wt, gitDir);
  fs.writeFileSync(path.join(absGit, 'paseo-task-guard.json'), JSON.stringify({ version: 1, taskId: 'lease:bg', role: 'gongbu', readOnly: false, sharedWorktree: true, scopes: ['README.md'] }));

  const tmpScratch = path.join(base, 'scratch');
  fs.mkdirSync(tmpScratch, { recursive: true });
  assert.equal(assessBashWriteEscape(`cd ${tmpScratch} && sed -i '' 's/a/b/' localfile`, wt), null);
  assert.equal(assessBashWriteEscape(`cd ${tmpScratch} && echo hi > out.txt`, wt), null);
  assert.equal(assessBashWriteEscape('cd /tmp/a && echo x > unit.mjs', wt), null);

  // Relative write into non-tmp outside path, variable cd, skipped cd, or conditional/failed cd (;, \n, ||) remain blocked
  const nonTmpDir = path.join('/nonexistent-outside-root', 'sub');
  assert.equal(assessBashWriteEscape(`cd ${nonTmpDir} && rm file`, wt)?.reasonCode, 'task_bash_scope_escape');
  assert.equal(assessBashWriteEscape('cd $VAR && rm file', wt)?.reasonCode, 'task_bash_scope_escape');
  assert.equal(assessBashWriteEscape(`cd ${tmpScratch}/missing; sed -i '' 's/a/b/' secret.txt`, wt)?.reasonCode, 'task_bash_scope_escape');
  assert.equal(assessBashWriteEscape(`cd ${tmpScratch}/missing || sed -i '' 's/a/b/' secret.txt`, wt)?.reasonCode, 'task_bash_scope_escape');
  assert.equal(assessBashWriteEscape(`cd ${tmpScratch} && true || rm secret.txt`, wt)?.reasonCode, 'task_bash_scope_escape');
  assert.equal(assessBashWriteEscape(`cd ${tmpScratch}\nrm secret.txt`, wt)?.reasonCode, 'task_bash_scope_escape');
  assert.equal(assessBashWriteEscape("false && cd /tmp && true; sed -i '' 's/a/b/' secret.txt", wt)?.reasonCode, 'task_bash_scope_escape');
  assert.equal(assessBashWriteEscape('false && cd /tmp && true || echo x > secret.txt', wt)?.reasonCode, 'task_bash_scope_escape');
  assert.equal(assessBashWriteEscape("cd /tmp; sed -i '' 's/a/b/' secret.txt", wt)?.reasonCode, 'task_bash_scope_escape');
  assert.equal(assessBashWriteEscape("cd /tmp/a; sed -i '' 's/a/b/' secret.txt", wt)?.reasonCode, 'task_bash_scope_escape');
});

test('SCEN-CIR-06: docs aligned, links valid, ARCHITECTURE.md untouched, zero new server TS files, D7 LOC <= 13312', () => {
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
    assert.match(text, /paseo-recon-/);
    assert.match(text, /reader_dirty_violation/);
    assert.match(text, /resolveIsolatedReconMode/);
  }
  assert.match(fs.readFileSync(docs[0], 'utf8'), /marks missing signals `?UNVERIFIED`?/);
  assert.equal(git(REPO_ROOT, ['diff', '--name-only', 'main', '--', 'docs/ARCHITECTURE.md']), '');
  const baseTs = git(REPO_ROOT, ['ls-tree', '--name-only', 'main', 'skills/paseo-pipeline/plugin/server/']).split('\n').filter((f) => f.endsWith('.ts')).sort();
  const curTs = fs.readdirSync(path.join(PLUGIN_DIR, 'server')).filter((f) => f.endsWith('.ts')).map((f) => `skills/paseo-pipeline/plugin/server/${f}`).sort();
  assert.deepEqual(curTs, baseTs);
  const card = buildScorecard({ cwd: REPO_ROOT, telemetryFile: path.join(os.tmpdir(), 'cir-nonexistent.jsonl') });
  assert.ok(card.d7.productionLoc <= 13312, `D7 LOC ${card.d7.productionLoc} > 13312`);
});
