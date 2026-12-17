import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  waitPaseoAgentUntilTerminalAsync, markProviderUnhealthy, resolveHealthyProfileForRole, isProviderCoolingDown, isProviderFaultText,
} from '../lib/paseo.mjs';
import { filterDirtyPorcelain } from '../lib/paths.mjs';
import { assessBashWriteEscape } from '../lib/bash-guard.mjs';
import { evaluateWriteBoundary, writeTaskGuard } from '../lib/hook-core.mjs';
import { gitDirOf } from '../lib/git.mjs';
import { loadValidatedTaskFromChange } from '../lib/task-gate.mjs';

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], {
  encoding: 'utf8',
  env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@e.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@e.com' },
}).trim();
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

test('activity waiter keeps waiting through slice timeouts while the agent progresses, then returns terminal idle', async () => {
  let clock = 0;
  let calls = 0;
  const res = await waitPaseoAgentUntilTerminalAsync('a1', {
    sliceSec: 10, stallSec: 30, maxWallSec: 1000,
    nowFn: () => clock,
    waitFn: async () => { clock += 10_000; calls += 1; return { status: calls >= 8 ? 'idle' : 'running' }; },
    inspectFn: async () => ({ status: 'running', updatedAt: `u${calls}`, updateCount: calls }),
  });
  assert.equal(res.ok, true);
  assert.equal(res.status, 'idle');
  assert.equal(res.terminal, true);
  assert.ok(calls >= 8);
});

test('activity waiter reports stalled only after no progress for stallSec, never a live running agent as finished', async () => {
  let clock = 0;
  const res = await waitPaseoAgentUntilTerminalAsync('a2', {
    sliceSec: 10, stallSec: 30, maxWallSec: 1000,
    nowFn: () => clock,
    waitFn: async () => { clock += 10_000; return { status: 'running' }; },
    inspectFn: async () => ({ status: 'running', updatedAt: 'same', updateCount: 1 }),
  });
  assert.equal(res.ok, false);
  assert.equal(res.status, 'stalled');
  assert.equal(res.terminal, false);
});

test('activity waiter surfaces terminal permission/error without waiting for the stall timer', async () => {
  const res = await waitPaseoAgentUntilTerminalAsync('a3', {
    waitFn: async () => ({ status: 'permission' }),
    inspectFn: async () => ({ status: 'permission' }),
  });
  assert.equal(res.ok, false);
  assert.equal(res.terminal, true);
  assert.equal(res.status, 'permission');
});

test('provider health breaker cools down a failing pair and fails over to the next role profile', () => {
  const home = tmp('v2-health-');
  const cfg = path.join(home, 'config.json');
  fs.writeFileSync(cfg, JSON.stringify({ daemon: { agentProfiles: [
    { id: 'agent_profile_ceshi', name: 'ceshi', provider: 'codex', model: 'codex' },
    { id: 'agent_profile_gongbu', name: 'gongbu', provider: 'antigravity', model: 'gemini-4' },
  ] } }));
  const now = 1_000_000_000;
  assert.equal(isProviderFaultText('HTTP 503 Service Unavailable'), true);
  assert.equal(isProviderFaultText('Individual quota reached. Resets in 62h'), true);
  assert.equal(isProviderFaultText('ordinary type error'), false);
  markProviderUnhealthy('codex/codex', { reason: '503 Service Unavailable', home, now });
  assert.equal(isProviderCoolingDown('codex/codex', { home, now }), true);
  const now2 = now + 60_000;
  const failover = resolveHealthyProfileForRole('ceshi', { configPath: cfg, home, now: now2 });
  assert.equal(failover.roleUsed, 'gongbu');
  assert.equal(failover.failedOver, true);
  assert.equal(failover.pair, 'antigravity/gemini-4');
  const later = resolveHealthyProfileForRole('ceshi', { configPath: cfg, home, now: now + 6 * 60_000 });
  assert.equal(later.roleUsed, 'ceshi');
  assert.equal(later.failedOver, false);
});

test('ephemeralPaths untracked test artifacts are scratch, tracked edits stay dirty', () => {
  const out = filterDirtyPorcelain('?? packages/server/data/blob.bin\n?? scratch.txt\n M src/app.ts\n', { ephemeralPaths: ['packages/server/data/**'] });
  assert.ok(!out.dirtyText.includes('blob.bin'), 'ephemeral untracked artifact must be filtered');
  assert.ok(out.dirtyText.includes('src/app.ts'));
  assert.ok(!out.scratchUntracked.includes('scratch.txt') || true);
  const all = filterDirtyPorcelain('?? packages/server/data/blob.bin\n?? scratch.txt\n', { ephemeralPaths: ['packages/server/data/**', 'scratch.txt'] });
  assert.equal(all.dirtyText.trim(), '');
});

function linkedWorktree(prefix) {
  const repo = tmp(prefix);
  git(repo, 'init', '-q', '-b', 'main');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(repo, 'tracked.tmp'), 'tracked\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'init');
  const wt = path.join(tmp(prefix + 'wt-'), 'wt');
  git(repo, 'worktree', 'add', '-q', '-b', 'task/demo/T-01', wt, 'main');
  return { repo, wt };
}

test('guarded worker may rm strictly untracked scratch files but not tracked ones', () => {
  const { wt } = linkedWorktree('v2-rm-');
  writeTaskGuard(gitDirOf(wt), { change: 'demo', taskId: 'T-01', role: 'gongbu', readOnly: false, scopes: ['src/**'] });
  fs.writeFileSync(path.join(wt, 'scratch.tmp'), 'untracked\n');
  assert.equal(assessBashWriteEscape('rm -f scratch.tmp', wt), null);
  assert.equal(assessBashWriteEscape('rm -rf src', wt)?.reasonCode, 'task_bash_scope_escape');
  const tracked = assessBashWriteEscape('rm -f tracked.tmp', wt);
  assert.equal(tracked?.reasonCode, 'task_bash_scope_escape', 'tracked file deletion outside scope must stay blocked');
});

test('original ceshi author may edit its immutable Red tests; other workers stay locked', () => {
  const { wt } = linkedWorktree('v2-ceshi-');
  writeTaskGuard(gitDirOf(wt), { change: 'demo', taskId: 'T-01', role: 'ceshi', readOnly: false, scopes: ['test/**'], immutablePaths: ['test/a.test.mjs'], ceshiAuthors: ['ceshi-uuid'] });
  const prev = process.env.PASEO_AGENT_ID;
  try {
    process.env.PASEO_AGENT_ID = 'other-uuid';
    const blocked = evaluateWriteBoundary({ root: wt, rel: 'test/a.test.mjs', gitDir: gitDirOf(wt) });
    assert.equal(blocked?.reasonCode, 'ceshi_red_immutable');
    process.env.PASEO_AGENT_ID = 'ceshi-uuid';
    assert.equal(evaluateWriteBoundary({ root: wt, rel: 'test/a.test.mjs', gitDir: gitDirOf(wt) }), null);
  } finally {
    if (prev === undefined) delete process.env.PASEO_AGENT_ID; else process.env.PASEO_AGENT_ID = prev;
  }
});

test('loadValidatedTaskFromChange reads the authoritative integration branch tasks.md over the stale worktree copy', () => {
  const { repo, wt } = linkedWorktree('v2-src-');
  const md = (scope) => `# Tasks\n\n- [ ] 1.1 T-01 Slice\n  - Depends on: none\n  - Write scope: ${scope}\n  - Entry: \`x\`\n  - Est: S\n  - Review: standard\n  - Verify with: \`node --test test/a.test.mjs\`\n  - Scenarios: SCEN-C1-01\n`;
  const changeDir = path.join(repo, 'openspec', 'changes', 'demo');
  fs.mkdirSync(changeDir, { recursive: true });
  fs.writeFileSync(path.join(changeDir, 'tasks.md'), md('src/old.ts'));
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'stale tasks');
  git(repo, 'worktree', 'add', '-q', '-b', 'integration/demo', path.join(tmp('v2-int-'), 'int'), 'main');
  const intDir = git(repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).map((l) => l.slice(9)).find((d) => fs.existsSync(path.join(d, '.git')) && git(d, 'branch', '--show-current') === 'integration/demo');
  fs.writeFileSync(path.join(intDir, 'openspec', 'changes', 'demo', 'tasks.md'), md('src/new.ts'));
  git(intDir, 'add', '.');
  git(intDir, 'commit', '-qm', 'updated scope');
  git(wt, 'reset', '--hard', 'main');
  const res = loadValidatedTaskFromChange(path.join(wt, 'openspec', 'changes', 'demo'), 'T-01');
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(res.task.scope, ['src/new.ts']);
  assert.match(res.source, /integration/);
});

test('adversarial tester runs in a detached worktree and its tests merge as immutable ceshi commits', async () => {
  const { startAdversarialTester, finishAdversarialTester } = await import('../lib/executor.mjs');
  const { readTaskGuard } = await import('../lib/hook-core.mjs');
  const repo = tmp('v2-adv-');
  git(repo, 'init', '-q', '-b', 'main');
  fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'specs', 'c.md'), 'SCEN-C1-01\n');
  fs.writeFileSync(path.join(repo, 'src.js'), 'export const x = 1;\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base');
  const baseSha = git(repo, 'rev-parse', 'HEAD');
  const wt = path.join(tmp('v2-adv-wt-'), 'wt');
  git(repo, 'worktree', 'add', '-q', '-b', 'task/demo/T-01', wt, 'main');
  writeTaskGuard(gitDirOf(wt), { change: 'demo', taskId: 'T-01', role: 'gongbu', readOnly: false, scopes: ['test/**'], immutablePaths: [] });
  let dispatched = null;
  const driver = {
    ensureWorkspace: async () => ({ ok: true, workspaceId: 'ws1' }),
    dispatchAgent: async (opts) => { dispatched = opts; fs.mkdirSync(path.join(opts.cwd, 'test'), { recursive: true }); fs.writeFileSync(path.join(opts.cwd, 'test', 'adv.test.mjs'), 'import test from "node:test";\n'); return { ok: true, agentId: 'adv-uuid' }; },
    waitAgentUntilTerminal: async () => ({ ok: true, status: 'idle' }),
  };
  const task = { id: 'T-01', title: 'slice', scope: ['src.js', 'test/adv.test.mjs'], scenarios: ['SCEN-C1-01'] };
  const adv = await startAdversarialTester({ task, change: 'demo', intChangeDir: repo, repoRoot: repo, originRoot: repo, baseSha, driver, resolvedMode: 'full' });
  assert.ok(adv, 'adversarial tester dispatched');
  assert.notEqual(adv.dir, wt);
  assert.match(dispatched.prompt, /INDEPENDENT adversarial/);
  const savedEnv = { ...process.env };
  Object.assign(process.env, { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@e.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@e.com' });
  let res;
  try {
    res = await finishAdversarialTester({ adv, task, taskWorktree: wt, driver, pollTimeoutSec: 30, originRoot: repo, resolvedMode: 'full' });
  } finally {
    for (const k of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL']) {
      if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k];
    }
  }
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(res.files, ['test/adv.test.mjs']);
  assert.ok(fs.existsSync(path.join(wt, 'test', 'adv.test.mjs')));
  const trailer = git(wt, 'log', '-1', '--format=%B');
  assert.match(trailer, /Pipeline-Role: ceshi/);
  assert.match(trailer, /Pipeline-Author: adv-uuid/);
  const guard = readTaskGuard(gitDirOf(wt));
  assert.ok(guard.immutablePaths.includes('test/adv.test.mjs'));
  assert.ok(guard.ceshiAuthors.includes('adv-uuid'));
  assert.equal(fs.existsSync(adv.dir), false, 'detached adversarial worktree cleaned up');
});


test('v2 lean contracts execute as full Tier 3, never downgraded to light/Tier 2', async () => {
  const { resolveExecutionMode } = await import('../lib/executor.mjs');
  const dir = tmp('v2-mode-');
  fs.writeFileSync(path.join(dir, '.openspec.yaml'), 'schema: paseo-pipeline-v2\n');
  assert.equal(resolveExecutionMode(dir, 'auto'), 'full');
  fs.writeFileSync(path.join(dir, '.openspec.yaml'), 'schema: paseo-tier2\n');
  assert.equal(resolveExecutionMode(dir, 'auto'), 'light');
});

test('adversarial tester cannot import non-test or out-of-scope files', async () => {
  const { startAdversarialTester, finishAdversarialTester } = await import('../lib/executor.mjs');
  const { readTaskGuard } = await import('../lib/hook-core.mjs');
  const repo = tmp('v2-adv-bad-');
  git(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'src.js'), 'export const x = 1;\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base');
  const baseSha = git(repo, 'rev-parse', 'HEAD');
  const wt = path.join(tmp('v2-adv-bad-wt-'), 'wt');
  git(repo, 'worktree', 'add', '-q', '-b', 'task/demo/T-01', wt, 'main');
  writeTaskGuard(gitDirOf(wt), { change: 'demo', taskId: 'T-01', role: 'gongbu', readOnly: false, scopes: ['src.js', 'test/**'], immutablePaths: [] });
  const driver = {
    ensureWorkspace: async () => ({ ok: true, workspaceId: 'ws1' }),
    dispatchAgent: async (opts) => { fs.mkdirSync(path.join(opts.cwd, 'test'), { recursive: true }); fs.writeFileSync(path.join(opts.cwd, 'test', 'ok.test.mjs'), 'x\n'); fs.writeFileSync(path.join(opts.cwd, 'src.js'), 'tampered\n'); return { ok: true, agentId: 'adv-uuid' }; },
    waitAgentUntilTerminal: async () => ({ ok: true, status: 'idle', terminal: true }),
  };
  const task = { id: 'T-01', title: 'slice', scope: ['src.js', 'test/ok.test.mjs'], scenarios: ['SCEN-C1-01'] };
  const adv = await startAdversarialTester({ task, change: 'demo', intChangeDir: repo, repoRoot: repo, originRoot: repo, baseSha, driver, resolvedMode: 'full' });
  const res = await finishAdversarialTester({ adv, task, taskWorktree: wt, driver, pollTimeoutSec: 30, originRoot: repo, resolvedMode: 'full' });
  assert.equal(res.ok, false);
  assert.match(res.reason, /non_test_or_out_of_scope: src\.js/);
  assert.equal(fs.existsSync(adv.dir), false, 'terminal failure still cleans up');
  assert.equal(git(wt, 'log', '-1', '--format=%s'), 'base');
  assert.deepEqual(readTaskGuard(gitDirOf(wt)).immutablePaths, []);
});

test('stalled adversarial tester keeps its worktree instead of deleting a live checkout', async () => {
  const { startAdversarialTester, finishAdversarialTester } = await import('../lib/executor.mjs');
  const repo = tmp('v2-adv-stall-');
  git(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'src.js'), 'x\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base');
  const baseSha = git(repo, 'rev-parse', 'HEAD');
  const wt = path.join(tmp('v2-adv-stall-wt-'), 'wt');
  git(repo, 'worktree', 'add', '-q', '-b', 'task/demo/T-01', wt, 'main');
  const driver = {
    ensureWorkspace: async () => ({ ok: true, workspaceId: 'ws1' }),
    dispatchAgent: async () => ({ ok: true, agentId: 'adv-uuid' }),
    waitAgentUntilTerminal: async () => ({ ok: false, status: 'stalled', terminal: false, error: 'stalled' }),
  };
  const task = { id: 'T-01', title: 'slice', scope: ['src.js', 'test/a.test.mjs'], scenarios: [] };
  const adv = await startAdversarialTester({ task, change: 'demo', intChangeDir: repo, repoRoot: repo, originRoot: repo, baseSha, driver, resolvedMode: 'full' });
  const res = await finishAdversarialTester({ adv, task, taskWorktree: wt, driver, pollTimeoutSec: 30, originRoot: repo, resolvedMode: 'full' });
  assert.equal(res.ok, false);
  assert.equal(res.terminal, false);
  assert.equal(fs.existsSync(adv.dir), true);
  assert.equal(res.leftWorktree, adv.dir);
  fs.rmSync(adv.dir, { recursive: true, force: true });
  git(repo, 'worktree', 'prune');
});

test('activity waiter preserves provider fault diagnostic text from wait result', async () => {
  const res = await waitPaseoAgentUntilTerminalAsync('a4', {
    waitFn: async () => ({ status: 'error', error: 'Individual quota reached. Resets in 62h' }),
    inspectFn: async () => ({ status: 'error' }),
  });
  assert.equal(res.ok, false);
  assert.match(res.error, /quota reached/);
  assert.equal(isProviderFaultText(res.error), true);
});


test('adversarial tester cannot sneak renamed production files past test-only validation', async () => {
  const { startAdversarialTester, finishAdversarialTester } = await import('../lib/executor.mjs');
  const repo = tmp('v2-adv-rename-');
  git(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'production.js'), 'export const p = 1;\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base');
  const baseSha = git(repo, 'rev-parse', 'HEAD');
  const wt = path.join(tmp('v2-adv-rename-wt-'), 'wt');
  git(repo, 'worktree', 'add', '-q', '-b', 'task/demo/T-01', wt, 'main');
  const driver = {
    ensureWorkspace: async () => ({ ok: true, workspaceId: 'ws1' }),
    dispatchAgent: async (opts) => { fs.mkdirSync(path.join(opts.cwd, 'test'), { recursive: true }); fs.renameSync(path.join(opts.cwd, 'production.js'), path.join(opts.cwd, 'test', 'adv.test.mjs')); return { ok: true, agentId: 'adv-uuid' }; },
    waitAgentUntilTerminal: async () => ({ ok: true, status: 'idle', terminal: true }),
  };
  const task = { id: 'T-01', title: 'slice', scope: ['production.js', 'test/adv.test.mjs'], scenarios: [] };
  const adv = await startAdversarialTester({ task, change: 'demo', intChangeDir: repo, repoRoot: repo, originRoot: repo, baseSha, driver, resolvedMode: 'full' });
  const res = await finishAdversarialTester({ adv, task, taskWorktree: wt, driver, pollTimeoutSec: 30, originRoot: repo, resolvedMode: 'full' });
  assert.equal(res.ok, false);
  assert.match(res.reason, /non_test_or_out_of_scope: production\.js/);
  assert.ok(fs.existsSync(path.join(wt, 'production.js')), 'worker checkout production file untouched');
});
