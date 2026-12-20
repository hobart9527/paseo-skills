import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { proveVerifyCommand, discoverPackageVerifyCommands } from '../lib/verify-runner.mjs';

const PIPELINE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PIPELINE_RUN = path.join(PIPELINE_DIR, 'pipeline-run.mjs');
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
delete env.NODE_TEST_CONTEXT;

const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const runCli = (cwd, ...args) => spawnSync('node', [PIPELINE_RUN, ...args], { cwd, env, encoding: 'utf8' });

test('proveVerifyCommand rejects arbitrary/no-op/masked commands and accepts real test runners', () => {
  assert.equal(proveVerifyCommand('').ok, false);
  assert.equal(proveVerifyCommand('pwd').ok, false);
  assert.equal(proveVerifyCommand('ls -la').ok, false);
  assert.equal(proveVerifyCommand('echo ok').ok, false);
  assert.equal(proveVerifyCommand('true && :').ok, false);
  assert.equal(proveVerifyCommand('node --test || true').ok, false);
  assert.equal(proveVerifyCommand('node --test test/a.test.mjs; pwd').ok, false);
  assert.equal(proveVerifyCommand('node --test test/a.test.mjs\npwd').ok, false);
  assert.equal(proveVerifyCommand('node --test test/a.test.mjs &').ok, false);
  assert.equal(proveVerifyCommand('node --test test/a.test.mjs 2>&1').ok, true);
  assert.equal(proveVerifyCommand('npm run typecheck && node --test test/a.test.mjs').ok, true);
  assert.equal(proveVerifyCommand('npm test').ok, true);
  assert.equal(proveVerifyCommand('bash skills/paseo-pipeline/install.sh --dry-run').ok, true);
});

test('discoverPackageVerifyCommands resolves package.json test scripts', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'conv-pkg-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'demo', scripts: { test: 'node --test' } }));
  fs.writeFileSync(path.join(root, 'src/a.mjs'), 'export const a = 1;\n');
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'init');
  assert.deepEqual(discoverPackageVerifyCommands(root, 'main', { files: ['src/a.mjs'] }), ['npm test']);
});

function reviewRepo(t) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'review-isolation-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repo = path.join(tmp, 'repo'), wt = path.join(tmp, 'writer');
  fs.mkdirSync(path.join(repo, 'src/auth'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'auth.test.mjs'), `import test from 'node:test'; import assert from 'node:assert/strict'; import {token} from './src/auth/token.mjs'; test('token', () => assert.ok(token));`);
  fs.writeFileSync(path.join(repo, 'src/auth/token.mjs'), 'export const token = 1;');
  git(repo, 'init', '-q', '-b', 'main'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'init');
  git(repo, 'worktree', 'add', '-qb', 'feature', wt, 'main');
  fs.writeFileSync(path.join(wt, 'src/auth/token.mjs'), 'export const token = 2;');
  git(wt, 'commit', '-qam', 'fix auth');
  return { tmp, repo, wt, tip: git(wt, 'rev-parse', 'HEAD') };
}

test('auto review uses a detached guarded snapshot and rejects a moving writer tip', t => {
  const { tmp, repo, wt, tip } = reviewRepo(t);
  const probe = path.join(tmp, 'review.sh');
  fs.writeFileSync(probe, `set -eu
pwd -P > "$PROBE"
test "$PIPELINE_REVIEW_CWD" = "$PWD"
test "$(git rev-parse HEAD)" = "$PIPELINE_REVIEW_SHA"
if git symbolic-ref -q HEAD; then exit 2; fi
git -C "$WRITER" commit --allow-empty -qm advance
printf 'PASS\\n'`);
  const out = spawnSync('node', [PIPELINE_RUN, 'tier2-verify', 'main', '--verify', 'node --test', '--auto-review', '--json'], {
    cwd: wt, encoding: 'utf8', env: { ...env, WRITER: wt, PROBE: path.join(tmp, 'probe'), PIPELINE_AUTO_REVIEW_CMD: `sh "${probe}"` },
  });
  const snapshot = fs.readFileSync(path.join(tmp, 'probe'), 'utf8').trim();
  assert.notEqual(snapshot, wt);
  assert.notEqual(git(wt, 'rev-parse', 'HEAD'), tip);
  const result = JSON.parse(out.stdout);
  assert.notEqual(result.verdict, 'PASS');
  assert.match(result.autoReview.error, /changed|stale/i);
  assert.equal(fs.existsSync(path.join(repo, '.git/paseo-reviews.jsonl')), false);
  assert.equal(fs.existsSync(snapshot), false);
});

test('auto review records the exact detached commit and removes only its temporary checkout', t => {
  const { wt, tip } = reviewRepo(t);
  const before = git(wt, 'worktree', 'list', '--porcelain');
  const out = spawnSync('node', [PIPELINE_RUN, 'tier2-verify', 'main', '--verify', 'node --test', '--auto-review', '--json'], {
    cwd: wt, encoding: 'utf8', env: { ...env, PIPELINE_AUTO_REVIEW_CMD: `test -z "$(git branch --show-current)" && printf 'PASS\\n'` },
  });
  assert.equal(out.status, 0, out.stderr);
  const result = JSON.parse(out.stdout);
  assert.equal(result.verdict, 'PASS', JSON.stringify(result.autoReview));
  assert.equal(result.reviewSignoff.sha, tip);
  assert.equal(git(wt, 'worktree', 'list', '--porcelain'), before);
});

test('tier2-verify auto-detects and rejects an invalid OpenSpec change without --change-dir', (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'os-autodetect-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repo = path.join(tmp, 'repo'), wt = path.join(tmp, 'writer');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src/a.mjs'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(repo, 'a.test.mjs'), "import test from 'node:test'; import assert from 'node:assert/strict'; import { a } from './src/a.mjs'; test('a', () => assert.equal(a, 1));\n");
  git(repo, 'init', '-q', '-b', 'main'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'init');
  git(repo, 'worktree', 'add', '-qb', 'feature', wt, 'main');
  fs.mkdirSync(path.join(wt, 'openspec/changes/bad/specs/core'), { recursive: true });
  fs.writeFileSync(path.join(wt, 'openspec/changes/bad/.openspec.yaml'), 'schema: paseo-tier2\ncreated: 2026-12-19\n');
  fs.writeFileSync(path.join(wt, 'openspec/changes/bad/specs/core/spec.md'), '## ADDED Requirements\n\n### Requirement: Bad\nNo scenario.\n');
  fs.writeFileSync(path.join(wt, 'openspec/changes/bad/tasks.md'), '# Tier 2 Tasks\n\n- [ ] 1.1 T-01 Bad task\n  - Write scope: src/a.mjs\n  - Entry: node src/a.mjs\n  - Verify with: node --test\n  - Scenarios: SCEN-BAD-01\n');
  git(wt, 'add', 'openspec'); git(wt, 'commit', '-qm', 'add invalid contract');
  const out = spawnSync('node', [PIPELINE_RUN, 'tier2-verify', 'main', '--verify', 'node --test', '--json'], { cwd: wt, encoding: 'utf8', env });
  assert.notEqual(out.status, 0);
  const result = JSON.parse(out.stdout);
  assert.equal(result.verdict, 'FAIL');
  assert.equal(result.contractChecked, true);
  assert.equal(result.openSpecChange, 'bad');
  assert.equal(result.openSpecChangeSource, 'diff');
});

test('manual snapshot binds source budget and exact SHA; drift invalidates reviewer PASS', t => {
  const { wt, repo, tip } = reviewRepo(t);
  const prep = runCli(wt, 'brief', 'tier2-review', '--repo', wt, '--base', 'main', '--snapshot', '--sha', tip, '--json');
  assert.equal(prep.status, 0, prep.stderr);
  const { reviewWorktree, prompt } = JSON.parse(prep.stdout);
  assert.ok(reviewWorktree && reviewWorktree !== wt);
  assert.equal(git(reviewWorktree, 'branch', '--show-current'), '');
  assert.ok(prompt.includes(tip) && prompt.includes(reviewWorktree));
  assert.equal(JSON.parse(fs.readFileSync(path.join(git(reviewWorktree, 'rev-parse', '--git-dir'), 'paseo-task-guard.json'))).readOnly, true);
  const record = () => runCli(wt, 'record-review', '--cwd', reviewWorktree, '--verdict', 'PASS', '--reviewer', 'fixture', '--sha', tip, '--json');
  fs.writeFileSync(path.join(reviewWorktree, 'unexpected'), 'dirty');
  assert.notEqual(record().status, 0);
  fs.unlinkSync(path.join(reviewWorktree, 'unexpected'));
  const pass = record();
  assert.equal(pass.status, 0, pass.stderr);
  assert.equal(JSON.parse(pass.stdout).branch, 'feature');
  assert.equal(fs.existsSync(reviewWorktree), false);
  const verify = runCli(wt, 'tier2-verify', 'main', '--verify', 'node --test', '--json');
  assert.equal(JSON.parse(verify.stdout).verdict, 'PASS');
  fs.writeFileSync(path.join(repo, 'readme'), 'new'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'advance base');
  const base = git(repo, 'rev-parse', 'HEAD');
  const merge = runCli(wt, 'tier2-merge', 'feature', '--base', 'main');
  assert.notEqual(merge.status, 0);
  assert.match(merge.stderr, /review/i);
  assert.equal(git(repo, 'rev-parse', 'HEAD'), base);
});

test('end-to-end: risky diff requires review signoff, enforces 1+1 budget, and drift-safe tier2-merge lands cleanly', (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'conv-e2e-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(path.join(repo, 'src/auth'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'test'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'demo', type: 'module', scripts: { test: 'node --test test/*.test.mjs' } }));
  fs.writeFileSync(path.join(repo, 'src/auth/token.mjs'), 'export const verifyToken = (s) => s === "ok";\n');
  fs.writeFileSync(path.join(repo, 'test/token.test.mjs'), 'import test from "node:test"; import assert from "node:assert/strict"; import { verifyToken } from "../src/auth/token.mjs"; test("verify", () => assert.equal(verifyToken("ok"), true));\n');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'init');

  const wt = path.join(tmp, 'wt-auth');
  git(repo, 'worktree', 'add', '-q', '-b', 'feat/auth-fix', wt, 'main');
  fs.writeFileSync(path.join(wt, 'src/auth/token.mjs'), 'export const verifyToken = (s) => typeof s === "string" && s.length > 0;\n');
  git(wt, 'add', '.');
  git(wt, 'commit', '-qm', 'fix(auth): validate non-empty string');
  const tip = git(wt, 'rev-parse', 'HEAD');

  // 1) Risky auth diff returns REVIEW_REQUIRED and blocks unreviewed tier2-merge
  const v1 = runCli(wt, 'tier2-verify', 'main', '--auto-verify', '--json');
  assert.equal(v1.status, 0, v1.stderr + v1.stdout);
  assert.equal(JSON.parse(v1.stdout).verdict, 'REVIEW_REQUIRED');
  const mBlocked = runCli(wt, 'tier2-merge', 'feat/auth-fix', '--base', 'main', '--json');
  assert.notEqual(mBlocked.status, 0);

  // 2) Record 2 BLOCKED rounds -> 3rd non-HUMAN_ACCEPT review blocked by 1+1 budget, AND auto-review refuses to dispatch on next commit
  assert.equal(runCli(wt, 'record-review', '--mode', 'tier2', '--verdict', 'BLOCKED', '--reviewer', 'anchasi-1', '--sha', tip, '--reason', 'r1').status, 0);
  assert.equal(runCli(wt, 'record-review', '--mode', 'tier2', '--verdict', 'BLOCKED', '--reviewer', 'anchasi-1', '--sha', tip, '--reason', 'r2').status, 0);
  const b3 = runCli(wt, 'record-review', '--mode', 'tier2', '--verdict', 'PASS', '--reviewer', 'anchasi-1', '--sha', tip);
  assert.notEqual(b3.status, 0);
  assert.match(b3.stderr, /1\+1 budget/);

  fs.writeFileSync(path.join(wt, 'src/auth/token.mjs'), 'export const verifyToken = (s) => typeof s === "string" && s.trim().length > 0;\n');
  git(wt, 'add', '.');
  git(wt, 'commit', '-qm', 'fix(auth): trim token');
  const tip2 = git(wt, 'rev-parse', 'HEAD');
  const markerFile = path.join(tmp, 'should-not-run.flag');
  const autoBlocked = spawnSync('node', [PIPELINE_RUN, 'tier2-verify', 'main', '--auto-verify', '--auto-review', '--json'], {
    cwd: wt, encoding: 'utf8', env: { ...env, PIPELINE_AUTO_REVIEW_CMD: `touch ${JSON.stringify(markerFile)} && echo PASS` },
  });
  assert.equal(autoBlocked.status, 0, autoBlocked.stderr + autoBlocked.stdout);
  const autoData = JSON.parse(autoBlocked.stdout);
  assert.equal(autoData.verdict, 'REVIEW_REQUIRED');
  assert.equal(autoData.autoReview?.ok, false);
  assert.match(autoData.autoReview?.error || '', /1\+1 budget/);
  assert.equal(fs.existsSync(markerFile), false, 'auto-review must not dispatch reviewer after 1+1 budget exhaustion');

  // 3) HUMAN_ACCEPT overrides exhausted budget -> tier2-verify PASS -> main drifts -> tier2-merge syncs drift, verifies, and --ff-only merges
  assert.equal(runCli(wt, 'record-review', '--mode', 'tier2', '--verdict', 'HUMAN_ACCEPT', '--sha', tip2, '--reason', 'accepted').status, 0);
  const v2 = runCli(wt, 'tier2-verify', 'main', '--auto-verify', '--json');
  assert.equal(v2.status, 0, v2.stderr + v2.stdout);
  assert.equal(JSON.parse(v2.stdout).verdict, 'PASS');

  fs.writeFileSync(path.join(repo, 'README.md'), 'main drifted\n');
  git(repo, 'add', 'README.md');
  git(repo, 'commit', '-qm', 'chore: drift main');

  const mOk = runCli(wt, 'tier2-merge', 'feat/auth-fix', '--base', 'main', '--json');
  assert.equal(mOk.status, 0, mOk.stderr + mOk.stdout);
  const mData = JSON.parse(mOk.stdout);
  assert.equal(mData.ok, true);
  assert.equal(mData.driftedSynced, true);
  assert.equal(mData.driftVerified, true);
  assert.equal(git(repo, 'rev-parse', 'main'), mData.mergedSha);
});

test('SCEN-SDD-07: tier2-review brief injects bound OpenSpec purpose, invariants, scenarios, and task status', (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'conv-sdd07-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repo = path.join(tmp, 'repo'), wt = path.join(tmp, 'wt-review');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src/a.mjs'), 'export const a = 1;\n');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'init');
  git(repo, 'worktree', 'add', '-qb', 'feature', wt, 'main');

  const writeChange = (name, scen, then) => {
    const dir = path.join(wt, 'openspec/changes', name);
    fs.mkdirSync(path.join(dir, 'specs/core'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.openspec.yaml'), 'schema: paseo-tier2\ncreated: 2026-12-20\n');
    fs.writeFileSync(path.join(dir, 'specs/core/spec.md'), `## Purpose

${then} contract purpose.

**Invariants & Non-Goals:**
- Preserve deterministic ${name} behavior.

## ADDED Requirements

### Requirement: ${name} behavior

The system SHALL satisfy ${name}.

#### Scenario: ${scen} works
- **WHEN** ${name} runs
- **THEN** ${then}
`);
    fs.writeFileSync(path.join(dir, 'tasks.md'), `# Tier 2 Tasks

- [x] 1.1 T-01 Done task for ${name}
  - Depends on: none
  - Write scope: src/a.mjs
  - Scenarios: ${scen}

- [ ] 1.2 T-02 Pending task for ${name}
  - Depends on: none
  - Write scope: src/a.mjs
  - Scenarios: ${scen}
`);
  };
  writeChange('demo', 'SCEN-DEMO-07', 'demo review');
  writeChange('other', 'SCEN-OTHER-01', 'other review');
  git(wt, 'add', 'openspec');
  git(wt, 'commit', '-qm', 'add contracts');
  assert.equal(runCli(wt, 'bind-change', 'demo', '--json').status, 0);

  const briefScript = path.join(PIPELINE_DIR, 'brief.mjs');
  const runBrief = (...extra) => spawnSync('node', [briefScript, 'tier2-review', '--repo', wt, '--base', 'main', ...extra, '--json'], { cwd: wt, encoding: 'utf8', env });

  const bound = runBrief();
  assert.equal(bound.status, 0, bound.stderr + bound.stdout);
  const prompt = JSON.parse(bound.stdout).prompt;
  assert.match(prompt, /## Spec Contract & Scenarios/);
  assert.match(prompt, /OpenSpec change: `demo` \(source: binding\)/);
  assert.match(prompt, /demo review contract purpose/);
  assert.match(prompt, /Invariants & Non-Goals/);
  assert.match(prompt, /Preserve deterministic demo behavior/);
  assert.match(prompt, /Declared SCEN IDs: SCEN-DEMO-07/);
  assert.match(prompt, /- \[x\] T-01: 1\.1 T-01 Done task for demo/);
  assert.match(prompt, /- \[ \] T-02: 1\.2 T-02 Pending task for demo/);

  const explicit = runBrief('--change', 'other');
  assert.equal(explicit.status, 0, explicit.stderr + explicit.stdout);
  const explicitPrompt = JSON.parse(explicit.stdout).prompt;
  assert.match(explicitPrompt, /OpenSpec change: `other` \(source: explicit\)/);
  assert.match(explicitPrompt, /SCEN-OTHER-01/);
  assert.doesNotMatch(explicitPrompt, /SCEN-DEMO-07/);

  // Specs >8KB must not truncate late scenarios in reviewer brief
  const pad = 'Detailed behavioral rule context for reviewer audit.\n'.repeat(180);
  fs.appendFileSync(path.join(wt, 'openspec/changes/demo/specs/core/spec.md'), `\n${pad}\n#### Scenario: SCEN-DEMO-LATE late scenario\n- **WHEN** spec exceeds 8000 bytes\n- **THEN** full late scenario body remains intact without truncation\n`);
  git(wt, 'commit', '-qam', 'expand spec past 8KB');
  const large = runBrief();
  assert.equal(large.status, 0, large.stderr + large.stdout);
  const largePrompt = JSON.parse(large.stdout).prompt;
  assert.match(largePrompt, /SCEN-DEMO-LATE/);
  assert.match(largePrompt, /full late scenario body remains intact without truncation/);
  assert.doesNotMatch(largePrompt, /\.\.\. \[truncated\]\n\n- Declared SCEN IDs/);
});
