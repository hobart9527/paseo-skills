import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { findOpenSpecChange, readChangeBinding, writeChangeBinding, visibleLines, scanScenarios, checkContractStructure } from '../lib/openspec.mjs';

const script = fileURLToPath(new URL('../pipeline-run.mjs', import.meta.url));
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
function run(cwd, args) {
  return spawnSync('node', [script, ...args], { cwd, env, encoding: 'utf8' });
}
const gitDirOf = (cwd) => git(cwd, 'rev-parse', '--path-format=absolute', '--git-dir');

function makeRepo(t, { risky = false } = {}) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-ladder-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  if (risky) {
    write(repo, 'package.json', JSON.stringify({ name: 'demo', type: 'module', scripts: { test: 'node --test test/token.test.mjs' } }));
    write(repo, 'src/auth/token.mjs', 'export const verifyToken = (s) => s === "ok";\n');
    write(repo, 'test/token.test.mjs', 'import test from "node:test"; import assert from "node:assert/strict"; import { verifyToken } from "../src/auth/token.mjs"; test("token", () => assert.equal(verifyToken("ok"), true));\n');
  } else {
    write(repo, 'package.json', JSON.stringify({ name: 'demo', type: 'module', scripts: { test: 'node --test test/a.test.mjs' } }));
    write(repo, 'src/a.mjs', 'export const a = () => 1;\n');
    write(repo, 'src/b.mjs', 'export const b = () => 2;\n');
    write(repo, 'test/a.test.mjs', 'import test from "node:test"; import assert from "node:assert/strict"; import { a } from "../src/a.mjs"; test("a", () => assert.equal(a(), 1));\n');
  }
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'init');
  return { tmp, repo };
}

function addWorktree(t, repo, branch) {
  const dir = path.join(path.dirname(repo), `wt-${branch.replace(/\W+/g, '-')}`);
  git(repo, 'worktree', 'add', '-q', '-b', branch, dir, 'main');
  return dir;
}

function writeChange(cwd, name, {
  purpose = 'Ensure deterministic OpenSpec contract binding for slice dispatch workflows.',
  scenarioId = 'SCEN-DEMO-01',
  scenarioThen = 'it succeeds',
  tasks = null,
  extraSpec = '',
} = {}) {
  write(cwd, `openspec/changes/${name}/.openspec.yaml`, 'schema: paseo-tier2\ncreated: 2026-12-20\n');
  write(cwd, `openspec/changes/${name}/specs/core/spec.md`,
    `## Purpose\n\n${purpose}\n\n## ADDED Requirements\n\n### Requirement: Slice Demo\n\nThe system SHALL produce deterministic behavior.\n\n#### Scenario: ${scenarioId} works\n- **WHEN** the slice runs\n- **THEN** ${scenarioThen}\n${extraSpec}`);
  write(cwd, `openspec/changes/${name}/baseline-facts.md`, '# Baseline Facts\n\n## Verified Code Facts\n- `src/a.mjs:1` exports a before change.\n');
  const taskBody = tasks ?? `# Tier 2 Tasks\n\n- [ ] 1.1 T-01 Implement demo\n  - Depends on: none\n  - Write scope: src/a.mjs\n  - Entry: node src/a.mjs\n  - Verify with: node --test\n  - Scenarios: ${scenarioId}\n`;
  const withSeams = /^##\s+Design Seams\b/m.test(taskBody) ? taskBody : taskBody.replace(/^(#.*\n)/, '$1\n## Design Seams\n- **Reused owners:** src/a.mjs\n- **Shared interface / seam:** a()\n- **Out of scope:** none\n\n');
  write(cwd, `openspec/changes/${name}/tasks.md`, withSeams);
}

test('visibleLines and scanScenarios ignore fenced code blocks and HTML comments', () => {
  const text = 'SCEN-OK-01\n```\nSCEN-FAKE-01\n```\n<!-- SCEN-HID-01 -->\nSCEN-OK-02 <!-- SCEN-HID-02 -->\n';
  assert.deepEqual(scanScenarios(text), ['SCEN-OK-01', 'SCEN-OK-02']);
  assert.equal(visibleLines(text).some((l) => l.includes('SCEN-FAKE-01')), false);
  assert.equal(visibleLines(text).some((l) => l.includes('SCEN-HID-01')), false);
});

test('SCEN-SDD-04: contract-check catches SCEN coverage gaps, ignores comments/fences, advises sizing/stale and stays fast', (t) => {
  const { repo } = makeRepo(t);
  write(repo, 'openspec/changes/bad-change/.openspec.yaml', 'schema: paseo-tier2\ncreated: 2026-12-20\n');
  write(repo, 'openspec/changes/bad-change/specs/core/spec.md', `## Purpose

Ensure contract structure checks report exact scenario coverage gaps reliably.

## ADDED Requirements

### Requirement: Gap Demo

The system SHALL validate scenario coverage.

\`\`\`
SCEN-FAKE-01 ignored fence
\`\`\`
<!-- SCEN-HID-01 ignored comment -->

#### Scenario: SCEN-GAP-01 declared
- **WHEN** one runs
- **THEN** ok

#### Scenario: SCEN-GAP-02 unclaimed
- **WHEN** two runs
- **THEN** ok

#### Scenario: SCEN-GAP-02 duplicate
- **WHEN** duplicate runs
- **THEN** ok
`);
  write(repo, 'openspec/changes/bad-change/baseline-facts.md', '## Verified Code Facts\n- `src/a.mjs:1` baseline\n');
  write(repo, 'openspec/changes/bad-change/tasks.md', `# Tier 2 Tasks

## Design Seams\n- Reused: src/a.mjs\n
- [ ] 1.1 T-01 Wide task
  - Depends on: none
  - Write scope: src/a.mjs, src/b.mjs, src/c.mjs, src/d.mjs, src/e.mjs, src/f.mjs
  - Entry: node src/a.mjs
  - Verify with: node --test
  - Scenarios: SCEN-GAP-01, SCEN-GAP-99

- [ ] 1.2 T-02 Shared scope task
  - Depends on: none
  - Write scope: src/a.mjs
  - Entry: node src/a.mjs
  - Verify with: node --test
  - Scenarios: SCEN-GAP-01
`);
  for (let i = 1; i <= 4; i += 1) write(repo, `openspec/changes/other-${i}/.openspec.yaml`, 'schema: paseo-tier2\ncreated: 2026-12-20\n');
  git(repo, 'add', 'openspec');
  git(repo, 'commit', '-qm', 'add contract fixtures');

  const res = run(repo, ['contract-check', '--change', 'bad-change', '--json']);
  assert.equal(res.status, 1, res.stderr + res.stdout);
  const data = JSON.parse(res.stdout);
  assert.equal(data.ok, false);
  const byCode = Object.fromEntries(data.errors.map((e) => [e.code, e.scenarios]));
  assert.deepEqual(byCode.DUPLICATE_SCEN_ID, ['SCEN-GAP-02']);
  assert.deepEqual(byCode.SCEN_UNCLAIMED_IN_TASKS, ['SCEN-GAP-02']);
  assert.deepEqual(byCode.SCEN_UNDECLARED_IN_SPECS, ['SCEN-GAP-99']);
  assert.equal(data.declaredScenarios.includes('SCEN-FAKE-01'), false);
  assert.equal(data.declaredScenarios.includes('SCEN-HID-01'), false);
  assert.equal(byCode.ERR_TASK_WIDE, undefined);
  assert.ok(data.advisories.some((a) => a.startsWith('ADVISORY_TASK_WIDE') && a.includes('T-01')));
  assert.ok(data.advisories.some((a) => a.startsWith('ADVISORY_SHARED_SCOPE_NO_WAVE0') && a.includes('T-01') && a.includes('T-02')));
  assert.ok(data.advisories.some((a) => a.startsWith('ADVISE_ARCHIVE_STALE')));

  // bind-change now refuses to freeze a contract failing contract-check (code 46)
  const badBind = run(repo, ['bind-change', 'bad-change', '--json']);
  assert.equal(badBind.status, 46, badBind.stderr + badBind.stdout);
  assert.equal(JSON.parse(badBind.stdout).reasonCode, 'CONTRACT_CHECK_FAILED');

  // Fix bad-change (remove dup/unclaimed/undeclared, add Scope-reason for 6-file T-01) and verify bind-change succeeds
  write(repo, 'openspec/changes/bad-change/specs/core/spec.md', '## Purpose\n\nCheck valid contract.\n\n## ADDED Requirements\n\n### Requirement: Gap\n\nThe system SHALL work.\n\n#### Scenario: SCEN-GAP-01 ok\n- **WHEN** tested\n- **THEN** passes\n');
  write(repo, 'openspec/changes/bad-change/tasks.md', '# Tier 2 Tasks\n\n- [ ] 1.1 T-01 Wide task with reason\n  - Depends on: none\n  - Write scope: src/a.mjs, src/b.mjs, src/c.mjs, src/d.mjs, src/e.mjs, src/f.mjs\n  - Scope-reason: atomic cross-module rename across six tightly coupled files\n  - Entry: node src/a.mjs\n  - Verify with: node --test\n  - Scenarios: SCEN-GAP-01\n');
  const goodBind = run(repo, ['bind-change', 'bad-change', '--json']);
  assert.equal(goodBind.status, 0, goodBind.stderr + goodBind.stdout);
  const bound = run(repo, ['contract-check', '--json']);
  const boundData = JSON.parse(bound.stdout);
  assert.equal(boundData.source, 'binding');
  assert.equal(boundData.change, 'bad-change');
  assert.equal(boundData.ok, true);
  assert.ok(boundData.advisories.some((a) => a.startsWith('ADVISORY_TASK_WIDE_OVERRIDE')));

  const started = performance.now();
  const direct = checkContractStructure({ dir: path.join(repo, 'openspec/changes/bad-change'), repoRoot: repo });
  assert.ok(performance.now() - started < 500, 'checkContractStructure must stay under 500ms');
  assert.equal(direct.ok, true);
});

test('SCEN-SDD-06: closure fails unchecked non-deferred tasks, advises untraced SCENs, and merge archives + clears binding', (t) => {
  const { repo } = makeRepo(t);
  const featWt = addWorktree(t, repo, 'feat/closure');
  write(featWt, 'openspec/changes/closure-change/.openspec.yaml', 'schema: paseo-tier2\ncreated: 2026-12-20\n');
  write(featWt, 'openspec/changes/closure-change/specs/core/spec.md', `## Purpose

Check closure task completion and scenario traceability before feature shipping.

## ADDED Requirements

### Requirement: Closure Demo

The system SHALL check closure completeness.

#### Scenario: SCEN-CL-01 traced
- **WHEN** closure runs
- **THEN** ok

#### Scenario: SCEN-CL-02 untraced
- **WHEN** closure runs untraced
- **THEN** ok
`);
  write(featWt, 'openspec/changes/closure-change/baseline-facts.md', '## Verified Code Facts\n- `src/a.mjs:1` baseline\n');
  write(featWt, 'openspec/changes/closure-change/baseline-facts.md', '## Verified Code Facts\n- `src/a.mjs:1` baseline\n');
  write(featWt, 'openspec/changes/closure-change/tasks.md', `# Tier 2 Tasks

## Design Seams
- Reused: src/a.mjs, src/b.mjs

## Design Seams
- Reused: src/a.mjs, src/b.mjs

- [x] 1.1 T-01 Checked task
  - Depends on: none
  - Write scope: src/a.mjs
  - Entry: node src/a.mjs
  - Verify with: node --test
  - Scenarios: SCEN-CL-01

- [ ] 1.2 T-02 Unchecked task
  - Depends on: none
  - Write scope: src/b.mjs
  - Entry: node src/b.mjs
  - Verify with: node --test
  - Scenarios: SCEN-CL-02

- [ ] 1.3 T-03 Cleanup (deferred)
  - Depends on: none
  - Write scope: docs/cleanup.md
  - Entry: true
  - Verify with: node --test
  - Scenarios: SCEN-CL-02
`);
  git(featWt, 'add', 'openspec');
  git(featWt, 'commit', '-qm', 'add closure fixture');
  assert.equal(run(featWt, ['bind-change', 'closure-change', '--json']).status, 0);
  write(featWt, 'test/a.test.mjs', fs.readFileSync(path.join(featWt, 'test/a.test.mjs'), 'utf8') + '// SCEN-CL-01\n');
  git(featWt, 'add', 'test');
  git(featWt, 'commit', '-qm', 'add partial SCEN trace');

  const v = run(featWt, ['tier2-verify', 'main', '--verify', 'node --test test/a.test.mjs', '--closure', '--json']);
  assert.equal(v.status, 1, v.stderr + v.stdout);
  const vData = JSON.parse(v.stdout);
  assert.equal(vData.verdict, 'FAIL');
  assert.equal(vData.specClosure.ok, false);
  assert.deepEqual(vData.specClosure.uncheckedTasks, ['T-02']);
  assert.deepEqual(vData.specClosure.untracedScenarios, ['SCEN-CL-02']);
  assert.match(vData.specClosure.error, /T-02/);
  assert.match(vData.specClosure.error, /SCEN-CL-02/);
  assert.equal(fs.existsSync(path.join(gitDirOf(featWt), 'paseo-tier2-verify.json')), false, 'failed closure must not write merge-eligible receipt');
  const blockedMerge = run(featWt, ['tier2-merge', 'feat/closure', '--base', 'main', '--json']);
  assert.notEqual(blockedMerge.status, 0);
  // Non-closure receipt is rejected up front by shaOk closureRequested check...
  fs.writeFileSync(path.join(gitDirOf(featWt), 'paseo-tier2-verify.json'), JSON.stringify({ tip: git(featWt, 'rev-parse', 'HEAD'), allVerifyPassed: true, commands: ['node --test test/a.test.mjs'], verifyResults: [{ command: 'node --test test/a.test.mjs', ok: true }], at: Date.now() }));
  const blockedNonClosure = run(featWt, ['tier2-merge', 'feat/closure', '--base', 'main', '--json']);
  assert.notEqual(blockedNonClosure.status, 0);
  assert.match(blockedNonClosure.stderr, /missing or stale tier2-verify PASS receipt/);
  // ...and even a matching closure receipt never bypasses live closure verification on default-branch tier2-merge
  fs.writeFileSync(path.join(gitDirOf(featWt), 'paseo-tier2-verify.json'), JSON.stringify({ tip: git(featWt, 'rev-parse', 'HEAD'), allVerifyPassed: true, closureOk: true, closureRequested: true, commands: ['node --test test/a.test.mjs'], verifyResults: [{ command: 'node --test test/a.test.mjs', ok: true }], at: Date.now() }));
  const blockedDirect = run(featWt, ['tier2-merge', 'feat/closure', '--base', 'main', '--json']);
  assert.notEqual(blockedDirect.status, 0);
  assert.match(blockedDirect.stderr, /closure check failed/i);
  assert.equal(vData.specClosure.untracedScenarios.includes('SCEN-CL-01'), false);

  const { tmp: tmp2, repo: repo2 } = makeRepo(t);
  const feat2 = addWorktree(t, repo2, 'feat/archive');
  writeChange(feat2, 'archive-change', {
    scenarioId: 'SCEN-ARCH-01',
    tasks: '# Tier 2 Tasks\n\n- [x] 1.1 T-01 Ship archive\n  - Depends on: none\n  - Write scope: src/a.mjs\n  - Entry: node src/a.mjs\n  - Verify with: node --test test/a.test.mjs\n  - Scenarios: SCEN-ARCH-01\n',
  });
  git(feat2, 'add', 'openspec');
  git(feat2, 'commit', '-qm', 'add checked change');
  assert.equal(run(feat2, ['bind-change', 'archive-change', '--json']).status, 0);
  write(feat2, 'test/a.test.mjs', fs.readFileSync(path.join(feat2, 'test/a.test.mjs'), 'utf8') + '// SCEN-ARCH-01\n');
  git(feat2, 'add', 'test');
  git(feat2, 'commit', '-qm', 'test: trace SCEN-ARCH-01');
  const verify = run(feat2, ['tier2-verify', 'main', '--verify', 'node --test test/a.test.mjs', '--json']);
  assert.equal(verify.status, 0, verify.stderr + verify.stdout);
  assert.equal(JSON.parse(verify.stdout).verdict, 'PASS');
  const merge = run(feat2, ['tier2-merge', 'feat/archive', '--base', 'main', '--json']);
  assert.equal(merge.status, 0, merge.stderr + merge.stdout);
  const mergeData = JSON.parse(merge.stdout);
  assert.equal(mergeData.ok, true);
  assert.equal(mergeData.archive.attempted, true);
  assert.equal(mergeData.archive.ok, true);
  assert.equal(fs.existsSync(path.join(repo2, 'openspec/changes/archive-change')), false);
  assert.equal(fs.existsSync(path.join(repo2, 'openspec/changes/archive')), true);
  assert.match(git(repo2, 'log', '-1', '--format=%s'), /archive archive-change/);
  assert.equal(fs.existsSync(path.join(gitDirOf(feat2), 'paseo-change-binding.json')), false);
  void tmp2;
});

test('Phase 1: contract-check enforces Tier 1 anti-patterns, Tier 2 monolith bundle, Tier 3 oversized advisory, and two-stage capability matching', async (t) => {
  const { listExistingCapabilities } = await import('../lib/openspec.mjs');
  const { syncDriftMerge } = await import('../lib/merge-ops.mjs');
  const { repo } = makeRepo(t);

  // Two-stage capability discovery keeps late-alphabet relevant match with purpose even under 2400B cap
  for (let i = 0; i < 15; i += 1) {
    const id = `aaa-unrelated-${String(i).padStart(2, '0')}`;
    write(repo, `openspec/specs/${id}/spec.md`, `# ${id}\n\nPurpose: ${'z'.repeat(180)}\n`);
  }
  write(repo, 'openspec/specs/single-finding-conclusion-system/spec.md', '# SFC\n\nPurpose: Unified validation conclusion UX across surfaces.\n');
  const caps = listExistingCapabilities(repo, { maxBytes: 2400, query: 'validation-conclusion-ux' });
  const sfc = caps.find((c) => c.id === 'single-finding-conclusion-system');
  assert.ok(sfc, 'late-alphabet matching capability must remain discoverable');
  assert.match(sfc.purpose, /Unified validation conclusion/);

  // prepare-author skips auto-creating duplicate ADDED spec on strong match
  const prep = run(repo, ['prepare-author', 'openspec/changes/single-finding-conclusion-system', '--scaffold', '--json']);
  assert.equal(prep.status, 0, prep.stderr + prep.stdout);
  const prepData = JSON.parse(prep.stdout);
  assert.deepEqual(prepData.matchedCapabilities, ['single-finding-conclusion-system']);
  assert.equal(fs.existsSync(path.join(repo, 'openspec/changes/single-finding-conclusion-system/specs/single-finding-conclusion-system/spec.md')), false);

  // Tier 1 + Tier 2 + Tier 3 checks
  write(repo, 'src/big1.mjs', `${'export const x = 1;\n'.repeat(1600)}`);
  write(repo, 'src/big2.mjs', `${'export const y = 2;\n'.repeat(1600)}`);
  fs.mkdirSync(path.join(repo, 'packages/web/test'), { recursive: true });
  write(repo, 'openspec/changes/p1-rules/baseline-facts.md', '# Baseline Facts\n\n## Verified Code Facts\n\n## Affected Existing Tests\n');
  write(repo, 'openspec/changes/p1-rules/specs/core/spec.md', '## Purpose\n\nVerify Phase 1 rules.\n\n## ADDED Requirements\n\n### Requirement: Rules\n\nThe system SHALL enforce slicing.\n\n#### Scenario: SCEN-P1-01 rules\n- **WHEN** checked\n- **THEN** rejects anti-patterns\n');
  write(repo, 'openspec/changes/p1-rules/tasks.md', `# Tier 2 Tasks
- [ ] 1.1 T-01 Dir and monoliths
  - Depends on: none
  - Write scope: packages/web/test, src/big1.mjs, src/big2.mjs, test/locked.test.mjs
  - Entry: node src/big1.mjs
  - Verify with: node --test
  - Scenarios: SCEN-P1-01
- [ ] 1.2 T-02 Closure gate
  - Depends on: T-01
  - Write scope: openspec/changes/p1-rules
  - Entry: closure
  - Verify with: node --test
  - Scenarios: SCEN-P1-01
- [ ] 1.3 T-03 Extra A
  - Depends on: none
  - Write scope: src/e1.mjs
  - Scenarios: SCEN-P1-01
- [ ] 1.4 T-04 Extra B
  - Depends on: none
  - Write scope: src/e2.mjs
  - Scenarios: SCEN-P1-01
- [ ] 1.5 T-05 Extra C
  - Depends on: none
  - Write scope: src/e3.mjs
  - Scenarios: SCEN-P1-01
- [ ] 1.6 T-06 Extra D
  - Depends on: none
  - Write scope: src/e4.mjs
  - Scenarios: SCEN-P1-01
`);
  const checked = checkContractStructure({
    dir: path.join(repo, 'openspec/changes/p1-rules'),
    repoRoot: repo,
    binding: { mode: 'openspec', change: 'p1-rules', immutableTests: ['test/locked.test.mjs'] },
    requireFilledFacts: true,
    checkImmutableOverlap: true,
  });
  assert.equal(checked.ok, false);
  const codes = new Set(checked.errors.map((e) => e.code));
  assert.ok(codes.has('ERR_EMPTY_BASELINE_FACTS'), [...codes].join(','));
  assert.ok(codes.has('ERR_DIR_SCOPE'), [...codes].join(','));
  assert.ok(codes.has('ERR_PSEUDO_CLOSURE_TASK'), [...codes].join(','));
  assert.ok(codes.has('ERR_IMMUTABLE_TEST_IN_SCOPE'), [...codes].join(','));
  assert.equal(codes.has('ERR_MONOLITH_BUNDLE'), false, [...codes].join(','));
  assert.ok(checked.advisories.some((a) => a.startsWith('ADVISORY_MONOLITH_BUNDLE')));
  assert.ok(checked.advisories.some((a) => a.startsWith('ADVISORY_CHANGE_OVERSIZED')));

  // syncDriftMerge surfaces real git error instead of mislabeling non-conflict failures
  const nonConflict = syncDriftMerge(repo, 'HEAD', 'nonexistent-ref-xyz', { baseBranch: 'main', branch: 'feat/x' });
  assert.equal(nonConflict.ok, false);
  assert.doesNotMatch(nonConflict.error, /conflicts with/i);
  assert.match(nonConflict.error, /drift merge failed/i);
});

