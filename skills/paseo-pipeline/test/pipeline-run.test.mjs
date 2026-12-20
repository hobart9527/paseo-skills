import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../pipeline-run.mjs', import.meta.url));
const briefScript = fileURLToPath(new URL('../brief.mjs', import.meta.url));
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
delete env.NODE_TEST_CONTEXT;

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}
function write(cwd, file, text) {
  const p = path.join(cwd, file);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
}
function run(cwd, args, extraEnv = {}) {
  return spawnSync('node', [script, ...args], { cwd, env: { ...env, ...extraEnv }, encoding: 'utf8' });
}

function makeRepo(t) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'prun-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  write(repo, 'package.json', JSON.stringify({ name: 'demo', type: 'module', scripts: { test: 'node --test test/*.test.mjs' } }));
  write(repo, 'src/a.mjs', 'export const a = () => 1;\n');
  write(repo, 'src/b.mjs', 'export const b = () => 2;\n');
  write(repo, 'test/a.test.mjs', 'import test from "node:test"; import assert from "node:assert/strict"; import { a } from "../src/a.mjs"; test("a", () => assert.equal(a(), 1));\n');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'init');
  return { tmp, repo };
}

test('dispatch-slice -> overlap radar -> land-slice with cleanup lands cleanly onto feature branch', (t) => {
  const { tmp, repo } = makeRepo(t);
  const featWt = path.join(tmp, 'wt-feat');
  git(repo, 'worktree', 'add', '-q', '-b', 'feat/main-track', featWt, 'main');

  // 1) dispatch-slice from feature worktree auto-bases on feat/main-track and writes paseo-task-guard.json
  const d1 = run(featWt, ['dispatch-slice', 's1', '--goal', 'update a', '--scope', 'src/a.mjs,test/a.test.mjs', '--prepare-only', '--worktree-root', path.join(tmp, 'slices'), '--json']);
  assert.equal(d1.status, 0, d1.stderr + d1.stdout);
  const slice1 = JSON.parse(d1.stdout);
  assert.equal(slice1.ok, true);
  assert.equal(slice1.base, 'feat/main-track');
  assert.equal(slice1.branch, 'slice/s1');
  assert.equal(fs.existsSync(slice1.guardPath), true);

  // 2) Second overlapping slice is blocked by radar (exit 40)
  const dOverlap = run(featWt, ['dispatch-slice', 's2', '--goal', 'conflict a', '--scope', 'src/a.mjs', '--prepare-only', '--worktree-root', path.join(tmp, 'slices'), '--json']);
  assert.equal(dOverlap.status, 40, dOverlap.stderr + dOverlap.stdout);
  assert.equal(JSON.parse(dOverlap.stdout).stage, 'radar');

  // 3) Implement in slice worktree, commit, and land-slice --cleanup onto feat/main-track
  write(slice1.worktree, 'src/a.mjs', 'export const a = () => 42;\n');
  write(slice1.worktree, 'test/a.test.mjs', 'import test from "node:test"; import assert from "node:assert/strict"; import { a } from "../src/a.mjs"; test("a", () => assert.equal(a(), 42));\n');
  git(slice1.worktree, 'add', '.');
  git(slice1.worktree, 'commit', '-qm', 'feat(s1): return 42');

  const landed = run(featWt, ['land-slice', 'slice/s1', '--cleanup', '--json']);
  assert.equal(landed.status, 0, landed.stderr + landed.stdout);
  const landData = JSON.parse(landed.stdout);
  assert.equal(landData.ok, true);
  assert.equal(landData.base, 'feat/main-track');
  assert.equal(landData.cleanup.removedWorktree, true);
  assert.equal(landData.cleanup.deletedBranch, true);
  assert.match(fs.readFileSync(path.join(featWt, 'src/a.mjs'), 'utf8'), /42/);
});

test('escalate-tier2 migrates primary edits into a new linked worktree and cleans primary', (t) => {
  const { tmp, repo } = makeRepo(t);
  write(repo, 'src/a.mjs', 'export const a = () => 99;\n');
  write(repo, 'src/new.mjs', 'export const n = 1;\n');
  const res = run(repo, ['escalate-tier2', 'migrate-demo', '--path', path.join(tmp, 'wt-mig'), '--json']);
  assert.equal(res.status, 0, res.stderr + res.stdout);
  const data = JSON.parse(res.stdout);
  assert.equal(data.ok, true);
  assert.deepEqual(data.migratedFiles, ['src/a.mjs', 'src/new.mjs']);
  assert.equal(git(repo, 'status', '--porcelain'), '');
  assert.match(fs.readFileSync(path.join(data.worktree, 'src/a.mjs'), 'utf8'), /99/);
});

test('prepare-author scaffolds lean paseo-tier2 contract, repo-map, and baseline-facts', (t) => {
  const { repo } = makeRepo(t);
  const res = run(repo, ['prepare-author', 'openspec/changes/demo-c1', '--schema', 'paseo-tier2', '--scaffold', '--json']);
  assert.equal(res.status, 0, res.stderr + res.stdout);
  const data = JSON.parse(res.stdout);
  assert.equal(data.schema, 'paseo-tier2');
  assert.equal(fs.existsSync(path.join(repo, 'openspec/changes/demo-c1/baseline-facts.md')), true);
  assert.equal(fs.existsSync(path.join(repo, 'openspec/changes/demo-c1/tasks.md')), true);
  assert.equal(fs.existsSync(path.join(repo, 'openspec/repo-map.md')), true);

  const badSchema = run(repo, ['prepare-author', 'openspec/changes/demo-v1', '--schema', 'paseo-pipeline']);
  assert.notEqual(badSchema.status, 0);
});

test('role-spec resolves role profile from config and repo-map/radar run cleanly', (t) => {
  const { tmp, repo } = makeRepo(t);
  const cfg = path.join(tmp, 'paseo.json');
  fs.writeFileSync(cfg, JSON.stringify({ daemon: { agentProfiles: [{ id: 'agent_profile_gongbu', name: '开发（工部）', provider: 'claude', model: 'flash', modeId: 'auto' }] } }));
  const r = run(repo, ['role-spec', 'gongbu', '--config', cfg, '--json']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).pair, 'claude/flash');

  const rm = run(repo, ['repo-map', '--json']);
  assert.equal(rm.status, 0, rm.stderr);
  assert.match(JSON.parse(rm.stdout).markdown, /Living Repo Map/);

  const rad = run(repo, ['radar', '--json']);
  assert.equal(rad.status, 0, rad.stderr);
  assert.deepEqual(JSON.parse(rad.stdout).overlaps, []);
});

function writeSmokeChange(repo, name, { valid = true } = {}) {
  write(repo, `openspec/changes/${name}/.openspec.yaml`, `schema: paseo-tier2\ncreated: 2026-12-19\n`);
  write(repo, `openspec/changes/${name}/specs/core/spec.md`, valid
    ? '## Purpose\n\nEnsure deterministic OpenSpec contract binding for slice dispatch.\n\n## ADDED Requirements\n\n### Requirement: Slice Demo\n\nThe system SHALL produce deterministic behavior.\n\n#### Scenario: SCEN-DEMO-01 works\n- **WHEN** the slice runs\n- **THEN** it succeeds\n'
    : '## ADDED Requirements\n\n### Requirement: Broken\nNo scenario.\n');
  write(repo, `openspec/changes/${name}/tasks.md`, `# Tier 2 Tasks\n\n- [ ] 1.1 T-01 Implement demo\n  - Depends on: none\n  - Write scope: src/a.mjs\n  - Entry: node src/a.mjs\n  - Verify with: node --test\n  - Scenarios: SCEN-DEMO-01\n`);
}

test('dispatch-slice binds OpenSpec change/task, validates strict, and injects spec context', (t) => {
  const { tmp, repo } = makeRepo(t);
  writeSmokeChange(repo, 'demo-contract', { valid: true });
  const res = run(repo, ['dispatch-slice', 'os-s1', '--goal', 'implement demo', '--scope', 'src/a.mjs', '--change', 'demo-contract', '--task', 'T-01', '--prepare-only', '--worktree-root', path.join(tmp, 'slices'), '--json']);
  assert.equal(res.status, 0, res.stderr + res.stdout);
  const data = JSON.parse(res.stdout);
  assert.equal(data.change, 'demo-contract');
  assert.equal(data.task, 'T-01');
  assert.deepEqual(data.scenarios, ['SCEN-DEMO-01']);
  assert.match(data.createAgentPayload.initialPrompt, /## OpenSpec Change Contract/);
  assert.match(data.createAgentPayload.initialPrompt, /SCEN-DEMO-01/);
  assert.match(data.createAgentPayload.initialPrompt, /Assigned Task/);
  assert.equal(JSON.parse(fs.readFileSync(data.guardPath, 'utf8')).change, 'demo-contract');

  writeSmokeChange(repo, 'bad-contract', { valid: false });
  const bad = run(repo, ['dispatch-slice', 'os-s2', '--goal', 'implement bad', '--scope', 'src/b.mjs', '--change', 'bad-contract', '--prepare-only', '--worktree-root', path.join(tmp, 'slices'), '--json']);
  assert.equal(bad.status, 44, bad.stderr + bad.stdout);
  assert.equal(JSON.parse(bad.stdout).stage, 'openspec');
});

test('R1 repair: dispatch-slice reads project constitution from linked feature worktree branch', (t) => {
  const { tmp, repo } = makeRepo(t);
  const featWt = path.join(tmp, 'wt-feat-constitution');
  git(repo, 'worktree', 'add', '-q', '-b', 'feat/living-constitution', featWt, 'main');
  write(featWt, 'openspec/config.yaml', 'schema: paseo-tier2\ncontext: |\n  Feature branch sentinel constitution.\nrules:\n  specs:\n    - Reuse existing capabilities with MODIFIED or REMOVED deltas.\n');
  git(featWt, 'add', 'openspec/config.yaml');
  git(featWt, 'commit', '-qm', 'docs: add feature-branch constitution');

  const res = run(featWt, ['dispatch-slice', 'const-feat', '--goal', 'verify feature branch constitution', '--scope', 'src/a.mjs', '--prepare-only', '--worktree-root', path.join(tmp, 'slices'), '--json']);
  assert.equal(res.status, 0, res.stderr + res.stdout);
  const prompt = JSON.parse(res.stdout).createAgentPayload.initialPrompt;
  assert.match(prompt, /## Project Domain Constitution[\s\S]*Feature branch sentinel constitution/);
});

test('R1 repair: prepare-author refreshes generated baseline-facts sections while preserving user facts', (t) => {
  const { repo } = makeRepo(t);
  const factsPath = path.join(repo, 'openspec/changes/refresh-demo/baseline-facts.md');
  write(repo, 'openspec/changes/refresh-demo/baseline-facts.md', [
    '# Baseline Facts', '',
    '## Verified Code Facts', '- Custom fact: keep me', '',
    '## Affected Existing Tests', '- test/a.test.mjs', '',
    '## Project Domain Constitution', '', 'old stale constitution sentinel',
    '', '## User Notes', '', '- Hand-written note: preserve me', '',
  ].join('\n'));
  write(repo, 'openspec/specs/accounts/spec.md', '# Accounts\n\nPurpose: Keep account records durable and auditable.\n');
  write(repo, 'openspec/config.yaml', 'schema: paseo-tier2\ncontext: |\n  Refreshed constitution sentinel.\nrules:\n  specs:\n    - Reuse existing capabilities with MODIFIED or REMOVED deltas.\n');

  const first = run(repo, ['prepare-author', 'openspec/changes/refresh-demo', '--repo', repo, '--scaffold', '--json']);
  assert.equal(first.status, 0, first.stderr + first.stdout);
  let facts = fs.readFileSync(factsPath, 'utf8');
  assert.match(facts, /## Verified Code Facts[\s\S]*keep me/);
  assert.match(facts, /## Affected Existing Tests[\s\S]*test\/a\.test\.mjs/);
  assert.match(facts, /## User Notes[\s\S]*Hand-written note: preserve me/);
  assert.equal((facts.match(/^## Existing Capabilities$/gm) || []).length, 1);
  assert.match(facts, /## Existing Capabilities[\s\S]*accounts[\s\S]*durable and auditable/);
  assert.match(facts, /MODIFIED/);
  assert.match(facts, /REMOVED/);
  assert.equal((facts.match(/^## Project Domain Constitution$/gm) || []).length, 1);
  assert.match(facts, /## Project Domain Constitution[\s\S]*Refreshed constitution sentinel/);
  assert.doesNotMatch(facts, /old stale constitution sentinel/);

  write(repo, 'openspec/specs/billing/spec.md', '# Billing\n\nPurpose: Calculate invoices and preserve payment history.\n');
  fs.rmSync(path.join(repo, 'openspec/config.yaml'));
  const second = run(repo, ['prepare-author', 'openspec/changes/refresh-demo', '--repo', repo, '--scaffold', '--json']);
  assert.equal(second.status, 0, second.stderr + second.stdout);
  facts = fs.readFileSync(factsPath, 'utf8');
  assert.match(facts, /## Verified Code Facts[\s\S]*keep me/);
  assert.match(facts, /## User Notes[\s\S]*Hand-written note: preserve me/);
  assert.equal((facts.match(/^## Existing Capabilities$/gm) || []).length, 1);
  assert.match(facts, /## Existing Capabilities[\s\S]*billing[\s\S]*invoices and preserve payment history/);
  assert.doesNotMatch(facts, /## Project Domain Constitution/);
});

test('R2 edge: linked feature worktree without config.yaml never inherits primary checkout constitution', (t) => {
  const { tmp, repo } = makeRepo(t);
  const featWt = path.join(tmp, 'wt-feat-no-config');
  git(repo, 'worktree', 'add', '-q', '-b', 'feat/no-config', featWt, 'main');
  // Primary checkout gains a constitution after the feature worktree was branched without one.
  write(repo, 'openspec/config.yaml', 'schema: paseo-tier2\ncontext: |\n  PRIMARY-ONLY-LEAK-SENTINEL constitution.\nrules:\n  specs:\n    - Reuse existing capabilities with MODIFIED or REMOVED deltas.\n');
  git(repo, 'add', 'openspec/config.yaml');
  git(repo, 'commit', '-qm', 'docs: add primary-only constitution');
  assert.equal(fs.existsSync(path.join(featWt, 'openspec/config.yaml')), false);

  const dispatch = run(featWt, ['dispatch-slice', 'no-leak', '--goal', 'verify no cross-worktree leak', '--scope', 'src/a.mjs', '--prepare-only', '--worktree-root', path.join(tmp, 'slices'), '--json']);
  assert.equal(dispatch.status, 0, dispatch.stderr + dispatch.stdout);
  const dispatchPrompt = JSON.parse(dispatch.stdout).createAgentPayload.initialPrompt;
  assert.doesNotMatch(dispatchPrompt, /## Project Domain Constitution/);
  assert.doesNotMatch(dispatchPrompt, /PRIMARY-ONLY-LEAK-SENTINEL/);

  for (const role of ['tier2', 'tier2-review']) {
    const res = spawnSync('node', [briefScript, role, '--repo', featWt, '--change', 'no-leak', '--json'], { cwd: featWt, env, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr + res.stdout);
    const prompt = JSON.parse(res.stdout).prompt;
    assert.doesNotMatch(prompt, /## Project Domain Constitution/);
    assert.doesNotMatch(prompt, /PRIMARY-ONLY-LEAK-SENTINEL/);
  }
});

test('R2 edge: prepare-author caps rendered Existing Capabilities section to 2400 UTF-8 bytes', (t) => {
  const { repo } = makeRepo(t);
  write(repo, 'openspec/specs/huge/spec.md', `# Huge\n\nPurpose: ${'x'.repeat(3000)}\n`);
  const res = run(repo, ['prepare-author', 'openspec/changes/huge-cap', '--scaffold', '--json']);
  assert.equal(res.status, 0, res.stderr + res.stdout);
  const facts = fs.readFileSync(path.join(repo, 'openspec/changes/huge-cap/baseline-facts.md'), 'utf8');
  const start = facts.indexOf('## Existing Capabilities');
  assert.ok(start >= 0, 'Existing Capabilities section missing');
  const next = facts.indexOf('\n## ', start + 1);
  const section = facts.slice(start, next === -1 ? undefined : next).replace(/\n+$/, '');
  assert.ok(Buffer.byteLength(section, 'utf8') <= 2400, `section is ${Buffer.byteLength(section, 'utf8')} bytes`);
  assert.match(section, /huge/);
  assert.match(section, /\.\.\./);
});

test('R1 repair: dispatch-slice rejects bound spec that fails strict validation even when loose validate passes', (t) => {
  const { tmp, repo } = makeRepo(t);
  write(repo, 'openspec/changes/soft-contract/.openspec.yaml', 'schema: paseo-tier2\ncreated: 2026-12-19\n');
  write(repo, 'openspec/changes/soft-contract/specs/core/spec.md', [
    '## ADDED Requirements', '', '### Requirement: Soft Wording', '',
    'The system should remain deterministic.', '',
    '#### Scenario: SCEN-SOFT-01 works', '- **WHEN** the slice runs', '- **THEN** it succeeds', '',
  ].join('\n'));
  write(repo, 'openspec/changes/soft-contract/tasks.md', '# Tier 2 Tasks\n\n- [ ] 1.1 T-01 Implement demo\n  - Depends on: none\n  - Write scope: src/a.mjs\n  - Entry: node src/a.mjs\n  - Verify with: node --test\n  - Scenarios: SCEN-SOFT-01\n');
  const loose = spawnSync('openspec', ['validate', 'soft-contract'], { cwd: repo, env, encoding: 'utf8' });
  assert.equal(loose.status, 0, loose.stderr + loose.stdout);

  const res = run(repo, ['dispatch-slice', 'soft-s1', '--goal', 'reject warning-only spec', '--scope', 'src/a.mjs', '--change', 'soft-contract', '--task', 'T-01', '--prepare-only', '--worktree-root', path.join(tmp, 'slices'), '--json']);
  assert.equal(res.status, 44, res.stderr + res.stdout);
  const data = JSON.parse(res.stdout);
  assert.equal(data.stage, 'openspec');
  assert.match(data.error, /--strict/);
});

test('archiveLocalWorkspaceForPath archives matching idle workspace without --force and skips missing/active/disabled', async (t) => {
  const { archiveLocalWorkspaceForPath } = await import('../lib/paseo.mjs');
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-ws-arch-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const wtDir = path.join(tmp, 'slice-demo');
  const otherDir = path.join(tmp, 'other-dir');
  fs.mkdirSync(wtDir, { recursive: true });
  fs.mkdirSync(path.join(tmp, 'projects'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'projects', 'workspaces.json'), JSON.stringify([
    { workspaceId: 'wks_demo_1', cwd: wtDir, archivedAt: null, updatedAt: '2026-12-20T01:00:00Z' },
    { workspaceId: 'wks_old_1', cwd: wtDir, archivedAt: '2026-12-19T00:00:00Z', updatedAt: '2026-12-19T00:00:00Z' },
  ]));

  const calls = [];
  const runner = (args) => { calls.push(args); return { ok: true, status: 0, data: { status: 'archived' }, detail: '' }; };

  const miss = archiveLocalWorkspaceForPath(otherDir, { home: tmp, runner });
  assert.equal(miss.skipped, true);
  assert.equal(miss.reason, 'not-found');
  assert.equal(calls.length, 0);

  const ok = archiveLocalWorkspaceForPath(wtDir, { home: tmp, runner });
  assert.deepEqual(ok, { ok: true, archived: true, workspaceId: 'wks_demo_1' });
  assert.deepEqual(calls, [['workspace', 'archive', 'wks_demo_1', '--json']]);

  const prev = process.env.PIPELINE_ARCHIVE_WORKSPACES;
  process.env.PIPELINE_ARCHIVE_WORKSPACES = 'off';
  t.after(() => { if (prev === undefined) delete process.env.PIPELINE_ARCHIVE_WORKSPACES; else process.env.PIPELINE_ARCHIVE_WORKSPACES = prev; });
  const off = archiveLocalWorkspaceForPath(wtDir, { home: tmp, runner });
  assert.equal(off.skipped, true);
  assert.equal(off.reason, 'disabled');
  assert.equal(calls.length, 1);
  if (prev === undefined) delete process.env.PIPELINE_ARCHIVE_WORKSPACES; else process.env.PIPELINE_ARCHIVE_WORKSPACES = prev;

  // Exclude only the just-completed reviewer agent while still blocking if another active agent exists
  const enc = wtDir.replace(/^\/+/, '').replace(/[\\/]+/g, '-');
  const agentDir = path.join(tmp, 'agents', enc);
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, 'rev-done-1.json'), JSON.stringify({
    id: 'rev-done-1', lastStatus: 'running', lastActivityAt: new Date().toISOString(), archivedAt: null,
  }));
  const blockedActive = archiveLocalWorkspaceForPath(wtDir, { home: tmp, runner });
  assert.equal(blockedActive.skipped, true);
  assert.equal(blockedActive.reason, 'active-agent');
  assert.equal(calls.length, 1);

  const allowedSelf = archiveLocalWorkspaceForPath(wtDir, { home: tmp, excludeAgentId: 'rev-done-1', runner });
  assert.deepEqual(allowedSelf, { ok: true, archived: true, workspaceId: 'wks_demo_1' });
  assert.equal(calls.length, 2);

  fs.writeFileSync(path.join(agentDir, 'other-live-2.json'), JSON.stringify({
    id: 'other-live-2', lastStatus: 'running', lastActivityAt: new Date().toISOString(), archivedAt: null,
  }));
  const stillBlockedOther = archiveLocalWorkspaceForPath(wtDir, { home: tmp, excludeAgentId: 'rev-done-1', runner });
  assert.equal(stillBlockedOther.skipped, true);
  assert.equal(stillBlockedOther.reason, 'active-agent');
  assert.equal(calls.length, 2);
});

test('SCEN-HH-08: featureOnly allows safe slice worktree cleanup without deleting branch and still refuses unsafe targets/overrides', async (t) => {
  const { landSlice } = await import('../lib/slice-dispatch.mjs');
  const { tmp, repo } = makeRepo(t);
  const featWt = path.join(tmp, 'wt-feat-fo');
  git(repo, 'worktree', 'add', '-q', '-b', 'feat/fo-track', featWt, 'main');

  const d1 = run(featWt, ['dispatch-slice', 'fo-s1', '--goal', 'safe cleanup', '--scope', 'src/a.mjs,test/a.test.mjs', '--prepare-only', '--worktree-root', path.join(tmp, 'slices'), '--json']);
  assert.equal(d1.status, 0, d1.stderr + d1.stdout);
  const s1 = JSON.parse(d1.stdout);
  write(s1.worktree, 'src/a.mjs', 'export const a = () => 7;\n');
  write(s1.worktree, 'test/a.test.mjs', 'import test from "node:test"; import assert from "node:assert/strict"; import { a } from "../src/a.mjs"; test("a", () => assert.equal(a(), 7));\n');
  git(s1.worktree, 'add', '.');
  git(s1.worktree, 'commit', '-qm', 'feat(fo-s1): return 7');

  // Refusals remain enforced under featureOnly
  const refDefault = await landSlice({ branch: 'slice/fo-s1', base: 'main', featureOnly: true, cleanup: true, cwd: featWt });
  assert.equal(refDefault.ok, false);
  assert.equal(refDefault.code, 43);
  assert.equal(refDefault.stage, 'authorization');

  const refSkip = await landSlice({ branch: 'slice/fo-s1', base: 'feat/fo-track', featureOnly: true, cleanup: true, skipScopeAudit: true, cwd: featWt });
  assert.equal(refSkip.ok, false);
  assert.equal(refSkip.code, 43);
  assert.equal(refSkip.stage, 'authorization');

  const refNonSlice = await landSlice({ branch: 'feat/fo-track', base: 'feat/fo-track', featureOnly: true, cleanup: true, cwd: featWt });
  assert.equal(refNonSlice.ok, false);
  assert.equal(refNonSlice.code, 43);
  assert.equal(refNonSlice.stage, 'authorization');

  // Allowed: slice/* into linked feature branch removes worktree, keeps branch, returns nextWave: null when unbound
  const ok = await landSlice({ branch: 'slice/fo-s1', base: 'feat/fo-track', featureOnly: true, cleanup: true, cwd: featWt });
  assert.equal(ok.ok, true);
  assert.equal(ok.nextWave, null);
  assert.equal(ok.cleanup.removedWorktree, true);
  assert.equal(ok.cleanup.deletedBranch, false);
  assert.equal(fs.existsSync(s1.worktree), false);
  assert.ok(git(repo, 'rev-parse', '--verify', 'refs/heads/slice/fo-s1'));
});
