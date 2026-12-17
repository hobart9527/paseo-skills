// Regression suite for ADR-0013 (Steps 1-3):
// - Targeted busy-wait guard & Stop-hook async child subscription yield
// - Read 48KB pass-through & 130K context watermark advisory
// - Narrow-only oracle mutation, runner env/flag inheritance, 1-hop reverse-import discovery & tree-hash receipt cache
// - Repo-native .paseo/harness.json (domains, invariants, full, riskPaths, hydrate) & auto-archive
// - Delivery-anchored 1+1 review budget reset on merge-base advance
// - Emergent slice primitives: dispatch-slice (radar block + prepare-only) & land-slice (Merge-on-Green + cleanup)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { isBusyWaitPolling } from '../lib/bash-guard.mjs';
import { hasActiveChildSubscriptions, readLatestContextTokens } from '../lib/hook-core.mjs';
import { compactToolResponse } from '../hooks/tool-output-hook.mjs';
import { extractNodeTestPrefix, discoverIncrementalVerifyCommands, discoverPackageVerifyCommands, isBroadVerifyCommand } from '../lib/verify-runner.mjs';
import { proveVerifyCommand } from '../lib/verify-policy.mjs';
import { loadHarnessConfig, matchHarnessDomains, matchHarnessRiskPaths } from '../lib/harness-config.mjs';
import { runMicroMutation } from '../lib/oracle-check.mjs';
import { scanRepo } from '../lib/risk-scan.mjs';
import { checkAndTrackReviewBudget } from '../lib/review-budget.mjs';
import { summarizeTelemetry } from '../lib/telemetry.mjs';
import { dispatchSlice } from '../lib/slice-dispatch.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PIPELINE_DIR = path.resolve(HERE, '..');
const TOOL_GUARD = path.join(PIPELINE_DIR, 'hooks', 'tool-guard-hook.mjs');
const TIER_STOP = path.join(PIPELINE_DIR, 'hooks', 'tier-stop-hook.mjs');
const TIER_REMINDER = path.join(PIPELINE_DIR, 'hooks', 'tier-reminder-hook.mjs');
const TIER2_VERIFY = path.join(PIPELINE_DIR, 'tier2-verify.mjs');
const PIPELINE_RUN = path.join(PIPELINE_DIR, 'pipeline-run.mjs');

function sh(cwd, ...args) {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'v6-test',
      GIT_AUTHOR_EMAIL: 'v6@test.local',
      GIT_COMMITTER_NAME: 'v6-test',
      GIT_COMMITTER_EMAIL: 'v6@test.local',
    },
  });
  if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  return (res.stdout || '').trim();
}

function initRepo(t, files = {}) {
  const baseTmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-v6-')));
  t.after(() => fs.rmSync(baseTmp, { recursive: true, force: true }));
  const repo = path.join(baseTmp, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  sh(repo, 'init', '-q', '-b', 'main');
  sh(repo, 'config', 'user.email', 'v6@test.local');
  sh(repo, 'config', 'user.name', 'v6-test');
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(repo, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  if (!files['README.md']) fs.writeFileSync(path.join(repo, 'README.md'), '# v6\n');
  sh(repo, 'add', '-A');
  sh(repo, 'commit', '-qm', 'seed');
  return { baseTmp, repo };
}

function runHook(hookPath, payload, env = {}) {
  const res = spawnSync(process.execPath, [hookPath], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, PIPELINE_TELEMETRY: 'off', ...env },
  });
  assert.equal(res.status, 0, res.stderr);
  return res.stdout.trim() ? JSON.parse(res.stdout) : null;
}

test('1. Step 1: targeted busy-wait allows local Monitor/CI/log watches while denying Paseo/idle sleep', () => {
  assert.equal(isBusyWaitPolling("until grep -qE '^ℹ fail ' /tmp/server-test-e1.log; do sleep 5; done"), false);
  assert.equal(isBusyWaitPolling('while true; do gh run view 12345 --json status; sleep 10; done'), false);
  assert.equal(isBusyWaitPolling('until curl -sf http://localhost:3000/health; do sleep 2; done'), false);

  assert.equal(isBusyWaitPolling('sleep 30'), true);
  assert.equal(isBusyWaitPolling('sleep 60 && echo waited'), true);
  assert.equal(isBusyWaitPolling('while true; do paseo status abc; sleep 5; done'), true);
  assert.equal(isBusyWaitPolling('while true; do cd /Users/hobart/.paseo/worktrees/x && git rev-parse HEAD; sleep 5; done'), true);
  assert.equal(isBusyWaitPolling('while pgrep -f claude; do sleep 3; done'), true);

  // Hook integration check: local log watch passes, Paseo poll denies
  const okOut = runHook(TOOL_GUARD, { tool_name: 'Bash', tool_input: { command: "until grep -q 'DONE' /tmp/run.log; do sleep 5; done" } });
  assert.equal(okOut, null);
  const denyOut = runHook(TOOL_GUARD, { tool_name: 'Bash', tool_input: { command: 'while true; do paseo ls; sleep 5; done' } });
  assert.equal(denyOut?.hookSpecificOutput?.permissionDecision, 'deny');
});

test('2. Step 1: tier-stop-hook yields cleanly when active Paseo child subscriptions exist', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-sub-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const paseoHome = path.join(tmp, 'paseo');
  fs.mkdirSync(paseoHome, { recursive: true });
  fs.writeFileSync(path.join(paseoHome, 'finish-subscriptions.json'), JSON.stringify([
    { childAgentId: 'child-1', callerAgentId: 'parent-abc', requireParentOwnership: true, id: 'sub-1' },
  ]));

  const active = hasActiveChildSubscriptions({ agentId: 'parent-abc', paseoHome });
  assert.equal(active.active, true);
  assert.equal(active.count, 1);
  assert.equal(hasActiveChildSubscriptions({ agentId: 'other-agent', paseoHome }).active, false);

  // Even if a snap file exists, tier-stop-hook must yield without blocking when child subscription is active
  const stateDir = path.join(tmp, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'sess-sub.snap.json'), JSON.stringify({ dirty: [] }));
  const res = runHook(TIER_STOP, { session_id: 'sess-sub', cwd: tmp }, {
    PASEO_HOME: paseoHome,
    PASEO_AGENT_ID: 'parent-abc',
    PASEO_AGENT_CWD: tmp,
    PIPELINE_TIER_GATE_STATE: stateDir,
  });
  assert.equal(res, null);
});

test('3. Step 1: 130K context watermark fires once on UserPromptSubmit before 167K auto-compaction', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-wm-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const transcript = path.join(tmp, 'sess.jsonl');
  fs.writeFileSync(transcript, [
    JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 500, cache_read_input_tokens: 138000, cache_creation_input_tokens: 1200 } } }),
  ].join('\n') + '\n');
  assert.equal(readLatestContextTokens(transcript), 139700);

  const stateDir = path.join(tmp, 'state');
  const noSettings = path.join(tmp, 'missing-settings.json');
  const first = runHook(TIER_REMINDER, {
    prompt: 'why did this happen?',
    session_id: 'wm-sess',
    cwd: tmp,
    transcript_path: transcript,
  }, { PIPELINE_TIER_GATE_STATE: stateDir, CLAUDE_SETTINGS_FILE: noSettings });
  assert.match(first?.hookSpecificOutput?.additionalContext || '', /context-watermark.*140K/);

  const second = runHook(TIER_REMINDER, {
    prompt: 'why again?',
    session_id: 'wm-sess',
    cwd: tmp,
    transcript_path: transcript,
  }, { PIPELINE_TIER_GATE_STATE: stateDir, CLAUDE_SETTINGS_FILE: noSettings });
  assert.equal(second, null, 'watermark must be one-shot per compaction epoch');

  // Adaptive autoCompactWindow (500K flash -> ~467K wall -> ~387K threshold; 300K -> ~267K wall -> ~208K threshold)
  // Also verifies params.model alias ("kimi" / "flash") takes precedence over backend response model ("k3" / "<synthetic>").
  const settingsFile = path.join(tmp, 'settings.json');
  fs.writeFileSync(settingsFile, JSON.stringify({
    modelSettings: {
      flash: { autoCompactWindow: 500000 },
      glm: { autoCompactWindow: 400000 },
      gemini: { autoCompactWindow: 300000 },
      kimi: { autoCompactWindow: 200000 },
    },
  }));
  const transcript500 = path.join(tmp, 'sess500.jsonl');
  fs.writeFileSync(transcript500, [
    JSON.stringify({ type: 'api-request', params: { model: 'flash' } }),
    JSON.stringify({ type: 'assistant', message: { model: '<synthetic>', usage: { input_tokens: 320000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }),
  ].join('\n') + '\n');
  assert.equal(runHook(TIER_REMINDER, {
    prompt: 'why?',
    session_id: 'wm-500',
    cwd: tmp,
    transcript_path: transcript500,
  }, { PIPELINE_TIER_GATE_STATE: stateDir, CLAUDE_SETTINGS_FILE: settingsFile }), null);
  fs.appendFileSync(transcript500, `${JSON.stringify({
    type: 'assistant',
    message: { model: 'deepseek-v4.1-flash', usage: { input_tokens: 392000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
  })}\n`);
  const fired500 = runHook(TIER_REMINDER, {
    prompt: 'why?',
    session_id: 'wm-500',
    cwd: tmp,
    transcript_path: transcript500,
  }, { PIPELINE_TIER_GATE_STATE: stateDir, CLAUDE_SETTINGS_FILE: settingsFile });
  assert.match(fired500?.hookSpecificOutput?.additionalContext || '', /context-watermark.*392K.*~467K/);

  // kimi alias in params.model wins over backend "k3" message.model
  const transcriptKimi = path.join(tmp, 'sess-kimi.jsonl');
  fs.writeFileSync(transcriptKimi, [
    JSON.stringify({ type: 'api-request', params: { model: 'kimi' } }),
    JSON.stringify({ type: 'assistant', message: { model: 'k3', usage: { input_tokens: 135000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }),
  ].join('\n') + '\n');
  const firedKimi = runHook(TIER_REMINDER, {
    prompt: 'why?',
    session_id: 'wm-kimi',
    cwd: tmp,
    transcript_path: transcriptKimi,
  }, { PIPELINE_TIER_GATE_STATE: stateDir, CLAUDE_SETTINGS_FILE: settingsFile });
  assert.match(firedKimi?.hookSpecificOutput?.additionalContext || '', /context-watermark.*135K.*~167K/);

  // Primary session freshness advisory at compactCount >= 3
  fs.writeFileSync(path.join(stateDir, 'wm-fresh.json'), JSON.stringify({ __meta: { compactCount: 3 } }));
  const fresh = runHook(TIER_REMINDER, {
    prompt: 'why?',
    session_id: 'wm-fresh',
    cwd: tmp,
  }, { PIPELINE_TIER_GATE_STATE: stateDir });
  assert.match(fresh?.hookSpecificOutput?.additionalContext || '', /session-freshness.*累计压缩 3 次/);
});

test('4. Step 1: verify-runner inherits node:test env/flags and discovers 1-hop reverse-import tests', (t) => {
  assert.equal(
    extractNodeTestPrefix({ scripts: { test: 'npm run --silent test:clean && MOCK_MODE=true NODE_ENV=test node --test --import tsx test/*.test.ts' } }),
    'MOCK_MODE=true NODE_ENV=test node --test --import tsx',
  );

  const { repo } = initRepo(t, {
    'package.json': JSON.stringify({
      name: 'rev-import-app',
      type: 'module',
      scripts: { test: 'MOCK_MODE=true NODE_ENV=test node --test test/*.test.mjs' },
    }),
    'src/routes/invoice-helper.mjs': 'export function calc(x) { return x + 1; }\n',
    'test/billing-flow.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { calc } from '../src/routes/invoice-helper.mjs';\ntest('calc', () => assert.equal(calc(1), 2));\n",
  });

  const inc = discoverIncrementalVerifyCommands(repo, 'main', { files: ['src/routes/invoice-helper.mjs'] });
  assert.equal(inc.fallbackToFull, false, 'reverse-import test must prevent fallback to full suite');
  assert.deepEqual(inc.matchedTests, ['test/billing-flow.test.mjs']);
  assert.equal(inc.commands[0], 'MOCK_MODE=true NODE_ENV=test node --test test/billing-flow.test.mjs');
});

test('5. Step 1: runMicroMutation skips broad-only suites instead of multiplying full-suite latency', async (t) => {
  const { repo } = initRepo(t, {
    'package.json': JSON.stringify({ name: 'broad-only', type: 'module', scripts: { test: 'node --test test/*.test.mjs' } }),
    'src/core.mjs': 'export function check(a, b) { return a === b; }\n',
    'test/unrelated.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok', () => assert.equal(1, 1));\n",
  });
  const baseSha = sh(repo, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(repo, 'src/core.mjs'), 'export function check(a, b) { return a >= b && a !== 0; }\n');
  sh(repo, 'add', '-A');
  sh(repo, 'commit', '-qm', 'update core');

  const mut = await runMicroMutation({ cwd: repo, base: baseSha, head: 'HEAD', verifyCommands: ['npm test'], maxMutants: 2 });
  assert.equal(mut.skipped, true);
  assert.equal(mut.reason, 'broad_suite_only');
});

test('11. dispatchSlice defaults to MCP-ready workspace + payload (notifyOnFinish) and supports explicit cli mode', (t) => {
  const { repo } = initRepo(t, {
    'package.json': JSON.stringify({ name: 'mcp-slice', type: 'module', scripts: { test: 'node --test test/*.test.mjs' } }),
    'src/app.mjs': 'export const app = () => 1;\n',
    'test/app.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; test('app', () => assert.equal(1, 1));\n",
  });

  let ensured = 0;
  const mcpOut = dispatchSlice({
    slug: 'mcp-default',
    goal: 'add feature',
    scope: 'src/app.mjs',
    cwd: repo,
    driver: {
      ensureWorkspace: (wt) => { ensured += 1; return { ok: true, workspaceId: 'wks_test123', cwd: wt }; },
    },
  });
  assert.equal(mcpOut.ok, true);
  assert.equal(ensured, 1);
  assert.equal(mcpOut.prepared, true);
  assert.equal(mcpOut.dispatchMode, 'mcp');
  assert.equal(mcpOut.agentId, undefined);
  assert.equal(mcpOut.workspaceId, 'wks_test123');
  assert.equal(mcpOut.createAgentPayload.workspaceId, 'wks_test123');
  assert.equal(mcpOut.createAgentPayload.notifyOnFinish, true);
  assert.equal(mcpOut.createAgentPayload.provider, 'gongbu');

  let dispatched = 0;
  const cliOut = dispatchSlice({
    slug: 'cli-optin',
    goal: 'cli feature',
    scope: 'src/app.mjs',
    allowOverlap: true,
    cli: true,
    cwd: repo,
    driver: {
      ensureWorkspace: (wt) => ({ ok: true, workspaceId: 'wks_cli456', cwd: wt }),
      dispatchAgent: () => { dispatched += 1; return { ok: true, agentId: 'agt_cli999' }; },
    },
  });
  assert.equal(cliOut.ok, true);
  assert.equal(dispatched, 1);
  assert.equal(cliOut.dispatchMode, 'cli');
  assert.equal(cliOut.agentId, 'agt_cli999');

  // Inside a linked feature branch worktree without explicit --base, dispatchSlice defaults base to the feature branch (not main)
  const featWt = path.join(path.dirname(repo), `${path.basename(repo)}-feat`);
  sh(repo, 'worktree', 'add', '-q', '-b', 'feat/parent-branch', featWt, 'main');
  const featSlice = dispatchSlice({
    slug: 'nested-base',
    goal: 'branch off feature',
    scope: 'src/app.mjs',
    allowOverlap: true,
    prepareOnly: true,
    cwd: featWt,
  });
  assert.equal(featSlice.ok, true);
  assert.equal(featSlice.base, 'feat/parent-branch');
});

test('6. Step 2: .paseo/harness.json drives domains, invariants, full suite, riskPaths, and tree-hash receipt cache', (t) => {
  const { baseTmp, repo } = initRepo(t, {
    'package.json': JSON.stringify({
      name: 'harness-pilot',
      type: 'module',
      scripts: {
        'test:inv': 'node --test test/inv.test.mjs',
        'test:all': 'node --test test/*.test.mjs',
      },
    }),
    '.paseo/harness.json': JSON.stringify({
      verify: {
        domains: { 'src/invoice': 'npm run test:inv' },
        invariants: 'node --test test/invariants.test.mjs',
        full: ['npm run test:all'],
      },
      riskPaths: {
        money: ['src/invoice/**'],
      },
    }, null, 2),
    'src/invoice/calc.mjs': 'export const add = (a, b) => a + b;\n',
    'test/inv.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/invoice/calc.mjs';\ntest('add', () => assert.equal(add(1, 2), 3));\n",
    'test/invariants.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/invoice/calc.mjs';\ntest('inv', () => assert.ok(add(2, 2) === 4));\n",
  });

  const cfg = loadHarnessConfig(repo);
  assert.ok(cfg);
  assert.deepEqual(matchHarnessDomains(cfg, ['src/invoice/calc.mjs']).commands, ['npm run test:inv']);
  assert.equal(matchHarnessRiskPaths(cfg, 'src/invoice/calc.mjs')[0]?.riskClass, 'money');
  assert.deepEqual(discoverPackageVerifyCommands(repo, 'main', { files: ['src/invoice/calc.mjs'] }), ['npm run test:all']);

  // Create linked worktree, change src/invoice/calc.mjs, verify riskPaths + invariants + tree-hash cache across amend
  const wt = path.join(baseTmp, 'wt-harness');
  sh(repo, 'worktree', 'add', '-q', '-b', 'feat/inv', wt, 'main');
  fs.writeFileSync(path.join(wt, 'src/invoice/calc.mjs'), 'export const add = (a, b) => Number(a) + Number(b);\n');
  sh(wt, 'add', '-A');
  sh(wt, 'commit', '-qm', 'feat: coerce numbers');

  const risk = scanRepo({ cwd: wt, base: 'main', head: 'HEAD' });
  assert.ok(risk.classes.includes('money'), 'harness.json riskPaths must classify src/invoice as money');

  const run1 = spawnSync(process.execPath, [TIER2_VERIFY, 'main', '--verify', 'node --test test/inv.test.mjs', '--no-red-proof', '--json'], {
    cwd: wt, encoding: 'utf8', env: { ...process.env, PIPELINE_TELEMETRY: 'off' },
  });
  assert.equal(run1.status, 0, run1.stderr);
  const data1 = JSON.parse(run1.stdout);
  assert.equal(data1.verdict, 'REVIEW_REQUIRED');
  assert.ok(data1.verifyResults.some((r) => r.command === 'node --test test/invariants.test.mjs'), 'invariants must auto-append');
  assert.equal(data1.verifyCached, false);

  // Amend commit message (different commit SHA, identical Git tree hash) -> receipt must hit cache!
  sh(wt, 'commit', '--amend', '-qm', 'feat: coerce numbers (reworded)');
  const run2 = spawnSync(process.execPath, [TIER2_VERIFY, 'main', '--verify', 'node --test test/inv.test.mjs', '--no-red-proof', '--json'], {
    cwd: wt, encoding: 'utf8', env: { ...process.env, PIPELINE_TELEMETRY: 'off' },
  });
  assert.equal(run2.status, 0, run2.stderr);
  const data2 = JSON.parse(run2.stdout);
  assert.equal(data2.verifyCached, true, 'identical tree hash must reuse cached verify receipt');
});

test('7. Step 2: delivery-anchored review budget resets when merge-base advances and waives aborted hung reviewers', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-revb-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const common = {
    targetDir: '/repo/wt-a', branch: 'feat/long', phase: 'tier2', provider: 'codex/gpt',
    paseoHomeFn: () => tmp, cacheDirPath: tmp, now: 1_700_000_000_000,
  };
  assert.equal(checkAndTrackReviewBudget({ ...common, baseSha: 'aaa111', title: 'rev 1' }).denied, null);
  assert.equal(checkAndTrackReviewBudget({ ...common, baseSha: 'aaa111', title: 'rev 2' }).denied, null);
  assert.ok(checkAndTrackReviewBudget({ ...common, baseSha: 'aaa111', title: 'rev 3' }).denied, '3rd dispatch on same delivery must be denied');
  assert.equal(checkAndTrackReviewBudget({ ...common, baseSha: 'bbb222', title: 'next slice rev 1' }).denied, null, 'advancing merge-base must reset budget cleanly');

  // Cancelled/hung anchasi after >4 min without verdict must not charge the 1+1 budget
  const enc = 'repo-wt-b';
  const agentDir = path.join(tmp, 'agents', enc);
  fs.mkdirSync(agentDir, { recursive: true });
  const createdMs = 1_700_000_000_000;
  fs.writeFileSync(path.join(agentDir, 'agt_hung.json'), JSON.stringify({
    id: 'agt_hung', provider: 'codex', model: 'gpt', title: 'Tier 2 Review hung',
    labels: { 'pipeline.role': 'anchasi' },
    lastStatus: 'cancelled', attentionReason: 'cancelled',
    createdAt: new Date(createdMs).toISOString(),
    lastActivityAt: new Date(createdMs + 300_000).toISOString(),
  }));
  const wtB = { targetDir: '/repo/wt-b', branch: 'feat/failover', phase: 'tier2', paseoHomeFn: () => tmp, cacheDirPath: tmp, now: createdMs };
  assert.equal(checkAndTrackReviewBudget({ ...wtB, baseSha: 'ccc111', provider: 'codex/gpt', title: 'Tier 2 Review hung' }).denied, null);
  assert.equal(checkAndTrackReviewBudget({ ...wtB, baseSha: 'ccc111', provider: 'antigravity/gemini-4-neon-high', title: 'Tier 2 failover 1', now: createdMs + 310_000 }).denied, null);
  assert.equal(checkAndTrackReviewBudget({ ...wtB, baseSha: 'ccc111', provider: 'antigravity/gemini-4-neon-high', title: 'Tier 2 delta 2', now: createdMs + 600_000 }).denied, null, 'cancelled >4m reviewer without verdict must waive slot');
  assert.ok(checkAndTrackReviewBudget({ ...wtB, baseSha: 'ccc111', provider: 'antigravity/gemini-4-neon-high', title: 'Tier 2 round 3', now: createdMs + 900_000 }).denied, '3rd completed slot must still deny');
});

test('8. Step 3: dispatch-slice blocks overlap (exit 40), prepares warm guarded slice, and land-slice lands with cleanup', (t) => {
  const { baseTmp, repo } = initRepo(t, {
    'package.json': JSON.stringify({ name: 'slice-app', type: 'module', scripts: { test: 'node --test test/*.test.mjs' } }),
    'src/alpha.mjs': 'export const alpha = () => 1;\n',
    'src/beta.mjs': 'export const beta = () => 2;\n',
    'test/alpha.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { alpha } from '../src/alpha.mjs';\ntest('alpha', () => assert.equal(alpha(), 1));\n",
  });

  // Sibling worktree already editing src/alpha.mjs
  const siblingWt = path.join(baseTmp, 'wt-sib');
  sh(repo, 'worktree', 'add', '-q', '-b', 'feat/sib', siblingWt, 'main');
  fs.writeFileSync(path.join(siblingWt, 'src/alpha.mjs'), 'export const alpha = () => 99;\n');
  sh(siblingWt, 'add', '-A');
  sh(siblingWt, 'commit', '-qm', 'sibling edit alpha');

  // dispatch-slice overlapping src/alpha.mjs must fail fast with exit 40
  const blocked = spawnSync(process.execPath, [
    PIPELINE_RUN, 'dispatch-slice', 'alpha-fix', '--goal', 'tweak alpha', '--scope', 'src/alpha.mjs', '--prepare-only', '--json',
  ], { cwd: repo, encoding: 'utf8', env: { ...process.env, PIPELINE_TELEMETRY: 'off' } });
  assert.equal(blocked.status, 40, blocked.stdout + blocked.stderr);
  assert.equal(JSON.parse(blocked.stdout).stage, 'radar');

  // Disjoint slice on src/beta.mjs succeeds with --prepare-only
  const prep = spawnSync(process.execPath, [
    PIPELINE_RUN, 'dispatch-slice', 'beta-fix', '--goal', 'upgrade beta', '--scope', 'src/beta.mjs,test/beta.test.mjs',
    '--verify', 'node --test test/beta.test.mjs', '--prepare-only', '--json',
  ], { cwd: repo, encoding: 'utf8', env: { ...process.env, PIPELINE_TELEMETRY: 'off' } });
  assert.equal(prep.status, 0, prep.stdout + prep.stderr);
  const prepData = JSON.parse(prep.stdout);
  assert.equal(prepData.ok, true);
  assert.equal(prepData.branch, 'slice/beta-fix');
  assert.ok(fs.existsSync(prepData.guardPath), 'paseo-task-guard.json must be written');
  assert.match(prepData.createAgentPayload.initialPrompt, /upgrade beta/);
  assert.match(prepData.createAgentPayload.initialPrompt, /Baseline-First & Behavioral Verification/);
  assert.match(prepData.createAgentPayload.initialPrompt, /Read\(file_path, offset, limit\)/);
  assert.match(prepData.createAgentPayload.initialPrompt, /Pipeline-Role: gongbu/);
  assert.match(prepData.createAgentPayload.initialPrompt, /out-of-scope/);
  assert.match(prepData.createAgentPayload.initialPrompt, /share\/clean test DBs/);

  // Implement inside the slice worktree and land via land-slice --cleanup
  fs.writeFileSync(path.join(prepData.worktree, 'src/beta.mjs'), 'export const beta = () => 42;\n');
  fs.writeFileSync(path.join(prepData.worktree, 'test/beta.test.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { beta } from '../src/beta.mjs';\ntest('beta', () => assert.equal(beta(), 42));\n");
  sh(prepData.worktree, 'add', '-A');
  sh(prepData.worktree, 'commit', '-qm', 'feat: beta 42');

  const landed = spawnSync(process.execPath, [
    PIPELINE_RUN, 'land-slice', 'slice/beta-fix', '--base', 'main', '--verify', 'node --test test/beta.test.mjs', '--cleanup', '--json',
  ], { cwd: repo, encoding: 'utf8', env: { ...process.env, PIPELINE_TELEMETRY: 'off' } });
  assert.equal(landed.status, 0, landed.stdout + landed.stderr);
  const landData = JSON.parse(landed.stdout);
  assert.equal(landData.ok, true);
  assert.equal(landData.cleanup?.removedWorktree, true);
  assert.equal(landData.cleanup?.deletedBranch, true);
  assert.match(fs.readFileSync(path.join(repo, 'src/beta.mjs'), 'utf8'), /42/);
});

test('9. Report observability: summarizeTelemetry computes tier2_verify p50/p90/max latency and slice_dispatch stats', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-rep-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const mFile = path.join(tmp, 'metrics.jsonl');
  const now = Date.now();
  const rows = [
    { ts: now - 5000, event: 'tier2_verify', verdict: 'PASS', ok: true, durationMs: 1200, repo: 'demo' },
    { ts: now - 4000, event: 'tier2_verify', verdict: 'PASS', ok: true, durationMs: 5000, repo: 'demo' },
    { ts: now - 3000, event: 'tier2_verify', verdict: 'REVIEW_REQUIRED', ok: true, durationMs: 18000, repo: 'demo' },
    { ts: now - 2000, event: 'slice_dispatch', verdict: 'dispatched', ok: true, repo: 'demo' },
    { ts: now - 1000, event: 'slice_dispatch', verdict: 'prepared', ok: true, repo: 'demo' },
  ];
  fs.writeFileSync(mFile, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const s = summarizeTelemetry({ days: 7, file: mFile });
  assert.equal(s.verify.p50Ms, 5000);
  assert.equal(s.verify.maxMs, 18000);
  assert.ok(s.verify.p90Ms >= 5000 && s.verify.p90Ms <= 18000);
  assert.equal(s.slices.dispatched, 1);
  assert.equal(s.slices.prepared, 1);
});

test('10. Anchasi review fixes: partial harness fallback, Go pkg commands, comma/dir scopes, provable prefix & wildcard broad', async (t) => {
  // B5: node --import tsx --test normalizes to provable `node --test --import tsx`
  const normPrefix = extractNodeTestPrefix({ scripts: { test: 'NODE_ENV=test node --import tsx --test test/*.test.ts' } });
  assert.equal(normPrefix, 'NODE_ENV=test node --test --import tsx');
  assert.equal(proveVerifyCommand(`${normPrefix} test/alpha.test.ts`).ok, true);

  // B6: wildcard full suites are classified as broad and skipped by runMicroMutation
  assert.equal(isBroadVerifyCommand('node --test test/*.test.mjs'), true);
  assert.equal(isBroadVerifyCommand('node --test test/alpha.test.mjs'), false);

  // B1: partial harness domain match + uncovered source must fall back to full suite
  const { baseTmp, repo } = initRepo(t, {
    'package.json': JSON.stringify({ name: 'partial-cov', type: 'module', scripts: { test: 'node --test test/*.test.mjs', 'test:a': 'node --test test/a.test.mjs' } }),
    '.paseo/harness.json': JSON.stringify({ verify: { domains: { 'src/alpha.mjs': 'npm run test:a' }, full: ['npm test'] } }),
    'src/alpha.mjs': 'export const a = 1;\n',
    'src/uncovered.mjs': 'export const u = 2;\n',
    'test/a.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('a', () => assert.equal(1, 1));\n",
    'calc/calc.go': 'package calc\nfunc Add(a, b int) int { return a + b }\n',
    'calc/calc_test.go': 'package calc\nimport "testing"\nfunc TestAdd(t *testing.T) {}\n',
  });
  const partial = discoverIncrementalVerifyCommands(repo, 'main', { files: ['src/alpha.mjs', 'src/uncovered.mjs'] });
  assert.equal(partial.fallbackToFull, true);
  assert.deepEqual(partial.unmappedSources, ['src/uncovered.mjs']);

  // B2: Go package test command is preserved during incremental discovery
  const goInc = discoverIncrementalVerifyCommands(repo, 'main', { files: ['calc/calc.go'] });
  assert.equal(goInc.fallbackToFull, false);
  assert.ok(goInc.commands.includes('go test ./calc'), `expected go test ./calc, got ${JSON.stringify(goInc.commands)}`);

  // B3 + B4: comma-separated scopes split properly into guard, and directory scopes block sibling overlaps
  const sib = path.join(baseTmp, 'wt-dir-sib');
  sh(repo, 'worktree', 'add', '-q', '-b', 'feat/dir-sib', sib, 'main');
  fs.writeFileSync(path.join(sib, 'src/alpha.mjs'), 'export const a = 99;\n');
  sh(sib, 'add', '-A');
  sh(sib, 'commit', '-qm', 'sib edit');

  const dirBlocked = spawnSync(process.execPath, [
    PIPELINE_RUN, 'dispatch-slice', 'dir-overlap', '--goal', 'edit src dir', '--scope', 'src', '--prepare-only', '--json',
  ], { cwd: repo, encoding: 'utf8', env: { ...process.env, PIPELINE_TELEMETRY: 'off' } });
  assert.equal(dirBlocked.status, 40, `directory scope must block sibling overlap: ${dirBlocked.stdout}`);

  const commaPrep = spawnSync(process.execPath, [
    PIPELINE_RUN, 'dispatch-slice', 'comma-check', '--goal', 'check comma split', '--scope', 'calc/calc.go,calc/calc_test.go', '--prepare-only', '--json',
  ], { cwd: repo, encoding: 'utf8', env: { ...process.env, PIPELINE_TELEMETRY: 'off' } });
  assert.equal(commaPrep.status, 0, commaPrep.stdout + commaPrep.stderr);
  const commaData = JSON.parse(commaPrep.stdout);
  assert.deepEqual(commaData.scopes, ['calc/calc.go', 'calc/calc_test.go']);
  const guard = JSON.parse(fs.readFileSync(commaData.guardPath, 'utf8'));
  assert.deepEqual(guard.scopes, ['calc/calc.go', 'calc/calc_test.go']);

  // B6 end-to-end: runMicroMutation skips wildcard `node --test test/*.test.mjs` as broad_suite_only
  const baseSha = sh(repo, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(repo, 'src/uncovered.mjs'), 'export const u = (x) => x === 1;\n');
  sh(repo, 'add', '-A');
  sh(repo, 'commit', '-qm', 'edit uncovered');
  const mut = await runMicroMutation({ cwd: repo, base: baseSha, head: 'HEAD', verifyCommands: ['node --test test/*.test.mjs'], maxMutants: 2 });
  assert.equal(mut.skipped, true);
  assert.equal(mut.reason, 'broad_suite_only');
});

test('11. dispatchSlice defaults to MCP-ready workspace + payload (notifyOnFinish) and supports explicit cli mode', (t) => {
  const { repo } = initRepo(t, {
    'package.json': JSON.stringify({ name: 'mcp-slice', type: 'module', scripts: { test: 'node --test test/*.test.mjs' } }),
    'src/app.mjs': 'export const app = () => 1;\n',
    'test/app.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; test('app', () => assert.equal(1, 1));\n",
  });

  let ensured = 0;
  const mcpOut = dispatchSlice({
    slug: 'mcp-default',
    goal: 'add feature',
    scope: 'src/app.mjs',
    cwd: repo,
    driver: {
      ensureWorkspace: (wt) => { ensured += 1; return { ok: true, workspaceId: 'wks_test123', cwd: wt }; },
    },
  });
  assert.equal(mcpOut.ok, true);
  assert.equal(ensured, 1);
  assert.equal(mcpOut.prepared, true);
  assert.equal(mcpOut.dispatchMode, 'mcp');
  assert.equal(mcpOut.agentId, undefined);
  assert.equal(mcpOut.workspaceId, 'wks_test123');
  assert.equal(mcpOut.createAgentPayload.workspaceId, 'wks_test123');
  assert.equal(mcpOut.createAgentPayload.notifyOnFinish, true);
  assert.equal(mcpOut.createAgentPayload.provider, 'gongbu');

  let dispatched = 0;
  const cliOut = dispatchSlice({
    slug: 'cli-optin',
    goal: 'cli feature',
    scope: 'src/app.mjs',
    allowOverlap: true,
    cli: true,
    cwd: repo,
    driver: {
      ensureWorkspace: (wt) => ({ ok: true, workspaceId: 'wks_cli456', cwd: wt }),
      dispatchAgent: () => { dispatched += 1; return { ok: true, agentId: 'agt_cli999' }; },
    },
  });
  assert.equal(cliOut.ok, true);
  assert.equal(dispatched, 1);
  assert.equal(cliOut.dispatchMode, 'cli');
  assert.equal(cliOut.agentId, 'agt_cli999');

  // Inside a linked feature branch worktree without explicit --base, dispatchSlice defaults base to the feature branch (not main)
  const featWt = path.join(path.dirname(repo), `${path.basename(repo)}-feat`);
  sh(repo, 'worktree', 'add', '-q', '-b', 'feat/parent-branch', featWt, 'main');
  const featSlice = dispatchSlice({
    slug: 'nested-base',
    goal: 'branch off feature',
    scope: 'src/app.mjs',
    allowOverlap: true,
    prepareOnly: true,
    cwd: featWt,
  });
  assert.equal(featSlice.ok, true);
  assert.equal(featSlice.base, 'feat/parent-branch');
});
