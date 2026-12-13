// Regression suite for Wave A (P0 chain fixes, single-source hook/scope/ledger convergence, docs/freeze parity).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  isPathWithinScopes, encodePaseoDir, sleepMsSync,
} from '../lib/hook-core.mjs';
import { isFileWithinScopes } from '../lib/tasks.mjs';
import { recordReview, findReviewSignoff } from '../lib/review-record.mjs';
import { runExecute } from '../lib/executor.mjs';
import { runFanout } from '../lib/fanout.mjs';
import { gitDirOf, commonGitDir } from '../lib/git.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PIPELINE_DIR = path.resolve(HERE, '..');
const PIPELINE_RUN = path.join(PIPELINE_DIR, 'pipeline-run.mjs');
const BRIEF = path.join(PIPELINE_DIR, 'brief.mjs');
const TIER2_VERIFY = path.join(PIPELINE_DIR, 'tier2-verify.mjs');
const FREEZE_CHECK = path.join(PIPELINE_DIR, 'freeze-check.mjs');
const MERGE_TASK = path.join(PIPELINE_DIR, 'merge-task.mjs');
const ACCEPTANCE = path.join(PIPELINE_DIR, 'acceptance-run.mjs');
const REMINDER_HOOK = path.join(PIPELINE_DIR, 'hooks', 'tier-reminder-hook.mjs');
const TOOL_GUARD_HOOK = path.join(PIPELINE_DIR, 'hooks', 'tool-guard-hook.mjs');

const WORKER_UUID = 'aaaaaaaa-1111-4111-8111-111111111111';
const HANLIN_UUID = 'bbbbbbbb-2222-4222-8222-222222222222';

function sh(cwd, ...args) {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'wave-a-test',
      GIT_AUTHOR_EMAIL: 'wavea@test.local',
      GIT_COMMITTER_NAME: 'wave-a-test',
      GIT_COMMITTER_EMAIL: 'wavea@test.local',
    },
  });
  if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  return (res.stdout || '').trim();
}

function initRepo(t, files = {}) {
  const baseTmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-wavea-')));
  t.after(() => fs.rmSync(baseTmp, { recursive: true, force: true }));
  const repo = path.join(baseTmp, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  sh(repo, 'init', '-q', '-b', 'main');
  sh(repo, 'config', 'user.email', 'wavea@test.local');
  sh(repo, 'config', 'user.name', 'wave-a-test');
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(repo, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  if (!files['README.md']) fs.writeFileSync(path.join(repo, 'README.md'), '# test\n');
  sh(repo, 'add', '-A');
  sh(repo, 'commit', '-qm', 'seed');
  return { baseTmp, repo, env: { ...process.env, PIPELINE_TELEMETRY: 'off' } };
}

function runNode(scriptPath, args, cwd, env = {}) {
  const res = spawnSync(process.execPath, [scriptPath, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, PIPELINE_TELEMETRY: 'off', ...env },
  });
  return { ...res, out: `${res.stdout || ''}\n${res.stderr || ''}` };
}

function runHook(hookScript, payload, env = {}) {
  const res = spawnSync(process.execPath, [hookScript], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, PIPELINE_TELEMETRY: 'off', ...env },
  });
  assert.equal(res.status, 0, res.stderr);
  return res.stdout.trim() ? JSON.parse(res.stdout) : null;
}

function makePaseoHome(t, extraProfiles = []) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-home-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, 'projects'), { recursive: true });
  const profiles = [
    { id: 'agent_profile_gongbu', name: '工部', provider: 'antigravity', model: 'gemini-3-flash', modeId: 'full-access' },
    { id: 'agent_profile_anchasi', name: '按察司', provider: 'codex', model: 'gpt-5', modeId: 'read-only' },
    { id: 'agent_profile_chanpin', name: '产研', provider: 'antigravity', model: 'gemini-3-pro', modeId: 'plan' },
    ...extraProfiles,
  ];
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ daemon: { agentProfiles: profiles } }));
  return home;
}

test('1. hook-core: isPathWithinScopes matches tasks.mjs semantics and sleepMsSync delays cleanly', () => {
  const scopes = ['src/core', 'skills/*/lib/*.mjs', './test/unit/a.test.mjs'];
  for (const [rel, expected] of [
    ['src/core', true],
    ['src/core/index.mjs', true],
    ['./src/core/sub/file.mjs', true],
    ['src/core-extra/file.mjs', false],
    ['skills/paseo-pipeline/lib/paths.mjs', true],
    ['skills/paseo-pipeline/hooks/a.mjs', false],
    ['test/unit/a.test.mjs', true],
    ['../escape.mjs', false],
    ['/abs/path.mjs', false],
    ['', false],
  ]) {
    assert.equal(isPathWithinScopes(rel, scopes), expected, `hook-core scope check for ${rel}`);
    assert.equal(isFileWithinScopes(rel, scopes), expected, `tasks.mjs delegation check for ${rel}`);
  }
  const t0 = Date.now();
  sleepMsSync(25);
  assert.ok(Date.now() - t0 >= 15, 'sleepMsSync should wait ~25ms');
});

test('2. brief.mjs: reads repo-root and gitDir handoff-progress.md (newest non-empty wins) and avoids duplicate stderr', (t) => {
  const { repo, env } = initRepo(t, {
    'src/app.mjs': 'export const ok = 1;\n',
    'test/app.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; test("SCEN-BR-01 ok", () => assert.equal(1, 1));\n',
    'openspec/changes/c1/.openspec.yaml': 'schema: paseo-tier2\n',
    'openspec/changes/c1/specs/core/spec.md': '### Requirement: R\nSHALL ok.\n#### Scenario: SCEN-BR-01\n- WHEN x THEN y\n',
    'openspec/changes/c1/tasks.md': '- [ ] 1.1 T-01 App change\n  - Write scope: src/app.mjs, test/app.test.mjs\n  - Entry: CLI `node src/app.mjs`\n  - Verify with: node --test test/app.test.mjs\n  - Scenarios: SCEN-BR-01\n',
    'openspec/changes/c1/proposal.md': '## Why\nneeded\n## What Changes\nx\n',
    'openspec/changes/c1/acceptance.md': '| Scenario | Entry | Tasks | Verify | Required | Result | Evidence |\n|---|---|---|---|---|---|---|\n| SCEN-BR-01 | CLI | T-01 | node --test test/app.test.mjs | yes | PENDING | pending |\n',
  });
  const gd = gitDirOf(repo);
  const gitProgress = path.join(gd, 'handoff-progress.md');
  const rootProgress = path.join(repo, 'handoff-progress.md');

  fs.writeFileSync(gitProgress, 'OLD_GIT_PROGRESS_LINE\n');
  fs.writeFileSync(rootProgress, 'NEW_ROOT_PROGRESS_LINE\n');
  const nowSec = Date.now() / 1000;
  fs.utimesSync(gitProgress, nowSec - 60, nowSec - 60);
  fs.utimesSync(rootProgress, nowSec, nowSec);

  const r1 = runNode(BRIEF, ['tier2', '--change', 'c1', '--repo', repo, '--task', 'T-01', '--json'], repo, env);
  assert.equal(r1.status, 0, r1.out);
  assert.match(JSON.parse(r1.stdout).prompt, /NEW_ROOT_PROGRESS_LINE/);
  assert.doesNotMatch(JSON.parse(r1.stdout).prompt, /OLD_GIT_PROGRESS_LINE/);

  fs.writeFileSync(gitProgress, 'NEWER_GIT_PROGRESS_LINE\n');
  fs.utimesSync(gitProgress, nowSec + 60, nowSec + 60);
  const r2 = runNode(BRIEF, ['tier2', '--change', 'c1', '--repo', repo, '--task', 'T-01', '--json'], repo, env);
  assert.equal(r2.status, 0, r2.out);
  assert.match(JSON.parse(r2.stdout).prompt, /NEWER_GIT_PROGRESS_LINE/);

  // Unresolved placeholders emit stderr line once, never duplicated
  const badBase = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
  const r3 = runNode(BRIEF, ['worker', '--change', 'c1', '--repo', repo, '--task', 'T-01', '--base', badBase, '--json'], repo, env);
  assert.equal(r3.status, 1);
  const matches = r3.stderr.match(/\[brief\] unresolved placeholders:/g) || [];
  assert.equal(matches.length, 1, `expected single unresolved placeholder stderr line, got:\n${r3.stderr}`);
});

test('3. executor: fanout/light receives full 3-layer brief and FINAL repair scopes integration paseo-task-guard.json', async (t) => {
  const { baseTmp, repo, env } = initRepo(t, {
    'src/a.mjs': 'export const a = () => 1;\n',
    'src/b.mjs': 'export const b = () => 2;\n',
    'test/a.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; import { a } from "../src/a.mjs"; test("SCEN-EX-01 a", () => assert.equal(a(), 1));\n',
    'test/b.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; import { b } from "../src/b.mjs"; test("SCEN-EX-02 b", () => assert.equal(b(), 2));\n',
  });

  // Part A: runFanout compiles 3-layer brief instead of minimal fallback
  const manifest = path.join(baseTmp, 'fanout.json');
  fs.writeFileSync(manifest, JSON.stringify({
    name: 'wavea-fanout-brief',
    base: 'main',
    slices: [
      { id: 'T-01', title: 'Update a', est: 'L', scope: ['src/a.mjs', 'test/a.test.mjs'], verify: 'node --test test/a.test.mjs' },
      { id: 'T-02', title: 'Update b', est: 'L', scope: ['src/b.mjs', 'test/b.test.mjs'], verify: 'node --test test/b.test.mjs' },
    ],
  }));
  const seenBriefs = [];
  const fanRes = await runFanout({
    manifest: JSON.parse(fs.readFileSync(manifest, 'utf8')),
    cwd: repo,
    driver: {
      defaultAgentId: WORKER_UUID,
      async runTask({ task, worktree, brief }) {
        seenBriefs.push({ id: task.id, brief });
        const target = task.id === 'T-01' ? 'src/a.mjs' : 'src/b.mjs';
        fs.writeFileSync(path.join(worktree, target), `// updated by ${task.id}\nexport const ${task.id === 'T-01' ? 'a' : 'b'} = () => ${task.id === 'T-01' ? '1' : '2'};\n`);
        sh(worktree, 'add', target);
        const cr = spawnSync('git', ['commit', '-qm', `feat(${task.id}): update`, '-m', 'Pipeline-Role: gongbu'], {
          cwd: worktree, encoding: 'utf8', env: { ...env, PASEO_AGENT_ID: WORKER_UUID },
        });
        assert.equal(cr.status, 0, cr.stderr || cr.stdout);
        return { ok: true, agentId: WORKER_UUID };
      },
    },
  });
  assert.equal(fanRes.ok, true, JSON.stringify(fanRes, null, 2));
  assert.equal(seenBriefs.length, 2);
  for (const item of seenBriefs) {
    assert.match(item.brief, /worker-check/, `${item.id} should receive compiled worker brief, got:\n${item.brief}`);
    assert.match(item.brief, /## Task Dispatch/, `${item.id} should include cache-first boundary`);
  }

  // Part B: FINAL repair writes paseo-task-guard.json during repair dispatch and removes it in finally
  const { baseTmp: fullTmp, repo: fullRepo } = initRepo(t, {
    'src/ok.mjs': 'export const ok = () => false;\n',
    'src/a2.mjs': 'export const a2 = () => 2;\n',
    'src/a3.mjs': 'export const a3 = () => 3;\n',
    'src/sink.mjs': 'export const sink = () => 4;\n',
    'test/ok.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; import { ok } from "../src/ok.mjs"; test("SCEN-FIN-01 ok", () => assert.equal(ok(), true));\n',
    'test/a2.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; import { a2 } from "../src/a2.mjs"; test("a2", () => assert.equal(a2(), 2));\n',
    'test/a3.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; import { a3 } from "../src/a3.mjs"; test("a3", () => assert.equal(a3(), 3));\n',
    'test/sink.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; import { sink } from "../src/sink.mjs"; test("sink", () => assert.equal(sink(), 4));\n',
  });
  const fakeBin = path.join(fullTmp, 'fake-bin');
  fs.mkdirSync(fakeBin, { recursive: true });
  const fakeAgents = JSON.stringify([
    { id: WORKER_UUID, shortId: WORKER_UUID.slice(0, 7), provider: 'antigravity/gemini-3-flash' },
    { id: HANLIN_UUID, shortId: HANLIN_UUID.slice(0, 7), name: '[Pipeline] hanlin R0', provider: 'claude/cc' },
  ]);
  const fakeExe = path.join(fakeBin, 'paseo');
  fs.writeFileSync(fakeExe, `#!/bin/sh\nif [ "$1" = inspect ]; then printf '{"Id":"%s","Provider":"claude","Model":"cc"}' "$2"; else printf '%s' '${fakeAgents}'; fi\nprintf '\\n'\n`);
  fs.chmodSync(fakeExe, 0o755);
  const origPath = process.env.PATH;
  process.env.PATH = `${fakeBin}:${origPath}`;
  t.after(() => { process.env.PATH = origPath; });

  const fChg = path.join(fullRepo, 'openspec', 'changes', 'fin');
  fs.mkdirSync(path.join(fChg, 'specs', 'core'), { recursive: true });
  fs.writeFileSync(path.join(fChg, '.openspec.yaml'), 'schema: paseo-pipeline\n');
  fs.writeFileSync(path.join(fChg, 'baseline-facts.md'), '## Verified Code Facts\n- src/ok.mjs:1 ok\n');
  fs.writeFileSync(path.join(fChg, 'proposal.md'), '## Why\nfin\n\n## What Changes\n- Update ok, a2, a3, sink.\n\n## Capabilities\n- `core`\n\n## Impact\n- src/\n');
  fs.writeFileSync(path.join(fChg, 'specs', 'core', 'spec.md'), '## Purpose\nProvides core final guard testing behavior.\n\n## ADDED Requirements\n### Requirement: R\nThe system SHALL run.\n#### Scenario: SCEN-FIN-01\n- WHEN ok runs\n- THEN true\n');
  fs.writeFileSync(path.join(fChg, 'tasks.md'), [
    '- [ ] 1.1 T-01 Core ok',
    '  - Write scope: src/ok.mjs, test/ok.test.mjs',
    '  - Entry: src/ok.mjs#ok',
    '  - Review: mechanical',
    '  - Verify with: `node --test test/ok.test.mjs`',
    '  - Scenarios: SCEN-FIN-01',
    '- [ ] 1.2 T-02 Module a2',
    '  - Write scope: src/a2.mjs, test/a2.test.mjs',
    '  - Review: mechanical',
    '  - Verify with: `node --test test/a2.test.mjs`',
    '- [ ] 1.3 T-03 Module a3',
    '  - Write scope: src/a3.mjs, test/a3.test.mjs',
    '  - Review: mechanical',
    '  - Verify with: `node --test test/a3.test.mjs`',
    '- [ ] 2.1 T-04 Sink',
    '  - Depends on: T-01, T-02, T-03',
    '  - Write scope: src/sink.mjs, test/sink.test.mjs',
    '  - Review: mechanical',
    '  - Verify with: `node --test test/sink.test.mjs`',
  ].join('\n'));
  fs.writeFileSync(path.join(fChg, 'acceptance.md'), '| Scenario | Entry | Tasks | Verify | Required | Result | Evidence |\n|---|---|---|---|---|---|---|\n| SCEN-FIN-01 | src/ok.mjs#ok | T-01 | node --test test/ok.test.mjs | yes | PENDING | pending |\n');
  sh(fullRepo, 'add', '.');
  sh(fullRepo, 'commit', '-qm', 'fin contract');
  const r0Sha = sh(fullRepo, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(fChg, 'review.md'), `R0: pass(${HANLIN_UUID}@${r0Sha})\n`);
  sh(fullRepo, 'add', 'openspec/changes/fin/review.md');
  sh(fullRepo, 'commit', '-qm', 'R0 signoff');

  let observedGuardDuringRepair = null;
  let reviewRound = 0;
  let lastAgentKind = null;
  let repairIntWt = null;
  const fullOut = await runExecute({
    changeDir: fChg,
    mode: 'full',
    base: 'main',
    autoFinal: true,
    driver: {
      defaultAgentId: WORKER_UUID,
      async runTask({ task, worktree }) {
        const fileMap = { 'T-01': 'src/ok.mjs', 'T-02': 'src/a2.mjs', 'T-03': 'src/a3.mjs', 'T-04': 'src/sink.mjs' };
        const target = fileMap[task.id];
        if (task.id === 'T-01') fs.writeFileSync(path.join(worktree, target), 'export const ok = () => true;\n');
        else fs.appendFileSync(path.join(worktree, target), `\nexport const touched_${task.id.replace('-', '_')} = true;\n`);
        sh(worktree, 'add', target);
        spawnSync('git', ['commit', '-qm', `feat(${task.id}): ok\n\nPipeline-Role: gongbu`], {
          cwd: worktree, encoding: 'utf8', env: { ...env, PASEO_AGENT_ID: WORKER_UUID },
        });
        return { ok: true, agentId: WORKER_UUID };
      },
      async ensureWorkspace(dir) {
        repairIntWt = dir;
        return { ok: true, workspaceId: 'ws_fin' };
      },
      async dispatchAgent({ role, cwd }) {
        if (role === 'anchasi') {
          reviewRound += 1;
          lastAgentKind = `review-${reviewRound}`;
          return { ok: true, agentId: 'rev-1' };
        }
        lastAgentKind = 'repair';
        const gDir = gitDirOf(cwd);
        try {
          observedGuardDuringRepair = JSON.parse(fs.readFileSync(path.join(gDir, 'paseo-task-guard.json'), 'utf8'));
        } catch {
          observedGuardDuringRepair = null;
        }
        fs.writeFileSync(path.join(cwd, 'src/ok.mjs'), '// repaired\nexport const ok = () => true;\n');
        sh(cwd, 'add', 'src/ok.mjs');
        spawnSync('git', ['commit', '-qm', 'fix: final repair\n\nPipeline-Role: gaogong'], {
          cwd, encoding: 'utf8', env: { ...env, PASEO_AGENT_ID: WORKER_UUID },
        });
        return { ok: true, agentId: 'gg-1' };
      },
      async waitAgent() { return { ok: true }; },
      getAgentLogs() {
        return lastAgentKind === 'review-1'
          ? { lastText: 'BLOCKED: missing comment' }
          : { lastText: 'PASS' };
      },
    },
  });
  assert.equal(fullOut.ok, true, JSON.stringify(fullOut, null, 2));
  assert.ok(observedGuardDuringRepair, 'paseo-task-guard.json must exist during FINAL gaogong repair');
  assert.equal(observedGuardDuringRepair.change, 'fin');
  assert.deepEqual(observedGuardDuringRepair.scopes, ['src/ok.mjs', 'test/ok.test.mjs', 'src/a2.mjs', 'test/a2.test.mjs', 'src/a3.mjs', 'test/a3.test.mjs', 'src/sink.mjs', 'test/sink.test.mjs']);
  assert.equal(fs.existsSync(path.join(gitDirOf(repairIntWt), 'paseo-task-guard.json')), false, 'paseo-task-guard.json must be cleaned up after FINAL repair');
});

test('4. tier2-verify: computeContractDigest invalidates cached receipt when specs/**/spec.md changes', (t) => {
  const { baseTmp, repo, env } = initRepo(t, {
    'src/m.mjs': 'export const m = () => 1;\n',
    'test/m.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; import { m } from "../src/m.mjs"; test("SCEN-TV-01 m", () => assert.equal(m(), 1));\n',
  });
  const wt = path.join(baseTmp, 'wt');
  sh(repo, 'worktree', 'add', '-q', '-b', 'feat/tv-digest', wt, 'HEAD');
  fs.mkdirSync(path.join(wt, 'openspec/changes/c1/specs/core'), { recursive: true });
  fs.writeFileSync(path.join(wt, 'openspec/changes/c1/.openspec.yaml'), 'schema: paseo-tier2\n');
  fs.writeFileSync(path.join(wt, 'openspec/changes/c1/specs/core/spec.md'), '## Purpose\nProvides verifiable core behavior for contract digest testing.\n\n## ADDED Requirements\n### Requirement: R1\nSHALL one.\n#### Scenario: SCEN-TV-01\n- WHEN a THEN b\n');
  fs.writeFileSync(path.join(wt, 'openspec/changes/c1/tasks.md'), '- [x] 1.1 T-01 m\n  - Write scope: src/m.mjs, test/m.test.mjs\n  - Entry: CLI `node src/m.mjs`\n  - Verify with: node --test test/m.test.mjs\n  - Scenarios: SCEN-TV-01\n');
  sh(wt, 'add', '-A');
  sh(wt, 'commit', '-qm', 'initial contract');

  const r1 = runNode(TIER2_VERIFY, ['main', '--change-dir', 'openspec/changes/c1', '--no-red-proof', '--no-mutate', '--json'], wt, env);
  assert.equal(r1.status, 0, r1.out);
  assert.equal(JSON.parse(r1.stdout).verifyCached, false);

  const r2 = runNode(TIER2_VERIFY, ['main', '--change-dir', 'openspec/changes/c1', '--no-red-proof', '--no-mutate', '--json'], wt, env);
  assert.equal(r2.status, 0, r2.out);
  assert.equal(JSON.parse(r2.stdout).verifyCached, true);

  fs.writeFileSync(path.join(wt, 'openspec/changes/c1/specs/core/spec.md'), '## Purpose\nProvides verifiable core behavior for contract digest testing.\n\n## ADDED Requirements\n### Requirement: R1\nSHALL two.\n#### Scenario: SCEN-TV-01\n- WHEN a THEN altered\n');
  sh(wt, 'add', '-A');
  sh(wt, 'commit', '-qm', 'update spec behavior');
  const tip2 = sh(wt, 'rev-parse', 'HEAD');
  const receiptPath = path.join(gitDirOf(wt), 'paseo-tier2-verify.json');
  const saved = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
  saved.tip = tip2;
  fs.writeFileSync(receiptPath, JSON.stringify(saved));

  const r3 = runNode(TIER2_VERIFY, ['main', '--change-dir', 'openspec/changes/c1', '--no-red-proof', '--no-mutate', '--json'], wt, env);
  assert.equal(r3.status, 0, r3.out);
  assert.equal(JSON.parse(r3.stdout).verifyCached, false, 'changing specs/**/spec.md must invalidate contractDigest even on tip match');
});

test('5. tier-reminder-hook: suppresses reminder on <paseo-message agent-notification> while keeping normal prompt reminders', (t) => {
  const { repo, env } = initRepo(t);
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rem-state-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

  const notifOut = runHook(REMINDER_HOOK, {
    prompt: '<paseo-message kind="agent-notification" source-agent-id="abc">\nfinished\n</paseo-message>',
    session_id: 's1',
    cwd: repo,
  }, { ...env, PIPELINE_TIER_GATE_STATE: stateDir });
  assert.equal(notifOut, null, 'paseo-message notification must receive zero injected text');

  const normalOut = runHook(REMINDER_HOOK, {
    prompt: 'implement foo feature cleanly',
    session_id: 's1',
    cwd: repo,
  }, { ...env, PIPELINE_TIER_GATE_STATE: stateDir });
  assert.ok(normalOut?.hookSpecificOutput?.additionalContext, 'normal implementation prompt keeps reminder');
});

test('6. review-record: commonGitDir convergence, sibling visibility, 1+1 budget enforcement, and git-ledger precedence', (t) => {
  const { baseTmp, repo } = initRepo(t, {
    'openspec/changes/c1/.openspec.yaml': 'schema: paseo-tier2\n',
    'openspec/changes/c1/review.md': '',
  });
  const wt1 = path.join(baseTmp, 'wt1');
  const wt2 = path.join(baseTmp, 'wt2');
  sh(repo, 'worktree', 'add', '-q', '-b', 'feat/rev-branch', wt1, 'HEAD');
  sh(repo, 'worktree', 'add', '-q', '--detach', wt2, 'HEAD');
  const tip = sh(wt1, 'rev-parse', 'HEAD');

  const b1 = recordReview({ cwd: wt1, mode: 'tier2', verdict: 'BLOCKED', reviewer: 'r1', sha: tip, changeDir: 'openspec/changes/c1', writeReviewMd: true, reason: 'issue 1' });
  assert.equal(b1.blockedRounds, 1);
  assert.ok(b1.targets.includes(path.join(commonGitDir(wt1), 'paseo-reviews.jsonl')));

  // Switch wt2 onto same branch SHA check or read via explicit SHA from sibling wt2 (via commonGitDir)
  const siblingRead = findReviewSignoff({ cwd: wt2, mode: 'tier2', sha: tip, changeDir: path.join(wt1, 'openspec/changes/c1') });
  assert.equal(siblingRead?.verdict, 'BLOCKED');

  const b2 = recordReview({ cwd: wt1, mode: 'tier2', verdict: 'BLOCKED', reviewer: 'r2', sha: tip, reason: 'issue 2' });
  assert.equal(b2.blockedRounds, 2);
  assert.equal(b2.budgetExhausted, true);

  assert.throws(
    () => recordReview({ cwd: wt1, mode: 'tier2', verdict: 'PASS', reviewer: 'r3', sha: tip }),
    /1\+1 budget.*exhausted/,
  );

  // Older untimestamped review.md BLOCKED must NOT shadow newer HUMAN_ACCEPT/PASS in paseo-reviews.jsonl
  const accept = recordReview({ cwd: wt1, mode: 'tier2', verdict: 'HUMAN_ACCEPT', sha: tip, changeDir: 'openspec/changes/c1', writeReviewMd: true, reason: 'accepted by user' });
  assert.equal(accept.verdict, 'HUMAN_ACCEPT');
  const resolved = findReviewSignoff({ cwd: wt1, mode: 'tier2', sha: tip, changeDir: path.join(wt1, 'openspec/changes/c1') });
  assert.equal(resolved?.verdict, 'HUMAN_ACCEPT');
});

test('7. tool-guard-hook: hanlin bash guard, readonly auto-workspaceId, short local readiness loop, and budget lock', (t) => {
  const { baseTmp, repo } = initRepo(t, {
    'src/a.js': 'export const a = 1;\n',
    'openspec/changes/c1/proposal.md': 'x\n',
  });
  const wt = path.join(baseTmp, 'wt-hanlin');
  sh(repo, 'worktree', 'add', '-q', '-b', 'feat/hanlin-guard', wt, 'HEAD');
  const paseoHome = makePaseoHome(t);
  const metaDir = path.join(paseoHome, 'agents', encodePaseoDir(wt));
  fs.mkdirSync(metaDir, { recursive: true });
  fs.writeFileSync(path.join(metaDir, `${HANLIN_UUID}.json`), JSON.stringify({
    agentId: HANLIN_UUID,
    title: '[Pipeline] hanlin c1',
    labels: { 'pipeline.role': 'hanlin', 'pipeline.change': 'c1' },
  }));

  const gateState = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-state-'));
  t.after(() => fs.rmSync(gateState, { recursive: true, force: true }));
  const hanlinEnv = { PASEO_HOME: paseoHome, PASEO_AGENT_ID: HANLIN_UUID, PIPELINE_TIER_GATE_STATE: gateState };
  for (const cmd of [
    'echo bad > src/a.js',
    'mv src/a.js /tmp/escaped.js',
    'cp README.md src/a.js',
    'git reset --hard HEAD',
  ]) {
    const out = runHook(TOOL_GUARD_HOOK, { tool_name: 'Bash', tool_input: { command: cmd }, cwd: wt }, hanlinEnv);
    assert.equal(out?.hookSpecificOutput?.permissionDecision, 'deny', `hanlin cmd must be denied: ${cmd}`);
    assert.match(out?.hookSpecificOutput?.permissionDecisionReason || '', /hanlin_outside_openspec|may only modify files under openspec/i);
  }
  const okHanlin = runHook(TOOL_GUARD_HOOK, {
    tool_name: 'Bash',
    tool_input: { command: 'echo "# note" > openspec/changes/c1/notes.md' },
    cwd: wt,
  }, hanlinEnv);
  assert.equal(okHanlin, null, 'hanlin write under openspec/ must be allowed');

  // Read-only anchasi auto-injects local workspaceId when available, and still allows without workspace when absent
  const roEnv = { PASEO_HOME: paseoHome, PIPELINE_TIER_GATE_STATE: gateState };
  const noWsAnchasi = runHook(TOOL_GUARD_HOOK, {
    tool_name: 'mcp__paseo__create_agent',
    tool_input: { provider: 'anchasi', title: '[Review] tier2 c1', initialPrompt: 'Review', labels: { 'pipeline.change': 'c1' } },
    cwd: wt,
  }, roEnv);
  assert.equal(noWsAnchasi?.hookSpecificOutput?.permissionDecision, 'allow');

  const noWsWriter = runHook(TOOL_GUARD_HOOK, {
    tool_name: 'mcp__paseo__create_agent',
    tool_input: { provider: 'gongbu', title: '[Pipeline] gongbu T-01', initialPrompt: 'Build', labels: { 'pipeline.change': 'c1' } },
    cwd: wt,
  }, roEnv);
  assert.equal(noWsWriter?.hookSpecificOutput?.permissionDecision, 'deny');

  fs.writeFileSync(path.join(paseoHome, 'projects', 'workspaces.json'), JSON.stringify([
    { workspaceId: 'ws_wt_auto', cwd: wt, updatedAt: '2026-12-13T10:00:00Z' },
  ]));
  const injectedAnchasi = runHook(TOOL_GUARD_HOOK, {
    tool_name: 'mcp__paseo__create_agent',
    tool_input: { provider: 'anchasi', title: '[Review] tier2 c1', initialPrompt: 'Review', labels: { 'pipeline.change': 'c1' } },
    cwd: wt,
  }, roEnv);
  assert.equal(injectedAnchasi?.hookSpecificOutput?.permissionDecision, 'allow');
  assert.equal(injectedAnchasi?.hookSpecificOutput?.updatedInput?.workspaceId, 'ws_wt_auto');

  // busy_wait_polling: allow short local readiness check while blocking sleep >= 15 & paseo polling
  assert.equal(runHook(TOOL_GUARD_HOOK, {
    tool_name: 'Bash',
    tool_input: { command: 'while ! curl -sf http://localhost:3000/health; do sleep 1; done' },
    cwd: repo,
  }, roEnv), null);
  for (const badCmd of ['sleep 20', 'while true; do paseo list; sleep 5; done', 'while true; do curl localhost; sleep 10; done']) {
    const blocked = runHook(TOOL_GUARD_HOOK, { tool_name: 'Bash', tool_input: { command: badCmd }, cwd: repo }, roEnv);
    assert.equal(blocked?.hookSpecificOutput?.permissionDecision, 'deny', `should block polling: ${badCmd}`);
  }

  // Review budget serialization & clean lock release (2 allowed, 3rd denied)
  for (let i = 1; i <= 2; i += 1) {
    const okRev = runHook(TOOL_GUARD_HOOK, {
      tool_name: 'mcp__paseo__create_agent',
      tool_input: { provider: 'anchasi', title: `[Review] FINAL c1 #${i}`, initialPrompt: 'Review', workspaceId: 'ws_wt_auto', labels: { 'pipeline.change': 'c1' } },
      cwd: wt,
    }, roEnv);
    assert.equal(okRev?.hookSpecificOutput?.permissionDecision, 'allow');
  }
  const thirdRev = runHook(TOOL_GUARD_HOOK, {
    tool_name: 'mcp__paseo__create_agent',
    tool_input: { provider: 'anchasi', title: '[Review] FINAL c1 #3', initialPrompt: 'Review', workspaceId: 'ws_wt_auto', labels: { 'pipeline.change': 'c1' } },
    cwd: wt,
  }, roEnv);
  assert.equal(thirdRev?.hookSpecificOutput?.permissionDecision, 'deny');
});

test('8. filterDirtyPorcelain & EMPTY_TEST_RUN: scratch tolerated across gates while real dirty files and 0-test runs fail', async (t) => {
  // Part A: acceptance-run & merge-task tolerate untracked handoff-progress.md while rejecting EMPTY_TEST_RUN
  const { baseTmp, repo, env } = initRepo(t, {
    'src/ok.mjs': 'export const ok = () => 1;\n',
    'test/ok.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; test("SCEN-E-01 ok", () => assert.equal(1, 1));\n',
    'test/empty.test.mjs': 'import { describe } from "node:test";\ndescribe("empty suite", () => {});\n',
    'openspec/changes/e1/.openspec.yaml': 'schema: paseo-pipeline\n',
    'openspec/changes/e1/proposal.md': '## Why\ne\n## What Changes\ne\n',
    'openspec/changes/e1/specs/core/spec.md': '### Requirement: R\nSHALL e.\n#### Scenario: SCEN-E-01\n- WHEN x THEN y\n',
    'openspec/changes/e1/tasks.md': '- [ ] 1.1 T-01 ok\n  - Write scope: src/ok.mjs, test/ok.test.mjs, test/empty.test.mjs\n  - Entry: CLI `node src/ok.mjs`\n  - Verify with: node --test test/empty.test.mjs\n  - Scenarios: SCEN-E-01\n',
    'openspec/changes/e1/acceptance.md': '| Scenario | Entry | Tasks | Verify | Required | Result | Evidence |\n|---|---|---|---|---|---|---|\n| SCEN-E-01 | CLI | T-01 | node --test test/empty.test.mjs | yes | PENDING | pending |\n',
    'openspec/changes/e1/review.md': 'R0: pass(rev@HEAD)\n',
  });
  const intWt = path.join(baseTmp, 'int');
  sh(repo, 'worktree', 'add', '-q', '-b', 'integration/e1', intWt, 'HEAD');
  fs.writeFileSync(path.join(intWt, 'handoff-progress.md'), 'untracked scratch ok\n');

  const intSha = sh(intWt, 'rev-parse', 'HEAD');
  const accEvidence = path.join(baseTmp, 'acc-empty.json');
  const accRes = runNode(ACCEPTANCE, ['run', path.join(intWt, 'openspec/changes/e1'), '--execute', '--source', intSha, '--evidence', accEvidence], intWt, env);
  assert.notEqual(accRes.status, 0, 'acceptance-run must fail on EMPTY_TEST_RUN');
  const accJson = JSON.parse(fs.readFileSync(accEvidence, 'utf8'));
  assert.equal(accJson.valid, false);
  assert.equal(accJson.rows[0].emptyTestRun, true);
  assert.equal(accJson.rows[0].result, 'FAIL');

  const taskWt = path.join(baseTmp, 'task-t01');
  sh(repo, 'worktree', 'add', '-q', '-b', 'task/e1/T-01', taskWt, 'integration/e1');
  fs.writeFileSync(path.join(taskWt, 'src/ok.mjs'), 'export const ok = () => 2;\n');
  sh(taskWt, 'add', 'src/ok.mjs');
  spawnSync('git', ['commit', '-qm', `feat(T-01): ok\n\nPipeline-Role: gongbu\nPipeline-Author: ${WORKER_UUID}`], {
    cwd: taskWt, encoding: 'utf8', env: { ...env, PASEO_AGENT_ID: WORKER_UUID },
  });
  const mergeRes = runNode(MERGE_TASK, ['task/e1/T-01', 'T-01'], intWt, env);
  assert.equal(mergeRes.status, 20, `merge-task must reject EMPTY_TEST_RUN even when scratch exists:\n${mergeRes.out}`);
  assert.match(mergeRes.out, /EMPTY_TEST_RUN/);

  // Part B: fanout tolerates untracked handoff-progress.md on integration/ and blocks real dirty files
  const { baseTmp: fanTmp, repo: fanRepo } = initRepo(t, {
    'src/f1.mjs': 'export const f1 = 1;\n',
    'src/f2.mjs': 'export const f2 = 2;\n',
    'test/f1.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; test("f1", () => assert.equal(1, 1));\n',
    'test/f2.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; test("f2", () => assert.equal(2, 2));\n',
  });
  const fanInt = path.join(fanTmp, 'fan-int');
  sh(fanRepo, 'worktree', 'add', '-q', '-b', 'integration/fscratch', fanInt, 'HEAD');
  fs.writeFileSync(path.join(fanInt, 'handoff-progress.md'), 'scratch\n');
  const fanManifest = path.join(fanTmp, 'fan.json');
  fs.writeFileSync(fanManifest, JSON.stringify({
    name: 'fscratch',
    base: 'main',
    slices: [
      { id: 'T-01', title: 'f1', est: 'L', scope: ['src/f1.mjs', 'test/f1.test.mjs'], verify: 'node --test test/f1.test.mjs' },
      { id: 'T-02', title: 'f2', est: 'L', scope: ['src/f2.mjs', 'test/f2.test.mjs'], verify: 'node --test test/f2.test.mjs' },
    ],
  }));
  const scratchDriver = {
    defaultAgentId: WORKER_UUID,
    async runTask({ task, worktree }) {
      const target = task.id === 'T-01' ? 'src/f1.mjs' : 'src/f2.mjs';
      fs.writeFileSync(path.join(worktree, target), `// clean\nexport const ${task.id === 'T-01' ? 'f1' : 'f2'} = ${task.id === 'T-01' ? '1' : '2'};\n`);
      sh(worktree, 'add', target);
      spawnSync('git', ['commit', '-qm', `feat(${task.id}): ok\n\nPipeline-Role: gongbu`], {
        cwd: worktree, encoding: 'utf8', env: { ...env, PASEO_AGENT_ID: WORKER_UUID },
      });
      return { ok: true, agentId: WORKER_UUID };
    },
  };
  const fanOk = await runFanout({ manifest: JSON.parse(fs.readFileSync(fanManifest, 'utf8')), cwd: fanRepo, driver: scratchDriver });
  assert.equal(fanOk.ok, true, JSON.stringify(fanOk, null, 2));

  fs.writeFileSync(path.join(fanInt, 'real-dirty.txt'), 'dirty\n');
  const dirtyBlocked = await runFanout({
    manifest: JSON.parse(fs.readFileSync(fanManifest, 'utf8')),
    cwd: fanRepo,
    driver: { async runTask() { throw new Error('must not dispatch on dirty integration'); } },
  });
  assert.equal(dirtyBlocked.ok, false);
  assert.equal(dirtyBlocked.stage, 'dirty_integration');
});

test('9. freeze-check: skip_specs: true passes specs stage & empty acceptance, and VERIFY_JUNK_LEG omits bash -c', (t) => {
  const { repo, env } = initRepo(t, {
    'scripts/test-smoke.sh': '#!/usr/bin/env bash\nexit 0\n',
    'openspec/changes/sk/.openspec.yaml': 'schema: paseo-pipeline\nskip_specs: true\n',
    'openspec/changes/sk/proposal.md': '## Why\npure refactor\n## What Changes\ntooling\n',
    'openspec/changes/sk/tasks.md': '- [ ] 1.1 T-01 Refactor helper\n  - Write scope: scripts/test-smoke.sh\n  - Entry: CLI `bash scripts/test-smoke.sh`\n  - Review: mechanical\n  - Verify with: bash scripts/test-smoke.sh\n',
    'openspec/changes/sk/acceptance.md': '| Scenario | Entry | Tasks | Verify | Required | Result | Evidence |\n|---|---|---|---|---|---|---|\n',
    'openspec/changes/sk/review.md': 'R0: pass(rev@HEAD)\n',
  });
  const chg = path.join(repo, 'openspec/changes/sk');
  const stageRes = runNode(FREEZE_CHECK, [chg, '--structural', '--stage', 'specs', '--json'], repo, env);
  assert.equal(stageRes.status, 0, stageRes.out);
  const stageJson = JSON.parse(stageRes.stdout);
  assert.equal(stageJson.blocking.length, 0);
  assert.ok(stageJson.advisories.some((a) => a.startsWith('ADVISORY_SKIP_SPECS')), JSON.stringify(stageJson.advisories));

  const fullRes = runNode(FREEZE_CHECK, [chg, '--structural', '--json'], repo, env);
  assert.equal(fullRes.status, 0, fullRes.out);

  // VERIFY_JUNK_LEG must never recommend `bash -c`
  fs.writeFileSync(path.join(chg, 'tasks.md'), '- [ ] 1.1 T-01 Bad verify\n  - Write scope: scripts/test-smoke.sh\n  - Entry: CLI `bash scripts/test-smoke.sh`\n  - Review: mechanical\n  - Verify with: node --test scripts/test-smoke.sh || exit 1\n');
  const junkRes = runNode(FREEZE_CHECK, [chg, '--structural', '--explain', '--json'], repo, env);
  assert.equal(junkRes.status, 1);
  assert.doesNotMatch(junkRes.stdout, /bash -c/);
});

test('10. pipeline-run: prepare-author writes repo-map.md and tier2-ship --no-mutate skips micro-mutation', (t) => {
  const { baseTmp, repo, env } = initRepo(t, {
    'src/auth.mjs': 'export const checkAuth = (tok) => tok === "ok";\n',
    'test/auth.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; import { checkAuth } from "../src/auth.mjs"; test("SCEN-AU-01 auth", () => assert.equal(checkAuth("ok"), true));\n',
  });
  const wt = path.join(baseTmp, 'wt-ship');
  sh(repo, 'worktree', 'add', '-q', '-b', 'feat/ship-nomutate', wt, 'HEAD');

  const prepRes = runNode(PIPELINE_RUN, ['prepare-author', 'openspec/changes/au', '--schema', 'paseo-tier2', '--scaffold', '--json'], wt, env);
  assert.equal(prepRes.status, 0, prepRes.out);
  const prepJson = JSON.parse(prepRes.stdout);
  assert.ok(fs.existsSync(path.join(wt, 'openspec/repo-map.md')), 'prepare-author must create openspec/repo-map.md');
  assert.equal(prepJson.repoMapPath, path.join(wt, 'openspec/repo-map.md'));

  fs.writeFileSync(path.join(wt, 'src/auth.mjs'), 'export const checkAuth = (tok) => Boolean(tok && tok === "ok");\n');
  fs.rmSync(path.join(wt, 'openspec/changes/au'), { recursive: true, force: true });
  sh(wt, 'add', '-A');
  sh(wt, 'commit', '-qm', 'fix(auth): stricter token check');
  const tip = sh(wt, 'rev-parse', 'HEAD');

  const rec = runNode(PIPELINE_RUN, ['record-review', '--mode', 'tier2', '--verdict', 'PASS', '--reviewer', 'rev-auth', '--sha', tip], wt, env);
  assert.equal(rec.status, 0, rec.out);

  const shipRes = runNode(PIPELINE_RUN, ['tier2-ship', 'main', '--verify', 'node --test test/auth.test.mjs', '--no-mutate', '--json'], wt, env);
  assert.equal(shipRes.status, 0, shipRes.out);
  const shipJson = JSON.parse(shipRes.stdout);
  assert.equal(shipJson.ok, true);
  assert.equal(shipJson.verify.oracle.mutation, null, '--no-mutate must disable auto micro-mutation');
});

test('11. B1: recordReview serializes concurrent ledger writes, enforces 1+1 before review.md, and fails closed on held lock', async (t) => {
  const { repo, env } = initRepo(t, {
    'openspec/changes/c1/.openspec.yaml': 'schema: paseo-tier2\n',
    'openspec/changes/c1/review.md': '',
  });
  const tip = sh(repo, 'rev-parse', 'HEAD');
  const ledgerDir = commonGitDir(repo);
  const lockPath = path.join(ledgerDir, 'paseo-reviews.lock');

  // Held non-stale lock must fail closed without touching paseo-reviews.jsonl or review.md
  fs.mkdirSync(lockPath, { recursive: true });
  assert.throws(
    () => recordReview({ cwd: repo, mode: 'tier2', verdict: 'BLOCKED', reviewer: 'r-lock', sha: tip, changeDir: 'openspec/changes/c1', writeReviewMd: true, reason: 'locked' }),
    /Could not acquire review ledger lock/,
  );
  assert.equal(fs.existsSync(path.join(ledgerDir, 'paseo-reviews.jsonl')), false);
  assert.equal(fs.readFileSync(path.join(repo, 'openspec/changes/c1/review.md'), 'utf8'), '');
  fs.rmSync(lockPath, { recursive: true, force: true });

  // Spawn 4 parallel child processes recording BLOCKED: exactly 2 succeed, 2 hit 1+1 budget, 0 lost records
  const modUrl = new URL('../lib/review-record.mjs', import.meta.url).href;
  const runChild = (idx) => new Promise((resolve) => {
    const child = spawn(process.execPath, [
      '--input-type=module', '-e',
      `import { recordReview } from ${JSON.stringify(modUrl)};
       recordReview({ cwd: ${JSON.stringify(repo)}, mode: 'tier2', verdict: 'BLOCKED', reviewer: 'r-' + ${idx}, sha: ${JSON.stringify(tip)}, changeDir: 'openspec/changes/c1', writeReviewMd: true, reason: 'b' + ${idx} });`,
    ], { env });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => resolve({ code, stderr }));
  });
  const outcomes = await Promise.all([1, 2, 3, 4].map(runChild));
  const okCount = outcomes.filter((o) => o.code === 0).length;
  const budgetErrCount = outcomes.filter((o) => o.code !== 0 && /1\+1 budget.*exhausted/.test(o.stderr)).length;
  assert.equal(okCount, 2, `expected exactly 2 succeeded writes, got ${JSON.stringify(outcomes)}`);
  assert.equal(budgetErrCount, 2, `expected exactly 2 budget rejections, got ${JSON.stringify(outcomes)}`);

  const lines = fs.readFileSync(path.join(ledgerDir, 'paseo-reviews.jsonl'), 'utf8').trim().split('\n').filter(Boolean);
  assert.equal(lines.length, 2, `expected exactly 2 serialized JSONL lines, got ${lines.length}`);
  for (const line of lines) assert.equal(JSON.parse(line).verdict, 'BLOCKED');

  const revLines = fs.readFileSync(path.join(repo, 'openspec/changes/c1/review.md'), 'utf8').trim().split('\n').filter(Boolean);
  assert.equal(revLines.length, 2, 'review.md must not receive a 3rd entry after ledger budget rejection');
});

test('12. B2: tool-guard-hook blocks multi-operand rm/tee/sed, ../outside escapes, git clean -fd/--force, and git restore for hanlin', (t) => {
  const { baseTmp, repo } = initRepo(t, {
    'src/a.js': 'export const a = 1;\n',
    'openspec/changes/c1/proposal.md': 'x\n',
  });
  const wt = path.join(baseTmp, 'wt-hanlin-b2');
  sh(repo, 'worktree', 'add', '-q', '-b', 'feat/hanlin-b2', wt, 'HEAD');
  const paseoHome = makePaseoHome(t);
  const metaDir = path.join(paseoHome, 'agents', encodePaseoDir(wt));
  fs.mkdirSync(metaDir, { recursive: true });
  fs.writeFileSync(path.join(metaDir, `${HANLIN_UUID}.json`), JSON.stringify({
    agentId: HANLIN_UUID,
    title: '[Pipeline] hanlin c1',
    labels: { 'pipeline.role': 'hanlin', 'pipeline.change': 'c1' },
  }));
  const hanlinEnv = { PASEO_HOME: paseoHome, PASEO_AGENT_ID: HANLIN_UUID };

  for (const cmd of [
    'rm openspec/notes.md src/a.js',
    'tee openspec/notes.md src/a.js',
    'cp README.md ../outside.js',
    'echo bad > ../outside.js',
    'sed -i "s/a/b/" openspec/notes.md src/a.js',
    "sed -i 's/a/b/;s/c/d/' src/a.js",
    'sed -i "s/a/b/|s/c/d/" src/a.js',
    'git clean -fd',
    'git clean --force -d',
    'git restore src/a.js',
  ]) {
    const out = runHook(TOOL_GUARD_HOOK, { tool_name: 'Bash', tool_input: { command: cmd }, cwd: wt }, hanlinEnv);
    assert.equal(out?.hookSpecificOutput?.permissionDecision, 'deny', `hanlin cmd must be denied: ${cmd}`);
  }

  for (const okCmd of [
    'rm openspec/changes/c1/notes.md',
    "sed -i 's/a/b/;s/c/d/' openspec/changes/c1/notes.md",
    'git clean -n',
    'echo ok > /tmp/wavea-ok.txt',
  ]) {
    const out = runHook(TOOL_GUARD_HOOK, { tool_name: 'Bash', tool_input: { command: okCmd }, cwd: wt }, hanlinEnv);
    assert.equal(out, null, `hanlin cmd must be allowed: ${okCmd}`);
  }
});

test('13. B3: FINAL repair leaves paseo-task-guard.json intact and stops closure when waitAgent fails or times out', async (t) => {
  const { baseTmp: fullTmp, repo: fullRepo, env } = initRepo(t, {
    'src/ok.mjs': 'export const ok = () => false;\n',
    'src/a2.mjs': 'export const a2 = () => 2;\n',
    'src/a3.mjs': 'export const a3 = () => 3;\n',
    'src/sink.mjs': 'export const sink = () => 4;\n',
    'test/ok.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; import { ok } from "../src/ok.mjs"; test("SCEN-FIN-02 ok", () => assert.equal(ok(), true));\n',
    'test/a2.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; import { a2 } from "../src/a2.mjs"; test("a2", () => assert.equal(a2(), 2));\n',
    'test/a3.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; import { a3 } from "../src/a3.mjs"; test("a3", () => assert.equal(a3(), 3));\n',
    'test/sink.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; import { sink } from "../src/sink.mjs"; test("sink", () => assert.equal(sink(), 4));\n',
  });
  const fakeBin = path.join(fullTmp, 'fake-bin');
  fs.mkdirSync(fakeBin, { recursive: true });
  const fakeAgents = JSON.stringify([
    { id: WORKER_UUID, shortId: WORKER_UUID.slice(0, 7), provider: 'antigravity/gemini-3-flash' },
    { id: HANLIN_UUID, shortId: HANLIN_UUID.slice(0, 7), name: '[Pipeline] hanlin R0', provider: 'claude/cc' },
  ]);
  const fakeExe = path.join(fakeBin, 'paseo');
  fs.writeFileSync(fakeExe, `#!/bin/sh\nif [ "$1" = inspect ]; then printf '{"Id":"%s","Provider":"claude","Model":"cc"}' "$2"; else printf '%s' '${fakeAgents}'; fi\nprintf '\\n'\n`);
  fs.chmodSync(fakeExe, 0o755);
  const origPath = process.env.PATH;
  process.env.PATH = `${fakeBin}:${origPath}`;
  t.after(() => { process.env.PATH = origPath; });

  const fChg = path.join(fullRepo, 'openspec', 'changes', 'finb3');
  fs.mkdirSync(path.join(fChg, 'specs', 'core'), { recursive: true });
  fs.writeFileSync(path.join(fChg, '.openspec.yaml'), 'schema: paseo-pipeline\n');
  fs.writeFileSync(path.join(fChg, 'baseline-facts.md'), '## Verified Code Facts\n- src/ok.mjs:1 ok\n');
  fs.writeFileSync(path.join(fChg, 'proposal.md'), '## Why\nfinb3\n\n## What Changes\n- Update ok, a2, a3, sink.\n\n## Capabilities\n- `core`\n\n## Impact\n- src/\n');
  fs.writeFileSync(path.join(fChg, 'specs', 'core', 'spec.md'), '## Purpose\nProvides core final guard retention behavior.\n\n## ADDED Requirements\n### Requirement: R\nThe system SHALL run.\n#### Scenario: SCEN-FIN-02\n- WHEN ok runs\n- THEN true\n');
  fs.writeFileSync(path.join(fChg, 'tasks.md'), [
    '- [ ] 1.1 T-01 Core ok',
    '  - Write scope: src/ok.mjs, test/ok.test.mjs',
    '  - Entry: src/ok.mjs#ok',
    '  - Review: mechanical',
    '  - Verify with: `node --test test/ok.test.mjs`',
    '  - Scenarios: SCEN-FIN-02',
    '- [ ] 1.2 T-02 Module a2',
    '  - Write scope: src/a2.mjs, test/a2.test.mjs',
    '  - Review: mechanical',
    '  - Verify with: `node --test test/a2.test.mjs`',
    '- [ ] 1.3 T-03 Module a3',
    '  - Write scope: src/a3.mjs, test/a3.test.mjs',
    '  - Review: mechanical',
    '  - Verify with: `node --test test/a3.test.mjs`',
    '- [ ] 2.1 T-04 Sink',
    '  - Depends on: T-01, T-02, T-03',
    '  - Write scope: src/sink.mjs, test/sink.test.mjs',
    '  - Review: mechanical',
    '  - Verify with: `node --test test/sink.test.mjs`',
  ].join('\n'));
  fs.writeFileSync(path.join(fChg, 'acceptance.md'), '| Scenario | Entry | Tasks | Verify | Required | Result | Evidence |\n|---|---|---|---|---|---|---|\n| SCEN-FIN-02 | src/ok.mjs#ok | T-01 | node --test test/ok.test.mjs | yes | PENDING | pending |\n');
  sh(fullRepo, 'add', '.');
  sh(fullRepo, 'commit', '-qm', 'finb3 contract');
  const r0Sha = sh(fullRepo, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(fChg, 'review.md'), `R0: pass(${HANLIN_UUID}@${r0Sha})\n`);
  sh(fullRepo, 'add', 'openspec/changes/finb3/review.md');
  sh(fullRepo, 'commit', '-qm', 'R0 signoff');

  let reviewRounds = 0;
  let intWtDir = null;
  const fullOut = await runExecute({
    changeDir: fChg,
    mode: 'full',
    base: 'main',
    autoFinal: true,
    driver: {
      defaultAgentId: WORKER_UUID,
      async runTask({ task, worktree }) {
        const fileMap = { 'T-01': 'src/ok.mjs', 'T-02': 'src/a2.mjs', 'T-03': 'src/a3.mjs', 'T-04': 'src/sink.mjs' };
        const target = fileMap[task.id];
        if (task.id === 'T-01') fs.writeFileSync(path.join(worktree, target), 'export const ok = () => true;\n');
        else fs.appendFileSync(path.join(worktree, target), `\nexport const touched_${task.id.replace('-', '_')} = true;\n`);
        sh(worktree, 'add', target);
        spawnSync('git', ['commit', '-qm', `feat(${task.id}): ok\n\nPipeline-Role: gongbu`], {
          cwd: worktree, encoding: 'utf8', env: { ...env, PASEO_AGENT_ID: WORKER_UUID },
        });
        return { ok: true, agentId: WORKER_UUID };
      },
      async ensureWorkspace(dir) {
        intWtDir = dir;
        return { ok: true, workspaceId: 'ws_finb3' };
      },
      async dispatchAgent({ role }) {
        if (role === 'anchasi') {
          reviewRounds += 1;
          return { ok: true, agentId: 'rev-b3' };
        }
        return { ok: true, agentId: 'gg-stuck' };
      },
      async waitAgent(agentId) {
        if (agentId === 'gg-stuck') return { ok: false, status: 'running', error: 'wait timed out' };
        return { ok: true, status: 'idle' };
      },
      getAgentLogs() { return { lastText: 'BLOCKED: timeout test' }; },
    },
  });

  assert.equal(fullOut.ok, false);
  assert.equal(fullOut.closure?.verdict, 'BLOCKED');
  assert.equal(fullOut.closure?.cp2Ready, false);
  assert.equal(reviewRounds, 1, 'must NOT start round-2 review when FINAL repair worker has not stopped');
  assert.match(fullOut.closure?.reason || '', /did not finish cleanly/);
  assert.equal(fs.existsSync(path.join(gitDirOf(intWtDir), 'paseo-task-guard.json')), true, 'paseo-task-guard.json must remain active when FINAL repair worker is still running');
});
