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

test('SCEN-GPS-03: brief tier2-review fills Tier 2-Lite fields without placeholders and injects delta recheck scope', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'brief-lite-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  write(cwd, 'src/widget.mjs', 'export const v = 1;\n');
  git(cwd, ['init', '-b', 'main']);
  git(cwd, ['add', '.']);
  git(cwd, ['commit', '-m', 'init']);
  const baseSha = String(git(cwd, ['rev-parse', 'HEAD']) || '').trim();
  git(cwd, ['checkout', '-b', 'feat/lite-check']);
  const gDir = String(git(cwd, ['rev-parse', '--git-dir']) || '').trim();
  fs.writeFileSync(path.resolve(cwd, gDir, 'paseo-change-binding.json'), JSON.stringify({ mode: 'none', reason: 'Fix widget default export' }));
  write(cwd, 'src/widget.mjs', 'export const v = 2;\n');
  git(cwd, ['add', '.']);
  git(cwd, ['commit', '-m', 'fix widget v2']);
  const r1Sha = String(git(cwd, ['rev-parse', 'HEAD']) || '').trim();

  const liteRes = run(['tier2-review', '--repo', cwd, '--base', baseSha, '--json'], cwd);
  assert.equal(liteRes.status, 0, liteRes.stderr);
  const litePrompt = JSON.parse(liteRes.stdout).prompt;
  assert.doesNotMatch(litePrompt, /<R1\.\.R5/);
  assert.doesNotMatch(litePrompt, /<evidence per R;/);
  assert.doesNotMatch(litePrompt, /<files \/ functions>/);
  assert.match(litePrompt, /Fix widget default export/);
  assert.match(litePrompt, /src\/widget\.mjs/);

  write(cwd, 'src/widget.mjs', 'export const v = 3;\n');
  write(cwd, 'findings.md', '- [P1] src/widget.mjs:1: expected v = 3\n');
  git(cwd, ['add', 'src/widget.mjs']);
  git(cwd, ['commit', '-m', 'fix widget v3']);
  const deltaRes = run(['tier2-review', '--repo', cwd, '--base', baseSha, '--prev-sha', r1Sha, '--findings', path.join(cwd, 'findings.md'), '--json'], cwd);
  assert.equal(deltaRes.status, 0, deltaRes.stderr);
  const deltaPrompt = JSON.parse(deltaRes.stdout).prompt;
  assert.match(deltaPrompt, /Recheck Delta Scope/);
  assert.match(deltaPrompt, /expected v = 3/);
  assert.match(deltaPrompt, /\+export const v = 3;/);
});

test('SCEN-GPS-05: brief tier2-review --snapshot forwards source worktree Tier 2-Lite binding.reason and strictTdd', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'brief-snap-lite-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  write(cwd, 'src/widget.mjs', 'export const v = 1;\n');
  git(cwd, ['init', '-b', 'main']);
  git(cwd, ['add', '.']);
  git(cwd, ['commit', '-m', 'init']);
  const baseSha = String(git(cwd, ['rev-parse', 'HEAD']) || '').trim();
  git(cwd, ['checkout', '-b', 'feat/snap-lite']);
  const gDir = String(git(cwd, ['rev-parse', '--git-dir']) || '').trim();
  // Test 1: Tier 2-Lite (mode: 'none') forwards binding.reason through --snapshot
  fs.writeFileSync(path.resolve(cwd, gDir, 'paseo-change-binding.json'), JSON.stringify({
    mode: 'none',
    reason: 'Preserve snapshot lite binding reason',
  }));
  write(cwd, 'src/widget.mjs', 'export const v = 2;\n');
  git(cwd, ['add', '.']);
  git(cwd, ['commit', '-m', 'update widget']);
  const tip = String(git(cwd, ['rev-parse', 'HEAD']) || '').trim();

  const res = run(['tier2-review', '--snapshot', '--repo', cwd, '--base', baseSha, '--sha', tip, '--json'], cwd);
  assert.equal(res.status, 0, res.stderr);
  const data = JSON.parse(res.stdout);
  t.after(() => { try { git(cwd, ['worktree', 'remove', '--force', data.reviewWorktree]); } catch {} });
  assert.match(data.prompt, /Preserve snapshot lite binding reason/);
  assert.match(data.prompt, /Tier 2-Lite/);
  assert.doesNotMatch(data.prompt, /<R1\.\.R5/);

  // Test 2: OpenSpec strictTdd: true binding is also forwarded through --snapshot
  fs.writeFileSync(path.resolve(cwd, gDir, 'paseo-change-binding.json'), JSON.stringify({
    mode: 'openspec',
    change: 'snap-strict',
    strictTdd: true,
  }));
  const resStrict = run(['tier2-review', '--snapshot', '--repo', cwd, '--base', baseSha, '--sha', tip, '--json'], cwd);
  assert.equal(resStrict.status, 0, resStrict.stderr);
  const dataStrict = JSON.parse(resStrict.stdout);
  t.after(() => { try { git(cwd, ['worktree', 'remove', '--force', dataStrict.reviewWorktree]); } catch {} });
  assert.match(dataStrict.prompt, /strict-tdd/);
});
