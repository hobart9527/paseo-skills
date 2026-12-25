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
  clearChangeBinding,
  checkContractStructure,
  checkSpecClosure,
  computeSpecHash,
} from '../lib/openspec.mjs';
import { evaluateWriteBoundary } from '../lib/hook-core.mjs';
import { scanRepo } from '../lib/risk-scan.mjs';
import { recordReview } from '../lib/review-record.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PIPELINE_ROOT = path.resolve(HERE, '..');
const CLI = path.join(PIPELINE_ROOT, 'pipeline-run.mjs');
const MERGE_GATE_HOOK = path.join(PIPELINE_ROOT, 'hooks', 'pre-merge-commit-gate.mjs');
const PLUGIN_DIR = path.join(PIPELINE_ROOT, 'plugin');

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

function makeEnv(t, slug, { files = ['src/app.mjs', 'Dockerfile', 'Makefile', 'scripts/runner'] } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gsc-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repo = path.join(tmp, 'repo');
  const wt = path.join(tmp, `wt-${slug}`);
  fs.mkdirSync(repo, { recursive: true });
  for (const rel of files) write(repo, rel, 'export const v = 1;\n');
  write(repo, 'package.json', '{"name":"gsc-fixture","type":"module"}\n');
  git(repo, 'init', '-b', 'main');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'chore: init');
  git(repo, 'worktree', 'add', '-q', '-b', `feat/${slug}`, wt, 'main');
  return { tmp, repo, wt, slug, dir: path.join(wt, `openspec/changes/${slug}`) };
}

function writeContract(wt, slug, { scenPrefix = 'GSC', ui = false, checked = true } = {}) {
  write(wt, `openspec/changes/${slug}/.openspec.yaml`, 'schema: paseo-tier2\n');
  write(wt, `openspec/changes/${slug}/baseline-facts.md`, '# Baseline Facts\n\n## Verified Code Facts\n- `src/app.mjs:1` exports v=1 before change.\n');
  write(
    wt,
    `openspec/changes/${slug}/specs/${slug}/spec.md`,
    `## Purpose\nVerify gate state closure invariants with observable outcomes.\n\n## ADDED Requirements\n\n### Requirement: Contract gate behavior\nThe system SHALL enforce declared gate contracts.\n\n#### Scenario: SCEN-${scenPrefix}-01\n- **WHEN** gate runs\n- **THEN** valid input passes\n- **AND** invalid path never bypasses\n\n#### Scenario: SCEN-${scenPrefix}-02\n- **WHEN** invalid input supplied\n- **THEN** failure is explicit\n`,
  );
  const box = checked ? 'x' : ' ';
  write(
    wt,
    `openspec/changes/${slug}/tasks.md`,
    `# Tier 2 Tasks\n\n## Design Seams\n- **Reused owners:** src/app.mjs\n- **Shared interface / seam:** gate()\n- **Out of scope:** none\n\n## 1. Core\n\n- [${box}] 1.1 T-01 First scenario\n  - Depends on: none\n  - Write scope: src/app.mjs, test/a.test.mjs\n  - Entry: ${ui ? 'web UI' : 'CLI `node src/app.mjs`'}\n  - Verify with: node --test test/a.test.mjs\n${ui ? '  - Acceptance: Open page and verify status renders\n' : '  - Acceptance: Run command and confirm exit 0\n'}  - Scenarios: SCEN-${scenPrefix}-01\n\n- [${box}] 1.2 T-02 Second scenario\n  - Depends on: T-01\n  - Write scope: src/app.mjs, test/a.test.mjs\n  - Entry: CLI \`node src/app.mjs\`\n  - Verify with: node --test test/a.test.mjs\n  - Scenarios: SCEN-${scenPrefix}-02\n`,
  );
}

function cli(cwd, args, env = {}) {
  const fullArgs = args.includes('--json') ? args : [...args, '--json'];
  const r = spawnSync(process.execPath, [CLI, ...fullArgs], { cwd, encoding: 'utf8', env: { ...GIT_ENV, ...env } });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch {}
  return { status: r.status, json, stderr: r.stderr };
}

function loadPluginModules(t, tmp) {
  const req = createRequire(path.join(PLUGIN_DIR, 'package.json'));
  const ts = req('typescript');
  const outDir = path.join(tmp, 'plugin-build');
  fs.mkdirSync(path.join(outDir, 'server'), { recursive: true });
  fs.symlinkSync(path.join(PLUGIN_DIR, 'node_modules'), path.join(outDir, 'node_modules'));
  fs.copyFileSync(path.join(PLUGIN_DIR, 'server', 'roles.json'), path.join(outDir, 'server', 'roles.json'));
  fs.copyFileSync(path.join(PLUGIN_DIR, 'server', 'policy.json'), path.join(outDir, 'server', 'policy.json'));
  for (const name of ['config', 'state', 'guards', 'merge-train', 'scheduler', 'watchdog', 'tools']) {
    const src = fs.readFileSync(path.join(PLUGIN_DIR, 'server', `${name}.ts`), 'utf8');
    const out = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } });
    fs.writeFileSync(path.join(outDir, 'server', `${name}.js`), out.outputText, 'utf8');
  }
  const prevState = process.env.PIPELINE_CONTROL_STATE_FILE;
  const prevHome = process.env.PIPELINE_HOME;
  const prevPaseoHome = process.env.PASEO_HOME;
  process.env.PIPELINE_CONTROL_STATE_FILE = path.join(tmp, `state-${Date.now()}-${Math.random()}.json`);
  process.env.PIPELINE_HOME = PIPELINE_ROOT;
  process.env.PASEO_HOME = path.join(tmp, 'fake-paseo-home');
  fs.mkdirSync(process.env.PASEO_HOME, { recursive: true });
  t.after(() => {
    if (prevState === undefined) delete process.env.PIPELINE_CONTROL_STATE_FILE; else process.env.PIPELINE_CONTROL_STATE_FILE = prevState;
    if (prevHome === undefined) delete process.env.PIPELINE_HOME; else process.env.PIPELINE_HOME = prevHome;
    if (prevPaseoHome === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = prevPaseoHome;
  });
  return {
    state: req(path.join(outDir, 'server', 'state.js')),
    mergeTrain: req(path.join(outDir, 'server', 'merge-train.js')),
    tools: req(path.join(outDir, 'server', 'tools.js')),
    watchdog: req(path.join(outDir, 'server', 'watchdog.js')),
  };
}

test('SCEN-GSC-01 & SCEN-GSC-02: binding state is monotonic and pending adopt/watchdog escapes are closed', async (t) => {
  const { wt, slug } = makeEnv(t, 'state-lock');
  const gd = gitDirOf(wt);
  assert.equal(cli(wt, ['bind-change', slug, '--pending', '--cwd', wt]).status, 0);
  assert.equal(evaluateWriteBoundary({ root: wt, rel: 'src/app.mjs', gitDir: gd, callerCwd: wt })?.reasonCode, 'pending_spec_contract');

  // Pending binding cannot be downgraded to --none or cleared via CLI
  const noneOnPending = cli(wt, ['bind-change', '--none', 'skip spec', '--cwd', wt]);
  assert.equal(noneOnPending.status, 49);
  assert.equal(noneOnPending.json?.reasonCode, 'BINDING_STATE_LOCKED');
  const clearOnPending = cli(wt, ['bind-change', '--clear', '--cwd', wt]);
  assert.equal(clearOnPending.status, 49);
  assert.equal(clearOnPending.json?.reasonCode, 'BINDING_STATE_LOCKED');
  assert.equal(readChangeBinding(gd)?.pendingSpec, true);
  assert.equal(evaluateWriteBoundary({ root: wt, rel: 'src/app.mjs', gitDir: gd, callerCwd: wt })?.reasonCode, 'pending_spec_contract');

  // Direct library writers also refuse default downgrade / switch
  assert.throws(() => writeChangeBinding(gd, { mode: 'none', reason: 'direct bypass' }), /BINDING_STATE_LOCKED/);
  assert.equal(clearChangeBinding(gd), false);
  assert.equal(readChangeBinding(gd)?.pendingSpec, true);

  // adopt-existing is refused even with PIPELINE_ALLOW_ADOPT_EXISTING=1
  writeContract(wt, slug);
  write(wt, 'src/app.mjs', 'export const v = 2; // edited before bind\n');
  const envAdopt = cli(wt, ['bind-change', slug, '--adopt-existing', '--reason', 'Trying env bypass after editing code', '--cwd', wt], { PIPELINE_ALLOW_ADOPT_EXISTING: '1' });
  assert.equal(envAdopt.status, 48);
  assert.equal(envAdopt.json?.reasonCode, 'SPEC_PENDING_NO_ADOPT');
  assert.equal(readChangeBinding(gd)?.pendingSpec, true);

  // Complete full bind -> clears pendingSpec and unlocks src edits
  git(wt, 'checkout', '--', 'src/app.mjs');
  const fullBind = cli(wt, ['bind-change', slug, '--cwd', wt]);
  assert.equal(fullBind.status, 0, fullBind.stderr);
  assert.equal(Boolean(readChangeBinding(gd)?.pendingSpec), false);
  assert.equal(evaluateWriteBoundary({ root: wt, rel: 'src/app.mjs', gitDir: gd, callerCwd: wt }), null);

  // Bound OpenSpec also refuses --none, --clear, --pending re-lock, and switching change name
  for (const args of [['bind-change', '--none', 'downgrade', '--cwd', wt], ['bind-change', '--clear', '--cwd', wt], ['bind-change', slug, '--pending', '--cwd', wt]]) {
    const res = cli(wt, args);
    assert.equal(res.status, 49, `${args.join(' ')} -> ${res.status} ${res.stderr}`);
    assert.equal(res.json?.reasonCode, 'BINDING_STATE_LOCKED');
  }
  assert.throws(() => writeChangeBinding(gd, { mode: 'openspec', change: 'other-change', pendingSpec: true }), /BINDING_STATE_LOCKED/);
  assert.equal(readChangeBinding(gd)?.change, slug);

  // Watchdog Auto-continue runtime directive never recommends --adopt-existing or bind-change --none
  const { state, watchdog } = loadPluginModules(t, path.dirname(wt));
  const wt2Env = makeEnv(t, 'wd-auto');
  write(wt2Env.wt, 'src/auth/token.mjs', 'export const verify = (s) => Boolean(s);\n');
  git(wt2Env.wt, 'add', '.');
  git(wt2Env.wt, 'commit', '-qm', 'feat: auth token helper');
  const store = new state.ControlStateStore(path.join(wt2Env.tmp, 'wd-store'));
  const sent = [];
  const paseo = {
    agents: {
      ref: () => ({ send: async (msg) => { sent.push(String(msg)); } }),
      get: async () => { throw new Error('no timeline'); },
      timeline: async () => { throw new Error('no timeline'); },
    },
  };
  const wdRes = await watchdog.auditMainSessionTurn(
    { id: 'agent-wd-test', cwd: wt2Env.wt, provider: 'claude/flash' },
    null,
    null,
    paseo,
    store,
  );
  assert.equal(wdRes.continued, true, `watchdog should queue continuation: ${JSON.stringify(wdRes)}`);
  assert.ok(sent.some((m) => /no contract binding/.test(m)), `expected binding hint in directives: ${sent.join('\n')}`);
  for (const m of sent) {
    assert.equal(/--adopt-existing|bind-change --none/.test(m), false, `forbidden escape suggestion in directive: ${m}`);
  }
});

test('SCEN-GSC-02 (positive branch): non-pending unbound branch can still adopt mid-flight with reason and brief marker', async (t) => {
  const { wt, slug } = makeEnv(t, 'honest-adopt');
  writeContract(wt, slug);
  write(wt, 'src/app.mjs', 'export const v = 3;\n');
  git(wt, 'add', '.');
  git(wt, 'commit', '-qm', 'feat: code before contract');
  const adopt = cli(wt, ['bind-change', slug, '--adopt-existing', '--reason', 'Unbound branch grew mid-flight before OpenSpec', '--cwd', wt]);
  assert.equal(adopt.status, 0, adopt.stderr);
  assert.equal(adopt.json?.adoptedMidflight, true);
});

test('SCEN-GSC-03, SCEN-GSC-04, SCEN-GSC-05: evidence never fakes SCEN trace; UI evidence/waiver rules apply equally to strictTdd', (t) => {
  const { wt, slug, dir } = makeEnv(t, 'evidence');
  writeContract(wt, slug, { scenPrefix: 'EVD', ui: true, checked: true });
  write(wt, 'test/a.test.mjs', '// only SCEN-EVD-02 traced in tests\n');
  git(wt, 'add', '.');
  git(wt, 'commit', '-qm', 'test: partial trace');
  const nonStrict = { mode: 'openspec', change: slug, specHash: computeSpecHash(dir), specHashScope: 'specs', immutableTests: [] };

  // Command-only PASS cannot trace SCEN-EVD-01 and cannot satisfy UI evidence
  write(wt, `openspec/changes/${slug}/evidence.json`, JSON.stringify({ scenarios: { 'SCEN-EVD-01': { status: 'PASS', command: 'playwright test ui' } } }));
  const cmdOnly = checkSpecClosure({ cwd: wt, base: 'main', head: 'HEAD', dir, binding: nonStrict });
  assert.equal(cmdOnly.ok, false);
  assert.deepEqual(cmdOnly.untracedScenarios, ['SCEN-EVD-01']);
  assert.equal(cmdOnly.missingUiAcceptance, true);

  // Artifact inside openspec/ is rejected (cannot point at spec.md as fake screenshot)
  write(wt, `openspec/changes/${slug}/evidence.json`, JSON.stringify({ scenarios: { 'SCEN-EVD-01': { status: 'PASS', artifact: `openspec/changes/${slug}/specs/${slug}/spec.md` } } }));
  const specAsArtifact = checkSpecClosure({ cwd: wt, base: 'main', head: 'HEAD', dir, binding: nonStrict });
  assert.equal(specAsArtifact.missingUiAcceptance, true);

  // Real non-empty artifact outside openspec/ satisfies UI evidence but NEVER adds SCEN traceability
  write(wt, 'artifacts/ui-result.txt', 'verified UI trace output\n');
  write(wt, `openspec/changes/${slug}/evidence.json`, JSON.stringify({ scenarios: { 'SCEN-EVD-01': { status: 'PASS', command: 'playwright test ui', artifact: 'artifacts/ui-result.txt' } } }));
  const realArt = checkSpecClosure({ cwd: wt, base: 'main', head: 'HEAD', dir, binding: nonStrict });
  assert.deepEqual(realArt.evidenceScenarios, ['SCEN-EVD-01']);
  assert.equal(realArt.missingUiAcceptance, undefined);
  assert.deepEqual(realArt.untracedScenarios, ['SCEN-EVD-01'], 'evidence.json must not mark untraced SCEN as traced');
  assert.equal(realArt.ok, false);

  // Once SCEN-EVD-01 is also traced in a changed test file, artifact evidence lets closure pass
  write(wt, 'test/a.test.mjs', '// SCEN-EVD-01 SCEN-EVD-02\n');
  git(wt, 'add', '.');
  git(wt, 'commit', '-qm', 'test: trace all SCENs');
  const tracedOk = checkSpecClosure({ cwd: wt, base: 'main', head: 'HEAD', dir, binding: nonStrict });
  assert.equal(tracedOk.ok, true, tracedOk.error);

  // Self-written evidence.json waiver does NOT satisfy UI acceptance (even with all tests traced)
  write(wt, `openspec/changes/${slug}/evidence.json`, JSON.stringify({ waiver: 'I looked at the page myself, trust me' }));
  const selfWaiver = checkSpecClosure({ cwd: wt, base: 'main', head: 'HEAD', dir, binding: nonStrict });
  assert.equal(selfWaiver.ok, false);
  assert.equal(selfWaiver.missingUiAcceptance, true);

  // strictTdd also fails UI acceptance without evidence/waiver
  fs.rmSync(path.join(dir, 'evidence.json'));
  const strictBinding = { mode: 'openspec', change: slug, specHash: computeSpecHash(dir, { includeTasks: true }), specHashScope: 'specs+tasks', strictTdd: true, immutableTests: ['test/a.test.mjs'] };
  const strictNoEv = checkSpecClosure({ cwd: wt, base: 'main', head: 'HEAD', dir, binding: strictBinding });
  assert.equal(strictNoEv.ok, false);
  assert.equal(strictNoEv.missingUiAcceptance, true);

  // Spec-frozen Acceptance waiver inside Scenario block satisfies UI acceptance for both modes
  const specPath = path.join(dir, 'specs', slug, 'spec.md');
  const rawSpec = fs.readFileSync(specPath, 'utf8');
  fs.writeFileSync(specPath, rawSpec.replace('- **AND** invalid path never bypasses', '- **AND** invalid path never bypasses\n- **Acceptance waiver:** Pure layout token parity audited against design baseline'));
  const specWaived = checkSpecClosure({ cwd: wt, base: 'main', head: 'HEAD', dir, binding: nonStrict });
  assert.equal(specWaived.ok, false, 'editing frozen specs without updating binding must trigger SPEC_DRIFT, proving waiver is spec-locked');
  assert.equal(specWaived.reasonCode, 'SPEC_DRIFT');

  const newNonStrict = { ...nonStrict, specHash: computeSpecHash(dir) };
  assert.equal(checkSpecClosure({ cwd: wt, base: 'main', head: 'HEAD', dir, binding: newNonStrict }).ok, true);
  const newStrict = { ...strictBinding, specHash: computeSpecHash(dir, { includeTasks: true }) };
  const strictWaived = checkSpecClosure({ cwd: wt, base: 'main', head: 'HEAD', dir, binding: newStrict });
  assert.equal(strictWaived.ok, true, strictWaived.error);
});

test('SCEN-GSC-06: non-closure verify receipts are rejected by slice_review, native gate, tier2-merge, cache and closure checks', async (t) => {
  const { tmp, repo, wt, slug, dir } = makeEnv(t, 'closure-receipt');
  writeContract(wt, slug, { scenPrefix: 'CRC', ui: true, checked: true });
  // Bind OpenSpec before any non-openspec code/test edits
  const bind = cli(wt, ['bind-change', slug, '--cwd', wt]);
  assert.equal(bind.status, 0, bind.stderr);
  write(wt, 'test/a.test.mjs', '// SCEN-CRC-01 SCEN-CRC-02\n');
  git(wt, 'add', '.');
  git(wt, 'commit', '-qm', 'test: close contract');
  const headSha = git(wt, 'rev-parse', 'HEAD');
  const gd = gitDirOf(wt);

  // 1. pre-review-closure catches missingUiAcceptance even when untracedScenarios is empty and a receipt exists
  fs.writeFileSync(path.join(gd, 'paseo-tier2-verify.json'), JSON.stringify({ tip: headSha, allVerifyPassed: true, closureOk: true, closureRequested: true, at: Date.now() }));
  const mods = loadPluginModules(t, tmp);
  const store = new mods.state.ControlStateStore(tmp);
  let createdCount = 0;
  const paseo = {
    workspaces: { open: async () => ({ id: 'ws-r', agents: { create: async () => { createdCount += 1; return { id: `rev-${createdCount}` }; } } }) },
    agents: { ref: () => ({ send: async () => {} }) },
  };
  const caller = { id: 'orch-gsc', cwd: wt, provider: 'claude/flash', background: false, metadata: {} };
  const reviewTool = mods.tools.createPipelineTools(store, new mods.mergeTrain.MergeTrain(store, { send: async () => {} })).find((x) => x.name === 'slice_review');
  const callReview = (input) => reviewTool.execute(reviewTool.input.parse(input), { agent: caller, paseo, signal: new AbortController().signal });

  const rUiBlocked = await callReview({ base: 'main', branch: `feat/${slug}` });
  assert.equal(rUiBlocked.isError, true, rUiBlocked.text);
  assert.equal(rUiBlocked.structuredContent?.stage, 'pre-review-closure', rUiBlocked.text);
  assert.equal(rUiBlocked.structuredContent?.missingUiAcceptance, true);
  assert.equal(createdCount, 0, 'no reviewer must be spawned when closure fails');

  // 2. Provide valid artifact evidence -> pre-review-closure passes; non-closure verify run receipt then rejected at pre-review-verify
  write(wt, 'artifacts/ui.txt', 'verified browser trace\n');
  write(wt, `openspec/changes/${slug}/evidence.json`, JSON.stringify({ scenarios: { 'SCEN-CRC-01': { status: 'PASS', artifact: 'artifacts/ui.txt' } } }));
  git(wt, 'add', '.');
  git(wt, 'commit', '-qm', 'evidence: ui artifact');
  const head2 = git(wt, 'rev-parse', 'HEAD');

  // Run tier2-verify on non-default base branch without --closure so closureRequested is false
  git(repo, 'branch', 'feat/other-base', 'main');
  const nv = spawnSync(process.execPath, [path.join(PIPELINE_ROOT, 'tier2-verify.mjs'), 'feat/other-base', '--verify', 'node --test test/a.test.mjs', '--json'], { cwd: wt, encoding: 'utf8', env: GIT_ENV });
  assert.equal(nv.status, 0, nv.stderr + nv.stdout);
  const nvData = JSON.parse(nv.stdout);
  assert.equal(nvData.verdict, 'PASS', JSON.stringify(nvData));
  const nonClosureReceipt = JSON.parse(fs.readFileSync(path.join(gd, 'paseo-tier2-verify.json'), 'utf8'));
  assert.equal(nonClosureReceipt.closureRequested, false);
  assert.equal(nonClosureReceipt.allVerifyPassed, true);

  const rNoClosureReceipt = await callReview({ base: 'main', branch: `feat/${slug}` });
  assert.equal(rNoClosureReceipt.isError, true, rNoClosureReceipt.text);
  assert.equal(rNoClosureReceipt.structuredContent?.stage, 'pre-review-verify', rNoClosureReceipt.text);

  // 3. Cache hit must not reuse non-closure receipt for a --closure run; running --closure writes closureRequested: true
  const cRun = spawnSync(process.execPath, [path.join(PIPELINE_ROOT, 'tier2-verify.mjs'), 'main', '--closure', '--verify', 'node --test test/a.test.mjs', '--json'], { cwd: wt, encoding: 'utf8', env: GIT_ENV });
  assert.equal(cRun.status, 0, cRun.stderr + cRun.stdout);
  const cReceipt = JSON.parse(fs.readFileSync(path.join(gd, 'paseo-tier2-verify.json'), 'utf8'));
  assert.equal(cReceipt.closureRequested, true);

  // 4. Native pre-merge-commit-gate (merge into main on primary checkout) refuses non-closure receipt and accepts closure receipt
  const cmFile = path.join(repo, 'MERGE_MSG_TEST');
  fs.writeFileSync(cmFile, `Merge branch 'feat/${slug}'\n`);
  fs.writeFileSync(path.join(repo, '.git', 'MERGE_HEAD'), `${head2}\n`);
  t.after(() => { fs.rmSync(cmFile, { force: true }); fs.rmSync(path.join(repo, '.git', 'MERGE_HEAD'), { force: true }); });
  const gateEnv = { ...GIT_ENV, PIPELINE_HOME: PIPELINE_ROOT };

  fs.writeFileSync(path.join(gd, 'paseo-tier2-verify.json'), JSON.stringify({ tip: cReceipt.tip, allVerifyPassed: true, closureOk: true, closureRequested: false, at: Date.now() }));
  const mgNo = spawnSync(process.execPath, [MERGE_GATE_HOOK, '--hook=prepare-commit-msg', cmFile, 'merge'], { cwd: repo, encoding: 'utf8', env: gateEnv });
  assert.equal(mgNo.status, 1, `non-closure receipt must fail native merge gate: ${mgNo.stderr}`);
  assert.match(mgNo.stderr, /tier2-verify PASS receipt/);

  fs.writeFileSync(path.join(gd, 'paseo-tier2-verify.json'), JSON.stringify({ tip: cReceipt.tip, allVerifyPassed: true, closureOk: true, closureRequested: true, at: Date.now() }));
  const mgUnarchived = spawnSync(process.execPath, [MERGE_GATE_HOOK, '--hook=prepare-commit-msg', cmFile, 'merge'], { cwd: repo, encoding: 'utf8', env: gateEnv });
  assert.equal(mgUnarchived.status, 1, `unarchived OpenSpec change must be blocked on raw merge: ${mgUnarchived.stderr}`);
  assert.match(mgUnarchived.stderr, /still unarchived/);

  // Archiving the bound OpenSpec change allows the native merge gate to pass when closureRequested:true
  const origArchSrc = path.join(wt, 'openspec', 'changes', slug);
  const archDst = path.join(wt, 'openspec', 'changes', 'archive', `2026-12-25-${slug}`);
  fs.mkdirSync(path.dirname(archDst), { recursive: true });
  fs.renameSync(origArchSrc, archDst);
  git(wt, 'add', '-A');
  git(wt, 'commit', '-m', `chore(openspec): archive ${slug}`);
  const archSha = git(wt, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(repo, '.git', 'MERGE_HEAD'), `${archSha}\n`);
  fs.writeFileSync(path.join(gd, 'paseo-tier2-verify.json'), JSON.stringify({ tip: archSha, allVerifyPassed: true, closureOk: true, closureRequested: true, at: Date.now() }));
  const mgYes = spawnSync(process.execPath, [MERGE_GATE_HOOK, '--hook=prepare-commit-msg', cmFile, 'merge'], { cwd: repo, encoding: 'utf8', env: gateEnv });
  assert.equal(mgYes.status, 0, `archived closureRequested:true receipt must pass native merge gate: ${mgYes.stderr}`);

  // Restore unarchived branch state for step 5 tier2-merge test
  git(wt, 'reset', '--hard', cReceipt.tip);
  fs.writeFileSync(path.join(repo, '.git', 'MERGE_HEAD'), `${cReceipt.tip}\n`);

  // 5. tier2-merge shaOk refuses non-closure receipt for bound OpenSpec change
  fs.writeFileSync(path.join(gd, 'paseo-tier2-verify.json'), JSON.stringify({ tip: cReceipt.tip, allVerifyPassed: true, closureOk: true, closureRequested: false, at: Date.now() }));
  const tmNo = spawnSync(process.execPath, [CLI, 'tier2-merge', `feat/${slug}`, '--base', 'main', '--no-archive', '--cwd', repo, '--json'], { cwd: repo, encoding: 'utf8', env: gateEnv });
  assert.notEqual(tmNo.status, 0, `tier2-merge must refuse non-closure receipt: ${tmNo.stdout} ${tmNo.stderr}`);
  assert.match(tmNo.stderr + tmNo.stdout, /missing or stale tier2-verify PASS receipt/);
  fs.rmSync(cmFile, { force: true });
  fs.rmSync(path.join(repo, '.git', 'MERGE_HEAD'), { force: true });
});

test('SCEN-GSC-07 & SCEN-GSC-08: baseline-facts path:line verification and hard Design Seams / UI Acceptance', (t) => {
  const { repo, wt, slug, dir } = makeEnv(t, 'baseline-check');
  git(repo, 'worktree', 'add', '-q', '-b', 'feat/base-helper', path.join(path.dirname(wt), 'wt-base-helper'), 'main');
  writeContract(wt, slug, { scenPrefix: 'BFC', ui: true, checked: false });

  // Baseline valid -> ok
  assert.equal(checkContractStructure({ dir, repoRoot: wt, requireFilledFacts: true, base: 'main' }).ok, true);

  const factsRel = `openspec/changes/${slug}/baseline-facts.md`;
  const factsAbs = path.join(wt, factsRel);
  const savedFacts = fs.readFileSync(factsAbs, 'utf8');

  // Extensionless real files at base (Dockerfile, Makefile) count as valid facts
  write(wt, factsRel, '## Verified Code Facts\n- `Dockerfile:1` base image\n- Makefile:1 build entry\n- `scripts/runner:1` nested extensionless launcher\n');
  const extless = checkContractStructure({ dir, repoRoot: wt, requireFilledFacts: true, base: 'main' });
  assert.equal(extless.ok, true, JSON.stringify(extless.errors));

  // Nonexistent extensionless path at base still fails ERR_INVALID_BASELINE_FACTS
  write(wt, factsRel, '## Verified Code Facts\n- `Dockerfile-missing:1` does not exist\n');
  assert.ok(checkContractStructure({ dir, repoRoot: wt, requireFilledFacts: true, base: 'main' }).errors.some((e) => e.code === 'ERR_INVALID_BASELINE_FACTS'));

  // Restore valid baseline facts
  write(wt, factsRel, savedFacts);


  // Missing file -> ERR_EMPTY_BASELINE_FACTS and CLI bind-change rejects
  fs.rmSync(factsAbs);
  assert.ok(checkContractStructure({ dir, repoRoot: wt, requireFilledFacts: true, base: 'main' }).errors.some((e) => e.code === 'ERR_EMPTY_BASELINE_FACTS'));
  const bindMissing = cli(wt, ['bind-change', slug, '--cwd', wt]);
  assert.equal(bindMissing.status, 46);

  // Header missing -> ERR_EMPTY_BASELINE_FACTS
  write(wt, factsRel, '# Baseline Facts\n\nProse without header mentioning src/app.mjs:1\n');
  assert.ok(checkContractStructure({ dir, repoRoot: wt, requireFilledFacts: true, base: 'main' }).errors.some((e) => e.code === 'ERR_EMPTY_BASELINE_FACTS'));

  // Prose-only header body (no path:line) -> ERR_EMPTY_BASELINE_FACTS
  write(wt, factsRel, '# Baseline Facts\n\n## Verified Code Facts\n- Everything works nicely today\n');
  assert.ok(checkContractStructure({ dir, repoRoot: wt, requireFilledFacts: true, base: 'main' }).errors.some((e) => e.code === 'ERR_EMPTY_BASELINE_FACTS'));

  // Cites a NEW file not present at base -> ERR_INVALID_BASELINE_FACTS
  write(wt, 'src/new-component.mjs', 'export const n = 1;\n');
  write(wt, factsRel, '## Verified Code Facts\n- `src/new-component.mjs:1` defines new component\n');
  assert.ok(checkContractStructure({ dir, repoRoot: wt, requireFilledFacts: true, base: 'main' }).errors.some((e) => e.code === 'ERR_INVALID_BASELINE_FACTS'));

  // Cites a directory path (git tree, not blob) -> ERR_INVALID_BASELINE_FACTS
  write(wt, factsRel, '## Verified Code Facts\n- `src:1` directory line\n');
  assert.ok(checkContractStructure({ dir, repoRoot: wt, requireFilledFacts: true, base: 'main' }).errors.some((e) => e.code === 'ERR_INVALID_BASELINE_FACTS'), 'directory citation must fail');

  // Trailing newline must not create a phantom extra line (src/app.mjs has 1 physical line)
  write(wt, factsRel, '## Verified Code Facts\n- `src/app.mjs:2` phantom line\n');
  assert.ok(checkContractStructure({ dir, repoRoot: wt, requireFilledFacts: true, base: 'main' }).errors.some((e) => e.code === 'ERR_INVALID_BASELINE_FACTS'), 'trailing-newline phantom line must fail');

  // Cites out-of-range line -> ERR_INVALID_BASELINE_FACTS
  write(wt, factsRel, '## Verified Code Facts\n- `src/app.mjs:999` exports something\n');
  assert.ok(checkContractStructure({ dir, repoRoot: wt, requireFilledFacts: true, base: 'main' }).errors.some((e) => e.code === 'ERR_INVALID_BASELINE_FACTS'));

  // Restore real base fact
  write(wt, factsRel, savedFacts);

  // Missing Design Seams on >=2 active tasks -> ERR_MISSING_DESIGN_SEAMS
  const tasksAbs = path.join(dir, 'tasks.md');
  const savedTasks = fs.readFileSync(tasksAbs, 'utf8');
  fs.writeFileSync(tasksAbs, savedTasks.replace(/## Design Seams[\s\S]*?(?=## 1\.)/, ''));
  assert.ok(checkContractStructure({ dir, repoRoot: wt, requireFilledFacts: true, base: 'main' }).errors.some((e) => e.code === 'ERR_MISSING_DESIGN_SEAMS'));

  // UI task missing Acceptance: -> ERR_MISSING_UI_ACCEPTANCE
  fs.writeFileSync(tasksAbs, savedTasks.replace(/  - Acceptance:[^\n]*\n/, ''));
  assert.ok(checkContractStructure({ dir, repoRoot: wt, requireFilledFacts: true, base: 'main' }).errors.some((e) => e.code === 'ERR_MISSING_UI_ACCEPTANCE'));

  // Single active task without Design Seams is still allowed (only >=2 active tasks require it)
  fs.writeFileSync(tasksAbs, savedTasks.replace(/## Design Seams[\s\S]*?(?=## 1\.)/, '').replace(/\n- \[[ x]\] 1\.2 T-02[\s\S]*$/, '\n').replace('- Scenarios: SCEN-BFC-01', '- Scenarios: SCEN-BFC-01\n'));
  fs.writeFileSync(path.join(dir, 'specs', slug, 'spec.md'), fs.readFileSync(path.join(dir, 'specs', slug, 'spec.md'), 'utf8').split('#### Scenario: SCEN-BFC-02')[0]);
  const singleTask = checkContractStructure({ dir, repoRoot: wt, requireFilledFacts: true, base: 'main' });
  assert.equal(singleTask.errors.some((e) => e.code === 'ERR_MISSING_DESIGN_SEAMS'), false, JSON.stringify(singleTask.errors));
});

test('SCEN-GSC-09: Lite (mode:none) oversize diffs require review across risk-scan and native pre-push gate', (t) => {
  const { repo, wt } = makeEnv(t, 'lite-oversize', { files: ['src/app.mjs', 'src/one.mjs'] });
  assert.equal(cli(wt, ['bind-change', '--none', 'small mechanical tweak', '--cwd', wt]).status, 0);

  // Small 1-file Lite diff -> no review required
  write(wt, 'src/one.mjs', 'export const v = 2;\n');
  git(wt, 'add', '.');
  git(wt, 'commit', '-qm', 'lite small');
  const small = scanRepo({ cwd: wt, base: 'main', head: 'HEAD', trackedOnly: true });
  assert.equal(small.reviewRequired, false, JSON.stringify(small.reviewTriggers));

  // Grow to 6 behavioral files in same scope -> lite-oversize forces reviewRequired
  for (let i = 1; i <= 5; i++) write(wt, `src/extra-${i}.mjs`, `export const e${i} = ${i};\n`);
  git(wt, 'add', '.');
  git(wt, 'commit', '-qm', 'lite grew to 6 src files');
  const head = git(wt, 'rev-parse', 'HEAD');
  const big = scanRepo({ cwd: wt, base: 'main', head: 'HEAD', trackedOnly: true });
  assert.equal(big.behavioralSources.length >= 6, true);
  assert.equal(big.reviewRequired, true);
  assert.ok(big.reviewTriggers.includes('lite-oversize'), big.reviewTriggers.join(','));

  // Native pre-push into main with a valid verify receipt but NO review signoff must demand anchasi PASS (not warn-only scale-only)
  const gd = gitDirOf(wt);
  fs.writeFileSync(path.join(gd, 'paseo-tier2-verify.json'), JSON.stringify({ tip: head, allVerifyPassed: true, closureOk: true, closureRequested: false, at: Date.now() }));
  const prePush = spawnSync(process.execPath, [MERGE_GATE_HOOK, '--hook=pre-push', 'origin', 'file:///tmp/origin'], {
    cwd: wt,
    input: `refs/heads/feat/lite-oversize ${head} refs/heads/main ${git(repo, 'rev-parse', 'main')}\n`,
    encoding: 'utf8',
    env: { ...GIT_ENV, PIPELINE_HOME: PIPELINE_ROOT },
  });
  assert.equal(prePush.status, 1, `lite-oversize without review must be blocked on push: ${prePush.stdout} ${prePush.stderr}`);
  assert.match(prePush.stderr, /anchasi PASS|HUMAN_ACCEPT/);
});

test('SCEN-GSC-06 (cross-case): signed review cannot launder a matching non-closure receipt at pre-push, and absence of receipt still allows signed push', (t) => {
  const { repo, wt, slug } = makeEnv(t, 'signed-push');
  writeContract(wt, slug, { scenPrefix: 'SGP', ui: false, checked: true });
  const bind = cli(wt, ['bind-change', slug, '--cwd', wt]);
  assert.equal(bind.status, 0, bind.stderr);
  write(wt, 'test/a.test.mjs', '// SCEN-SGP-01 SCEN-SGP-02\n');
  git(wt, 'add', '.');
  git(wt, 'commit', '-qm', 'test: trace scenarios');
  const head = git(wt, 'rev-parse', 'HEAD');
  const baseMain = git(repo, 'rev-parse', 'main');
  const gd = gitDirOf(wt);

  const rv = recordReview({ cwd: wt, mode: 'tier2', verdict: 'PASS', reviewer: 'anchasi-push-test', sha: head });
  assert.equal(rv.ok, true);

  const runPush = () => spawnSync(process.execPath, [MERGE_GATE_HOOK, '--hook=pre-push', 'origin', 'file:///tmp/origin'], {
    cwd: wt,
    input: `refs/heads/feat/${slug} ${head} refs/heads/main ${baseMain}\n`,
    encoding: 'utf8',
    env: { ...GIT_ENV, PIPELINE_HOME: PIPELINE_ROOT },
  });

  // Deadlock 1 preserved: no receipt file at all + signed PASS -> allowed
  fs.rmSync(path.join(gd, 'paseo-tier2-verify.json'), { force: true });
  assert.equal(runPush().status, 0, 'signed push without receipt file should still pass (Deadlock 1)');

  // Signed PASS + matching non-closure receipt at tip -> blocked
  fs.writeFileSync(path.join(gd, 'paseo-tier2-verify.json'), JSON.stringify({ tip: head, allVerifyPassed: true, closureOk: true, closureRequested: false, at: Date.now() }));
  const badPush = runPush();
  assert.equal(badPush.status, 1, `signed push must not launder non-closure receipt: ${badPush.stderr}`);
  assert.match(badPush.stderr, /lacks closure verification/);

  // Signed PASS + matching closure receipt -> allowed
  fs.writeFileSync(path.join(gd, 'paseo-tier2-verify.json'), JSON.stringify({ tip: head, allVerifyPassed: true, closureOk: true, closureRequested: true, at: Date.now() }));
  const goodPush = runPush();
  assert.equal(goodPush.status, 0, goodPush.stderr);
});

test('SCEN-GSC-09 (cross-checkout): pre-push invoked from primary checkout still enforces branch lite-oversize review', (t) => {
  const { repo, wt } = makeEnv(t, 'lite-xco', { files: ['src/app.mjs'] });
  assert.equal(cli(wt, ['bind-change', '--none', 'lite cross checkout', '--cwd', wt]).status, 0);
  for (let i = 1; i <= 6; i++) write(wt, `src/f${i}.mjs`, `export const v${i} = ${i};\n`);
  git(wt, 'add', '.');
  git(wt, 'commit', '-qm', 'lite 6 files');
  const head = git(wt, 'rev-parse', 'HEAD');
  const baseMain = git(repo, 'rev-parse', 'main');
  const gd = gitDirOf(wt);

  // scanRepo called directly from primary checkout cwd without explicit binding also resolves branch binding
  const fromPrimary = scanRepo({ cwd: repo, base: 'main', head, trackedOnly: true });
  assert.equal(fromPrimary.reviewRequired, true);
  assert.ok(fromPrimary.reviewTriggers.includes('lite-oversize'), fromPrimary.reviewTriggers.join(','));

  // Supply valid tier2-verify receipt so ONLY missing review could block (isolates review check from verify receipt)
  fs.writeFileSync(path.join(gd, 'paseo-tier2-verify.json'), JSON.stringify({ tip: head, allVerifyPassed: true, closureOk: true, closureRequested: false, at: Date.now() }));
  const prePushFromMain = spawnSync(process.execPath, [MERGE_GATE_HOOK, '--hook=pre-push', 'origin', 'file:///tmp/origin'], {
    cwd: repo,
    input: `refs/heads/feat/lite-xco ${head} refs/heads/main ${baseMain}\n`,
    encoding: 'utf8',
    env: { ...GIT_ENV, PIPELINE_HOME: PIPELINE_ROOT },
  });
  assert.equal(prePushFromMain.status, 1, `pre-push from primary checkout must block oversized Lite without review: ${prePushFromMain.stderr}`);
  assert.match(prePushFromMain.stderr, /anchasi PASS|HUMAN_ACCEPT/);
});
