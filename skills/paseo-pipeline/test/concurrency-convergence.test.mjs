// Regression suite for concurrency & observability convergence fixes:
// 1. Non-blocking async Paseo driver (no spawnSync event-loop freeze on concurrent wait)
// 2. Smart steer in executor (1st local failure steers warm session in-place; 2nd escalates to gaogong)
// 3. Reservation radar in detectWorktreeOverlaps (reads sibling paseo-task-guard.json; land-slice releases lock)
// 4. Aligned freeze-check netSpeedup output & execute/slice telemetry summarization
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  ensureLocalWorkspaceAsync,
  dispatchPaseoAgentAsync,
  waitPaseoAgentAsync,
  sendPaseoPromptAsync,
  getPaseoAgentLogsAsync,
} from '../lib/paseo.mjs';
import { runExecute } from '../lib/executor.mjs';
import { detectWorktreeOverlaps } from '../lib/git.mjs';
import { summarizeTelemetry } from '../lib/telemetry.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PIPELINE_DIR = path.resolve(HERE, '..');
const PIPELINE_RUN = path.join(PIPELINE_DIR, 'pipeline-run.mjs');
const FREEZE_CHECK = path.join(PIPELINE_DIR, 'freeze-check.mjs');

const WORKER_UUID = '11111111-1111-4111-8111-111111111111';

function sh(cwd, ...args) {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'conv-test',
      GIT_AUTHOR_EMAIL: 'conv@test.local',
      GIT_COMMITTER_NAME: 'conv-test',
      GIT_COMMITTER_EMAIL: 'conv@test.local',
    },
  });
  if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  return (res.stdout || '').trim();
}

function initRepo(t, files = {}) {
  const baseTmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-conv-')));
  t.after(() => fs.rmSync(baseTmp, { recursive: true, force: true }));
  const repo = path.join(baseTmp, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  sh(repo, 'init', '-q', '-b', 'main');
  sh(repo, 'config', 'user.email', 'conv@test.local');
  sh(repo, 'config', 'user.name', 'conv-test');
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(repo, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  if (!files['README.md']) fs.writeFileSync(path.join(repo, 'README.md'), '# conv\n');
  sh(repo, 'add', '-A');
  sh(repo, 'commit', '-qm', 'seed');
  return { baseTmp, repo };
}

test('1. Async Paseo driver does not head-of-line block concurrent agent waits', async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-async-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const fakeBin = path.join(tmp, 'bin');
  fs.mkdirSync(fakeBin, { recursive: true });
  const fakePaseo = path.join(fakeBin, 'paseo');
  fs.writeFileSync(fakePaseo, `#!/usr/bin/env node
const args = process.argv.slice(2);
const cmd = args[0];
if (cmd === 'workspace' && args[1] === 'ls') {
  console.log('[]');
} else if (cmd === 'workspace' && args[1] === 'create') {
  console.log(JSON.stringify({ workspaceId: 'ws-async-1' }));
} else if (cmd === 'run') {
  console.log(JSON.stringify({ agentId: 'ag-async-1', status: 'running' }));
} else if (cmd === 'wait') {
  const id = args[1];
  const delay = id === 'slow-agent' ? 350 : 20;
  setTimeout(() => {
    console.log(JSON.stringify({ agentId: id, status: 'idle', message: 'done:' + id }));
  }, delay);
} else if (cmd === 'send') {
  console.log(JSON.stringify({ agentId: args[1], status: 'idle', message: 'steered' }));
} else if (cmd === 'logs') {
  console.log(JSON.stringify([{ text: 'VERDICT: PASS' }]));
} else {
  console.log('{}');
}
`);
  fs.chmodSync(fakePaseo, 0o755);
  const origPath = process.env.PATH;
  process.env.PATH = `${fakeBin}:${origPath}`;
  t.after(() => { process.env.PATH = origPath; });

  const ws = await ensureLocalWorkspaceAsync(tmp, { title: 'async-ws' });
  assert.equal(ws.ok, true);
  assert.equal(ws.workspaceId, 'ws-async-1');

  const disp = await dispatchPaseoAgentAsync({ provider: 'claude', title: 't', prompt: 'hi', workspaceId: ws.workspaceId });
  assert.equal(disp.ok, true);
  assert.equal(disp.agentId, 'ag-async-1');

  // Launch slow wait BEFORE fast wait: fast must settle first because neither blocks the event loop.
  const order = [];
  const t0 = Date.now();
  const [slowRes, fastRes] = await Promise.all([
    waitPaseoAgentAsync('slow-agent', { timeoutSeconds: 5 }).then((r) => { order.push(r.agentId); return r; }),
    waitPaseoAgentAsync('fast-agent', { timeoutSeconds: 5 }).then((r) => { order.push(r.agentId); return r; }),
  ]);
  const elapsed = Date.now() - t0;
  assert.equal(slowRes.ok, true);
  assert.equal(fastRes.ok, true);
  assert.deepEqual(order, ['fast-agent', 'slow-agent'], 'fast-agent must finish before slow-agent without event-loop blocking');
  assert.ok(elapsed < 1500, `expected concurrent wait, elapsed=${elapsed}ms`);

  const sent = await sendPaseoPromptAsync('fast-agent', 'fix test', { wait: true, timeout: 5000 });
  assert.equal(sent.ok, true);
  const logs = await getPaseoAgentLogsAsync('fast-agent');
  assert.equal(logs.ok, true);
  assert.equal(logs.lastText, 'VERDICT: PASS');
});

test('2. Executor steers warm worker in-place on 1st local failure, escalates to gaogong on 2nd, and records execute_run metrics', async (t) => {
  const { baseTmp, repo } = initRepo(t, {
    '.gitignore': '.claude/\n',
    'src/a.mjs': 'export const a = () => 1;\n',
    'src/b.mjs': 'export const b = () => 2;\n',
    'test/a.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { a } from '../src/a.mjs';\ntest('a', () => assert.equal(a(), 1));\n",
    'test/b.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { b } from '../src/b.mjs';\ntest('b', () => assert.equal(b(), 2));\n",
  });
  const chg = path.join(repo, 'openspec', 'changes', 'smart-steer');
  fs.mkdirSync(chg, { recursive: true });
  fs.writeFileSync(path.join(chg, '.openspec.yaml'), 'schema: paseo-tier2\nfanout: true\n');
  fs.writeFileSync(path.join(chg, 'tasks.md'), [
    '- [ ] 1.1 T-01 Upgrade a (fixed on 1st in-place steer)',
    '  - Depends on: none',
    '  - Write scope: src/a.mjs, test/a.test.mjs',
    '  - Entry: src/a.mjs',
    '  - Est: M',
    '  - Review: mechanical',
    '  - Verify with: `node --test test/a.test.mjs`',
    '- [ ] 1.2 T-02 Upgrade b (needs 2nd steer -> gaogong escalation)',
    '  - Depends on: none',
    '  - Write scope: src/b.mjs, test/b.test.mjs',
    '  - Entry: src/b.mjs',
    '  - Est: M',
    '  - Review: mechanical',
    '  - Verify with: `node --test test/b.test.mjs`',
  ].join('\n') + '\n');
  sh(repo, 'add', '-A');
  sh(repo, 'commit', '-qm', 'freeze smart-steer');

  const metricsFile = path.join(baseTmp, 'metrics.jsonl');
  const origTel = process.env.PIPELINE_TELEMETRY;
  const origTelFile = process.env.PIPELINE_TELEMETRY_FILE;
  process.env.PIPELINE_TELEMETRY = 'on';
  process.env.PIPELINE_TELEMETRY_FILE = metricsFile;
  t.after(() => {
    if (origTel === undefined) delete process.env.PIPELINE_TELEMETRY; else process.env.PIPELINE_TELEMETRY = origTel;
    if (origTelFile === undefined) delete process.env.PIPELINE_TELEMETRY_FILE; else process.env.PIPELINE_TELEMETRY_FILE = origTelFile;
  });

  const dispatches = [];
  const steers = [];
  const agentWorktree = new Map();
  let nextId = 1;

  const commitAs = (cwd, role, msg) => {
    sh(cwd, 'add', '-A');
    const c = spawnSync('git', ['commit', '-qm', msg, '-m', `Pipeline-Role: ${role}`], {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, PASEO_AGENT_ID: WORKER_UUID },
    });
    if (c.status !== 0) throw new Error(c.stderr || c.stdout);
  };

  const paseoStyleDriver = {
    async ensureWorkspace(dir) {
      return { ok: true, workspaceId: `ws-${path.basename(dir)}` };
    },
    async dispatchAgent({ role, cwd, labels }) {
      const taskId = labels['pipeline.task'];
      const id = `ag-${nextId++}-${taskId}-${role}`;
      dispatches.push({ id, taskId, role });
      agentWorktree.set(id, { cwd, taskId, role });
      if (taskId === 'T-01') {
        // Initial gongbu attempt fails verify (returns 999 instead of 10)
        fs.writeFileSync(path.join(cwd, 'src/a.mjs'), 'export const a = () => 999;\n');
        fs.writeFileSync(path.join(cwd, 'test/a.test.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { a } from '../src/a.mjs';\ntest('a', () => assert.equal(a(), 10));\n");
        commitAs(cwd, role, 'feat(T-01): broken initial');
      } else if (taskId === 'T-02' && role !== 'gaogong') {
        // Initial gongbu attempt fails verify
        fs.writeFileSync(path.join(cwd, 'src/b.mjs'), 'export const b = () => 888;\n');
        fs.writeFileSync(path.join(cwd, 'test/b.test.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { b } from '../src/b.mjs';\ntest('b', () => assert.equal(b(), 20));\n");
        commitAs(cwd, role, 'feat(T-02): broken initial');
      } else if (taskId === 'T-02' && role === 'gaogong') {
        // Escalated gaogong fixes T-02 cleanly
        fs.writeFileSync(path.join(cwd, 'src/b.mjs'), 'export const b = () => 20;\n');
        commitAs(cwd, 'gaogong', 'fix(T-02): gaogong fix');
      }
      return { ok: true, agentId: id };
    },
    async waitAgent(id) {
      return { ok: true, agentId: id, status: 'idle', message: 'done' };
    },
    async sendPrompt(id) {
      const meta = agentWorktree.get(id);
      steers.push({ id, taskId: meta.taskId, role: meta.role });
      if (meta.taskId === 'T-01') {
        // T-01 recovers on 1st in-place steer without losing warm session!
        fs.writeFileSync(path.join(meta.cwd, 'src/a.mjs'), 'export const a = () => 10;\n');
        commitAs(meta.cwd, meta.role, 'fix(T-01): in-place steer fix');
      } else if (meta.taskId === 'T-02') {
        // T-02 still fails on 1st in-place steer -> forces 2nd steer escalation to gaogong
        fs.writeFileSync(path.join(meta.cwd, 'src/b.mjs'), 'export const b = () => 777;\n');
        commitAs(meta.cwd, meta.role, 'fix(T-02): still broken after 1st steer');
      }
      return { ok: true, agentId: id, status: 'idle', message: 'steered' };
    },
  };

  const out = await runExecute({
    changeDir: chg, mode: 'light', workerCap: 2, maxSteers: 2, base: 'main', driver: paseoStyleDriver,
  });
  assert.equal(out.ok, true, JSON.stringify(out, null, 2));
  assert.equal(out.allDone, true);

  const t1 = out.taskOutcomes.find((o) => o.taskId === 'T-01');
  const t2 = out.taskOutcomes.find((o) => o.taskId === 'T-02');
  assert.equal(t1.steered, 1);
  assert.equal(t1.role, 'gongbu', 'T-01 must remain gongbu after 1st in-place steer');
  assert.equal(t1.escalated, false, 'T-01 1st local failure must steer warm worker in-place without escalating');
  assert.equal(dispatches.filter((d) => d.taskId === 'T-01').length, 1, 'T-01 must not cold-spawn a 2nd agent');
  assert.equal(steers.filter((s) => s.taskId === 'T-01').length, 1, 'T-01 must receive 1 in-place sendPrompt');

  assert.equal(t2.steered, 2);
  assert.equal(t2.escalated, true, 'T-02 2nd failure must escalate to gaogong');
  assert.equal(t2.role, 'gaogong');
  assert.equal(steers.filter((s) => s.taskId === 'T-02').length, 1, 'T-02 tries in-place steer once before escalating');
  assert.ok(dispatches.some((d) => d.taskId === 'T-02' && d.role === 'gaogong'), 'T-02 must dispatch gaogong on 2nd steer');

  assert.equal(typeof out.metrics?.durationMs, 'number');
  assert.equal(typeof out.metrics?.taskWallSumMs, 'number');
  const summary = summarizeTelemetry({ days: 7, file: metricsFile });
  assert.equal(summary.execute.runs, 1);
  assert.equal(summary.execute.passed, 1);
  assert.ok(summary.execute.p50Ms !== null);
});

test('3. Reservation radar blocks overlapping in-flight guarded slices before any file edit, and land-slice releases the lock', (t) => {
  const { baseTmp, repo } = initRepo(t, {
    'package.json': JSON.stringify({ name: 'radar-app', type: 'module', scripts: { test: 'node --test test/*.test.mjs' } }),
    'src/catalog/items.mjs': 'export const listItems = () => ["a"];\n',
    'src/reports/summary.mjs': 'export const summary = () => 1;\n',
    'test/items.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { listItems } from '../src/catalog/items.mjs';\ntest('items', () => assert.deepEqual(listItems(), ['a']));\n",
  });
  const metricsFile = path.join(baseTmp, 'slice-metrics.jsonl');
  const env = { ...process.env, PIPELINE_TELEMETRY: 'on', PIPELINE_TELEMETRY_FILE: metricsFile };

  // Dispatch slice-a reserving directory `src/catalog` (clean worktree: zero commits, zero dirty files!)
  const prepA = spawnSync(process.execPath, [
    PIPELINE_RUN, 'dispatch-slice', 'catalog-dir', '--goal', 'refactor catalog', '--scope', 'src/catalog,test/items.test.mjs',
    '--verify', 'node --test test/items.test.mjs', '--prepare-only', '--json',
  ], { cwd: repo, encoding: 'utf8', env });
  assert.equal(prepA.status, 0, prepA.stdout + prepA.stderr);
  const dataA = JSON.parse(prepA.stdout);
  assert.ok(fs.existsSync(dataA.guardPath));

  // Narrower overlapping slice `src/catalog/items.mjs` MUST be blocked immediately (exit 40) via reserved guard scope
  const blockedNarrow = spawnSync(process.execPath, [
    PIPELINE_RUN, 'dispatch-slice', 'catalog-items', '--goal', 'tweak items', '--scope', 'src/catalog/items.mjs', '--prepare-only', '--json',
  ], { cwd: repo, encoding: 'utf8', env });
  assert.equal(blockedNarrow.status, 40, `expected exit 40 on reserved overlap: ${blockedNarrow.stdout}`);
  const narrowOut = JSON.parse(blockedNarrow.stdout);
  assert.equal(narrowOut.stage, 'radar');
  assert.deepEqual(narrowOut.overlaps[0].reserved, ['src/catalog']);

  // Broader parent scope `src` MUST also be blocked immediately
  const blockedBroad = spawnSync(process.execPath, [
    PIPELINE_RUN, 'dispatch-slice', 'all-src', '--goal', 'sweep src', '--scope', 'src', '--prepare-only', '--json',
  ], { cwd: repo, encoding: 'utf8', env });
  assert.equal(blockedBroad.status, 40, `expected exit 40 on parent scope overlap: ${blockedBroad.stdout}`);

  // Direct detectWorktreeOverlaps API also surfaces reserved scope
  const directRadar = detectWorktreeOverlaps({ cwd: repo, base: 'main', targetFiles: ['src/catalog/items.mjs'] });
  assert.equal(directRadar.overlaps.length, 1);
  assert.equal(directRadar.overlaps[0].branch, 'slice/catalog-dir');
  assert.deepEqual(directRadar.overlaps[0].reserved, ['src/catalog']);

  // Disjoint slice `src/reports/summary.mjs` succeeds cleanly in parallel!
  const prepB = spawnSync(process.execPath, [
    PIPELINE_RUN, 'dispatch-slice', 'reports-fix', '--goal', 'upgrade summary', '--scope', 'src/reports/summary.mjs', '--prepare-only', '--json',
  ], { cwd: repo, encoding: 'utf8', env });
  assert.equal(prepB.status, 0, prepB.stdout + prepB.stderr);

  // Commit in slice-a and land WITHOUT --cleanup -> guard file must be removed so subsequent slice is unblocked
  fs.writeFileSync(path.join(dataA.worktree, 'src/catalog/items.mjs'), 'export const listItems = () => ["a", "b"];\n');
  fs.writeFileSync(path.join(dataA.worktree, 'test/items.test.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { listItems } from '../src/catalog/items.mjs';\ntest('items', () => assert.deepEqual(listItems(), ['a', 'b']));\n");
  sh(dataA.worktree, 'add', '-A');
  sh(dataA.worktree, 'commit', '-qm', 'feat: list two items');

  const landed = spawnSync(process.execPath, [
    PIPELINE_RUN, 'land-slice', 'slice/catalog-dir', '--base', 'main', '--verify', 'node --test test/items.test.mjs', '--json',
  ], { cwd: repo, encoding: 'utf8', env });
  assert.equal(landed.status, 0, landed.stdout + landed.stderr);
  assert.equal(fs.existsSync(dataA.guardPath), false, 'land-slice must release paseo-task-guard.json even without --cleanup');

  // Now a follow-up slice on src/catalog/items.mjs is no longer blocked by the landed worktree
  const followup = spawnSync(process.execPath, [
    PIPELINE_RUN, 'dispatch-slice', 'catalog-v2', '--goal', 'followup catalog', '--scope', 'src/catalog/items.mjs', '--prepare-only', '--json',
  ], { cwd: repo, encoding: 'utf8', env });
  assert.equal(followup.status, 0, `expected unblocked after landing: ${followup.stdout + followup.stderr}`);

  const summary = summarizeTelemetry({ days: 7, file: metricsFile });
  assert.equal(summary.slices.prepared, 3);
  assert.equal(summary.slices.landed, 1);
  assert.ok(summary.slices.landP50Ms !== null);
});

test('4. freeze-check surfaces netSpeedup consistently and report renders execute/slice telemetry', (t) => {
  const { baseTmp, repo } = initRepo(t, {
    'src/skel.mjs': 'export const api = () => 0;\n',
    'src/a.mjs': 'export const a = 1;\n',
    'src/b.mjs': 'export const b = 2;\n',
    'src/c.mjs': 'export const c = 3;\n',
    'src/sink.mjs': 'export const s = 4;\n',
    'test/skel.test.mjs': "import test from 'node:test'; test('s', () => {});\n",
    'test/a.test.mjs': "import test from 'node:test'; test('a', () => {});\n",
    'test/b.test.mjs': "import test from 'node:test'; test('b', () => {});\n",
    'test/c.test.mjs': "import test from 'node:test'; test('c', () => {});\n",
    'test/sink.test.mjs': "import test from 'node:test'; test('sink', () => {});\n",
  });
  const chg = path.join(repo, 'openspec', 'changes', 'marginal-roi');
  fs.mkdirSync(path.join(chg, 'specs', 'core'), { recursive: true });
  fs.writeFileSync(path.join(chg, '.openspec.yaml'), 'schema: paseo-pipeline\n');
  fs.writeFileSync(path.join(chg, 'proposal.md'), '## Why\ntest\n\n## What Changes\n- R1\n');
  fs.writeFileSync(path.join(chg, 'specs', 'core', 'spec.md'), '## Purpose\nProvides marginal ROI check.\n\n## ADDED Requirements\n### Requirement: Core\nThe system SHALL work.\n#### Scenario: SCEN-MR-01\n- WHEN run\n- THEN ok\n');
  fs.writeFileSync(path.join(chg, 'acceptance.md'), [
    '| Scenario | Entry | Tasks | Verify | Required | Result | Evidence |',
    '|---|---|---|---|---|---|---|',
    '| SCEN-MR-01 | src/a.mjs | T-01 | node --test test/a.test.mjs | yes | PENDING | pending |',
  ].join('\n'));
  fs.writeFileSync(path.join(chg, 'tasks.md'), [
    '- [ ] 1.1 T-00 Skeleton',
    '  - Kind: skeleton',
    '  - Write scope: src/skel.mjs, test/skel.test.mjs',
    '  - Interface: src/skel.mjs#api',
    '  - Review: mechanical',
    '  - Verify with: `node --test test/skel.test.mjs`',
    '- [ ] 1.2 T-01 Alpha',
    '  - Uses: T-00',
    '  - Write scope: src/a.mjs, test/a.test.mjs',
    '  - Entry: src/a.mjs',
    '  - Verify with: `node --test test/a.test.mjs`',
    '  - Scenarios: SCEN-MR-01',
    '- [ ] 1.3 T-02 Beta',
    '  - Uses: T-00',
    '  - Write scope: src/b.mjs, test/b.test.mjs',
    '  - Review: mechanical',
    '  - Verify with: `node --test test/b.test.mjs`',
    '- [ ] 1.4 T-03 Gamma',
    '  - Uses: T-00',
    '  - Write scope: src/c.mjs, test/c.test.mjs',
    '  - Review: mechanical',
    '  - Verify with: `node --test test/c.test.mjs`',
    '- [ ] 2.1 T-04 Sink',
    '  - Depends on: T-00, T-01, T-02, T-03',
    '  - Write scope: src/sink.mjs, test/sink.test.mjs',
    '  - Review: mechanical',
    '  - Verify with: `node --test test/sink.test.mjs`',
  ].join('\n'));

  // JSON output always includes netSpeedup even without --explain/--light
  const jsonRes = spawnSync(process.execPath, [FREEZE_CHECK, chg, '--structural', '--json'], {
    cwd: repo, encoding: 'utf8', env: { ...process.env, PIPELINE_TELEMETRY: 'off' },
  });
  assert.equal(jsonRes.status, 0, jsonRes.stdout + jsonRes.stderr);
  const parsed = JSON.parse(jsonRes.stdout);
  assert.equal(parsed.route, 'pipeline');
  assert.equal(typeof parsed.netSpeedup, 'number');
  assert.ok(parsed.netSpeedup >= 1.0 && parsed.netSpeedup < 1.25);
  assert.ok(parsed.advisories.some((a) => /ADVISORY_NET_SPEEDUP_LOW: marginal netSpeedup=.*dispatch-slice/.test(a)));

  // Text output aligns [ROUTE] with marginal netSpeedup note
  const textRes = spawnSync(process.execPath, [FREEZE_CHECK, chg, '--structural'], {
    cwd: repo, encoding: 'utf8', env: { ...process.env, PIPELINE_TELEMETRY: 'off' },
  });
  assert.equal(textRes.status, 0, textRes.stdout + textRes.stderr);
  assert.match(textRes.stdout, /netSpeedup=\d+\.\d+/);
  assert.match(textRes.stdout, /\[ROUTE\] pipeline: marginal netSpeedup=/);

  // Report CLI renders execute & slice_land telemetry lines
  const mFile = path.join(baseTmp, 'report.jsonl');
  const now = Date.now();
  fs.writeFileSync(mFile, [
    { ts: now - 3000, event: 'execute_run', tier: '2', ok: true, verdict: 'light', count: 3, durationMs: 12000, speedupX: 1.9, repo: 'demo' },
    { ts: now - 2000, event: 'slice_dispatch', tier: '2', ok: true, verdict: 'dispatched', count: 2, durationMs: 400, repo: 'demo' },
    { ts: now - 1000, event: 'slice_land', tier: '2', ok: true, verdict: 'landed', reasonCode: 'clean', durationMs: 3500, repo: 'demo' },
  ].map((r) => JSON.stringify(r)).join('\n') + '\n');
  const rep = spawnSync(process.execPath, [PIPELINE_RUN, 'report', '--days', '7'], {
    cwd: repo, encoding: 'utf8', env: { ...process.env, PIPELINE_TELEMETRY_FILE: mFile },
  });
  assert.equal(rep.status, 0, rep.stderr);
  assert.match(rep.stdout, /- execute: runs=1 \(pass=1, fail=0\) p50=12\.0s avg_speedup=1\.9x/);
  assert.match(rep.stdout, /- slices: dispatched=1 prepared=0 landed=1 failed=0 land_p50=3\.5s/);
});
