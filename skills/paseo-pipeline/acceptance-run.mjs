#!/usr/bin/env node
// Operator-invoked execution record, not a sandbox or a CP-2 authorization.
import fs from 'node:fs';
import path from 'node:path';
import { runGit, listWorktrees, commonGitDir, repoTopLevel } from './lib/git.mjs';
import { realOrResolved, isInsideDir, filterDirtyPorcelain } from './lib/paths.mjs';
import { parseOptions } from './lib/cli.mjs';
import { parseAcceptanceTable } from './lib/acceptance.mjs';
import { runShell, parseTestOutput, extractFailureDigest } from './lib/verify-runner.mjs';

const fail = (message) => { throw new Error(message); };
const git = (cwd, args) => {
  const res = runGit(cwd, args);
  if (res.status !== 0) fail(`git ${args[0]} failed: ${(res.stderr || '').trim()}`);
  return res.stdout.trim();
};
const cleanStatus = (root) => filterDirtyPorcelain(git(root, ['status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none'])).dirtyText;
function snapshot(root, sha, branch) {
  if (git(root, ['rev-parse', 'HEAD']) !== sha) fail('HEAD changed');
  if (git(root, ['symbolic-ref', '--short', 'HEAD']) !== branch) fail('integration branch changed');
  if (cleanStatus(root)) fail('worktree is dirty');
}
function rowsOf(text) {
  const table = parseAcceptanceTable(text);
  if (!table.headerOk) fail('invalid acceptance header');
  const byLine = new Map(table.entries.map((e) => [e.line, e]));
  const rows = [];
  for (const [idx, line] of String(text || '').split(/\r?\n/).entries()) {
    if (!/^\s*\|\s*SCEN-/i.test(line)) continue;
    const ln = idx + 1;
    const entry = byLine.get(ln);
    if (!/^\s*\|.*\|\s*$/.test(line) || !entry || entry.malformed || !entry.row || !/^SCEN-[A-Za-z0-9-]+$/i.test(entry.row.scenRaw)) {
      fail(`malformed acceptance row at line ${ln}`);
    }
    const { required, result, verify, scenRaw } = entry.row;
    if (!/^(yes|no)$/i.test(required)) fail(`invalid Required at line ${ln}`);
    if (/^yes$/i.test(required)) {
      if (result !== 'PENDING') fail(`required result is not frozen at line ${ln}`);
      if (!verify || /^(?:!|manual|手工|自然语言)/i.test(verify)) fail(`invalid Verify at line ${ln}`);
      rows.push({ line: ln, scenario: scenRaw, command: verify });
    }
  }
  if (!rows.length) fail('no required acceptance rows');
  return rows;
}

async function main() {
  const [action, ...args] = process.argv.slice(2);
  if (!['run', 'check'].includes(action)) fail('usage: acceptance run|check <change-dir> --evidence <new-external-file> [--source <full-sha> --execute --timeout <ms>]; timeout per command defaults to 120000 ms (range 1..3600000)');
  const { positional, options } = parseOptions(args, { evidence: 'value', source: 'value', execute: 'boolean', timeout: 'value' });
  if (positional.length !== 1 || !options.evidence) fail('expected <change-dir> and --evidence');
  if (action === 'run' && (!options.execute || !options.source)) fail('run requires --execute and --source <full-sha>; commands are arbitrary repository-controlled code');
  if (action === 'check' && (options.execute || options.source || options.timeout)) fail('check accepts only --evidence');
  const timeout = Number(options.timeout ?? 120000);
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 3600000) fail('timeout must be 1..3600000 ms');

  const root = repoTopLevel(process.cwd()) || fail('git rev-parse failed');
  const dir = realOrResolved(positional[0]);
  if (!isInsideDir(root, dir)) fail('change must be in current worktree');
  const matrix = path.join(dir, 'acceptance.md');
  if (!isInsideDir(root, realOrResolved(matrix))) fail('matrix must be in current worktree');
  const relative = path.relative(root, matrix);
  git(root, ['ls-files', '--error-unmatch', '--', relative]);
  const text = fs.readFileSync(matrix, 'utf8');
  const committedMatrix = runGit(root, ['show', `HEAD:${relative}`]);
  if (committedMatrix.status !== 0 || committedMatrix.stdout !== text) fail('matrix differs from HEAD');
  const rows = rowsOf(text);
  const changeName = path.basename(dir).replace(/^\d{4}-\d{2}-\d{2}-/, '');
  const branch = `integration/${changeName}`;
  const currentBranch = git(root, ['symbolic-ref', '--short', 'HEAD']);
  const sha = git(root, ['rev-parse', 'HEAD']);
  if (action === 'run' && (!/^[a-f0-9]{40,64}$/.test(options.source) || options.source !== sha)) fail('source must equal full current HEAD SHA');
  if (action === 'run') snapshot(root, sha, branch);

  const evidence = path.resolve(options.evidence);
  const target = path.join(fs.realpathSync(path.dirname(evidence)), path.basename(evidence));
  const trees = listWorktrees(root).map((t) => realOrResolved(t.path));
  const gitDir = commonGitDir(root);
  const allowedInRepoCheck = action === 'check' && (
    isInsideDir(path.join(dir, 'evidence'), target) || isInsideDir(path.join(root, 'openspec', 'changes', 'archive'), target)
  );
  if (!allowedInRepoCheck && [...trees, gitDir].filter(Boolean).some((t) => isInsideDir(t, target))) {
    fail('evidence must be outside all repository worktrees and git directory');
  }

  if (action === 'check') {
    if (!fs.lstatSync(target).isFile()) fail('evidence must be a regular file');
    const record = JSON.parse(fs.readFileSync(target, 'utf8'));
    if (record.version !== 1 || record.branch !== branch || record.valid !== true || !Array.isArray(record.rows) || record.rows.length !== rows.length) {
      fail('record does not match clean source');
    }
    if (cleanStatus(root) !== '') fail('worktree is dirty');
    let sourceValid = record.sourceSha === sha && currentBranch === branch && record.matrixPath === relative && record.matrix === text;
    if (!sourceValid && /^[a-f0-9]{40,64}$/.test(record.sourceSha) && runGit(root, ['merge-base', '--is-ancestor', record.sourceSha, sha]).status === 0) {
      const histMatrix = runGit(root, ['show', `${record.sourceSha}:${record.matrixPath}`]);
      if (histMatrix.status === 0 && histMatrix.stdout === record.matrix) {
        if (currentBranch === branch) {
          const diffFiles = git(root, ['diff', '--name-only', record.sourceSha, sha]).split(/\r?\n/).filter(Boolean);
          const signoffRe = new RegExp(`^openspec/changes/(?:archive/\\d{4}-\\d{2}-\\d{2}-)?${changeName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/(?:review\\.md|rulings\\.md|run-log\\.md|evidence/.*)$`);
          if (diffFiles.length > 0 && diffFiles.every((f) => signoffRe.test(f))) sourceValid = true;
        } else if (currentBranch === 'main' || currentBranch === 'master') {
          sourceValid = record.matrix === text;
        }
      }
    }
    if (!sourceValid) fail('record does not match clean source');
    for (let i = 0; i < rows.length; i += 1) {
      const r = record.rows[i];
      const exp = rows[i];
      if (!r || r.line !== exp.line || r.scenario !== exp.scenario || r.command !== exp.command || r.result !== 'PASS' || r.status !== 0 || r.signal !== null || r.timedOut !== false || r.overflow !== false || r.error !== null || typeof r.stdout !== 'string' || typeof r.stderr !== 'string') {
        fail('record contains incomplete or failed rows');
      }
    }
    console.log('Record matches current source and reports passing rows; this does not establish trust or authorize CP-2.');
    return;
  }

  console.error('WARNING: executing repository-controlled commands as your user; not sandboxed. Output may contain secrets.');
  const fd = fs.openSync(target, 'wx', 0o600);
  const stat = fs.fstatSync(fd);
  const executedCommands = new Map();
  const record = { version: 1, sourceSha: sha, branch, matrixPath: relative, matrix: text, timeoutMs: timeout, startedAt: new Date().toISOString(), valid: false, uniqueCommandsExecuted: 0, rows: [] };
  try {
    for (const row of rows) {
      try {
        snapshot(root, sha, branch);
      } catch (err) {
        record.invalidReason = err.message;
        break;
      }
      const cached = executedCommands.get(row.command);
      if (cached) {
        record.rows.push({ ...row, ...cached.result, result: cached.pass ? 'PASS' : 'FAIL', dedupedFromLine: cached.line });
        continue;
      }
      const res = await runShell(row.command, { cwd: root, timeout, capture: true });
      const testSummary = parseTestOutput(res.output);
      const emptyTestRun = Boolean(testSummary?.empty);
      const pass = res.status === 0 && !res.signal && !res.timedOut && !res.overflow && !res.error && !emptyTestRun;
      const failureSummary = (!pass && !emptyTestRun) ? extractFailureDigest(res.output) : '';
      const rowRes = testSummary || failureSummary
        ? { ...res, ...(testSummary ? { testSummary } : {}), ...(emptyTestRun ? { emptyTestRun: true } : {}), ...(failureSummary ? { failureSummary } : {}) }
        : res;
      record.rows.push({ ...row, ...rowRes, result: pass ? 'PASS' : 'FAIL' });
      try {
        snapshot(root, sha, branch);
      } catch (err) {
        record.invalidReason = err.message;
        break;
      }
      executedCommands.set(row.command, { line: row.line, result: rowRes, pass });
      if (!pass) break;
    }
    const scenTrace = [];
    for (const r of record.rows) {
      for (const hit of r.testSummary?.scenHits || []) {
        if (!scenTrace.some((x) => x.scen === hit.scen && x.testName === hit.testName)) scenTrace.push(hit);
      }
    }
    if (scenTrace.length) record.scenTrace = scenTrace;
    record.uniqueCommandsExecuted = executedCommands.size;
    record.valid = !record.invalidReason && record.rows.length === rows.length && record.rows.every((r) => r.result === 'PASS');
    record.finishedAt = new Date().toISOString();
    const cur = fs.lstatSync(target);
    if (!cur.isFile() || cur.dev !== stat.dev || cur.ino !== stat.ino) fail('evidence file was replaced during execution');
    fs.writeFileSync(fd, `${JSON.stringify(record, null, 2)}\n`);
  } finally { fs.closeSync(fd); }
  console.log(`Evidence: ${target}; ${record.valid ? `all rows report PASS (${executedCommands.size} unique command(s) for ${rows.length} row(s))` : 'not valid for CP-2'}. Human review required.`);
  if (!record.valid) process.exitCode = 1;
}
main().catch((err) => {
  console.error(`[acceptance] ${err.message}`);
  process.exitCode = 1;
});
