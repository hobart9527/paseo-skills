import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { markProviderUnhealthy } from '../lib/paseo.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOOL_GUARD = path.join(ROOT, 'hooks', 'tool-guard-hook.mjs');
const TIER_WRITE = path.join(ROOT, 'hooks', 'tier-write-hook.mjs');
const TIER_REMINDER = path.join(ROOT, 'hooks', 'tier-reminder-hook.mjs');

function runHook(script, payload, env = {}) {
  const res = spawnSync(process.execPath, [script], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const txt = (res.stdout || '').trim();
  return txt ? JSON.parse(txt).hookSpecificOutput || {} : {};
}

function makeGitRepo(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-v7-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'demo', type: 'module', scripts: { test: 'node --test' } }, null, 2) + '\n');
  fs.writeFileSync(path.join(repo, 'src', 'a.mjs'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(repo, 'src', 'b.mjs'), 'export const b = 2;\n');
  for (const args of [['init', '-b', 'main'], ['config', 'user.email', 't@t.local'], ['config', 'user.name', 't'], ['add', '.'], ['commit', '-qm', 'init']]) {
    const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  }
  return { tmp, repo };
}

test('Slice 1: MCP provider circuit breaker fails over cooling-down role and records fault from transcript', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'v7-cb-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const paseoHome = path.join(tmp, 'paseo');
  fs.mkdirSync(paseoHome, { recursive: true });
  fs.writeFileSync(path.join(paseoHome, 'config.json'), JSON.stringify({
    daemon: {
      agentProfiles: [
        { id: 'agent_profile_hanlin', name: '架构（翰林）', provider: 'antigravity', model: 'gemini-4-neon', modeId: 'full-access', thinkingOptionId: 'high' },
        { id: 'agent_profile_jiangzuo', name: '界面（将作）', provider: 'claude', model: 'kimi', modeId: 'auto', thinkingOptionId: 'high' },
        { id: 'agent_profile_gongbu', name: '开发（工部）', provider: 'claude', model: 'flash', modeId: 'auto', thinkingOptionId: 'medium' },
      ],
    },
  }));
  const healthFile = path.join(paseoHome, 'provider-health.json');
  markProviderUnhealthy('antigravity/gemini-4-neon', { reason: '503 Service Unavailable', home: paseoHome });

  const out = runHook(TOOL_GUARD, {
    tool_name: 'mcp__paseo__create_agent',
    tool_input: { provider: 'hanlin', title: '[Pipeline] hanlin c1', labels: { 'pipeline.change': 'c1' }, initialPrompt: 'author' },
  }, { PASEO_HOME: paseoHome, PIPELINE_PROVIDER_HEALTH_FILE: healthFile });
  assert.equal(out.permissionDecision, 'allow');
  assert.equal(out.updatedInput.provider, 'claude/flash');
  assert.equal(out.updatedInput.settings?.thinkingOptionId, 'medium');
  assert.match(out.additionalContext || '', /failed over hanlin -> gongbu/);

  // Passive fault capture from transcript triggers failover on next call
  const tr = path.join(tmp, 'tr.jsonl');
  fs.writeFileSync(tr, [
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu1', name: 'mcp__paseo__create_agent', input: { provider: 'jiangzuo', title: '[Slice] ui' } }] } }),
    JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', is_error: true, content: 'API Error: 503 [kimi/k3] [429] quota exceeded' }] } }),
  ].join('\n') + '\n');
  const out2 = runHook(TOOL_GUARD, {
    tool_name: 'mcp__paseo__create_agent',
    transcript_path: tr,
    tool_input: { provider: 'jiangzuo', title: '[Slice] ui-2', labels: { 'pipeline.slice': 'ui-2' }, initialPrompt: 'ui work' },
  }, { PASEO_HOME: paseoHome, PIPELINE_PROVIDER_HEALTH_FILE: healthFile });
  assert.equal(out2.permissionDecision, 'allow');
  assert.equal(out2.updatedInput.provider, 'claude/flash');
  assert.match(out2.additionalContext || '', /failed over jiangzuo -> gongbu/);
});

test('Slice 1: tracked dispatch enforces notifyOnFinish: true when explicitly false, and primary >=3 compactions asks', (t) => {
  const { tmp, repo } = makeGitRepo(t);
  const paseoHome = path.join(tmp, 'paseo');
  const stateDir = path.join(tmp, 'state');
  fs.mkdirSync(paseoHome, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(paseoHome, 'config.json'), JSON.stringify({
    daemon: { agentProfiles: [{ id: 'agent_profile_gongbu', name: '开发（工部）', provider: 'claude', model: 'flash', modeId: 'auto', thinkingOptionId: 'medium' }] },
  }));

  const enforced = runHook(TOOL_GUARD, {
    tool_name: 'mcp__paseo__create_agent',
    cwd: repo,
    session_id: 'sess-fresh',
    tool_input: { provider: 'gongbu', title: '[Slice] s1', labels: { 'pipeline.slice': 's1' }, notifyOnFinish: false, initialPrompt: 'do work' },
  }, { PASEO_HOME: paseoHome, PIPELINE_TIER_GATE_STATE: stateDir });
  assert.equal(enforced.permissionDecision, 'allow');
  assert.equal(enforced.updatedInput.notifyOnFinish, true);
  assert.match(enforced.additionalContext || '', /Enforced notifyOnFinish: true/);

  // Primary session at compactCount >= 3 asks before launching new orchestrated worker
  fs.writeFileSync(path.join(stateDir, 'sess-zombie.json'), JSON.stringify({ __meta: { compactCount: 3 } }));
  const asked = runHook(TOOL_GUARD, {
    tool_name: 'mcp__paseo__create_agent',
    cwd: repo,
    session_id: 'sess-zombie',
    tool_input: { provider: 'gongbu', title: '[Slice] s2', labels: { 'pipeline.slice': 's2' }, initialPrompt: 'do work' },
  }, { PASEO_HOME: paseoHome, PIPELINE_TIER_GATE_STATE: stateDir });
  assert.equal(asked.permissionDecision, 'ask');
  assert.match(asked.permissionDecisionReason || '', /累计压缩 3 次/);
  assert.equal(asked.updatedInput?.provider, 'claude/flash');

  // Reminder warns early at compactCount === 2
  fs.writeFileSync(path.join(stateDir, 'sess-two.json'), JSON.stringify({ __meta: { compactCount: 2 } }));
  const rem = runHook(TIER_REMINDER, { prompt: 'why?', session_id: 'sess-two', cwd: repo }, { PIPELINE_TIER_GATE_STATE: stateDir });
  assert.match(rem.additionalContext || '', /session-freshness.*累计压缩 2 次/);
});

test('Slice 1: tier-write-hook tags Tier 2 slice task_scope_violation with tier:"2" and actionable stop-retry hint', (t) => {
  const { tmp, repo } = makeGitRepo(t);
  const wt = path.join(tmp, 'slice-s1');
  const tel = path.join(tmp, 'metrics.jsonl');
  const add = spawnSync('git', ['-C', repo, 'worktree', 'add', '-b', 'slice/s1', wt, 'main'], { encoding: 'utf8' });
  assert.equal(add.status, 0, add.stderr);
  const gdir = spawnSync('git', ['-C', wt, 'rev-parse', '--git-dir'], { encoding: 'utf8' }).stdout.trim();
  const absGdir = path.isAbsolute(gdir) ? gdir : path.resolve(wt, gdir);
  fs.writeFileSync(path.join(absGdir, 'paseo-task-guard.json'), JSON.stringify({
    taskId: 'slice:s1', role: 'gongbu', change: 's1', scopes: ['src/a.mjs'], immutablePaths: [],
  }));

  const out = runHook(TIER_WRITE, {
    tool_name: 'Edit',
    session_id: 'slice-sess',
    cwd: wt,
    tool_input: { file_path: path.join(wt, 'src', 'b.mjs'), old_string: '2', new_string: '3' },
  }, { PIPELINE_TELEMETRY_FILE: tel });
  assert.equal(out.permissionDecision, 'deny');
  assert.match(out.permissionDecisionReason || '', /Do not retry out-of-scope edits/);
  const ev = JSON.parse(fs.readFileSync(tel, 'utf8').trim().split('\n').at(-1));
  assert.equal(ev.event, 'tier_write');
  assert.equal(ev.tier, '2');
  assert.equal(ev.reasonCode, 'task_scope_violation');
});
