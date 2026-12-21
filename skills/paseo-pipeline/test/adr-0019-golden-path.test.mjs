import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { gitDirOf } from '../lib/git.mjs';
import { readChangeBinding, amendChange, computeSpecHash, checkSpecIntegrity, writeChangeBinding } from '../lib/openspec.mjs';
import { evaluateWriteBoundary, writeTaskGuard } from '../lib/hook-core.mjs';
import { assessBashWriteEscape } from '../lib/bash-guard.mjs';
import { dispatchSlice } from '../lib/slice-dispatch.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(HERE, '..', 'pipeline-run.mjs');
const PLUGIN_DIR = path.resolve(HERE, '..', 'plugin');

function git(cwd, ...args) {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout.trim();
}

function write(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  return full;
}

function makeFixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'adr19-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repo = path.join(tmp, 'repo');
  const featWt = path.join(tmp, 'feat-ux');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-b', 'main');
  write(repo, 'src/a.mjs', 'export const a = 1;\n');
  write(repo, 'src/b.mjs', 'export const b = 2;\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'init');
  git(repo, 'worktree', 'add', '-b', 'feat/ux', featWt, 'main');
  write(featWt, 'openspec/changes/ux/.openspec.yaml', 'schema: paseo-tier2\ncreated: 2026-12-21\n');
  write(featWt, 'openspec/changes/ux/proposal.md', '# Proposal: ux\n\nFix layout.\n');
  write(featWt, 'openspec/changes/ux/baseline-facts.md', '## Verified Code Facts\n- `src/a.mjs:1` exports `a`\n');
  write(featWt, 'openspec/changes/ux/specs/ux/spec.md', '## Purpose\n\nFix UX layout.\n\n## ADDED Requirements\n\n### Requirement: Layout\n\nSHALL render clearly.\n\n#### Scenario: SCEN-UX-01 layout renders\n- **WHEN** opened\n- **THEN** shows unified summary\n');
  write(featWt, 'openspec/changes/ux/tasks.md', '# Tier 2 Tasks\n\n- [ ] 1.1 T-01 Update layout\n  - Depends on: none\n  - Write scope: src/a.mjs\n  - Entry: node src/a.mjs\n  - Verify with: node --test\n  - Scenarios: SCEN-UX-01\n');
  git(featWt, 'add', 'openspec');
  git(featWt, 'commit', '-qm', 'docs(openspec): add ux contract');
  return { tmp, repo, featWt, slices: path.join(tmp, 'slices') };
}

test('ADR-0019: default binding allows direct feat/* edits and skips RED_ORACLE_REQUIRED while keeping IMMUTABLE_TEST_IN_SCOPE', (t) => {
  const { featWt, slices } = makeFixture(t);
  const gDir = gitDirOf(featWt);
  const changeDir = path.join(featWt, 'openspec/changes/ux');
  writeChangeBinding(gDir, { mode: 'openspec', change: 'ux', specHash: computeSpecHash(changeDir), immutableTests: [] });

  // Direct edit allowed on default (non-strict-tdd) bound feature worktree
  assert.equal(evaluateWriteBoundary({ root: featWt, rel: 'src/a.mjs', gitDir: gDir, callerCwd: featWt }), null);

  // Dispatch implementer without ceshi Red oracle allowed when strictTdd is false
  const disp = dispatchSlice({
    slug: 'direct-ux', goal: 'update layout', scope: ['src/a.mjs'],
    role: 'gongbu', task: 'T-01', cwd: featWt, worktreeRoot: slices, prepareOnly: true, dryRun: true,
  });
  assert.equal(disp.ok, true, disp.error);

  // If immutableTests IS present, implementer cannot overwrite it even without strictTdd
  writeChangeBinding(gDir, { mode: 'openspec', change: 'ux', specHash: computeSpecHash(changeDir), immutableTests: ['test/locked.test.mjs'] });
  const overlap = dispatchSlice({
    slug: 'touch-locked', goal: 'tamper test', scope: ['src/a.mjs', 'test/locked.test.mjs'],
    role: 'gongbu', task: 'T-01', cwd: featWt, worktreeRoot: slices, prepareOnly: true, dryRun: true,
  });
  assert.equal(overlap.ok, false);
  assert.equal(overlap.code, 48);
  assert.equal(overlap.reasonCode, 'IMMUTABLE_TEST_IN_SCOPE');
});

test('ADR-0019: amend-change appends Amendments, refreshes specHash, warns past 2 amendments', (t) => {
  const { featWt } = makeFixture(t);
  const gDir = gitDirOf(featWt);
  const changeDir = path.join(featWt, 'openspec/changes/ux');
  writeChangeBinding(gDir, { mode: 'openspec', change: 'ux', specHash: computeSpecHash(changeDir), immutableTests: ['test/a.test.mjs'] });

  const shortErr = amendChange({ cwd: featWt, dir: changeDir, reason: 'too short' });
  assert.equal(shortErr.ok, false);

  for (let i = 1; i <= 3; i += 1) {
    const specFile = path.join(changeDir, 'specs/ux/spec.md');
    fs.appendFileSync(specFile, `\n- Amendment detail ${i}\n`);
    const res = amendChange({ cwd: featWt, dir: changeDir, reason: `Same-target UX refinement round ${i}` });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.amendmentCount, i);
    assert.equal(res.warned, i > 2);
    const updated = readChangeBinding(gDir);
    assert.deepEqual(updated.immutableTests, ['test/a.test.mjs']);
    assert.equal(checkSpecIntegrity({ dir: changeDir, binding: updated, changeName: 'ux' }).ok, true);
  }
  const proposal = fs.readFileSync(path.join(changeDir, 'proposal.md'), 'utf8');
  assert.match(proposal, /## Amendments/);
  assert.match(proposal, /Same-target UX refinement round 3/);

  const cliRes = spawnSync(process.execPath, [CLI, 'amend-change', '--reason', 'CLI recorded refinement four', '--cwd', featWt, '--json'], { encoding: 'utf8' });
  assert.equal(cliRes.status, 0, cliRes.stderr);
  assert.equal(JSON.parse(cliRes.stdout).amendmentCount, 4);
});

test('ADR-0019: sharedWorktree file-lease blocks git commit/reset/checkout in bash-guard', (t) => {
  const { featWt } = makeFixture(t);
  writeTaskGuard(gitDirOf(featWt), { taskId: 'lease:a', role: 'gongbu', scopes: ['src/a.mjs'], sharedWorktree: true });
  const blockedCommit = assessBashWriteEscape('git commit -m "race"', featWt);
  assert.equal(blockedCommit?.reasonCode, 'shared_worktree_git_mutation');
  const blockedReset = assessBashWriteEscape('git reset --soft HEAD~1', featWt);
  assert.equal(blockedReset?.reasonCode, 'shared_worktree_git_mutation');
  assert.equal(assessBashWriteEscape('git status', featWt), null);
});

test('ADR-0019: plugin checkAdmission admits disjoint same-worktree file leases and rejects overlap or unleasing', async (t) => {
  const { createRequire } = await import('node:module');
  const { tmp, repo, featWt } = makeFixture(t);
  const req = createRequire(path.join(PLUGIN_DIR, 'package.json'));
  const ts = req('typescript');
  const outDir = path.join(tmp, 'plugin-build');
  fs.mkdirSync(path.join(outDir, 'server'), { recursive: true });
  fs.symlinkSync(path.join(PLUGIN_DIR, 'node_modules'), path.join(outDir, 'node_modules'));
  fs.copyFileSync(path.join(PLUGIN_DIR, 'server', 'roles.json'), path.join(outDir, 'server', 'roles.json'));
  for (const name of ['config', 'state', 'guards']) {
    const src = fs.readFileSync(path.join(PLUGIN_DIR, 'server', `${name}.ts`), 'utf8');
    const out = ts.transpileModule(src, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    });
    fs.writeFileSync(path.join(outDir, 'server', `${name}.js`), out.outputText, 'utf8');
  }
  const prevState = process.env.PIPELINE_CONTROL_STATE_FILE;
  process.env.PIPELINE_CONTROL_STATE_FILE = path.join(tmp, 'state.json');
  t.after(() => {
    if (prevState === undefined) delete process.env.PIPELINE_CONTROL_STATE_FILE;
    else process.env.PIPELINE_CONTROL_STATE_FILE = prevState;
  });
  const { ControlStateStore } = req(path.join(outDir, 'server', 'state.js'));
  const { checkAdmission, isSliceWorkerOpen, evaluateAgentOpenBefore } = req(path.join(outDir, 'server', 'guards.js'));
  const { PolicyError } = req(path.join(outDir, 'server', 'config.js'));
  const store = new ControlStateStore(tmp);
  const wt = fs.realpathSync(featWt);
  store.upsertAgent({
    agentId: 'w1', parentAgentId: 'p', workspaceId: 'ws', cwd: wt,
    repoRoot: fs.realpathSync(repo), wtRoot: wt, branch: 'feat/ux',
    role: 'gongbu', access: 'writer', isOrchestrator: false, providerPair: 'claude/flash',
    title: 'writer1', sliceKey: null, writeScope: ['src/a.mjs'],
    startedAt: Date.now(), lastActivityAt: Date.now(), inTurn: true, stallHandled: false,
  });
  // Disjoint lease admitted
  assert.doesNotThrow(() => checkAdmission(wt, { access: 'writer', isOrchestrator: false, writeScope: ['src/b.mjs'] }, store, 'w2'));
  // Overlapping lease rejected
  assert.throws(
    () => checkAdmission(wt, { access: 'writer', isOrchestrator: false, writeScope: ['src/a.mjs'] }, store, 'w2'),
    (err) => err instanceof PolicyError && err.code === 'worktree_concurrency_conflict' && /File-lease overlap/.test(err.message),
  );
  // Unleased writer rejected (fail-closed)
  assert.throws(
    () => checkAdmission(wt, { access: 'writer', isOrchestrator: false, writeScope: [] }, store, 'w2'),
    (err) => err instanceof PolicyError && err.code === 'worktree_concurrency_conflict',
  );
  // Shared-worktree file-lease writer on feat/* is classified as worker (gets guardrail reminder, no orchestrator tools)
  const openReq = {
    purpose: 'interactive',
    background: false,
    cwd: wt,
    labels: {},
    metadata: { 'pipeline.control': { access: 'writer', isOrchestrator: false, writeScope: ['src/b.mjs'] } },
    capabilities: { appendSystemPrompt: true, tools: true, disabledTools: [] },
    appendSystemPrompt: [],
    tools: [],
  };
  assert.equal(isSliceWorkerOpen(openReq).isWorker, true);
  const openRes = evaluateAgentOpenBefore(openReq, [{ name: 'slice_dispatch' }]);
  assert.ok(openRes.appendSystemPrompt.some((s) => /Shared-worktree file lease: src\/b\.mjs/.test(s) && /Do NOT run git commit/.test(s)));
  assert.equal(openRes.tools.length, 0);
});
