import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { isBusyWaitPolling } from '../lib/bash-guard.mjs';
import { CHANGE_STATE_FILE, readChangeState, readChangeWorkflow, writeChangeWorkflow } from '../lib/change-state.mjs';
import { buildScorecard, renderScorecardMarkdown } from '../lib/scorecard.mjs';
import { checkContractStructure } from '../lib/openspec.mjs';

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

let outDir;
let cfgMod;
let stateMod;
let guardsMod;
let schedMod;
let watchdogMod;
let toolsMod;

before(() => {
  const req = createRequire(path.join(PLUGIN_DIR, 'package.json'));
  const ts = req('typescript');
  outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-w2a3-build-'));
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
  schedMod = load(path.join(outDir, 'server', 'scheduler.js'));
  watchdogMod = load(path.join(outDir, 'server', 'watchdog.js'));
  toolsMod = load(path.join(outDir, 'server', 'tools.js'));
});

after(() => { if (outDir) fs.rmSync(outDir, { recursive: true, force: true }); });

function git(cwd, args) {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();
}

function makeTempRepo(t, prefix = 'paseo-w2a3-') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'repo');
  const home = path.join(dir, 'home');
  const telemetryFile = path.join(dir, 'telemetry.jsonl');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'app.mjs'), 'export const v = 1;\n');
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'demo', scripts: { test: 'node -e "process.exit(0)"' } }));
  git(repo, ['init', '-b', 'main']);
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'init']);
  const stateFile = path.join(home, 'pipeline-control-state.json');
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({
    daemon: {
      agentProfiles: [
        { id: 'agent_profile_gongbu', name: 'gongbu', provider: 'claude', model: 'flash' },
        { id: 'agent_profile_chanpin', name: 'chanpin', provider: 'claude', model: 'flash', modeId: 'plan' },
        { id: 'agent_profile_anchasi', name: 'anchasi', provider: 'codex', model: 'gpt-5' },
      ],
    },
  }));
  const prevEnv = {
    PASEO_HOME: process.env.PASEO_HOME,
    PIPELINE_CONTROL_STATE_FILE: process.env.PIPELINE_CONTROL_STATE_FILE,
    PIPELINE_TELEMETRY: process.env.PIPELINE_TELEMETRY,
    PIPELINE_TELEMETRY_FILE: process.env.PIPELINE_TELEMETRY_FILE,
  };
  process.env.PASEO_HOME = home;
  process.env.PIPELINE_CONTROL_STATE_FILE = stateFile;
  process.env.PIPELINE_TELEMETRY = '1';
  process.env.PIPELINE_TELEMETRY_FILE = telemetryFile;
  t.after(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });
  return { dir, repo, home, telemetryFile, stateFile };
}

function readTelemetry(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

function makeFakePaseo(created = [], queuedMsgs = [], timelineText = '') {
  let seq = 0;
  return {
    workspaces: {
      open: async (wt) => ({
        id: `ws-${path.basename(wt)}`,
        agents: {
          create: async (opts) => {
            const id = `agent-${++seq}`;
            created.push({ id, ...opts });
            return { id, workspaceId: `ws-${path.basename(wt)}` };
          },
        },
      }),
    },
    agents: {
      ref: (id) => ({
        send: async (msg, opts) => { queuedMsgs.push({ id, msg, opts }); },
        refresh: async () => ({ agent: { status: 'idle' } }),
        timeline: {
          refetch: async () => ({
            entries: timelineText ? [{ timestamp: Date.now(), item: { type: 'assistant_message', text: timelineText } }] : [],
          }),
        },
      }),
    },
  };
}

test('SCEN-W2A3-01: isBusyWaitPolling blocks pure Node/Python timer waits >=15s and allows real scripts', () => {
  // Blocked pure Node setTimeout waits (including console.log/stdout/exit, underscores, products)
  assert.equal(isBusyWaitPolling(`node -e 'setTimeout(()=>console.log("waited 120s"),120000)'`), true);
  assert.equal(isBusyWaitPolling(`node -e 'setTimeout(()=>{console.log("a, b"); process.exit(0);}, 15_000)'`), true);
  assert.equal(isBusyWaitPolling(`node --eval "setTimeout(()=>process.stdout.write('ok'), 2*60*1000)"`), true);
  assert.equal(isBusyWaitPolling(`node -e 'setTimeout(function(){}, 120*1000)'`), true);
  assert.equal(isBusyWaitPolling(`node -e "setTimeout(()=>{}, 180000)"`), true);
  // Blocked standalone Atomics.wait >=15000ms (including inline allocation)
  assert.equal(isBusyWaitPolling(`node -e 'const b=new Int32Array(new SharedArrayBuffer(4));Atomics.wait(b,0,0,15000)'`), true);
  assert.equal(isBusyWaitPolling(`node -e 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,15000)'`), true);
  assert.equal(isBusyWaitPolling(`node -e 'Atomics.wait(buf, 0, 0, 2*60*1000)'`), true);
  // Blocked pure Python time.sleep >=15s
  assert.equal(isBusyWaitPolling(`python3 -c 'import time; time.sleep(30)'`), true);
  assert.equal(isBusyWaitPolling(`python -c "import time; time.sleep(20); print('done')"`), true);
  assert.equal(isBusyWaitPolling(`python3 -c 'from time import sleep; sleep(2*10); print("ok")'`), true);

  // Allowed short delays (<15s / <15000ms)
  assert.equal(isBusyWaitPolling(`node -e 'setTimeout(()=>console.log("short"), 5000)'`), false);
  assert.equal(isBusyWaitPolling(`node -e 'Atomics.wait(buf, 0, 0, 1000)'`), false);
  assert.equal(isBusyWaitPolling(`python3 -c 'import time; time.sleep(5)'`), false);

  // Allowed real I/O, tool logic, and arbitrary callbacks
  assert.equal(isBusyWaitPolling(`node -e "setTimeout(()=>run(), 180000)"`), false);
  assert.equal(isBusyWaitPolling(`node -e "const fs=require('fs'); setTimeout(()=>{}, 20000)"`), false);
  assert.equal(isBusyWaitPolling(`node -e "fetch('http://localhost:3000'); setTimeout(()=>{}, 20000)"`), false);
  assert.equal(isBusyWaitPolling(`python3 -c "import time, os; time.sleep(20)"`), false);
  assert.equal(isBusyWaitPolling(`python3 -c "import time; time.sleep(20); open('x').read()"`), false);
});

test('SCEN-W2A3-02: wave_dispatch returns yield_turn handoff contract and toolReminder names both tools', async (t) => {
  const { repo, home, telemetryFile } = makeTempRepo(t);
  const wt = path.join(path.dirname(repo), 'repo-wt-yield');
  git(repo, ['worktree', 'add', '-q', '-b', 'feat/yield', wt, 'main']);
  const created = [];
  const paseo = makeFakePaseo(created);
  const store = new stateMod.ControlStateStore(home);
  const waveDispatch = toolsMod.createPipelineTools(store).find((x) => x.name === 'wave_dispatch');

  // Single-task chanpin recon
  const reconRes = await waveDispatch.execute(
    { slug: 'recon-one', goal: 'inspect repo', role: 'chanpin', cwd: wt },
    { agent: { id: 'coord-1', cwd: wt, provider: 'claude', metadata: {} }, paseo },
  );
  assert.equal(reconRes.isError, undefined);
  assert.equal(reconRes.structuredContent.nextAction, 'yield_turn');
  assert.equal(reconRes.structuredContent.resume, 'automatic');
  assert.equal(reconRes.structuredContent.requiresUserInput, false);
  assert.match(reconRes.structuredContent.guidance, /end your turn without sleeping or polling/i);
  assert.match(reconRes.text, /end your turn without sleeping or polling/i);

  // Single-task writer
  const writerRes = await waveDispatch.execute(
    { slug: 'fix-app', goal: 'update app', scope: ['src/app.mjs'], role: 'gongbu', cwd: wt },
    { agent: { id: 'coord-1', cwd: wt, provider: 'claude', metadata: {} }, paseo },
  );
  assert.equal(writerRes.isError, undefined);
  assert.equal(writerRes.structuredContent.nextAction, 'yield_turn');
  assert.equal(writerRes.structuredContent.resume, 'automatic');
  assert.equal(writerRes.structuredContent.requiresUserInput, false);
  assert.match(writerRes.text, /end your turn without sleeping or polling/i);

  // Batch dispatch
  const batchRes = await waveDispatch.execute(
    {
      cwd: wt,
      tasks: [
        { slug: 't-a', goal: 'edit a', scope: ['src/a.mjs'], role: 'gongbu' },
        { slug: 't-b', goal: 'edit b', scope: ['src/b.mjs'], role: 'gongbu' },
      ],
    },
    { agent: { id: 'coord-1', cwd: wt, provider: 'claude', metadata: {} }, paseo },
  );
  assert.equal(batchRes.isError, undefined);
  assert.equal(batchRes.structuredContent.nextAction, 'yield_turn');
  assert.equal(batchRes.structuredContent.resume, 'automatic');
  assert.equal(batchRes.structuredContent.requiresUserInput, false);
  assert.match(batchRes.text, /end your turn without sleeping or polling/i);

  // guards.ts toolReminder names both slice_review and wave_dispatch
  const opened = guardsMod.evaluateAgentOpenBefore(
    {
      agentId: 'coord-2', cwd: wt, provider: 'claude', background: false, purpose: 'interactive',
      capabilities: { tools: true, appendSystemPrompt: true },
      tools: [], appendSystemPrompt: [],
      metadata: {},
    },
    [{ name: 'change_start' }, { name: 'wave_dispatch' }, { name: 'slice_review' }, { name: 'wave_status' }],
  );
  assert.ok(opened.appendSystemPrompt.some((p) => /After slice_review or wave_dispatch succeeds, end your turn/i.test(p)));
  assert.ok(readTelemetry(telemetryFile).some((r) => r.event === 'wave_plan' && r.verdict === 'scheduled'));
});

test('SCEN-W2A3-03: continuous workflow persists in paseo-change-state.json and wave_status returns auto_ship_local_and_continue on final PASS', async (t) => {
  const { repo, home } = makeTempRepo(t);
  const paseo = makeFakePaseo();
  const store = new stateMod.ControlStateStore(home);
  const tools = toolsMod.createPipelineTools(store);
  const changeStart = tools.find((x) => x.name === 'change_start');
  const waveStatus = tools.find((x) => x.name === 'wave_status');

  // change_start with continuous: true
  const startCont = await changeStart.execute(
    { slug: 'cont-a', goal: 'intermediate continuous change', size: 'lite', continuous: true, cwd: repo },
    { agent: { id: 'coord-cont', cwd: repo, provider: 'claude', metadata: {} }, paseo },
  );
  assert.equal(startCont.isError, undefined);
  assert.equal(startCont.structuredContent.continuous, true);
  const wtCont = startCont.structuredContent.worktree;
  const gitDirCont = path.resolve(wtCont, git(wtCont, ['rev-parse', '--git-dir']));
  assert.equal(cfgMod.readChangeWorkflow(gitDirCont)?.continuous, true);
  assert.equal(readChangeWorkflow(gitDirCont)?.continuous, true);
  assert.equal(readChangeState(gitDirCont).workflow?.continuous, true);
  const stateJson = JSON.parse(fs.readFileSync(path.join(gitDirCont, CHANGE_STATE_FILE), 'utf8'));
  assert.equal(stateJson.workflow.continuous, true);
  assert.equal(typeof stateJson.workflow.updatedAt, 'string');

  // Simulate final PASS review completion and consume via wave_status
  const shaCont = git(wtCont, ['rev-parse', 'HEAD']);
  store.upsertReview({
    key: store.reviewKey(repo, 'feat/cont-a', shaCont),
    repoRoot: repo, sourceWorktree: wtCont, reviewWorktree: wtCont, workspaceId: null,
    branch: 'feat/cont-a', baseBranch: 'main', sha: shaCont, change: null,
    agentId: 'rev-cont', parentAgentId: 'coord-cont', providerPair: 'codex/gpt-5',
    status: 'completed', verdict: 'PASS', incremental: false, round: 1,
    createdAt: Date.now(), updatedAt: Date.now(),
    result: { report: 'PASS', completedAt: Date.now() },
  });
  const consumedCont = await waveStatus.execute(
    { consumeReviewAgentId: 'rev-cont' },
    { agent: { id: 'coord-cont', cwd: wtCont, provider: 'claude', metadata: {} }, paseo },
  );
  assert.equal(consumedCont.structuredContent.nextAction, 'auto_ship_local_and_continue');
  assert.equal(consumedCont.structuredContent.continuous, true);
  assert.match(consumedCont.structuredContent.shipLocalCommand, /tier2-ship main --auto-verify --closure --cleanup/);
  assert.doesNotMatch(consumedCont.structuredContent.shipLocalCommand, /git push/);
  assert.ok(consumedCont.structuredContent.proofOfWorkCommand);
  assert.match(consumedCont.structuredContent.guidance, /do NOT git push/i);

  // CLI writeChangeWorkflow(false) switches back to ready_for_delivery_confirmation
  writeChangeWorkflow(gitDirCont, { continuous: false });
  assert.equal(cfgMod.readChangeWorkflow(gitDirCont)?.continuous, false);
  store.upsertReview({
    key: store.reviewKey(repo, 'feat/cont-a', shaCont),
    repoRoot: repo, sourceWorktree: wtCont, reviewWorktree: wtCont, workspaceId: null,
    branch: 'feat/cont-a', baseBranch: 'main', sha: shaCont, change: null,
    agentId: 'rev-noncont', parentAgentId: 'coord-cont', providerPair: 'codex/gpt-5',
    status: 'completed', verdict: 'PASS', incremental: false, round: 1,
    createdAt: Date.now(), updatedAt: Date.now(),
    result: { report: 'PASS', completedAt: Date.now() },
  });
  const consumedNonCont = await waveStatus.execute(
    { consumeReviewAgentId: 'rev-noncont' },
    { agent: { id: 'coord-cont', cwd: wtCont, provider: 'claude', metadata: {} }, paseo },
  );
  assert.equal(consumedNonCont.structuredContent.nextAction, 'ready_for_delivery_confirmation');
  assert.equal(consumedNonCont.structuredContent.shipLocalCommand, undefined);
});

test('SCEN-W2A3-04: STOP_SIGNAL_RE scopes to stripped tail and auditMainSessionTurn auto-continues uncommitted real dirty edits', async (t) => {
  const { repo, home, telemetryFile } = makeTempRepo(t);
  const wt = path.join(path.dirname(repo), 'repo-wt-dirty');
  git(repo, ['worktree', 'add', '-q', '-b', 'feat/dirty', wt, 'main']);
  const head = git(wt, ['rev-parse', 'HEAD']);
  const store = new stateMod.ControlStateStore(home);
  store.upsertAgent({
    agentId: 'orch-dirty', parentAgentId: null, workspaceId: null, cwd: wt,
    repoRoot: repo, wtRoot: wt, branch: 'feat/dirty', role: 'shangshu', access: 'reader',
    isOrchestrator: true, managed: false, providerPair: 'claude/opus', title: 'orch',
    activeWorktree: wt, activeWorktreeUpdatedAt: Date.now(), lastTurnHead: head,
    startedAt: Date.now(), lastActivityAt: Date.now(), inTurn: false, stallHandled: false,
  });

  // 1) Clean tree + no new commit -> preserves no_new_commit
  const msgsClean = [];
  const resClean = await watchdogMod.auditMainSessionTurn(
    { id: 'orch-dirty', cwd: wt, provider: 'claude', metadata: {} },
    store.getAgent('orch-dirty'), Date.now(), makeFakePaseo([], msgsClean, 'Done for now.'), store,
  );
  assert.deepEqual(resClean, { audited: true, continued: false, reason: 'no_new_commit' });
  assert.equal(msgsClean.length, 0);

  // 2) Dirty real edit + earlier prose / line-leading historical BLOCKED (and fenced VERDICT: BLOCKED) -> does NOT suppress auto-continue
  fs.writeFileSync(path.join(wt, 'src', 'app.mjs'), 'export const v = 2;\n');
  const proseWithHistoricalBlocked = [
    'Earlier round reported BLOCKED on a missing fixture.',
    '```',
    'VERDICT: BLOCKED',
    '```',
    'BLOCKED was the previous result; all issues are now fixed.',
    'Updated src/app.mjs locally.',
    'Targeted tests passed.',
  ].join('\n');
  const msgsDirty = [];
  const resDirty = await watchdogMod.auditMainSessionTurn(
    { id: 'orch-dirty', cwd: wt, provider: 'claude', metadata: {} },
    store.getAgent('orch-dirty'), Date.now(), makeFakePaseo([], msgsDirty, proseWithHistoricalBlocked), store,
  );
  assert.equal(resDirty.continued, true);
  assert.equal(resDirty.reason, 'uncommitted_edits');
  assert.equal(msgsDirty.length, 1);
  assert.match(msgsDirty[0].msg, /do NOT merge into `main` or git push/i);
  assert.ok(readTelemetry(telemetryFile).some((r) => r.event === 'auto_continue' && r.reason === 'uncommitted_edits' && /^dirty:[0-9a-f]{12}$/.test(r.sha)));

  // 3) Same dirty fingerprint does not loop
  const msgsRepeat = [];
  const resRepeat = await watchdogMod.auditMainSessionTurn(
    { id: 'orch-dirty', cwd: wt, provider: 'claude', metadata: {} },
    store.getAgent('orch-dirty'), Date.now(), makeFakePaseo([], msgsRepeat, 'Continuing.'), store,
  );
  assert.deepEqual(resRepeat, { audited: true, continued: false, reason: 'same_sha_already_continued' });
  assert.equal(msgsRepeat.length, 0);

  // 4) New dirty file + standalone VERDICT: BLOCKED in tail -> DOES halt auto-continue
  fs.writeFileSync(path.join(wt, 'src', 'extra.mjs'), 'export const x = 1;\n');
  const msgsBlocked = [];
  const resBlocked = await watchdogMod.auditMainSessionTurn(
    { id: 'orch-dirty', cwd: wt, provider: 'claude', metadata: {} },
    store.getAgent('orch-dirty'), Date.now(), makeFakePaseo([], msgsBlocked, 'Summary complete.\nVERDICT: BLOCKED - missing credentials'), store,
  );
  assert.deepEqual(resBlocked, { audited: true, continued: false, reason: 'stop_or_question_signal' });
  assert.equal(msgsBlocked.length, 0);
});

test('SCEN-W2A3-05: single-writer overload soft-guidance, bucket grouping, ceshi exemption, and wave_plan telemetry', async (t) => {
  // Unit assertions on scheduler helpers
  const samePkg = schedMod.assessSingleWriterOverload(
    ['packages/server/src/a.ts', 'packages/server/src/b.ts', 'packages/server/test/a.test.ts'],
    'gongbu',
  );
  assert.equal(samePkg.overloaded, false);
  assert.deepEqual(samePkg.buckets, ['packages/server']);

  const crossLayer = schedMod.assessSingleWriterOverload(
    ['packages/server/src/a.ts', 'packages/web/src/b.tsx'],
    'gongbu',
  );
  assert.equal(crossLayer.overloaded, true);
  assert.deepEqual(crossLayer.buckets, ['packages/server', 'packages/web']);

  const ceshiExempt = schedMod.assessSingleWriterOverload(
    ['packages/server/test/1.test.ts', 'packages/web/test/2.test.ts', ...Array.from({ length: 8 }, (_, i) => `test/f${i}.test.ts`)],
    'ceshi',
  );
  assert.equal(ceshiExempt.overloaded, false);

  assert.equal(schedMod.isWaveConcurrentReady([{ dependsOn: [] }, { dependsOn: [] }]), true);
  assert.equal(schedMod.isWaveConcurrentReady([{ dependsOn: ['t01'] }, { dependsOn: ['t01'] }]), true);
  assert.equal(schedMod.isWaveConcurrentReady([{ dependsOn: [] }, { dependsOn: ['t01'] }]), false);
  assert.equal(schedMod.isWaveConcurrentReady([{ dependsOn: [] }]), false);

  // Integration through wave_dispatch
  const { repo, home, telemetryFile } = makeTempRepo(t);
  const wt = path.join(path.dirname(repo), 'repo-wt-overload');
  git(repo, ['worktree', 'add', '-q', '-b', 'feat/overload', wt, 'main']);
  const store = new stateMod.ControlStateStore(home);
  const waveDispatch = toolsMod.createPipelineTools(store).find((x) => x.name === 'wave_dispatch');
  const created = [];
  const paseo = makeFakePaseo(created);

  // Cross-layer without singleWriterReason -> guidance_requested
  const guided = await waveDispatch.execute(
    { slug: 'mono', goal: 'cross-layer edit', scope: ['packages/server/src/a.ts', 'packages/web/src/b.tsx'], role: 'gongbu', cwd: wt },
    { agent: { id: 'coord-o', cwd: wt, provider: 'claude', metadata: {} }, paseo },
  );
  assert.equal(guided.isError, true);
  assert.equal(guided.structuredContent.reasonCode, 'SINGLE_WRITER_OVERLOAD_GUIDANCE');
  assert.deepEqual(guided.structuredContent.buckets, ['packages/server', 'packages/web']);

  // 8 files without singleWriterReason -> guidance_requested
  const guided8 = await waveDispatch.execute(
    { slug: 'mono8', goal: 'many files', scope: Array.from({ length: 8 }, (_, i) => `src/f${i}.mjs`), role: 'gongbu', cwd: wt },
    { agent: { id: 'coord-o', cwd: wt, provider: 'claude', metadata: {} }, paseo },
  );
  assert.equal(guided8.isError, true);
  assert.equal(guided8.structuredContent.reasonCode, 'SINGLE_WRITER_OVERLOAD_GUIDANCE');
  assert.equal(guided8.structuredContent.fileCount, 8);

  // Same cross-layer single writer WITH valid singleWriterReason -> scheduled
  const okReason = await waveDispatch.execute(
    {
      slug: 'mono-ok', goal: 'tightly coupled wire format',
      scope: ['packages/server/src/a.ts', 'packages/web/src/b.tsx'],
      singleWriterReason: 'Tightly coupled wire protocol schema and consumer update',
      role: 'gongbu', cwd: wt,
    },
    { agent: { id: 'coord-o', cwd: wt, provider: 'claude', metadata: {} }, paseo },
  );
  assert.equal(okReason.isError, undefined);
  assert.equal(okReason.structuredContent.nextAction, 'yield_turn');

  const rows = readTelemetry(telemetryFile).filter((r) => r.event === 'wave_plan');
  assert.equal(rows.filter((r) => r.verdict === 'guidance_requested').length, 2);
  assert.equal(rows.filter((r) => r.verdict === 'scheduled' && r.singleWriterOverload === true && r.singleWriterReasonProvided === true).length, 1);
});

test('SCEN-W2A3-06: scorecard aggregates d2.wavePlans honestly and excludes guidance_requested from total', (t) => {
  const { repo, telemetryFile } = makeTempRepo(t);
  // Empty telemetry -> null / UNVERIFIED
  const emptyCard = buildScorecard({ repo, telemetryFile, days: 7 });
  assert.equal(emptyCard.d2.wavePlans.total, 0);
  assert.equal(emptyCard.d2.wavePlans.parallelWaveRate, null);
  assert.match(renderScorecardMarkdown(emptyCard), /\| D2 \| wave concurrency \(parallel \/ overload\) \| UNVERIFIED \/ 0 \|/);

  // Mixed wave_plan rows (use realistic non-tmp repo/cwd so fixture filter keeps them)
  const now = Date.now();
  const realRepoName = 'my-app';
  const realCwd = '/Users/demo/my-app';
  const lines = [
    { ts: now, event: 'wave_plan', verdict: 'guidance_requested', taskCount: 1, concurrentReady: false, singleWriterOverload: true, repo: realRepoName, cwd: realCwd },
    { ts: now, event: 'wave_plan', verdict: 'scheduled', taskCount: 1, concurrentReady: false, singleWriterOverload: true, repo: realRepoName, cwd: realCwd },
    { ts: now, event: 'wave_plan', verdict: 'scheduled', taskCount: 2, concurrentReady: true, singleWriterOverload: false, repo: realRepoName, cwd: realCwd },
    { ts: now, event: 'wave_plan', verdict: 'scheduled', taskCount: 3, concurrentReady: true, singleWriterOverload: false, repo: realRepoName, cwd: realCwd },
  ];
  fs.writeFileSync(telemetryFile, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
  const card = buildScorecard({ telemetryFile, days: 7, now, allRepos: true });
  assert.deepEqual(card.d2.wavePlans, {
    total: 3,
    multiTaskWaves: 2,
    concurrentWaves: 2,
    singleWriterOverloadCount: 1,
    overloadGuidedCount: 1,
    parallelWaveRate: 66.7,
  });
  assert.match(renderScorecardMarkdown(card), /\| D2 \| wave concurrency \(parallel \/ overload\) \| 66\.7% \/ 1 \| waves=3, multi=2, guided=1 \|/);
});

test('SCEN-W2A3-07: paseo-tier2 tasks.md template and schema.yaml include Wave metadata and stay contract-check compatible', () => {
  const tpl = fs.readFileSync(path.join(SKILL_ROOT, 'openspec-schema-tier2', 'templates', 'tasks.md'), 'utf8');
  const schema = fs.readFileSync(path.join(SKILL_ROOT, 'openspec-schema-tier2', 'schema.yaml'), 'utf8');
  assert.match(tpl, /Wave:\s*0\s*\(freeze shared contract\)/);
  assert.match(tpl, /Wave:\s*1\s*\(parallel with T-03\)/);
  assert.match(tpl, /wave_dispatch\(\{\s*tasks:\s*\[\.\.\.\]\s*\}\)/);
  assert.match(schema, /Wave:/);
  assert.match(schema, /Wave 0/);
  const activeDir = path.join(REPO_ROOT, 'openspec', 'changes', 'w2-a3-continuous-wave-planning');
  if (fs.existsSync(activeDir)) {
    const cc = spawnSync(process.execPath, [CLI, 'contract-check', '--change', 'w2-a3-continuous-wave-planning', '--base', 'main', '--cwd', REPO_ROOT, '--json'], { env: GIT_ENV, encoding: 'utf8' });
    assert.equal(cc.status, 0, cc.stderr || cc.stdout);
  } else {
    const archiveRoot = path.join(REPO_ROOT, 'openspec', 'changes', 'archive');
    const archived = fs.existsSync(archiveRoot) ? fs.readdirSync(archiveRoot).find((d) => d.endsWith('-w2-a3-continuous-wave-planning')) : null;
    assert.ok(archived, 'expected w2-a3-continuous-wave-planning in openspec/changes or openspec/changes/archive');
    const res = checkContractStructure({ dir: path.join(archiveRoot, archived), repoRoot: REPO_ROOT, requireFilledFacts: true, checkImmutableOverlap: true, base: 'main' });
    assert.equal(res.ok, true, JSON.stringify(res.errors));
  }
});

test('SCEN-W2A3-08: SKILL.md, plugin/OVERVIEW.md, and principles doc aligned with W2-A3', () => {
  const skill = fs.readFileSync(path.join(SKILL_ROOT, 'SKILL.md'), 'utf8');
  const overview = fs.readFileSync(path.join(PLUGIN_DIR, 'OVERVIEW.md'), 'utf8');
  const principles = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'architecture', 'harness-principles-and-north-star.md'), 'utf8');
  assert.match(skill, /continuous:\s*true/);
  assert.match(skill, /yield_turn/);
  assert.match(skill, /singleWriterReason/);
  assert.match(skill, /detached:\s*true,\s*subscribe:\s*true/);
  assert.match(skill, /list_agent_subscriptions/);
  assert.match(overview, /continuous/);
  assert.match(overview, /yield_turn/);
  assert.match(overview, /singleWriterReason/);
  assert.match(overview, /wave_plan/);
  assert.match(overview, /auto_ship_local_and_continue/);
  assert.match(overview, /dirty:/);
  assert.match(principles, /parallelWaveRate/);
  assert.match(principles, /singleWriterOverloadCount/);
  assert.match(principles, /W2-A3/);
});
