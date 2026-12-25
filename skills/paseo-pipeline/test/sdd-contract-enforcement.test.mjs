import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { gitDirOf } from '../lib/git.mjs';
import {
  readChangeBinding,
  writeChangeBinding,
  parseTier2Tasks,
  checkContractStructure,
  checkSpecClosure,
  computeSpecHash,
} from '../lib/openspec.mjs';
import { evaluateWriteBoundary } from '../lib/hook-core.mjs';
import { assessBashWriteEscape } from '../lib/bash-guard.mjs';
import { amendChange } from '../lib/openspec.mjs';
import { runBrief } from '../brief.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PIPELINE_ROOT = path.resolve(HERE, '..');
const CLI = path.resolve(PIPELINE_ROOT, 'pipeline-run.mjs');
const PLUGIN_DIR = path.resolve(PIPELINE_ROOT, 'plugin');
const GUARD_HOOK = path.resolve(PIPELINE_ROOT, 'hooks', 'tool-guard-hook.mjs');

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

function git(cwd, ...args) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV });
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout.trim();
}

function write(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  return full;
}

function makeRepo(t, slug = 'sce-demo') {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sce-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repo = path.join(tmp, 'repo');
  const wt = path.join(tmp, `wt-${slug}`);
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-b', 'main');
  write(repo, 'src/app.mjs', 'export const ok = 1;\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'chore: init');
  return { tmp, repo, wt, slug };
}

function writeValidContract(wt, slug, { ui = false, withSeams = true, withAcceptance = true, checked = false } = {}) {
  write(wt, `openspec/changes/${slug}/.openspec.yaml`, 'schema: paseo-tier2\n');
  write(
    wt,
    `openspec/changes/${slug}/baseline-facts.md`,
    '# Baseline Facts\n\n## Verified Code Facts\n- `src/app.mjs:1` returns ok=1 before change.\n',
  );
  write(
    wt,
    `openspec/changes/${slug}/specs/${slug}/spec.md`,
    `## Purpose\nValidate contract-before-code lock and real acceptance closure behavior.\n\n## ADDED Requirements\n\n### Requirement: Observable behavior\nThe system SHALL return updated status without dropping errors.\n\n#### Scenario: SCEN-TST-01\n- **WHEN** caller invokes handler\n- **THEN** response shows updated status\n- **AND** legacy fallback is never used\n\n#### Scenario: SCEN-TST-02\n- **WHEN** caller submits invalid input\n- **THEN** error is returned explicitly\n`,
  );
  const box = checked ? 'x' : ' ';
  const seamsBlock = withSeams ? '## Design Seams\n- **Reused owners:** src/app.mjs\n- **Shared interface / seam:** handler()\n- **Out of scope:** styling\n\n' : '';
  const entry = ui ? 'web UI' : 'CLI `node src/app.mjs`';
  const accLine = withAcceptance ? '  - Acceptance: Open page and confirm status renders cleanly\n' : '';
  write(
    wt,
    `openspec/changes/${slug}/tasks.md`,
    `# Tier 2 Tasks\n\n${seamsBlock}## 1. Core\n\n- [${box}] 1.1 T-01 Update handler\n  - Depends on: none\n  - Write scope: src/app.mjs, test/app.test.mjs\n  - Entry: ${entry}\n  - Verify with: node --test test/app.test.mjs\n${accLine}  - Scenarios: SCEN-TST-01\n\n- [${box}] 1.2 T-02 Validate invalid input\n  - Depends on: T-01\n  - Write scope: src/validator.mjs, test/validator.test.mjs\n  - Entry: CLI \`node src/validator.mjs\`\n  - Verify with: node --test test/validator.test.mjs\n  - Scenarios: SCEN-TST-02\n`,
  );
}

function loadPluginHarness(t, tmp) {
  const req = createRequire(path.join(PLUGIN_DIR, 'package.json'));
  const ts = req('typescript');
  const outDir = path.join(tmp, 'plugin-build');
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
  const prevHome = process.env.PIPELINE_HOME;
  const prevPaseoHome = process.env.PASEO_HOME;
  const fakePaseo = path.join(tmp, 'paseo-home');
  fs.mkdirSync(fakePaseo, { recursive: true });
  process.env.PIPELINE_CONTROL_STATE_FILE = path.join(tmp, 'state.json');
  process.env.PIPELINE_HOME = PIPELINE_ROOT;
  process.env.PASEO_HOME = fakePaseo;
  t.after(() => {
    if (prevState === undefined) delete process.env.PIPELINE_CONTROL_STATE_FILE; else process.env.PIPELINE_CONTROL_STATE_FILE = prevState;
    if (prevHome === undefined) delete process.env.PIPELINE_HOME; else process.env.PIPELINE_HOME = prevHome;
    if (prevPaseoHome === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = prevPaseoHome;
  });
  const stateMod = req(path.join(outDir, 'server', 'state.js'));
  const mtMod = req(path.join(outDir, 'server', 'merge-train.js'));
  const toolsMod = req(path.join(outDir, 'server', 'tools.js'));
  const store = new stateMod.ControlStateStore(tmp);
  const tools = toolsMod.createPipelineTools(store, new mtMod.MergeTrain(store, { send: async () => {} }));
  return { tools, store };
}

test('SCEN-SCE-01 & SCEN-SCE-02: change_start(spec) locks non-openspec edits with pendingSpec until bind-change completes', async (t) => {
  const { tmp, repo, wt, slug } = makeRepo(t, 'lock-flow');
  const { tools } = loadPluginHarness(t, tmp);
  const paseo = { workspaces: { open: async () => ({ id: 'ws-1' }) }, agents: { ref: () => ({ send: async () => {} }) } };
  const caller = { id: 'orch-sce', cwd: repo, provider: 'claude/flash', background: false, metadata: {} };
  const changeStart = tools.find((x) => x.name === 'change_start');
  const startRes = await changeStart.execute(
    changeStart.input.parse({ slug, goal: 'test pendingSpec lock', size: 'spec', path: wt }),
    { agent: caller, paseo, signal: new AbortController().signal },
  );
  assert.equal(Boolean(startRes.isError), false, startRes.text);
  assert.equal(startRes.structuredContent.contract.pendingSpec, true);

  const gDir = gitDirOf(wt);
  const pending = readChangeBinding(gDir);
  assert.equal(pending?.mode, 'openspec');
  assert.equal(pending?.pendingSpec, true);

  // Code edit denied via tool-guard-hook AND evaluateWriteBoundary
  const boundaryDeny = evaluateWriteBoundary({ root: wt, rel: 'src/app.mjs', gitDir: gDir, callerCwd: wt });
  assert.equal(boundaryDeny?.reasonCode, 'pending_spec_contract');

  // A worker task-guard lease must NOT bypass the pending contract lock
  const guardFile = path.join(gDir, 'paseo-task-guard.json');
  write(gDir, 'paseo-task-guard.json', JSON.stringify({ taskId: 'worker-1', scopes: ['src/app.mjs'] }));
  assert.equal(
    evaluateWriteBoundary({ root: wt, rel: 'src/app.mjs', gitDir: gDir, callerCwd: wt })?.reasonCode,
    'pending_spec_contract',
  );
  fs.unlinkSync(guardFile);

  // Shell write route is also blocked while pending (no guard / non-strict-tdd orchestrator)
  assert.equal(assessBashWriteEscape('echo hi > src/app.mjs', wt)?.reasonCode, 'pending_spec_contract');
  assert.equal(assessBashWriteEscape(`echo hi > openspec/changes/${slug}/notes.md`, wt), null);
  assert.equal(assessBashWriteEscape('echo hi > "$TARGET"', wt)?.reasonCode, 'pending_spec_contract');

  // amend-change cannot clear the pending lock before initial bind-change passes
  const amendPending = amendChange({
    cwd: wt,
    dir: path.join(wt, `openspec/changes/${slug}`),
    binding: pending,
    reason: 'Refine contract wording before binding',
  });
  assert.equal(amendPending.ok, false);
  assert.equal(amendPending.reasonCode, 'SPEC_PENDING_AMEND');
  assert.equal(readChangeBinding(gDir)?.pendingSpec, true);
  const hookRes = spawnSync(process.execPath, [GUARD_HOOK], {
    cwd: wt,
    input: JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: path.join(wt, 'src/app.mjs') }, cwd: wt }),
    encoding: 'utf8',
  });
  assert.equal(JSON.parse(hookRes.stdout.trim()).hookSpecificOutput.permissionDecision, 'deny');

  // openspec/ and handoff-progress.md remain writable
  assert.equal(evaluateWriteBoundary({ root: wt, rel: `openspec/changes/${slug}/baseline-facts.md`, gitDir: gDir, callerCwd: wt }), null);
  assert.equal(evaluateWriteBoundary({ root: wt, rel: 'handoff-progress.md', gitDir: gDir, callerCwd: wt }), null);

  // Closure rejects while pendingSpec is true
  const closurePending = checkSpecClosure({ cwd: wt, base: 'main', head: 'HEAD', dir: path.join(wt, `openspec/changes/${slug}`), binding: pending });
  assert.equal(closurePending.ok, false);
  assert.equal(closurePending.reasonCode, 'SPEC_PENDING');

  // --adopt-existing refused while pendingSpec is true without PIPELINE_ALLOW_ADOPT_EXISTING=1
  writeValidContract(wt, slug);
  const adoptBlocked = spawnSync(process.execPath, [CLI, 'bind-change', slug, '--adopt-existing', '--reason', 'Trying to bypass contract lock', '--cwd', wt, '--json'], { encoding: 'utf8' });
  assert.equal(adoptBlocked.status, 48);
  assert.equal(JSON.parse(adoptBlocked.stdout).reasonCode, 'SPEC_PENDING_NO_ADOPT');

  // Full bind-change clears pendingSpec and unlocks src/ edits
  const bound = spawnSync(process.execPath, [CLI, 'bind-change', slug, '--cwd', wt, '--json'], { encoding: 'utf8' });
  assert.equal(bound.status, 0, bound.stderr + bound.stdout);
  const active = readChangeBinding(gDir);
  assert.equal(active?.mode, 'openspec');
  assert.equal(Boolean(active?.pendingSpec), false);
  assert.equal(evaluateWriteBoundary({ root: wt, rel: 'src/app.mjs', gitDir: gDir, callerCwd: wt }), null);
});

test('SCEN-SCE-01: change_start(spec) re-establishes pendingSpec on a worktree previously bound as Lite', async (t) => {
  const { tmp, repo, wt, slug } = makeRepo(t, 'lite-restart');
  const { tools } = loadPluginHarness(t, tmp);
  const paseo = { workspaces: { open: async () => ({ id: 'ws-1' }) }, agents: { ref: () => ({ send: async () => {} }) } };
  const caller = { id: 'orch-sce', cwd: repo, provider: 'claude/flash', background: false, metadata: {} };
  const changeStart = tools.find((x) => x.name === 'change_start');

  const liteRes = await changeStart.execute(
    changeStart.input.parse({ slug, goal: 'lite first', size: 'lite', path: wt }),
    { agent: caller, paseo, signal: new AbortController().signal },
  );
  assert.equal(Boolean(liteRes.isError), false, liteRes.text);
  const gDir = gitDirOf(wt);
  assert.equal(readChangeBinding(gDir)?.mode, 'none');

  const specRes = await changeStart.execute(
    changeStart.input.parse({ slug, goal: 'upgrade to spec contract', size: 'spec', path: wt }),
    { agent: caller, paseo, signal: new AbortController().signal },
  );
  assert.equal(Boolean(specRes.isError), false, specRes.text);
  assert.equal(specRes.structuredContent.contract.pendingSpec, true);
  const pending = readChangeBinding(gDir);
  assert.equal(pending?.mode, 'openspec');
  assert.equal(pending?.change, slug);
  assert.equal(pending?.pendingSpec, true);
  assert.equal(
    evaluateWriteBoundary({ root: wt, rel: 'src/app.mjs', gitDir: gDir, callerCwd: wt })?.reasonCode,
    'pending_spec_contract',
  );
});

test('SCEN-SCE-01: change_start(spec) rejects invalid change names instead of silently skipping pending lock', async (t) => {
  const { tmp, repo, wt, slug } = makeRepo(t, 'invalid-change');
  const { tools } = loadPluginHarness(t, tmp);
  const paseo = { workspaces: { open: async () => ({ id: 'ws-1' }) }, agents: { ref: () => ({ send: async () => {} }) } };
  const caller = { id: 'orch-sce', cwd: repo, provider: 'claude/flash', background: false, metadata: {} };
  const changeStart = tools.find((x) => x.name === 'change_start');
  const res = await changeStart.execute(
    changeStart.input.parse({ slug, goal: 'invalid change name', size: 'spec', change: 'UI refresh', path: wt }),
    { agent: caller, paseo, signal: new AbortController().signal },
  );
  assert.equal(Boolean(res.isError), true);
  assert.equal(res.structuredContent?.stage, 'validate');
  assert.equal(fs.existsSync(wt), false, 'invalid change name must fail before creating worktree or binding');
});

test('SCEN-SCE-03: parseTier2Tasks reads Acceptance and contract-check hard-fails missing Design Seams or UI Acceptance', (t) => {
  const { repo, wt, slug } = makeRepo(t, 'advisories');
  git(repo, 'worktree', 'add', '-b', `feat/${slug}`, wt, 'main');
  const changeDir = path.join(wt, `openspec/changes/${slug}`);

  // Missing Design Seams + missing UI Acceptance -> hard structural errors
  writeValidContract(wt, slug, { ui: true, withSeams: false, withAcceptance: false });
  const tasksMissing = parseTier2Tasks(fs.readFileSync(path.join(changeDir, 'tasks.md'), 'utf8'));
  assert.equal(tasksMissing[0].acceptance, '');
  const resMissing = checkContractStructure({ dir: changeDir, repoRoot: wt, requireFilledFacts: true });
  assert.equal(resMissing.ok, false);
  const codes = new Set(resMissing.errors.map((e) => e.code));
  assert.ok(codes.has('ERR_MISSING_DESIGN_SEAMS'), [...codes].join(','));
  assert.ok(codes.has('ERR_MISSING_UI_ACCEPTANCE'), [...codes].join(','));
  assert.equal(resMissing.advisories.some((a) => /ADVISORY_MISSING_DESIGN_SEAMS|ADVISORY_MISSING_UI_ACCEPTANCE/.test(a)), false);

  // With Design Seams + Acceptance -> parsed and passes
  writeValidContract(wt, slug, { ui: true, withSeams: true, withAcceptance: true });
  const tasksFull = parseTier2Tasks(fs.readFileSync(path.join(changeDir, 'tasks.md'), 'utf8'));
  assert.match(tasksFull[0].acceptance, /confirm status renders cleanly/);
  const resFull = checkContractStructure({ dir: changeDir, repoRoot: wt, requireFilledFacts: true });
  assert.equal(resFull.ok, true, JSON.stringify(resFull.errors));
});

test('SCEN-SCE-04: checkSpecClosure requires test SCEN trace plus artifact evidence or spec-locked waiver for UI tasks', (t) => {
  const { repo, wt, slug } = makeRepo(t, 'ui-closure');
  git(repo, 'worktree', 'add', '-b', `feat/${slug}`, wt, 'main');
  const changeDir = path.join(wt, `openspec/changes/${slug}`);
  writeValidContract(wt, slug, { ui: true, checked: true });
  write(wt, 'test/app.test.mjs', '// SCEN-TST-01 SCEN-TST-02\n');
  git(wt, 'add', '.');
  git(wt, 'commit', '-qm', 'feat: ui change');
  const binding = { mode: 'openspec', change: slug, specHash: computeSpecHash(changeDir), specHashScope: 'specs', immutableTests: [] };

  // Without evidence.json -> closure fails with missingUiAcceptance
  const noEv = checkSpecClosure({ cwd: wt, base: 'main', head: 'HEAD', dir: changeDir, binding });
  assert.equal(noEv.ok, false);
  assert.equal(noEv.missingUiAcceptance, true);
  assert.deepEqual(noEv.uiTasks, ['T-01']);

  // Self-written evidence.json waiver -> NO LONGER satisfies UI acceptance
  write(wt, `openspec/changes/${slug}/evidence.json`, JSON.stringify({ waiver: 'Verified layout visually in local browser session' }));
  const selfWaiver = checkSpecClosure({ cwd: wt, base: 'main', head: 'HEAD', dir: changeDir, binding });
  assert.equal(selfWaiver.ok, false);
  assert.equal(selfWaiver.missingUiAcceptance, true);

  // PASS scenario command string without artifact -> fails UI acceptance
  write(wt, `openspec/changes/${slug}/evidence.json`, JSON.stringify({ scenarios: { 'SCEN-TST-01': { status: 'PASS', command: 'playwright test ui.spec.ts' } } }));
  const cmdOnly = checkSpecClosure({ cwd: wt, base: 'main', head: 'HEAD', dir: changeDir, binding });
  assert.equal(cmdOnly.ok, false);
  assert.equal(cmdOnly.missingUiAcceptance, true);

  // Real non-empty artifact file inside repo -> passes UI acceptance
  write(wt, 'artifacts/ui-check.txt', 'screenshot/trace verified content\n');
  write(wt, `openspec/changes/${slug}/evidence.json`, JSON.stringify({ scenarios: { 'SCEN-TST-01': { status: 'PASS', command: 'playwright test ui.spec.ts', artifact: 'artifacts/ui-check.txt' } } }));
  const withArtifact = checkSpecClosure({ cwd: wt, base: 'main', head: 'HEAD', dir: changeDir, binding });
  assert.equal(withArtifact.ok, true, withArtifact.error);
  assert.deepEqual(withArtifact.evidenceScenarios, ['SCEN-TST-01']);

  // strictTdd binding also requires UI evidence (no exemption)
  const strictBinding = { mode: 'openspec', change: slug, specHash: computeSpecHash(changeDir, { includeTasks: true }), specHashScope: 'specs+tasks', strictTdd: true, immutableTests: [] };
  fs.rmSync(path.join(changeDir, 'evidence.json'));
  const strictNoEv = checkSpecClosure({ cwd: wt, base: 'main', head: 'HEAD', dir: changeDir, binding: strictBinding });
  assert.equal(strictNoEv.missingUiAcceptance, true);

  // Spec-frozen Acceptance waiver inside SCEN-TST-01 scenario -> passes UI acceptance
  const specFile = path.join(changeDir, 'specs', slug, 'spec.md');
  const rawSpec = fs.readFileSync(specFile, 'utf8');
  fs.writeFileSync(specFile, rawSpec.replace('- **AND** legacy fallback is never used', '- **AND** legacy fallback is never used\n- **Acceptance waiver:** Pure CSS layout token parity verified via static visual review'));
  const waiverBinding = { mode: 'openspec', change: slug, specHash: computeSpecHash(changeDir), specHashScope: 'specs', immutableTests: [] };
  const specWaived = checkSpecClosure({ cwd: wt, base: 'main', head: 'HEAD', dir: changeDir, binding: waiverBinding });
  assert.equal(specWaived.ok, true, specWaived.error);
});

test('SCEN-SCE-05: brief.mjs tier2-review includes Contract Fidelity P1 rule against hollow white-box specs', async (t) => {
  const { repo, wt, slug } = makeRepo(t, 'reviewer-brief');
  git(repo, 'worktree', 'add', '-b', `feat/${slug}`, wt, 'main');
  writeValidContract(wt, slug);
  git(wt, 'add', '.');
  git(wt, 'commit', '-qm', 'docs: spec');
  const briefRes = await runBrief(['tier2-review', '--repo', wt, '--base', 'main', '--change', slug, '--json'], { quiet: true });
  assert.equal(briefRes.status, 0, briefRes.stderr);
  assert.match(briefRes.data.prompt, /Contract fidelity/i);
  assert.match(briefRes.data.prompt, /internal component\/file names/i);
  assert.match(briefRes.data.prompt, /negative\/retirement invariants/i);
});
