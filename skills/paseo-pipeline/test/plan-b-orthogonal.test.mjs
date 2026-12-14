// Plan B / ADR-0012 Orthogonal Delivery Rigor, Diff-Radius Calibration & Lightweight Concurrency Tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { assessConcurrency } from '../lib/schedule.mjs';
import { parseFanoutManifest, evaluateFanout, runFanout } from '../lib/fanout.mjs';
import { detectWorktreeOverlaps } from '../lib/git.mjs';
import { scanChanges } from '../lib/risk-scan.mjs';
import { assessTierGate, assessStop, takeSnapshot } from '../lib/tier-gate.mjs';
import { runRedProof } from '../lib/oracle-check.mjs';
import { SAFETY_INVARIANT_RULES, PRUNABLE_HEURISTIC_RULES, recordEvent, summarizeTelemetry } from '../lib/telemetry.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PIPELINE_DIR = path.resolve(HERE, '..');
const PIPELINE_RUN = path.join(PIPELINE_DIR, 'pipeline-run.mjs');
const TIER2_VERIFY = path.join(PIPELINE_DIR, 'tier2-verify.mjs');
const TOOL_GUARD = path.join(PIPELINE_DIR, 'hooks', 'tool-guard-hook.mjs');

function sh(cwd, ...args) {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'planb-test',
      GIT_AUTHOR_EMAIL: 'planb@test.local',
      GIT_COMMITTER_NAME: 'planb-test',
      GIT_COMMITTER_EMAIL: 'planb@test.local',
    },
  });
  if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  return (res.stdout || '').trim();
}

function initRepo(t, files = {}) {
  const baseTmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-planb-')));
  t.after(() => fs.rmSync(baseTmp, { recursive: true, force: true }));
  const repo = path.join(baseTmp, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  sh(repo, 'init', '-q', '-b', 'main');
  sh(repo, 'config', 'user.email', 'planb@test.local');
  sh(repo, 'config', 'user.name', 'planb-test');
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(repo, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  if (!files['README.md']) fs.writeFileSync(path.join(repo, 'README.md'), '# test\n');
  sh(repo, 'add', '-A');
  sh(repo, 'commit', '-qm', 'seed');
  const env = { ...process.env, PIPELINE_TELEMETRY: 'off' };
  return { baseTmp, repo, env };
}

function invokeHook(hookScript, payload, env = {}) {
  const res = spawnSync(process.execPath, [hookScript], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, PIPELINE_TELEMETRY: 'off', ...env },
  });
  assert.equal(res.status, 0, res.stderr);
  return res.stdout.trim() ? JSON.parse(res.stdout).hookSpecificOutput : {};
}

test('ADR-0012: assessConcurrency models fixed overhead (netSpeedup), 2-track light waves, and context-hygiene override', () => {
  // 1. 2-track L||L (clawlink Wave 2A||2B / Hardening A1||A2) passes light mode cleanly
  const twoLarge = assessConcurrency([
    { id: 'T-01', est: 'L', depends: [], scope: ['src/transport/aead.swift'] },
    { id: 'T-02', est: 'L', depends: [], scope: ['src/input/tap.swift'] },
  ], { mode: 'light' });
  assert.equal(twoLarge.recommend, 'parallel');
  assert.equal(twoLarge.reason, 'net_speedup_met');
  assert.ok(twoLarge.netSpeedup >= 1.35, `expected >=1.35, got ${twoLarge.netSpeedup}`);

  // 2. 4 tiny S tasks in 2x2 diamond: rawSpeedup=2.0, but full-mode fixed overhead makes netSpeedup < 1.45 -> serial!
  const fourTinyFull = assessConcurrency([
    { id: 'T-01', est: 'S', depends: [], scope: ['src/a.js'] },
    { id: 'T-02', est: 'S', depends: [], scope: ['src/b.js'] },
    { id: 'T-03', est: 'S', depends: ['T-01'], scope: ['src/c.js'] },
    { id: 'T-04', est: 'S', depends: ['T-02'], scope: ['src/d.js'] },
  ], { mode: 'full' });
  assert.equal(fourTinyFull.rawSpeedup, 2);
  assert.equal(fourTinyFull.recommend, 'serial');
  assert.equal(fourTinyFull.reason, 'below_net_speedup');

  // 3. Asymmetric L||M in light mode: netSpeedup=1.32 (<1.35) but totalWeight=7.5 -> contextHygiene override!
  const asymHeavy = assessConcurrency([
    { id: 'T-01', est: 'L', depends: [], scope: ['src/a.js'] },
    { id: 'T-02', est: 'M', depends: [], scope: ['src/b.js'] },
  ], { mode: 'light' });
  assert.equal(asymHeavy.contextHygiene, true);
  assert.equal(asymHeavy.recommend, 'parallel');
  assert.equal(asymHeavy.reason, 'context_hygiene_override');

  // 4. Serial chain (maxWidth=1) -> serial
  const serialChain = assessConcurrency([
    { id: 'T-01', est: 'L', depends: [], scope: ['src/db.ts'] },
    { id: 'T-02', est: 'L', depends: ['T-01'], scope: ['src/db.ts'] },
  ], { mode: 'light' });
  assert.equal(serialChain.recommend, 'serial');
  assert.equal(serialChain.reason, 'insufficient_width');

  // 5. Unordered overlapping scope (including Uses-only pair on same write scope) -> scope_conflict
  const conflict = assessConcurrency([
    { id: 'T-01', est: 'L', depends: [], scope: ['src/shared.ts'] },
    { id: 'T-02', est: 'L', depends: [], scope: ['src/shared.ts'] },
  ], { mode: 'light' });
  assert.equal(conflict.recommend, 'serial');
  assert.equal(conflict.reason, 'scope_conflict');
  assert.deepEqual(conflict.scopeConflicts, ['T-01 <-> T-02']);

  const usesConflict = assessConcurrency([
    { id: 'T-01', est: 'L', depends: [], scope: ['src/shared.ts'] },
    { id: 'T-02', est: 'L', depends: [], uses: ['T-01'], scope: ['src/shared.ts'] },
  ], { mode: 'light' });
  assert.equal(usesConflict.recommend, 'serial');
  assert.equal(usesConflict.reason, 'scope_conflict');
  assert.deepEqual(usesConflict.scopeConflicts, ['T-01 <-> T-02']);
});

test('ADR-0012: Zero-Spec fanout evaluates ROI, runs on isolated integration/<name> without touching main, and closes via tier2-verify', async (t) => {
  const { baseTmp, repo, env } = initRepo(t, {
    '.gitignore': '.claude/\n',
    'src/modA.mjs': 'export const a = () => 1;\n',
    'src/modB.mjs': 'export const b = () => 2;\n',
    'test/modA.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; import { a } from "../src/modA.mjs"; test("a", () => assert.equal(a(), 1));\n',
    'test/modB.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; import { b } from "../src/modB.mjs"; test("b", () => assert.equal(b(), 2));\n',
  });
  const mainBefore = sh(repo, 'rev-parse', 'HEAD');

  const manifest = parseFanoutManifest({
    name: 'wave-ab',
    base: 'main',
    slices: [
      { id: 'T-01', title: 'Upgrade modA', scope: ['src/modA.mjs', 'test/modA.test.mjs'], verify: 'node --test test/modA.test.mjs', est: 'L' },
      { id: 'T-02', title: 'Upgrade modB', scope: ['src/modB.mjs', 'test/modB.test.mjs'], verify: 'node --test test/modB.test.mjs', est: 'L' },
    ],
  });

  // CLI --eval check
  const mPath = path.join(baseTmp, 'manifest.json');
  fs.writeFileSync(mPath, JSON.stringify({
    name: 'wave-ab',
    base: 'main',
    slices: [
      { id: 'T-01', title: 'Upgrade modA', scope: ['src/modA.mjs', 'test/modA.test.mjs'], verify: 'node --test test/modA.test.mjs', est: 'L' },
      { id: 'T-02', title: 'Upgrade modB', scope: ['src/modB.mjs', 'test/modB.test.mjs'], verify: 'node --test test/modB.test.mjs', est: 'L' },
    ],
  }));
  const evalCli = spawnSync(process.execPath, [PIPELINE_RUN, 'fanout', mPath, '--eval', '--cwd', repo, '--json'], { encoding: 'utf8', env });
  assert.equal(evalCli.status, 0, evalCli.stderr);
  const evalOut = JSON.parse(evalCli.stdout);
  assert.equal(evalOut.recommendation, 'parallel');
  assert.equal(evalOut.concurrency.netSpeedup >= 1.35, true);

  // End-to-end Zero-Spec fanout via shared executor.mjs
  const mockDriver = {
    async runTask({ task, worktree }) {
      const commit = (msg) => {
        const res = spawnSync('git', ['commit', '-qm', msg, '-m', 'Pipeline-Role: gongbu'], {
          cwd: worktree,
          encoding: 'utf8',
          env: { ...process.env, PASEO_AGENT_ID: '11111111-1111-4111-8111-111111111111' },
        });
        if (res.status !== 0) throw new Error(res.stderr || res.stdout);
      };
      if (task.id === 'T-01') {
        fs.writeFileSync(path.join(worktree, 'src/modA.mjs'), 'export const a = () => 10;\n');
        fs.writeFileSync(path.join(worktree, 'test/modA.test.mjs'), 'import test from "node:test"; import assert from "node:assert/strict"; import { a } from "../src/modA.mjs"; test("a", () => assert.equal(a(), 10));\n');
        sh(worktree, 'add', '.');
        commit('feat(T-01): modA=10');
      } else {
        fs.writeFileSync(path.join(worktree, 'src/modB.mjs'), 'export const b = () => 20;\n');
        fs.writeFileSync(path.join(worktree, 'test/modB.test.mjs'), 'import test from "node:test"; import assert from "node:assert/strict"; import { b } from "../src/modB.mjs"; test("b", () => assert.equal(b(), 20));\n');
        sh(worktree, 'add', '.');
        commit('feat(T-02): modB=20');
      }
      return { ok: true };
    },
  };

  const prevTel = process.env.PIPELINE_TELEMETRY;
  process.env.PIPELINE_TELEMETRY = 'off';
  let out;
  try {
    out = await runFanout({ manifest, cwd: repo, workerCap: 2, base: 'main', driver: mockDriver });
  } finally {
    if (prevTel === undefined) delete process.env.PIPELINE_TELEMETRY; else process.env.PIPELINE_TELEMETRY = prevTel;
  }
  assert.equal(out.ok, true, JSON.stringify(out, null, 2));
  assert.equal(out.allDone, true);
  assert.equal(out.closure?.kind, 'tier2-verify');
  assert.equal(out.closure?.verdict, 'PASS');
  // Main branch and primary checkout must remain completely untouched
  assert.equal(sh(repo, 'rev-parse', 'HEAD'), mainBefore);
  assert.equal(sh(repo, 'status', '--porcelain=v1'), '');

  // Re-running fanout against completed integration/<name> must refuse overwrite (existing_fanout_state)
  const rerunBlocked = await runFanout({ manifest, cwd: repo, workerCap: 2, base: 'main', driver: mockDriver });
  assert.equal(rerunBlocked.ok, false);
  assert.equal(rerunBlocked.stage, 'existing_fanout_state');

  // Dirty existing integration/<name> worktree must refuse before touching files
  const dirtyManifest = parseFanoutManifest({
    name: 'wave-dirty',
    base: 'main',
    slices: [
      { id: 'T-01', title: 'A', scope: ['src/modA.mjs'], verify: 'node --test test/modA.test.mjs', est: 'L' },
      { id: 'T-02', title: 'B', scope: ['src/modB.mjs'], verify: 'node --test test/modB.test.mjs', est: 'L' },
    ],
  });
  const dirtyWt = path.join(repo, '.claude', 'worktrees', 'integration-wave-dirty');
  fs.mkdirSync(path.dirname(dirtyWt), { recursive: true });
  sh(repo, 'worktree', 'add', '-q', '-b', 'integration/wave-dirty', dirtyWt, 'main');
  fs.writeFileSync(path.join(dirtyWt, 'unrelated.txt'), 'staged unrelated\n');
  sh(dirtyWt, 'add', 'unrelated.txt');
  const dirtyBlocked = await runFanout({ manifest: dirtyManifest, cwd: repo, workerCap: 2, base: 'main', driver: mockDriver });
  assert.equal(dirtyBlocked.ok, false);
  assert.equal(dirtyBlocked.stage, 'dirty_integration');
});

test('ADR-0012: unlabeled anchasi 1+1 budget blocks 3rd dispatch within 2h, excludes rapid crashes, and emits failover hint', (t) => {
  const { baseTmp, repo } = initRepo(t, { 'src/app.mjs': 'export const x = 1;\n' });
  const wt = path.join(baseTmp, 'wt-rev');
  sh(repo, 'worktree', 'add', '-q', '-b', 'feat/rev-cap', wt, 'main');
  const wtReal = fs.realpathSync(wt);
  const stateDir = path.join(baseTmp, 'state');
  const pHome = path.join(baseTmp, 'paseo-home');
  fs.mkdirSync(path.join(pHome, 'projects'), { recursive: true });
  fs.writeFileSync(path.join(pHome, 'config.json'), JSON.stringify({
    daemon: {
      agentProfiles: [
        { id: 'agent_profile_anchasi', name: '审查（按察司）', provider: 'codex', model: 'gpt', modeId: 'full-access', thinkingOptionId: 'high' },
      ],
    },
  }));

  const callRev = (title) => invokeHook(TOOL_GUARD, {
    tool_name: 'mcp__paseo__create_agent',
    cwd: wtReal,
    tool_input: { provider: 'anchasi', title, initialPrompt: 'Review diff' },
  }, { PASEO_HOME: pHome, PIPELINE_TIER_GATE_STATE: stateDir });

  const r1 = callRev('Tier2 评审 slice 1');
  assert.equal(r1.permissionDecision, 'allow');
  const r2 = callRev('复审 slice 1 @abc1234');
  assert.equal(r2.permissionDecision, 'allow');
  const r3 = callRev('第3次新建审查 slice 1');
  assert.equal(r3.permissionDecision, 'deny');
  assert.match(r3.permissionDecisionReason, /1\+1 per-delivery review budget reached/);

  // Unrelated short-lived closed agents with same provider MUST NOT grant extra review slots
  const wtUnrel = path.join(baseTmp, 'wt-unrel');
  sh(repo, 'worktree', 'add', '-q', '-b', 'feat/unrel', wtUnrel, 'main');
  const wtUnrelReal = fs.realpathSync(wtUnrel);
  const encodedUnrel = wtUnrelReal.replace(/^\/+/, '').replace(/[\\/]+/g, '-');
  const unrelAgentsDir = path.join(pHome, 'agents', encodedUnrel);
  fs.mkdirSync(unrelAgentsDir, { recursive: true });
  const nowUnrel = Date.now();
  for (let i = 1; i <= 2; i += 1) {
    fs.writeFileSync(path.join(unrelAgentsDir, `unrel-${i}.json`), JSON.stringify({
      id: `unrel-${i}`,
      provider: 'codex',
      model: 'gpt',
      title: `Quick Q&A ${i}`,
      lastStatus: 'closed',
      createdAt: new Date(nowUnrel - 20_000).toISOString(),
      lastActivityAt: new Date(nowUnrel - 15_000).toISOString(),
    }));
  }
  const callUnrel = (title) => invokeHook(TOOL_GUARD, {
    tool_name: 'mcp__paseo__create_agent',
    cwd: wtUnrelReal,
    tool_input: { provider: 'anchasi', title, initialPrompt: 'Review diff' },
  }, { PASEO_HOME: pHome, PIPELINE_TIER_GATE_STATE: stateDir });
  assert.equal(callUnrel('Tier2 review 1').permissionDecision, 'allow');
  assert.equal(callUnrel('Tier2 review 2').permissionDecision, 'allow');
  assert.equal(callUnrel('Tier2 review 3').permissionDecision, 'deny');

  // Correlated rapid reviewer crashes (explicit error/crash) stay exempt from 1+1 budget and emit failover hint;
  // genuine fast successful reviews (<90s, closed cleanly without error) MUST NOT be exempted!
  const wtFastOk = path.join(baseTmp, 'wt-fast-ok');
  sh(repo, 'worktree', 'add', '-q', '-b', 'feat/fast-ok', wtFastOk, 'main');
  const wtFastOkReal = fs.realpathSync(wtFastOk);
  const encodedFastOk = wtFastOkReal.replace(/^\/+/, '').replace(/[\\/]+/g, '-');
  const fastOkDir = path.join(pHome, 'agents', encodedFastOk);
  fs.mkdirSync(fastOkDir, { recursive: true });
  const callFastOk = (title) => invokeHook(TOOL_GUARD, {
    tool_name: 'mcp__paseo__create_agent',
    cwd: wtFastOkReal,
    tool_input: { provider: 'anchasi', title, initialPrompt: 'Review diff' },
  }, { PASEO_HOME: pHome, PIPELINE_TIER_GATE_STATE: stateDir });
  assert.equal(callFastOk('Tier2 fast ok 1').permissionDecision, 'allow');
  const tf1 = Date.now();
  fs.writeFileSync(path.join(fastOkDir, 'ok-1.json'), JSON.stringify({
    id: 'ok-1', provider: 'codex', model: 'gpt', title: 'Tier2 fast ok 1',
    labels: { 'pipeline.role': 'anchasi' }, lastStatus: 'closed',
    createdAt: new Date(tf1 + 200).toISOString(), lastActivityAt: new Date(tf1 + 35_000).toISOString(),
  }));
  assert.equal(callFastOk('Tier2 fast ok 2').permissionDecision, 'allow');
  const tf2 = Date.now();
  fs.writeFileSync(path.join(fastOkDir, 'ok-2.json'), JSON.stringify({
    id: 'ok-2', provider: 'codex', model: 'gpt', title: 'Tier2 fast ok 2',
    labels: { 'pipeline.role': 'anchasi' }, lastStatus: 'closed',
    createdAt: new Date(tf2 + 200).toISOString(), lastActivityAt: new Date(tf2 + 35_000).toISOString(),
  }));
  // 3rd dispatch MUST be denied because earlier 35s clean reviews are not crashes!
  assert.equal(callFastOk('Tier2 fast ok 3').permissionDecision, 'deny');

  // Lock acquisition failure (occupied non-stale lock) MUST fail-closed without mutating budget
  const wtLocked = path.join(baseTmp, 'wt-locked');
  sh(repo, 'worktree', 'add', '-q', '-b', 'feat/locked', wtLocked, 'main');
  const wtLockedReal = fs.realpathSync(wtLocked);
  const lockHash = crypto.createHash('sha1').update(`${wtLockedReal}\0feat/locked\0tier2`).digest('hex').slice(0, 12);
  const lockDir = path.join(stateDir, `tg-rev-${lockHash}.lock`);
  fs.mkdirSync(lockDir, { recursive: true });
  const lockedCall = invokeHook(TOOL_GUARD, {
    tool_name: 'mcp__paseo__create_agent',
    cwd: wtLockedReal,
    tool_input: { provider: 'anchasi', title: 'Tier2 locked test', initialPrompt: 'Review diff' },
  }, { PASEO_HOME: pHome, PIPELINE_TIER_GATE_STATE: stateDir });
  fs.rmSync(lockDir, { recursive: true, force: true });
  assert.equal(lockedCall.permissionDecision, 'deny');
  assert.match(lockedCall.permissionDecisionReason, /Could not acquire review-budget lock/);

  const wtFail = path.join(baseTmp, 'wt-failover');
  sh(repo, 'worktree', 'add', '-q', '-b', 'feat/failover', wtFail, 'main');
  const wtFailReal = fs.realpathSync(wtFail);
  const encoded = wtFailReal.replace(/^\/+/, '').replace(/[\\/]+/g, '-');
  const agentsDir = path.join(pHome, 'agents', encoded);
  fs.mkdirSync(agentsDir, { recursive: true });
  const callFail = (title) => invokeHook(TOOL_GUARD, {
    tool_name: 'mcp__paseo__create_agent',
    cwd: wtFailReal,
    tool_input: { provider: 'anchasi', title, initialPrompt: 'Review diff' },
  }, { PASEO_HOME: pHome, PIPELINE_TIER_GATE_STATE: stateDir });
  assert.equal(callFail('Tier2 review crash 1').permissionDecision, 'allow');
  const t1 = Date.now();
  fs.writeFileSync(path.join(agentsDir, 'crash-1.json'), JSON.stringify({
    id: 'crash-1', provider: 'codex', model: 'gpt', title: 'Tier2 review crash 1',
    labels: { 'pipeline.role': 'anchasi' }, lastStatus: 'closed', exitCode: 1, attentionReason: 'error',
    createdAt: new Date(t1 + 500).toISOString(), lastActivityAt: new Date(t1 + 5_000).toISOString(),
  }));
  assert.equal(callFail('Tier2 review crash 2').permissionDecision, 'allow');
  const t2 = Date.now();
  fs.writeFileSync(path.join(agentsDir, 'crash-2.json'), JSON.stringify({
    id: 'crash-2', provider: 'codex', model: 'gpt', title: 'Tier2 review crash 2',
    labels: { 'pipeline.role': 'anchasi' }, lastStatus: 'error', error: 'HTTP 503',
    createdAt: new Date(t2 + 500).toISOString(), lastActivityAt: new Date(t2 + 5_000).toISOString(),
  }));
  const failoverCall = callFail('Tier2 review retry 3');
  assert.equal(failoverCall.permissionDecision, 'allow');
  assert.match(failoverCall.additionalContext, /rapid codex\/gpt reviewer failures/i);
  assert.match(failoverCall.additionalContext, /heterogeneous fallback/i);
});

test('review budget: strips run_in_background, refunds MCP error dispatches, checks primary dir crashes, and resets on PASS', (t) => {
  const { baseTmp, repo } = initRepo(t, { 'src/app.mjs': 'export const x = 1;\n' });
  const wt = path.join(baseTmp, 'wt-budget');
  sh(repo, 'worktree', 'add', '-q', '-b', 'feat/budget-hardening', wt, 'main');
  const wtReal = fs.realpathSync(wt);
  const repoReal = fs.realpathSync(repo);
  const stateDir = path.join(baseTmp, 'state');
  const pHome = path.join(baseTmp, 'paseo-home');
  fs.mkdirSync(path.join(pHome, 'projects'), { recursive: true });
  fs.writeFileSync(path.join(pHome, 'config.json'), JSON.stringify({
    daemon: {
      agentProfiles: [
        { id: 'agent_profile_anchasi', name: '审查（按察司）', provider: 'codex', model: 'gpt', modeId: 'full-access', thinkingOptionId: 'high' },
      ],
    },
  }));
  const transcriptPath = path.join(baseTmp, 'transcript.jsonl');
  const appendTranscript = (entry) => fs.appendFileSync(transcriptPath, `${JSON.stringify(entry)}\n`);

  // 1. Agent-only keys: run_in_background=true is stripped cleanly; run_in_background=false / subagent_type are denied before consuming budget
  const badSync = invokeHook(TOOL_GUARD, {
    tool_name: 'mcp__paseo__create_agent',
    cwd: wtReal,
    tool_input: { provider: 'anchasi', title: 'Sync invalid', initialPrompt: 'Review', run_in_background: false },
  }, { PASEO_HOME: pHome, PIPELINE_TIER_GATE_STATE: stateDir });
  assert.equal(badSync.permissionDecision, 'deny');
  assert.match(badSync.permissionDecisionReason, /no synchronous mode/);

  const stripBg = invokeHook(TOOL_GUARD, {
    tool_name: 'mcp__paseo__create_agent',
    cwd: wtReal,
    tool_use_id: 'call_bg_ok',
    transcript_path: transcriptPath,
    tool_input: { provider: 'anchasi', title: 'Review with bg', initialPrompt: 'Review', run_in_background: true },
  }, { PASEO_HOME: pHome, PIPELINE_TIER_GATE_STATE: stateDir });
  assert.equal(stripBg.permissionDecision, 'allow');
  assert.equal('run_in_background' in stripBg.updatedInput, false);

  // Simulate MCP rejecting call_bg_ok -> failed_dispatch MUST be refunded on next call
  appendTranscript({ timestamp: new Date().toISOString(), message: { content: [{ type: 'tool_use', id: 'call_bg_ok', name: 'mcp__paseo__create_agent', input: { title: 'Review with bg' } }] } });
  appendTranscript({ timestamp: new Date().toISOString(), message: { content: [{ type: 'tool_result', tool_use_id: 'call_bg_ok', is_error: true, content: 'Unrecognized key' }] } });

  // 2. Two real dispatches (1+1) succeed after refund, and the 3rd surfaces reusable agentId from transcript
  const d1 = invokeHook(TOOL_GUARD, {
    tool_name: 'mcp__paseo__create_agent',
    cwd: wtReal,
    tool_use_id: 'call_real_1',
    transcript_path: transcriptPath,
    tool_input: { provider: 'anchasi', title: 'Real review 1', initialPrompt: 'Review' },
  }, { PASEO_HOME: pHome, PIPELINE_TIER_GATE_STATE: stateDir });
  assert.equal(d1.permissionDecision, 'allow');
  appendTranscript({ timestamp: new Date().toISOString(), message: { content: [{ type: 'tool_use', id: 'call_real_1', name: 'mcp__paseo__create_agent', input: { title: 'Real review 1' } }] } });
  appendTranscript({ timestamp: new Date().toISOString(), message: { content: [{ type: 'tool_result', tool_use_id: 'call_real_1', is_error: false, content: JSON.stringify({ agentId: 'rev-uuid-111', cwd: repoReal }) }] } });

  const d2 = invokeHook(TOOL_GUARD, {
    tool_name: 'mcp__paseo__create_agent',
    cwd: wtReal,
    tool_use_id: 'call_real_2',
    transcript_path: transcriptPath,
    tool_input: { provider: 'anchasi', title: 'Real review 2', initialPrompt: 'Review' },
  }, { PASEO_HOME: pHome, PIPELINE_TIER_GATE_STATE: stateDir });
  assert.equal(d2.permissionDecision, 'allow');
  appendTranscript({ timestamp: new Date().toISOString(), message: { content: [{ type: 'tool_use', id: 'call_real_2', name: 'mcp__paseo__create_agent', input: { title: 'Real review 2' } }] } });
  appendTranscript({ timestamp: new Date().toISOString(), message: { content: [{ type: 'tool_result', tool_use_id: 'call_real_2', is_error: false, content: JSON.stringify({ agentId: 'rev-uuid-222', cwd: repoReal }) }] } });

  const d3 = invokeHook(TOOL_GUARD, {
    tool_name: 'mcp__paseo__create_agent',
    cwd: wtReal,
    tool_use_id: 'call_real_3',
    transcript_path: transcriptPath,
    tool_input: { provider: 'anchasi', title: 'Real review 3', initialPrompt: 'Review' },
  }, { PASEO_HOME: pHome, PIPELINE_TIER_GATE_STATE: stateDir });
  assert.equal(d3.permissionDecision, 'deny');
  assert.match(d3.permissionDecisionReason, /rev-uuid-222/);
  assert.match(d3.permissionDecisionReason, /list_agents/);

  // 3. BLOCKED in paseo-reviews.jsonl does NOT reset budget; PASS DOES reset for next delivery on same branch
  const ledgerPath = path.join(repoReal, '.git', 'paseo-reviews.jsonl');
  fs.appendFileSync(ledgerPath, `${JSON.stringify({ ts: Date.now(), mode: 'tier2', verdict: 'BLOCKED', reviewer: 'rev-uuid-222', sha: 'HEAD', branch: 'feat/budget-hardening' })}\n`);
  const stillBlocked = invokeHook(TOOL_GUARD, {
    tool_name: 'mcp__paseo__create_agent',
    cwd: wtReal,
    tool_use_id: 'call_real_4',
    transcript_path: transcriptPath,
    tool_input: { provider: 'anchasi', title: 'Still blocked', initialPrompt: 'Review' },
  }, { PASEO_HOME: pHome, PIPELINE_TIER_GATE_STATE: stateDir });
  assert.equal(stillBlocked.permissionDecision, 'deny');

  fs.appendFileSync(ledgerPath, `${JSON.stringify({ ts: Date.now() + 50, mode: 'tier2', verdict: 'PASS', reviewer: 'rev-uuid-222', sha: 'HEAD', branch: 'feat/budget-hardening' })}\n`);
  const postPass = invokeHook(TOOL_GUARD, {
    tool_name: 'mcp__paseo__create_agent',
    cwd: wtReal,
    tool_use_id: 'call_post_pass',
    transcript_path: transcriptPath,
    tool_input: { provider: 'anchasi', title: 'Part B review', initialPrompt: 'Review' },
  }, { PASEO_HOME: pHome, PIPELINE_TIER_GATE_STATE: stateDir });
  assert.equal(postPass.permissionDecision, 'allow');

  // 4. Primary-checkout fallback for rapid-crash reconciliation when workspaceId was omitted on worktree
  const wtCrashPrimary = path.join(baseTmp, 'wt-crash-primary');
  sh(repo, 'worktree', 'add', '-q', '-b', 'feat/crash-primary', wtCrashPrimary, 'main');
  const wtCrashReal = fs.realpathSync(wtCrashPrimary);
  const primaryAgentsDir = path.join(pHome, 'agents', repoReal.replace(/^\/+/, '').replace(/[\\/]+/g, '-'));
  fs.mkdirSync(primaryAgentsDir, { recursive: true });
  for (let i = 1; i <= 2; i += 1) {
    assert.equal(invokeHook(TOOL_GUARD, {
      tool_name: 'mcp__paseo__create_agent',
      cwd: wtCrashReal,
      tool_input: { provider: 'anchasi', title: `Primary fallback crash ${i}`, initialPrompt: 'Review' },
    }, { PASEO_HOME: pHome, PIPELINE_TIER_GATE_STATE: stateDir }).permissionDecision, 'allow');
    const t = Date.now();
    fs.writeFileSync(path.join(primaryAgentsDir, `p-crash-${i}.json`), JSON.stringify({
      id: `p-crash-${i}`, provider: 'codex', model: 'gpt', title: `Primary fallback crash ${i}`,
      labels: { 'pipeline.role': 'anchasi' }, lastStatus: 'error', error: 'HTTP 503',
      createdAt: new Date(t + 200).toISOString(), lastActivityAt: new Date(t + 4_000).toISOString(),
    }));
  }
  const afterPrimaryCrash = invokeHook(TOOL_GUARD, {
    tool_name: 'mcp__paseo__create_agent',
    cwd: wtCrashReal,
    tool_input: { provider: 'anchasi', title: 'Primary fallback retry 3', initialPrompt: 'Review' },
  }, { PASEO_HOME: pHome, PIPELINE_TIER_GATE_STATE: stateDir });
  assert.equal(afterPrimaryCrash.permissionDecision, 'allow');
  assert.match(afterPrimaryCrash.additionalContext, /rapid codex\/gpt reviewer failures/i);
});

test('ADR-0012: tier2-verify runs fast Red-Proof by default and surfaces cross-worktree overlap radar', (t) => {
  const { baseTmp, repo, env } = initRepo(t, {
    'src/calc.mjs': 'export const double = (n) => n * 2;\n',
    'test/calc.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; import { double } from "../src/calc.mjs"; test("double", () => assert.equal(double(2), 4));\n',
  });
  const wt1 = path.join(baseTmp, 'wt-1');
  const wt2 = path.join(baseTmp, 'wt-2');
  sh(repo, 'worktree', 'add', '-q', '-b', 'feat/wt1', wt1, 'main');
  sh(repo, 'worktree', 'add', '-q', '-b', 'feat/wt2', wt2, 'main');

  // Sibling worktree wt2 also modifies src/calc.mjs
  fs.writeFileSync(path.join(wt2, 'src/calc.mjs'), 'export const double = (n) => n + n;\n');
  sh(wt2, 'add', '.');
  sh(wt2, 'commit', '-qm', 'wt2 edit calc');

  // wt1 upgrades double -> triple with real test
  fs.writeFileSync(path.join(wt1, 'src/calc.mjs'), 'export const double = (n) => n * 3;\n');
  fs.writeFileSync(path.join(wt1, 'test/calc.test.mjs'), 'import test from "node:test"; import assert from "node:assert/strict"; import { double } from "../src/calc.mjs"; test("triple", () => assert.equal(double(2), 6));\n');
  sh(wt1, 'add', '.');
  sh(wt1, 'commit', '-qm', 'wt1 change calc');

  // Direct radar check & CLI radar
  const radar = detectWorktreeOverlaps({ cwd: wt1, base: 'main' });
  assert.equal(radar.overlaps.length, 1);
  assert.equal(radar.overlaps[0].branch, 'feat/wt2');
  assert.deepEqual(radar.overlaps[0].files, ['src/calc.mjs']);

  const cliRadar = spawnSync(process.execPath, [PIPELINE_RUN, 'radar', '--base', 'main', '--cwd', wt1, '--json'], { encoding: 'utf8', env });
  assert.equal(cliRadar.status, 0, cliRadar.stderr);
  assert.equal(JSON.parse(cliRadar.stdout).overlaps.length, 1);

  // tier2-verify runs fast Red-Proof by default (without --red-proof) and reports overlap advisory
  const t2 = spawnSync(process.execPath, [
    TIER2_VERIFY, 'main', '--verify', 'node --test test/calc.test.mjs', '--cwd', wt1, '--json',
  ], { encoding: 'utf8', env });
  assert.equal(t2.status, 0, t2.stderr + t2.stdout);
  const t2Json = JSON.parse(t2.stdout);
  assert.equal(t2Json.verdict, 'PASS');
  assert.equal(t2Json.oracle?.redProof?.verdict, 'RED_PROVEN');
  assert.ok(t2Json.advisories.some((a) => a.startsWith('ADVISORY_WORKTREE_OVERLAP:')));
  assert.equal(t2Json.worktreeOverlaps.length, 1);
});

test('ADR-0012: risk-scan downgrades small presentation/logging diffs on money/persistence while keeping behavioral & auth hard', () => {
  const presMoney = scanChanges({
    entries: [{ status: 'M', file: 'packages/server/src/services/settlement-service.ts' }],
    diffText: [
      'diff --git a/packages/server/src/services/settlement-service.ts b/packages/server/src/services/settlement-service.ts',
      '--- a/packages/server/src/services/settlement-service.ts',
      '+++ b/packages/server/src/services/settlement-service.ts',
      '@@ -10,2 +10,2 @@',
      "-  label: 'Old summary',",
      "+  label: 'New summary',",
      "+  logger.info('rendered');",
    ].join('\n'),
  });
  assert.equal(presMoney.reviewRequired, false);
  assert.ok(presMoney.advisoryClasses.includes('money'));

  // Behavioral edit on money stays strictly hard REVIEW_REQUIRED
  const logicMoney = scanChanges({
    entries: [{ status: 'M', file: 'packages/server/src/services/settlement-service.ts' }],
    diffText: [
      'diff --git a/packages/server/src/services/settlement-service.ts b/packages/server/src/services/settlement-service.ts',
      '--- a/packages/server/src/services/settlement-service.ts',
      '+++ b/packages/server/src/services/settlement-service.ts',
      '@@ -10,1 +10,1 @@',
      '-  if (item.status === "OPEN") return applyRule(item);',
      '+  if (item.status !== "CLOSED") return applyRule(item);',
    ].join('\n'),
  });
  assert.equal(logicMoney.reviewRequired, true);
  assert.ok(logicMoney.classes.includes('money'));

  // Behavioral code trailing a logger.warn() call MUST remain hard REVIEW_REQUIRED!
  const sneakyLogThrow = scanChanges({
    entries: [{ status: 'M', file: 'packages/server/src/services/settlement-service.ts' }],
    diffText: [
      'diff --git a/packages/server/src/services/settlement-service.ts b/packages/server/src/services/settlement-service.ts',
      '--- a/packages/server/src/services/settlement-service.ts',
      '+++ b/packages/server/src/services/settlement-service.ts',
      '@@ -10,1 +10,1 @@',
      "-  logger.warn('old');",
      "+  logger.warn('new'); throw new Error('stop processing');",
    ].join('\n'),
  });
  assert.equal(sneakyLogThrow.reviewRequired, true);
  assert.ok(sneakyLogThrow.classes.includes('money'));

  // Auth path even with small label edit stays strictly hard REVIEW_REQUIRED
  const presAuth = scanChanges({
    entries: [{ status: 'M', file: 'packages/server/src/auth/guard.ts' }],
    diffText: [
      'diff --git a/packages/server/src/auth/guard.ts b/packages/server/src/auth/guard.ts',
      '--- a/packages/server/src/auth/guard.ts',
      '+++ b/packages/server/src/auth/guard.ts',
      '@@ -10,1 +10,1 @@',
      "-  message: 'Forbidden',",
      "+  message: 'Access denied',",
    ].join('\n'),
  });
  assert.equal(presAuth.reviewRequired, true);
  assert.ok(presAuth.classes.includes('auth'));
});

test('ADR-0012: telemetry separates safety invariants from prunable heuristics and tracks fanout + overlap', (t) => {
  assert.ok(SAFETY_INVARIANT_RULES.includes('worker_nested_dispatch'));
  assert.ok(SAFETY_INVARIANT_RULES.includes('review_budget_exceeded'));
  assert.equal(PRUNABLE_HEURISTIC_RULES.includes('test_blast'), false);
  assert.equal(PRUNABLE_HEURISTIC_RULES.includes('worker_nested_dispatch'), false);

  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-tel12-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const mf = path.join(tmp, 'metrics.jsonl');
  recordEvent('fanout_eval', { verdict: 'parallel', ok: true, count: 2 }, { file: mf });
  recordEvent('fanout_eval', { verdict: 'serial', ok: true, count: 2 }, { file: mf });
  recordEvent('fanout_run', { ok: true, count: 2 }, { file: mf });
  recordEvent('worktree_overlap', { count: 1 }, { file: mf });

  const sum = summarizeTelemetry({ days: 30, file: mf });
  assert.equal(sum.fanout.evals, 2);
  assert.equal(sum.fanout.parallelRecommended, 1);
  assert.equal(sum.fanout.serialRecommended, 1);
  assert.equal(sum.fanout.passed, 1);
  assert.equal(sum.worktreeOverlap.overlapsDetected, 1);
  assert.equal(sum.pruneCandidates.includes('worker_nested_dispatch'), false);
  assert.equal(sum.pruneCandidates.includes('test_blast'), false);
});

test('ADR-0012: large_file cumulative budget persists across Stop rounds and mixed Edit+Bash turns', (t) => {
  const { baseTmp, repo } = initRepo(t, {
    'src/big.mjs': `${Array.from({ length: 850 }, (_, i) => `export const v${i} = ${i};`).join('\n')}\n`,
  });
  const stateDir = path.join(baseTmp, 'tg-state');
  const prevState = process.env.PIPELINE_TIER_GATE_STATE;
  const prevTel = process.env.PIPELINE_TELEMETRY;
  process.env.PIPELINE_TIER_GATE_STATE = stateDir;
  process.env.PIPELINE_TELEMETRY = 'off';
  t.after(() => {
    if (prevState === undefined) delete process.env.PIPELINE_TIER_GATE_STATE; else process.env.PIPELINE_TIER_GATE_STATE = prevState;
    if (prevTel === undefined) delete process.env.PIPELINE_TELEMETRY; else process.env.PIPELINE_TELEMETRY = prevTel;
  });

  const big = path.join(repo, 'src/big.mjs');
  // 1) Multi-round Bash edits: 50 lines then +50 lines = 100 > 80 -> 2nd Stop blocks large_file
  takeSnapshot({ cwd: repo, sessionId: 's-bash-cum' });
  fs.appendFileSync(big, `${Array.from({ length: 50 }, (_, i) => `export const b1_${i} = ${i};`).join('\n')}\n`);
  assert.equal(assessStop({ cwd: repo, sessionId: 's-bash-cum' }).verdict, 'ok');

  takeSnapshot({ cwd: repo, sessionId: 's-bash-cum' });
  fs.appendFileSync(big, `${Array.from({ length: 50 }, (_, i) => `export const b2_${i} = ${i};`).join('\n')}\n`);
  const stop2 = assessStop({ cwd: repo, sessionId: 's-bash-cum' });
  assert.equal(stop2.verdict, 'block');
  assert.equal(stop2.reasonCode, 'large_file');

  // 2) Mixed Edit + Stop preserves surgicalEdits accumulator without double-counting across commit boundary
  sh(repo, 'checkout', '--', 'src/big.mjs');
  takeSnapshot({ cwd: repo, sessionId: 's-mixed' });
  assert.equal(assessTierGate({ target: big, sessionId: 's-mixed', editLines: 40, isFullWrite: false }).verdict, 'allow');
  fs.appendFileSync(big, `${Array.from({ length: 40 }, (_, i) => `export const m1_${i} = ${i};`).join('\n')}\n`);
  sh(repo, 'add', 'src/big.mjs');
  sh(repo, 'commit', '-qm', 'commit first 40 lines');
  // Stop after committing 40 lines must NOT double-count (40 committed + 0 working = 40 <= 80 -> ok)
  assert.equal(assessStop({ cwd: repo, sessionId: 's-mixed' }).verdict, 'ok');
  // Next Edit of 35 lines (40 committed + 35 working = 75 <= 80) allows; following 15 lines (90 > 80) asks large_file!
  assert.equal(assessTierGate({ target: big, sessionId: 's-mixed', editLines: 35, isFullWrite: false }).verdict, 'allow');
  const overflow = assessTierGate({ target: big, sessionId: 's-mixed', editLines: 15, isFullWrite: false });
  assert.equal(overflow.verdict, 'ask');
  assert.equal(overflow.reasonCode, 'large_file');

  // 3) Committed Bash round (50 lines) + subsequent uncommitted Bash round (50 lines) = 100 > 80 -> blocks (no undercounting!)
  const { repo: repoC } = initRepo(t, {
    'src/bigc.mjs': `${Array.from({ length: 850 }, (_, i) => `export const c${i} = ${i};`).join('\n')}\n`,
  });
  const bigC = path.join(repoC, 'src/bigc.mjs');
  takeSnapshot({ cwd: repoC, sessionId: 's-commit-bash' });
  fs.appendFileSync(bigC, `${Array.from({ length: 50 }, (_, i) => `export const cb1_${i} = ${i};`).join('\n')}\n`);
  sh(repoC, 'add', 'src/bigc.mjs');
  sh(repoC, 'commit', '-qm', 'bash commit 50');
  assert.equal(assessStop({ cwd: repoC, sessionId: 's-commit-bash' }).verdict, 'ok');
  takeSnapshot({ cwd: repoC, sessionId: 's-commit-bash' });
  fs.appendFileSync(bigC, `${Array.from({ length: 50 }, (_, i) => `export const cb2_${i} = ${i};`).join('\n')}\n`);
  const stopAfterCommit = assessStop({ cwd: repoC, sessionId: 's-commit-bash' });
  assert.equal(stopAfterCommit.verdict, 'block');
  assert.equal(stopAfterCommit.reasonCode, 'large_file');
});

test('ADR-0012: oracle-check distinguishes module_load_error (LOAD_ERROR_RED) from behavioral_assertion (RED_PROVEN)', async (t) => {
  const { repo } = initRepo(t, {
    'src/math.mjs': 'export const add = (a, b) => a + b;\n',
    'test/math.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; import { add } from "../src/math.mjs"; test("add", () => assert.equal(add(1, 2), 3));\n',
  });
  const baseSha = sh(repo, 'rev-parse', 'HEAD');
  const prevTel = process.env.PIPELINE_TELEMETRY;
  process.env.PIPELINE_TELEMETRY = 'off';
  t.after(() => { if (prevTel === undefined) delete process.env.PIPELINE_TELEMETRY; else process.env.PIPELINE_TELEMETRY = prevTel; });

  // Case 1: New test importing a brand-new module absent from base -> LOAD_ERROR_RED (not overclaimed as behavioral RED_PROVEN)
  fs.writeFileSync(path.join(repo, 'src/newmod.mjs'), 'export const hi = () => "hi";\n');
  fs.writeFileSync(path.join(repo, 'test/newmod.test.mjs'), 'import test from "node:test"; import assert from "node:assert/strict"; import { hi } from "../src/newmod.mjs"; test("hi", () => assert.equal(hi(), "hi"));\n');
  sh(repo, 'add', '.');
  sh(repo, 'commit', '-qm', 'add newmod');
  const loadRes = await runRedProof({ cwd: repo, base: baseSha, head: 'HEAD', verifyCommands: ['node --test test/newmod.test.mjs'] });
  assert.equal(loadRes.verdict, 'LOAD_ERROR_RED');
  assert.equal(loadRes.loadErrorOnly, true);
  assert.equal(loadRes.behavioralRedProven, false);
  assert.deepEqual(loadRes.failureKinds, ['module_load_error']);

  // Case 2: Behavioral change on existing module -> RED_PROVEN with behavioral_assertion
  const base2 = sh(repo, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(repo, 'src/math.mjs'), 'export const add = (a, b) => a + b + 1;\n');
  fs.writeFileSync(path.join(repo, 'test/math.test.mjs'), 'import test from "node:test"; import assert from "node:assert/strict"; import { add } from "../src/math.mjs"; test("add+1", () => assert.equal(add(1, 2), 4));\n');
  sh(repo, 'add', '.');
  sh(repo, 'commit', '-qm', 'change add behavior');
  const behRes = await runRedProof({ cwd: repo, base: base2, head: 'HEAD', verifyCommands: ['node --test test/math.test.mjs'] });
  assert.equal(behRes.verdict, 'RED_PROVEN');
  assert.equal(behRes.behavioralRedProven, true);
  assert.equal(behRes.loadErrorOnly, false);
  assert.deepEqual(behRes.failureKinds, ['behavioral_assertion']);
});
