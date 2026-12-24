import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { isPathWithinScopes, writeTaskGuard, readTaskGuard } from '../lib/hook-core.mjs';
import { assessBashWriteEscape } from '../lib/bash-guard.mjs';
import { scanChanges } from '../lib/risk-scan.mjs';
import { proveVerifyCommand, buildNarrowTestCommandsForFiles, discoverIncrementalVerifyCommands } from '../lib/verify-runner.mjs';
import { dispatchSlice, landSlice } from '../lib/slice-dispatch.mjs';
import { runTier2Verify } from '../tier2-verify.mjs';
import { gitDirOf } from '../lib/git.mjs';
import { readChangeBinding, writeChangeBinding, computeSpecHash } from '../lib/openspec.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const hook = path.join(ROOT, 'hooks/tool-guard-hook.mjs');
const PLUGIN_DIR = path.join(ROOT, 'plugin');
const run = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
function transpilePluginGuards(t) {
  const req = createRequire(path.join(PLUGIN_DIR, 'package.json'));
  const ts = req('typescript');
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p0-plugin-'));
  t.after(() => fs.rmSync(outDir, { recursive: true, force: true }));
  fs.symlinkSync(path.join(PLUGIN_DIR, 'node_modules'), path.join(outDir, 'node_modules'));
  fs.mkdirSync(path.join(outDir, 'server'));
  fs.copyFileSync(path.join(PLUGIN_DIR, 'server', 'roles.json'), path.join(outDir, 'server', 'roles.json'));
  fs.copyFileSync(path.join(PLUGIN_DIR, 'server', 'policy.json'), path.join(outDir, 'server', 'policy.json'));
  for (const name of ['config', 'state', 'guards']) {
    const source = fs.readFileSync(path.join(PLUGIN_DIR, 'server', `${name}.ts`), 'utf8');
    const output = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } });
    fs.writeFileSync(path.join(outDir, 'server', `${name}.js`), output.outputText, 'utf8');
  }
  return req(path.join(outDir, 'server', 'guards.js'));
}
function repo(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'p0-safety-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const main = path.join(dir, 'repo'); const wt = path.join(dir, 'slice');
  fs.mkdirSync(path.join(main, 'src'), { recursive: true }); fs.mkdirSync(path.join(main, 'test'), { recursive: true });
  fs.writeFileSync(path.join(main, 'src/a.mjs'), 'export const a = 1;\n'); fs.writeFileSync(path.join(main, 'src/a.txt'), 'text\n');
  run(main, 'init', '-q', '-b', 'main');
  run(main, 'config', 'user.email', 'p0@example.test'); run(main, 'config', 'user.name', 'p0');
  run(main, 'add', '.'); run(main, 'commit', '-qm', 'seed'); run(main, 'worktree', 'add', '-q', '-b', 'slice/red', wt, 'main');
  const gd = run(wt, 'rev-parse', '--git-dir');
  return { dir, main, wt, gitDir: path.resolve(wt, gd) };
}
function callHook(payload, env = {}) {
  const r = spawnSync(process.execPath, [hook], { cwd: payload.cwd, input: JSON.stringify(payload), encoding: 'utf8', env: { ...process.env, ...env } });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput || {} : {};
}

test('SCEN-P0-01 cross-worktree Write/Edit is denied by caller guard; ** glob spans nested mjs only', (t) => {
  const r = repo(t); writeTaskGuard(r.gitDir, { taskId: 'slice:red', role: 'gongbu', scopes: ['src/**/*.mjs'], immutablePaths: [] });
  assert.equal(isPathWithinScopes('src/a/b/c.mjs', ['src/**/*.mjs']), true);
  assert.equal(isPathWithinScopes('src/a/b/c.txt', ['src/**/*.mjs']), false);
  const escaped = ['Write', 'Edit'].map((tool_name) => callHook({ tool_name, cwd: r.wt, tool_input: { file_path: path.join(r.main, 'src/a.mjs'), content: 'escape' } }).permissionDecision);
  assert.deepEqual(escaped, ['deny', 'deny']);
});

test('SCEN-P0-02 Bash assessment blocks guarded worker patch/perl/truncate/git and variable/removal escapes plus immutable overlap', (t) => {
  const r = repo(t); writeTaskGuard(r.gitDir, { taskId: 'slice:red', role: 'gongbu', scopes: ['test/'], immutablePaths: ['test/immutable'] });
  const cases = ['patch test/a.test.mjs < /tmp/p', 'perl -i -pe s/a/b/ test/a.test.mjs', 'truncate -s 0 test/a.test.mjs', 'git apply /tmp/p.diff', 'git checkout -- test/a.test.mjs', 'git restore test/a.test.mjs', 'echo x > $FILE', 'rm $TARGET', 'rm -rf test'];
  const denied = cases.map((command) => { const assessed = assessBashWriteEscape(command, r.wt); return Boolean(assessed && /guard|task|scope|immutable/i.test(assessed.reasonCode)); });
  assert.deepEqual(denied, cases.map(() => true), cases.filter((_, i) => !denied[i]).join(', '));
});

test('SCEN-P0-03 bound orchestrator allows legitimate git/handoff/spec/outside operations but blocks direct src and test edits', (t) => {
  const r = repo(t); fs.writeFileSync(path.join(r.gitDir, 'paseo-change-binding.json'), JSON.stringify({ mode: 'openspec', change: 'bound', strictTdd: true }));
  const metaHome = fs.mkdtempSync(path.join(os.tmpdir(), 'p0-orchestrator-')); t.after(() => fs.rmSync(metaHome, { recursive: true, force: true }));
  const enc = r.wt.replace(/^\/+/, '').replaceAll('/', '-'); fs.mkdirSync(path.join(metaHome, 'agents', enc), { recursive: true }); fs.writeFileSync(path.join(metaHome, 'agents', enc, 'orch.json'), JSON.stringify({ id: 'orch', title: '[Pipeline] shangshu', labels: { 'pipeline.role': 'shangshu' } }));
  for (const command of ['git push origin feature', 'echo x > handoff-progress.md', 'git restore openspec/changes/foo/tasks.md', `echo x > ${path.join(r.dir, 'outside.txt')}`]) {
    const assessed = assessBashWriteEscape(command, r.wt);
    assert.notEqual(assessed?.reasonCode, 'orchestrator_direct_code_edit', command);
    if (command.startsWith('echo')) { const file = command.includes('handoff') ? path.join(r.wt, 'handoff-progress.md') : path.join(r.dir, 'outside.txt'); const hookOut = callHook({ tool_name: 'Write', cwd: r.wt, tool_input: { file_path: file, content: 'x' } }, { PASEO_HOME: metaHome, PASEO_AGENT_ID: 'orch' }); assert.notEqual(hookOut.permissionDecision, 'deny', file); }
  }
  for (const file of ['src/a.mjs', 'test/a.test.mjs']) {
    const out = callHook({ tool_name: 'Write', cwd: r.wt, tool_input: { file_path: path.join(r.wt, file), content: 'x' } });
    assert.equal(out.permissionDecision, 'deny', file);
  }
});

test('SCEN-P0-04 chanpin and anchasi failover preserve read-only mode in hook and plugin', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'p0-home-')); t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const profiles = [
    { id: 'agent_profile_chanpin', name: '产品', provider: 'claude', model: 'cp-old', modeId: 'read-only' },
    { id: 'agent_profile_anchasi', name: '审查（按察司）', provider: 'claude', model: 'ac-old', modeId: 'plan' },
    { id: 'agent_profile_gongbu', name: '开发（工部）', provider: 'codex', model: 'new', modeId: 'auto' },
    { id: 'agent_profile_hanlin', name: '翰林', provider: 'openai', model: 'writer', modeId: 'auto' },
    { id: 'agent_profile_antigravity', name: 'antigravity', provider: 'antigravity', model: 'gemini-4-hydrogen', modeId: 'auto' },
  ];
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ daemon: { agentProfiles: profiles } }));
  const health = path.join(home, 'health.json');
  const configureHealth = (entries) => fs.writeFileSync(health, JSON.stringify(Object.fromEntries(entries.map((pair) => [pair, { cooldownUntil: Date.now() + 60000 }]))));
  configureHealth(['claude/cp-old', 'claude/ac-old']);
  for (const [role, pair, modeId] of [['chanpin', 'codex/new', 'read-only'], ['anchasi', 'antigravity/gemini-4-hydrogen', 'plan']]) {
    const r = spawnSync(process.execPath, [hook], { input: JSON.stringify({ tool_name: 'mcp__paseo__create_agent', tool_input: { provider: role, title: role, initialPrompt: 'review' } }), encoding: 'utf8', env: { ...process.env, PASEO_HOME: home, PIPELINE_PROVIDER_HEALTH_FILE: health } });
    assert.equal(r.status, 0, r.stderr); const result = JSON.parse(r.stdout).hookSpecificOutput;
    assert.equal(result.updatedInput?.settings?.modeId, modeId);
    assert.equal(result.updatedInput?.provider, pair);
  }
  configureHealth(['claude/cp-old', 'claude/ac-old', 'antigravity/gemini-4-hydrogen']);
  const anchasiFallback = spawnSync(process.execPath, [hook], { input: JSON.stringify({ tool_name: 'mcp__paseo__create_agent', tool_input: { provider: 'anchasi', title: 'anchasi', initialPrompt: 'review' } }), encoding: 'utf8', env: { ...process.env, PASEO_HOME: home, PIPELINE_PROVIDER_HEALTH_FILE: health } });
  assert.equal(anchasiFallback.status, 0, anchasiFallback.stderr);
  const anchasiHook = JSON.parse(anchasiFallback.stdout).hookSpecificOutput.updatedInput;
  assert.equal(anchasiHook.provider, 'openai/writer'); assert.equal(anchasiHook.settings?.modeId, 'plan');

  const { evaluateAgentCreateBefore } = transpilePluginGuards(t);
  process.env.PASEO_HOME = home; process.env.PIPELINE_PROVIDER_HEALTH_FILE = health; process.env.PIPELINE_PLUGIN_BYPASS = '0';
  const store = { findActiveInWorktree: () => [], countActiveWritersForRepo: () => [] };
  for (const [role, model, expectedMode] of [['chanpin', 'cp-old', 'read-only'], ['anchasi', 'ac-old', 'plan']]) {
    const result = evaluateAgentCreateBefore({ config: { provider: 'claude', model, modeId: expectedMode, title: `[Pipeline] ${role}`, cwd: home }, metadata: {} }, store, home);
    assert.equal(result.config.provider, role === 'chanpin' ? 'codex' : 'openai');
    assert.equal(result.config.model, role === 'chanpin' ? 'new' : 'writer');
    assert.equal(result.config.modeId, expectedMode);
  }
});

test('SCEN-P0-05 auth/concurrency logging hunks retain hard review risk and permissive filter is retired', () => {
  for (const [file, line, cls] of [['src/auth/session.mjs', '+console.log(doSecretMutation())', 'auth'], ['src/worker/lease.mjs', '+logger.info(tokenValue)', 'concurrency']]) {
    const result = scanChanges({ entries: [{ status: 'M', file }], diffText: `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-old();\n${line}\n` });
    assert.equal(result.reviewRequired, true); assert.ok(result.classes.includes(cls));
  }
  const source = fs.readFileSync(path.join(ROOT, 'lib/risk-scan.mjs'), 'utf8');
  assert.doesNotMatch(source, /NON_BEHAVIORAL_LINE/);
});

test('SCEN-P0-06 value-taking flags prove; subpackage Vitest/Jest commands run from package cwd', (t) => {
  for (const cmd of ['npm --prefix packages/a test', 'pnpm --filter pkg test', 'npm test --cwd packages/a']) assert.equal(proveVerifyCommand(cmd).ok, true, cmd);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p0-pkg-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pkg = path.join(root, 'packages/web'); fs.mkdirSync(path.join(pkg, 'test'), { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'web', scripts: { test: 'vitest run' }, devDependencies: { vitest: '*' } }));
  fs.writeFileSync(path.join(pkg, 'test/a.test.ts'), 'test("a",()=>{});');
  for (const cmd of [...buildNarrowTestCommandsForFiles(root, ['packages/web/test/a.test.ts']), ...discoverIncrementalVerifyCommands(root, 'HEAD', { files: ['packages/web/test/a.test.ts'] }).commands]) {
    assert.match(cmd, /cd\s+packages\/web/, cmd); assert.match(cmd, /vitest|jest/, cmd);
  }
});

test('SCEN-P0-07 closure rejects static immutable coverage, treats default SHA as closure, and accepts broad non-JS coverage', async (t) => {
  const source = fs.readFileSync(path.join(ROOT, 'tier2-verify.mjs'), 'utf8');
  const r = repo(t); const feature = path.join(r.dir, 'feature');
  run(r.main, 'worktree', 'add', '-q', '-b', 'feat/closure', feature, 'main');
  fs.mkdirSync(path.join(feature, 'test'), { recursive: true });
  fs.writeFileSync(path.join(feature, 'test/a.test.mjs'), "import test from 'node:test'; test('SCEN-P0-07 a',()=>{});\n");
  fs.mkdirSync(path.join(feature, 'openspec/changes/closure/specs/example'), { recursive: true });
  fs.writeFileSync(path.join(feature, 'openspec/changes/closure/.openspec.yaml'), 'schema: paseo-tier2\n');
  fs.writeFileSync(path.join(feature, 'openspec/changes/closure/tasks.md'), '# Tasks\n- [x] T1 implement scenario\n');
  fs.writeFileSync(path.join(feature, 'openspec/changes/closure/specs/example/spec.md'), '# Spec\n## ADDED Requirements\n### Requirement: Closure behavior\n#### Scenario: SCEN-P0-07 verify closure\n- WHEN verify runs\n- THEN closure checks immutable test\n');
  run(feature, 'add', '.'); run(feature, 'commit', '-qm', 'closure fixture');
  writeChangeBinding(gitDirOf(feature), { mode: 'openspec', change: 'closure', specHash: computeSpecHash(path.join(feature, 'openspec/changes/closure')), immutableTests: ['test/a.test.mjs'] });
  const staticRun = await runTier2Verify(['main', '--verify', 'node --check test/a.test.mjs', '--closure', '--json'], { cwd: feature, quiet: true });
  assert.equal(staticRun.data?.specClosure != null, true);
  const staticSource = fs.readFileSync(path.join(ROOT, 'tier2-verify.mjs'), 'utf8');
  assert.match(staticSource, /isStaticVerifyCommand\(cmd\)/, 'static node --check must not satisfy immutable coverage');
  assert.ok(staticRun.data?.autoDiscoveredVerify?.includes('node --test test/a.test.mjs'), 'node --check must not count as behavioral coverage');
  assert.equal(staticRun.data?.specClosure?.ok, true);
  const shaRun = await runTier2Verify([run(r.main, 'rev-parse', 'HEAD'), '--verify', 'node --test test/a.test.mjs', '--json'], { cwd: feature, quiet: true });
  assert.equal(shaRun.data?.specClosure != null, true, 'default-branch HEAD SHA must activate closure');
  assert.equal(shaRun.data?.specClosure?.ok, true);

  const cargoPrimary = path.join(r.dir, 'cargo-primary'); fs.mkdirSync(path.join(cargoPrimary, 'tests'), { recursive: true });
  run(cargoPrimary, 'init', '-q', '-b', 'main');
  run(cargoPrimary, 'config', 'user.email', 'p0@example.test'); run(cargoPrimary, 'config', 'user.name', 'p0');
  fs.writeFileSync(path.join(cargoPrimary, 'Cargo.toml'), '[package]\nname = "p0closure"\nversion = "0.1.0"\nedition = "2021"\n');
  fs.writeFileSync(path.join(cargoPrimary, 'tests/it.rs'), "#[test] fn it_works() { assert_eq!(2, 1 + 1); }\n");
  run(cargoPrimary, 'add', '.'); run(cargoPrimary, 'commit', '-qm', 'cargo seed');
  const cargoRepo = path.join(r.dir, 'cargo-feature'); run(cargoPrimary, 'worktree', 'add', '-q', '-b', 'feat/cargo-closure', cargoRepo, 'main');
  fs.mkdirSync(path.join(cargoRepo, 'openspec/changes/closure/specs/example'), { recursive: true });
  fs.writeFileSync(path.join(cargoRepo, 'openspec/changes/closure/.openspec.yaml'), 'schema: paseo-tier2\n');
  fs.writeFileSync(path.join(cargoRepo, 'openspec/changes/closure/tasks.md'), '# Tasks\n- [x] T1 implement scenario\n');
  fs.writeFileSync(path.join(cargoRepo, 'openspec/changes/closure/specs/example/spec.md'), '# Spec\n## ADDED Requirements\n### Requirement: Cargo coverage\n#### Scenario: SCEN-P0-07 cargo test coverage\n- WHEN cargo test runs\n- THEN immutable integration test is covered\n');
  fs.writeFileSync(path.join(cargoRepo, 'tests/it.rs'), "// SCEN-P0-07\n#[test] fn it_works() { assert_eq!(2, 1 + 1); }\n");
  run(cargoRepo, 'add', '.'); run(cargoRepo, 'commit', '-qm', 'cargo contract and immutable test');
  writeChangeBinding(gitDirOf(cargoRepo), { mode: 'openspec', change: 'closure', specHash: computeSpecHash(path.join(cargoRepo, 'openspec/changes/closure')), immutableTests: ['tests/it.rs'] });
  const cargo = await runTier2Verify(['main', '--verify', 'cargo test', '--closure', '--json'], { cwd: cargoRepo, quiet: true });
  assert.equal(cargo.data?.isolatedWorktree, true);
  assert.equal(cargo.data?.specClosure?.ok, true);
  assert.doesNotMatch(cargo.data?.error || '', /IMMUTABLE_TEST_UNVERIFIED/);
  assert.equal((cargo.data?.specClosure?.unverifiedImmutableTests || []).includes('tests/it.rs'), false);
  for (const [command, immutable] of [['cargo test --lib', 'tests/it.rs'], ['go test ./pkg/ready', 'pkg/payment/payment_test.go'], ['pytest tests/test_smoke.py', 'tests/test_payments.py']]) {
    const probeDir = path.join(r.dir, `narrow-${immutable.replaceAll('/', '-')}`); fs.mkdirSync(path.dirname(path.join(probeDir, immutable)), { recursive: true }); fs.mkdirSync(probeDir, { recursive: true });
    const primary = path.join(probeDir, 'primary'); fs.mkdirSync(primary, { recursive: true });
    run(primary, 'init', '-q', '-b', 'main'); run(primary, 'config', 'user.email', 'p0@example.test'); run(primary, 'config', 'user.name', 'p0');
    fs.mkdirSync(path.join(primary, path.dirname(immutable)), { recursive: true }); fs.writeFileSync(path.join(primary, immutable), '// SCEN-P0-07\n');
    if (command.startsWith('cargo')) fs.writeFileSync(path.join(primary, 'Cargo.toml'), '[package]\nname="narrow"\nversion="0.1.0"\nedition="2021"\n');
    if (command.startsWith('go')) { fs.writeFileSync(path.join(primary, 'go.mod'), 'module narrow.test\n\ngo 1.20\n'); fs.mkdirSync(path.join(primary, 'pkg/ready'), { recursive: true }); fs.writeFileSync(path.join(primary, 'pkg/ready/ready.go'), 'package ready\n'); }
    run(primary, 'add', '.'); run(primary, 'commit', '-qm', 'seed narrow fixture');
    const featureNarrow = path.join(probeDir, 'feature'); run(primary, 'worktree', 'add', '-q', '-b', 'feat/narrow-probe', featureNarrow, 'main');
    fs.mkdirSync(path.join(featureNarrow, 'openspec/changes/closure/specs/example'), { recursive: true });
    fs.writeFileSync(path.join(featureNarrow, 'openspec/changes/closure/.openspec.yaml'), 'schema: paseo-tier2\n');
    fs.writeFileSync(path.join(featureNarrow, 'openspec/changes/closure/tasks.md'), '# Tasks\n- [x] T1 narrow coverage\n  - Scenarios: SCEN-P0-07\n');
    fs.writeFileSync(path.join(featureNarrow, 'openspec/changes/closure/specs/example/spec.md'), '# Spec\n## ADDED Requirements\n### Requirement: Narrow coverage\nBehavioral coverage must include every immutable test selector.\n#### Scenario: SCEN-P0-07 narrow selectors stay narrow\n- WHEN narrow command runs\n- THEN unrelated immutable test remains uncovered\n');
    run(featureNarrow, 'add', '.'); run(featureNarrow, 'commit', '-qm', 'bind narrow fixture');
    writeChangeBinding(gitDirOf(featureNarrow), { mode: 'openspec', change: 'closure', specHash: computeSpecHash(path.join(featureNarrow, 'openspec/changes/closure')), immutableTests: [immutable] });
    const narrowRun = await runTier2Verify(['main', '--verify', command, '--closure', '--json'], { cwd: featureNarrow, quiet: true });
    assert.ok(!narrowRun.data?.autoDiscoveredVerify?.includes(command), `${command} must not count as broad coverage for unrelated immutable test ${immutable}`);
    if (command.includes('./pkg/ready')) assert.ok(narrowRun.data?.autoDiscoveredVerify?.includes('go test ./pkg/payment'), 'narrow Go package selector must trigger separate coverage for unrelated immutable package');
    if (command.includes('test_smoke')) assert.ok(narrowRun.data?.autoDiscoveredVerify?.some((candidate) => candidate.includes('tests/test_payments.py')), 'narrow pytest selector must trigger separate coverage for unrelated immutable file');
  }
  assert.equal(proveVerifyCommand('cargo test').ok, true);
  assert.equal(proveVerifyCommand('go test ./...').ok, true);
  assert.equal(proveVerifyCommand('pytest').ok, true);
  assert.equal(proveVerifyCommand('npm test').ok, true);
  assert.doesNotMatch(source, /computeContractDigest/); assert.match(source, /computeSpecHash/);
});

test('SCEN-P0-09 landSlice uses narrow verification and leaves Red sibling for feature closure', async (t) => {
  const r = repo(t); const feature = path.join(r.dir, 'feature');
  run(r.main, 'worktree', 'add', '-q', '-b', 'feat/narrow', feature, 'main');
  const changeDir = path.join(feature, 'openspec/changes/narrow');
  fs.mkdirSync(path.join(changeDir, 'specs/example'), { recursive: true });
  fs.mkdirSync(path.join(feature, 'test'), { recursive: true });
  fs.writeFileSync(path.join(changeDir, '.openspec.yaml'), 'schema: paseo-tier2\n');
  fs.writeFileSync(path.join(changeDir, 'tasks.md'), '# Tasks\n## Design Seams\n- Reused: narrow\n- [x] T1 narrow landing\n  - Scenarios: SCEN-P0-09\n- [x] T2 sibling closure\n');
  fs.writeFileSync(path.join(changeDir, 'specs/example/spec.md'), '# Spec\n## ADDED Requirements\n### Requirement: Slice landing SHALL verify changed tests only\nWhen slice lands, incremental verification SHALL avoid unimplemented sibling immutable tests.\n#### Scenario: SCEN-P0-09 incremental slice landing\n- WHEN a slice lands\n- THEN sibling Red remains for closure\n');
  fs.mkdirSync(path.join(feature, 'src'), { recursive: true });
  fs.writeFileSync(path.join(feature, 'src/t1-implementation.mjs'), 'export const t1 = false;\n');
  fs.writeFileSync(path.join(feature, 'test/t1.test.mjs'), "import test from 'node:test'; import assert from 'node:assert/strict'; import { t1 } from '../src/t1-implementation.mjs'; test('SCEN-P0-09 t1 green',()=>assert.equal(t1,true));\n");
  fs.writeFileSync(path.join(feature, 'test/t2.test.mjs'), "import test from 'node:test'; import assert from 'node:assert/strict'; test('t2 red',()=>assert.equal(1,2));\n");
  run(feature, 'add', '.'); run(feature, 'commit', '-qm', 'feature contract and Red siblings');
  writeChangeBinding(gitDirOf(feature), { mode: 'openspec', change: 'narrow', specHash: computeSpecHash(changeDir), immutableTests: ['test/t1.test.mjs', 'test/t2.test.mjs'] });
  const slice = path.join(r.dir, 'slice-t1'); run(r.main, 'worktree', 'add', '-q', '-b', 'slice/t1', slice, 'feat/narrow');
  fs.writeFileSync(path.join(slice, 'src/t1-implementation.mjs'), 'export const t1 = true;\n');
  run(slice, 'add', '.'); run(slice, 'commit', '-qm', 'slice t1 implementation');
  writeTaskGuard(gitDirOf(slice), { taskId: 'slice:t1', role: 'gongbu', change: 'narrow', scopes: ['src/t1-implementation.mjs'], immutablePaths: ['test/t1.test.mjs', 'test/t2.test.mjs'] });
  const landed = await landSlice({ branch: 'slice/t1', base: 'feat/narrow', verify: ['node --test test/t1.test.mjs'], autoVerify: false, cwd: slice });
  assert.equal(landed.ok, true, JSON.stringify(landed));
  assert.equal(landed.ship?.verify?.verifyLayer, 'incremental');
  const closure = await runTier2Verify(['main', '--closure', '--verify', 'node --test test/t1.test.mjs', '--json'], { cwd: feature, quiet: true });
  assert.equal(closure.data?.verdict, 'FAIL');
  assert.equal(closure.data?.specClosure?.ok, true);
  assert.ok(closure.data?.verifyResults.some((result) => result.command.includes('test/t2.test.mjs') && result.ok === false));
});

test('SCEN-P0-10 dispatch compiles scope, map, harness and incremental verify from base worktree', (t) => {
  const r = repo(t); const feature = path.join(r.dir, 'feature');
  run(r.main, 'worktree', 'add', '-q', '-b', 'feat/base-context', feature, 'main');
  fs.writeFileSync(path.join(feature, 'src/newly-landed.mjs'), 'export function uniqueBaseExport() { return 1; }\n');
  fs.writeFileSync(path.join(feature, 'src/consumer.mjs'), "import { uniqueBaseExport } from './newly-landed.mjs';\nexport const consume = () => uniqueBaseExport();\n");
  fs.mkdirSync(path.join(feature, 'test'), { recursive: true });
  fs.writeFileSync(path.join(feature, 'test/base.test.mjs'), "import { uniqueBaseExport } from '../src/newly-landed.mjs';\nassert.equal(uniqueBaseExport(), 1);\n");
  fs.mkdirSync(path.join(feature, '.paseo'), { recursive: true });
  fs.writeFileSync(path.join(feature, '.paseo/harness.json'), JSON.stringify({ verify: { fast: ['node --test test/base.test.mjs'] } }));
  run(feature, 'add', '.'); run(feature, 'commit', '-qm', 'land base module');
  const baseDispatch = path.join(r.dir, 'base-dispatch'); run(r.main, 'worktree', 'add', '-q', '-b', 'slice/base-dispatch', baseDispatch, 'feat/base-context');
  const out = dispatchSlice({ slug: 'base-source', goal: 'test base context', scope: ['src/consumer.mjs'], cwd: baseDispatch, base: 'feat/base-context', dryRun: true, contractNone: 'test fixture', allowOverlap: true });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.ok(out.readScopes.includes('src/newly-landed.mjs'));
  assert.match(out.createAgentPayload.initialPrompt, /uniqueBaseExport/);
  assert.ok(out.verifyCommands.includes('node --test test/base.test.mjs'));
});

test('SCEN-P0-11 unbound ceshi guard stays null and land never fabricates change binding', async (t) => {
  const r = repo(t);
  const out = dispatchSlice({ slug: 'unbound-clean-slug', goal: 'test binding', role: 'ceshi', scope: ['test/unbound.test.mjs'], cwd: r.main, base: 'main', prepareOnly: true });
  assert.equal(out.ok, true, JSON.stringify(out));
  const sliceGitDir = gitDirOf(out.worktree);
  const dispatchedChange = readTaskGuard(sliceGitDir)?.change ?? null;
  fs.mkdirSync(path.join(out.worktree, 'test'), { recursive: true });
  fs.writeFileSync(path.join(out.worktree, 'test/unbound.test.mjs'), "import test from 'node:test'; import assert from 'node:assert/strict'; test('red',()=>assert.equal(1,2));\n");
  run(out.worktree, 'add', '.'); run(out.worktree, 'commit', '-qm', 'unbound Red oracle');
  const landed = await landSlice({ branch: out.branch, base: 'main', verify: ['node --test test/unbound.test.mjs'], cwd: out.worktree });
  assert.equal(landed.ok, true, JSON.stringify(landed));
  assert.equal(dispatchedChange, null);
  assert.equal(fs.existsSync(path.join(gitDirOf(r.main), 'paseo-change-binding.json')), false);
});
