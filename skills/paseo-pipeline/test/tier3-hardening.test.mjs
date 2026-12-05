import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { recommendedWorkerRole } from '../lib/roles.mjs';
import { recordReview } from '../lib/review-record.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const PIPELINE_DIR = path.resolve(here, '..');
const PIPELINE_RUN = path.join(PIPELINE_DIR, 'pipeline-run.mjs');
const FREEZE_CHECK = path.join(PIPELINE_DIR, 'freeze-check.mjs');
const MERGE_TASK = path.join(PIPELINE_DIR, 'merge-task.mjs');
const WORKER_CHECK = path.join(PIPELINE_DIR, 'worker-check.mjs');
const BRIEF = path.join(PIPELINE_DIR, 'brief.mjs');
const TOOL_GUARD = path.join(PIPELINE_DIR, 'hooks', 'tool-guard-hook.mjs');
const WRITE_HOOK = path.join(PIPELINE_DIR, 'hooks', 'tier-write-hook.mjs');

const git = (cwd, ...args) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'tester',
      GIT_AUTHOR_EMAIL: 't@example.com',
      GIT_COMMITTER_NAME: 'tester',
      GIT_COMMITTER_EMAIL: 't@example.com',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

const runNode = (script, cwd, args = [], extraEnv = {}) => {
  const env = { ...process.env, ...extraEnv };
  delete env.NODE_TEST_CONTEXT;
  if (!env.PIPELINE_TELEMETRY_FILE && !env.PIPELINE_TELEMETRY) env.PIPELINE_TELEMETRY = 'off';
  return spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8', env });
};

function makeRepo(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 't3-harden-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.email', 't@example.com');
  git(root, 'config', 'user.name', 'Tester');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.mkdirSync(path.join(root, 'test'), { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'harden-fixture', type: 'module' }, null, 2));
  fs.writeFileSync(path.join(root, 'src/a.mjs'), 'export const a = () => 1;\n');
  fs.writeFileSync(path.join(root, 'test/a.test.mjs'), 'import test from "node:test"; import assert from "node:assert/strict"; test("ok", () => assert.equal(1, 1));\n');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'seed');
  return root;
}

function invokeHook(hookPath, payload, extraEnv = {}) {
  const env = { ...process.env, ...extraEnv };
  delete env.NODE_TEST_CONTEXT;
  if (!env.PIPELINE_TELEMETRY_FILE && !env.PIPELINE_TELEMETRY) env.PIPELINE_TELEMETRY = 'off';
  const res = spawnSync(process.execPath, [hookPath], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env,
  });
  assert.equal(res.status, 0, res.stderr);
  return res.stdout.trim() ? JSON.parse(res.stdout).hookSpecificOutput : {};
}

function encodePaseoDir(dir) {
  return dir.replace(/^\/+/, '').replace(/[\\/]+/g, '-');
}

test('tool-guard-hook blocks nested worker dispatch, per-task anchasi, and busy-wait polling while rate-limiting cd warnings', (t) => {
  const root = makeRepo(t);
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-harden-'));
  const paseoHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-paseo-'));
  t.after(() => {
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(paseoHome, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(paseoHome, 'config.json'), JSON.stringify({
    daemon: {
      agentProfiles: [
        { id: 'agent_profile_anchasi', name: '审查（按察司）', provider: 'codex', model: 'gpt', modeId: 'full-access' },
        { id: 'agent_profile_gongbu', name: '开发（工部）', provider: 'claude', model: 'flash', modeId: 'auto' },
      ],
    },
  }));

  const taskWt = path.join(path.dirname(root), 'wt-task');
  const intWt = path.join(path.dirname(root), 'wt-int');
  const t2Wt = path.join(path.dirname(root), 'wt-feat');
  git(root, 'worktree', 'add', '-q', '-b', 'task/c1/T-01', taskWt);
  git(root, 'worktree', 'add', '-q', '-b', 'integration/c1', intWt);
  git(root, 'worktree', 'add', '-q', '-b', 'feat/t2', t2Wt);
  t.after(() => {
    for (const dir of [taskWt, intWt, t2Wt]) fs.rmSync(dir, { recursive: true, force: true });
  });

  // 1. Task worktree worker cannot call create_agent
  const nestedInTaskWt = invokeHook(TOOL_GUARD, {
    cwd: fs.realpathSync(taskWt),
    tool_name: 'mcp__paseo__create_agent',
    tool_input: { provider: 'anchasi', title: 'Review T-01', initialPrompt: 'Audit' },
  }, { HOME: paseoHome, PASEO_HOME: paseoHome, PIPELINE_TIER_GATE_STATE: stateDir });
  assert.equal(nestedInTaskWt.permissionDecision, 'deny');
  assert.match(nestedInTaskWt.permissionDecisionReason, /Task workers must never call create_agent|Tier 3 task workers/i);

  // 2. Spawned worker on integration worktree cannot call create_agent, while shangshu can
  const workerId = '11111111-1111-4111-8111-111111111111';
  const shangshuId = '22222222-2222-4222-8222-222222222222';
  const intMetaDir = path.join(paseoHome, 'agents', encodePaseoDir(fs.realpathSync(intWt)));
  fs.mkdirSync(intMetaDir, { recursive: true });
  fs.writeFileSync(path.join(intMetaDir, `${workerId}.json`), JSON.stringify({
    id: workerId,
    title: '[Pipeline] gaogong FINAL fixes',
    labels: { 'pipeline.change': 'c1', 'paseo.parent-agent-id': 'parent-1' },
  }));
  fs.writeFileSync(path.join(intMetaDir, `${shangshuId}.json`), JSON.stringify({
    id: shangshuId,
    title: '[Pipeline] shangshu c1',
    labels: { 'pipeline.change': 'c1', 'paseo.parent-agent-id': 'parent-1' },
  }));

  const nestedFromInt = invokeHook(TOOL_GUARD, {
    cwd: fs.realpathSync(intWt),
    tool_name: 'mcp__paseo__create_agent',
    tool_input: { provider: 'anchasi', title: '[Pipeline] anchasi FINAL c1', labels: { 'pipeline.change': 'c1' }, initialPrompt: 'Audit' },
  }, { HOME: paseoHome, PASEO_HOME: paseoHome, PASEO_AGENT_ID: workerId, PIPELINE_TIER_GATE_STATE: stateDir });
  assert.equal(nestedFromInt.permissionDecision, 'deny');

  const shangshuAllowed = invokeHook(TOOL_GUARD, {
    cwd: fs.realpathSync(intWt),
    tool_name: 'mcp__paseo__create_agent',
    tool_input: { provider: 'anchasi', title: '[Pipeline] anchasi FINAL c1', labels: { 'pipeline.change': 'c1' }, initialPrompt: 'Audit' },
  }, { HOME: paseoHome, PASEO_HOME: paseoHome, PASEO_AGENT_ID: shangshuId, PIPELINE_TIER_GATE_STATE: stateDir });
  assert.notEqual(shangshuAllowed.permissionDecision, 'deny');

  // 3. Tier 2 feat/ worktree dispatch remains allowed
  const t2Allowed = invokeHook(TOOL_GUARD, {
    cwd: fs.realpathSync(t2Wt),
    tool_name: 'mcp__paseo__create_agent',
    tool_input: { provider: 'anchasi', title: '[Tier2] Review feat/t2', initialPrompt: 'Audit' },
  }, { HOME: paseoHome, PASEO_HOME: paseoHome, PIPELINE_TIER_GATE_STATE: stateDir });
  assert.notEqual(t2Allowed.permissionDecision, 'deny');

  // 4. Per-task Tier 3 anchasi review denied; R0 and FINAL allowed
  const perTaskReview = invokeHook(TOOL_GUARD, {
    cwd: root,
    tool_name: 'mcp__paseo__create_agent',
    tool_input: {
      provider: 'anchasi',
      title: '[Pipeline] anchasi PREP-2 review',
      labels: { 'pipeline.change': 'c1' },
      initialPrompt: 'Review task/c1/PREP-2',
    },
  }, { HOME: paseoHome, PASEO_HOME: paseoHome, PIPELINE_TIER_GATE_STATE: stateDir });
  assert.equal(perTaskReview.permissionDecision, 'deny');
  assert.match(perTaskReview.permissionDecisionReason, /per-task anchasi/i);

  const finalAllowed = invokeHook(TOOL_GUARD, {
    cwd: root,
    tool_name: 'mcp__paseo__create_agent',
    tool_input: {
      provider: 'anchasi',
      title: '[Pipeline] anchasi FINAL c1',
      labels: { 'pipeline.change': 'c1' },
      initialPrompt: 'Audit main...HEAD',
    },
  }, { HOME: paseoHome, PASEO_HOME: paseoHome, PIPELINE_TIER_GATE_STATE: stateDir });
  assert.notEqual(finalAllowed.permissionDecision, 'deny');

  // 5. Busy-wait sleep/pgrep polling denied; brief curl wait allowed
  for (const cmd of ['sleep 90', "pgrep -f '^sleep 90$'", 'while true; do sleep 5; done']) {
    const out = invokeHook(TOOL_GUARD, { cwd: root, tool_name: 'Bash', tool_input: { command: cmd } }, { PIPELINE_TIER_GATE_STATE: stateDir });
    assert.equal(out.permissionDecision, 'deny', cmd);
    assert.match(out.permissionDecisionReason, /busy-wait/i);
  }
  const shortCurl = invokeHook(TOOL_GUARD, { cwd: root, tool_name: 'Bash', tool_input: { command: 'sleep 2 && curl -sf http://localhost:3000/health' } }, { PIPELINE_TIER_GATE_STATE: stateDir });
  assert.notEqual(shortCurl.permissionDecision, 'deny');

  // 6. worktree_cd_primary rate-limits repeated read-only warnings for same (session_id, wtRoot)
  const intReal = fs.realpathSync(intWt);
  const firstCd = invokeHook(TOOL_GUARD, { session_id: 's-cd', cwd: intReal, tool_name: 'Bash', tool_input: { command: `cd ${JSON.stringify(root)} && git status` } }, { PIPELINE_TIER_GATE_STATE: stateDir });
  assert.match(firstCd.additionalContext, /avoid `cd` into the shared primary checkout/);
  const secondCd = invokeHook(TOOL_GUARD, { session_id: 's-cd', cwd: intReal, tool_name: 'Bash', tool_input: { command: `git -C ${JSON.stringify(root)} log -1` } }, { PIPELINE_TIER_GATE_STATE: stateDir });
  assert.deepEqual(secondCd, {});
  const mutatingGitC = invokeHook(TOOL_GUARD, { session_id: 's-cd', cwd: intReal, tool_name: 'Bash', tool_input: { command: `git -C ${JSON.stringify(root)} commit -m x` } }, { PIPELINE_TIER_GATE_STATE: stateDir });
  assert.match(mutatingGitC.additionalContext, /Avoid `git -C` mutating/);
});

test('tier-write-hook blocks cross-worktree and orchestrator integration product edits while exempting openspec and markdown', (t) => {
  const root = makeRepo(t);
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-harden-'));
  const paseoHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-paseo-'));
  t.after(() => {
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(paseoHome, { recursive: true, force: true });
  });

  const taskWt = path.join(path.dirname(root), 'wt-task-edit');
  const intWt = path.join(path.dirname(root), 'wt-int-edit');
  git(root, 'worktree', 'add', '-q', '-b', 'task/c1/T-01', taskWt);
  git(root, 'worktree', 'add', '-q', '-b', 'integration/c1', intWt);
  t.after(() => {
    fs.rmSync(taskWt, { recursive: true, force: true });
    fs.rmSync(intWt, { recursive: true, force: true });
  });

  // Cross-worktree product edit from primary checkout -> deny
  const crossDeny = invokeHook(WRITE_HOOK, {
    session_id: 's-coord',
    cwd: root,
    tool_name: 'Edit',
    tool_input: { file_path: path.join(taskWt, 'src/a.mjs') },
  }, { PIPELINE_TIER_GATE_STATE: stateDir });
  assert.equal(crossDeny.permissionDecision, 'deny');
  assert.match(crossDeny.permissionDecisionReason, /Cross-worktree product\/test edit blocked/);

  // Exempt openspec & markdown across worktree -> allow
  const specAllow = invokeHook(WRITE_HOOK, {
    session_id: 's-coord',
    cwd: root,
    tool_name: 'Write',
    tool_input: { file_path: path.join(intWt, 'openspec/changes/c1/review.md') },
  }, { PIPELINE_TIER_GATE_STATE: stateDir });
  assert.deepEqual(specAllow, {});

  // Worker rooted inside task worktree -> allow
  const workerSelfAllow = invokeHook(WRITE_HOOK, {
    session_id: 's-worker',
    cwd: fs.realpathSync(taskWt),
    tool_name: 'Edit',
    tool_input: { file_path: path.join(taskWt, 'src/a.mjs') },
  }, { PIPELINE_TIER_GATE_STATE: stateDir });
  assert.deepEqual(workerSelfAllow, {});

  // Top-level coordinator inside integration worktree -> deny; spawned worker -> allow
  const coordId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const childId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const primaryMetaDir = path.join(paseoHome, 'agents', encodePaseoDir(root));
  const intMetaDir = path.join(paseoHome, 'agents', encodePaseoDir(fs.realpathSync(intWt)));
  fs.mkdirSync(primaryMetaDir, { recursive: true });
  fs.mkdirSync(intMetaDir, { recursive: true });
  fs.writeFileSync(path.join(primaryMetaDir, `${coordId}.json`), JSON.stringify({ id: coordId, labels: {} }));
  fs.writeFileSync(path.join(intMetaDir, `${childId}.json`), JSON.stringify({ id: childId, labels: { 'paseo.parent-agent-id': coordId } }));

  const coordIntDeny = invokeHook(WRITE_HOOK, {
    session_id: 's-coord',
    cwd: fs.realpathSync(intWt),
    tool_name: 'Edit',
    tool_input: { file_path: path.join(intWt, 'src/a.mjs') },
  }, { PASEO_HOME: paseoHome, PASEO_AGENT_ID: coordId, PIPELINE_TIER_GATE_STATE: stateDir });
  assert.equal(coordIntDeny.permissionDecision, 'deny');
  assert.match(coordIntDeny.permissionDecisionReason, /Top-level orchestrator/);

  const childIntAllow = invokeHook(WRITE_HOOK, {
    session_id: 's-child',
    cwd: fs.realpathSync(intWt),
    tool_name: 'Edit',
    tool_input: { file_path: path.join(intWt, 'src/a.mjs') },
  }, { PASEO_HOME: paseoHome, PASEO_AGENT_ID: childId, PIPELINE_TIER_GATE_STATE: stateDir });
  assert.deepEqual(childIntAllow, {});
});

test('merge-task rejects orchestrator self-authorship (exit 31) and enforces config.yaml static_check (exit 20)', (t) => {
  const root = makeRepo(t);
  const chg = path.join(root, 'openspec/changes/c1');
  fs.mkdirSync(path.join(chg, 'specs/core'), { recursive: true });
  fs.writeFileSync(path.join(root, 'openspec/config.yaml'), 'schema: spec-driven\nstatic_check: "node --test test/static.test.mjs"\n');
  fs.writeFileSync(path.join(root, 'test/static.test.mjs'), 'import test from "node:test"; import assert from "node:assert/strict"; test("static", () => assert.equal(1, 2));\n');
  fs.writeFileSync(path.join(chg, 'proposal.md'), 'p\n');
  fs.writeFileSync(path.join(chg, 'specs/core/spec.md'), '#### Scenario: SCEN-1 ok\n- **WHEN** a\n- **THEN** b\n');
  fs.writeFileSync(path.join(chg, 'tasks.md'), '- [ ] 1.1 T-01 impl\n  - Write scope: src/a.mjs, test/a.test.mjs\n  - Verify with: node --test test/a.test.mjs\n  - Scenarios: SCEN-1\n');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'contract');
  git(root, 'branch', 'integration/c1');

  const intWt = path.join(path.dirname(root), 'wt-int-merge');
  const taskWt = path.join(path.dirname(root), 'wt-task-merge');
  git(root, 'worktree', 'add', '-q', intWt, 'integration/c1');
  git(root, 'worktree', 'add', '-q', '-b', 'task/c1/T-01', taskWt, 'integration/c1');
  t.after(() => {
    fs.rmSync(intWt, { recursive: true, force: true });
    fs.rmSync(taskWt, { recursive: true, force: true });
  });

  const ORCH = '99999999-9999-4999-8999-999999999999';
  const WORKER = '77777777-7777-4777-8777-777777777777';
  fs.writeFileSync(path.join(taskWt, 'src/a.mjs'), 'export const a = () => 2;\n');
  git(taskWt, 'add', 'src/a.mjs');
  git(taskWt, 'commit', '-qm', `self edit\n\nPipeline-Role: gaogong\nPipeline-Author: ${ORCH}`);

  // 1. Self-authored commit fails with exit 31
  const selfMerge = runNode(MERGE_TASK, intWt, ['task/c1/T-01', 'T-01'], { PASEO_AGENT_ID: ORCH });
  assert.equal(selfMerge.status, 31, selfMerge.stdout + selfMerge.stderr);
  assert.match(selfMerge.stderr, /authored by the calling orchestrator/i);

  // 2. Worker commit + worker-check + merge fail on static_check exit 20 when static.test.mjs fails
  git(taskWt, 'reset', '--hard', 'integration/c1');
  fs.writeFileSync(path.join(taskWt, 'src/a.mjs'), 'export const a = () => 3;\n');
  git(taskWt, 'add', 'src/a.mjs');
  git(taskWt, 'commit', '-qm', `worker edit\n\nPipeline-Role: gongbu\nPipeline-Author: ${WORKER}`);

  const wcFail = runNode(WORKER_CHECK, taskWt, [path.join(taskWt, 'openspec/changes/c1'), 'T-01']);
  assert.equal(wcFail.status, 20, wcFail.stdout + wcFail.stderr);
  assert.match(wcFail.stderr, /STATIC_CHECK_FAILED/);

  const mergeStaticFail = runNode(MERGE_TASK, intWt, ['task/c1/T-01', 'T-01'], { PASEO_AGENT_ID: ORCH });
  assert.equal(mergeStaticFail.status, 20, mergeStaticFail.stdout + mergeStaticFail.stderr);
  assert.match(mergeStaticFail.stderr, /static_check failed/);

  // 3. Fix static.test.mjs on integration & task, then pipeline-run merge from primary checkout succeeds!
  fs.writeFileSync(path.join(intWt, 'test/static.test.mjs'), 'import test from "node:test"; import assert from "node:assert/strict"; test("static", () => assert.equal(1, 1));\n');
  git(intWt, 'add', 'test/static.test.mjs');
  git(intWt, 'commit', '-qm', 'fix static');
  git(taskWt, 'rebase', 'integration/c1');
  const wcPass = runNode(WORKER_CHECK, taskWt, [path.join(taskWt, 'openspec/changes/c1'), 'T-01']);
  assert.equal(wcPass.status, 0, wcPass.stdout + wcPass.stderr);

  const autoMerge = runNode(PIPELINE_RUN, root, ['merge', 'openspec/changes/c1', 'T-01'], { PASEO_AGENT_ID: ORCH });
  assert.equal(autoMerge.status, 0, autoMerge.stdout + autoMerge.stderr);
  assert.match(autoMerge.stdout, /merged T-01/);
});

test('pipeline-run supports prepare-integration, clean symlink hydrate, --help, and bounded 1+1 review-record', (t) => {
  // 1. --help exits 0 at top-level and subcommands
  const topHelp = runNode(PIPELINE_RUN, PIPELINE_DIR, ['--help']);
  assert.equal(topHelp.status, 0, topHelp.stderr);
  assert.match(topHelp.stdout, /prepare-integration/);
  for (const sub of ['cp2-merge', 'record-review', 'prepare-integration']) {
    const subHelp = runNode(PIPELINE_RUN, PIPELINE_DIR, [sub, '--help']);
    assert.equal(subHelp.status, 0, `${sub}: ${subHelp.stderr}`);
    assert.match(subHelp.stdout, new RegExp(`Usage: pipeline-run\\.mjs ${sub}`));
  }

  // 2. prepare-integration + symlink hydrate with .gitignore `node_modules/`
  const root = makeRepo(t);
  fs.writeFileSync(path.join(root, '.gitignore'), 'node_modules/\n');
  fs.writeFileSync(path.join(root, 'package-lock.json'), '{"lockfileVersion":3}\n');
  fs.mkdirSync(path.join(root, 'node_modules/.bin'), { recursive: true });
  fs.writeFileSync(path.join(root, 'node_modules/.bin/dummy'), 'ok\n');
  const chg = path.join(root, 'openspec/changes/c1');
  fs.mkdirSync(path.join(chg, 'specs/core'), { recursive: true });
  fs.writeFileSync(path.join(chg, 'proposal.md'), 'p\n');
  fs.writeFileSync(path.join(chg, 'specs/core/spec.md'), '#### Scenario: SCEN-1 ok\n- **WHEN** a\n- **THEN** b\n');
  fs.writeFileSync(path.join(chg, 'tasks.md'), '- [ ] 1.1 T-01 impl\n  - Write scope: src/a.mjs\n  - Verify with: node --test test/a.test.mjs\n  - Scenarios: SCEN-1\n');
  git(root, 'add', '.gitignore', 'package-lock.json', 'openspec');
  git(root, 'commit', '-qm', 'add ignore and contract');

  const prepInt = runNode(PIPELINE_RUN, root, ['prepare-integration', 'openspec/changes/c1', '--hydrate', '--json']);
  assert.equal(prepInt.status, 0, prepInt.stdout + prepInt.stderr);
  const prepData = JSON.parse(prepInt.stdout);
  t.after(() => fs.rmSync(prepData.worktree, { recursive: true, force: true }));
  assert.equal(prepData.branch, 'integration/c1');
  assert.equal(prepData.hydration?.tool, 'symlink');
  assert.equal(prepData.hydration?.excludedInGitInfo, true);
  assert.equal(git(prepData.worktree, 'status', '--porcelain=v1', '--untracked-files=all'), '');

  // Idempotent second call reuses existing worktree
  const prepInt2 = runNode(PIPELINE_RUN, root, ['prepare-integration', 'openspec/changes/c1', '--json']);
  assert.equal(prepInt2.status, 0, prepInt2.stderr);
  assert.equal(JSON.parse(prepInt2.stdout).worktree, prepData.worktree);

  // 3. record-review enforces 1+1 budget on final while permitting HUMAN_ACCEPT
  const sha = git(root, 'rev-parse', 'HEAD');
  const r1 = recordReview({ cwd: root, mode: 'final', verdict: 'BLOCKED', reviewer: 'anchasi-1', sha, changeDir: chg, reason: 'b1' });
  assert.equal(r1.blockedRounds, 1);
  assert.equal(r1.budgetExhausted, false);
  const r2 = recordReview({ cwd: root, mode: 'final', verdict: 'BLOCKED', reviewer: 'anchasi-1', sha, changeDir: chg, reason: 'b2' });
  assert.equal(r2.blockedRounds, 2);
  assert.equal(r2.budgetExhausted, true);
  assert.throws(
    () => recordReview({ cwd: root, mode: 'final', verdict: 'PASS', reviewer: 'anchasi-1', sha, changeDir: chg }),
    /1\+1 budget \(max 2 rounds\) is exhausted/,
  );
  const ha = recordReview({ cwd: root, mode: 'final', verdict: 'HUMAN_ACCEPT', reviewer: 'human', sha, changeDir: chg, reason: 'accepted' });
  assert.equal(ha.verdict, 'HUMAN_ACCEPT');
});

test('freeze-check rejects low-ROI maxWidth=3 DAGs, blocks severe entropy unless decided, flags oversized tasks and missing baseline-facts', (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fc-harden-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  // 1. 1->3->1->1 (L -> L|L|L -> L -> M): maxWidth=3, weightedSpeedup=1.56 < 1.6 -> handoff!
  const chg1 = path.join(base, 'roi-low/openspec/changes/c1');
  fs.mkdirSync(path.join(chg1, 'specs/cap1'), { recursive: true });
  fs.writeFileSync(path.join(chg1, '.openspec.yaml'), 'schema: paseo-pipeline\n');
  fs.writeFileSync(path.join(chg1, 'proposal.md'), '## What Changes\n- change a\n');
  fs.writeFileSync(path.join(chg1, 'specs/cap1/spec.md'), '#### Scenario: SCEN-A-01 ok\n- **WHEN** a\n- **THEN** b\n');
  fs.writeFileSync(path.join(chg1, 'tasks.md'), [
    '- [ ] 1.1 T-01 db\n  - Write scope: src/db.js, test/t1.test.mjs\n  - Entry: src/db.js\n  - Verify with: node --test test/t1.test.mjs\n  - Est: L\n  - Scenarios: SCEN-A-01',
    '- [ ] 2.1 T-02 api1\n  - Depends on: T-01\n  - Write scope: src/a1.js, test/t2.test.mjs\n  - Entry: src/a1.js\n  - Verify with: node --test test/t2.test.mjs\n  - Est: L\n  - Scenarios: SCEN-A-01',
    '- [ ] 2.2 T-03 api2\n  - Depends on: T-01\n  - Write scope: src/a2.js, test/t3.test.mjs\n  - Entry: src/a2.js\n  - Verify with: node --test test/t3.test.mjs\n  - Est: L\n  - Scenarios: SCEN-A-01',
    '- [ ] 2.3 T-04 api3\n  - Depends on: T-01\n  - Write scope: src/a3.js, test/t4.test.mjs\n  - Entry: src/a3.js\n  - Verify with: node --test test/t4.test.mjs\n  - Est: L\n  - Scenarios: SCEN-A-01',
    '- [ ] 3.1 T-05 ui\n  - Depends on: T-02, T-03, T-04\n  - Write scope: src/ui.js, test/t5.test.mjs\n  - Entry: src/ui.js\n  - Verify with: node --test test/t5.test.mjs\n  - Est: L\n  - Scenarios: SCEN-A-01',
    '- [ ] 4.1 T-06 e2e\n  - Depends on: T-05\n  - Write scope: test/e2e.test.mjs\n  - Entry: test/e2e.test.mjs\n  - Verify with: node --test test/e2e.test.mjs\n  - Est: M\n  - Scenarios: SCEN-A-01',
  ].join('\n'));
  fs.writeFileSync(path.join(chg1, 'acceptance.md'), '| Scenario | Entry | Tasks | Verify | Required | Result | Evidence |\n| --- | --- | --- | --- | --- | --- | --- |\n| SCEN-A-01 | src/db.js | T-01,T-02,T-03,T-04,T-05,T-06 | node --test test/t1.test.mjs | yes | PENDING | pending |\n');
  const rLowRoi = runNode(FREEZE_CHECK, base, [chg1, '--structural', '--json']);
  assert.equal(rLowRoi.status, 0, rLowRoi.stderr + rLowRoi.stdout);
  const jLowRoi = JSON.parse(rLowRoi.stdout);
  assert.equal(jLowRoi.maxWidth, 3);
  assert.ok(jLowRoi.weightedSpeedup < 1.6, `expected <1.6, got ${jLowRoi.weightedSpeedup}`);
  assert.equal(jLowRoi.route, 'handoff');
  assert.ok(jLowRoi.advisories.some((a) => a.startsWith('ADVISORY_LOW_ROI_HANDOFF:')));

  // 2. Severe entropy (4 capabilities) + 11 scenarios on 1 task + missing baseline-facts.md
  const chg2 = path.join(base, 'entropy/openspec/changes/c2');
  for (const cap of ['c1', 'c2', 'c3', 'c4']) fs.mkdirSync(path.join(chg2, 'specs', cap), { recursive: true });
  fs.writeFileSync(path.join(chg2, '.openspec.yaml'), 'schema: paseo-pipeline\n');
  fs.writeFileSync(path.join(chg2, 'proposal.md'), '## What Changes\n- item 1\n');
  const scenIds = [];
  for (let i = 1; i <= 11; i += 1) scenIds.push(`SCEN-BIG-${String(i).padStart(2, '0')}`);
  fs.writeFileSync(path.join(chg2, 'specs/c1/spec.md'), scenIds.map((id) => `#### Scenario: ${id} ok\n- **WHEN** a\n- **THEN** b`).join('\n'));
  for (const cap of ['c2', 'c3', 'c4']) {
    const sid = `SCEN-${cap.toUpperCase()}-01`;
    scenIds.push(sid);
    fs.writeFileSync(path.join(chg2, `specs/${cap}/spec.md`), `#### Scenario: ${sid} ok\n- **WHEN** a\n- **THEN** b\n`);
  }
  fs.writeFileSync(path.join(chg2, 'tasks.md'), [
    `- [ ] 1.1 T-01 big\n  - Write scope: src/b1.js, test/b1.test.mjs\n  - Entry: src/b1.js\n  - Verify with: node --test test/b1.test.mjs\n  - Scenarios: ${scenIds.slice(0, 11).join(', ')}`,
    `- [ ] 1.2 T-02 c2\n  - Write scope: src/b2.js, test/b2.test.mjs\n  - Entry: src/b2.js\n  - Verify with: node --test test/b2.test.mjs\n  - Scenarios: ${scenIds[11]}`,
    `- [ ] 1.3 T-03 c3\n  - Write scope: src/b3.js, test/b3.test.mjs\n  - Entry: src/b3.js\n  - Verify with: node --test test/b3.test.mjs\n  - Scenarios: ${scenIds[12]}`,
    `- [ ] 1.4 T-04 c4\n  - Write scope: src/b4.js, test/b4.test.mjs\n  - Entry: src/b4.js\n  - Verify with: node --test test/b4.test.mjs\n  - Scenarios: ${scenIds[13]}`,
  ].join('\n'));
  const rows = scenIds.map((id, i) => `| ${id} | src/b${i < 11 ? 1 : i - 9}.js | T-0${i < 11 ? 1 : i - 9} | node --test test/b${i < 11 ? 1 : i - 9}.test.mjs | yes | PENDING | pending |`).join('\n');
  fs.writeFileSync(path.join(chg2, 'acceptance.md'), `| Scenario | Entry | Tasks | Verify | Required | Result | Evidence |\n| --- | --- | --- | --- | --- | --- | --- |\n${rows}\n`);

  const rBlocked = runNode(FREEZE_CHECK, base, [chg2, '--structural', '--json']);
  assert.equal(rBlocked.status, 1, rBlocked.stdout);
  const jBlocked = JSON.parse(rBlocked.stdout);
  assert.equal(jBlocked.route, null);
  assert.ok(jBlocked.blocking.some((b) => b.startsWith('UNDECIDED_HARD_DECISION ENTROPY_SPLIT:')));
  assert.ok(jBlocked.advisories.some((a) => a.startsWith('ADVISORY_OVERSIZED_TASK T-01:')));

  // Adding explicit Decided: override unblocks, routes pipeline, and warns missing baseline-facts.md
  fs.writeFileSync(path.join(chg2, 'proposal.md'), '## What Changes\n- item 1\n\n## OPEN-DECISION\n- **OD-1**: entropy split — Decided: keep single package, 2026-12-04\n');
  const rOverride = runNode(FREEZE_CHECK, base, [chg2, '--structural', '--json']);
  assert.equal(rOverride.status, 0, rOverride.stderr + rOverride.stdout);
  const jOverride = JSON.parse(rOverride.stdout);
  assert.equal(jOverride.route, 'pipeline');
  assert.ok(jOverride.advisories.some((a) => a.startsWith('ADVISORY_MISSING_BASELINE_FACTS:')));

  fs.writeFileSync(path.join(chg2, 'baseline-facts.md'), '# Baseline Facts\n');
  const rWithFacts = runNode(FREEZE_CHECK, base, [chg2, '--structural', '--json']);
  assert.equal(rWithFacts.status, 0, rWithFacts.stderr + rWithFacts.stdout);
  assert.ok(!JSON.parse(rWithFacts.stdout).advisories.some((a) => a.startsWith('ADVISORY_MISSING_BASELINE_FACTS:')));
});

test('acceptance-run deduplicates identical Verify commands and passes acceptance check', (t) => {
  const root = makeRepo(t);
  const extDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-dedupe-'));
  t.after(() => fs.rmSync(extDir, { recursive: true, force: true }));
  const countFile = path.join(extDir, 'exec-count.log');
  fs.writeFileSync(path.join(root, 'test/count.test.mjs'), `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(countFile)}, '1\\n');\n`);

  const chg = path.join(root, 'openspec/changes/demo');
  fs.mkdirSync(chg, { recursive: true });
  fs.writeFileSync(path.join(chg, 'tasks.md'), 'fixture\n');
  const rows = [1, 2, 3, 4, 5].map((i) => `| SCEN-${i} | CLI | T-01 | node test/count.test.mjs | yes | PENDING | pending |`).join('\n');
  fs.writeFileSync(path.join(chg, 'acceptance.md'), `| Scenario | Entry | Tasks | Verify | Required | Result | Evidence |\n| --- | --- | --- | --- | --- | --- | --- |\n${rows}\n`);
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'add acceptance fixture');
  git(root, 'checkout', '-qb', 'integration/demo');
  const sha = git(root, 'rev-parse', 'HEAD');

  const evidence = path.join(extDir, 'ev.json');
  const runRes = runNode(PIPELINE_RUN, root, ['acceptance', 'run', chg, '--evidence', evidence, '--source', sha, '--execute']);
  assert.equal(runRes.status, 0, runRes.stdout + runRes.stderr);
  assert.match(runRes.stdout, /1 unique command\(s\) for 5 row\(s\)/);

  const lines = fs.readFileSync(countFile, 'utf8').trim().split('\n').filter(Boolean);
  assert.equal(lines.length, 1, 'identical Verify command must execute only once');
  const record = JSON.parse(fs.readFileSync(evidence, 'utf8'));
  assert.equal(record.uniqueCommandsExecuted, 1);
  assert.equal(record.rows.length, 5);
  assert.equal(record.rows[4].dedupedFromLine, 3);

  const checkRes = runNode(PIPELINE_RUN, root, ['acceptance', 'check', chg, '--evidence', evidence]);
  assert.equal(checkRes.status, 0, checkRes.stdout + checkRes.stderr);
});

test('brief.mjs supports 14KB JIT scenarios with truncation notice and recommendedWorkerRole routes non-risk M tasks to gongbu', (t) => {
  const root = makeRepo(t);
  const chg = path.join(root, 'openspec/changes/c1');
  fs.mkdirSync(path.join(chg, 'specs/core'), { recursive: true });
  const pad = 'x'.repeat(1200);
  const scens = Array.from({ length: 14 }, (_, i) => {
    const id = `SCEN-JIT-${String(i + 1).padStart(2, '0')}`;
    return `#### Scenario: ${id} detail\n- **WHEN** ${pad}\n- **THEN** ok`;
  });
  fs.writeFileSync(path.join(chg, 'specs/core/spec.md'), scens.join('\n'));
  const ids = Array.from({ length: 14 }, (_, i) => `SCEN-JIT-${String(i + 1).padStart(2, '0')}`);
  fs.writeFileSync(path.join(chg, 'tasks.md'), `- [ ] 1.1 T-01 big\n  - Write scope: src/a.mjs\n  - Verify with: node --test test/a.test.mjs\n  - Scenarios: ${ids.join(', ')}\n`);
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'jit contract');

  const res = runNode(BRIEF, root, ['worker', '--change', 'c1', '--repo', root, '--task', 'T-01', '--base', 'HEAD', '--json']);
  assert.equal(res.status, 0, res.stderr + res.stdout);
  const { prompt } = JSON.parse(res.stdout);
  assert.match(prompt, /SCEN-JIT-06/, 'scenarios >4KB must still inline under 14KB budget');
  assert.match(prompt, /\[JIT truncated — read omitted claimed scenarios directly from specs\/: .*SCEN-JIT-14/);
  assert.match(prompt, /never call `create_agent`|Do not spawn child agents/);

  assert.equal(recommendedWorkerRole({ est: 'M', scope: ['src/a.ts'], riskSurface: ['error-handling'] }), 'gongbu');
  assert.equal(recommendedWorkerRole({ est: 'M', scope: ['src/ui/View.tsx'], riskSurface: ['error-handling'] }), 'jiangzuo');
  assert.equal(recommendedWorkerRole({ est: 'M', scope: ['src/ui/View.tsx'], riskSurface: ['auth'] }), 'gaogong');
  assert.equal(recommendedWorkerRole({ est: 'L', scope: ['src/a.ts'], riskSurface: [] }), 'gaogong');
});
