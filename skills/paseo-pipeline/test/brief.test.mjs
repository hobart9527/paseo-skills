import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../brief.mjs', import.meta.url));
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
delete env.NODE_TEST_CONTEXT;

function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}
function write(cwd, file, text) {
  const full = path.join(cwd, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
}
function run(args, cwd) {
  return spawnSync('node', [script, ...args], { cwd, env, encoding: 'utf8' });
}

test('brief: tier2 renders handoff brief with baseline-facts, repo-map, handoff-progress, and strips CALLER-ONLY', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'brief-t2-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  write(cwd, 'openspec/repo-map.md', '# Living Repo Map\n- src/app.mjs\n');
  write(cwd, 'openspec/changes/c1/baseline-facts.md', '# Baseline Facts\n- Fact A\n');
  write(cwd, 'handoff-progress.md', '- Slice 1 done\n');
  git(cwd, ['init', '-b', 'main']);
  git(cwd, ['add', '.']);
  git(cwd, ['commit', '-m', 'init']);

  const res = run(['tier2', '--change', 'c1', '--repo', cwd, '--json'], cwd);
  assert.equal(res.status, 0, res.stderr);
  const data = JSON.parse(res.stdout);
  assert.doesNotMatch(data.prompt, /CALLER-ONLY/);
  assert.match(data.prompt, /Baseline Facts \(JIT inlined\)/);
  assert.match(data.prompt, /Fact A/);
  assert.match(data.prompt, /Living Repo Map/);
  assert.match(data.prompt, /Prior Progress \(handoff-progress\.md\)/);
});

test('brief: tier2-review inlines diff stat and risk-scan summary', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'brief-rev-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  write(cwd, 'src/auth/token.mjs', 'export const verify = () => true;\n');
  git(cwd, ['init', '-b', 'main']);
  git(cwd, ['add', '.']);
  git(cwd, ['commit', '-m', 'init']);
  const base = git(cwd, ['rev-parse', 'HEAD']);
  write(cwd, 'src/auth/token.mjs', 'export const verify = (t) => Boolean(t);\n');
  git(cwd, ['add', '.']);
  git(cwd, ['commit', '-m', 'update auth']);

  const res = run(['tier2-review', '--base', base, '--repo', cwd, '--json'], cwd);
  assert.equal(res.status, 0, res.stderr);
  const { prompt } = JSON.parse(res.stdout);
  assert.match(prompt, /Diff summary/);
  assert.match(prompt, /Deterministic risk-scan summary/);
  assert.match(prompt, /auth/);
});

test('brief: unknown role fails with clear error and model-id guard blocks concrete model IDs', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'brief-err-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const bad = run(['unknown-role', '--repo', cwd], cwd);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /unknown role/);

  write(cwd, 'openspec/changes/c1/baseline-facts.md', 'Please use claude-opus-5-5 here.\n');
  const blocked = run(['tier2', '--change', 'c1', '--repo', cwd], cwd);
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /refusing to emit a concrete model id/);
});

test('brief: repair compiles cited file:line windows and symbol index on current branch', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'brief-rep-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  write(cwd, 'src/calc.mjs', 'export function add(a, b) {\n  return a - b;\n}\n');
  write(cwd, 'review.md', '- Blocker 1: `src/calc.mjs:2` uses subtraction instead of addition.\n');
  git(cwd, ['init', '-b', 'main']);
  git(cwd, ['add', '.']);
  git(cwd, ['commit', '-m', 'init']);

  const res = run(['repair', '--repo', cwd, '--base', 'HEAD', '--findings', path.join(cwd, 'review.md'), '--json'], cwd);
  assert.equal(res.status, 0, res.stderr);
  const { prompt } = JSON.parse(res.stdout);
  assert.match(prompt, /Compiled Repair Packet/);
  assert.match(prompt, /src\/calc\.mjs:2/);
  assert.match(prompt, /return a - b/);
});
