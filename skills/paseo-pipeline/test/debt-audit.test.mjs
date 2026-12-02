import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const auditPath = path.resolve(here, '../../../benchmarks/pipeline/debt-audit.mjs');
const { auditRepo, renderMarkdown, runJudge, removedRanges } = await import(auditPath);

function git(cwd, args, date) {
  const env = { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
  return execFileSync('git', args, { cwd, encoding: 'utf8', env }).trim();
}

function commit(repo, files, message, date) {
  for (const [file, body] of Object.entries(files)) {
    const target = path.join(repo, file);
    if (body === null) { fs.rmSync(target); continue; }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, body);
  }
  git(repo, ['add', '-A'], date);
  git(repo, ['commit', '-q', '-m', message], date);
  return git(repo, ['rev-parse', 'HEAD'], date);
}

const helper = (name) => `export function ${name}(value) {\n  const trimmed = String(value).trim();\n  if (!trimmed) return null;\n  return trimmed.toLowerCase();\n}\n`;

function fixture() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'debt-audit-'));
  git(repo, ['init', '-q', '-b', 'main']);
  git(repo, ['config', 'user.email', 't@example.com']);
  git(repo, ['config', 'user.name', 't']);
  commit(repo, { 'src/a.mjs': helper('normalizeA') }, 'feat: add a', '2026-10-01T10:00:00Z');
  const dup = commit(repo, { 'src/b.mjs': helper('normalizeB') }, 'feat: add b with own normalizer\n\nCo-Authored-By: Claude Code <noreply@anthropic.com>', '2026-10-05T10:00:00Z');
  const unrelated = commit(repo, { 'src/c.mjs': 'export const c = 1;\nexport const d = 2;\nexport const e = 3;\n' }, 'feat: add c\n\nCo-Authored-By: Claude Code <noreply@anthropic.com>', '2026-10-06T10:00:00Z');
  commit(repo, { 'docs/notes.md': 'old\nold\nold\nold\n' }, 'docs: notes', '2026-10-07T10:00:00Z');
  commit(repo, { 'docs/notes.md': 'new\n' }, 'docs: dedupe notes', '2026-10-08T10:00:00Z');
  const cleanup = commit(repo, { 'src/b.mjs': "export { normalizeA as normalizeB } from './a.mjs';\n" }, 'refactor: dedupe normalizer into a.mjs', '2026-10-20T10:00:00Z');
  return { repo, dup, unrelated, cleanup };
}

test('auditRepo attributes cleaned source lines to the commit that introduced the duplicate', async () => {
  const { repo, dup, unrelated, cleanup } = fixture();
  try {
    const report = await auditRepo({ repo, since: '2026-09-01', until: '2026-12-31' });
    assert.equal(report.totals.cleanupCommits, 2, 'source and doc-only cleanups both match the message filter');
    assert.equal(report.pairs.length, 1, 'doc-only cleanup yields no source pair');
    const [pair] = report.pairs;
    assert.equal(pair.introducer, dup);
    assert.equal(pair.cleanup, cleanup);
    assert.equal(pair.claude, true);
    assert.equal(pair.latencyDays, 15);
    assert.ok(pair.lines >= 3);
    assert.ok(!report.introducers.some((e) => e.sha === unrelated));
    assert.equal(report.totals.claudeCommits, 2);
    assert.equal(report.totals.claudeDebtIntroducers, 1);
    assert.equal(report.totals.claudeDebtRate, 0.5);
    assert.match(renderMarkdown(report), /Top introducers/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('auditRepo drops pairs outside the introducer window and below min-lines', async () => {
  const { repo } = fixture();
  try {
    assert.equal((await auditRepo({ repo, since: '2026-10-10', until: '2026-12-31' })).pairs.length, 0);
    assert.equal((await auditRepo({ repo, since: '2026-09-01', until: '2026-12-31', 'min-lines': '50' })).pairs.length, 0);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('judge verdicts filter pairs: NOT_DEBT is excluded from introducer counts', async () => {
  const { repo } = fixture();
  try {
    const debt = await auditRepo({ repo, since: '2026-09-01', until: '2026-12-31', judge: 'cat >/dev/null; echo DEBT' });
    assert.equal(debt.totals.debtIntroducers, 1);
    assert.deepEqual(debt.totals.verdicts, { DEBT: 1 });
    const notDebt = await auditRepo({ repo, since: '2026-09-01', until: '2026-12-31', judge: 'cat >/dev/null; echo NOT_DEBT' });
    assert.equal(notDebt.totals.debtIntroducers, 0);
    const broken = await auditRepo({ repo, since: '2026-09-01', until: '2026-12-31', judge: 'exit 3' });
    assert.deepEqual(broken.totals.verdicts, { JUDGE_ERROR: 1 });
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('runJudge resolves on timeout even when a descendant keeps stdout open', async () => {
  const started = Date.now();
  assert.equal(await runJudge('sleep 30 & wait', 'p', 200), 'JUDGE_ERROR');
  assert.ok(Date.now() - started < 3000, 'timeout must kill the process group, not wait for close');
});

test('runJudge resolves when the shell exits but an orphan still holds stdout', async () => {
  const started = Date.now();
  assert.equal(await runJudge('(sleep 30 &) ; echo DEBT', 'p', 10_000), 'DEBT');
  assert.ok(Date.now() - started < 3000);
});

test('runJudge maps spawn failure, nonzero exit and unparseable output to JUDGE_ERROR', async () => {
  assert.equal(await runJudge('exit 3', 'p', 2000), 'JUDGE_ERROR');
  assert.equal(await runJudge('echo maybe', 'p', 2000), 'JUDGE_ERROR');
  assert.equal(await runJudge('cat >/dev/null; echo NOT_DEBT', 'x'.repeat(1 << 20), 5000), 'NOT_DEBT');
});

test('removedRanges keeps non-ASCII paths under core.quotePath=true', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'debt-audit-utf8-'));
  try {
    git(repo, ['init', '-q', '-b', 'main']);
    git(repo, ['config', 'user.email', 't@example.com']);
    git(repo, ['config', 'user.name', 't']);
    git(repo, ['config', 'core.quotePath', 'true']);
    commit(repo, { 'src/é.mjs': helper('n') }, 'feat: add', '2026-10-01T10:00:00Z');
    const sha = commit(repo, { 'src/é.mjs': 'export const n = 1;\n' }, 'refactor: dedupe', '2026-10-02T10:00:00Z');
    assert.deepEqual([...removedRanges(repo, sha).keys()], ['src/é.mjs']);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
