import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as openspecMod from '../lib/openspec.mjs';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const pipeline = path.join(root, 'skills/paseo-pipeline/pipeline-run.mjs');
const brief = path.join(root, 'skills/paseo-pipeline/brief.mjs');
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
delete env.NODE_TEST_CONTEXT;

function run(command, args, cwd) {
  return spawnSync(command, args, { cwd, env, encoding: 'utf8' });
}
function git(cwd, ...args) {
  const result = run('git', args, cwd);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout.trim();
}
function write(cwd, rel, contents) {
  const target = path.join(cwd, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, contents);
}
function repoFixture(t) {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'living-spec-')));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const repo = path.join(temp, 'repo');
  fs.mkdirSync(repo);
  write(repo, 'src/index.mjs', 'export const value = 1;\n');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'init');
  return { temp, repo };
}
function cli(cwd, ...args) {
  return run(process.execPath, [pipeline, ...args], cwd);
}
function constitutionText(output) {
  assert.equal(output.status, 0, output.stderr + output.stdout);
  return output.stdout;
}

const constitution = `schema: paseo-tier2\ncontext: |\n  Domain sentinel: living constitution context.\nrules:\n  specs:\n    - Reuse existing capabilities with MODIFIED or REMOVED deltas.\n    - Preserve ADR-0015 zero-bloat and ADR-0018 separation of powers.\n`;

test('SCEN-LSC-01: prepare-author resolves change-dir against --repo and lists existing capabilities', (t) => {
  const { temp, repo } = repoFixture(t);
  const wt = path.join(temp, 'author-wt');
  git(repo, 'worktree', 'add', '-q', '-b', 'author', wt, 'main');
  write(wt, 'openspec/specs/accounts/spec.md', '# Accounts\n\nPurpose: Keep account records durable and auditable.\n');
  write(wt, 'openspec/specs/billing/spec.md', '# Billing\n\nPurpose: Calculate invoices and preserve payment history.\n');
  git(wt, 'add', 'openspec/specs');
  git(wt, 'commit', '-qm', 'add existing capabilities');

  const outside = path.join(temp, 'caller');
  fs.mkdirSync(outside);
  const prepared = cli(outside, 'prepare-author', 'openspec/changes/new-flow', '--repo', wt, '--scaffold', '--json');
  assert.equal(prepared.status, 0, prepared.stderr + prepared.stdout);
  const payload = JSON.parse(prepared.stdout);
  assert.equal(payload.repo, wt);
  assert.equal(payload.changeDir, path.join(wt, 'openspec/changes/new-flow'));
  assert.ok(Array.isArray(payload.existingCapabilities));
  assert.deepEqual(payload.existingCapabilities.map((item) => item.id).sort(), ['accounts', 'billing']);
  const facts = fs.readFileSync(payload.baselineFactsPath, 'utf8');
  assert.match(facts, /## Existing Capabilities/);
  assert.match(facts, /accounts[\s\S]*durable and auditable/);
  assert.match(facts, /billing[\s\S]*invoices and preserve payment history/);
  assert.match(facts, /MODIFIED/);
  assert.match(facts, /REMOVED/);

  const emptyRepo = path.join(temp, 'empty-repo');
  fs.mkdirSync(emptyRepo);
  write(emptyRepo, 'src/index.mjs', 'export const value = 2;\n');
  git(emptyRepo, 'init', '-q', '-b', 'main');
  git(emptyRepo, 'add', '.');
  git(emptyRepo, 'commit', '-qm', 'init');
  const empty = cli(outside, 'prepare-author', 'openspec/changes/empty', '--repo', emptyRepo, '--scaffold', '--json');
  assert.equal(empty.status, 0, empty.stderr + empty.stdout);
  assert.deepEqual(JSON.parse(empty.stdout).existingCapabilities, []);
});

test('SCEN-LSC-02: project constitution reaches author, slice, worker and reviewer briefs; missing config stays silent', (t) => {
  const { temp, repo } = repoFixture(t);
  write(repo, 'openspec/config.yaml', constitution);
  const author = constitutionText(cli(repo, 'prepare-author', 'openspec/changes/constitution-demo', '--repo', repo, '--scaffold', '--json'));
  const authorFacts = fs.readFileSync(path.join(repo, 'openspec/changes/constitution-demo/baseline-facts.md'), 'utf8');
  assert.match(authorFacts, /## Project Domain Constitution[\s\S]*living constitution context/);
  assert.ok(Buffer.byteLength(authorFacts.match(/## Project Domain Constitution[\s\S]*/)?.[0] || '', 'utf8') <= 2400);
  assert.ok(author);

  const slice = cli(repo, 'dispatch-slice', 'constitution-worker', '--goal', 'verify constitution injection', '--scope', 'src/index.mjs', '--prepare-only', '--worktree-root', path.join(temp, 'slices'), '--json');
  assert.equal(slice.status, 0, slice.stderr + slice.stdout);
  const slicePrompt = JSON.parse(slice.stdout).createAgentPayload.initialPrompt;
  assert.match(slicePrompt, /## Project Domain Constitution[\s\S]*living constitution context/);
  assert.ok(Buffer.byteLength(slicePrompt.match(/## Project Domain Constitution[\s\S]*/)?.[0] || '', 'utf8') <= 2400);

  const tier2 = run(process.execPath, [brief, 'tier2', '--repo', repo, '--json'], repo);
  const tier2Prompt = constitutionText(tier2);
  assert.match(tier2Prompt, /## Project Domain Constitution[\s\S]*living constitution context/);
  assert.ok(Buffer.byteLength(tier2Prompt.match(/## Project Domain Constitution[\s\S]*/)?.[0] || '', 'utf8') <= 2400);
  const review = run(process.execPath, [brief, 'tier2-review', '--repo', repo, '--base', 'main', '--json'], repo);
  const reviewPrompt = constitutionText(review);
  assert.match(reviewPrompt, /## Project Domain Constitution[\s\S]*living constitution context/);
  assert.ok(Buffer.byteLength(reviewPrompt.match(/## Project Domain Constitution[\s\S]*/)?.[0] || '', 'utf8') <= 2400);

  fs.rmSync(path.join(repo, 'openspec/config.yaml'));
  const absent = cli(repo, 'prepare-author', 'openspec/changes/no-config', '--repo', repo, '--scaffold', '--json');
  assert.equal(absent.status, 0, absent.stderr + absent.stdout);
  assert.doesNotMatch(fs.readFileSync(path.join(repo, 'openspec/changes/no-config/baseline-facts.md'), 'utf8'), /## Project Domain Constitution/);
});

test('SCEN-LSC-03: schema and template teach delta reuse and retirement; OpenSpec validates schema', (t) => {
  const schema = fs.readFileSync(path.join(root, 'skills/paseo-pipeline/openspec-schema-tier2/schema.yaml'), 'utf8');
  const template = fs.readFileSync(path.join(root, 'skills/paseo-pipeline/openspec-schema-tier2/templates/spec.md'), 'utf8');
  for (const text of [schema, template]) {
    assert.match(text, /existing capabilities|existing openspec\/specs/i);
    assert.match(text, /MODIFIED/);
    assert.match(text, /REMOVED/);
    assert.match(text, /retir|negative invariant/i);
  }
  const result = run('openspec', ['schema', 'validate', 'paseo-tier2'], path.join(root, 'skills/paseo-pipeline'));
  assert.equal(result.status, 0, result.stderr + result.stdout);
});

test('SCEN-LSC-04: repository constitution and synced runtime docs preserve permanent invariants', () => {
  assert.equal(typeof openspecMod.listExistingCapabilities, 'function');
  assert.equal(typeof openspecMod.readProjectConstitution, 'function');
  const capabilities = openspecMod.listExistingCapabilities(root);
  assert.ok(Array.isArray(capabilities));
  const text = openspecMod.readProjectConstitution(root);
  assert.ok(text.trim());
  assert.ok(Buffer.byteLength(text, 'utf8') <= 2400);
  assert.match(text, /zero-bloat|zero bloat/i);
  assert.match(text, /separation of powers/i);
  for (const rel of ['docs/tier2-contract.md', 'skills/paseo-pipeline/SKILL.md']) {
    const doc = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.match(doc, /openspec\/config\.yaml/);
    assert.match(doc, /MODIFIED/);
    assert.match(doc, /REMOVED/);
  }
});
