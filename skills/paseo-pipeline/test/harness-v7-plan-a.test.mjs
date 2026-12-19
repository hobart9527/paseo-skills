import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { markProviderUnhealthy } from '../lib/paseo.mjs';
import { recommendedWorkerRole, workerBudgetForRole } from '../lib/roles.mjs';
import { assessBashFileRead } from '../lib/bash-guard.mjs';
import { evaluateInTurnReminders } from '../hooks/tool-output-hook.mjs';
import { extractLineIndexedSymbols, summarizeScopeSymbols } from '../lib/code-context.mjs';
import { dispatchSlice } from '../lib/slice-dispatch.mjs';
import { runBrief } from '../brief.mjs';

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

test('Slice 2: Pareto role routing reserves gaogong for high-risk or narrow L tasks; broad non-risk assembly routes to gongbu', () => {
  // Narrow high-risk / narrow L stay gaogong
  assert.equal(recommendedWorkerRole({ est: 'L', scope: ['src/core.ts'], riskSurface: [] }), 'gaogong');
  assert.equal(recommendedWorkerRole({ est: 'M', scope: ['a.ts', 'b.ts', 'c.ts', 'd.ts'], riskSurface: ['money'] }), 'gaogong');
  // Broad multi-file assembly (>3 files) without high-risk surface routes to gongbu (even Est: L or UI)
  assert.equal(recommendedWorkerRole({ est: 'L', scope: ['a.tsx', 'b.tsx', 'c.tsx', 'd.tsx'], riskSurface: [] }), 'gongbu');
  assert.equal(recommendedWorkerRole({ est: 'L', scope: ['a.ts', 'b.ts', 'c.ts', 'd.ts'], riskSurface: ['error-handling'] }), 'gongbu');
  // Narrow UI stays jiangzuo
  assert.equal(recommendedWorkerRole({ est: 'M', scope: ['src/ui/Modal.tsx'], riskSurface: [] }), 'jiangzuo');
  // Budgets give gaogong a tighter brake than gongbu
  assert.ok(workerBudgetForRole('gaogong').hardSteps < workerBudgetForRole('gongbu').hardSteps);
});

test('Slice 2: bash-guard allows cat on existing small files (<=6KB & <=150 lines) while still denying large or missing files', (t) => {
  const { repo } = makeGitRepo(t);
  // Small existing package.json passes
  assert.equal(assessBashFileRead('cat package.json', repo), null);
  assert.equal(assessBashFileRead('cat src/a.mjs src/b.mjs', repo), null);
  // Missing / unresolved path still denied
  assert.equal(assessBashFileRead('cat src/nonexistent.js', repo)?.reasonCode, 'bash_file_read_use_native');
  // Large file (>150 lines) still denied
  fs.writeFileSync(path.join(repo, 'src', 'big.mjs'), Array.from({ length: 180 }, (_, i) => `export const x${i} = ${i};`).join('\n') + '\n');
  assert.equal(assessBashFileRead('cat src/big.mjs', repo)?.reasonCode, 'bash_file_read_use_native');
});

test('Slice 2: tool-output-hook emits one-shot soft and hard step budget brakes', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'v7-budget-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const tr = path.join(tmp, 'tr.jsonl');
  fs.writeFileSync(tr, JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 10000 } } }) + '\n');
  const prevState = process.env.PIPELINE_TIER_GATE_STATE;
  const prevSoft = process.env.PIPELINE_WORKER_SOFT_STEPS;
  const prevHard = process.env.PIPELINE_WORKER_HARD_STEPS;
  process.env.PIPELINE_TIER_GATE_STATE = tmp;
  process.env.PIPELINE_WORKER_SOFT_STEPS = '3';
  process.env.PIPELINE_WORKER_HARD_STEPS = '5';
  t.after(() => {
    if (prevState === undefined) delete process.env.PIPELINE_TIER_GATE_STATE; else process.env.PIPELINE_TIER_GATE_STATE = prevState;
    if (prevSoft === undefined) delete process.env.PIPELINE_WORKER_SOFT_STEPS; else process.env.PIPELINE_WORKER_SOFT_STEPS = prevSoft;
    if (prevHard === undefined) delete process.env.PIPELINE_WORKER_HARD_STEPS; else process.env.PIPELINE_WORKER_HARD_STEPS = prevHard;
  });

  const step = () => evaluateInTurnReminders({ sessionId: 'b-sess', transcriptPath: tr, toolName: 'Bash', toolInput: { command: 'npm test' } });
  assert.equal(step().contexts.length, 0); // 1
  assert.equal(step().contexts.length, 0); // 2
  const s3 = step();
  assert.match(s3.contexts.join('\n'), /budget-guard.*预警线 3/);
  assert.equal(step().contexts.length, 0); // 4 (one-shot)
  const s5 = step();
  assert.match(s5.contexts.join('\n'), /budget-guard.*强收敛预算 5/);
  assert.equal(step().contexts.length, 0); // 6 (one-shot)
});

test('Slice 3: large files emit line-indexed symbol outline and brief.mjs repair inlines cited file:line windows', async (t) => {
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

  // Compiled repair packet from findings file
  const findingsPath = path.join(repo, 'findings.md');
  fs.writeFileSync(findingsPath, [
    '## FINAL Blockers',
    '- F-1: `src/MonolithForm.tsx:422` handleSubmit skips validation guard.',
  ].join('\n'));
  const res = await runBrief(['repair', '--change', 'demo-fix', '--repo', repo, '--base', 'HEAD', '--findings', findingsPath, '--json'], { cwd: repo, quiet: true });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.data.missing.length, 0);
  assert.match(res.data.prompt, /Compiled Repair Packet/);
  assert.match(res.data.prompt, /src\/MonolithForm\.tsx:422/);
  assert.match(res.data.prompt, /handleSubmit = async/);
  assert.match(res.data.prompt, /do NOT create a new OpenSpec change/);
});

test('Slice 3: dispatchSlice emits micro-slice/monolith advisories and land-slice nextCommand', (t) => {
  const { repo } = makeGitRepo(t);
  fs.writeFileSync(path.join(repo, 'src', 'huge.ts'), Array.from({ length: 1600 }, (_, i) => `export const v${i} = ${i};`).join('\n') + '\n');
  const out = dispatchSlice({
    slug: 'wide-slice',
    goal: 'refactor monolith',
    scope: ['src/huge.ts', 'src/a.mjs', 'src/b.mjs', 'src/c.mjs', 'src/d.mjs', 'src/e.mjs'],
    cwd: repo,
    dryRun: true,
  });
  assert.equal(out.ok, true);
  assert.match(out.nextCommand, /pipeline-run\.mjs" land-slice slice\/wide-slice --base main --cleanup --json/);
  assert.ok(out.advisories.some((a) => a.startsWith('ADVISORY_MICRO_SLICE_WIDE:')), JSON.stringify(out.advisories));
  assert.ok(out.advisories.some((a) => a.startsWith('ADVISORY_MONOLITH_FILE: src/huge.ts')), JSON.stringify(out.advisories));
});

test('Slice 3: freeze-check emits ADVISORY_MICRO_SLICE_WIDE when a non-skeleton task exceeds 5 source scopes', (t) => {
  const { repo } = makeGitRepo(t);
  const chg = path.join(repo, 'openspec', 'changes', 'wide-chg');
  fs.mkdirSync(path.join(chg, 'specs', 'core'), { recursive: true });
  fs.writeFileSync(path.join(chg, '.openspec.yaml'), 'schema: paseo-pipeline-v2\n');
  fs.writeFileSync(path.join(chg, 'specs', 'core', 'spec.md'), '## Purpose\nWide slice check for micro-slice advisory enforcement.\n\n## ADDED Requirements\n### Requirement: Wide\nSystem SHALL work.\n#### Scenario: SCEN-WIDE-01 ok\n- **WHEN** called\n- **THEN** ok\n');
  fs.writeFileSync(path.join(chg, 'tasks.md'), [
    '## 1. Tasks',
    '- [ ] 1.1 T-01 broad task',
    '  - Depends on: none',
    '  - Write scope: src/a.mjs, src/b.mjs, src/c.mjs, src/d.mjs, src/e.mjs, src/f.mjs',
    '  - Verify with: node --test',
    '  - Scenarios: SCEN-WIDE-01',
  ].join('\n') + '\n');
  const fc = spawnSync(process.execPath, [path.join(ROOT, 'freeze-check.mjs'), chg, '--structural', '--json'], { cwd: repo, encoding: 'utf8' });
  const parsed = JSON.parse(fc.stdout || '{}');
  assert.ok(Array.isArray(parsed.advisories), fc.stdout + fc.stderr);
  assert.ok(parsed.advisories.some((a) => a.startsWith('ADVISORY_MICRO_SLICE_WIDE T-01:')), JSON.stringify(parsed.advisories));
});



