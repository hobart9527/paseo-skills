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
  fs.copyFileSync(path.join(PLUGIN_DIR, 'server', 'policy.json'), path.join(outDir, 'server', 'policy.json'));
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

test('ADR-0019 closure: WHAT/HOW specHash separation, amend-change validation rollback, evidence.json UI closure, and --adopt-existing', async (t) => {
  const { featWt } = makeFixture(t);
  const gDir = gitDirOf(featWt);
  const changeDir = path.join(featWt, 'openspec/changes/ux');
  const { checkSpecClosure } = await import('../lib/openspec.mjs');

  // Default binding hashes specs/ (WHAT) only; editing tasks.md (HOW) does not trigger SPEC_DRIFT
  const bindRes = spawnSync(process.execPath, [CLI, 'bind-change', 'ux', '--cwd', featWt, '--json'], { encoding: 'utf8' });
  assert.equal(bindRes.status, 0, bindRes.stderr + bindRes.stdout);
  const bound = readChangeBinding(gDir);
  assert.equal(bound.specHashScope, 'specs');
  const tasksPath = path.join(changeDir, 'tasks.md');
  fs.writeFileSync(tasksPath, fs.readFileSync(tasksPath, 'utf8').replace('node src/a.mjs', 'node src/a.mjs --check'), 'utf8');
  assert.equal(checkSpecIntegrity({ dir: changeDir, binding: bound, changeName: 'ux' }).ok, true);

  // strict-tdd binding locks both specs+tasks
  const strictHash = computeSpecHash(changeDir, { includeTasks: true });
  assert.notEqual(strictHash, computeSpecHash(changeDir, { includeTasks: false }));

  // amend-change rejects invalid contract changes without mutating specHash
  const origTasks = fs.readFileSync(tasksPath, 'utf8');
  fs.writeFileSync(tasksPath, origTasks.replace('SCEN-UX-01', 'SCEN-UX-99'), 'utf8');
  const badAmend = amendChange({ cwd: featWt, dir: changeDir, reason: 'Invalid amendment attempt with broken task' });
  assert.equal(badAmend.ok, false);
  assert.equal(badAmend.reasonCode, 'CONTRACT_CHECK_FAILED');
  fs.writeFileSync(tasksPath, origTasks.replace('- [ ] 1.1 T-01', '- [x] 1.1 T-01'), 'utf8');

  // Valid amend-change records ## Amendments and brief.mjs tier2-review injects it
  const goodAmend = amendChange({ cwd: featWt, dir: changeDir, reason: 'Clarify unified summary card spacing' });
  assert.equal(goodAmend.ok, true, goodAmend.error);
  const { runBrief } = await import('../brief.mjs');
  const revBrief = await runBrief(['tier2-review', '--repo', featWt, '--base', 'main', '--change', 'ux', '--json'], { cwd: featWt, quiet: true });
  assert.equal(revBrief.status, 0);
  assert.match(revBrief.data.prompt, /Contract Amendments/);
  assert.match(revBrief.data.prompt, /Clarify unified summary card spacing/);

  // evidence.json artifact evidence never substitutes test SCEN trace, and applies in strictTdd too
  write(featWt, 'artifacts/ux-capture.txt', 'captured UI verification trace\n');
  fs.writeFileSync(
    path.join(changeDir, 'evidence.json'),
    JSON.stringify({ scenarios: { 'SCEN-UX-01': { status: 'PASS', command: 'node skills/paseo-ui/capture.mjs', artifact: 'artifacts/ux-capture.txt' } } }),
  );
  const closureDefault = checkSpecClosure({ cwd: featWt, base: 'main', head: 'HEAD', dir: changeDir, binding: readChangeBinding(gDir) });
  assert.equal(closureDefault.ok, false, 'artifact evidence must not fake SCEN test traceability');
  assert.deepEqual(closureDefault.untracedScenarios, ['SCEN-UX-01']);
  assert.deepEqual(closureDefault.evidenceScenarios, ['SCEN-UX-01']);

  write(featWt, 'test/ux-trace.test.mjs', '// SCEN-UX-01\n');
  git(featWt, 'add', 'test/ux-trace.test.mjs');
  git(featWt, 'commit', '-qm', 'test: trace SCEN-UX-01');
  const closureTraced = checkSpecClosure({ cwd: featWt, base: 'main', head: 'HEAD', dir: changeDir, binding: readChangeBinding(gDir) });
  assert.equal(closureTraced.ok, true, closureTraced.error);

  const strictBinding = { ...readChangeBinding(gDir), strictTdd: true, specHashScope: 'specs+tasks', specHash: computeSpecHash(changeDir, { includeTasks: true }) };
  const closureStrict = checkSpecClosure({ cwd: featWt, base: 'main', head: 'HEAD', dir: changeDir, binding: strictBinding });
  assert.equal(closureStrict.ok, true, closureStrict.error);

  // Mid-flight adoption on an unbound branch breaks code 45 -> code 47 deadlock cleanly and flags reviewer brief
  const tmpRoot = path.dirname(featWt);
  const repoDir = path.join(tmpRoot, 'repo');
  const adoptWt = path.join(tmpRoot, 'feat-ux-adopt');
  git(repoDir, 'worktree', 'add', '-q', '-b', 'feat/ux-adopt', adoptWt, 'main');
  fs.cpSync(changeDir, path.join(adoptWt, 'openspec/changes/ux'), { recursive: true });
  fs.rmSync(path.join(adoptWt, 'openspec/changes/ux/evidence.json'), { force: true });
  git(adoptWt, 'config', 'user.name', 't');
  git(adoptWt, 'config', 'user.email', 't@t');
  write(adoptWt, 'src/a.mjs', 'export const a = 42;\n');
  git(adoptWt, 'add', '.');
  git(adoptWt, 'commit', '-qm', 'feat: edit before bind');
  const blocked = spawnSync(process.execPath, [CLI, 'bind-change', 'ux', '--cwd', adoptWt, '--json'], { encoding: 'utf8' });
  assert.equal(blocked.status, 47);
  const adopted = spawnSync(process.execPath, [CLI, 'bind-change', 'ux', '--adopt-existing', '--reason', 'Feature grew past 5 files mid-flight', '--cwd', adoptWt, '--json'], { encoding: 'utf8' });
  assert.equal(adopted.status, 0, adopted.stderr + adopted.stdout);
  assert.equal(JSON.parse(adopted.stdout).adoptedMidflight, true);
  const adoptBrief = await runBrief(['tier2-review', '--repo', adoptWt, '--base', 'main', '--change', 'ux', '--json'], { cwd: adoptWt, quiet: true });
  assert.match(adoptBrief.data.prompt, /ADOPTED MID-FLIGHT/);
});

test('ADR-0019 closure: quick-fix creates Quadrant 3 fix/* worktree and tier2-ship --cleanup removes merged feat/*', (t) => {
  const { tmp, repo, featWt } = makeFixture(t);
  git(repo, 'config', 'user.name', 't');
  git(repo, 'config', 'user.email', 't@t');
  const fixPath = path.join(tmp, 'fix-infra');
  const qf = spawnSync(process.execPath, [CLI, 'quick-fix', 'infra-bug', '--path', fixPath, '--cwd', featWt, '--json'], { encoding: 'utf8' });
  assert.equal(qf.status, 0, qf.stderr + qf.stdout);
  const qfData = JSON.parse(qf.stdout);
  assert.equal(qfData.branch, 'fix/infra-bug');
  assert.equal(qfData.originatingBranch, 'feat/ux');
  assert.equal(readChangeBinding(gitDirOf(fixPath)).mode, 'none');

  // Fix and ship with --cleanup
  write(fixPath, 'src/b.mjs', 'export const b = 99;\n');
  write(fixPath, 'test/b.test.mjs', 'import test from "node:test"; import assert from "node:assert/strict"; import { b } from "../src/b.mjs"; test("b", () => assert.equal(b, 99));\n');
  git(fixPath, 'add', '.');
  git(fixPath, 'commit', '-qm', 'fix: infra bug');
  const ship = spawnSync(process.execPath, [CLI, 'tier2-ship', 'main', '--verify', 'node --test test/b.test.mjs', '--cleanup', '--cwd', fixPath, '--json'], { encoding: 'utf8' });
  assert.equal(ship.status, 0, ship.stderr + ship.stdout);
  const shipData = JSON.parse(ship.stdout);
  assert.equal(shipData.ok, true);
  assert.equal(shipData.cleanup.removedWorktree, true);
  assert.equal(fs.existsSync(fixPath), false);
});

test('ADR-0019 closure: wave_dispatch writes per-agent guards, exempts parent, counts unified cap, audits diff & wakes parent', async (t) => {
  const { createRequire } = await import('node:module');
  const { tmp, repo, featWt } = makeFixture(t);
  const req = createRequire(path.join(PLUGIN_DIR, 'package.json'));
  const ts = req('typescript');
  const outDir = path.join(tmp, 'plugin-wave');
  fs.mkdirSync(path.join(outDir, 'server'), { recursive: true });
  fs.symlinkSync(path.join(PLUGIN_DIR, 'node_modules'), path.join(outDir, 'node_modules'));
  fs.copyFileSync(path.join(PLUGIN_DIR, 'server', 'roles.json'), path.join(outDir, 'server', 'roles.json'));
  fs.copyFileSync(path.join(PLUGIN_DIR, 'server', 'policy.json'), path.join(outDir, 'server', 'policy.json'));
  for (const name of ['config', 'state', 'guards', 'merge-train', 'scheduler', 'watchdog', 'tools']) {
    const src = fs.readFileSync(path.join(PLUGIN_DIR, 'server', `${name}.ts`), 'utf8');
    const out = ts.transpileModule(src, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    });
    fs.writeFileSync(path.join(outDir, 'server', `${name}.js`), out.outputText, 'utf8');
  }
  const prevState = process.env.PIPELINE_CONTROL_STATE_FILE;
  const prevTel = process.env.PIPELINE_TELEMETRY;
  process.env.PIPELINE_CONTROL_STATE_FILE = path.join(tmp, 'wave-state.json');
  process.env.PIPELINE_TELEMETRY = 'off';
  t.after(() => {
    if (prevState === undefined) delete process.env.PIPELINE_CONTROL_STATE_FILE;
    else process.env.PIPELINE_CONTROL_STATE_FILE = prevState;
    if (prevTel === undefined) delete process.env.PIPELINE_TELEMETRY;
    else process.env.PIPELINE_TELEMETRY = prevTel;
  });

  const { ControlStateStore } = req(path.join(outDir, 'server', 'state.js'));
  const { MergeTrain } = req(path.join(outDir, 'server', 'merge-train.js'));
  const { createPipelineTools } = req(path.join(outDir, 'server', 'tools.js'));
  const { auditLeaseTurn } = req(path.join(outDir, 'server', 'watchdog.js'));
  const { checkAdmission } = req(path.join(outDir, 'server', 'guards.js'));
  const { agentGuardFilePath } = req(path.join(outDir, 'server', 'config.js'));

  const store = new ControlStateStore(tmp);
  const sent = [];
  const paseo = {
    workspaces: {
      open: async () => ({
        id: 'ws-feat',
        agents: {
          create: async (opts) => ({ id: opts.labels['pipeline.lease-slug'] === 'lease-a' ? 'agent-a' : 'agent-b' }),
        },
      }),
    },
    agents: {
      ref: (id) => ({
        send: async (msg) => { sent.push({ id, msg }); },
      }),
    },
  };
  const tools = createPipelineTools(store, new MergeTrain(store, { send: async () => {} }));
  const waveDispatch = tools.find((x) => x.name === 'wave_dispatch');
  const wt = fs.realpathSync(featWt);
  const parent = { id: 'parent-coord', cwd: wt, background: false, metadata: {} };

  // Record parent as active ordinary writer in the same worktree (must NOT self-conflict with its own child lease!)
  store.upsertAgent({
    agentId: 'parent-coord', parentAgentId: null, workspaceId: 'ws-feat', cwd: wt,
    repoRoot: fs.realpathSync(repo), wtRoot: wt, branch: 'feat/ux',
    role: null, access: 'writer', isOrchestrator: false, providerPair: 'claude/opus',
    title: 'feature session', sliceKey: null, startedAt: Date.now(), lastActivityAt: Date.now(), inTurn: true, stallHandled: false,
  });

  // Dir scope rejected
  const badDir = await waveDispatch.execute(waveDispatch.input.parse({ slug: 'bad', goal: 'x', scope: ['src/'] }), { agent: parent, paseo });
  assert.equal(badDir.isError, true);

  // Dispatch lease A & disjoint lease B
  const dA = await waveDispatch.execute(waveDispatch.input.parse({ slug: 'lease-a', goal: 'edit a', scope: ['src/a.mjs'] }), { agent: parent, paseo });
  assert.equal(Boolean(dA.isError), false, dA.text);
  const dB = await waveDispatch.execute(waveDispatch.input.parse({ slug: 'lease-b', goal: 'edit b', scope: ['src/b.mjs'] }), { agent: parent, paseo });
  assert.equal(Boolean(dB.isError), false, dB.text);

  // Per-agent guard files exist separately (parent is NOT locked)
  const gDir = gitDirOf(wt);
  assert.equal(fs.existsSync(agentGuardFilePath(gDir, 'agent-a')), true);
  assert.equal(fs.existsSync(agentGuardFilePath(gDir, 'agent-b')), true);
  assert.equal(fs.existsSync(path.join(gDir, 'paseo-task-guard.json')), false);

  // Parent-child self-conflict exemption works in checkAdmission
  assert.doesNotThrow(() => checkAdmission(wt, { access: 'writer', isOrchestrator: false, parentAgentId: 'parent-coord', writeScope: ['src/c.mjs'] }, store, 'agent-c'));

  // Simulate unified writer count including feat/* leased writers
  store.upsertAgent({
    agentId: 'agent-a', parentAgentId: 'parent-coord', workspaceId: 'ws-feat', cwd: wt,
    repoRoot: fs.realpathSync(repo), wtRoot: wt, branch: 'feat/ux',
    role: 'gongbu', access: 'writer', isOrchestrator: false, managed: true, providerPair: 'claude/flash',
    title: '[Lease] gongbu lease-a', sliceKey: null, writeScope: ['src/a.mjs'],
    startedAt: Date.now(), lastActivityAt: Date.now(), inTurn: true, stallHandled: false,
  });
  assert.equal(store.countActiveWritersForRepo(fs.realpathSync(repo)).length, 1);

  // Overlapping lease rejected
  const overlap = await waveDispatch.execute(waveDispatch.input.parse({ slug: 'lease-dup', goal: 'overlap', scope: ['src/a.mjs'] }), { agent: parent, paseo });
  assert.equal(overlap.isError, true);

  // Simulate agent-a editing in-scope src/a.mjs + sibling editing src/b.mjs -> NO violation for agent-a!
  write(wt, 'src/a.mjs', 'export const a = 10;\n');
  write(wt, 'src/b.mjs', 'export const b = 20;\n');
  await auditLeaseTurn(store.findLeaseByAgent('agent-a'), { kind: 'completed' }, paseo, store);
  assert.equal(store.findLeaseByAgent('agent-a').status, 'completed');
  assert.equal(fs.existsSync(agentGuardFilePath(gDir, 'agent-a')), false);

  // Simulate agent-b ALSO escaping to src/escaped.mjs -> VIOLATION + wave-complete wakeup!
  write(wt, 'src/escaped.mjs', 'export const bad = true;\n');
  await auditLeaseTurn(store.findLeaseByAgent('agent-b'), { kind: 'completed' }, paseo, store);
  assert.equal(store.findLeaseByAgent('agent-b').status, 'violation');
  assert.deepEqual(store.findLeaseByAgent('agent-b').escapedFiles, ['src/escaped.mjs']);
  assert.ok(sent.some((s) => /VIOLATION.*src\/escaped\.mjs/.test(s.msg)));
  assert.ok(sent.some((s) => /Wave complete/.test(s.msg)));
});

test('Anti-escape 5 pillars: dirty-base block, native git pre-merge-commit gate, risk-scan state, commit radar, change_start & bounded auto-continue', async (t) => {
  const { createRequire } = await import('node:module');
  const { tmp, repo, featWt } = makeFixture(t);
  const { assessDirtyFeatureBranchOff } = await import('../lib/bash-guard.mjs');
  const { evaluateInTurnReminders } = await import('../hooks/tool-output-hook.mjs');

  git(repo, 'config', 'user.name', 't');
  git(repo, 'config', 'user.email', 't@t');

  // Pillar 1a: dirty-base guard blocks implicit HEAD branch-off from non-default branch, allows explicit main
  const fixWt = path.join(tmp, 'wt-fix');
  git(repo, 'worktree', 'add', '-q', '-b', 'fix/unmerged', fixWt, 'main');
  const dirtyDeny = assessDirtyFeatureBranchOff(`git worktree add -b feat/new-thing ${path.join(tmp, 'wt-new')} HEAD`, fixWt);
  assert.equal(dirtyDeny?.reasonCode, 'dirty_feature_base');
  assert.equal(assessDirtyFeatureBranchOff(`git worktree add -b feat/new-thing ${path.join(tmp, 'wt-new')} main`, fixWt), null);

  // Pillar 2a: risk-scan persists paseo-risk-state.json & emits telemetry
  write(featWt, 'src/auth/login.mjs', 'export const authorize = () => true;\n');
  for (let i = 0; i < 6; i += 1) write(featWt, `src/f${i}.mjs`, `export const f${i} = ${i};\n`);
  git(featWt, 'add', '.');
  git(featWt, 'commit', '-qm', 'feat: auth and 6 files');
  const headSha = git(featWt, 'rev-parse', 'HEAD');
  const telFile = path.join(tmp, 'tel.jsonl');
  const rs = spawnSync(process.execPath, [CLI, 'risk-scan', 'main', '--cwd', featWt, '--json'], {
    encoding: 'utf8',
    env: { ...process.env, PIPELINE_TELEMETRY_FILE: telFile },
  });
  assert.equal(rs.status, 0, rs.stderr);
  const riskStatePath = path.join(gitDirOf(featWt), 'paseo-risk-state.json');
  assert.equal(fs.existsSync(riskStatePath), true);
  assert.equal(JSON.parse(fs.readFileSync(riskStatePath, 'utf8')).reviewRequired, true);
  assert.match(fs.readFileSync(telFile, 'utf8'), /"event":"risk_scan"/);

  // Pillar 4: native Git pre-merge-commit gate (works across ALL providers and human terminal!)
  const installScript = path.resolve(HERE, '..', 'install.sh');
  const inst = spawnSync('bash', [installScript, '--install-git-hook', repo], { encoding: 'utf8' });
  assert.equal(inst.status, 0, inst.stderr + inst.stdout);
  const hookMergeBlocked = spawnSync('git', ['merge', '--no-ff', '--no-edit', 'feat/ux'], {
    cwd: repo, encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
  });
  assert.notEqual(hookMergeBlocked.status, 0);
  assert.match(hookMergeBlocked.stderr, /tier2-verify PASS receipt/);
  assert.match(hookMergeBlocked.stderr, /anchasi PASS/);
  spawnSync('git', ['merge', '--abort'], { cwd: repo });

  // Once PASS receipt + PASS signoff match tip SHA, real git merge passes the hook cleanly
  fs.writeFileSync(path.join(gitDirOf(featWt), 'paseo-tier2-verify.json'), JSON.stringify({ tip: headSha, allVerifyPassed: true }));
  const ledgerPath = path.join(gitDirOf(repo), 'paseo-reviews.jsonl');
  fs.writeFileSync(ledgerPath, `${JSON.stringify({ ts: Date.now(), mode: 'tier2', verdict: 'PASS', reviewer: 'anchasi-1', sha: headSha, branch: 'feat/ux' })}\n`);
  const preMergeMain = git(repo, 'rev-parse', 'main');
  const hookMergeOk = spawnSync('git', ['merge', '--no-ff', '--no-edit', 'feat/ux'], {
    cwd: repo, encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
  });
  assert.equal(hookMergeOk.status, 0, hookMergeOk.stderr + hookMergeOk.stdout);
  git(repo, 'reset', '--hard', preMergeMain);

  // Pillar 2b: passive commit radar fires once for >5 unbound source files
  const prevStateDir = process.env.PIPELINE_TIER_GATE_STATE;
  const prevTel = process.env.PIPELINE_TELEMETRY_FILE;
  process.env.PIPELINE_TIER_GATE_STATE = path.join(tmp, 'gate-state');
  process.env.PIPELINE_TELEMETRY_FILE = telFile;
  t.after(() => {
    if (prevStateDir === undefined) delete process.env.PIPELINE_TIER_GATE_STATE;
    else process.env.PIPELINE_TIER_GATE_STATE = prevStateDir;
    if (prevTel === undefined) delete process.env.PIPELINE_TELEMETRY_FILE;
    else process.env.PIPELINE_TELEMETRY_FILE = prevTel;
  });
  const rad1 = evaluateInTurnReminders({
    sessionId: 'sess-radar',
    toolName: 'Bash',
    toolInput: { command: `cd ${featWt} && git commit -m "feat: batch"` },
    toolResponse: { stdout: '[feat/ux abc1234] feat: batch\n 1 file changed' },
    cwd: repo,
  });
  assert.ok(rad1.contexts.some((c) => /\[contract-radar\]/.test(c)));
  const rad2 = evaluateInTurnReminders({
    sessionId: 'sess-radar',
    toolName: 'Bash',
    toolInput: { command: `cd ${featWt} && git commit -m "feat: batch 2"` },
    toolResponse: { stdout: '[feat/ux def5678] feat: batch 2\n 1 file changed' },
    cwd: repo,
  });
  assert.equal(rad2.contexts.some((c) => /\[contract-radar\]/.test(c)), false);

  // Pillar 1b + 3: change_start + bounded auto-continue in plugin
  const req = createRequire(path.join(PLUGIN_DIR, 'package.json'));
  const ts = req('typescript');
  const outDir = path.join(tmp, 'plugin-anti-escape');
  fs.mkdirSync(path.join(outDir, 'server'), { recursive: true });
  fs.symlinkSync(path.join(PLUGIN_DIR, 'node_modules'), path.join(outDir, 'node_modules'));
  fs.copyFileSync(path.join(PLUGIN_DIR, 'server', 'roles.json'), path.join(outDir, 'server', 'roles.json'));
  fs.copyFileSync(path.join(PLUGIN_DIR, 'server', 'policy.json'), path.join(outDir, 'server', 'policy.json'));
  for (const name of ['config', 'state', 'guards', 'merge-train', 'scheduler', 'watchdog', 'tools']) {
    const src = fs.readFileSync(path.join(PLUGIN_DIR, 'server', `${name}.ts`), 'utf8');
    const out = ts.transpileModule(src, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    });
    fs.writeFileSync(path.join(outDir, 'server', `${name}.js`), out.outputText, 'utf8');
  }
  const prevState = process.env.PIPELINE_CONTROL_STATE_FILE;
  process.env.PIPELINE_CONTROL_STATE_FILE = path.join(tmp, 'ae-state.json');
  t.after(() => {
    if (prevState === undefined) delete process.env.PIPELINE_CONTROL_STATE_FILE;
    else process.env.PIPELINE_CONTROL_STATE_FILE = prevState;
  });

  const { ControlStateStore } = req(path.join(outDir, 'server', 'state.js'));
  const { MergeTrain } = req(path.join(outDir, 'server', 'merge-train.js'));
  const { createPipelineTools } = req(path.join(outDir, 'server', 'tools.js'));
  const { auditMainSessionTurn } = req(path.join(outDir, 'server', 'watchdog.js'));
  const store = new ControlStateStore(tmp);
  const queued = [];
  let tailText = '已提交第一阶段改动，包含核心校验函数。';
  const paseo = {
    workspaces: { open: async () => ({ id: 'ws-new' }) },
    agents: {
      ref: (id) => ({
        send: async (msg) => { queued.push({ id, msg }); },
        timeline: { refetch: async () => ({ entries: [{ item: { type: 'assistant_message', text: tailText } }] }) },
      }),
    },
  };
  const tools = createPipelineTools(store, new MergeTrain(store, { send: async () => {} }));
  const changeStart = tools.find((x) => x.name === 'change_start');
  const caller = { id: 'main-orch', cwd: repo, background: false, metadata: {} };
  store.upsertAgent({
    agentId: 'main-orch', parentAgentId: null, workspaceId: 'ws-repo', cwd: repo,
    repoRoot: fs.realpathSync(repo), wtRoot: fs.realpathSync(repo), branch: 'main',
    role: 'shangshu', access: 'reader', isOrchestrator: true, providerPair: 'claude/flash',
    title: 'main', sliceKey: null, startedAt: Date.now(), lastActivityAt: Date.now(), inTurn: true, stallHandled: false,
  });

  // Refuse non-default base without opt-in
  const badBase = await changeStart.execute(changeStart.input.parse({ slug: 'stacked', goal: 'x', size: 'lite', base: 'fix/unmerged' }), { agent: caller, paseo, signal: new AbortController().signal });
  assert.equal(badBase.isError, true);

  // Create clean lite change from main
  const started = await changeStart.execute(
    changeStart.input.parse({ slug: 'clean-start', goal: 'tiny fix', size: 'lite', path: path.join(tmp, 'wt-clean-start') }),
    { agent: caller, paseo, signal: new AbortController().signal },
  );
  assert.equal(Boolean(started.isError), false, started.text);
  const cleanWt = started.structuredContent.worktree;
  assert.equal(readChangeBinding(gitDirOf(cleanWt)).mode, 'none');
  assert.ok(store.getAgent('main-orch').activeWorktreeUpdatedAt > 0, 'change_start must stamp activeWorktreeUpdatedAt');

  // Remove verify receipt on featWt to test auto-continue on unverified >5-file commit
  fs.rmSync(path.join(gitDirOf(featWt), 'paseo-tier2-verify.json'), { force: true });
  const rec = store.touchAgent('main-orch', { activeWorktree: fs.realpathSync(featWt), lastTurnHead: null });
  const ac1 = await auditMainSessionTurn({ id: 'main-orch', cwd: repo }, rec, null, paseo, store);
  assert.equal(ac1.continued, true);
  assert.equal(queued.length, 1);
  assert.match(queued[0].msg, /Auto-continue \(1\/3\)/);
  assert.match(queued[0].msg, /tier2-verify/);

  // Same SHA does NOT auto-continue twice
  const acDup = await auditMainSessionTurn({ id: 'main-orch', cwd: repo }, store.getAgent('main-orch'), null, paseo, store);
  assert.equal(acDup.continued, false);

  // New commit with explicit stop/question signal does NOT auto-continue
  tailText = '要现在合并到 main 吗？';
  write(featWt, 'src/f0.mjs', 'export const f0 = 99;\n');
  git(featWt, 'add', '.');
  git(featWt, 'commit', '-qm', 'feat: bump f0');
  const acStop = await auditMainSessionTurn({ id: 'main-orch', cwd: repo }, { ...store.getAgent('main-orch'), lastTurnHead: headSha }, null, paseo, store);
  assert.equal(acStop.continued, false);
  assert.equal(acStop.reason, 'stop_or_question_signal');

  // Verify change_turn_audit telemetry was written
  assert.match(fs.readFileSync(telFile, 'utf8'), /"event":"change_turn_audit"/);
});

test('P0/P1 closure: live risk-scan gate (merge + pre-push), shared activeWorktree, self-discovery prompt, gate-radar, bareProvider modeId fold, status poll throttle & ship snapshot cleanup', async (t) => {
  const { createRequire } = await import('node:module');
  const { tmp, repo, featWt } = makeFixture(t);
  const { ensureManagedGitHooks } = await import('../lib/git.mjs');
  const { recordSessionActiveWorktree } = await import('../lib/hook-core.mjs');
  const { evaluateInTurnReminders } = await import('../hooks/tool-output-hook.mjs');
  const gateScript = path.resolve(HERE, '..', 'hooks', 'pre-merge-commit-gate.mjs');
  const guardHook = path.resolve(HERE, '..', 'hooks', 'tool-guard-hook.mjs');

  git(repo, 'config', 'user.name', 't');
  git(repo, 'config', 'user.email', 't@t');

  // 1. Auto-install managed git hooks via bind-change --none & test live risk-scan even WITHOUT paseo-risk-state.json
  const bindRes = spawnSync(process.execPath, [CLI, 'bind-change', '--none', 'lite test', '--cwd', featWt, '--json'], { encoding: 'utf8' });
  assert.equal(bindRes.status, 0, bindRes.stderr + bindRes.stdout);
  const bindJson = JSON.parse(bindRes.stdout);
  assert.match(bindJson.reminder, /only|never|still apply/i);
  const hooksDir = path.join(gitDirOf(repo), 'hooks');
  assert.equal(fs.existsSync(path.join(hooksDir, 'prepare-commit-msg')), true);
  assert.equal(fs.existsSync(path.join(hooksDir, 'pre-push')), true);

  // Add a small (2-file) high-risk auth change WITHOUT running risk-scan.mjs -> no paseo-risk-state.json!
  write(featWt, 'src/auth/guard.mjs', 'export const authorize = (u) => Boolean(u);\n');
  git(featWt, 'add', '.');
  git(featWt, 'commit', '-qm', 'feat: auth guard');
  const authSha = git(featWt, 'rev-parse', 'HEAD');
  const mainSha = git(repo, 'rev-parse', 'HEAD');
  assert.equal(fs.existsSync(path.join(gitDirOf(featWt), 'paseo-risk-state.json')), false);

  // 1a. pre-push blocks --ff-only push of un-scanned high-risk auth commit into refs/heads/main
  const ppBlock = spawnSync(process.execPath, [gateScript, '--hook=pre-push'], {
    cwd: repo,
    input: `refs/heads/main ${authSha} refs/heads/main ${mainSha}\n`,
    encoding: 'utf8',
  });
  assert.equal(ppBlock.status, 1);
  assert.match(ppBlock.stderr, /risk: auth/);
  assert.match(ppBlock.stderr, /slice_review/);

  // 1b. prepare-commit-msg blocks raw --no-ff merge of un-scanned high-risk commit
  const mNoFf = spawnSync('git', ['-C', repo, 'merge', '--no-ff', 'feat/ux', '-m', "Merge branch 'feat/ux'"], { encoding: 'utf8' });
  assert.notEqual(mNoFf.status, 0);
  assert.match(mNoFf.stderr, /\[paseo-gate\]/);
  spawnSync('git', ['-C', repo, 'merge', '--abort']);

  // 1c. Low-risk <=5-file commit passes pre-push without friction
  const lowWt = path.join(tmp, 'wt-low');
  git(repo, 'worktree', 'add', '-q', '-b', 'fix/typo', lowWt, 'main');
  write(lowWt, 'src/a.mjs', 'export const a = 2;\n');
  git(lowWt, 'add', '.');
  git(lowWt, 'commit', '-qm', 'fix: typo');
  const lowSha = git(lowWt, 'rev-parse', 'HEAD');
  const ppLow = spawnSync(process.execPath, [gateScript, '--hook=pre-push'], {
    cwd: repo,
    input: `refs/heads/main ${lowSha} refs/heads/main ${mainSha}\n`,
    encoding: 'utf8',
  });
  assert.equal(ppLow.status, 0, ppLow.stderr);

  // 2. [gate-radar] fires after git commit on high-risk branch even when bound --none
  const stateDir = path.join(tmp, 'gate-state');
  const prevStateDir = process.env.PIPELINE_TIER_GATE_STATE;
  const prevAgentId = process.env.PASEO_AGENT_ID;
  process.env.PIPELINE_TIER_GATE_STATE = stateDir;
  process.env.PASEO_AGENT_ID = 'agent-bridge-test';
  t.after(() => {
    if (prevStateDir === undefined) delete process.env.PIPELINE_TIER_GATE_STATE;
    else process.env.PIPELINE_TIER_GATE_STATE = prevStateDir;
    if (prevAgentId === undefined) delete process.env.PASEO_AGENT_ID;
    else process.env.PASEO_AGENT_ID = prevAgentId;
  });
  const rem = evaluateInTurnReminders({
    sessionId: 'sess-gate-radar',
    toolName: 'Bash',
    toolInput: { command: `cd ${featWt} && git commit -m "feat: auth"` },
    toolResponse: { stdout: `[feat/ux ${authSha.slice(0, 7)}] feat: auth` },
    cwd: repo,
  });
  assert.ok(rem.contexts.some((c) => /\[gate-radar\].*auth.*slice_review/.test(c)), rem.contexts.join('\n'));

  // 3. Shared activeWorktree bridge feeds plugin auditMainSessionTurn + self-discovery prompt
  const req = createRequire(path.join(PLUGIN_DIR, 'package.json'));
  const ts = req('typescript');
  const outDir = path.join(tmp, 'plugin-p1');
  fs.mkdirSync(path.join(outDir, 'server'), { recursive: true });
  fs.symlinkSync(path.join(PLUGIN_DIR, 'node_modules'), path.join(outDir, 'node_modules'));
  fs.copyFileSync(path.join(PLUGIN_DIR, 'server', 'roles.json'), path.join(outDir, 'server', 'roles.json'));
  fs.copyFileSync(path.join(PLUGIN_DIR, 'server', 'policy.json'), path.join(outDir, 'server', 'policy.json'));
  for (const name of ['config', 'state', 'guards', 'merge-train', 'scheduler', 'watchdog']) {
    const src = fs.readFileSync(path.join(PLUGIN_DIR, 'server', `${name}.ts`), 'utf8');
    const out = ts.transpileModule(src, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    });
    fs.writeFileSync(path.join(outDir, 'server', `${name}.js`), out.outputText, 'utf8');
  }
  const prevCtrlFile = process.env.PIPELINE_CONTROL_STATE_FILE;
  process.env.PIPELINE_CONTROL_STATE_FILE = path.join(tmp, 'p1-state.json');
  t.after(() => {
    if (prevCtrlFile === undefined) delete process.env.PIPELINE_CONTROL_STATE_FILE;
    else process.env.PIPELINE_CONTROL_STATE_FILE = prevCtrlFile;
  });
  const { ControlStateStore } = req(path.join(outDir, 'server', 'state.js'));
  const { evaluateAgentOpenBefore } = req(path.join(outDir, 'server', 'guards.js'));
  const { auditMainSessionTurn } = req(path.join(outDir, 'server', 'watchdog.js'));

  const openRes = evaluateAgentOpenBefore(
    {
      purpose: 'interactive',
      background: false,
      cwd: repo,
      agentId: 'main-x',
      labels: {},
      metadata: {},
      tools: [],
      appendSystemPrompt: [],
      capabilities: { tools: true, appendSystemPrompt: true, disabledTools: [] },
    },
    [{ name: 'change_start' }, { name: 'wave_dispatch' }, { name: 'slice_review' }, { name: 'wave_status' }],
  );
  assert.ok(openRes.appendSystemPrompt.some((p) => /change_start.*wave_dispatch.*slice_review/.test(p)));

  recordSessionActiveWorktree('sess-gate-radar', featWt, 'agent-bridge-test');
  const store = new ControlStateStore(tmp);
  const sent = [];
  const paseo = {
    agents: {
      ref: (id) => ({
        send: async (msg) => { sent.push({ id, msg }); },
        timeline: { refetch: async () => ({ entries: [{ item: { type: 'assistant_message', text: '已提交 auth guard。' } }] }) },
      }),
    },
  };
  const bridgeRes = await auditMainSessionTurn({ id: 'agent-bridge-test', cwd: repo }, null, null, paseo, store);
  assert.equal(bridgeRes.audited, true);
  assert.equal(bridgeRes.continued, true);
  assert.ok(sent.length === 1);

  // 4. tool-guard-hook: resolvedBareProvider folds top-level modeId into settings.modeId
  const fakeHome = path.join(tmp, 'paseo-home');
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.writeFileSync(path.join(fakeHome, 'config.json'), JSON.stringify({
    agents: { profiles: [{ id: 'agent_profile_anchasi', name: 'anchasi', provider: 'codex', model: 'gpt', modeId: 'read-only' }] },
  }));
  const foldOut = spawnSync(process.execPath, [guardHook], {
    input: JSON.stringify({
      tool_name: 'mcp__paseo__create_agent',
      cwd: repo,
      tool_input: { provider: 'codex', model: 'gpt', modeId: 'read-only', title: 'Review test', initialPrompt: 'review' },
    }),
    env: { ...process.env, PASEO_HOME: fakeHome, PIPELINE_TELEMETRY: 'off' },
    encoding: 'utf8',
  });
  const foldJson = JSON.parse(foldOut.stdout);
  assert.equal(foldJson.hookSpecificOutput.updatedInput.provider, 'codex/gpt');
  assert.equal('modeId' in foldJson.hookSpecificOutput.updatedInput, false);
  assert.equal(foldJson.hookSpecificOutput.updatedInput.settings.modeId, 'read-only');

  // 5. tool-guard-hook: throttle >=4 consecutive get_agent_status calls for same agentId
  const transcriptPath = path.join(tmp, 'transcript.jsonl');
  const statusInput = { agentId: '96824723-e676-45e5-acba-b63c0b423de3' };
  const lines = [];
  for (let i = 0; i < 4; i += 1) {
    lines.push(JSON.stringify({ timestamp: new Date().toISOString(), message: { content: [{ type: 'tool_use', id: `c${i}`, name: 'mcp__paseo__get_agent_status', input: statusInput }] } }));
    lines.push(JSON.stringify({ timestamp: new Date().toISOString(), message: { content: [{ type: 'tool_result', tool_use_id: `c${i}`, is_error: false, content: 'running' }] } }));
  }
  fs.writeFileSync(transcriptPath, `${lines.join('\n')}\n`);
  const pollOut = spawnSync(process.execPath, [guardHook], {
    input: JSON.stringify({ tool_name: 'mcp__paseo__get_agent_status', tool_input: statusInput, transcript_path: transcriptPath, cwd: repo }),
    env: { ...process.env, PASEO_HOME: fakeHome, PIPELINE_TELEMETRY: 'off' },
    encoding: 'utf8',
  });
  const pollJson = JSON.parse(pollOut.stdout);
  assert.equal(pollJson.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(pollJson.hookSpecificOutput.permissionDecisionReason, /slice_review/);

  // 6. tier2-ship --cleanup removes matching clean detached review snapshot & returns resetHint
  write(lowWt, 'test/a.test.mjs', 'import test from "node:test"; import assert from "node:assert/strict"; import { a } from "../src/a.mjs"; test("a", () => assert.equal(a, 2));\n');
  git(lowWt, 'add', '.');
  git(lowWt, 'commit', '-qm', 'test: cover a');
  const snapRes = spawnSync(process.execPath, [CLI, 'brief', 'tier2-review', '--repo', lowWt, '--base', 'main', '--snapshot', '--json'], { encoding: 'utf8' });
  assert.equal(snapRes.status, 0, snapRes.stderr + snapRes.stdout);
  const snapWt = JSON.parse(snapRes.stdout).reviewWorktree;
  assert.ok(fs.existsSync(snapWt));
  const shipLow = spawnSync(process.execPath, [CLI, 'tier2-ship', 'main', '--verify', 'node --test test/a.test.mjs', '--cleanup', '--cwd', lowWt, '--json'], { encoding: 'utf8' });
  assert.equal(shipLow.status, 0, shipLow.stderr + shipLow.stdout);
  const shipLowData = JSON.parse(shipLow.stdout);
  assert.equal(shipLowData.cleanup.removedWorktree, true);
  assert.equal(shipLowData.cleanup.removedSnapshots, 1);
  assert.equal(fs.existsSync(snapWt), false);
  assert.match(shipLowData.resetHint, /fresh session/i);

  // 7. ensureManagedGitHooks refuses to overwrite unmanaged hook
  const unmanagedDir = path.join(tmp, 'unmanaged-repo');
  fs.mkdirSync(unmanagedDir, { recursive: true });
  git(unmanagedDir, 'init', '-q', '-b', 'main');
  const customHook = path.join(unmanagedDir, '.git', 'hooks', 'pre-push');
  fs.writeFileSync(customHook, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const hookRes = ensureManagedGitHooks(unmanagedDir);
  assert.ok(hookRes.skipped.includes('pre-push:unmanaged'));
  assert.equal(fs.readFileSync(customHook, 'utf8'), '#!/bin/sh\nexit 0\n');

  // 7b. ensureManagedGitHooks prefers canonical primary script path (never a linked worktree)
  const { resolveCanonicalGateScript } = await import('../lib/git.mjs');
  const resolvedGate = resolveCanonicalGateScript();
  assert.ok(resolvedGate && fs.existsSync(resolvedGate));
  assert.ok(!resolvedGate.includes('-wt-'), `hook script must not point at linked worktree: ${resolvedGate}`);

  // 8. Finding 1 regression: pre-push scans FULL remoteSha..localSha (catches high-risk first-parent commit behind a low-risk merge)
  const bareRemote = path.join(tmp, 'remote.git');
  git(tmp, 'init', '--bare', '-q', '-b', 'main', bareRemote);
  git(repo, 'remote', 'add', 'origin', bareRemote);
  git(repo, 'push', '--no-verify', '-q', 'origin', 'main');
  const remoteBaseSha = git(repo, 'rev-parse', 'main');
  // Add high-risk first-parent commit directly on main (not in side branch)
  write(repo, 'src/auth/direct.mjs', 'export const authenticate = () => false;\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'chore: direct auth on main');
  // Merge a low-risk side branch on top (so ^1..^2 is low-risk, while remoteSha..localSha has auth!)
  const sideWt = path.join(tmp, 'wt-side');
  git(repo, 'worktree', 'add', '-q', '-b', 'fix/side-low', sideWt, remoteBaseSha);
  write(sideWt, 'src/side.mjs', 'export const side = 2;\n');
  git(sideWt, 'add', '.');
  git(sideWt, 'commit', '-qm', 'fix: low risk side');
  git(repo, 'merge', '--no-verify', '--no-ff', 'fix/side-low', '-m', "Merge branch 'fix/side-low'");
  // Native git push (exercises installed pre-push hook!) must BLOCK due to first-parent auth change
  const nativePush = spawnSync('git', ['-C', repo, 'push', 'origin', 'main'], { encoding: 'utf8' });
  assert.notEqual(nativePush.status, 0);
  assert.match(nativePush.stderr, /risk: auth/);

  // 9. Finding 2 regression: newer shared bridge overrides stale tracked.activeWorktree (and recovers from deleted path)
  const staleDir = path.join(tmp, 'wt-deleted-gone');
  const olderWt = path.join(tmp, 'wt-older');
  git(repo, 'worktree', 'add', '-q', '-b', 'feat/older', olderWt, remoteBaseSha);
  const switchAgentId = 'agent-switch-wt';
  store.upsertAgent({
    agentId: switchAgentId, parentAgentId: null, workspaceId: 'ws-repo', cwd: repo,
    repoRoot: fs.realpathSync(repo), wtRoot: fs.realpathSync(repo), branch: 'main',
    role: 'shangshu', access: 'reader', isOrchestrator: true, providerPair: 'claude/flash',
    title: 'main', sliceKey: null, activeWorktree: staleDir, activeWorktreeUpdatedAt: 1000,
    startedAt: Date.now(), lastActivityAt: Date.now(), inTurn: false, stallHandled: false,
  });
  recordSessionActiveWorktree('sess-switch', featWt, switchAgentId);
  const recovered = await auditMainSessionTurn({ id: switchAgentId, cwd: repo }, store.getAgent(switchAgentId), null, paseo, store);
  assert.equal(recovered.audited, true);
  assert.equal(store.getAgent(switchAgentId).activeWorktree, fs.realpathSync(featWt));
  // Even when tracked.activeWorktree EXISTS, a newer shared bridge timestamp wins
  store.touchAgent(switchAgentId, { activeWorktree: fs.realpathSync(olderWt), activeWorktreeUpdatedAt: 1000 });
  recordSessionActiveWorktree('sess-switch', featWt, switchAgentId);
  const switched = await auditMainSessionTurn({ id: switchAgentId, cwd: repo }, store.getAgent(switchAgentId), null, paseo, store);
  assert.equal(switched.audited, true);
  assert.equal(store.getAgent(switchAgentId).activeWorktree, fs.realpathSync(featWt));
  // Conversely, a fresh change_start pin (newer activeWorktreeUpdatedAt) beats an older shared bridge
  const freshNow = Date.now() + 5000;
  store.touchAgent(switchAgentId, { activeWorktree: fs.realpathSync(olderWt), activeWorktreeUpdatedAt: freshNow });
  const keptFresh = await auditMainSessionTurn({ id: switchAgentId, cwd: repo }, store.getAgent(switchAgentId), null, paseo, store);
  assert.equal(keptFresh.audited, true);
  assert.equal(store.getAgent(switchAgentId).activeWorktree, fs.realpathSync(olderWt));

  // 10. Finding 3 regression: `git -C <linked-wt> commit` triggers [gate-radar] from primary cwd
  const remGitC = evaluateInTurnReminders({
    sessionId: 'sess-git-c',
    toolName: 'Bash',
    toolInput: { command: `git -C "${featWt}" commit -m "feat: auth via -C"` },
    toolResponse: { stdout: `[feat/ux ${authSha.slice(0, 7)}] feat: auth via -C` },
    cwd: repo,
  });
  assert.ok(remGitC.contexts.some((c) => /\[gate-radar\].*auth.*slice_review/.test(c)), remGitC.contexts.join('\n'));
});

test('Review anti-waste: moving-target write/commit blocked during running slice_review; PASS carries over non-behavioral test-label commit but invalidates on prod edit or oracle weakening', async (t) => {
  const { tmp, repo, featWt } = makeFixture(t);
  const { recordReview, findReviewSignoff, isNonBehavioralReviewDescendant } = await import('../lib/review-record.mjs');
  const guardHook = path.resolve(HERE, '..', 'hooks', 'tool-guard-hook.mjs');
  git(repo, 'config', 'user.name', 't');
  git(repo, 'config', 'user.email', 't@t');

  // 1. Moving-target guard blocks Write/Edit and git commit while slice_review is running on sourceWorktree
  const ctrlFile = path.join(tmp, 'ctrl-state.json');
  fs.writeFileSync(ctrlFile, JSON.stringify({
    version: 1,
    reviews: {
      r1: {
        key: 'r1',
        sourceWorktree: fs.realpathSync(featWt),
        agentId: 'rev-12345678',
        sha: 'abcdef123456',
        status: 'running',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    },
  }));
  const hookEnv = { ...process.env, PIPELINE_CONTROL_STATE_FILE: ctrlFile, PIPELINE_TELEMETRY: 'off' };
  const writeBlocked = spawnSync(process.execPath, [guardHook], {
    input: JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: path.join(featWt, 'src/a.mjs') }, cwd: featWt }),
    env: hookEnv,
    encoding: 'utf8',
  });
  assert.equal(JSON.parse(writeBlocked.stdout).hookSpecificOutput.permissionDecision, 'deny');
  assert.match(JSON.parse(writeBlocked.stdout).hookSpecificOutput.permissionDecisionReason, /Active slice_review/);

  const commitBlocked = spawnSync(process.execPath, [guardHook], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: `git -C "${featWt}" commit -m "wip"` }, cwd: repo }),
    env: hookEnv,
    encoding: 'utf8',
  });
  assert.equal(JSON.parse(commitBlocked.stdout).hookSpecificOutput.permissionDecision, 'deny');
  assert.match(JSON.parse(commitBlocked.stdout).hookSpecificOutput.permissionDecisionReason, /Active slice_review/);

  // Compound cd commands: resolve directory per segment (block commit in reviewed S, allow commit in unrelated U)
  const unrelatedWt = path.join(tmp, 'wt-unrelated');
  git(repo, 'worktree', 'add', '-q', '-b', 'fix/unrelated', unrelatedWt, 'main');
  const compoundBlock = spawnSync(process.execPath, [guardHook], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: `cd "${unrelatedWt}" && git status --short; cd "${featWt}" && git commit -m "wip"` }, cwd: repo }),
    env: hookEnv,
    encoding: 'utf8',
  });
  assert.equal(JSON.parse(compoundBlock.stdout).hookSpecificOutput.permissionDecision, 'deny');
  const compoundAllow = spawnSync(process.execPath, [guardHook], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: `cd "${featWt}" && git status --short; cd "${unrelatedWt}" && git commit -m "label"` }, cwd: repo }),
    env: hookEnv,
    encoding: 'utf8',
  });
  assert.equal(compoundAllow.stdout.trim(), '');

  // 2. PASS carry-forward across non-behavioral test-label commit, NOT across assertion weakening, tautology, or prod code edit
  const makeTest = (title, assertion) => [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    `test(${JSON.stringify(title)}, () => {`,
    '  const result = { status: 403 };',
    `  ${assertion}`,
    '});',
    '',
  ].join('\n');
  write(featWt, 'test/a.test.mjs', makeTest('old', 'assert.equal(result.status, 403);'));
  git(featWt, 'add', '.');
  git(featWt, 'commit', '-qm', 'feat: initial');
  const reviewedSha = git(featWt, 'rev-parse', 'HEAD');
  recordReview({ cwd: featWt, mode: 'tier2', verdict: 'PASS', reviewer: 'anchasi-x', sha: reviewedSha });

  // Non-behavioral test title tag (mirrors SCEN-EBVU-02 multi-line rename) -> PASS carries forward!
  write(featWt, 'test/a.test.mjs', makeTest('SCEN-EBVU-02 old', 'assert.equal(result.status, 403);'));
  git(featWt, 'add', '.');
  git(featWt, 'commit', '-qm', 'test: tag scenario');
  const labelSha = git(featWt, 'rev-parse', 'HEAD');
  assert.equal(isNonBehavioralReviewDescendant(featWt, reviewedSha, labelSha), true);
  assert.equal(findReviewSignoff({ cwd: featWt, sha: labelSha, mode: 'tier2' })?.verdict, 'PASS');

  // Same-method assertion tautology (assert.equal(result.status, 403) -> assert.equal(403, 403)) -> MUST invalidate PASS
  write(featWt, 'test/a.test.mjs', makeTest('SCEN-EBVU-02 old', 'assert.equal(403, 403);'));
  git(featWt, 'add', '.');
  git(featWt, 'commit', '-qm', 'test: tautology assertion');
  const tautSha = git(featWt, 'rev-parse', 'HEAD');
  assert.equal(isNonBehavioralReviewDescendant(featWt, reviewedSha, tautSha), false);
  assert.equal(findReviewSignoff({ cwd: featWt, sha: tautSha, mode: 'tier2' }), null);

  // Production edit -> MUST invalidate PASS
  write(featWt, 'src/a.mjs', 'export const a = 42;\n');
  git(featWt, 'add', '.');
  git(featWt, 'commit', '-qm', 'feat: change prod');
  const prodSha = git(featWt, 'rev-parse', 'HEAD');
  assert.equal(isNonBehavioralReviewDescendant(featWt, reviewedSha, prodSha), false);
  assert.equal(findReviewSignoff({ cwd: featWt, sha: prodSha, mode: 'tier2' }), null);

  // Assertion weakening on top of a new PASS -> MUST invalidate PASS
  recordReview({ cwd: featWt, mode: 'tier2', verdict: 'PASS', reviewer: 'anchasi-y', sha: prodSha });
  write(featWt, 'test/a.test.mjs', makeTest('SCEN-EBVU-02 old', 'assert.ok(true);'));
  git(featWt, 'add', '.');
  git(featWt, 'commit', '-qm', 'test: weaken assertion');
  const weakSha = git(featWt, 'rev-parse', 'HEAD');
  assert.equal(isNonBehavioralReviewDescendant(featWt, prodSha, weakSha), false);
  assert.equal(findReviewSignoff({ cwd: featWt, sha: weakSha, mode: 'tier2' }), null);
});
