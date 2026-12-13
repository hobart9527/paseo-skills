// v5 Enabling Harness & SDD Architecture Upgrade Tests (Wave 1 + Wave 2 / ADR-0011).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { generateRepoMap, summarizeImportedSignatures } from '../lib/code-context.mjs';
import { runRedProof, runMicroMutation, verifyInterfaceExports } from '../lib/oracle-check.mjs';
import { parseTestOutput } from '../lib/verify-runner.mjs';
import { runExecute } from '../lib/executor.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(HERE, '..');
const BRIEF = path.join(ROOT_DIR, 'brief.mjs');
const PIPELINE_RUN = path.join(ROOT_DIR, 'pipeline-run.mjs');
const WORKER_CHECK = path.join(ROOT_DIR, 'worker-check.mjs');
const MERGE_TASK = path.join(ROOT_DIR, 'merge-task.mjs');
const TIER2_VERIFY = path.join(ROOT_DIR, 'tier2-verify.mjs');
const TOOL_GUARD = path.join(ROOT_DIR, 'hooks', 'tool-guard-hook.mjs');
const WRITE_HOOK = path.join(ROOT_DIR, 'hooks', 'tier-write-hook.mjs');

const WORKER_ID = '11111111-1111-4111-8111-111111111111';
const CESHI_ID = '22222222-2222-4222-8222-222222222222';
const HANLIN_ID = '33333333-3333-4333-8333-333333333333';
const ANCHASI_ID = '44444444-4444-4444-8444-444444444444';
const CHANPIN_ID = '55555555-5555-4555-8555-555555555555';

function sh(cwd, ...args) {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'v5-test',
      GIT_AUTHOR_EMAIL: 'v5@test.local',
      GIT_COMMITTER_NAME: 'v5-test',
      GIT_COMMITTER_EMAIL: 'v5@test.local',
    },
  });
  if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout.trim();
}

function initRepo(t, files = {}) {
  const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-v5-'));
  const repo = path.join(baseTmp, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  t.after(() => fs.rmSync(baseTmp, { recursive: true, force: true }));
  sh(repo, 'init', '-q', '-b', 'main');
  sh(repo, 'config', 'user.email', 'v5@test.local');
  sh(repo, 'config', 'user.name', 'v5-test');
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(repo, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  if (!files['.gitignore']) fs.writeFileSync(path.join(repo, '.gitignore'), '.verify-counter.tmp\n');
  sh(repo, 'add', '-A');
  sh(repo, 'commit', '-qm', 'seed');
  const tel = path.join(baseTmp, 'metrics.jsonl');
  const env = {
    ...process.env,
    PIPELINE_TELEMETRY_FILE: tel,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'v5-test',
    GIT_AUTHOR_EMAIL: 'v5@test.local',
    GIT_COMMITTER_NAME: 'v5-test',
    GIT_COMMITTER_EMAIL: 'v5@test.local',
  };
  delete env.NODE_TEST_CONTEXT;
  return { baseTmp, repo: fs.realpathSync(repo), env, tel };
}

function runNode(script, cwd, args, env = {}) {
  const res = spawnSync(process.execPath, [script, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, PIPELINE_TELEMETRY: 'off', ...env },
  });
  return { status: res.status ?? 1, stdout: res.stdout || '', stderr: res.stderr || '' };
}

function invokeHook(hookScript, payload, env = {}) {
  const res = spawnSync(process.execPath, [hookScript], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, PIPELINE_TELEMETRY: 'off', ...env },
  });
  assert.equal(res.status, 0, res.stderr);
  return res.stdout.trim() ? JSON.parse(res.stdout).hookSpecificOutput : {};
}

const encodePaseoDir = (dir) => dir.replace(/^\/+/, '').replace(/[\\/]+/g, '-');

test('Wave 1 Opt 2: Cache-first 3-layer brief prefix equality, 1-hop callee signatures, and centrality repo-map', (t) => {
  const { repo, env } = initRepo(t, {
    'package.json': JSON.stringify({ name: 'v5-ctx', type: 'module', scripts: { test: 'node --test test/*.test.mjs' } }),
    'src/aaa/leaf.mjs': 'export const leaf = () => "leaf";\n',
    'src/core/validator.mjs': 'export function validateToken(token, ttlSec) { return Boolean(token && ttlSec > 0); }\n',
    'src/api/handler.mjs': 'import { validateToken } from "../core/validator.mjs";\nexport const handle = (t) => validateToken(t, 60);\n',
    'src/api/other.mjs': 'import { validateToken } from "../core/validator.mjs";\nexport const check = (t) => validateToken(t, 10);\n',
    'test/handler.test.mjs': 'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("ok", () => assert.equal(1, 1));\n',
  });

  const chg = path.join(repo, 'openspec', 'changes', 'v5-ctx');
  fs.mkdirSync(path.join(chg, 'specs', 'core'), { recursive: true });
  fs.writeFileSync(path.join(chg, '.openspec.yaml'), 'schema: paseo-tier2\n');
  fs.writeFileSync(path.join(chg, 'baseline-facts.md'), '## Invariants\n- Validate all session tokens via src/core/validator.mjs.\n\n## UI Misc\n- Ignore padding.\n');
  fs.writeFileSync(path.join(chg, 'specs', 'core', 'spec.md'), [
    '#### Scenario: SCEN-CTX-01 Leaf module',
    '- **WHEN** leaf runs', '- **THEN** returns leaf',
    '#### Scenario: SCEN-CTX-02 Handler validation',
    '- **WHEN** handle runs', '- **THEN** checks token',
  ].join('\n'));
  fs.writeFileSync(path.join(chg, 'tasks.md'), [
    '- [x] 1.0 T-00 Core validator contract',
    '  - Kind: skeleton',
    '  - Interface: src/core/validator.mjs#validateToken',
    '  - Write scope: src/core/validator.mjs',
    '  - Verify with: `node --test test/handler.test.mjs`',
    '  - Done: source=1234567 review=mechanical',
    '- [ ] 1.1 T-01 Leaf update',
    '  - Depends on: T-00',
    '  - Write scope: src/aaa/leaf.mjs',
    '  - Verify with: `node --test test/handler.test.mjs`',
    '  - Scenarios: SCEN-CTX-01',
    '- [ ] 1.2 T-02 Handler update',
    '  - Depends on: T-00',
    '  - Write scope: src/api/handler.mjs',
    '  - Verify with: `node --test test/handler.test.mjs`',
    '  - Scenarios: SCEN-CTX-02',
  ].join('\n'));

  const repoMap = generateRepoMap(repo);
  fs.writeFileSync(path.join(repo, 'openspec', 'repo-map.md'), repoMap.markdown);
  const sigBlock = repoMap.markdown.split('## Core Module Signatures')[1] || '';
  assert.ok(sigBlock.indexOf('src/core/validator.mjs') !== -1);
  assert.ok(sigBlock.indexOf('src/core/validator.mjs') < sigBlock.indexOf('src/aaa/leaf.mjs'), 'centrality must rank imported core ahead of leaf');

  const b1 = JSON.parse(runNode(BRIEF, repo, ['worker', '--change', 'v5-ctx', '--repo', repo, '--task', 'T-01', '--base', 'HEAD', '--json'], env).stdout);
  const b2 = JSON.parse(runNode(BRIEF, repo, ['worker', '--change', 'v5-ctx', '--repo', repo, '--task', 'T-02', '--base', 'HEAD', '--json'], env).stdout);
  assert.ok(b1.cachePrefixBytes >= 1500);
  assert.equal(b1.cachePrefixBytes, b2.cachePrefixBytes);
  const prefix1 = b1.prompt.slice(0, b1.prompt.indexOf('## Task Dispatch'));
  const prefix2 = b2.prompt.slice(0, b2.prompt.indexOf('## Task Dispatch'));
  assert.equal(prefix1, prefix2, 'sibling workers must share byte-identical prefix before Task Dispatch');
  assert.match(prefix1, /## Shared Change Context/);
  assert.match(prefix1, /Shared Skeleton Interfaces/);
  assert.match(b2.prompt, /## 1-Hop Imported Callee Signatures/);
  assert.match(b2.prompt, /validateToken\(token, ttlSec\)/);
  assert.doesNotMatch(b2.prompt, /Ignore padding/);

  const importedOnly = summarizeImportedSignatures(repo, ['src/api/handler.mjs']);
  assert.match(importedOnly, /src\/core\/validator\.mjs/);
  assert.doesNotMatch(importedOnly, /src\/api\/handler\.mjs/);
});

test('Wave 1 Opt 5: Auto-inject workspaceId, location-independent acceptance, and tier2-ship atomic closure', (t) => {
  const { baseTmp, repo, env } = initRepo(t, {
    'src/app.mjs': 'export const add = (a, b) => a + b;\n',
    'test/app.test.mjs': 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { add } from "../src/app.mjs";\ntest("SCEN-SH-01 add works", () => assert.equal(add(1, 2), 3));\n',
  });
  const wt = path.join(baseTmp, 'wt-ship');
  sh(repo, 'worktree', 'add', '-q', '-b', 'feat/ship', wt);
  const wtReal = fs.realpathSync(wt);

  // 1. tool-guard auto-injects matching active workspaceId and keeps denying unmatched worktree
  const pHome = path.join(baseTmp, 'paseo-home');
  fs.mkdirSync(path.join(pHome, 'projects'), { recursive: true });
  fs.writeFileSync(path.join(pHome, 'projects', 'workspaces.json'), JSON.stringify([
    { workspaceId: 'wks_archived', cwd: wtReal, worktreeRoot: wtReal, archivedAt: '2026-12-01T00:00:00Z' },
    { workspaceId: 'wks_active_wt', cwd: wtReal, worktreeRoot: wtReal, archivedAt: null, updatedAt: '2026-12-05T00:00:00Z' },
  ]));
  fs.writeFileSync(path.join(pHome, 'config.json'), JSON.stringify({ daemon: { agentProfiles: [
    { id: 'agent_profile_gongbu', name: '开发（工部）', provider: 'claude', model: 'flash', modeId: 'auto' },
  ] } }));

  const injected = invokeHook(TOOL_GUARD, {
    tool_name: 'mcp__paseo__create_agent',
    cwd: wtReal,
    tool_input: { provider: 'claude/flash', title: '[Handoff] run task', initialPrompt: 'go' },
  }, { PASEO_HOME: pHome, PIPELINE_TELEMETRY_FILE: env.PIPELINE_TELEMETRY_FILE });
  assert.equal(injected.permissionDecision, 'allow');
  assert.equal(injected.updatedInput.workspaceId, 'wks_active_wt');

  // 2. tier2-ship stops at REVIEW_REQUIRED when risky file lacks review, then succeeds atomically with --auto-review
  fs.mkdirSync(path.join(wtReal, 'src/auth'), { recursive: true });
  fs.writeFileSync(path.join(wtReal, 'src/auth/token.mjs'), 'export const check = (t) => Boolean(t && t.length > 3);\n');
  fs.writeFileSync(path.join(wtReal, 'test/auth.test.mjs'), 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { check } from "../src/auth/token.mjs";\ntest("SCEN-AUTH-01", () => { assert.equal(check(""), false); assert.equal(check("abcd"), true); });\n');
  sh(wtReal, 'add', '.');
  sh(wtReal, 'commit', '-qm', 'feat(auth): token check');

  const blockedShip = runNode(PIPELINE_RUN, wtReal, [
    'tier2-ship', 'main', '--verify', 'node --test test/auth.test.mjs', '--cwd', wtReal, '--json',
  ], env);
  assert.notEqual(blockedShip.status, 0);
  const blockedOut = JSON.parse(blockedShip.stdout);
  assert.equal(blockedOut.stage, 'tier2-verify');
  assert.equal(blockedOut.verdict, 'REVIEW_REQUIRED');

  const okShip = runNode(PIPELINE_RUN, wtReal, [
    'tier2-ship', 'main', '--verify', 'node --test test/auth.test.mjs', '--auto-review', '--cwd', wtReal, '--json',
  ], { ...env, PIPELINE_AUTO_REVIEW_CMD: 'echo "VERDICT: PASS - clean"', PIPELINE_AUTO_REVIEW_ID: 'anchasi-ship' });
  assert.equal(okShip.status, 0, okShip.stderr + okShip.stdout);
  const shipJson = JSON.parse(okShip.stdout);
  assert.equal(shipJson.ok, true);
  assert.equal(shipJson.stage, 'shipped');
  assert.equal(sh(repo, 'rev-parse', 'HEAD'), sh(wtReal, 'rev-parse', 'HEAD'));

  // 3. Location-independent acceptance run + check invoked from primary checkout while integration worktree holds files
  const intWt = path.join(baseTmp, 'wt-int-acc');
  sh(repo, 'worktree', 'add', '-q', '-b', 'integration/loc', intWt, 'main');
  const intReal = fs.realpathSync(intWt);
  const intChg = path.join(intReal, 'openspec', 'changes', 'loc');
  fs.mkdirSync(intChg, { recursive: true });
  fs.writeFileSync(path.join(intChg, 'acceptance.md'), [
    '| Scenario | Entry | Tasks | Verify | Required | Result | Evidence |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    '| SCEN-SH-01 | CLI | T-01 | node --test test/app.test.mjs | yes | PENDING | pending |',
  ].join('\n'));
  sh(intReal, 'add', '.');
  sh(intReal, 'commit', '-qm', 'acceptance contract');
  const intHead = sh(intReal, 'rev-parse', 'HEAD');
  const evFile = path.join(baseTmp, 'acc-evidence.json');

  const accRun = runNode(PIPELINE_RUN, repo, [
    'acceptance', 'run', 'openspec/changes/loc', '--evidence', evFile, '--source', intHead, '--execute',
  ], env);
  assert.equal(accRun.status, 0, accRun.stderr + accRun.stdout);
  const evData = JSON.parse(fs.readFileSync(evFile, 'utf8'));
  assert.equal(evData.valid, true);
  assert.equal(evData.scenTrace?.[0]?.scen, 'SCEN-SH-01');

  const accCheck = runNode(PIPELINE_RUN, repo, ['acceptance', 'check', 'openspec/changes/loc', '--evidence', evFile], env);
  assert.equal(accCheck.status, 0, accCheck.stderr + accCheck.stdout);
});

test('Wave 1 Opt 6: PreToolUse task-guard, ceshi immutability, role lock, and Bash write-escape blocking', (t) => {
  const { baseTmp, repo, env } = initRepo(t, {
    'src/a.mjs': 'export const a = () => 1;\n',
    'src/other.mjs': 'export const o = () => 2;\n',
  });
  const chg = path.join(repo, 'openspec', 'changes', 'guard-chg');
  fs.mkdirSync(path.join(chg, 'specs', 'core'), { recursive: true });
  fs.writeFileSync(path.join(chg, 'proposal.md'), '# Guard\n');
  fs.writeFileSync(path.join(chg, 'specs', 'core', 'spec.md'), '#### Scenario: SCEN-G-01 ok\n- **WHEN** x\n- **THEN** y\n');
  fs.writeFileSync(path.join(chg, 'tasks.md'), [
    '- [ ] 1.1 T-01 guarded strict task',
    '  - Write scope: src/a.mjs, test/red.test.mjs',
    '  - Review: strict',
    '  - Verify with: `node --test test/red.test.mjs`',
    '  - Scenarios: SCEN-G-01',
  ].join('\n'));
  sh(repo, 'add', '.');
  sh(repo, 'commit', '-qm', 'freeze');

  const pHome = path.join(baseTmp, 'paseo-roles');
  const wtRoot = path.join(baseTmp, 'wts');
  const prep1 = JSON.parse(runNode(PIPELINE_RUN, repo, ['prepare-task', chg, 'T-01', '--ensure-integration', '--worktree-root', wtRoot, '--json'], env).stdout);
  assert.equal(prep1.briefKind, 'tester');
  assert.equal(prep1.role, 'ceshi');
  assert.ok(fs.existsSync(prep1.guardPath));
  const taskWt = fs.realpathSync(prep1.worktree);

  // Simulate ceshi commit on branch, then re-run prepare-task -> switches to worker with immutablePaths
  fs.mkdirSync(path.join(taskWt, 'test'), { recursive: true });
  fs.writeFileSync(path.join(taskWt, 'test/red.test.mjs'), 'import test from "node:test"; import assert from "node:assert/strict"; test("red", () => assert.equal(1, 2));\n');
  sh(taskWt, 'add', 'test/red.test.mjs');
  const commitRes = spawnSync('git', ['commit', '-qm', 'red test\n\nPipeline-Role: ceshi'], {
    cwd: taskWt,
    encoding: 'utf8',
    env: { ...env, PASEO_AGENT_ID: CESHI_ID },
  });
  assert.equal(commitRes.status, 0, commitRes.stderr);

  const prep2 = JSON.parse(runNode(PIPELINE_RUN, repo, ['prepare-task', chg, 'T-01', '--worktree-root', wtRoot, '--json'], env).stdout);
  assert.equal(prep2.briefKind, 'worker');
  const guardDoc = JSON.parse(fs.readFileSync(prep2.guardPath, 'utf8'));
  assert.deepEqual(guardDoc.immutablePaths, ['test/red.test.mjs']);

  // PreToolUse Write/Edit denials
  const stateDir = path.join(baseTmp, 'tg-state');
  const hookEnv = { PASEO_HOME: pHome, PIPELINE_TIER_GATE_STATE: stateDir, PIPELINE_TELEMETRY_FILE: env.PIPELINE_TELEMETRY_FILE };
  const writeCall = (rel, extraEnv = {}) => invokeHook(WRITE_HOOK, {
    session_id: 's-v5-guard', cwd: taskWt, tool_name: 'Edit', tool_input: { file_path: path.join(taskWt, rel) },
  }, { ...hookEnv, ...extraEnv });

  assert.deepEqual(writeCall('src/a.mjs'), {});
  assert.equal(writeCall('src/other.mjs').permissionDecision, 'deny');
  assert.match(writeCall('test/red.test.mjs').permissionDecisionReason, /immutable/i);
  assert.match(writeCall('openspec/changes/guard-chg/proposal.md').permissionDecisionReason, /Frozen OpenSpec/i);

  // Read-only anchasi, chanpin, and hanlin role locks
  const metaDir = path.join(pHome, 'agents', encodePaseoDir(taskWt));
  fs.mkdirSync(metaDir, { recursive: true });
  fs.writeFileSync(path.join(metaDir, `${ANCHASI_ID}.json`), JSON.stringify({ id: ANCHASI_ID, labels: { 'pipeline.role': 'anchasi' } }));
  fs.writeFileSync(path.join(metaDir, `${CHANPIN_ID}.json`), JSON.stringify({ id: CHANPIN_ID, title: '[Pipeline] chanpin RECON' }));
  fs.writeFileSync(path.join(metaDir, `${HANLIN_ID}.json`), JSON.stringify({ id: HANLIN_ID, labels: { 'pipeline.role': 'hanlin' } }));

  assert.equal(writeCall('src/a.mjs', { PASEO_AGENT_ID: ANCHASI_ID }).permissionDecision, 'deny');
  assert.equal(writeCall('src/a.mjs', { PASEO_AGENT_ID: CHANPIN_ID }).permissionDecision, 'deny');
  assert.equal(writeCall('src/a.mjs', { PASEO_AGENT_ID: HANLIN_ID }).permissionDecision, 'deny');

  // Bash write-escape guard
  const bashCall = (command, extraEnv = {}) => invokeHook(TOOL_GUARD, {
    session_id: 's-v5-bash', cwd: taskWt, tool_name: 'Bash', tool_input: { command },
  }, { ...hookEnv, ...extraEnv });

  assert.deepEqual(bashCall('rg "a > b" src/'), {});
  assert.deepEqual(bashCall('node --test test/red.test.mjs'), {});
  assert.equal(bashCall('echo hack > src/other.mjs').permissionDecision, 'deny');
  assert.equal(bashCall("sed -i '' 's/2/1/' test/red.test.mjs").permissionDecision, 'deny');
  assert.equal(bashCall('git push origin HEAD').permissionDecision, 'deny');
  assert.equal(bashCall('echo ok > src/a.mjs', { PASEO_AGENT_ID: ANCHASI_ID }).permissionDecision, 'deny');
});

test('Wave 2 Opt 1 + Opt 3: Continuous-flow DAG, Uses speculative parallelism, 0-token healer, and --auto-final', async (t) => {
  // Part A: Asymmetric continuous flow + Uses speculative dispatch + 0-token dirty_worktree & auto_fix_static healers
  const { repo, env } = initRepo(t, {
    'openspec/config.yaml': 'schema: spec-driven\nauto_fix_cmd: "node scripts/fix-header.mjs"\nstatic_check: "node --test test/static-header.test.mjs"\n',
    'scripts/fix-header.mjs': [
      'import fs from "node:fs";',
      'for (const f of ["src/t1.mjs", "src/t2.mjs", "src/t3.mjs", "src/t4.mjs"]) {',
      '  if (!fs.existsSync(f)) continue;',
      '  const txt = fs.readFileSync(f, "utf8");',
      '  if (!txt.startsWith("// hdr\\n")) fs.writeFileSync(f, "// hdr\\n" + txt);',
      '}',
    ].join('\n'),
    'test/static-header.test.mjs': [
      'import test from "node:test"; import assert from "node:assert/strict"; import fs from "node:fs";',
      'test("header guard", () => {',
      '  for (const f of ["src/t1.mjs", "src/t2.mjs", "src/t3.mjs", "src/t4.mjs"]) {',
      '    if (fs.existsSync(f)) assert.ok(fs.readFileSync(f, "utf8").startsWith("// hdr\\n"), f);',
      '  }',
      '});',
    ].join('\n'),
    'src/iface.mjs': '// hdr\nexport const base = () => 1;\n',
    'test/t0.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; test("t0", () => assert.equal(1, 1));\n',
    'test/t1.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; test("t1", () => assert.equal(1, 1));\n',
    'test/t2.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; test("t2", () => assert.equal(1, 1));\n',
    'test/t3.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; test("t3", () => assert.equal(1, 1));\n',
    'test/t4.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; test("t4", () => assert.equal(1, 1));\n',
  });
  const chg = path.join(repo, 'openspec', 'changes', 'flow-dag');
  fs.mkdirSync(path.join(chg, 'specs', 'core'), { recursive: true });
  fs.writeFileSync(path.join(chg, '.openspec.yaml'), 'schema: paseo-tier2\n');
  fs.writeFileSync(path.join(chg, 'specs', 'core', 'spec.md'), [
    '## Purpose',
    'Exercise continuous flow DAG dispatch and 0-token pre-steer healing without wave barriers.',
    '',
    '## ADDED Requirements',
    '### Requirement: Flow DAG Execution',
    'The system SHALL execute flow tasks continuously.',
    '#### Scenario: SCEN-F-01 fast', '- **WHEN** a', '- **THEN** b', '- **Verify:** `node --test test/t1.test.mjs`',
    '#### Scenario: SCEN-F-02 slow', '- **WHEN** a', '- **THEN** b', '- **Verify:** `node --test test/t2.test.mjs`',
    '#### Scenario: SCEN-F-03 downstream', '- **WHEN** a', '- **THEN** b', '- **Verify:** `node --test test/t3.test.mjs`',
    '#### Scenario: SCEN-F-04 uses', '- **WHEN** a', '- **THEN** b', '- **Verify:** `node --test test/t4.test.mjs`',
  ].join('\n'));
  fs.writeFileSync(path.join(chg, 'tasks.md'), [
    '- [ ] 1.0 T-00 Interface skeleton',
    '  - Kind: skeleton',
    '  - Interface: src/iface.mjs#val',
    '  - Write scope: src/iface.mjs, test/t0.test.mjs',
    '  - Review: mechanical',
    '  - Verify with: `node --test test/t0.test.mjs`',
    '- [ ] 1.1 T-01 Fast dirty + autofix task',
    '  - Depends on: T-00',
    '  - Interface: src/iface.mjs#val',
    '  - Write scope: src/t1.mjs, test/t1.test.mjs',
    '  - Risk-surface: [auth]',
    '  - Review: mechanical',
    '  - Verify with: `node --test test/t1.test.mjs`',
    '  - Scenarios: SCEN-F-01',
    '- [ ] 1.2 T-02 Slow sibling task',
    '  - Depends on: T-00',
    '  - Write scope: src/t2.mjs, test/t2.test.mjs',
    '  - Review: mechanical',
    '  - Verify with: `node --test test/t2.test.mjs`',
    '  - Scenarios: SCEN-F-02',
    '- [ ] 2.1 T-03 Follows T-01 without waiting on T-02',
    '  - Depends on: T-01',
    '  - Write scope: src/t3.mjs, test/t3.test.mjs',
    '  - Review: mechanical',
    '  - Verify with: `node --test test/t3.test.mjs`',
    '  - Scenarios: SCEN-F-03',
    '- [ ] 2.2 T-04 Speculative consumer using T-01',
    '  - Uses: T-01',
    '  - Write scope: src/t4.mjs, test/t4.test.mjs',
    '  - Review: mechanical',
    '  - Verify with: `node --test test/t4.test.mjs`',
    '  - Scenarios: SCEN-F-04',
  ].join('\n'));
  sh(repo, 'add', '.');
  sh(repo, 'commit', '-qm', 'flow contract');

  let releaseT2 = () => {};
  const t2Gate = new Promise((resolve) => { releaseT2 = resolve; });

  const flowDriver = {
    defaultAgentId: WORKER_ID,
    async runTask({ task, worktree }) {
      const commitRole = (msg) => {
        const res = spawnSync('git', ['commit', '-qm', msg, '-m', 'Pipeline-Role: gongbu'], {
          cwd: worktree, encoding: 'utf8', env: { ...env, PASEO_AGENT_ID: WORKER_ID },
        });
        if (res.status !== 0) throw new Error(res.stderr || res.stdout);
      };
      if (task.id === 'T-00') {
        fs.writeFileSync(path.join(worktree, 'src/iface.mjs'), '// hdr\nexport const val = 42;\n');
        sh(worktree, 'add', 'src/iface.mjs');
        commitRole('feat(T-00): iface');
      } else if (task.id === 'T-01') {
        // Deliberately omit header AND leave dirty uncommitted to exercise chained 0-token healing!
        fs.writeFileSync(path.join(worktree, 'src/t1.mjs'), 'export const t1 = 1;\n');
      } else if (task.id === 'T-02') {
        await Promise.race([t2Gate, new Promise((r) => setTimeout(r, 5000))]);
        fs.writeFileSync(path.join(worktree, 'src/t2.mjs'), '// hdr\nexport const t2 = 2;\n');
        sh(worktree, 'add', 'src/t2.mjs');
        commitRole('feat(T-02): slow');
      } else if (task.id === 'T-03') {
        setTimeout(releaseT2, 25);
        fs.writeFileSync(path.join(worktree, 'src/t3.mjs'), '// hdr\nexport const t3 = 3;\n');
        sh(worktree, 'add', 'src/t3.mjs');
        commitRole('feat(T-03): down');
      } else if (task.id === 'T-04') {
        fs.writeFileSync(path.join(worktree, 'src/t4.mjs'), '// hdr\nexport const t4 = 4;\n');
        sh(worktree, 'add', 'src/t4.mjs');
        commitRole('feat(T-04): uses');
      }
      return { ok: true, agentId: WORKER_ID };
    },
  };

  const flowOut = await runExecute({
    changeDir: chg, mode: 'light', workerCap: 4, maxSteers: 1, base: 'main', driver: flowDriver,
  });
  assert.equal(flowOut.ok, true, JSON.stringify(flowOut, null, 2));
  assert.equal(flowOut.allDone, true);

  const byId = new Map(flowOut.dispatchTimeline.map((x) => [x.taskId, x]));
  assert.ok(byId.get('T-03').startedAt < byId.get('T-02').finishedAt, 'T-03 must start immediately after T-01 without waiting for slow T-02 barrier');
  assert.equal(byId.get('T-01').role, 'gaogong', 'high-risk auth task routes to gaogong');
  assert.equal(byId.get('T-01').steered, 0, 'T-01 dirty + missing header must heal at 0 LLM steers');
  assert.deepEqual(byId.get('T-01').healed, ['auto_commit_dirty', 'auto_fix_static']);
  assert.ok(byId.get('T-04').mergedAt >= byId.get('T-01').mergedAt, 'Uses consumer T-04 must merge only after T-01');

  // Part B: Full mode --auto-final 1+1 repair closure
  const { baseTmp: fullTmp, repo: fullRepo } = initRepo(t, {
    'src/ok.mjs': 'export const ok = () => true;\n',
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
    { id: WORKER_ID, shortId: WORKER_ID.slice(0, 7), provider: 'claude/flash' },
    { id: HANLIN_ID, shortId: HANLIN_ID.slice(0, 7), name: '[Pipeline] hanlin R0', provider: 'claude/cc' },
  ]);
  const fakeExe = path.join(fakeBin, 'paseo');
  fs.writeFileSync(fakeExe, `#!/bin/sh\nif [ "$1" = inspect ]; then printf '{"Id":"%s","Provider":"claude","Model":"cc"}' "$2"; else printf '%s' '${fakeAgents}'; fi\nprintf '\\n'\n`);
  fs.chmodSync(fakeExe, 0o755);
  const origPath = process.env.PATH;
  process.env.PATH = `${fakeBin}:${origPath}`;
  t.after(() => { process.env.PATH = origPath; });

  const fChg = path.join(fullRepo, 'openspec', 'changes', 'auto-fin');
  fs.mkdirSync(path.join(fChg, 'specs', 'core'), { recursive: true });
  fs.writeFileSync(path.join(fChg, '.openspec.yaml'), 'schema: paseo-pipeline\n');
  fs.writeFileSync(path.join(fChg, 'baseline-facts.md'), '## Verified Code Facts\n- src/ok.mjs:1 ok\n');
  fs.writeFileSync(path.join(fChg, 'proposal.md'), '## Why\nAuto final test.\n\n## What Changes\n- Update ok, a2, a3, sink.\n\n## Capabilities\n- `core`\n\n## Impact\n- src/\n');
  fs.writeFileSync(path.join(fChg, 'design.md'), '# Design\n## Impact Inventory\n- src/ok.mjs\n');
  fs.writeFileSync(path.join(fChg, 'specs', 'core', 'spec.md'), [
    '## Purpose', 'Auto final full closure check.', '',
    '## ADDED Requirements', '### Requirement: Core Flow', 'The system SHALL run.',
    '#### Scenario: SCEN-FIN-01 ok', '- **WHEN** ok runs', '- **THEN** true', '- **Verify:** `node --test test/ok.test.mjs`',
  ].join('\n'));
  fs.writeFileSync(path.join(fChg, 'acceptance.md'), [
    '| Scenario | Entry | Tasks | Verify | Required | Result | Evidence |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    '| SCEN-FIN-01 | src/ok.mjs#ok | T-01 | node --test test/ok.test.mjs | yes | PENDING | pending |',
  ].join('\n'));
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
  sh(fullRepo, 'add', '.');
  sh(fullRepo, 'commit', '-qm', 'full contract');
  const r0Sha = sh(fullRepo, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(fChg, 'review.md'), `R0: pass(${HANLIN_ID}@${r0Sha})\n`);
  sh(fullRepo, 'add', 'openspec/changes/auto-fin/review.md');
  sh(fullRepo, 'commit', '-qm', 'R0 signoff');

  let reviewCalls = 0;
  let repaired = false;
  const fullOut = await runExecute({
    changeDir: fChg, mode: 'full', autoFinal: true, base: 'main',
    driver: {
      async runTask({ task, worktree }) {
        const fileMap = { 'T-01': 'src/ok.mjs', 'T-02': 'src/a2.mjs', 'T-03': 'src/a3.mjs', 'T-04': 'src/sink.mjs' };
        const target = fileMap[task.id];
        fs.appendFileSync(path.join(worktree, target), `\nexport const touched_${task.id.replace('-', '_')} = true;\n`);
        sh(worktree, 'add', target);
        const c = spawnSync('git', ['commit', '-qm', `impl ${task.id}\n\nPipeline-Role: gongbu`], {
          cwd: worktree, encoding: 'utf8', env: { ...env, PASEO_AGENT_ID: WORKER_ID },
        });
        if (c.status !== 0) throw new Error(c.stderr);
        return { ok: true, agentId: WORKER_ID };
      },
      async runFinalReview({ round }) {
        reviewCalls += 1;
        return round === 1
          ? { verdict: 'BLOCKED', reviewer: ANCHASI_ID, reason: 'missing comment on ok' }
          : { verdict: 'PASS', reviewer: ANCHASI_ID, reason: 'fixed' };
      },
      async runFinalRepair({ intWorktree }) {
        repaired = true;
        fs.writeFileSync(path.join(intWorktree, 'src/ok.mjs'), '// documented\nexport const ok = () => true;\nexport const extra = 1;\n');
        sh(intWorktree, 'add', 'src/ok.mjs');
        sh(intWorktree, 'commit', '-qm', 'fix(FINAL): repair comment');
      },
    },
  });
  assert.equal(fullOut.ok, true, JSON.stringify(fullOut, null, 2));
  assert.equal(repaired, true);
  assert.equal(reviewCalls, 2);
  assert.equal(fullOut.closure?.kind, 'final_reviewed');
  assert.equal(fullOut.closure?.verdict, 'PASS');
  assert.equal(fullOut.closure?.rounds, 2);
  assert.equal(fullOut.closure?.cp2Ready, true);
  assert.match(fs.readFileSync(path.join(fullOut.integrationWorktree, 'openspec/changes/auto-fin/review.md'), 'utf8'), /FINAL: pass/);
});

test('Wave 2 Opt 7 + Opt 8: parseTestOutput, EMPTY_TEST_RUN block, zero-worktree shadow oracle, Interface & proof gates', async (t) => {
  // 1. Multi-framework test output parser & zero-test detection
  const ntZero = parseTestOutput('ℹ tests 0\nℹ pass 0\nℹ fail 0\n');
  assert.equal(ntZero.empty, true);
  const vj = parseTestOutput('Tests:       1 skipped, 2 passed, 3 total\n✓ SCEN-UI-01 renders\n');
  assert.equal(vj.framework, 'vitest/jest');
  assert.equal(vj.skipped, 1);
  assert.equal(vj.scenHits[0].scen, 'SCEN-UI-01');
  const py = parseTestOutput('collected 2 items\nPASSED test_auth.py::test_SCEN_AUTH_01\n=== 2 passed in 0.1s ===\n');
  assert.equal(py.framework, 'pytest');
  assert.equal(py.passed, 2);
  const go = parseTestOutput('--- PASS: TestSCEN_API_02 (0.00s)\nPASS\n');
  assert.equal(go.framework, 'go test');
  assert.equal(go.passed, 1);

  // 2. worker-check EMPTY_TEST_RUN rejection, default Red-Proof + Interface gate in merge-task
  const { repo, env } = initRepo(t, {
    'src/calc.mjs': 'export function addOne(n) { if (n > 10) return n + 1; return n; }\n',
    'test/calc.test.mjs': 'import test from "node:test"; import assert from "node:assert/strict"; import { addOne } from "../src/calc.mjs"; test("base", () => assert.equal(addOne(1), 1));\n',
    'test/empty.test.mjs': 'import { describe } from "node:test";\ndescribe("empty suite", () => {});\n',
  });
  const wtBefore = sh(repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).length;
  const chg = path.join(repo, 'openspec', 'changes', 'oracle-gate');
  fs.mkdirSync(path.join(chg, 'specs', 'core'), { recursive: true });
  fs.writeFileSync(path.join(chg, 'specs', 'core', 'spec.md'), '#### Scenario: SCEN-OR-01 Calc\n- **WHEN** x\n- **THEN** y\n');
  fs.writeFileSync(path.join(chg, 'tasks.md'), [
    '- [ ] 1.1 T-01 Empty test check',
    '  - Write scope: src/calc.mjs, test/empty.test.mjs',
    '  - Verify with: `node --test test/empty.test.mjs`',
    '- [ ] 1.2 T-02 Interface & strict-oracle gate',
    '  - Write scope: src/calc.mjs, test/calc.test.mjs',
    '  - Interface: src/calc.mjs#computeTotal',
    '  - Verify with: `node --test test/calc.test.mjs`',
    '  - Scenarios: SCEN-OR-01',
  ].join('\n'));
  sh(repo, 'add', '.');
  sh(repo, 'commit', '-qm', 'contract');
  sh(repo, 'branch', 'integration/oracle-gate');
  const baseSha = sh(repo, 'rev-parse', 'HEAD');

  // Empty test file fails worker-check with EMPTY_TEST_RUN (exit 20)
  sh(repo, 'switch', '-qc', 'task/oracle-gate/T-01', 'integration/oracle-gate');
  fs.writeFileSync(path.join(repo, 'src/calc.mjs'), 'export function addOne(n) { return n + 2; }\n');
  sh(repo, 'add', 'src/calc.mjs');
  spawnSync('git', ['commit', '-qm', 'empty test\n\nPipeline-Role: gongbu\nPipeline-Author: ' + WORKER_ID], { cwd: repo, env, encoding: 'utf8' });
  const emptyWc = runNode(WORKER_CHECK, repo, [chg, 'T-01'], env);
  assert.equal(emptyWc.status, 20, emptyWc.stderr + emptyWc.stdout);
  assert.match(emptyWc.stderr, /EMPTY_TEST_RUN/);

  // T-02 missing Interface export fails merge-task exit 20, and tautological test fails --strict-oracle exit 39
  sh(repo, 'switch', '-qc', 'task/oracle-gate/T-02', baseSha);
  fs.writeFileSync(path.join(repo, 'test/calc.test.mjs'), 'import test from "node:test"; import assert from "node:assert/strict"; test("SCEN-OR-01 always", () => assert.equal(1 + 1, 2));\n');
  sh(repo, 'add', 'test/calc.test.mjs');
  spawnSync('git', ['commit', '-qm', 'taut\n\nPipeline-Role: gongbu\nPipeline-Author: ' + WORKER_ID], { cwd: repo, env, encoding: 'utf8' });

  // Default worker-check advises TAUTOLOGICAL_ORACLE & records SCEN traceability without hard-failing unless --strict-oracle
  const advWc = runNode(WORKER_CHECK, repo, [chg, 'T-02'], env);
  assert.equal(advWc.status, 0, advWc.stderr + advWc.stdout);
  assert.match(advWc.stdout, /ADVISE TAUTOLOGICAL_ORACLE/);
  assert.match(advWc.stdout, /SCEN_TRACE: SCEN-OR-01/);
  const strictWc = runNode(WORKER_CHECK, repo, [chg, 'T-02', '--strict-oracle'], env);
  assert.equal(strictWc.status, 39);

  // FINAL brief picks up Scenario Execution Traceability from oracle proof
  const finalBrief = JSON.parse(runNode(BRIEF, repo, ['final', '--change', 'oracle-gate', '--repo', repo, '--base', baseSha, '--json'], env).stdout).prompt;
  assert.match(finalBrief, /## Scenario Execution Traceability/);
  assert.match(finalBrief, /SCEN-OR-01: SCEN-OR-01 always/);

  // merge-task rejects missing Interface export first
  sh(repo, 'switch', '-q', 'integration/oracle-gate');
  const ifaceFail = runNode(MERGE_TASK, repo, ['task/oracle-gate/T-02', 'T-02'], env);
  assert.equal(ifaceFail.status, 20, ifaceFail.stderr + ifaceFail.stdout);
  assert.match(ifaceFail.stderr, /missing declared Interface export.*computeTotal/);

  // Add exported symbol + real behavioral test using > and + so new mutants run cleanly & 0 worktrees leak
  sh(repo, 'switch', '-q', 'task/oracle-gate/T-02');
  fs.writeFileSync(path.join(repo, 'src/calc.mjs'), 'export function addOne(n) { if (n > 10) return n + 2; return n + 1; }\nexport const computeTotal = (x) => addOne(x);\n');
  fs.writeFileSync(path.join(repo, 'test/calc.test.mjs'), 'import test from "node:test"; import assert from "node:assert/strict"; import { computeTotal } from "../src/calc.mjs"; test("SCEN-OR-01 real", () => { assert.equal(computeTotal(10), 11); assert.equal(computeTotal(11), 13); });\n');
  sh(repo, 'add', '.');
  spawnSync('git', ['commit', '-qm', 'real impl\n\nPipeline-Role: gongbu\nPipeline-Author: ' + WORKER_ID], { cwd: repo, env, encoding: 'utf8' });

  const redOk = await runRedProof({ cwd: repo, base: baseSha, head: 'HEAD', verifyCommands: ['node --test test/calc.test.mjs'] });
  assert.equal(redOk.verdict, 'RED_PROVEN');
  const mutOk = await runMicroMutation({ cwd: repo, base: baseSha, head: 'HEAD', verifyCommands: ['node --test test/calc.test.mjs'] });
  assert.equal(mutOk.skipped, false);
  assert.ok(mutOk.killed >= 1);

  const wcStrictOk = runNode(WORKER_CHECK, repo, [chg, 'T-02', '--strict-oracle'], env);
  assert.equal(wcStrictOk.status, 0, wcStrictOk.stderr + wcStrictOk.stdout);
  sh(repo, 'switch', '-q', 'integration/oracle-gate');
  const mergeOk = runNode(MERGE_TASK, repo, ['task/oracle-gate/T-02', 'T-02', '--strict-oracle'], env);
  assert.equal(mergeOk.status, 0, mergeOk.stderr + mergeOk.stdout);

  const wtAfter = sh(repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).length;
  assert.equal(wtAfter, wtBefore, 'GIT_INDEX_FILE shadow checks must leak 0 git worktrees');

  // 3. Direct verifyInterfaceExports check
  assert.equal(verifyInterfaceExports(repo, { interface: ['src/calc.mjs#computeTotal'] }).ok, true);
  assert.equal(verifyInterfaceExports(repo, { interface: ['src/calc.mjs#missing'] }).ok, false);
});

test('v5 PreToolUse Bash write escape blocks non-existent out-of-scope targets under symlinked parent directories', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'v5-symlink-guard-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const realParent = path.join(tmp, 'real-parent');
  const linkParent = path.join(tmp, 'link-parent');
  const repo = path.join(realParent, 'repo');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'allowed.ts'), 'export const a = 1;\n');
  sh(repo, 'init', '-q');
  sh(repo, 'config', 'user.email', 'v5@test.local');
  sh(repo, 'config', 'user.name', 'v5-test');
  sh(repo, 'add', '.');
  sh(repo, 'commit', '-qm', 'init');

  const realWt = path.join(realParent, 'wt-1');
  sh(repo, 'worktree', 'add', '-q', '-b', 'task/demo/T-01', realWt, 'HEAD');
  fs.symlinkSync(realParent, linkParent);
  const linkWt = path.join(linkParent, 'wt-1');

  const gitDirRaw = sh(realWt, 'rev-parse', '--git-dir');
  const gitDir = path.isAbsolute(gitDirRaw) ? gitDirRaw : path.resolve(realWt, gitDirRaw);
  fs.writeFileSync(path.join(gitDir, 'paseo-task-guard.json'), JSON.stringify({
    taskId: 'T-01',
    scopes: ['src/allowed.ts'],
  }));

  const bashEscape = spawnSync('node', [TOOL_GUARD], {
    input: JSON.stringify({
      tool_name: 'Bash',
      tool_input: { command: 'echo x > src/new-outside.ts' },
      cwd: linkWt,
      session_id: 'v5-sym-guard',
    }),
    encoding: 'utf8',
    env: { ...process.env, PIPELINE_TELEMETRY: 'off' },
  });
  assert.equal(bashEscape.status, 0, bashEscape.stderr);
  const decision = JSON.parse(bashEscape.stdout.trim());
  assert.equal(decision.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(decision.hookSpecificOutput.permissionDecisionReason, /src\/new-outside\.ts escapes T-01 frozen Write scope/);
});
