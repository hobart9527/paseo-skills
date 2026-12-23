import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { assessSliceMergeBypass } from '../lib/bash-guard.mjs';

const GUARD = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'tool-guard-hook.mjs');

function guard(payload, env = {}) {
  const res = spawnSync('node', [GUARD], { input: JSON.stringify(payload), encoding: 'utf8', env: { ...process.env, ...env } });
  assert.equal(res.status, 0, res.stderr);
  return res.stdout ? JSON.parse(res.stdout).hookSpecificOutput : {};
}

function makePaseoConfig(t, profiles) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ daemon: { agentProfiles: profiles } }));
  return home;
}

function makeWorktree(t) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-wt-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repo = path.join(tmp, 'repo');
  const wt = path.join(tmp, 'wt');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src/allowed.ts'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(repo, 'src/forbidden.ts'), 'export const b = 2;\n');
  const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo, env: gitEnv });
  execFileSync('git', ['add', '.'], { cwd: repo, env: gitEnv });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: repo, env: gitEnv });
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'slice/s1', wt, 'main'], { cwd: repo, env: gitEnv });
  const gdirRaw = execFileSync('git', ['rev-parse', '--git-dir'], { cwd: wt, env: gitEnv, encoding: 'utf8' }).trim();
  const gitDir = path.isAbsolute(gdirRaw) ? gdirRaw : path.resolve(wt, gdirRaw);
  return { tmp, repo, wt, gitDir };
}

test('create_workspace strips branch-off extras and placeholder serverId', () => {
  const out = guard({
    tool_name: 'mcp__paseo__create_workspace',
    tool_input: { serverId: 'self', isolation: 'worktree', branchName: 'feat/x', baseBranch: 'main', branch: 'main', prNumber: 1, forge: 'github' },
  });
  assert.equal(out.permissionDecision, 'allow');
  assert.deepEqual(out.updatedInput, { isolation: 'worktree', branchName: 'feat/x', baseBranch: 'main' });

  assert.deepEqual(guard({ tool_name: 'mcp__paseo__create_workspace', tool_input: { serverId: 'srv_real123', isolation: 'worktree', mode: 'checkout-branch', branch: 'feat/x' } }), {});
});

test('create_agent binds role names/Chinese aliases, fills modeId, sanitizes title/workspaceId, and blocks Agent-only params', (t) => {
  const home = makePaseoConfig(t, [
    { id: 'agent_profile_gongbu', name: '开发（工部）', provider: 'claude', model: 'flash', modeId: 'auto', thinkingOptionId: 'medium' },
    { id: 'agent_profile_anchasi', name: '审查（按察司）', provider: 'codex', model: 'gpt-5', modeId: 'full-access' },
  ]);
  const r1 = guard({
    tool_name: 'mcp__paseo__create_agent',
    tool_input: { provider: 'gongbu', workspaceId: 'self', initialPrompt: '# Fix bug\ndetails', settings: { thinkingOptionId: 'low' } },
  }, { PASEO_HOME: home });
  assert.equal(r1.permissionDecision, 'allow');
  assert.equal(r1.updatedInput.provider, 'claude/flash');
  assert.equal(r1.updatedInput.workspaceId, undefined);
  assert.equal(r1.updatedInput.title, 'Fix bug');
  assert.deepEqual(r1.updatedInput.settings, { modeId: 'auto', thinkingOptionId: 'medium' });

  const r2 = guard({
    tool_name: 'mcp__paseo__create_agent',
    tool_input: { provider: '按察司', title: 'Review PR', initialPrompt: 'review' },
  }, { PASEO_HOME: home });
  assert.equal(r2.permissionDecision, 'allow');
  assert.equal(r2.updatedInput.provider, 'codex/gpt-5');
  assert.deepEqual(r2.updatedInput.settings, { modeId: 'full-access' });

  const badBare = guard({ tool_name: 'mcp__paseo__create_agent', tool_input: { provider: 'unknown-bare', title: 'x', initialPrompt: 'y' } }, { PASEO_HOME: home });
  assert.equal(badBare.permissionDecision, 'deny');

  const badSync = guard({ tool_name: 'mcp__paseo__create_agent', tool_input: { provider: 'claude/flash', run_in_background: false, title: 'x', initialPrompt: 'y' } }, { PASEO_HOME: home });
  assert.equal(badSync.permissionDecision, 'deny');
});

test('Agent tool denies built-in independent code review while allowing normal Explore agents', () => {
  const denied = guard({ tool_name: 'Agent', tool_input: { description: 'Tier 2 independent review', prompt: 'Output PASS or BLOCKED.' } });
  assert.equal(denied.permissionDecision, 'deny');
  const allowed = guard({ tool_name: 'Agent', tool_input: { subagent_type: 'Explore', description: 'Find auth callers', prompt: 'List callers of verifyToken' } });
  assert.deepEqual(allowed, {});
});

test('Write/Edit and Bash write-escape enforce paseo-task-guard.json scopes and read-only roles', (t) => {
  const { wt, gitDir } = makeWorktree(t);
  fs.writeFileSync(path.join(gitDir, 'paseo-task-guard.json'), JSON.stringify({ taskId: 'slice:s1', role: 'gongbu', scopes: ['src/allowed.ts'], immutablePaths: [] }));

  assert.equal(guard({ tool_name: 'Write', cwd: wt, tool_input: { file_path: path.join(wt, 'src/forbidden.ts') } }).permissionDecision, 'deny');
  assert.deepEqual(guard({ tool_name: 'Write', cwd: wt, tool_input: { file_path: path.join(wt, 'src/allowed.ts') } }), {});
  assert.equal(guard({ tool_name: 'Bash', cwd: wt, tool_input: { command: 'echo x > src/forbidden.ts' } }).permissionDecision, 'deny');
  assert.deepEqual(guard({ tool_name: 'Bash', cwd: wt, tool_input: { command: 'git commit -m "feat: ok\n\nCo-Authored-By: Claude <noreply@anthropic.com>"' } }), {});
  assert.equal(guard({ tool_name: 'Bash', cwd: wt, tool_input: { command: 'sleep 30' } }).permissionDecision, 'deny');

  // Read-only anchasi role cannot write even inside allowed scope
  const home = makePaseoConfig(t, []);
  const enc = wt.replace(/^\/+/, '').replaceAll('/', '-');
  fs.mkdirSync(path.join(home, 'agents', enc), { recursive: true });
  fs.writeFileSync(path.join(home, 'agents', enc, 'rev-1.json'), JSON.stringify({ id: 'rev-1', labels: { 'pipeline.role': 'anchasi' } }));
  const roDeny = guard({ tool_name: 'Edit', cwd: wt, tool_input: { file_path: path.join(wt, 'src/allowed.ts') } }, { PASEO_HOME: home, PASEO_AGENT_ID: 'rev-1' });
  assert.equal(roDeny.permissionDecision, 'deny');
  assert.match(roDeny.permissionDecisionReason, /Read-only role \(anchasi\)/);
});

test('worker_nested_dispatch blocks spawned workers, and single-writer/review lock blocks concurrent conflicts', (t) => {
  const { wt } = makeWorktree(t);
  const home = makePaseoConfig(t, [
    { id: 'agent_profile_gongbu', name: '开发（工部）', provider: 'claude', model: 'flash', modeId: 'auto' },
    { id: 'agent_profile_anchasi', name: '审查（按察司）', provider: 'codex', model: 'gpt-5', modeId: 'full-access' },
  ]);
  fs.mkdirSync(path.join(home, 'projects'), { recursive: true });
  fs.writeFileSync(path.join(home, 'projects', 'workspaces.json'), JSON.stringify([{ workspaceId: 'ws-wt', cwd: wt }]));

  // Linked slice/* worktree worker cannot spawn nested create_agent
  const nested = guard({
    tool_name: 'mcp__paseo__create_agent', cwd: wt,
    tool_input: { provider: 'gongbu', workspaceId: 'ws-wt', title: 'sub', initialPrompt: 'x' },
  }, { PASEO_HOME: home });
  assert.equal(nested.permissionDecision, 'deny');
  assert.match(nested.permissionDecisionReason, /never spawn nested child agents/);

  // Active reviewer in target worktree blocks writer dispatch from parent
  const enc = wt.replace(/^\/+/, '').replaceAll('/', '-');
  fs.mkdirSync(path.join(home, 'agents', enc), { recursive: true });
  fs.writeFileSync(path.join(home, 'agents', enc, 'r1.json'), JSON.stringify({
    id: 'r1', title: 'Independent Tier 2 review', lastStatus: 'running', updatedAt: new Date().toISOString(), labels: { 'pipeline.role': 'anchasi' },
  }));
  const revConflict = guard({
    tool_name: 'mcp__paseo__create_agent',
    tool_input: { provider: 'gongbu', workspaceId: 'ws-wt', title: '[Slice] write', initialPrompt: 'edit' },
  }, { PASEO_HOME: home });
  assert.equal(revConflict.permissionDecision, 'deny');
  assert.match(revConflict.permissionDecisionReason, /Review agent r1/);
});

test('pre-dispatch 1+1 review budget denies 3rd anchasi dispatch after 2 BLOCKED verdicts, exempting unrecorded failures', (t) => {
  const { repo, wt } = makeWorktree(t);
  const home = makePaseoConfig(t, [
    { id: 'agent_profile_anchasi', name: '审查（按察司）', provider: 'codex', model: 'gpt-5', modeId: 'full-access' },
  ]);
  fs.mkdirSync(path.join(home, 'projects'), { recursive: true });
  fs.writeFileSync(path.join(home, 'projects', 'workspaces.json'), JSON.stringify([{ workspaceId: 'ws-wt', cwd: wt }]));

  // Without recorded BLOCKED verdicts (e.g., failed/cancelled runs), reviewer dispatch is allowed
  const ok1 = guard({ tool_name: 'mcp__paseo__create_agent', tool_input: { provider: 'anchasi', workspaceId: 'ws-wt', title: '[Review] tier2 r1', initialPrompt: 'review' } }, { PASEO_HOME: home });
  assert.equal(ok1.permissionDecision, 'allow');

  // Write 2 BLOCKED verdicts to common git ledger for branch slice/s1
  const ledger = path.join(repo, '.git', 'paseo-reviews.jsonl');
  fs.writeFileSync(ledger, [
    JSON.stringify({ ts: 1, mode: 'tier2', verdict: 'BLOCKED', reviewer: 'a1', sha: '0'.repeat(40), branch: 'slice/s1' }),
    JSON.stringify({ ts: 2, mode: 'tier2', verdict: 'BLOCKED', reviewer: 'a2', sha: '1'.repeat(40), branch: 'slice/s1' }),
  ].join('\n') + '\n');
  const blocked3 = guard({ tool_name: 'mcp__paseo__create_agent', tool_input: { provider: 'anchasi', workspaceId: 'ws-wt', title: '[Review] tier2 r3', initialPrompt: 'review' } }, { PASEO_HOME: home });
  assert.equal(blocked3.permissionDecision, 'deny');
  assert.match(blocked3.permissionDecisionReason, /review budget exhausted/);

  // HUMAN_ACCEPT resets active BLOCKED count
  fs.appendFileSync(ledger, JSON.stringify({ ts: 3, mode: 'tier2', verdict: 'HUMAN_ACCEPT', reviewer: 'human', sha: '1'.repeat(40), branch: 'slice/s1' }) + '\n');
  const resetOk = guard({ tool_name: 'mcp__paseo__create_agent', tool_input: { provider: 'anchasi', workspaceId: 'ws-wt', title: '[Review] tier2 next', initialPrompt: 'review' } }, { PASEO_HOME: home });
  assert.equal(resetOk.permissionDecision, 'allow');
});

test('SCEN-HH-09: read-only Bash cat/sed -n/head/tail pass through while write-escape, slice-merge-bypass, and busy-wait stay denied', (t) => {
  const { repo, wt, gitDir } = makeWorktree(t);
  fs.writeFileSync(path.join(gitDir, 'paseo-task-guard.json'), JSON.stringify({ taskId: 'slice:s1', role: 'gongbu', scopes: ['src/allowed.ts'], immutablePaths: [] }));
  fs.writeFileSync(path.join(wt, 'src/big.txt'), Array.from({ length: 200 }, (_, i) => `line ${i} ${'x'.repeat(40)}`).join('\n') + '\n');

  for (const command of [
    'cat src/big.txt',
    'cat src/big.txt | head -n 300',
    'cat src/big.txt | tail -n 300',
    'head -n 300 src/big.txt',
    'tail -n 300 src/big.txt',
    "sed -n '1,500p' src/big.txt",
    'cat src/missing.txt',
  ]) {
    assert.deepEqual(guard({ tool_name: 'Bash', cwd: wt, tool_input: { command } }), {}, command);
  }

  const writeEscape = guard({ tool_name: 'Bash', cwd: wt, tool_input: { command: 'echo x > src/forbidden.ts' } });
  assert.equal(writeEscape.permissionDecision, 'deny');
  const mergeBypass = guard({ tool_name: 'Bash', cwd: repo, tool_input: { command: 'git merge slice/s1' } });
  assert.equal(mergeBypass.permissionDecision, 'deny');
  assert.match(mergeBypass.permissionDecisionReason, /land-slice slice\/s1/);
  const busyWait = guard({ tool_name: 'Bash', cwd: wt, tool_input: { command: 'sleep 30' } });
  assert.equal(busyWait.permissionDecision, 'deny');
  assert.match(busyWait.permissionDecisionReason, /busy-wait/);
});

test('bare git merge of guarded slice branch is denied unless override or guard cleared', (t) => {
  const { repo, gitDir } = makeWorktree(t);
  fs.writeFileSync(path.join(gitDir, 'paseo-task-guard.json'), JSON.stringify({ taskId: 'slice:s1', role: 'gongbu', scopes: ['src/allowed.ts'] }));
  const cmd = 'git merge slice/s1';

  assert.equal(assessSliceMergeBypass(cmd, repo)?.reasonCode, 'slice_merge_bypass');
  const denied = guard({ tool_name: 'Bash', cwd: repo, tool_input: { command: cmd } });
  assert.equal(denied.permissionDecision, 'deny');
  assert.match(denied.permissionDecisionReason, /slice_land/);
  assert.match(denied.permissionDecisionReason, /land-slice slice\/s1/);

  assert.equal(assessSliceMergeBypass('git merge --no-ff slice/s1', repo)?.reasonCode, 'slice_merge_bypass');
  assert.equal(assessSliceMergeBypass('git merge main', repo), null);
  assert.equal(assessSliceMergeBypass('git merge --abort', repo), null);
  assert.equal(assessSliceMergeBypass('echo "git merge slice/s1"', repo), null);
  assert.deepEqual(guard({ tool_name: 'Bash', cwd: repo, tool_input: { command: cmd } }, { PIPELINE_ALLOW_RAW_SLICE_MERGE: '1' }), {});

  fs.rmSync(path.join(gitDir, 'paseo-task-guard.json'));
  assert.equal(assessSliceMergeBypass(cmd, repo), null);
});

test('repeated identical failing MCP call is denied on 4th attempt', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-rep-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const tr = path.join(tmp, 'tr.jsonl');
  const inp = { workspaceId: 'ws-1' };
  const lines = [];
  for (let i = 1; i <= 3; i += 1) {
    lines.push(JSON.stringify({ message: { content: [{ type: 'tool_use', id: `id${i}`, name: 'mcp__paseo__list_agents', input: inp }] } }));
    lines.push(JSON.stringify({ message: { content: [{ type: 'tool_result', tool_use_id: `id${i}`, is_error: true, content: 'boom' }] } }));
  }
  fs.writeFileSync(tr, lines.join('\n') + '\n');
  const out = guard({ tool_name: 'mcp__paseo__list_agents', transcript_path: tr, tool_input: inp });
  assert.equal(out.permissionDecision, 'deny');
  assert.match(out.permissionDecisionReason, /failed 3 times/);
});
