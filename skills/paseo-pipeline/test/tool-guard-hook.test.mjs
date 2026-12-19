import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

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
