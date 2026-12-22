import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { markProviderUnhealthy } from '../lib/paseo.mjs';
import * as roles from '../lib/roles.mjs';
import * as bashGuard from '../lib/bash-guard.mjs';
import { evaluateInTurnReminders } from '../hooks/tool-output-hook.mjs';
import { extractLineIndexedSymbols, summarizeScopeSymbols } from '../lib/code-context.mjs';
import { dispatchSlice } from '../lib/slice-dispatch.mjs';
import { runBrief } from '../brief.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOOL_GUARD = path.join(ROOT, 'hooks', 'tool-guard-hook.mjs');
const TOOL_OUTPUT = path.join(ROOT, 'hooks', 'tool-output-hook.mjs');

function runHook(script, payload, env = {}) {
  const res = spawnSync(process.execPath, [script], { input: JSON.stringify(payload), encoding: 'utf8', env: { ...process.env, ...env } });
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

test('Plan A: MCP provider circuit breaker fails over cooling-down role and records fresh transcript faults only', (t) => {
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
    tool_input: { provider: 'hanlin', title: '[Slice] hanlin c1', initialPrompt: 'author' },
  }, { PASEO_HOME: paseoHome, PIPELINE_PROVIDER_HEALTH_FILE: healthFile });
  assert.equal(out.permissionDecision, 'allow');
  assert.equal(out.updatedInput.provider, 'claude/flash');
  assert.equal(out.updatedInput.settings?.thinkingOptionId, 'medium');
  assert.match(out.additionalContext || '', /failed over hanlin -> gongbu/);

  const freshTs = new Date().toISOString();
  const tr = path.join(tmp, 'tr.jsonl');
  fs.writeFileSync(tr, [
    JSON.stringify({ timestamp: freshTs, type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu1', name: 'mcp__paseo__create_agent', input: { provider: 'jiangzuo', title: '[Slice] ui' } }] } }),
    JSON.stringify({ timestamp: freshTs, type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', is_error: true, content: 'API Error: 503 [kimi/k3] [429] quota exceeded' }] } }),
  ].join('\n') + '\n');
  const out2 = runHook(TOOL_GUARD, {
    tool_name: 'mcp__paseo__create_agent', transcript_path: tr,
    tool_input: { provider: 'jiangzuo', title: '[Slice] ui-2', labels: { 'pipeline.slice': 'ui-2' }, initialPrompt: 'ui work' },
  }, { PASEO_HOME: paseoHome, PIPELINE_PROVIDER_HEALTH_FILE: healthFile });
  assert.equal(out2.permissionDecision, 'allow');
  assert.equal(out2.updatedInput.provider, 'claude/flash');
  assert.match(out2.additionalContext || '', /failed over jiangzuo -> gongbu/);

  const healthFile2 = path.join(paseoHome, 'provider-health-expired.json');
  fs.writeFileSync(healthFile2, JSON.stringify({ 'claude/kimi': { cooldownUntil: Date.now() - 10_000, reason: 'old' } }));
  const trOld = path.join(tmp, 'tr-old.jsonl');
  fs.writeFileSync(trOld, [
    JSON.stringify({ timestamp: '2020-01-01T00:00:00.000Z', type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu-old', name: 'mcp__paseo__create_agent', input: { provider: 'jiangzuo', title: '[Slice] old' } }] } }),
    JSON.stringify({ timestamp: '2020-01-01T00:00:05.000Z', type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu-old', is_error: true, content: 'API Error: 503 [kimi/k3] [429] quota exceeded' }] } }),
  ].join('\n') + '\n');
  const outRecovered = runHook(TOOL_GUARD, {
    tool_name: 'mcp__paseo__create_agent', transcript_path: trOld,
    tool_input: { provider: 'jiangzuo', title: '[Slice] ui-recovered', labels: { 'pipeline.slice': 'ui-recovered' }, initialPrompt: 'ui work' },
  }, { PASEO_HOME: paseoHome, PIPELINE_PROVIDER_HEALTH_FILE: healthFile2 });
  assert.equal(outRecovered.permissionDecision, 'allow');
  assert.equal(outRecovered.updatedInput.provider, 'claude/kimi');
  assert.doesNotMatch(outRecovered.additionalContext || '', /failed over/);
});

test('Plan A: tracked slice dispatch enforces notifyOnFinish: true and single-writer deny precedes allow', (t) => {
  const { tmp, repo } = makeGitRepo(t);
  const paseoHome = path.join(tmp, 'paseo');
  fs.mkdirSync(paseoHome, { recursive: true });
  fs.writeFileSync(path.join(paseoHome, 'config.json'), JSON.stringify({
    daemon: { agentProfiles: [{ id: 'agent_profile_gongbu', name: '开发（工部）', provider: 'claude', model: 'flash', modeId: 'auto', thinkingOptionId: 'medium' }] },
  }));

  const enforced = runHook(TOOL_GUARD, {
    tool_name: 'mcp__paseo__create_agent', cwd: repo,
    tool_input: { provider: 'gongbu', title: '[Slice] s1', labels: { 'pipeline.slice': 's1' }, notifyOnFinish: false, initialPrompt: 'do work' },
  }, { PASEO_HOME: paseoHome });
  assert.equal(enforced.permissionDecision, 'allow');
  assert.equal(enforced.updatedInput.notifyOnFinish, true);
  assert.match(enforced.additionalContext || '', /Enforced notifyOnFinish: true/);

  const realRepo = fs.realpathSync(repo);
  const agentDir = path.join(paseoHome, 'agents', realRepo.replace(/^\/+/, '').replaceAll('/', '-'));
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, 'active-writer.json'), JSON.stringify({
    id: 'active-writer-1234', title: '[Slice] gongbu active', lastStatus: 'running',
    updatedAt: new Date().toISOString(), labels: { 'pipeline.role': 'gongbu', 'paseo.parent-agent-id': 'parent-1' },
  }));
  const denied = runHook(TOOL_GUARD, {
    tool_name: 'mcp__paseo__create_agent', cwd: repo,
    tool_input: { provider: 'gongbu', title: '[Slice] s3', labels: { 'pipeline.slice': 's3' }, initialPrompt: 'do work' },
  }, { PASEO_HOME: paseoHome });
  assert.equal(denied.permissionDecision, 'deny');
  assert.match(denied.permissionDecisionReason || '', /wave_dispatch|pipeline\.lease|already running/);
});

test('Plan A + Phase 1: unified tool-guard-hook enforces Write/Edit scope lock in guarded slice worktree', (t) => {
  const { tmp, repo } = makeGitRepo(t);
  const wt = path.join(tmp, 'slice-s1');
  const add = spawnSync('git', ['-C', repo, 'worktree', 'add', '-b', 'slice/s1', wt, 'main'], { encoding: 'utf8' });
  assert.equal(add.status, 0, add.stderr);
  const gdir = spawnSync('git', ['-C', wt, 'rev-parse', '--git-dir'], { encoding: 'utf8' }).stdout.trim();
  const absGdir = path.isAbsolute(gdir) ? gdir : path.resolve(wt, gdir);
  fs.writeFileSync(path.join(absGdir, 'paseo-task-guard.json'), JSON.stringify({ taskId: 'slice:s1', role: 'gongbu', change: 's1', scopes: ['src/a.mjs'], immutablePaths: [] }));

  const out = runHook(TOOL_GUARD, {
    tool_name: 'Edit', cwd: wt,
    tool_input: { file_path: path.join(wt, 'src', 'b.mjs'), old_string: '2', new_string: '3' },
  });
  assert.equal(out.permissionDecision, 'deny');
  assert.match(out.permissionDecisionReason || '', /outside slice:s1 frozen Write scope/);

  const ok = runHook(TOOL_GUARD, {
    tool_name: 'Edit', cwd: wt,
    tool_input: { file_path: path.join(wt, 'src', 'a.mjs'), old_string: '1', new_string: '2' },
  });
  assert.deepEqual(ok, {});
});

test('SCEN-HH-09: dead role routing/budget exports and assessBashFileRead are removed while live guards stay intact', () => {
  for (const dead of ['WORKER_BUDGETS', 'workerBudgetForRole', 'recommendedWorkerRole', 'UI_SCOPE_RE']) {
    assert.equal(dead in roles, false, `expected ${dead} to be removed from lib/roles.mjs`);
  }
  for (const live of ['ROLES', 'ROLE_NAMES', 'IMPLEMENTER_ROLES', 'WRITER_ROLES', 'profileIdOf', 'roleFallbackChain']) {
    assert.equal(live in roles, true, `expected ${live} to remain exported from lib/roles.mjs`);
  }
  assert.equal('assessBashFileRead' in bashGuard, false, 'expected assessBashFileRead to be removed from lib/bash-guard.mjs');
  for (const live of ['assessBashWriteEscape', 'assessSliceMergeBypass', 'isBusyWaitPolling']) {
    assert.equal(typeof bashGuard[live], 'function', `expected ${live} to remain exported from lib/bash-guard.mjs`);
  }
});

test('Plan A: tool-output-hook counts Edit and other tool calls toward one-shot soft and hard step budget brakes', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'v7-budget-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const tr = path.join(tmp, 'tr.jsonl');
  fs.writeFileSync(tr, JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 10000 } } }) + '\n');
  const env = { PIPELINE_TIER_GATE_STATE: tmp, PIPELINE_WORKER_SOFT_STEPS: '3', PIPELINE_WORKER_HARD_STEPS: '5' };
  const editStep = (i) => runHook(TOOL_OUTPUT, {
    tool_name: 'Edit', session_id: 'b-edit-sess', transcript_path: tr,
    tool_input: { file_path: `/tmp/f${i}.ts`, old_string: 'a', new_string: 'b' }, tool_response: 'ok',
  }, env);
  assert.equal(editStep(1).additionalContext, undefined);
  assert.equal(editStep(2).additionalContext, undefined);
  assert.match(editStep(3).additionalContext || '', /budget-guard.*预警线 3/);
  assert.equal(editStep(4).additionalContext, undefined);
  assert.match(editStep(5).additionalContext || '', /budget-guard.*强收敛预算 5/);
  assert.equal(editStep(6).additionalContext, undefined);
  assert.equal(evaluateInTurnReminders({ sessionId: 'b-empty', transcriptPath: tr, toolName: '', toolInput: {} }).contexts.length, 0);
});

test('Plan A: large files emit line-indexed symbol outline within 1400B budget and brief.mjs repair inlines cited windows', async (t) => {
  const { repo } = makeGitRepo(t);
  const bigLines = [
    'export function initForm() { return 1; }',
    ...Array.from({ length: 420 }, (_, i) => `const pad_${i} = ${i};`),
    'const handleSubmit = async (req) => { return req; };',
    'export function submitBill(id) { return id; }',
  ];
  fs.writeFileSync(path.join(repo, 'src', 'MonolithForm.tsx'), bigLines.join('\n') + '\n');
  const indexed = extractLineIndexedSymbols(bigLines.join('\n'), '.tsx');
  assert.match(indexed, /L1: export function initForm/);
  assert.match(indexed, /L422: const handleSubmit/);
  const outline = summarizeScopeSymbols(repo, ['src/MonolithForm.tsx'], 2400);
  assert.match(outline, /423 lines — large file/);
  assert.match(outline, /L423: export function submitBill/);

  const denseLines = Array.from({ length: 30 }, (_, i) => [
    `export function handleLongValidationWorkflowStep${String(i).padStart(2, '0')}(inputPayload, validationContext, options) {`,
    ...Array.from({ length: 15 }, (_, j) => `  const step_${i}_${j} = ${j};`),
    '  return inputPayload;',
    '}',
  ]).flat();
  fs.writeFileSync(path.join(repo, 'src', 'DenseMonolith.ts'), denseLines.join('\n') + '\n');
  const fitted = summarizeScopeSymbols(repo, ['src/DenseMonolith.ts'], 1400);
  assert.ok(fitted.length > 0 && fitted.length <= 1400, `expected fitted outline (0 < len <= 1400), got ${fitted.length}`);
  assert.match(fitted, /L1: export function handleLongValidationWorkflowStep00/);
  assert.match(fitted, /\.\.\. \[\d+ more symbols\]/);

  const findingsPath = path.join(repo, 'findings.md');
  fs.writeFileSync(findingsPath, '## Blockers\n- F-1: `src/MonolithForm.tsx:422` handleSubmit skips validation guard.\n');
  const res = await runBrief(['repair', '--change', 'demo-fix', '--repo', repo, '--base', 'HEAD', '--findings', findingsPath, '--json'], { cwd: repo, quiet: true });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.data.prompt, /Compiled Repair Packet/);
  assert.match(res.data.prompt, /src\/MonolithForm\.tsx:422/);
  assert.match(res.data.prompt, /handleSubmit = async/);
  assert.match(res.data.prompt, /do NOT create a new OpenSpec change/);
});

test('Plan A + SCEN-HH-10: dispatchSlice emits micro-slice/monolith advisories, hard stop 120, and shift-left self-check', (t) => {
  const { repo } = makeGitRepo(t);
  fs.writeFileSync(path.join(repo, 'src', 'huge.ts'), Array.from({ length: 1600 }, (_, i) => `export const v${i} = ${i};`).join('\n') + '\n');
  const out = dispatchSlice({
    slug: 'wide-slice', goal: 'refactor monolith',
    scope: ['src/huge.ts', 'src/a.mjs', 'src/b.mjs', 'src/c.mjs', 'src/d.mjs', 'src/e.mjs'],
    cwd: repo, dryRun: true,
  });
  assert.equal(out.ok, true);
  assert.match(out.nextCommand, /pipeline-run\.mjs" land-slice slice\/wide-slice --base main --cleanup --json/);
  assert.ok(out.advisories.some((a) => a.startsWith('ADVISORY_MICRO_SLICE_WIDE:')));
  assert.ok(out.advisories.some((a) => a.startsWith('ADVISORY_MONOLITH_FILE: src/huge.ts')));
  const prompt = out.createAgentPayload.initialPrompt;
  assert.match(prompt, /\(hard stop at 120\)/);
  assert.doesNotMatch(prompt, /\(hard stop at 100\)/);
  assert.doesNotMatch(prompt, /blocked by PreToolUse/);
  assert.match(prompt, /SCEN-\*/);
  assert.match(prompt, /data\/money integrity/);
  assert.match(prompt, /auth\/security/);
  assert.match(prompt, /crash\/recovery/);
  assert.match(prompt, /concurrency/);
  assert.match(prompt, /fail if production code is reverted/);
});
