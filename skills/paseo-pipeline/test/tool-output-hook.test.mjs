import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { evaluateInTurnReminders } from '../hooks/tool-output-hook.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const HOOK = path.join(here, '..', 'hooks', 'tool-output-hook.mjs');

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runHook(payload, env = {}) {
  const baseEnv = { ...process.env };
  delete baseEnv.PIPELINE_IN_TURN_WARN_TOKENS;
  delete baseEnv.PIPELINE_IN_TURN_STOP_TOKENS;
  delete baseEnv.PIPELINE_CLAUDE_SETTINGS;
  const result = spawnSync('node', [HOOK], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...baseEnv, ...env },
  });
  assert.equal(result.status, 0, result.stderr);
  if (!result.stdout.trim()) return null;
  return JSON.parse(result.stdout).hookSpecificOutput;
}

function setup(t) {
  const root = tempDir(t, 'tool-out-hook-');
  const state = path.join(root, 'state');
  const spill = path.join(root, 'spill');
  const transcript = path.join(root, 'transcript.jsonl');
  const env = { PIPELINE_TIER_GATE_STATE: state, PIPELINE_TOOL_OUT_DIR: spill };
  const writeTokens = (tokens) => {
    fs.writeFileSync(transcript, `${JSON.stringify({
      type: 'assistant',
      message: { usage: { input_tokens: tokens, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
    })}\n`);
  };
  return { root, state, spill, transcript, env, writeTokens };
}

test('Read <=48KB passes through untouched (ADR-0013)', (t) => {
  const { env } = setup(t);
  const content = 'a'.repeat(40000);
  const out = runHook({
    tool_name: 'Read',
    tool_input: { file_path: '/repo/src/big.js' },
    tool_response: { file: { content } },
  }, env);
  assert.equal(out, null);
});

test('Bash compaction includes native Read hint only for read-like commands', (t) => {
  const { env } = setup(t);
  const big = `${'some log line\n'.repeat(4000)}`;
  const withHint = runHook({
    tool_name: 'Bash',
    tool_input: { command: "sed -n '1,500p' src/a.js" },
    tool_response: { stdout: big },
  }, env);
  assert.ok(withHint?.updatedToolOutput?.stdout);
  assert.match(withHint.updatedToolOutput.stdout, /paseo-tool-out: compacted/);
  assert.match(withHint.updatedToolOutput.stdout, /Read\(file_path, offset, limit\)/);
  assert.match(withHint.updatedToolOutput.stdout, /Grep/);

  const noHint = runHook({
    tool_name: 'Bash',
    tool_input: { command: 'npm test' },
    tool_response: { stdout: big },
  }, env);
  assert.ok(noHint?.updatedToolOutput?.stdout);
  assert.doesNotMatch(noHint.updatedToolOutput.stdout, /Read\(file_path, offset, limit\)/);
});

test('in-turn watermark: disabled by default to protect prompt cache; opt-in via env warns once and stops once', (t) => {
  const { env, transcript, writeTokens } = setup(t);
  const payload = (sid) => ({
    tool_name: 'Bash',
    tool_input: { command: 'ls' },
    tool_response: 'ok',
    session_id: sid,
    transcript_path: transcript,
  });

  writeTokens(135000);
  assert.equal(runHook(payload('wm-default-off'), env), null, 'in-turn watermark must stay off by default');

  const optInEnv = { ...env, PIPELINE_IN_TURN_WARN_TOKENS: '100000', PIPELINE_IN_TURN_STOP_TOKENS: '130000' };
  writeTokens(105000);
  const warn = runHook(payload('wm-1'), optInEnv);
  assert.match(warn?.additionalContext || '', /context-watermark·turn/);
  assert.match(warn.additionalContext, /105K/);
  assert.match(warn.additionalContext, /Agent\(Explore\)/);
  assert.equal(runHook(payload('wm-1'), optInEnv), null, 'warn must fire once per epoch');

  writeTokens(135000);
  const stop = runHook(payload('wm-1'), optInEnv);
  assert.match(stop?.additionalContext || '', /context-watermark·turn/);
  assert.match(stop.additionalContext, /135K/);
  assert.match(stop.additionalContext, /立即停止大范围读文件/);
  assert.equal(runHook(payload('wm-1'), optInEnv), null, 'stop must fire once per epoch');
});

test('in-turn watermark: resets after compaction drop and re-fires next epoch when opted in', (t) => {
  const { env, transcript, writeTokens } = setup(t);
  const optInEnv = { ...env, PIPELINE_IN_TURN_WARN_TOKENS: '100000', PIPELINE_IN_TURN_STOP_TOKENS: '130000' };
  const payload = {
    tool_name: 'Bash',
    tool_input: { command: 'ls' },
    tool_response: 'ok',
    session_id: 'wm-reset',
    transcript_path: transcript,
  };
  writeTokens(140000);
  assert.match(runHook(payload, optInEnv)?.additionalContext || '', /140K/);

  writeTokens(40000);
  assert.equal(runHook(payload, optInEnv), null, 'low tokens reset state without emitting');

  writeTokens(132000);
  const again = runHook(payload, optInEnv);
  assert.match(again?.additionalContext || '', /132K/);
  assert.match(again.additionalContext, /立即停止大范围读文件/);
});

test('in-turn watermark respects env disable', (t) => {
  const { env, transcript, writeTokens } = setup(t);
  writeTokens(135000);
  const out = runHook({
    tool_name: 'Bash',
    tool_input: { command: 'ls' },
    tool_response: 'ok',
    session_id: 'wm-off',
    transcript_path: transcript,
  }, { ...env, PIPELINE_IN_TURN_WARN_TOKENS: 'off', PIPELINE_IN_TURN_STOP_TOKENS: '0' });
  assert.equal(out, null);
});

test('updatedToolOutput and additionalContext merge into one hookSpecificOutput when opted in', (t) => {
  const { env, transcript, writeTokens } = setup(t);
  writeTokens(105000);
  const big = `${'dump line\n'.repeat(4000)}`;
  const out = runHook({
    tool_name: 'Bash',
    tool_input: { command: 'head -n 500 src/a.js' },
    tool_response: { stdout: big },
    session_id: 'wm-merge',
    transcript_path: transcript,
  }, { ...env, PIPELINE_IN_TURN_WARN_TOKENS: '100000' });
  assert.ok(out?.updatedToolOutput?.stdout);
  assert.match(out.updatedToolOutput.stdout, /Read\(file_path, offset, limit\)/);
  assert.match(out?.additionalContext || '', /context-watermark·turn/);
});

test('repeated Read of same file >=4 times emits a one-shot advisory', (t) => {
  const { env, transcript, writeTokens } = setup(t);
  writeTokens(55000);
  const filePath = '/repo/src/repeat.js';
  const call = () => runHook({
    tool_name: 'Read',
    tool_input: { file_path: filePath },
    tool_response: { file: { content: 'export const x = 1;\n' } },
    session_id: 'read-repeat',
    transcript_path: transcript,
  }, env);
  assert.equal(call(), null);
  assert.equal(call(), null);
  assert.equal(call(), null);
  const fourth = call();
  assert.match(fourth?.additionalContext || '', /read-guard/);
  assert.match(fourth.additionalContext, /repeat\.js/);
  assert.equal(call(), null, 'repeat advisory must fire once per file per epoch');
});

test('repeated Bash grep/rg/find >=6 times emits a one-shot advisory and ignores test pipe filters', (t) => {
  const { env, transcript, writeTokens } = setup(t);
  writeTokens(80000);
  const runBash = (command) => runHook({
    tool_name: 'Bash',
    tool_input: { command },
    tool_response: { stdout: 'match' },
    session_id: 'bash-search',
    transcript_path: transcript,
  }, env);

  for (let i = 0; i < 4; i += 1) assert.equal(runBash('npm test | grep FAIL'), null);
  for (let i = 0; i < 5; i += 1) assert.equal(runBash(`rg sym${i} src/`), null);
  const sixth = runBash('find src -name "*.ts"');
  assert.match(sixth?.additionalContext || '', /bash-search-guard/);
  assert.match(sixth.additionalContext, /6 次/);
  assert.equal(runBash('grep -rn foo src/'), null, 'search advisory must fire once per epoch');

  writeTokens(15000);
  for (let i = 0; i < 5; i += 1) assert.equal(runBash(`grep -n a${i} src/x.ts`), null);
  assert.match(runBash('rg final src/')?.additionalContext || '', /bash-search-guard/);
});

test('step budget escalates soft/strong/hard tiers, emits one telemetry alert, and preserves env overrides', (t) => {
  const { root, env, transcript } = setup(t);
  const telFile = path.join(root, 'tier-metrics.jsonl');
  fs.writeFileSync(transcript, `${JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 10000 } } })}\n`);
  const call = (sid, extraEnv = {}, cwd = undefined) => runHook({
    tool_name: 'Bash', tool_input: { command: 'ls' }, tool_response: 'ok',
    session_id: sid, transcript_path: transcript, ...(cwd ? { cwd } : {}),
  }, { ...env, PIPELINE_TELEMETRY_FILE: telFile, ...extraEnv });

  const tiers = { PIPELINE_WORKER_SOFT_STEPS: '2', PIPELINE_WORKER_STRONG_STEPS: '3', PIPELINE_WORKER_HARD_STEPS: '4' };
  assert.equal(call('tier-env', tiers, '/repo/wt'), null);
  assert.match(call('tier-env', tiers, '/repo/wt')?.additionalContext || '', /预警线 2/);
  const strong = call('tier-env', tiers, '/repo/wt');
  assert.match(strong?.additionalContext || '', /强预警线 3/);
  assert.match(strong.additionalContext, /checkpoint commit/);
  const hard = call('tier-env', tiers, '/repo/wt');
  assert.match(hard?.additionalContext || '', /强收敛预算 4/);
  assert.match(hard.additionalContext, /立即停止/);
  assert.equal(call('tier-env', tiers, '/repo/wt'), null);

  const parseEvents = (file) => fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.event === 'step_budget_exceeded');
  const events = parseEvents(telFile);
  assert.equal(events.length, 1);
  assert.equal(events[0].count, 4);
  assert.equal(events[0].repo, 'wt');

  const saved = {};
  const keys = ['PIPELINE_TIER_GATE_STATE', 'PIPELINE_WORKER_SOFT_STEPS', 'PIPELINE_WORKER_STRONG_STEPS', 'PIPELINE_WORKER_HARD_STEPS', 'PIPELINE_TELEMETRY_FILE', 'PIPELINE_IN_TURN_WARN_TOKENS', 'PIPELINE_IN_TURN_STOP_TOKENS'];
  for (const k of keys) saved[k] = process.env[k];
  t.after(() => { for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });
  process.env.PIPELINE_TIER_GATE_STATE = path.join(root, 'state-default');
  delete process.env.PIPELINE_WORKER_SOFT_STEPS;
  delete process.env.PIPELINE_WORKER_STRONG_STEPS;
  delete process.env.PIPELINE_WORKER_HARD_STEPS;
  process.env.PIPELINE_IN_TURN_WARN_TOKENS = '0';
  process.env.PIPELINE_IN_TURN_STOP_TOKENS = '0';
  const defaultTel = path.join(root, 'default-metrics.jsonl');
  process.env.PIPELINE_TELEMETRY_FILE = defaultTel;

  const fired = [];
  for (let i = 1; i <= 120; i += 1) {
    const { contexts } = evaluateInTurnReminders({ sessionId: 'tier-default', transcriptPath: transcript, toolName: 'Bash', toolInput: { command: 'ls' }, cwd: '/repo/default' });
    const budget = contexts.find((c) => c.includes('budget-guard'));
    if (budget) fired.push({ at: i, text: budget });
  }
  assert.deepEqual(fired.map((f) => f.at), [60, 90, 120]);
  assert.match(fired[0].text, /预警线 60/);
  assert.match(fired[1].text, /强预警线 90/);
  assert.match(fired[2].text, /强收敛预算 120/);
  const defaultEvents = parseEvents(defaultTel);
  assert.equal(defaultEvents.length, 1);
  assert.equal(defaultEvents[0].count, 120);
  assert.equal(defaultEvents[0].repo, 'default');
});

test('auto watermark resolves per-model autoCompactWindow and counts Write/Edit toward step budget', (t) => {
  const { root, env, transcript } = setup(t);
  const settingsPath = path.join(root, 'settings.json');
  fs.writeFileSync(settingsPath, JSON.stringify({
    modelSettings: { flash: { autoCompactWindow: 500000 }, kimi: { autoCompactWindow: 200000 } },
  }));
  const writeModelTokens = (model, tokens) => {
    fs.writeFileSync(transcript, `${JSON.stringify({
      type: 'assistant',
      message: { model, usage: { input_tokens: tokens, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
    })}\n`);
  };
  const autoEnv = {
    ...env,
    PIPELINE_CLAUDE_SETTINGS: settingsPath,
    PIPELINE_IN_TURN_WARN_TOKENS: 'auto',
    PIPELINE_IN_TURN_STOP_TOKENS: 'auto',
    PIPELINE_WORKER_SOFT_STEPS: '3',
    PIPELINE_WORKER_HARD_STEPS: '5',
  };

  // flash compactLine = 467K -> warn ~336K; 200K must NOT fire warn
  writeModelTokens('flash', 200000);
  assert.equal(runHook({ tool_name: 'Write', tool_input: { file_path: '/repo/a.js' }, tool_response: 'ok', session_id: 'auto-flash', transcript_path: transcript }, autoEnv), null);
  assert.equal(runHook({ tool_name: 'Edit', tool_input: { file_path: '/repo/a.js' }, tool_response: 'ok', session_id: 'auto-flash', transcript_path: transcript }, autoEnv), null);
  // 3rd call (Grep) triggers soft step budget (3)
  const step3 = runHook({ tool_name: 'Grep', tool_input: { pattern: 'foo' }, tool_response: 'ok', session_id: 'auto-flash', transcript_path: transcript }, autoEnv);
  assert.match(step3?.additionalContext || '', /budget-guard.*3 次/);

  // 340K on flash crosses auto warn (~336K)
  writeModelTokens('flash', 340000);
  const warnFlash = runHook({ tool_name: 'Read', tool_input: { file_path: '/repo/a.js' }, tool_response: 'ok', session_id: 'auto-flash', transcript_path: transcript }, autoEnv);
  assert.match(warnFlash?.additionalContext || '', /context-watermark·turn.*340K/);

  // kimi compactLine = 167K -> stop ~147K; 150K fires stop immediately
  writeModelTokens('kimi', 150000);
  const stopKimi = runHook({ tool_name: 'Edit', tool_input: { file_path: '/repo/b.js' }, tool_response: 'ok', session_id: 'auto-kimi', transcript_path: transcript }, autoEnv);
  assert.match(stopKimi?.additionalContext || '', /立即停止大范围读文件/);
});

test('session-hygiene emits one-shot non-blocking reminder after high tokens + tier2-ship or compaction drop', (t) => {
  const { root, env, transcript } = setup(t);
  const writeTokens = (tokens) => {
    fs.writeFileSync(transcript, `${JSON.stringify({
      type: 'assistant',
      message: { model: 'flash', usage: { input_tokens: tokens, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
    })}\n`);
  };
  const hyEnv = { ...env, PIPELINE_IN_TURN_WARN_TOKENS: '0', PIPELINE_IN_TURN_STOP_TOKENS: '0' };

  // Below threshold -> silent
  writeTokens(100000);
  assert.equal(runHook({ tool_name: 'Bash', tool_input: { command: 'node pipeline-run.mjs tier2-ship main' }, tool_response: 'ok', session_id: 'hy-1', transcript_path: transcript, cwd: root }, hyEnv), null);

  // >= 220K tokens + tier2-ship -> emits once, then stays silent
  writeTokens(240000);
  const first = runHook({ tool_name: 'Bash', tool_input: { command: 'node pipeline-run.mjs tier2-ship main --cleanup' }, tool_response: 'ok', session_id: 'hy-1', transcript_path: transcript, cwd: root }, hyEnv);
  assert.match(first?.additionalContext || '', /\[session-hygiene\].*240K/);
  assert.equal(runHook({ tool_name: 'Bash', tool_input: { command: 'node pipeline-run.mjs tier2-ship main --cleanup' }, tool_response: 'ok', session_id: 'hy-1', transcript_path: transcript, cwd: root }, hyEnv), null);

  // Compaction drop (250K -> 40K) + git commit -> emits once, and stays silent across subsequent compaction
  writeTokens(250000);
  runHook({ tool_name: 'Bash', tool_input: { command: 'ls' }, tool_response: 'ok', session_id: 'hy-2', transcript_path: transcript, cwd: root }, hyEnv);
  writeTokens(40000);
  const afterCompact = runHook({ tool_name: 'Bash', tool_input: { command: 'git commit -m "chore: x"' }, tool_response: 'ok', session_id: 'hy-2', transcript_path: transcript, cwd: root }, hyEnv);
  assert.match(afterCompact?.additionalContext || '', /\[session-hygiene\].*压缩 1 次/);
  writeTokens(260000);
  runHook({ tool_name: 'Bash', tool_input: { command: 'ls' }, tool_response: 'ok', session_id: 'hy-2', transcript_path: transcript, cwd: root }, hyEnv);
  writeTokens(35000);
  assert.equal(runHook({ tool_name: 'Bash', tool_input: { command: 'git commit -m "chore: y"' }, tool_response: 'ok', session_id: 'hy-2', transcript_path: transcript, cwd: root }, hyEnv), null);

  // Plain `git switch feat/next` after compaction triggers [session-hygiene] outside git commit,
  // while `git checkout HEAD -- README.md` must NOT consume the one-shot reminder.
  writeTokens(250000);
  runHook({ tool_name: 'Bash', tool_input: { command: 'git switch feat/first' }, tool_response: 'ok', session_id: 'hy-3', transcript_path: transcript, cwd: root }, hyEnv);
  writeTokens(40000);
  assert.equal(runHook({ tool_name: 'Bash', tool_input: { command: 'git checkout HEAD -- README.md' }, tool_response: 'ok', session_id: 'hy-3', transcript_path: transcript, cwd: root }, hyEnv), null);
  const switched = runHook({ tool_name: 'Bash', tool_input: { command: 'git switch feat/next' }, tool_response: 'ok', session_id: 'hy-3', transcript_path: transcript, cwd: root }, hyEnv);
  assert.match(switched?.additionalContext || '', /\[session-hygiene\].*feat\/next/);
});

test('emitTelemetry writes compact JSONL records and respects PIPELINE_TELEMETRY=off', async (t) => {
  const { root } = setup(t);
  const { emitTelemetry } = await import('../lib/hook-core.mjs');
  const telFile = path.join(root, 'metrics.jsonl');
  const prevFile = process.env.PIPELINE_TELEMETRY_FILE;
  const prevOff = process.env.PIPELINE_TELEMETRY;
  t.after(() => {
    if (prevFile === undefined) delete process.env.PIPELINE_TELEMETRY_FILE; else process.env.PIPELINE_TELEMETRY_FILE = prevFile;
    if (prevOff === undefined) delete process.env.PIPELINE_TELEMETRY; else process.env.PIPELINE_TELEMETRY = prevOff;
  });
  process.env.PIPELINE_TELEMETRY_FILE = telFile;
  delete process.env.PIPELINE_TELEMETRY;
  emitTelemetry({ event: 'slice_dispatch', verdict: 'prepared', tier: '2', ok: true, cwd: root });
  process.env.PIPELINE_TELEMETRY = 'off';
  emitTelemetry({ event: 'slice_dispatch', verdict: 'ignored', tier: '2', ok: true, cwd: root });

  const lines = fs.readFileSync(telFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].event, 'slice_dispatch');
  assert.equal(lines[0].verdict, 'prepared');
  assert.equal(typeof lines[0].ts, 'number');
  assert.ok(lines[0].repo);
});

test('SCEN-HH-03: emitTelemetry skips default metrics file under NODE_TEST_CONTEXT unless PIPELINE_TELEMETRY_FILE is set', async (t) => {
  const { root } = setup(t);
  const { emitTelemetry } = await import('../lib/hook-core.mjs');
  const fakeHome = path.join(root, 'fake-paseo-home');
  const defaultFile = path.join(fakeHome, 'harness-metrics.jsonl');
  const explicitFile = path.join(root, 'explicit-metrics.jsonl');
  const saved = {
    NODE_TEST_CONTEXT: process.env.NODE_TEST_CONTEXT,
    PIPELINE_TELEMETRY_FILE: process.env.PIPELINE_TELEMETRY_FILE,
    PIPELINE_TELEMETRY: process.env.PIPELINE_TELEMETRY,
    PASEO_HOME: process.env.PASEO_HOME,
  };
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  process.env.PASEO_HOME = fakeHome;
  delete process.env.PIPELINE_TELEMETRY;
  delete process.env.PIPELINE_TELEMETRY_FILE;
  process.env.NODE_TEST_CONTEXT = 'child-v8';

  emitTelemetry({ event: 'should_skip_default', ok: true, cwd: root });
  process.env.PIPELINE_TELEMETRY_FILE = '   ';
  emitTelemetry({ event: 'should_skip_blank', ok: true, cwd: root });
  assert.equal(fs.existsSync(defaultFile), false);

  process.env.PIPELINE_TELEMETRY_FILE = explicitFile;
  emitTelemetry({ event: 'explicit_written', ok: true, cwd: root });
  const explicitLines = fs.readFileSync(explicitFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(explicitLines.length, 1);
  assert.equal(explicitLines[0].event, 'explicit_written');

  delete process.env.PIPELINE_TELEMETRY_FILE;
  delete process.env.NODE_TEST_CONTEXT;
  emitTelemetry({ event: 'prod_written', ok: true, cwd: root });
  const defaultLines = fs.readFileSync(defaultFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(defaultLines.length, 1);
  assert.equal(defaultLines[0].event, 'prod_written');
});

test('SCEN-HH-04: isProviderCoolingDown matches exact pair and bare provider prefix', async (t) => {
  const { root } = setup(t);
  const { isProviderCoolingDown, markProviderUnhealthy, providerHealthPath } = await import('../lib/paseo.mjs');
  const prevHealthEnv = process.env.PIPELINE_PROVIDER_HEALTH_FILE;
  t.after(() => {
    if (prevHealthEnv === undefined) delete process.env.PIPELINE_PROVIDER_HEALTH_FILE;
    else process.env.PIPELINE_PROVIDER_HEALTH_FILE = prevHealthEnv;
  });
  delete process.env.PIPELINE_PROVIDER_HEALTH_FILE;

  const fakeHome = path.join(root, 'paseo-health-home');
  const now = 1_700_000_000_000;

  markProviderUnhealthy('codex/gpt', { home: fakeHome, now, cooldownMs: 60_000, reason: '429 rate limit' });
  assert.equal(isProviderCoolingDown('codex/gpt', { home: fakeHome, now }), true);
  assert.equal(isProviderCoolingDown('codex/other', { home: fakeHome, now }), false);
  assert.equal(isProviderCoolingDown('codex/gpt', { home: fakeHome, now: now + 60_001 }), false);

  fs.mkdirSync(fakeHome, { recursive: true });
  fs.writeFileSync(providerHealthPath(fakeHome), JSON.stringify({
    codex: { cooldownUntil: now + 120_000, reason: 'quota reached' },
  }));
  assert.equal(isProviderCoolingDown('codex/gpt', { home: fakeHome, now }), true);
  assert.equal(isProviderCoolingDown('codex', { home: fakeHome, now }), true);
  assert.equal(isProviderCoolingDown('claude/opus', { home: fakeHome, now }), false);
  assert.equal(isProviderCoolingDown('codex/gpt', { home: fakeHome, now: now + 120_001 }), false);
  assert.equal(isProviderCoolingDown('', { home: fakeHome, now }), false);
  assert.equal(isProviderCoolingDown(null, { home: fakeHome, now }), false);

  const { isProviderFaultText } = await import('../lib/paseo.mjs');
  assert.equal(isProviderFaultText("There's an issue with the selected model (claude-haiku-5-5). It may not exist or you may not have access to it."), true);
  assert.equal(isProviderFaultText('[claude-code:unrecognized_model] {"model":"meta"}'), true);
  assert.equal(isProviderFaultText('authentication failed: token expired'), true);
  assert.equal(isProviderFaultText('silent_empty_exit'), true);
});

test('SCEN-HH-03: shouldDropProductionTelemetry blocks temp/fixture cwd and runShell isolates subprocess telemetry', async () => {
  const { shouldDropProductionTelemetry } = await import('../lib/hook-core.mjs');
  const { runShell } = await import('../lib/verify-runner.mjs');
  const savedCtx = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  try {
    assert.equal(shouldDropProductionTelemetry({ cwd: '/tmp/some-test-dir' }), true);
    assert.equal(shouldDropProductionTelemetry({ cwd: '/private/var/folders/ab/cd/T/foo' }), true);
    assert.equal(shouldDropProductionTelemetry({ cwd: '/Users/dev/project', repo: 'repo' }), true);
    assert.equal(shouldDropProductionTelemetry({ cwd: '/Users/dev/project', targetFile: '/tmp/custom/metrics.jsonl' }), false);
    assert.equal(shouldDropProductionTelemetry({ cwd: '/tmp/foo', explicitFile: '/tmp/explicit.jsonl' }), false);
  } finally {
    if (savedCtx !== undefined) process.env.NODE_TEST_CONTEXT = savedCtx;
  }
  const probe = await runShell('node -e "console.log(process.env.PIPELINE_TELEMETRY || 9)"', {
    maxRssMB: 4096,
    extraEnv: { PIPELINE_TELEMETRY_FILE: '', PIPELINE_TELEMETRY: '', NODE_TEST_CONTEXT: 'child-v8' },
  });
  assert.equal(probe.status, 0);
  assert.equal(probe.output.trim(), '0');

  // Real subprocess check: running emitTelemetry via runShell with NO PIPELINE_TELEMETRY_FILE writes 0 bytes
  // even when PIPELINE_TELEMETRY=1 is explicitly set and cwd is a non-temporary project directory.
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-tel-iso-'));
  try {
    const repoCwd = path.resolve(import.meta.dirname, '..');
    const hookCore = path.resolve(import.meta.dirname, '..', 'lib', 'hook-core.mjs');
    const emitCmd = `node --input-type=module -e 'import { emitTelemetry } from ${JSON.stringify(hookCore)}; emitTelemetry({ event: "sub_probe", cwd: ${JSON.stringify(repoCwd)} });'`;
    const subRes = await runShell(emitCmd, {
      cwd: repoCwd,
      maxRssMB: 4096,
      extraEnv: { PASEO_HOME: tmpHome, PIPELINE_TELEMETRY_FILE: '', PIPELINE_TELEMETRY: '1', NODE_TEST_CONTEXT: 'child-v8' },
    });
    assert.equal(subRes.status, 0);
    const metricsFile = path.join(tmpHome, 'harness-metrics.jsonl');
    const bytes = fs.existsSync(metricsFile) ? fs.statSync(metricsFile).size : 0;
    assert.equal(bytes, 0, 'subprocess launched via runShell must write 0 bytes even when PIPELINE_TELEMETRY=1 on non-temp cwd');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
