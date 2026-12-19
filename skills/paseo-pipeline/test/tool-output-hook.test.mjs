import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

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
