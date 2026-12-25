import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import * as openspec from '../lib/openspec.mjs';
import { dispatchSlice, landSlice } from '../lib/slice-dispatch.mjs';
import { recordReview, prepareReviewSnapshot, releaseReviewSnapshot } from '../lib/review-record.mjs';
import { readTaskGuard } from '../lib/hook-core.mjs';

const SKILL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PIPELINE_CLI = path.join(SKILL_ROOT, 'pipeline-run.mjs');
const HOOK_SCRIPT = path.join(SKILL_ROOT, 'hooks', 'tool-guard-hook.mjs');
const PLUGIN_DIR = path.join(SKILL_ROOT, 'plugin');

const BASE_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};
delete BASE_ENV.NODE_TEST_CONTEXT;
delete BASE_ENV.PASEO_AGENT_ID;
delete BASE_ENV.CLAUDECODE;
delete BASE_ENV.CODEX_THREAD_ID;
delete BASE_ENV.ANTIGRAVITY_CONVERSATION_ID;

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, env: BASE_ENV, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
}

function write(cwd, rel, content) {
  const p = path.join(cwd, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content, 'utf8');
}

function runCli(cwd, args, extraEnv = {}) {
  return spawnSync('node', [PIPELINE_CLI, ...args], {
    cwd,
    env: { ...BASE_ENV, ...extraEnv },
    encoding: 'utf8',
  });
}

function runHook(payload, extraEnv = {}) {
  const r = spawnSync('node', [HOOK_SCRIPT], {
    input: JSON.stringify(payload),
    env: { ...BASE_ENV, ...extraEnv },
    encoding: 'utf8',
  });
  const text = (r.stdout || '').trim();
  return { status: r.status, raw: text, stderr: r.stderr || '', parsed: text ? JSON.parse(text) : null };
}

function withSimulatedHumanTty(fn) {
  const markers = ['PASEO_AGENT_ID', 'CLAUDECODE', 'CODEX_THREAD_ID', 'ANTIGRAVITY_CONVERSATION_ID'];
  const savedEnv = Object.fromEntries(markers.map((k) => [k, process.env[k]]));
  const origIsTty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  try {
    for (const k of markers) delete process.env[k];
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    return fn();
  } finally {
    if (origIsTty) Object.defineProperty(process.stdin, 'isTTY', origIsTty);
    else delete process.stdin.isTTY;
    for (const k of markers) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  }
}

const gitDirOf = (cwd) => git(cwd, 'rev-parse', '--path-format=absolute', '--git-dir');

function makeRepo(t) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-sop-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repo = path.join(tmp, 'repo');
  const slices = path.join(tmp, 'slices');
  fs.mkdirSync(repo, { recursive: true });
  write(repo, 'package.json', JSON.stringify({ name: 'sop-demo', type: 'module', scripts: { test: 'node --test test/calc.test.mjs' } }));
  write(repo, 'src/calc.mjs', 'export const add = (a, b) => a + b;\n');
  write(repo, 'src/other.mjs', 'export const id = (x) => x;\n');
  write(repo, 'test/calc.test.mjs', 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { add } from "../src/calc.mjs";\ntest("add", () => assert.equal(add(1, 2), 3));\n');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'init');
  return { tmp, repo, slices };
}

function addFeatureWorktree(repo, branch) {
  const dir = path.join(path.dirname(repo), `wt-${branch.replace(/\W+/g, '-')}`);
  git(repo, 'worktree', 'add', '-q', '-b', branch, dir, 'main');
  return fs.realpathSync(dir);
}

function writeSpecChange(cwd, name, {
  scenarios = [
    { id: 'SCEN-DEMO-01', title: 'multiplies integers', when: 'multiply(2, 3) is called', then: 'it returns 6' },
  ],
  tasks = null,
} = {}) {
  write(cwd, `openspec/changes/${name}/.openspec.yaml`, 'schema: paseo-tier2\ncreated: 2026-12-20\n');
  const scenBlocks = scenarios.map((s) =>
    `#### Scenario: ${s.id} ${s.title}\n\n- **WHEN** ${s.when}\n- **THEN** ${s.then}\n`
  ).join('\n');
  write(cwd, `openspec/changes/${name}/specs/core/spec.md`,
    `## Purpose\n\nEnsure separation of powers test fixture validates real behavior.\n\n## ADDED Requirements\n\n### Requirement: Multiply Behavior\n\nThe system SHALL multiply two numbers accurately.\n\n${scenBlocks}`);
  const scenIds = scenarios.map((s) => s.id).join(', ');
  write(cwd, `openspec/changes/${name}/baseline-facts.md`, '# Baseline Facts\n\n## Verified Code Facts\n- `src/calc.mjs:1` provides add(a, b) before change.\n');
  const taskBody = tasks ?? `# Tier 2 Tasks\n\n- [ ] 0.1 T-00 Write failing Red acceptance tests\n  - Depends on: none\n  - Write scope: test/multiply.test.mjs\n  - Entry: \`node --test test/multiply.test.mjs\`\n  - Verify with: \`node --test test/multiply.test.mjs\`\n  - Scenarios: ${scenIds}\n\n- [ ] 1.1 T-01 Implement multiply\n  - Depends on: T-00\n  - Write scope: src/calc.mjs\n  - Entry: src/calc.mjs\n  - Verify with: \`node --test test/multiply.test.mjs\`\n  - Scenarios: ${scenIds}\n`;
  const withSeams = /^##\s+Design Seams\b/m.test(taskBody) ? taskBody : taskBody.replace(/^(#.*\n)/, '$1\n## Design Seams\n- **Reused owners:** src/calc.mjs\n- **Shared interface / seam:** calc()\n- **Out of scope:** test fixtures\n\n');
  write(cwd, `openspec/changes/${name}/tasks.md`, withSeams);
}

function transpilePluginModules(t) {
  const req = createRequire(path.join(PLUGIN_DIR, 'package.json'));
  const ts = req('typescript');
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-sop-plugin-'));
  t.after(() => fs.rmSync(outDir, { recursive: true, force: true }));
  fs.symlinkSync(path.join(PLUGIN_DIR, 'node_modules'), path.join(outDir, 'node_modules'));
  fs.mkdirSync(path.join(outDir, 'server'));
  fs.copyFileSync(path.join(PLUGIN_DIR, 'server', 'roles.json'), path.join(outDir, 'server', 'roles.json'));
  fs.copyFileSync(path.join(PLUGIN_DIR, 'server', 'policy.json'), path.join(outDir, 'server', 'policy.json'));
  for (const name of ['config', 'state', 'guards', 'merge-train', 'scheduler', 'watchdog', 'tools']) {
    const src = fs.readFileSync(path.join(PLUGIN_DIR, 'server', `${name}.ts`), 'utf8');
    const out = ts.transpileModule(src, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    });
    fs.writeFileSync(path.join(outDir, 'server', `${name}.js`), out.outputText, 'utf8');
  }
  return {
    cfg: req(path.join(outDir, 'server', 'config.js')),
    state: req(path.join(outDir, 'server', 'state.js')),
    guards: req(path.join(outDir, 'server', 'guards.js')),
    mergeTrain: req(path.join(outDir, 'server', 'merge-train.js')),
    watchdog: req(path.join(outDir, 'server', 'watchdog.js')),
    tools: req(path.join(outDir, 'server', 'tools.js')),
  };
}

test('SCEN-SOP-01: post-hoc spec binding and silent spec drift are blocked while checkbox ticks preserve specHash', (t) => {
  const { repo, slices } = makeRepo(t);

  // Part A: feature branch with pre-existing non-openspec/ source edit MUST fail bind-change (code 47, SPEC_AFTER_CODE)
  const lateWt = addFeatureWorktree(repo, 'feat/spec-after-code');
  writeSpecChange(lateWt, 'sop-late');
  write(lateWt, 'src/calc.mjs', 'export const add = (a, b) => a + b;\nexport const mul = (a, b) => a * b;\n');
  git(lateWt, 'add', '.');
  git(lateWt, 'commit', '-qm', 'feat: code before spec');

  const lateBind = runCli(lateWt, ['bind-change', 'sop-late', '--json']);
  assert.equal(lateBind.status, 47, lateBind.stderr + lateBind.stdout);
  assert.match(lateBind.stdout + lateBind.stderr, /SPEC_AFTER_CODE/);

  // Part B: dirty non-openspec/ edit also blocks bind-change
  const dirtyWt = addFeatureWorktree(repo, 'feat/spec-dirty-code');
  writeSpecChange(dirtyWt, 'sop-dirty');
  git(dirtyWt, 'add', 'openspec');
  git(dirtyWt, 'commit', '-qm', 'spec only');
  write(dirtyWt, 'src/other.mjs', 'export const id = (x) => x + 1;\n');
  const dirtyBind = runCli(dirtyWt, ['bind-change', 'sop-dirty', '--json']);
  assert.equal(dirtyBind.status, 47, dirtyBind.stderr + dirtyBind.stdout);
  assert.match(dirtyBind.stdout + dirtyBind.stderr, /SPEC_AFTER_CODE/);

  // Part C: clean spec-first binding persists deterministic checkbox-normalized specHash
  const featWt = addFeatureWorktree(repo, 'feat/sop-01');
  writeSpecChange(featWt, 'sop-clean');
  git(featWt, 'add', 'openspec');
  git(featWt, 'commit', '-qm', 'docs(openspec): freeze sop-clean');

  assert.equal(typeof openspec.computeSpecHash, 'function', 'computeSpecHash must be exported');
  const hashBefore = openspec.computeSpecHash(path.join(featWt, 'openspec/changes/sop-clean'));
  assert.match(hashBefore, /^[a-f0-9]{64}$/);

  const cleanBind = runCli(featWt, ['bind-change', 'sop-clean', '--json']);
  assert.equal(cleanBind.status, 0, cleanBind.stderr + cleanBind.stdout);
  const binding = openspec.readChangeBinding(gitDirOf(featWt));
  assert.equal(binding.mode, 'openspec');
  assert.equal(binding.change, 'sop-clean');
  assert.equal(binding.specHash, hashBefore);
  assert.deepEqual(binding.immutableTests, []);

  // Ticking checkbox [ ] -> [x] preserves specHash
  const tasksPath = path.join(featWt, 'openspec/changes/sop-clean/tasks.md');
  const origTasks = fs.readFileSync(tasksPath, 'utf8');
  fs.writeFileSync(tasksPath, origTasks.replace('- [ ] 0.1 T-00', '- [x] 0.1 T-00'), 'utf8');
  assert.equal(openspec.computeSpecHash(path.join(featWt, 'openspec/changes/sop-clean')), hashBefore);
  git(featWt, 'add', 'openspec');
  git(featWt, 'commit', '-qm', 'chore(openspec): tick T-00');

  // Editing spec.md invalidates specHash -> dispatch-slice and tier2-verify fail code 47 SPEC_DRIFT
  const specPath = path.join(featWt, 'openspec/changes/sop-clean/specs/core/spec.md');
  fs.writeFileSync(specPath, fs.readFileSync(specPath, 'utf8') + '\n<!-- drifted -->\nExtra unapproved clause.\n', 'utf8');
  git(featWt, 'add', 'openspec');
  git(featWt, 'commit', '-qm', 'docs: silent spec drift');

  assert.notEqual(openspec.computeSpecHash(path.join(featWt, 'openspec/changes/sop-clean')), hashBefore);

  const driftedDispatch = dispatchSlice({
    slug: 'after-drift', goal: 'write red test', scope: ['test/multiply.test.mjs'],
    role: 'ceshi', task: 'T-00', cwd: featWt, worktreeRoot: slices, prepareOnly: true,
  });
  assert.equal(driftedDispatch.ok, false);
  assert.equal(driftedDispatch.code, 47);
  assert.match(driftedDispatch.error, /SPEC_DRIFT/);

  const driftedVerify = runCli(featWt, ['tier2-verify', 'main', '--verify', 'node --test test/calc.test.mjs', '--json']);
  assert.equal(driftedVerify.status, 47, driftedVerify.stderr + driftedVerify.stdout);
  assert.match(driftedVerify.stdout + driftedVerify.stderr, /SPEC_DRIFT/);
});

test('SCEN-SOP-02: ceshi rejects non-test scope, rejects premature exit 0, and records landed Red tests in immutableTests', async (t) => {
  const { repo, slices } = makeRepo(t);
  const featWt = addFeatureWorktree(repo, 'feat/sop-02');
  writeSpecChange(featWt, 'sop-red');
  git(featWt, 'add', 'openspec');
  git(featWt, 'commit', '-qm', 'docs(openspec): freeze sop-red');
  assert.equal(runCli(featWt, ['bind-change', 'sop-red', '--json']).status, 0);

  // Non-test file in ceshi scope MUST be rejected with code 2
  const badScope = dispatchSlice({
    slug: 'ceshi-bad-scope', goal: 'sneak prod edit', scope: ['src/calc.mjs'],
    role: 'ceshi', task: 'T-00', cwd: featWt, worktreeRoot: slices, prepareOnly: true,
  });
  assert.equal(badScope.ok, false);
  assert.equal(badScope.code, 2);

  // Dispatch valid test-only ceshi slice
  const redSlice = dispatchSlice({
    slug: 'ceshi-red', goal: 'write failing red tests', scope: ['test/multiply.test.mjs'],
    role: 'ceshi', task: 'T-00', cwd: featWt, worktreeRoot: slices, prepareOnly: true,
  });
  assert.equal(redSlice.ok, true, redSlice.error);
  assert.equal(redSlice.role, 'ceshi');

  // Prematurely passing test (exit 0) MUST be rejected with RED_TEST_PASSED_PREMATURELY
  write(redSlice.worktree, 'test/multiply.test.mjs',
    'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("SCEN-DEMO-01 fake pass", () => assert.equal(1, 1));\n');
  git(redSlice.worktree, 'add', 'test/multiply.test.mjs');
  git(redSlice.worktree, 'commit', '-qm', 'test: fake passing red test');

  const fakeLand = await landSlice({
    branch: redSlice.branch, base: 'feat/sop-02',
    verify: ['node --test test/multiply.test.mjs'], cwd: featWt,
  });
  assert.equal(fakeLand.ok, false);
  assert.match(fakeLand.error, /RED_TEST_PASSED_PREMATURELY/);

  // Broken-import / SyntaxError before assertions execute MUST be rejected with RED_TEST_EXECUTION_FAULT
  write(redSlice.worktree, 'test/multiply.test.mjs',
    'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { multiply } from "../src/calc.mjs";\ntest("SCEN-DEMO-01 broken import", () => assert.equal(multiply(2, 3), 6));\n');
  git(redSlice.worktree, 'add', 'test/multiply.test.mjs');
  git(redSlice.worktree, 'commit', '--amend', '-qm', 'test: broken named import syntax error');

  const syntaxLand = await landSlice({
    branch: redSlice.branch, base: 'feat/sop-02',
    verify: ['node --test test/multiply.test.mjs'], cwd: featWt,
  });
  assert.equal(syntaxLand.ok, false);
  assert.equal(syntaxLand.code, 48);
  assert.equal(syntaxLand.reasonCode, 'RED_TEST_EXECUTION_FAULT');
  assert.match(syntaxLand.error, /RED_TEST_EXECUTION_FAULT/);

  // Real failing Red test tracing SCEN-DEMO-01 lands cleanly and populates immutableTests
  write(redSlice.worktree, 'test/multiply.test.mjs',
    'import test from "node:test";\nimport assert from "node:assert/strict";\nimport * as calc from "../src/calc.mjs";\ntest("SCEN-DEMO-01 multiplies integers", () => { assert.equal(typeof calc.multiply, "function"); assert.equal(calc.multiply(2, 3), 6); });\n');
  git(redSlice.worktree, 'add', 'test/multiply.test.mjs');
  git(redSlice.worktree, 'commit', '--amend', '-qm', 'test(T-00): real failing red oracle');

  const realLand = await landSlice({
    branch: redSlice.branch, base: 'feat/sop-02',
    verify: ['node --test test/multiply.test.mjs'], cleanup: true, cwd: featWt,
  });
  assert.equal(realLand.ok, true, realLand.error);
  const updatedBinding = openspec.readChangeBinding(gitDirOf(featWt));
  assert.deepEqual(updatedBinding.immutableTests, ['test/multiply.test.mjs']);
  assert.match(fs.readFileSync(path.join(featWt, 'openspec/changes/sop-red/tasks.md'), 'utf8'), /- \[x\] 0\.1 T-00/);

  // Auto-discovery with a TS package containing a passing `typecheck` script MUST ignore static checks and land the real Red test
  const tsRepo = makeRepo(t);
  write(tsRepo.repo, 'package.json', JSON.stringify({
    name: 'sop-ts-demo',
    type: 'module',
    scripts: {
      test: 'node --test test/calc.test.mjs',
      typecheck: 'node -e "process.exit(0)"',
    },
  }));
  write(tsRepo.repo, 'tsconfig.json', JSON.stringify({ compilerOptions: { noEmit: true } }));
  git(tsRepo.repo, 'add', 'package.json', 'tsconfig.json');
  git(tsRepo.repo, 'commit', '-qm', 'chore: add typecheck script and tsconfig');
  const tsFeat = addFeatureWorktree(tsRepo.repo, 'feat/sop-02-ts');
  writeSpecChange(tsFeat, 'sop-red-ts');
  git(tsFeat, 'add', 'openspec');
  git(tsFeat, 'commit', '-qm', 'docs(openspec): freeze sop-red-ts');
  assert.equal(runCli(tsFeat, ['bind-change', 'sop-red-ts', '--json']).status, 0);

  const tsRedSlice = dispatchSlice({
    slug: 'ceshi-ts-auto', goal: 'write failing red test with typecheck present', scope: ['test/multiply.test.mjs'],
    role: 'ceshi', task: 'T-00', cwd: tsFeat, worktreeRoot: tsRepo.slices, prepareOnly: true,
  });
  assert.equal(tsRedSlice.ok, true, tsRedSlice.error);
  write(tsRedSlice.worktree, 'test/multiply.test.mjs',
    'import test from "node:test";\nimport assert from "node:assert/strict";\nimport * as calc from "../src/calc.mjs";\ntest("SCEN-DEMO-01 ts red", () => { assert.equal(typeof calc.multiply, "function"); assert.equal(calc.multiply(2, 3), 6); });\n');
  git(tsRedSlice.worktree, 'add', 'test/multiply.test.mjs');
  git(tsRedSlice.worktree, 'commit', '-qm', 'test(T-00): real failing red oracle');

  const autoLand = await landSlice({
    branch: tsRedSlice.branch, base: 'feat/sop-02-ts',
    verify: [], cleanup: true, cwd: tsFeat,
  });
  assert.equal(autoLand.ok, true, autoLand.error);
  assert.ok(autoLand.redVerifyResults.length >= 1);
  assert.equal(autoLand.redVerifyResults.some((r) => /typecheck/i.test(r.command)), false);
  assert.deepEqual(openspec.readChangeBinding(gitDirOf(tsFeat)).immutableTests, ['test/multiply.test.mjs']);
});

test('SCEN-SOP-03: implementers blocked before Red oracle, locked out of immutableTests, while ceshi and Tier 2-Lite remain unaffected', async (t) => {
  const { repo, slices } = makeRepo(t);
  const featWt = addFeatureWorktree(repo, 'feat/sop-03');
  writeSpecChange(featWt, 'sop-lock');
  git(featWt, 'add', 'openspec');
  git(featWt, 'commit', '-qm', 'docs(openspec): freeze sop-lock');
  assert.equal(runCli(featWt, ['bind-change', 'sop-lock', '--strict-tdd', '--json']).status, 0);

  // Under --strict-tdd, before Red tests land, gongbu MUST fail code 48 RED_ORACLE_REQUIRED
  const preRed = dispatchSlice({
    slug: 'impl-early', goal: 'implement before red', scope: ['src/calc.mjs'],
    role: 'gongbu', task: 'T-01', cwd: featWt, worktreeRoot: slices, prepareOnly: true,
  });
  assert.equal(preRed.ok, false);
  assert.equal(preRed.code, 48);
  assert.match(preRed.error, /RED_ORACLE_REQUIRED/);

  // Land Red test via ceshi
  const red = dispatchSlice({
    slug: 'ceshi-lock', goal: 'red oracle', scope: ['test/multiply.test.mjs'],
    role: 'ceshi', task: 'T-00', cwd: featWt, worktreeRoot: slices, prepareOnly: true,
  });
  assert.equal(red.ok, true, red.error);
  write(red.worktree, 'test/multiply.test.mjs',
    'import test from "node:test";\nimport assert from "node:assert/strict";\nimport * as calc from "../src/calc.mjs";\ntest("SCEN-DEMO-01", () => { assert.equal(typeof calc.multiply, "function"); assert.equal(calc.multiply(2, 3), 6); });\n');
  git(red.worktree, 'add', 'test/multiply.test.mjs');
  git(red.worktree, 'commit', '-qm', 'test: red');
  const redLand = await landSlice({
    branch: red.branch, base: 'feat/sop-03',
    verify: ['node --test test/multiply.test.mjs'], cleanup: true, cwd: featWt,
  });
  assert.equal(redLand.ok, true, redLand.error);

  // Implementer requesting immutableTests file in --scope MUST fail code 48 IMMUTABLE_TEST_IN_SCOPE
  const overlap = dispatchSlice({
    slug: 'impl-overlap', goal: 'tamper test', scope: ['src/calc.mjs', 'test/multiply.test.mjs'],
    role: 'gongbu', task: 'T-01', cwd: featWt, worktreeRoot: slices, prepareOnly: true,
  });
  assert.equal(overlap.ok, false);
  assert.equal(overlap.code, 48);
  assert.match(overlap.error, /IMMUTABLE_TEST_IN_SCOPE/);

  // Valid implementer dispatch locks immutablePaths in paseo-task-guard.json
  const impl = dispatchSlice({
    slug: 'impl-ok', goal: 'implement multiply', scope: ['src/calc.mjs'],
    role: 'gongbu', task: 'T-01', cwd: featWt, worktreeRoot: slices, prepareOnly: true,
  });
  assert.equal(impl.ok, true, impl.error);
  const guard = readTaskGuard(gitDirOf(impl.worktree));
  assert.deepEqual(guard.immutablePaths, ['test/multiply.test.mjs']);

  // Out-of-band edit to immutable test file is rejected at land-slice (code 42)
  write(impl.worktree, 'src/calc.mjs', 'export const add = (a, b) => a + b;\nexport const multiply = (a, b) => a * b;\n');
  write(impl.worktree, 'test/multiply.test.mjs', 'import test from "node:test"; test("SCEN-DEMO-01 weakened", () => {});\n');
  git(impl.worktree, 'add', '.');
  git(impl.worktree, 'commit', '-qm', 'feat: tamper immutable test');

  const tamperLand = await landSlice({
    branch: impl.branch, base: 'feat/sop-03',
    verify: ['node --test test/multiply.test.mjs'], cwd: featWt,
  });
  assert.equal(tamperLand.ok, false);
  assert.equal(tamperLand.code, 42);

  // ceshi remains permitted to amend immutable test files
  git(repo, 'worktree', 'remove', '--force', impl.worktree);
  git(repo, 'branch', '-D', impl.branch);
  const amendRed = dispatchSlice({
    slug: 'ceshi-amend', goal: 'refine red oracle', scope: ['test/multiply.test.mjs'],
    role: 'ceshi', task: 'T-00', cwd: featWt, worktreeRoot: slices, prepareOnly: true,
  });
  assert.equal(amendRed.ok, true, amendRed.error);

  // Tier 2-Lite (mode === 'none') remains zero-friction without Red oracle
  const liteWt = addFeatureWorktree(repo, 'feat/sop-lite');
  assert.equal(runCli(liteWt, ['bind-change', '--none', 'mechanical refactor', '--json']).status, 0);
  const liteImpl = dispatchSlice({
    slug: 'lite-ok', goal: 'mechanical refactor', scope: ['src/other.mjs'],
    role: 'gongbu', cwd: liteWt, worktreeRoot: slices, prepareOnly: true,
  });
  assert.equal(liteImpl.ok, true, liteImpl.error);
});

test('SCEN-SOP-04: closure hard-fails untraced SCEN IDs, deleted immutableTests, and drifted specHash', async (t) => {
  const { repo, slices } = makeRepo(t);
  const featWt = addFeatureWorktree(repo, 'feat/sop-04');
  writeSpecChange(featWt, 'sop-close', {
    scenarios: [
      { id: 'SCEN-CL-01', title: 'first scenario', when: 'a runs', then: 'ok' },
      { id: 'SCEN-CL-02', title: 'second scenario', when: 'b runs', then: 'ok' },
    ],
    tasks: `# Tier 2 Tasks

- [ ] 0.1 T-00 Write failing Red acceptance tests
  - Depends on: none
  - Write scope: test/multiply.test.mjs
  - Entry: \`node --test test/multiply.test.mjs\`
  - Verify with: \`node --test test/multiply.test.mjs\`
  - Scenarios: SCEN-CL-01

- [ ] 1.1 T-01 Implement multiply
  - Depends on: T-00
  - Write scope: src/calc.mjs
  - Entry: src/calc.mjs
  - Verify with: \`node --test test/multiply.test.mjs\`
  - Scenarios: SCEN-CL-01, SCEN-CL-02
`,
  });
  git(featWt, 'add', 'openspec');
  git(featWt, 'commit', '-qm', 'docs(openspec): freeze sop-close');
  assert.equal(runCli(featWt, ['bind-change', 'sop-close', '--json']).status, 0);

  // Land Red test that ONLY traces SCEN-CL-01 (misses SCEN-CL-02)
  const red = dispatchSlice({
    slug: 'ceshi-c', goal: 'red test', scope: ['test/multiply.test.mjs'],
    role: 'ceshi', task: 'T-00', cwd: featWt, worktreeRoot: slices, prepareOnly: true,
  });
  assert.equal(red.ok, true, red.error);
  write(red.worktree, 'test/multiply.test.mjs',
    'import test from "node:test";\nimport assert from "node:assert/strict";\nimport * as calc from "../src/calc.mjs";\ntest("SCEN-CL-01", () => { assert.equal(typeof calc.multiply, "function"); assert.equal(calc.multiply(2, 3), 6); });\n');
  git(red.worktree, 'add', 'test/multiply.test.mjs');
  git(red.worktree, 'commit', '-qm', 'test: partial scen');
  const redLand = await landSlice({
    branch: red.branch, base: 'feat/sop-04',
    verify: ['node --test test/multiply.test.mjs'], cleanup: true, cwd: featWt,
  });
  assert.equal(redLand.ok, true, redLand.error);

  // Force all tasks checked to isolate SCEN traceability gate
  const tasksPath = path.join(featWt, 'openspec/changes/sop-close/tasks.md');
  fs.writeFileSync(tasksPath, fs.readFileSync(tasksPath, 'utf8').replace(/- \[ \]/g, '- [x]'), 'utf8');
  write(featWt, 'src/calc.mjs', 'export const add = (a, b) => a + b;\nexport const multiply = (a, b) => a * b;\n');
  git(featWt, 'add', '.');
  git(featWt, 'commit', '-qm', 'feat: implement multiply and check tasks');

  const untracedClosure = openspec.checkSpecClosure({
    cwd: featWt, base: 'main', head: 'HEAD', dir: path.join(featWt, 'openspec/changes/sop-close'),
  });
  assert.equal(untracedClosure.ok, false);
  assert.deepEqual(untracedClosure.untracedScenarios, ['SCEN-CL-02']);
  assert.match(untracedClosure.error, /SCEN-CL-02/);

  const vUntraced = runCli(featWt, ['tier2-verify', 'main', '--closure', '--verify', 'node --test test/multiply.test.mjs', '--json']);
  assert.notEqual(vUntraced.status, 0);
  assert.equal(JSON.parse(vUntraced.stdout).verdict, 'FAIL');
  assert.match(vUntraced.stdout, /SCEN-CL-02/);

  // Now trace SCEN-CL-02 in a different non-immutable test file and delete immutable test
  const binding = openspec.readChangeBinding(gitDirOf(featWt));
  if (!binding.immutableTests.includes('test/multiply.test.mjs')) {
    openspec.writeChangeBinding(gitDirOf(featWt), { ...binding, immutableTests: ['test/multiply.test.mjs'] });
  }
  write(featWt, 'test/extra.test.mjs', 'import test from "node:test"; test("SCEN-CL-01 SCEN-CL-02", () => {});\n');
  fs.rmSync(path.join(featWt, 'test/multiply.test.mjs'));
  git(featWt, 'add', '-A');
  git(featWt, 'commit', '-qm', 'test: delete immutable test');

  const vMissing = runCli(featWt, ['tier2-verify', 'main', '--closure', '--verify', 'node --test test/extra.test.mjs', '--json']);
  assert.notEqual(vMissing.status, 0);
  assert.equal(JSON.parse(vMissing.stdout).verdict, 'FAIL');
  assert.match(vMissing.stdout, /multiply\.test\.mjs/);

  // Restoring immutable test while drifting specHash must also fail closure (code 47, SPEC_DRIFT)
  write(featWt, 'test/multiply.test.mjs',
    'import test from "node:test";\nimport assert from "node:assert/strict";\nimport * as calc from "../src/calc.mjs";\ntest("SCEN-CL-01", () => { assert.equal(typeof calc.multiply, "function"); assert.equal(calc.multiply(2, 3), 6); });\n');
  const specPath = path.join(featWt, 'openspec/changes/sop-close/specs/core/spec.md');
  const origSpec = fs.readFileSync(specPath, 'utf8');
  fs.writeFileSync(specPath, origSpec + '\nSilent post-freeze edit.\n', 'utf8');
  git(featWt, 'add', '-A');
  git(featWt, 'commit', '-qm', 'docs: drift spec during closure');

  const vDrift = runCli(featWt, ['tier2-verify', 'main', '--closure', '--verify', 'node --test test/extra.test.mjs', '--json']);
  assert.equal(vDrift.status, 47, vDrift.stderr + vDrift.stdout);
  assert.equal(JSON.parse(vDrift.stdout).verdict, 'FAIL');
  assert.match(vDrift.stdout, /SPEC_DRIFT/);

  // Restore clean specHash and make multiply fail again; a narrowed `npm test -- test/other.test.mjs` MUST still run locked immutableTests
  fs.writeFileSync(specPath, origSpec, 'utf8');
  write(featWt, 'src/calc.mjs', 'export const add = (a, b) => a + b;\n');
  write(featWt, 'test/other.test.mjs', 'import test from "node:test"; test("other passes", () => {});\n');
  git(featWt, 'add', '-A');
  git(featWt, 'commit', '-qm', 'test: narrowed verify regression fixture');

  const vNarrow = runCli(featWt, ['tier2-verify', 'main', '--closure', '--verify', 'npm test -- test/other.test.mjs', '--json']);
  assert.notEqual(vNarrow.status, 0);
  const narrowData = JSON.parse(vNarrow.stdout);
  assert.equal(narrowData.verdict, 'FAIL');
  assert.ok(
    narrowData.verifyResults.some((r) => r.command.includes('test/multiply.test.mjs') && r.ok === false),
    `expected locked immutable test to execute and fail under narrowed verify command, got: ${JSON.stringify(narrowData.verifyResults)}`,
  );

  // Bare `npm test` (where package.json "test" only runs test/calc.test.mjs) MUST also still run locked immutableTests
  const vBare = runCli(featWt, ['tier2-verify', 'main', '--closure', '--verify', 'npm test', '--json']);
  assert.notEqual(vBare.status, 0);
  const bareData = JSON.parse(vBare.stdout);
  assert.equal(bareData.verdict, 'FAIL');
  assert.ok(
    bareData.verifyResults.some((r) => r.command.includes('test/multiply.test.mjs') && r.ok === false),
    `expected locked immutable test to execute and fail under bare npm test, got: ${JSON.stringify(bareData.verifyResults)}`,
  );

  // Uncovered unsupported-extension immutableTests file MUST fail closure with IMMUTABLE_TEST_UNVERIFIED
  write(featWt, 'test/custom.oracle', 'SCEN-CL-01 SCEN-CL-02\n');
  write(featWt, 'src/calc.mjs', 'export const add = (a, b) => a + b;\nexport const multiply = (a, b) => a * b;\n');
  const curBind = openspec.readChangeBinding(gitDirOf(featWt));
  openspec.writeChangeBinding(gitDirOf(featWt), { ...curBind, immutableTests: ['test/multiply.test.mjs', 'test/custom.oracle'] });
  git(featWt, 'add', '-A');
  git(featWt, 'commit', '-qm', 'test: unsupported extension immutable oracle');

  const vUnverified = runCli(featWt, ['tier2-verify', 'main', '--closure', '--verify', 'node --test test/multiply.test.mjs', '--json']);
  assert.notEqual(vUnverified.status, 0);
  const unvData = JSON.parse(vUnverified.stdout);
  assert.equal(unvData.verdict, 'FAIL');
  assert.match(JSON.stringify(unvData.specClosure), /IMMUTABLE_TEST_UNVERIFIED/);
  assert.match(JSON.stringify(unvData.specClosure), /custom\.oracle/);
});

test('SCEN-SOP-05: orchestrator direct edits outside openspec/ denied on bound feature worktree only', (t) => {
  const { repo } = makeRepo(t);
  const featWt = addFeatureWorktree(repo, 'feat/sop-05');
  writeSpecChange(featWt, 'sop-guard');
  git(featWt, 'add', 'openspec');
  git(featWt, 'commit', '-qm', 'docs(openspec): freeze sop-guard');
  assert.equal(runCli(featWt, ['bind-change', 'sop-guard', '--strict-tdd', '--json']).status, 0);

  // Write tool targeting src/ outside openspec/ -> denied with orchestrator_direct_code_edit under --strict-tdd
  const denyWrite = runHook({
    tool_name: 'Write',
    cwd: featWt,
    tool_input: { file_path: path.join(featWt, 'src/calc.mjs'), content: 'bad' },
  });
  assert.equal(denyWrite.parsed?.hookSpecificOutput?.permissionDecision, 'deny');
  assert.match(denyWrite.parsed?.hookSpecificOutput?.permissionDecisionReason || '', /slice_dispatch/);

  // Edit tool targeting test/ outside openspec/ -> denied
  const denyEdit = runHook({
    tool_name: 'Edit',
    cwd: featWt,
    tool_input: { file_path: path.join(featWt, 'test/calc.test.mjs'), old_string: '1', new_string: '2' },
  });
  assert.equal(denyEdit.parsed?.hookSpecificOutput?.permissionDecision, 'deny');

  // Mutating Bash targeting src/ outside openspec/ -> denied
  const denyBash = runHook({
    tool_name: 'Bash',
    cwd: featWt,
    tool_input: { command: 'echo "x" > src/calc.mjs' },
  });
  assert.equal(denyBash.parsed?.hookSpecificOutput?.permissionDecision, 'deny');

  // Write inside openspec/ -> allowed
  const allowSpec = runHook({
    tool_name: 'Write',
    cwd: featWt,
    tool_input: { file_path: path.join(featWt, 'openspec/changes/sop-guard/notes.md'), content: 'ok' },
  });
  assert.notEqual(allowSpec.parsed?.hookSpecificOutput?.permissionDecision, 'deny');

  // Primary checkout -> unrestricted
  const allowPrimary = runHook({
    tool_name: 'Write',
    cwd: repo,
    tool_input: { file_path: path.join(repo, 'src/calc.mjs'), content: 'ok' },
  });
  assert.notEqual(allowPrimary.parsed?.hookSpecificOutput?.permissionDecision, 'deny');

  // Tier 2-Lite (mode: none) linked worktree -> unrestricted
  const liteWt = addFeatureWorktree(repo, 'feat/sop-05-lite');
  assert.equal(runCli(liteWt, ['bind-change', '--none', 'mechanical cleanup', '--json']).status, 0);
  const allowLite = runHook({
    tool_name: 'Write',
    cwd: liteWt,
    tool_input: { file_path: path.join(liteWt, 'src/calc.mjs'), content: 'ok' },
  });
  assert.notEqual(allowLite.parsed?.hookSpecificOutput?.permissionDecision, 'deny');
});

test('SCEN-SOP-06: HUMAN_ACCEPT requires explicit non-vague reason (no bare 继续/ok) and extraRound allows 1 delta review on a new SHA', (t) => {
  const { repo } = makeRepo(t);
  const tip = git(repo, 'rev-parse', 'HEAD');

  // Hook denies HUMAN_ACCEPT with missing, short, or bare continuation reasons
  for (const badCmd of [
    `node pipeline-run.mjs record-review --mode tier2 --verdict HUMAN_ACCEPT --sha ${tip}`,
    `node pipeline-run.mjs record-review --mode tier2 --verdict HUMAN_ACCEPT --sha ${tip} --reason "继续"`,
    `node pipeline-run.mjs record-review --mode tier2 --verdict HUMAN_ACCEPT --sha ${tip} --reason "ok"`,
    `node pipeline-run.mjs record-review --mode tier2 --verdict HUMAN_ACCEPT --sha ${tip} --reason "accepted"`,
  ]) {
    const denyHook = runHook({ tool_name: 'Bash', cwd: repo, tool_input: { command: badCmd } });
    assert.equal(denyHook.parsed?.hookSpecificOutput?.permissionDecision, 'deny', `expected deny for: ${badCmd}`);
    assert.match(denyHook.parsed?.hookSpecificOutput?.permissionDecisionReason || '', /HUMAN_ACCEPT/);
  }

  // Hook allows HUMAN_ACCEPT with explicit acceptance reason (>=10 chars, not bare continuation)
  const allowHook = runHook({
    tool_name: 'Bash',
    cwd: repo,
    tool_input: { command: `node pipeline-run.mjs record-review --mode tier2 --verdict HUMAN_ACCEPT --sha ${tip} --reason "User explicitly accepted remaining edge case in chat"` },
  });
  assert.notEqual(allowHook.parsed?.hookSpecificOutput?.permissionDecision, 'deny');

  // Direct JS call with missing/short/bare reason throws and writes nothing
  const ledgerPath = path.join(gitDirOf(repo), 'paseo-reviews.jsonl');
  for (const badReason of ['', '继续', 'ok', 'accepted']) {
    assert.throws(
      () => recordReview({ cwd: repo, mode: 'tier2', verdict: 'HUMAN_ACCEPT', sha: tip, reason: badReason }),
      /explicit --reason/i,
    );
  }
  assert.equal(fs.existsSync(ledgerPath), false);

  // CLI in non-TTY / agent env MUST also reject vague reason
  const cliVague = runCli(repo, ['record-review', '--mode', 'tier2', '--verdict', 'HUMAN_ACCEPT', '--sha', tip, '--reason', '继续', '--json'], {
    PASEO_AGENT_ID: 'agent-123',
  });
  assert.notEqual(cliVague.status, 0);
  assert.equal(fs.existsSync(ledgerPath), false);

  // Extra-round rule: 2 BLOCKED verdicts exhaust default budget
  assert.equal(recordReview({ cwd: repo, mode: 'tier2', verdict: 'BLOCKED', reviewer: 'anchasi-1', sha: tip, reason: 'r1 blocker' }).ok, true);
  assert.equal(recordReview({ cwd: repo, mode: 'tier2', verdict: 'BLOCKED', reviewer: 'anchasi-2', sha: tip, reason: 'r2 blocker' }).ok, true);
  // Same SHA cannot use extraRound
  assert.throws(
    () => recordReview({ cwd: repo, mode: 'tier2', verdict: 'PASS', reviewer: 'anchasi-3', sha: tip, extraRound: true }),
    /new commit SHA|distinct/i,
  );
  // New repair commit SHA succeeds with extraRound: true
  write(repo, 'src/calc.mjs', 'export const add = (a, b) => a + b;\nexport const extra = 1;\n');
  git(repo, 'add', 'src/calc.mjs');
  git(repo, 'commit', '-qm', 'fix: address R2 blocker');
  const tip2 = git(repo, 'rev-parse', 'HEAD');
  const extraPass = recordReview({ cwd: repo, mode: 'tier2', verdict: 'PASS', reviewer: 'anchasi-3', sha: tip2, extraRound: true });
  assert.equal(extraPass.ok, true);
  assert.equal(extraPass.verdict, 'PASS');

  // If the 3rd round is also BLOCKED, a 4th round is refused even with extraRound: true
  assert.equal(recordReview({ cwd: repo, mode: 'tier2', verdict: 'BLOCKED', reviewer: 'a1', sha: tip, reason: 'r1 again' }).ok, true);
  assert.equal(recordReview({ cwd: repo, mode: 'tier2', verdict: 'BLOCKED', reviewer: 'a2', sha: tip, reason: 'r2 again' }).ok, true);
  assert.equal(recordReview({ cwd: repo, mode: 'tier2', verdict: 'BLOCKED', reviewer: 'a3', sha: tip2, reason: 'r3 again', extraRound: true }).ok, true);
  write(repo, 'src/calc.mjs', 'export const add = (a, b) => a + b;\nexport const extra = 2;\n');
  git(repo, 'add', 'src/calc.mjs');
  git(repo, 'commit', '-qm', 'fix: third attempt');
  const tip3 = git(repo, 'rev-parse', 'HEAD');
  assert.throws(
    () => recordReview({ cwd: repo, mode: 'tier2', verdict: 'PASS', reviewer: 'a4', sha: tip3, extraRound: true }),
    /hard cap|exhausted|exactly 2/i,
  );

  // Explicit HUMAN_ACCEPT works directly from non-TTY chat/agent CLI when reason is explicit (>=10 chars, non-vague)
  const cliAccepted = runCli(repo, ['record-review', '--mode', 'tier2', '--verdict', 'HUMAN_ACCEPT', '--sha', tip3, '--reason', 'User explicitly accepted remaining low-risk issue in chat', '--json'], {
    PASEO_AGENT_ID: 'agent-123',
  });
  assert.equal(cliAccepted.status, 0, cliAccepted.stderr + cliAccepted.stdout);
  assert.equal(JSON.parse(cliAccepted.stdout).verdict, 'HUMAN_ACCEPT');
});

test('SCEN-SOP-06 admission: extraRound snapshot passes plugin checkAdmission and tool-guard-hook only for new SHA at 2 BLOCKED', (t) => {
  const { repo } = makeRepo(t);
  const featWt = addFeatureWorktree(repo, 'feat/sop-extra-admission');
  const tip1 = git(featWt, 'rev-parse', 'HEAD');
  assert.equal(recordReview({ cwd: featWt, mode: 'tier2', verdict: 'BLOCKED', reviewer: 'a1', sha: tip1, reason: 'r1 blocker' }).ok, true);
  assert.equal(recordReview({ cwd: featWt, mode: 'tier2', verdict: 'BLOCKED', reviewer: 'a2', sha: tip1, reason: 'r2 blocker' }).ok, true);

  write(featWt, 'src/calc.mjs', 'export const add = (a, b) => a + b;\nexport const fixed = true;\n');
  git(featWt, 'add', 'src/calc.mjs');
  git(featWt, 'commit', '-qm', 'fix: repair R2 blocker');
  const tip2 = git(featWt, 'rev-parse', 'HEAD');

  const { state, guards } = transpilePluginModules(t);
  const store = new state.ControlStateStore(path.join(path.dirname(repo), 'admission-state.json'));

  // Without extraRound snapshot guard, checkAdmission MUST reject reviewer on featWt
  assert.throws(
    () => guards.checkAdmission(featWt, { access: 'reviewer', isOrchestrator: false }, store),
    /review_budget_exceeded|review budget exhausted/i,
  );

  // prepareReviewSnapshot with extraRound: true writes extraRound: true into snapshot guard
  const snap = prepareReviewSnapshot(featWt, tip2, { extraRound: true });
  t.after(() => { try { releaseReviewSnapshot(snap); } catch {} });
  const snapGuard = readTaskGuard(gitDirOf(snap));
  assert.equal(snapGuard?.extraRound, true);
  assert.equal(snapGuard?.reviewSha, tip2);

  // Plugin checkAdmission MUST allow reviewer on the extraRound snapshot
  assert.doesNotThrow(() =>
    guards.checkAdmission(snap, { access: 'reviewer', isOrchestrator: false }, store),
  );

  // Claude local tool-guard-hook MUST allow mcp__paseo__create_agent on the extraRound snapshot
  const paseoHome = fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-extra-home-'));
  t.after(() => fs.rmSync(paseoHome, { recursive: true, force: true }));
  write(paseoHome, 'projects/workspaces.json', JSON.stringify([{ workspaceId: 'wks_snap', cwd: snap, worktreeRoot: snap }]));
  write(paseoHome, 'config.json', JSON.stringify({ daemon: { agentProfiles: [{ id: 'agent_profile_anchasi', name: '审查（按察司）', provider: 'codex', model: 'gpt', modeId: 'full-access' }] } }));
  const hookAllow = runHook({
    tool_name: 'mcp__paseo__create_agent',
    cwd: featWt,
    tool_input: { provider: 'anchasi', title: '[Review] extra round', initialPrompt: 'review', workspaceId: 'wks_snap' },
  }, { PASEO_HOME: paseoHome });
  assert.notEqual(hookAllow.parsed?.hookSpecificOutput?.permissionDecision, 'deny');

  // If 3rd round is also BLOCKED, checkAdmission and tool-guard-hook MUST deny even with extraRound: true
  assert.equal(recordReview({ cwd: snap, mode: 'tier2', verdict: 'BLOCKED', reviewer: 'a3', sha: tip2, reason: 'r3 blocker', extraRound: true }).ok, true);
  write(featWt, 'src/calc.mjs', 'export const add = (a, b) => a + b;\nexport const attempt = 4;\n');
  git(featWt, 'add', 'src/calc.mjs');
  git(featWt, 'commit', '-qm', 'fix: attempt 4');
  const tip3 = git(featWt, 'rev-parse', 'HEAD');
  assert.throws(() => prepareReviewSnapshot(featWt, tip3, { extraRound: true }), /hard cap|exactly 2|exhausted/i);
  assert.throws(
    () => guards.checkAdmission(featWt, { access: 'reviewer', isOrchestrator: false }, store),
    /hard cap|review_budget_exceeded|review budget exhausted/i,
  );
  // Hook on featWt without extraRound snapshot denies reviewer
  write(paseoHome, 'projects/workspaces.json', JSON.stringify([{ workspaceId: 'wks_feat', cwd: featWt, worktreeRoot: featWt }]));
  const hookDeny = runHook({
    tool_name: 'mcp__paseo__create_agent',
    cwd: featWt,
    tool_input: { provider: 'anchasi', title: '[Review] round 4', initialPrompt: 'review', workspaceId: 'wks_feat' },
  }, { PASEO_HOME: paseoHome });
  assert.equal(hookDeny.parsed?.hookSpecificOutput?.permissionDecision, 'deny');
});

test('SCEN-SOP-07: plugin slice_dispatch accepts role ceshi and wave_status exposes specFrozen and immutableTests', async (t) => {
  const { repo } = makeRepo(t);
  const featWt = addFeatureWorktree(repo, 'feat/sop-07');
  writeSpecChange(featWt, 'sop-plugin');
  git(featWt, 'add', 'openspec');
  git(featWt, 'commit', '-qm', 'docs(openspec): freeze sop-plugin');
  assert.equal(runCli(featWt, ['bind-change', 'sop-plugin', '--json']).status, 0);

  const { cfg, state, mergeTrain, tools } = transpilePluginModules(t);
  const stateFile = path.join(path.dirname(repo), 'control-state.json');
  const store = new state.ControlStateStore(stateFile);
  const mt = new mergeTrain.MergeTrain(store);
  const toolList = tools.createPipelineTools(store, mt);
  const dispatchTool = toolList.find((x) => x.name === 'slice_dispatch');
  const waveTool = toolList.find((x) => x.name === 'wave_status');

  // slice_dispatch Zod schema accepts role: "ceshi"
  const parsedCeshi = dispatchTool.input.safeParse({
    slug: 'red-oracle', goal: 'write failing tests', scope: ['test/multiply.test.mjs'], role: 'ceshi', task: 'T-00', cwd: featWt,
  });
  assert.equal(parsedCeshi.success, true, 'slice_dispatch must accept role: "ceshi"');

  // wave_status exposes specFrozen and immutableTests under boundChange
  const status = await waveTool.execute(
    waveTool.input.parse({ cwd: featWt }),
    { agent: { id: 'orch', cwd: featWt }, paseo: {}, signal: new AbortController().signal },
  );
  assert.equal(status.structuredContent.boundChange.mode, 'openspec');
  assert.equal(status.structuredContent.boundChange.change, 'sop-plugin');
  assert.equal(status.structuredContent.boundChange.specFrozen, true);
  assert.deepEqual(status.structuredContent.boundChange.immutableTests, []);

  // readBoundChange reflects updated immutableTests
  const bound = cfg.readBoundChange(gitDirOf(featWt));
  assert.equal(bound.specFrozen, true);
  assert.deepEqual(bound.immutableTests, []);
});

test('severity-gated 2->3 hard cap: P2-only PASS, fail-safe escalation, convergence auto round 3, and absolute cap at 3', async (t) => {
  const { parseReviewVerdict } = await import('../lib/paseo.mjs');
  const { state, guards, watchdog } = transpilePluginModules(t);

  // 1. Parser checks across JS (lib/paseo.mjs) and TS (plugin/server/watchdog.ts)
  const p2OnlyText = [
    'PASS',
    "Advisory evidence for the human's merge decision, not an autonomous loop; an unresolved BLOCKED verdict requires explicit human acceptance or fix before merge.",
    'Counts: P0=0 P1=0 P2=2',
    'P2 Advisories (non-blocking): minor hint wording.',
  ].join('\n');
  for (const fn of [parseReviewVerdict, watchdog.parseReviewVerdictText]) {
    const rPass = fn(p2OnlyText);
    assert.equal(rPass.verdict, 'PASS');
    assert.deepEqual(rPass.counts, { p0: 0, p1: 0, p2: 2 });

    // Fail-safe: reviewer says PASS while declaring P1=1 -> escalated to BLOCKED
    const rEsc = fn('PASS\nAdvisory...\nCounts: P0=0 P1=1 P2=0\n');
    assert.equal(rEsc.verdict, 'BLOCKED');
    assert.deepEqual(rEsc.counts, { p0: 0, p1: 1, p2: 0 });

    // Fenced code blocks must not hijack Counts parsing (including longer closing fences)
    const rFence = fn('PASS\nAdvisory...\n```\nCounts: P0=9 P1=9 P2=9\n```\nCounts: P0=0 P1=0 P2=1\n');
    assert.equal(rFence.verdict, 'PASS');
    assert.deepEqual(rFence.counts, { p0: 0, p1: 0, p2: 1 });

    const rUnequalFence = fn('PASS\n```text\nexample\n````\nCounts: P0=0 P1=1 P2=0\n');
    assert.equal(rUnequalFence.verdict, 'BLOCKED');
    assert.deepEqual(rUnequalFence.counts, { p0: 0, p1: 1, p2: 0 });

    // JSON verdict + counts supported identically in JS and TS parsers
    const rJsonPass = fn(JSON.stringify({ verdict: 'PASS', counts: { p0: 0, p1: 0, p2: 2 } }));
    assert.equal(rJsonPass.verdict, 'PASS');
    assert.deepEqual(rJsonPass.counts, { p0: 0, p1: 0, p2: 2 });

    const rJsonEsc = fn(JSON.stringify({ verdict: 'PASS', counts: { p0: 0, p1: 1, p2: 0 } }));
    assert.equal(rJsonEsc.verdict, 'BLOCKED');
    assert.deepEqual(rJsonEsc.counts, { p0: 0, p1: 1, p2: 0 });
  }

  // 2. Non-converging / P0 / P1>1 sequences MUST stop at 2 rounds
  const { repo } = makeRepo(t);
  const store = new state.ControlStateStore(path.join(path.dirname(repo), 'sev-state.json'));

  const makeBranch = (name) => {
    const wt = addFeatureWorktree(repo, name);
    const s1 = git(wt, 'rev-parse', 'HEAD');
    const advance = (tag) => {
      write(wt, 'src/calc.mjs', `export const v = '${name}-${tag}';\n`);
      git(wt, 'add', '.'); git(wt, 'commit', '-qm', `fix ${tag}`);
      return git(wt, 'rev-parse', 'HEAD');
    };
    return { wt, s1, advance };
  };

  for (const [slug, c1, c2] of [
    ['feat/non-conv', { p0: 0, p1: 2, p2: 0 }, { p0: 0, p1: 2, p2: 0 }],
    ['feat/p0-left', { p0: 0, p1: 2, p2: 0 }, { p0: 1, p1: 0, p2: 0 }],
    ['feat/p1-gt1', { p0: 0, p1: 3, p2: 0 }, { p0: 0, p1: 2, p2: 0 }],
  ]) {
    const b = makeBranch(slug);
    assert.equal(recordReview({ cwd: b.wt, mode: 'tier2', verdict: 'BLOCKED', reviewer: 'a1', sha: b.s1, counts: c1 }).budgetExhausted, false);
    const s2 = b.advance('2');
    const r2 = recordReview({ cwd: b.wt, mode: 'tier2', verdict: 'BLOCKED', reviewer: 'a2', sha: s2, counts: c2 });
    assert.equal(r2.budgetExhausted, true, `${slug} must exhaust at round 2`);
    assert.equal(r2.converging, false, `${slug} must not be converging`);
    const s3 = b.advance('3');
    assert.throws(() => prepareReviewSnapshot(b.wt, s3), /budget exhausted/i);
  }

  // 3. Converging sequence (0 P0, P1 2->1) unlocks auto round 3 on NEW SHA across CLI, plugin, and hook
  const conv = makeBranch('feat/converging-pass');
  assert.equal(recordReview({ cwd: conv.wt, mode: 'tier2', verdict: 'BLOCKED', reviewer: 'a1', sha: conv.s1, counts: { p0: 0, p1: 2, p2: 1 } }).budgetExhausted, false);
  const convS2 = conv.advance('2');
  const convR2 = recordReview({ cwd: conv.wt, mode: 'tier2', verdict: 'BLOCKED', reviewer: 'a2', sha: convS2, counts: { p0: 0, p1: 1, p2: 0 } });
  assert.equal(convR2.converging, true);
  assert.equal(convR2.effectiveMaxRounds, 3);
  assert.equal(convR2.budgetExhausted, false);

  // Same SHA cannot reuse round 3
  assert.throws(() => prepareReviewSnapshot(conv.wt, convS2), /budget exhausted/i);

  // New SHA auto-allows round 3 without extraRound flag
  const convS3 = conv.advance('3');
  const snap3 = prepareReviewSnapshot(conv.wt, convS3);
  t.after(() => { try { releaseReviewSnapshot(snap3); } catch {} });
  assert.equal(readTaskGuard(gitDirOf(snap3))?.extraRound, undefined, 'auto converged round 3 must not need manual extraRound flag');
  assert.doesNotThrow(() => guards.checkAdmission(snap3, { access: 'reviewer', isOrchestrator: false }, store));

  const paseoHome = fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-conv-home-'));
  t.after(() => fs.rmSync(paseoHome, { recursive: true, force: true }));
  write(paseoHome, 'projects/workspaces.json', JSON.stringify([{ workspaceId: 'wks_conv', cwd: snap3, worktreeRoot: snap3 }]));
  write(paseoHome, 'config.json', JSON.stringify({ daemon: { agentProfiles: [{ id: 'agent_profile_anchasi', name: '审查（按察司）', provider: 'codex', model: 'gpt', modeId: 'full-access' }] } }));
  const hookAllow = runHook({
    tool_name: 'mcp__paseo__create_agent',
    cwd: conv.wt,
    tool_input: { provider: 'anchasi', title: '[Review] converged round 3', initialPrompt: 'review', workspaceId: 'wks_conv' },
  }, { PASEO_HOME: paseoHome });
  assert.notEqual(hookAllow.parsed?.hookSpecificOutput?.permissionDecision, 'deny');

  // Round 3 PASS resets active blocked count
  const convPass = recordReview({ cwd: snap3, mode: 'tier2', verdict: 'PASS', reviewer: 'a3', sha: convS3, counts: { p0: 0, p1: 0, p2: 1 } });
  assert.equal(convPass.blockedRounds, 0);
  assert.equal(convPass.budgetExhausted, false);

  // 4. Hard cap at 3: if converged round 3 is still BLOCKED, round 4 is forbidden even with extraRound: true
  const cap = makeBranch('feat/hard-cap-3');
  recordReview({ cwd: cap.wt, mode: 'tier2', verdict: 'BLOCKED', reviewer: 'a1', sha: cap.s1, counts: { p0: 0, p1: 2, p2: 0 } });
  const capS2 = cap.advance('2');
  recordReview({ cwd: cap.wt, mode: 'tier2', verdict: 'BLOCKED', reviewer: 'a2', sha: capS2, counts: { p0: 0, p1: 1, p2: 0 } });
  const capS3 = cap.advance('3');
  const capR3 = recordReview({ cwd: cap.wt, mode: 'tier2', verdict: 'BLOCKED', reviewer: 'a3', sha: capS3, counts: { p0: 0, p1: 1, p2: 0 } });
  assert.equal(capR3.budgetExhausted, true);
  const capS4 = cap.advance('4');
  assert.throws(() => prepareReviewSnapshot(cap.wt, capS4, { extraRound: true }), /hard cap/i);
  assert.throws(() => recordReview({ cwd: cap.wt, mode: 'tier2', verdict: 'PASS', reviewer: 'a4', sha: capS4, extraRound: true }), /hard cap/i);
});
