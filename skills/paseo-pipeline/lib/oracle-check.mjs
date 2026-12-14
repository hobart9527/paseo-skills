// Deterministic SDD Oracle Checks: Red-Proof (tautological oracle detection) and Diff-Scoped Micro-Mutation.
// Runs in ephemeral detached Git shadow worktrees inside os.tmpdir() and leaves zero workspace dirt.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runGit, primaryWorktree, gitDirOf, resolveCommit, parseNameStatusZ } from './git.mjs';
import { isTestPath, UNCOUNTED, NON_SUBSTANTIVE_SCOPE } from './paths.mjs';
import { verifyLegs } from './tasks.mjs';
import { proveVerifyCommand } from './verify-policy.mjs';
import { runVerifyCommand, isBroadVerifyCommand, buildNarrowTestCommandsForFiles, discoverIncrementalVerifyCommands } from './verify-runner.mjs';
import { recordEvent } from './telemetry.mjs';

const STATIC_ONLY_CMD = /^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:node\s+--check|tsc\s+--noEmit|eslint\b|prettier\b|ruff\s+check|mypy\b|pyright\b|biome\s+check)/i;
const TEST_EXEC_HINT = /\b(?:node\s+--test|pytest|unittest|vitest|jest|mocha|cargo\s+test|go\s+test|bun\s+test|npm\s+(?:run\s+)?test|pnpm\s+test|yarn\s+test)\b|run-all\.sh/i;
const NON_BEHAVIORAL_SRC = /^\s*(?:\/\/|\/\*|\*(?:\/|\s|$)|#(?!!)|import\s+(?:type\s+)?[\w*{]|import\s*['"]|export\s+(?:type|interface)\b|type\s+\w+\s*=|interface\s+\w+\s*[{<]|console\.(?:log|debug|info)\s*\()/;

const MUTATION_OPS = [
  { name: 'strict_eq_flip', pattern: /===/, replace: '!==' },
  { name: 'strict_neq_flip', pattern: /!==/, replace: '===' },
  { name: 'gte_flip', pattern: />=/, replace: '>' },
  { name: 'lte_flip', pattern: /<=/, replace: '<' },
  { name: 'and_to_or', pattern: /&&/, replace: '||' },
  { name: 'or_to_and', pattern: /\|\|/, replace: '&&' },
  { name: 'return_true_flip', pattern: /\breturn\s+true\b/, replace: 'return false' },
  { name: 'return_false_flip', pattern: /\breturn\s+false\b/, replace: 'return true' },
  { name: 'gt_flip', pattern: /(?<![=<>!])\s>\s(?!=)/, replace: ' >= ' },
  { name: 'lt_flip', pattern: /(?<![=<>!])\s<\s(?!=)/, replace: ' <= ' },
  { name: 'plus_to_minus', pattern: /(\w)\s*\+\s*(\d+)/, replace: '$1 - $2' },
  { name: 'minus_to_plus', pattern: /(\w)\s*-\s*(\d+)/, replace: '$1 + $2' },
  { name: 'return_null_flip', pattern: /\breturn\s+(?!true\b|false\b|null\b|undefined\b|;)[A-Za-z_$\[{][^;\n]*/, replace: 'return null' },
];

export function oracleProofPath(cwd) {
  const gitDir = gitDirOf(cwd);
  return gitDir ? path.join(gitDir, 'paseo-oracle-proof.json') : null;
}

export function writeOracleProof(cwd, proof) {
  const target = oracleProofPath(cwd);
  if (!target) return null;
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify({ ...proof, at: Date.now() }, null, 2));
    return target;
  } catch { return null; }
}

export function readOracleProof(cwd, expectedTip = null) {
  const target = oracleProofPath(cwd);
  if (!target || !fs.existsSync(target)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    return (!expectedTip || parsed.tip === expectedTip) ? parsed : null;
  } catch { return null; }
}

export function isTestExecutionCommand(rawCmd) {
  const proved = proveVerifyCommand(rawCmd);
  if (!proved.ok) return false;
  if (STATIC_ONLY_CMD.test(proved.command)) return false;
  if (TEST_EXEC_HINT.test(proved.command)) return true;
  return verifyLegs(proved.command).some((leg) => leg.paths.some((p) => isTestPath(p)));
}

function selectRelevantCommands(verifyCommands, targetFiles, { fallbackAll = true, allowBroad = true } = {}) {
  const execCmds = [...new Set((verifyCommands || [])
    .map((c) => proveVerifyCommand(c))
    .filter((p) => p.ok && isTestExecutionCommand(p.command))
    .map((p) => p.command))];
  const pool = allowBroad ? execCmds : execCmds.filter((c) => !isBroadVerifyCommand(c));
  if (!pool.length) return [];
  const fileSet = new Set(targetFiles.map((f) => f.replace(/\\/g, '/')));
  const direct = pool.filter((cmd) => verifyLegs(cmd).some((leg) => leg.paths.some((p) => {
    const norm = p.replace(/\\/g, '/').replace(/^\.\//, '');
    return fileSet.has(norm) || [...fileSet].some((tf) => tf.startsWith(`${norm}/`) || norm.startsWith(`${tf}/`));
  })));
  if (direct.length) return direct.slice(0, 3);
  const narrow = pool.filter((c) => !isBroadVerifyCommand(c));
  if (narrow.length) return narrow.slice(0, 2);
  return fallbackAll ? pool.slice(0, 2) : [];
}

const skipRed = (reason, ok = true, testedFiles = []) => ({ ok, skipped: true, reason, tautological: false, testedFiles });
const skipMut = (reason, ok = true) => ({ ok, skipped: true, reason, total: 0, killed: 0, survived: 0, scorePct: null, survivors: [] });

async function withShadowWorktree(cwd, ref, fn) {
  const gDir = gitDirOf(cwd);
  if (!gDir) throw new Error(`not a git repository: ${cwd}`);
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-shadow-'));
  const realBase = fs.realpathSync(tmpBase);
  const shadowDir = path.join(realBase, 'wt');
  const tmpIndex = path.join(realBase, 'index');
  fs.mkdirSync(shadowDir, { recursive: true });
  try {
    const gitEnv = { ...process.env, GIT_INDEX_FILE: tmpIndex };
    const rt = runGit(cwd, ['--git-dir', gDir, 'read-tree', ref], { env: gitEnv });
    if (rt.status !== 0) throw new Error(`shadow read-tree failed at ${ref}: ${(rt.stderr || '').trim()}`);
    const co = runGit(cwd, ['--git-dir', gDir, '--work-tree', shadowDir, 'checkout-index', '-a', '-f'], { env: gitEnv });
    if (co.status !== 0) throw new Error(`shadow checkout-index failed at ${ref}: ${(co.stderr || '').trim()}`);
    const dest = path.join(shadowDir, 'node_modules');
    if (!fs.existsSync(dest)) {
      for (const root of [cwd, primaryWorktree(cwd)].filter(Boolean)) {
        const candidate = path.join(root, 'node_modules');
        if (!fs.existsSync(candidate)) continue;
        try {
          fs.symlinkSync(candidate, dest, 'dir');
          break;
        } catch {}
      }
    }
    return await fn(shadowDir);
  } finally {
    try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch {}
  }
}

function changedFilesBetween(cwd, baseSha, headRef, workingTree = false) {
  const diffRes = runGit(cwd, ['diff', '--name-status', '-z', ...(workingTree ? [baseSha] : [`${baseSha}...${headRef}`])]);
  const entries = diffRes.status === 0 ? parseNameStatusZ(diffRes.stdout) : [];
  if (workingTree) {
    const untracked = runGit(cwd, ['ls-files', '--others', '--exclude-standard', '-z']);
    if (untracked.status === 0) for (const file of untracked.stdout.split('\0').filter(Boolean)) entries.push({ status: '?', file });
  }
  return entries;
}

export async function runRedProof({ cwd = process.cwd(), base, head = 'HEAD', verifyCommands = [], workingTree = false, timeout = 120_000 } = {}) {
  const baseSha = resolveCommit(cwd, base);
  if (!baseSha) return skipRed(`invalid_base:${base}`, false);
  const changedTests = [...new Set(changedFilesBetween(cwd, baseSha, head, workingTree).filter((e) => ['A', 'M', '?'].includes(e.status) && isTestPath(e.file)).map((e) => e.file.replace(/\\/g, '/')))];
  if (!changedTests.length) return skipRed('no_changed_tests');
  let selectedCmds = selectRelevantCommands(verifyCommands, changedTests, { fallbackAll: true, allowBroad: false });
  if (!selectedCmds.length) {
    const synthesized = buildNarrowTestCommandsForFiles(cwd, changedTests)
      .filter((c) => proveVerifyCommand(c).ok && isTestExecutionCommand(c));
    selectedCmds = synthesized.length ? synthesized.slice(0, 2) : selectRelevantCommands(verifyCommands, changedTests, { fallbackAll: true, allowBroad: true });
  }
  if (!selectedCmds.length) return skipRed('no_test_verify_command', true, changedTests);

  return withShadowWorktree(cwd, baseSha, async (shadowDir) => {
    for (const rel of changedTests) {
      const dest = path.join(shadowDir, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      if (workingTree) {
        const src = path.join(cwd, rel);
        if (fs.existsSync(src)) fs.copyFileSync(src, dest);
      } else {
        const blob = runGit(cwd, ['show', `${head}:${rel}`], { encoding: null });
        if (blob.status === 0 && blob.stdout) fs.writeFileSync(dest, blob.stdout);
      }
    }
    const [passedCommands, failedCommands] = [[], []];
    for (const cmd of selectedCmds) {
      const res = await runVerifyCommand(cmd, { cwd: shadowDir, timeout, streamToStdout: false, checkDirty: false });
      const combined = `${res.stderr || ''}\n${res.stdout || ''}`;
      const hasLoadError = /(?:ERR_MODULE_NOT_FOUND|Cannot find module|does not provide an export named|SyntaxError:)/i.test(combined);
      const hasBehavioralFailure = /(?:AssertionError|ERR_ASSERTION|\bexpected\b[\s\S]{0,60}\bactual\b|expect\s*\(|assert\.)/i.test(combined);
      const isLoadError = !res.ok && hasLoadError && !hasBehavioralFailure;
      (res.ok ? passedCommands : failedCommands).push(res.ok
        ? { command: cmd, durationMs: res.durationMs }
        : { command: cmd, status: res.status, durationMs: res.durationMs, failureKind: isLoadError ? 'module_load_error' : 'behavioral_assertion' });
    }
    const tautological = passedCommands.length > 0 && failedCommands.length === 0;
    const failureKinds = [...new Set(failedCommands.map((f) => f.failureKind).filter(Boolean))];
    const behavioralRedProven = failedCommands.some((f) => f.failureKind === 'behavioral_assertion');
    const loadErrorOnly = !tautological && failedCommands.length > 0 && !behavioralRedProven;
    const verdict = tautological ? 'TAUTOLOGICAL_ORACLE' : (loadErrorOnly ? 'LOAD_ERROR_RED' : 'RED_PROVEN');
    const repoOrigin = primaryWorktree(cwd) || cwd;
    recordEvent('oracle_check', {
      verdict: tautological ? 'tautological' : (loadErrorOnly ? 'load_error_red' : 'red_proven'),
      reasonCode: tautological ? 'tautological_oracle' : (loadErrorOnly ? 'load_error_red' : 'red_proven'),
      count: changedTests.length, repo: repoOrigin,
    }, { cwd: repoOrigin });
    return {
      ok: !tautological, skipped: false, tautological, behavioralRedProven, loadErrorOnly,
      verdict,
      testedFiles: changedTests, executedCommands: selectedCmds, failureKinds, passedCommands, failedCommands,
    };
  });
}

function collectDiffMutations(cwd, baseSha, headRef, maxMutants = 6) {
  const diffRes = runGit(cwd, ['diff', '--unified=0', '--no-ext-diff', baseSha, headRef]);
  if (diffRes.status !== 0 || !diffRes.stdout) return [];
  const byFile = new Map();
  let currentFile = null;
  let newLineNum = 0;

  for (const line of diffRes.stdout.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) currentFile = null;
    else if (line.startsWith('+++ b/')) {
      const c = line.slice(6).replace(/\\/g, '/');
      currentFile = c !== '/dev/null' && !isTestPath(c) && !UNCOUNTED(c) && !NON_SUBSTANTIVE_SCOPE.test(c) ? c : null;
    } else if (!currentFile) continue;
    else if (line.startsWith('@@ ')) newLineNum = Number.parseInt(/\+(\d+)/.exec(line)?.[1] || '0', 10);
    else if (line.startsWith('+') && !line.startsWith('+++')) {
      const code = line.slice(1);
      if (code.trim() && !NON_BEHAVIORAL_SRC.test(code)) {
        for (const op of MUTATION_OPS) {
          if (!op.pattern.test(code)) continue;
          const mutated = code.replace(op.pattern, op.replace);
          if (mutated !== code) {
            (byFile.get(currentFile) ?? byFile.set(currentFile, []).get(currentFile)).push({ file: currentFile, line: newLineNum, op: op.name, original: code, mutated });
            break;
          }
        }
      }
      newLineNum += 1;
    } else if (!line.startsWith('-') && !line.startsWith('\\')) newLineNum += 1;
  }

  const picked = [];
  const queues = [...byFile.values()];
  while (picked.length < maxMutants && queues.some((q) => q.length > 0)) {
    for (const q of queues) if (q.length > 0 && picked.length < maxMutants) picked.push(q.shift());
  }
  return picked;
}

export async function runMicroMutation({ cwd = process.cwd(), base, head = 'HEAD', verifyCommands = [], maxMutants = 6, timeout = 120_000, allowBroad = false } = {}) {
  const [baseSha, headSha] = [resolveCommit(cwd, base), resolveCommit(cwd, head)];
  if (!baseSha || !headSha) return skipMut('invalid_ref', false);
  const mutants = collectDiffMutations(cwd, baseSha, headSha, maxMutants);
  if (!mutants.length) return skipMut('no_mutatable_lines');
  const mutantFiles = [...new Set(mutants.map((m) => m.file))];
  let testCmds = selectRelevantCommands(verifyCommands, mutantFiles, { fallbackAll: true, allowBroad });
  if (!testCmds.length && !allowBroad) {
    const inc = discoverIncrementalVerifyCommands(cwd, baseSha, { files: mutantFiles });
    const narrowFromInc = (inc.commands || []).filter((c) => !isBroadVerifyCommand(c) && proveVerifyCommand(c).ok && isTestExecutionCommand(c));
    if (narrowFromInc.length) testCmds = narrowFromInc.slice(0, 2);
  }
  if (!testCmds.length) {
    const hadBroadOnly = (verifyCommands || []).some((c) => isBroadVerifyCommand(c) && isTestExecutionCommand(c));
    return skipMut(hadBroadOnly ? 'broad_suite_only' : 'no_test_verify_command');
  }
  const mutantTimeout = Math.min(timeout, 30_000);

  return withShadowWorktree(cwd, headSha, async (shadowDir) => {
    let killed = 0;
    const survivors = [];
    for (const mutant of mutants) {
      const targetPath = path.join(shadowDir, mutant.file);
      if (!fs.existsSync(targetPath)) continue;
      const originalFile = fs.readFileSync(targetPath, 'utf8');
      const lines = originalFile.split('\n');
      const idx = mutant.line - 1;
      if (idx < 0 || idx >= lines.length || lines[idx] !== mutant.original) continue;
      lines[idx] = mutant.mutated;
      let anyFailed = false;
      try {
        fs.writeFileSync(targetPath, lines.join('\n'));
        for (const cmd of testCmds) {
          if (!(await runVerifyCommand(cmd, { cwd: shadowDir, timeout: mutantTimeout, streamToStdout: false, checkDirty: false })).ok) {
            anyFailed = true;
            break;
          }
        }
      } finally { fs.writeFileSync(targetPath, originalFile); }
      if (anyFailed) killed += 1;
      else survivors.push({ file: mutant.file, line: mutant.line, op: mutant.op });
    }
    const total = killed + survivors.length;
    const scorePct = total > 0 ? Number(((killed / total) * 100).toFixed(1)) : null;
    const repoOrigin = primaryWorktree(cwd) || cwd;
    recordEvent('oracle_check', {
      verdict: total > 0 && killed === 0 ? 'weak_oracle' : 'mutation_tested',
      reasonCode: total > 0 && killed === 0 ? 'mutation_zero_kill' : 'mutation_tested',
      scorePct: scorePct ?? undefined, count: total, repo: repoOrigin,
    }, { cwd: repoOrigin });
    return { ok: true, skipped: false, total, killed, survived: survivors.length, scorePct, survivors };
  });
}

export function verifyInterfaceExports(cwd, task) {
  const entries = Array.isArray(task?.interface) ? task.interface : [];
  if (!entries.length) return { ok: true, checked: [], missing: [] };
  const checked = [];
  const missing = [];
  for (const spec of entries) {
    const hashIdx = spec.indexOf('#');
    const fileRel = (hashIdx === -1 ? spec : spec.slice(0, hashIdx)).trim();
    const symbol = (hashIdx === -1 ? '' : spec.slice(hashIdx + 1)).trim();
    const full = path.join(cwd, fileRel);
    checked.push(spec);
    if (!fs.existsSync(full)) {
      missing.push({ spec, file: fileRel, symbol, reason: 'file_missing' });
      continue;
    }
    if (!symbol) continue;
    let src = '';
    try { src = fs.readFileSync(full, 'utf8'); } catch {
      missing.push({ spec, file: fileRel, symbol, reason: 'unreadable' });
      continue;
    }
    const esc = symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const patterns = [
      new RegExp(`^\\s*export\\s+(?:default\\s+)?(?:declare\\s+)?(?:async\\s+)?(?:function\\*?\\s+|class\\s+|const\\s+|let\\s+|var\\s+|type\\s+|interface\\s+|enum\\s+)${esc}\\b`, 'm'),
      new RegExp(`export\\s*\\{[^}]*\\b${esc}\\b[^}]*\\}`, 'm'),
      new RegExp(`(?:module\\.exports|exports)\\.${esc}\\b`, 'm'),
      new RegExp(`^(?:async\\s+)?(?:def|class)\\s+${esc}\\b|^${esc}\\s*=`, 'm'),
      new RegExp(`^(?:func\\s+(?:\\([^)]+\\)\\s*)?|type\\s+|var\\s+|const\\s+)${esc}\\b`, 'm'),
      new RegExp(`^\\s*pub(?:\\([^)]+\\))?\\s+(?:async\\s+)?(?:fn|struct|enum|trait|type|const)\\s+${esc}\\b`, 'm'),
    ];
    if (!patterns.some((re) => re.test(src))) missing.push({ spec, file: fileRel, symbol, reason: 'symbol_not_exported' });
  }
  return { ok: missing.length === 0, checked, missing };
}
