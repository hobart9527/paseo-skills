import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../../../benchmarks/pipeline/tools/brief.mjs', import.meta.url));
const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'brief-tester',
  GIT_AUTHOR_EMAIL: 'brief@test.local',
  GIT_COMMITTER_NAME: 'brief-tester',
  GIT_COMMITTER_EMAIL: 'brief@test.local',
};
delete env.NODE_TEST_CONTEXT;
if (!env.PIPELINE_TELEMETRY_FILE && !env.PIPELINE_TELEMETRY) env.PIPELINE_TELEMETRY = 'off';

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}
function write(cwd, file, text) {
  const full = path.join(cwd, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
}

function fixture({ gitRepo = true } = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'brief-'));
  const change = 'c1';
  write(cwd, `openspec/changes/${change}/tasks.md`, `# Tasks
- [x] 1.1 T-01 alpha
  - Write scope: src/a.mjs,test/a.test.mjs
  - Verify with: node --test test/a.test.mjs
  - Review: standard
  - Scenarios: SCEN-C1-01
  - Done: source=abcdef1 review=pass(1234567@abcdef1/abcdef0)
- [ ] 1.2 T-02 beta
  - Depends on: T-01
  - Uses: T-01
  - Reads: docs/contract.md
  - Write scope: src/b.mjs,test/b.test.mjs
  - Verify with: node --test test/b.test.mjs
  - Review: strict
  - Scenarios: SCEN-C1-02
  - Est: M
  - Risk-surface: [error-handling]
`);
  write(cwd, `openspec/changes/${change}/specs/core/spec.md`, '#### Scenario: SCEN-C1-01 alpha\n#### Scenario: SCEN-C1-02 beta\n');
  write(cwd, `openspec/changes/${change}/design.md`, '# Design\n## Impact Inventory\n- T-01\n');
  write(cwd, `openspec/changes/${change}/acceptance.md`, '# Acceptance\n');
  write(cwd, 'docs/contract.md', '# Contract\n');
  if (gitRepo) {
    git(cwd, ['init', '-q', '-b', 'main']);
    git(cwd, ['add', '-A']);
    git(cwd, ['commit', '-qm', 'contract']);
  }
  return { cwd, change };
}

function run(args) {
  const result = spawnSync('node', [script, ...args], { env, encoding: 'utf8' });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, out: `${result.stdout}${result.stderr}` };
}

test('brief: a task brief renders every required section from the frozen contract', () => {
  const { cwd, change } = fixture();
  const result = run(['worker', '--change', change, '--repo', cwd, '--task', 'T-02', '--base', 'HEAD', '--json']);
  assert.equal(result.status, 0, result.out);
  const { prompt, missing } = JSON.parse(result.stdout);
  assert.deepEqual(missing, []);
  for (const needle of [
    'T-02', 'src/b.mjs, test/b.test.mjs', 'node --test test/b.test.mjs', 'SCEN-C1-02',
    'Frozen task contract', 'Depends on: T-01', 'Done=yes', 'Uses: T-01', 'Reads: docs/contract.md',
    'Review: strict', 'Est: M', 'Risk-surface: [error-handling]',
    'Files you must not touch', 'src/a.mjs', 'test/a.test.mjs',
  ]) {
    assert.ok(prompt.includes(needle), `${needle}\n---\n${prompt}`);
  }
  // Placeholders are resolved; runtime ones the child owns may remain.
  assert.doesNotMatch(prompt, /<change>|<T-id>|<base>|<change-dir>|<integration-branch>|<workspace>/);
  assert.match(prompt, /integration\/c1/);
  // No concrete model id may leak into a child prompt.
  assert.doesNotMatch(prompt, /\b(?:sonnet|opus|haiku|gpt-[\w.]+|claude-[\w.]+|anthropic\/\w+|openai\/\w+)/i);
});

test('brief: a dependency that is not Done is reported as such', () => {
  const { cwd, change } = fixture();
  const tasksFile = path.join(cwd, `openspec/changes/${change}/tasks.md`);
  fs.writeFileSync(tasksFile, fs.readFileSync(tasksFile, 'utf8').replace('  - Done: source=abcdef1 review=pass(1234567@abcdef1/abcdef0)\n', ''));
  const result = run(['worker', '--change', change, '--repo', cwd, '--task', 'T-02', '--json']);
  assert.equal(result.status, 0, result.out);
  const { prompt } = JSON.parse(result.stdout);
  assert.match(prompt, /T-01: Done=no/);
});

test('brief: the author package brief resolves the change placeholders and names no model', () => {
  const { cwd, change } = fixture();
  const result = run(['author', '--change', change, '--repo', cwd, '--base', 'HEAD', '--json']);
  assert.equal(result.status, 0, result.out);
  const { prompt, missing } = JSON.parse(result.stdout);
  assert.deepEqual(missing, []);
  assert.match(prompt, /openspec\/changes\/c1\//);
  assert.doesNotMatch(prompt, /<change>/);
  assert.doesNotMatch(prompt, /\b(?:sonnet|opus|haiku|gpt-[\w.]+|claude-[\w.]+)/i);
});

test('brief: an unknown role fails with a clear error', () => {
  const { cwd, change } = fixture();
  const result = run(['wizard', '--change', change, '--repo', cwd, '--json']);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /unknown role "wizard"/);
});

test('brief: an unknown task fails instead of rendering a partial brief', () => {
  const { cwd, change } = fixture();
  const result = run(['worker', '--change', change, '--repo', cwd, '--task', 'T-99', '--json']);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /unknown task T-99/);
});

test('brief: the worker brief carries the adversarial cases of the task Risk-surface', () => {
  const { cwd, change } = fixture();
  const worker = run(['worker', '--change', change, '--repo', cwd, '--task', 'T-02', '--base', 'HEAD', '--json']);
  assert.equal(worker.status, 0, worker.out);
  const prompt = JSON.parse(worker.stdout).prompt;
  assert.match(prompt, /## Adversarial cases \(required, Risk-surface: \[error-handling\]\)/);
  assert.match(prompt, /- \[ \] upstream throws; the caller receives the documented error/);

  // A contract reviewer is not a worker and must not receive the checklist.
  const reviewer = run(['reviewer', '--change', change, '--repo', cwd, '--task', 'T-02', '--base', 'HEAD', '--json']);
  assert.equal(reviewer.status, 0, reviewer.out);
  assert.doesNotMatch(JSON.parse(reviewer.stdout).prompt, /Adversarial cases/);
});

test('brief: an unresolvable required placeholder fails and lists it', () => {
  const { cwd, change } = fixture();
  const result = run(['worker', '--change', change, '--repo', cwd, '--task', 'T-02',
    '--base', 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef', '--json']);
  assert.equal(result.status, 1, result.out);
  const { missing } = JSON.parse(result.stdout);
  assert.ok(missing.includes('base'), JSON.stringify(missing));
});

test('brief: a FINAL reviewer brief lists every merged task the mechanical gate let through', () => {
  const { cwd, change } = fixture();
  const result = run(['reviewer', '--change', change, '--repo', cwd, '--base', 'HEAD', '--json']);
  assert.equal(result.status, 0, result.out);
  const { prompt } = JSON.parse(result.stdout);
  assert.match(prompt, /## Merged tasks \(each passed only the mechanical gate\)/);
  assert.match(prompt, /- T-01 alpha: source abcdef1; scope src\/a\.mjs, test\/a\.test\.mjs; Verify node --test test\/a\.test\.mjs; scenarios SCEN-C1-01/);
  // The FINAL gate sees the integrated diff; unmerged work is not part of it.
  assert.doesNotMatch(prompt, /T-02 beta: source/);
});

test('brief: a change with no merged task adds no merged-tasks section', () => {
  const { cwd, change } = fixture();
  const tasksFile = path.join(cwd, `openspec/changes/${change}/tasks.md`);
  const text = fs.readFileSync(tasksFile, 'utf8')
    .replace('- [x] 1.1 T-01 alpha', '- [ ] 1.1 T-01 alpha')
    .replace('  - Done: source=abcdef1 review=pass(1234567@abcdef1/abcdef0)\n', '');
  fs.writeFileSync(tasksFile, text);
  const result = run(['reviewer', '--change', change, '--repo', cwd, '--base', 'HEAD', '--json']);
  assert.equal(result.status, 0, result.out);
  assert.doesNotMatch(JSON.parse(result.stdout).prompt, /Merged tasks/);
});

test('brief: tester brief resolves entry placeholder and omits worker-check instruction', () => {
  const { cwd, change } = fixture();
  const tasksFile = path.join(cwd, `openspec/changes/${change}/tasks.md`);
  fs.writeFileSync(
    tasksFile,
    fs.readFileSync(tasksFile, 'utf8').replace('  - Review: strict', '  - Entry: module export `src/b.mjs#runB`\n  - Review: strict'),
  );
  const result = run(['tester', '--change', change, '--repo', cwd, '--task', 'T-02', '--base', 'HEAD', '--json']);
  assert.equal(result.status, 0, result.out);
  const { prompt, missing } = JSON.parse(result.stdout);
  assert.deepEqual(missing, []);
  assert.doesNotMatch(prompt, /<path:symbol and baseline evidence>/);
  assert.match(prompt, /module export `src\/b\.mjs#runB`/);
  assert.match(prompt, /Do NOT run `worker-check` on failing Red tests/);
  assert.match(prompt, /PASEO_AGENT_ID=<ceshi-uuid>/);
});

test('brief: author in linked worktree falls back to primary checkout baseline-facts.md', () => {
  const { cwd, change } = fixture();
  write(cwd, `openspec/changes/${change}/baseline-facts.md`, '# Baseline Facts\n- Fact: primary checkout verified\n');
  const authorWt = path.join(path.dirname(cwd), `${path.basename(cwd)}-author`);
  git(cwd, ['worktree', 'add', '-q', '-b', `author/${change}`, authorWt, 'HEAD']);
  const result = run(['author', '--change', change, '--repo', authorWt, '--base', 'HEAD', '--json']);
  assert.equal(result.status, 0, result.out);
  const { prompt } = JSON.parse(result.stdout);
  assert.match(prompt, /## Baseline Facts \(Stage 0\/1 — JIT inlined\)/);
  assert.match(prompt, /Fact: primary checkout verified/);
});

test('brief: model-id guard allows Codex/ repo paths and doc extensions while blocking concrete model IDs', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'brief-codex-'));
  const codexRepo = path.join(base, 'Codex', 'approval-hub');
  fs.mkdirSync(codexRepo, { recursive: true });
  write(codexRepo, 'src/app.mjs', 'export const x = 1;\n');
  git(codexRepo, ['init', '-q', '-b', 'main']);
  git(codexRepo, ['add', '-A']);
  git(codexRepo, ['commit', '-qm', 'seed']);

  // Repo path under .../Codex/... and markdown docs like claude-notes.md must pass
  write(codexRepo, 'docs/claude-notes.md', '# Notes\n');
  git(codexRepo, ['add', 'docs/claude-notes.md']);
  git(codexRepo, ['commit', '-qm', 'add claude notes']);
  const okRes = run(['tier2', '--repo', codexRepo, '--goal', 'review fix under Codex/approval-hub', '--json']);
  assert.equal(okRes.status, 0, okRes.out);

  // Reviewer diff --stat uses three-dot base...HEAD so main drift is excluded
  const forkBase = git(codexRepo, ['rev-parse', 'HEAD~1']);
  const wt = path.join(base, 'wt-branch');
  git(codexRepo, ['worktree', 'add', '-q', '-b', 'feat/branch', wt, forkBase]);
  write(codexRepo, 'main-drift-only.txt', 'drift\n');
  git(codexRepo, ['add', 'main-drift-only.txt']);
  git(codexRepo, ['commit', '-qm', 'main moved forward']);
  write(wt, 'branch-only.mjs', 'export const b = 2;\n');
  git(wt, ['add', 'branch-only.mjs']);
  git(wt, ['commit', '-qm', 'branch work']);
  const revRes = run(['tier2-review', '--repo', wt, '--base', 'main', '--json']);
  assert.equal(revRes.status, 0, revRes.out);
  const revPrompt = JSON.parse(revRes.stdout).prompt;
  assert.match(revPrompt, /branch-only\.mjs/);
  assert.doesNotMatch(revPrompt, /main-drift-only\.txt/);

  // Concrete model IDs are still rejected
  for (const leaked of ['codex/gpt', 'gpt-5.4', 'claude-sonnet-4']) {
    const badRes = run(['recon', '--repo', codexRepo, '--goal', `use ${leaked} to run`, '--json']);
    assert.equal(badRes.status, 1, `expected model guard to block "${leaked}"`);
    assert.match(badRes.stderr, /refusing to emit a concrete model id/);
  }
});

test('brief: tier2 and tier2-review strip CALLER-ONLY blocks and emit allowlist-aligned worker-check', () => {
  const { cwd, change } = fixture();
  const t2 = run(['tier2', '--change', change, '--repo', cwd, '--task', 'T-02', '--base', 'HEAD', '--json']);
  assert.equal(t2.status, 0, t2.out);
  const t2Prompt = JSON.parse(t2.stdout).prompt;
  assert.doesNotMatch(t2Prompt, /## Pre-dispatch check|CALLER-ONLY|create_agent/);
  assert.match(t2Prompt, /Baseline-First & Behavioral Verification/);

  const rev = run(['tier2-review', '--repo', cwd, '--base', 'HEAD', '--json']);
  assert.equal(rev.status, 0, rev.out);
  const revPrompt = JSON.parse(rev.stdout).prompt;
  assert.doesNotMatch(revPrompt, /## Caller Dispatch Rules|CALLER-ONLY|create_agent/);
  assert.match(revPrompt, /Fast Risk-First Audit & Adversarial Falsification/);

  const worker = run(['worker', '--change', change, '--repo', cwd, '--task', 'T-02', '--base', 'HEAD', '--json']);
  assert.equal(worker.status, 0, worker.out);
  assert.match(JSON.parse(worker.stdout).prompt, /node "\$PIPELINE_HOME\/pipeline-run\.mjs" worker-check/);
});
