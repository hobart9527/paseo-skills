#!/usr/bin/env node
// Unified CLI facade and deterministic driver for the SDD pipeline (ADR-0001..0012).
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseOptions, planOptions } from './lib/cli.mjs';
import {
  runGit, gitMaybe, listWorktreesMaybe, worktreeForBranch, primaryWorktree,
  gitDirOf, commonGitDir, repoTopLevel, resolveCommit, defaultBranchOf, diffNamesZ, porcelainRaw, commitFilesZ, detectWorktreeOverlaps,
} from './lib/git.mjs';
import { realOrResolved, existingAncestor, walkFiles, filterDirtyPorcelain } from './lib/paths.mjs';
import { loadHarnessConfig } from './lib/harness-config.mjs';

const HOME = path.dirname(fileURLToPath(import.meta.url));
const HOOKS_DIR = path.join(HOME, 'hooks', 'git');
const [command, ...rest] = process.argv.slice(2);

const USAGE_HELP = {
  plan: 'plan <change-dir> [--json] [--worker-cap N] [--idle-minutes N]',
  execute: 'execute <change-dir> [--mode auto|light|full] [--worker-cap N] [--max-steers N] [--strict-oracle] [--auto-final] [--dry-run] [--once] [--base main] [--json]',
  fanout: 'fanout <manifest.json> [--eval] [--dry-run] [--force] [--worker-cap N] [--max-steers N] [--strict-oracle] [--base main] [--cwd <dir>] [--json]',
  radar: 'radar [--base main] [--cwd <dir>] [--json]',
  merge: 'merge <change-dir> <task-id> [--timeout=ms] [--allow-attempt-over] [--allow-test-infra] [--strict-oracle]',
  status: 'status <change-dir> [--json]',
  cleanup: 'cleanup <change-dir> [--json] [--change <name>]',
  scenarios: 'scenarios <change-dir> [--json]',
  inspect: 'inspect <change-dir> [--json]',
  freeze: 'freeze <change-dir> [--json] [--explain] [--structural] [--light] [--skip-signer-check] [--strict]',
  profiles: 'profiles [--skill F] [--config F] [--root R] [--json]',
  preflight: 'preflight <repo> [--json] [--strict]',
  acceptance: 'acceptance run|check|sync <change-dir> [--evidence <file>] [--source <full-sha> --execute --timeout <ms>]',
  'prepare-author': 'prepare-author <change-dir> [--repo <path>] [--schema paseo-pipeline|paseo-tier2] [--scaffold] [--capability <cap>] [--hydrate] [--base main] [--json]',
  'prepare-integration': 'prepare-integration <change-dir> [--worktree-root <dir>] [--hydrate] [--replace-hooks] [--json]',
  'prepare-task': 'prepare-task <change-dir> <task-id> [--worktree-root <dir>] [--workspace-dir <dir>] [--hydrate] [--ensure-integration] [--new-attempt] [--allow-attempt-over] [--replace-hooks] [--json]',
  hydrate: 'hydrate [<dir>] [--json]',
  'record-review': 'record-review --mode r0|final|tier2|tier1 --verdict PASS|BLOCKED|INCOMPLETE|HUMAN_ACCEPT --reviewer <id> [--sha <ref>] [--change-dir <dir>] [--write-review-md] [--reason <text>] [--cwd <dir>] [--json]',
  'cp2-merge': 'cp2-merge <change-dir> [--base main] [--verify <cmd>]... [--timeout ms] [--skip-drift-verify] [--json]',
  'tier2-merge': 'tier2-merge <branch> [--base main] [--change-dir <dir>] [--verify <cmd>]... [--auto-verify] [--no-archive] [--cwd <dir>] [--timeout ms] [--skip-drift-verify] [--json]',
  'tier2-ship': 'tier2-ship [<base>] [--base <name>] [--branch <name>] [--change-dir <dir>] [--verify <cmd>]... [--auto-verify] [--strict-scope] [--no-red-proof] [--strict-oracle] [--mutate] [--no-mutate] [--auto-review] [--no-archive] [--cwd <dir>] [--timeout ms] [--skip-drift-verify] [--json]',
  'dispatch-slice': 'dispatch-slice <slug> --goal "<text>" --scope "<p1,p2>" [--role gongbu|gaogong|jiangzuo] [--base main] [--verify <cmd>]... [--allow-overlap] [--prepare-only] [--dry-run] [--worktree-root <dir>] [--cwd <dir>] [--json]',
  'land-slice': 'land-slice <branch> [--base main] [--verify <cmd>]... [--auto-verify] [--auto-review] [--cleanup] [--no-archive] [--timeout ms] [--cwd <dir>] [--json]',
  brief: 'brief <recon|author|revise|r0|final|tester|worker|reviewer|tier2|tier2-review> --change <name> --repo <path> [--task <id>] [--base <sha>] [--goal <text>] [--json]',
  'worker-check': 'worker-check <change-dir> <task-id> [--timeout ms] [--allow-test-infra] [--static-check <cmd>]',
  'tier2-verify': 'tier2-verify <base> [--change-dir <dir>] [--verify <cmd>]... [--auto-verify] [--working-tree] [--strict-scope] [--no-fail-fast] [--red-proof] [--no-red-proof] [--strict-oracle] [--mutate] [--no-mutate] [--auto-review] [--cwd <dir>] [--timeout ms] [--no-cache] [--json]',
  'oracle-check': 'oracle-check <base> [--head HEAD] [--verify <cmd>]... [--mutate] [--max-mutants N] [--strict] [--cwd <dir>] [--json]',
  'repo-map': 'repo-map [--cwd <dir>] [--write] [--json]',
  'escalate-tier2': 'escalate-tier2 [<slug>] [--into <worktree>] [--branch <name>] [--path <dir>] [--cwd <dir>] [--hydrate] [--json]',
  'risk-scan': 'risk-scan <base> [<head>] [--cwd <dir>] [--working-tree] [--files <p1,p2>] [--tracked-only] [--json] [--require-clean]',
  'install-hook': 'install-hook <worktree> [<worktree>...]',
  'role-spec': 'role-spec <role> [--cwd <dir>] [--config <file>] [--json]',
  report: 'report [--days N] [--json]',
};

if (!command || command === '--help' || command === '-h') {
  console.log('Usage: pipeline-run.mjs <subcommand> [options]\n\nSubcommands:');
  for (const line of Object.values(USAGE_HELP)) console.log(`  ${line}`);
  process.exit(0);
}
if ((rest.includes('--help') || rest.includes('-h')) && Object.hasOwn(USAGE_HELP, command)) {
  console.log(`Usage: pipeline-run.mjs ${USAGE_HELP[command]}`);
  process.exit(0);
}

const die = (msg, code = 2) => {
  console.error(`[pipeline-run] ${msg}`);
  process.exit(code);
};
const parseOrDie = (schema, argv = rest) => {
  try { return parseOptions(argv, schema); }
  catch (err) { die(err.message); }
};
const changeDirOf = (arg, { allowBranchOnly = false } = {}) => {
  const raw = arg || '.';
  const dir = path.resolve(raw);
  if (fs.existsSync(path.join(dir, 'tasks.md'))) return dir;
  const cwd = process.cwd();
  const root = repoTopLevel(cwd);
  if (root) {
    const changeName = path.basename(dir);
    const primary = primaryWorktree(root);
    const rel = relInside(root, dir);
    const candidates = [
      primary && !path.isAbsolute(raw) ? path.resolve(primary, raw) : null,
      primary && rel ? path.join(primary, rel) : null,
      (() => {
        const intWt = worktreeForBranch(root, `integration/${changeName}`);
        return intWt ? path.join(intWt, rel || path.join('openspec', 'changes', changeName)) : null;
      })(),
    ].filter(Boolean);
    for (const cand of candidates) {
      if (fs.existsSync(path.join(cand, 'tasks.md'))) return realOrResolved(cand);
    }
    if (allowBranchOnly && resolveCommit(root, `refs/heads/integration/${changeName}`)) {
      const targetRel = rel || path.join('openspec', 'changes', changeName);
      if (runGit(root, ['cat-file', '-e', `integration/${changeName}:${targetRel.split(path.sep).join('/')}/tasks.md`]).status === 0) {
        return dir;
      }
    }
  }
  die(`no tasks.md in ${dir}`, 3);
};
const emitOut = (json, payload, renderText) => {
  if (json) console.log(JSON.stringify(payload, null, 2));
  else renderText();
};
const forward = (scriptName, scriptArgs = rest, cwd = undefined) => {
  const r = spawnSync(process.execPath, [path.join(HOME, scriptName), ...scriptArgs], { stdio: 'inherit', ...(cwd ? { cwd } : {}) });
  process.exit(r.status ?? 1);
};
const runJsonSub = (scriptName, scriptArgs, cwd = undefined) => {
  const res = spawnSync(process.execPath, [path.join(HOME, scriptName), ...scriptArgs], { ...(cwd ? { cwd } : {}), encoding: 'utf8' });
  let data = null;
  try { data = JSON.parse(res.stdout); } catch {}
  return { status: res.status ?? 1, data, stdout: (res.stdout || '').trim(), stderr: (res.stderr || '').trim() };
};
const parseTimeout = (raw, fallback = '600000') => {
  const n = Number(raw ?? fallback);
  if (!Number.isSafeInteger(n) || n < 1) die('--timeout must be a positive integer');
  return n;
};
const relInside = (base, target) => {
  const rel = path.relative(base, target).split(path.sep).join('/');
  return !rel || rel.startsWith('..') || path.isAbsolute(rel) ? null : rel;
};
const warnHydration = (h) => {
  if (h?.attempted && !h.ok) console.error(`[pipeline-run] WARN hydration via ${h.tool} failed (exit=${h.status}): ${h.error || 'unknown error'}`);
};
const logHydration = (h) => {
  if (h) console.log(`hydration: attempted=${h.attempted}${h.tool ? ` tool=${h.tool} ok=${h.ok}` : ` reason=${h.skippedReason}`}`);
};
const shaOf = (cwd, ref) => runGit(cwd, ['rev-parse', ref]).stdout.trim();
const headBranchOf = (cwd) => runGit(cwd, ['symbolic-ref', '--short', '-q', 'HEAD']).stdout.trim();
const taskAttemptRefs = (cwd, change, taskId) => runGit(cwd, ['for-each-ref', '--format=%(refname:short)', `refs/heads/task/${change}/`]).stdout
  .split('\n').map((l) => l.trim()).filter((r) => r === `task/${change}/${taskId}` || r.startsWith(`task/${change}/${taskId}-a`))
  .sort((a, b) => Number(a.match(/-a(\d+)$/)?.[1] ?? 1) - Number(b.match(/-a(\d+)$/)?.[1] ?? 1));
const writeWorktreeTaskGuard = (wtPath, payload) => {
  const gDir = gitDirOf(wtPath);
  if (!gDir) return null;
  const guardPath = path.join(gDir, 'paseo-task-guard.json');
  fs.writeFileSync(guardPath, `${JSON.stringify({ version: 1, ...payload, updatedAt: Date.now() }, null, 2)}\n`, 'utf8');
  return guardPath;
};

const writeScaffold = (tplName, destPath, pairs) => {
  let text = fs.readFileSync(path.join(HOME, 'openspec-schema-tier2', 'templates', tplName), 'utf8');
  for (const [pat, rep] of pairs) text = text.replace(pat, rep);
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.writeFileSync(destPath, text);
};
const ensureBranchWorktree = (root, branch, worktreeRoot, dirName, errLabel) => {
  let wtPath = worktreeForBranch(root, branch);
  let created = false;
  if (!wtPath) {
    const wtRoot = worktreeRoot ? path.resolve(worktreeRoot) : path.join(primaryWorktree(root) || root, '.claude', 'worktrees');
    fs.mkdirSync(wtRoot, { recursive: true });
    wtPath = path.join(wtRoot, dirName);
    const addWt = runGit(root, ['worktree', 'add', wtPath, branch]);
    if (addWt.status !== 0) die(`cannot create ${errLabel} ${wtPath}: ${addWt.stderr.trim()}`, 1);
    created = true;
  }
  return { worktreePath: fs.realpathSync(wtPath), created };
};

function resolveDriftSignoff({ signoffCwd, root, relChangeDir, tipSha, tipRef, driftMarker, mode, findReviewSignoff, branchWt = null, branch = null }) {
  const lookup = (sha, refArg) => findReviewSignoff({ cwd: signoffCwd, changeDir: relChangeDir, sha, ref: refArg, mode })
    || (branchWt && branchWt !== root ? findReviewSignoff({ cwd: root, changeDir: relChangeDir, sha, ref: refArg || branch, mode }) : null);
  const tipSignoff = lookup(tipSha, tipRef);
  let validSha = ['PASS', 'HUMAN_ACCEPT'].includes(tipSignoff?.verdict) ? tipSha : null;
  if (!validSha && driftMarker?.signedPreSyncSha && runGit(root, ['merge-base', '--is-ancestor', driftMarker.signedPreSyncSha, tipSha]).status === 0) {
    if (['PASS', 'HUMAN_ACCEPT'].includes(lookup(driftMarker.signedPreSyncSha, driftMarker.signedPreSyncSha)?.verdict)) {
      validSha = driftMarker.signedPreSyncSha;
    }
  }
  return { tipSignoff, validSha };
}

function resolveWithExistingRealpath(targetPath) {
  const cur = existingAncestor(targetPath);
  const relTail = path.relative(cur, path.resolve(targetPath || '.'));
  const resolved = relTail && !relTail.startsWith('..') && !path.isAbsolute(relTail) ? path.join(realOrResolved(cur), relTail) : realOrResolved(targetPath || '.');
  return { resolved, existingDir: realOrResolved(cur) };
}

function hydrateWorktree(worktreePath, { allowSymlink = true } = {}) {
  const harnessCfg = loadHarnessConfig(worktreePath);
  const customHydrate = harnessCfg?.worktree?.hydrate;
  if (customHydrate) {
    const startedAt = Date.now();
    const res = spawnSync('/bin/bash', ['-c', customHydrate], { cwd: worktreePath, encoding: 'utf8', timeout: 120_000 });
    const ok = !res.error && res.status === 0;
    return {
      attempted: true, tool: 'harness-hydrate', ok, status: res.status ?? 1, durationMs: Date.now() - startedAt,
      ...(ok ? {} : { error: (res.error?.message || res.stderr || res.stdout || '').trim().slice(0, 240) }),
    };
  }
  if (!fs.existsSync(path.join(worktreePath, 'package.json'))) return { attempted: false, skippedReason: 'no-package-json' };
  if (fs.existsSync(path.join(worktreePath, 'node_modules'))) return { attempted: false, skippedReason: 'already-present' };
  const candidates = [
    ['pnpm-lock.yaml', 'pnpm', ['install', '--frozen-lockfile', '--prefer-offline']],
    ['package-lock.json', 'npm', ['ci', '--prefer-offline']],
    ['yarn.lock', 'yarn', ['install', '--frozen-lockfile']],
    ['bun.lock', 'bun', ['install', '--frozen-lockfile']],
    ['bun.lockb', 'bun', ['install', '--frozen-lockfile']],
  ];
  const lockMatch = candidates.find(([lock]) => fs.existsSync(path.join(worktreePath, lock)));
  if (allowSymlink && process.env.PIPELINE_HYDRATE_MODE !== 'install') {
    const primaryRaw = primaryWorktree(worktreePath);
    const primaryRoot = primaryRaw ? realOrResolved(primaryRaw) : null;
    const wtReal = realOrResolved(worktreePath);
    if (primaryRoot && primaryRoot !== wtReal) {
      const primaryNm = path.join(primaryRoot, 'node_modules');
      let nmReady = false;
      try { nmReady = fs.statSync(primaryNm).isDirectory(); } catch {}
      const files = lockMatch ? [lockMatch[0], 'package.json'] : ['package.json'];
      const match = nmReady && files.every((f) => {
        try { return fs.readFileSync(path.join(primaryRoot, f), 'utf8') === fs.readFileSync(path.join(wtReal, f), 'utf8'); } catch { return false; }
      });
      if (match) {
        const startedAt = Date.now();
        try {
          fs.symlinkSync(primaryNm, path.join(wtReal, 'node_modules'), 'dir');
          const gitCommon = commonGitDir(wtReal);
          let excludedInGitInfo = false;
          if (gitCommon) {
            const exFile = path.join(gitCommon, 'info', 'exclude');
            try {
              let raw = '';
              try { raw = fs.readFileSync(exFile, 'utf8'); } catch {}
              if (!/^node_modules\r?$/m.test(raw)) {
                fs.mkdirSync(path.dirname(exFile), { recursive: true });
                fs.writeFileSync(exFile, `${raw}${raw && !raw.endsWith('\n') ? '\n' : ''}node_modules\n`, 'utf8');
              }
              excludedInGitInfo = true;
            } catch {}
          }
          return { attempted: true, tool: 'symlink', ok: true, durationMs: Date.now() - startedAt, excludedInGitInfo };
        } catch {}
      }
    }
  }
  if (!lockMatch) return { attempted: false, skippedReason: 'no-lockfile' };
  const [, tool, toolArgs] = lockMatch;
  const startedAt = Date.now();
  const res = spawnSync(tool, toolArgs, { cwd: worktreePath, encoding: 'utf8', timeout: 120_000 });
  const ok = !res.error && res.status === 0;
  return { attempted: true, tool, ok, status: res.status ?? 1, durationMs: Date.now() - startedAt, ...(ok ? {} : { error: (res.error?.message || res.stderr || res.stdout || '').trim().slice(0, 240) }) };
}

function installHooks(targets, replaceHooks, { quiet = false } = {}) {
  let failed = false;
  const errors = [];
  const reportErr = (msg) => {
    if (quiet) errors.push(msg);
    else console.error(msg);
    failed = true;
  };
  for (const target of targets) {
    const failTarget = (msg) => (quiet ? { ok: false, error: msg, code: 3 } : die(msg, 3));
    if (!fs.existsSync(target)) return failTarget(`no worktree at ${target}`);
    if (runGit(target, ['rev-parse', '--is-inside-work-tree']).status !== 0) return failTarget(`not a git worktree: ${target}`);
    const displaced = [];
    const current = gitMaybe(target, ['config', '--get', 'core.hooksPath']) || '';
    if (current && path.resolve(target, current) !== path.resolve(HOOKS_DIR)) displaced.push(`core.hooksPath=${current}`);
    const cDir = gitMaybe(target, ['rev-parse', '--git-common-dir']);
    if (cDir) {
      const dir = path.resolve(target, cDir, 'hooks');
      for (const name of (fs.existsSync(dir) ? fs.readdirSync(dir) : []).sort()) {
        if (name.endsWith('.sample')) continue;
        const file = path.join(dir, name);
        try {
          const st = fs.statSync(file);
          if (st.isFile() && (st.mode & 0o111)) displaced.push(file);
        } catch {}
      }
    }
    if (displaced.length && !replaceHooks) {
      reportErr(`${displaced.map((i) => `displaced: ${i}`).join('\n')}\n[pipeline-run] ${target} already has hooks this install would displace: ${displaced.join(', ')}; re-run with --replace-hooks after confirming replacing them is intended`);
      continue;
    }
    let targetFailed = false;
    for (const [gitArgs, label] of [[['config', 'extensions.worktreeConfig', 'true'], 'enable worktreeConfig'], [['config', '--worktree', 'core.hooksPath', HOOKS_DIR], 'set core.hooksPath']]) {
      const r = runGit(target, gitArgs);
      if (r.status !== 0) {
        reportErr(`[pipeline-run] cannot ${label} in ${target}: ${r.stderr.trim()}`);
        targetFailed = true;
        break;
      }
    }
    if (!targetFailed && !quiet) {
      for (const i of displaced) console.log(`replaced: ${i}`);
      console.log(`hook installed: ${target}`);
    }
  }
  return { ok: !failed, error: errors.join('\n') };
}

const ensureBranch = (root, branch, base = 'HEAD') => {
  const mk = runGit(root, ['branch', branch, base]);
  if (mk.status !== 0) die(`cannot create branch ${branch}: ${mk.stderr.trim()}`, 1);
};

const applyHooksAndHydrate = (wtPath, { replaceHooks, hydrate, hookErrPrefix = 'install-hook failed' }) => {
  const hookRes = installHooks([wtPath], replaceHooks, { quiet: true });
  if (!hookRes.ok) die(`${hookErrPrefix}:\n${hookRes.error}`, hookRes.code ?? 1);
  const hydration = hydrate ? hydrateWorktree(wtPath) : null;
  warnHydration(hydration);
  return hydration;
};

function ensureIntegrationCheckout({ dir, root, worktreeRoot = null, hydrate = false, replaceHooks = false }) {
  const change = path.basename(dir);
  const branch = `integration/${change}`;
  const createdBranch = !resolveCommit(root, `refs/heads/${branch}`);
  if (createdBranch) ensureBranch(root, branch, 'HEAD');
  const { worktreePath, created: createdWorktree } = ensureBranchWorktree(root, branch, worktreeRoot, `integration-${change}`, 'integration worktree');
  const hydration = applyHooksAndHydrate(worktreePath, { replaceHooks, hydrate, hookErrPrefix: `install-hook failed on ${worktreePath}` });
  return { ok: true, change, branch, worktree: worktreePath, createdBranch, createdWorktree, ...(hydration ? { hydration } : {}) };
}

function hookWarnings(change, cwd = undefined) {
  return listWorktreesMaybe(cwd).flatMap((tree) => {
    if (!tree.branch || (tree.branch !== `integration/${change}` && !tree.branch.startsWith(`task/${change}/`))) return [];
    const val = gitMaybe(cwd, ['-C', tree.path, 'config', '--get', 'core.hooksPath']) || '';
    return val && path.resolve(val) === path.resolve(HOOKS_DIR) ? []
      : [`WARN ${tree.branch} (${tree.path}) has no author hook: run \`node ${path.join(HOME, 'pipeline-run.mjs')} install-hook ${tree.path}\`, or its worker commits will exit 31`];
  });
}

function detectMergedChangeName(targetBaseWt, baseShaBefore, mergedSha, explicitChangeName = null) {
  if (explicitChangeName) return explicitChangeName;
  const changed = diffNamesZ(targetBaseWt, [`${baseShaBefore}..${mergedSha}`]);
  const names = new Set();
  for (const rel of changed) {
    const m = rel.replace(/\\/g, '/').match(/^openspec\/changes\/([^/]+)\//);
    if (m && m[1] !== 'archive') names.add(m[1]);
  }
  return names.size === 1 ? [...names][0] : null;
}

/**
 * SDD Living-Spec auto-archive (ADR-0013): folds a merged OpenSpec change back into openspec/specs/
 * and archives openspec/changes/<name> right after fast-forward landing on <base>.
 */
function tryArchiveOpenSpecChange(targetBaseWt, changeName, { skipArchive = false } = {}) {
  if (skipArchive || !changeName) return { attempted: false, skippedReason: skipArchive ? 'opt-out' : 'no-change' };
  const changeDir = path.join(targetBaseWt, 'openspec', 'changes', changeName);
  if (!fs.existsSync(changeDir)) return { attempted: false, skippedReason: 'not-present', change: changeName };
  const hasSpecs = fs.existsSync(path.join(changeDir, 'specs'));
  const args = ['archive', changeName, '-y', ...(hasSpecs ? [] : ['--skip-specs'])];
  const res = spawnSync('openspec', args, { cwd: targetBaseWt, encoding: 'utf8', timeout: 60_000 });
  if (res.error || res.status !== 0) {
    return {
      attempted: true, ok: false, change: changeName,
      error: (res.error?.message || res.stderr || res.stdout || `exit ${res.status}`).trim().slice(0, 240),
    };
  }
  const dirty = porcelainRaw(targetBaseWt).trim();
  if (!dirty) return { attempted: true, ok: true, change: changeName, committed: false };
  const addRes = runGit(targetBaseWt, ['add', 'openspec']);
  if (addRes.status !== 0) return { attempted: true, ok: false, change: changeName, error: `git add openspec failed: ${addRes.stderr.trim()}` };
  const commitRes = runGit(targetBaseWt, ['commit', '-m', `chore(openspec): archive ${changeName}`]);
  if (commitRes.status !== 0) return { attempted: true, ok: false, change: changeName, error: `git commit archive failed: ${commitRes.stderr.trim()}` };
  return { attempted: true, ok: true, change: changeName, committed: true, archiveSha: shaOf(targetBaseWt, 'HEAD') };
}

function resolveTargetBaseWt({ root, baseBranch, commandName }) {
  const curBranch = runGit(root, ['symbolic-ref', '--short', 'HEAD']).stdout.trim();
  const baseWtRaw = worktreeForBranch(root, baseBranch);
  const raw = baseWtRaw || (curBranch === baseBranch ? root : null);
  const target = raw ? realOrResolved(raw) : null;
  if (!target) die(`checkout ${baseBranch} in a clean worktree before ${commandName}`, 3);
  if (filterDirtyPorcelain(porcelainRaw(target)).realDirtyLines.length > 0) die(`${baseBranch} worktree ${target} has uncommitted changes; aborting merge`, 3);
  return target;
}

function readDriftMarker(markerPath) {
  if (!markerPath || !fs.existsSync(markerPath)) return null;
  const raw = fs.readFileSync(markerPath, 'utf8').trim();
  if (!raw) return {};
  try {
    const obj = JSON.parse(raw);
    return obj && typeof obj === 'object' ? obj : { baseSha: raw };
  } catch {
    return { baseSha: raw };
  }
}

async function runVerifiedFastForwardMerge({
  eventName, tier, branch, baseBranch, branchWt, targetBaseWt, baseShaBefore, pendingDriftMarker, driftMarker,
  skipDriftVerify, timeout, json, resolveVerifyCommands, buildMarkerPayload, onDriftVerified,
  emptyVerifyMessage, missingWtMessage, dirtyWtMessage, conflictHint = 'resolve manually and re-run Verify',
}) {
  const { recordEvent } = await import('./lib/telemetry.mjs');
  const failMerge = (verdict, reasonCode, msg, code = 3) => {
    recordEvent(eventName, { tier, ok: false, verdict, reasonCode });
    die(msg, code);
  };
  const drifted = runGit(targetBaseWt, ['merge-base', '--is-ancestor', baseShaBefore, branch]).status !== 0;
  let driftedSynced = Boolean(driftMarker);
  let driftVerified = false;
  const driftVerifyResults = [];
  if (drifted) {
    if (!branchWt) die(`${baseBranch} advanced past ${branch} base and ${branch} has no checked-out worktree to sync`, 3);
    if (filterDirtyPorcelain(porcelainRaw(branchWt)).realDirtyLines.length > 0) die(`branch worktree ${branchWt} is dirty`, 3);
    if (runGit(branchWt, ['merge', '--no-ff', '--no-edit', baseBranch]).status !== 0) {
      runGit(branchWt, ['merge', '--abort']);
      failMerge('conflict', 'merge_conflict', `${baseBranch} drifted and conflicts with ${branch}; ${conflictHint}`, 10);
    }
    driftedSynced = true;
    if (pendingDriftMarker) fs.writeFileSync(pendingDriftMarker, `${JSON.stringify(buildMarkerPayload())}\n`);
  }
  if (driftedSynced) {
    if (skipDriftVerify) {
      if (pendingDriftMarker && fs.existsSync(pendingDriftMarker)) fs.unlinkSync(pendingDriftMarker);
    } else {
      if (!branchWt) failMerge('missing_wt', 'missing_wt', missingWtMessage);
      if (filterDirtyPorcelain(porcelainRaw(branchWt)).realDirtyLines.length > 0) failMerge('dirty_wt', 'dirty_wt', dirtyWtMessage);
      const [{ proveVerifyCommand }, { runVerifyCommand }] = await Promise.all([import('./lib/verify-policy.mjs'), import('./lib/verify-runner.mjs')]);
      const cmds = resolveVerifyCommands();
      const unprovable = cmds.map((c) => ({ c, ...proveVerifyCommand(c) })).filter((r) => !r.ok);
      if (!cmds.length || unprovable.length) {
        failMerge('drift_unverified', 'verify_unprovable', `synced ${baseBranch} drift into ${branch}, but refusing to fast-forward ${baseBranch} unverified (${!cmds.length ? emptyVerifyMessage : `unprovable Verify command(s): ${unprovable.map((u) => u.c).join(', ')}`}); run Verify in ${branchWt} or re-run with --verify "<cmd>"`, 20);
      }
      for (const cmd of cmds) {
        const res = await runVerifyCommand(cmd, { cwd: branchWt, timeout, streamToStdout: !json });
        driftVerifyResults.push({ command: cmd, ok: res.ok, status: res.status, durationMs: res.durationMs });
        if (!res.ok) failMerge('drift_verify_failed', 'verify_failed', `synced ${baseBranch} drift into ${branch}, but post-sync Verify failed (command=${cmd}, status=${res.status}); ${baseBranch} was NOT updated — fix in ${branchWt} before merging`, 20);
      }
      onDriftVerified?.(shaOf(branchWt, 'HEAD'));
      if (pendingDriftMarker && fs.existsSync(pendingDriftMarker)) fs.unlinkSync(pendingDriftMarker);
      driftVerified = true;
    }
  }
  const ff = runGit(targetBaseWt, ['merge', '--ff-only', branch]);
  if (ff.status !== 0) failMerge('ff_failed', 'ff_failed', `fast-forward merge into ${baseBranch} failed: ${ff.stderr}`, 1);
  const mergedSha = shaOf(targetBaseWt, 'HEAD');
  recordEvent(eventName, { tier, ok: true, verdict: driftedSynced ? 'drift_synced' : 'clean', count: driftVerifyResults.length });
  return { rollbackSha: baseShaBefore, mergedSha, driftedSynced, driftVerified, driftVerifyResults };
}

function migrateDirtyPrimary(primaryRoot, _wtPath, hydrate) {
  const baseHead = runGit(primaryRoot, ['rev-parse', 'HEAD']);
  if (baseHead.status !== 0) die(`cannot resolve HEAD in ${primaryRoot}: ${baseHead.stderr}`);
  const baseSha = baseHead.stdout.trim();
  const statusRes = runGit(primaryRoot, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (statusRes.status !== 0) die(`git status failed: ${statusRes.stderr}`);
  const parts = (statusRes.stdout || '').split('\0').filter(Boolean);
  const migratedSet = new Set();
  const deletedSet = new Set();
  const untrackedFiles = [];
  let hasTrackedChanges = false;
  for (let i = 0; i < parts.length; i += 1) {
    const code = parts[i].slice(0, 2);
    const filePath = parts[i].slice(3);
    if (code === '??') {
      migratedSet.add(filePath);
      untrackedFiles.push(filePath);
      continue;
    }
    hasTrackedChanges = true;
    if (code[0] === 'R' || code[0] === 'C') {
      const from = parts[++i];
      if (code[0] === 'R' && from) deletedSet.add(from);
    }
    let exists = false;
    try {
      fs.lstatSync(path.join(primaryRoot, filePath));
      exists = true;
    } catch {}
    if (exists) {
      migratedSet.add(filePath);
      deletedSet.delete(filePath);
    } else {
      deletedSet.add(filePath);
      migratedSet.delete(filePath);
    }
  }
  const [migratedFiles, deletedFiles] = [[...migratedSet].sort(), [...deletedSet].sort()];
  return {
    baseSha, migratedFiles, deletedFiles,
    commit: (targetWt) => {
      for (const rel of migratedFiles) {
        const [src, dst] = [path.join(primaryRoot, rel), path.join(targetWt, rel)];
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        const st = fs.lstatSync(src);
        if (st.isSymbolicLink()) {
          const t = fs.readlinkSync(src);
          try { fs.unlinkSync(dst); } catch {}
          fs.symlinkSync(t, dst);
          if (fs.readlinkSync(dst) !== t) die(`symlink verification failed for ${rel}`, 1);
        } else {
          fs.copyFileSync(src, dst);
          fs.chmodSync(dst, st.mode & 0o777);
          if (fs.lstatSync(dst).size !== st.size) die(`size verification failed for ${rel}`, 1);
        }
      }
      for (const rel of deletedFiles) {
        const dst = path.join(targetWt, rel);
        fs.rmSync(dst, { force: true });
        let still = true;
        try { fs.lstatSync(dst); } catch { still = false; }
        if (still) die(`deletion verification failed for ${rel}`, 1);
      }
      for (const rel of untrackedFiles) {
        const src = path.join(primaryRoot, rel);
        fs.rmSync(src, { force: true });
        for (let dir = path.dirname(src); dir.startsWith(`${primaryRoot}${path.sep}`); dir = path.dirname(dir)) {
          try {
            if (fs.readdirSync(dir).length) break;
            fs.rmdirSync(dir);
          } catch {
            break;
          }
        }
      }
      if (hasTrackedChanges) {
        const reset = runGit(primaryRoot, ['reset', '--hard', '-q', 'HEAD']);
        if (reset.status !== 0) die(`git reset --hard HEAD failed in primary ${primaryRoot}: ${reset.stderr}`, 1);
      }
      const primaryCheck = runGit(primaryRoot, ['status', '--porcelain=v1']);
      if (primaryCheck.status !== 0 || primaryCheck.stdout.trim() !== '') die(`primary checkout ${primaryRoot} is not clean after migration`, 1);
      return hydrate ? hydrateWorktree(targetWt) : null;
    },
  };
}

const FORWARD_SCRIPTS = {
  brief: 'brief.mjs', 'worker-check': 'worker-check.mjs', 'tier2-verify': 'tier2-verify.mjs',
  freeze: 'freeze-check.mjs', profiles: 'profiles-check.mjs', preflight: 'preflight.mjs',
  scenarios: 'scenarios.mjs', 'risk-scan': 'risk-scan.mjs',
};

if (command === 'acceptance') {
  const [sub, ...subRest] = rest;
  if (sub === 'sync') forward('acceptance-sync.mjs', subRest);
  if (sub === 'run' || sub === 'check') {
    const forwarded = [...rest];
    let changeIdx = -1;
    let evidenceIdx = -1;
    for (let i = 1; i < forwarded.length; i += 1) {
      const tok = forwarded[i];
      if (tok === '--evidence' || tok === '--source' || tok === '--timeout') {
        if (tok === '--evidence' && i + 1 < forwarded.length) evidenceIdx = i + 1;
        i += 1;
      } else if (!tok.startsWith('--') && changeIdx === -1) changeIdx = i;
    }
    if (changeIdx !== -1) {
      const targetArg = forwarded[changeIdx];
      const absTarget = fs.existsSync(targetArg) ? fs.realpathSync(path.resolve(targetArg)) : path.resolve(targetArg);
      const repoRoot = repoTopLevel(fs.existsSync(absTarget) ? absTarget : process.cwd());
      const changeName = path.basename(absTarget);
      const intBranch = `integration/${changeName}`;
      const relChange = (repoRoot && relInside(repoRoot, absTarget)) || `openspec/changes/${changeName}`;
      const intWtRaw = repoRoot && headBranchOf(repoRoot) !== intBranch ? worktreeForBranch(repoRoot, intBranch) : null;
      const intWt = intWtRaw ? fs.realpathSync(intWtRaw) : null;
      if (intWt && intWt !== repoRoot && fs.existsSync(path.join(intWt, relChange, 'acceptance.md'))) {
        forwarded[changeIdx] = path.join(intWt, relChange);
        if (evidenceIdx !== -1) forwarded[evidenceIdx] = path.resolve(forwarded[evidenceIdx]);
        forward('acceptance-run.mjs', forwarded, intWt);
      }
    }
  }
  forward('acceptance-run.mjs');
} else if (Object.hasOwn(FORWARD_SCRIPTS, command)) {
  forward(FORWARD_SCRIPTS[command]);
} else if (command === 'inspect') {
  const parsed = parseOrDie({ json: 'boolean' });
  if (parsed.positional.length !== 1) die('inspect needs <change-dir>');
  const dir = path.resolve(parsed.positional[0]);
  const [ns, sc, hs] = [runJsonSub('namespace.mjs', [dir, '--json']), runJsonSub('scenarios.mjs', [dir, '--json']), runJsonSub('r0-hotspots.mjs', [dir])];
  const ok = ns.status === 0 && sc.status === 0 && hs.status === 0;
  emitOut(parsed.options.json, {
    change: dir, ok,
    namespace: { exit: ns.status, ...(ns.data ?? { error: ns.stderr }) },
    scenarios: { exit: sc.status, ...(sc.data ?? { error: sc.stderr }) },
    hotspots: { exit: hs.status, ...(hs.data ?? { error: hs.stderr }) },
  }, () => {
    console.log(`[inspect] ${dir} (ok=${ok})`);
    console.log(`- namespace: exit=${ns.status} prefixes=${ns.data?.scenarios?.length ?? 0}`);
    console.log(`- scenarios: exit=${sc.status} declared=${sc.data?.scenarios?.length ?? 0} undeclaredClaims=${sc.data?.undeclaredClaims?.length ?? 0}`);
    console.log(`- hotspots: exit=${hs.status} tasks=${hs.data?.tasks?.length ?? 0} requirements=${hs.data?.requirements?.length ?? 0}`);
    for (const sub of [ns, sc, hs]) if (sub.status !== 0 && sub.stderr) console.error(sub.stderr);
  });
  process.exit(ok ? 0 : 1);
} else if (command === 'report') {
  const parsed = parseOrDie({ days: 'value', json: 'boolean' });
  if (parsed.positional.length > 0) die('report takes no positional arguments');
  const days = parsed.options.days ? Number(parsed.options.days) : 7;
  if (!Number.isFinite(days) || days <= 0) die('--days must be a positive number');
  const { summarizeTelemetry } = await import('./lib/telemetry.mjs');
  const s = summarizeTelemetry({ days });
  emitOut(parsed.options.json, s, () => {
    const lines = [
      `[report] window=${s.windowDays}d events=${s.totalEvents} file=${s.file}`,
      `- tool_guard: rewrite=${s.hookActions.rewrite} deny=${s.hookActions.deny} advise=${s.hookActions.advise}`,
      `- tier2_verify: total=${s.verify.total} pass=${s.verify.pass} review_required=${s.verify.reviewRequired} fail=${s.verify.fail} unprovable=${s.verify.unprovableRejections}${s.verify.p50Ms !== null ? ` latency(p50=${(s.verify.p50Ms / 1000).toFixed(1)}s, p90=${(s.verify.p90Ms / 1000).toFixed(1)}s, max=${(s.verify.maxMs / 1000).toFixed(1)}s)` : ''}`,
      `- worker_check: total=${s.workerCheck.total} pass=${s.workerCheck.pass} fail=${s.workerCheck.fail}`,
      `- tier_stop blocks: total=${s.stopBlocks.total}`,
    ];
    if (s.tierWrite.ask || s.tierWrite.deny) lines.push(`- tier_write: ask=${s.tierWrite.ask} deny=${s.tierWrite.deny}`);
    if (s.freezeCheck.total) lines.push(`- freeze_check: total=${s.freezeCheck.total} pipeline=${s.freezeCheck.pipeline} handoff=${s.freezeCheck.handoff} failed=${s.freezeCheck.failed}`);
    if (s.mergeTask.total) lines.push(`- merge_task: total=${s.mergeTask.total} pass=${s.mergeTask.pass} fail=${s.mergeTask.fail}`);
    if (s.cp2Merge.total) lines.push(`- cp2_merge: total=${s.cp2Merge.total} pass=${s.cp2Merge.pass} fail=${s.cp2Merge.fail} drift_synced=${s.cp2Merge.driftSynced}`);
    if (s.reviews.total) lines.push(`- reviews: total=${s.reviews.total} pass=${s.reviews.pass} blocked=${s.reviews.blocked} incomplete=${s.reviews.incomplete} human_accept=${s.reviews.humanAccept}`);
    if (s.fanout?.evals || s.fanout?.runs) lines.push(`- fanout: evals=${s.fanout.evals} (parallel=${s.fanout.parallelRecommended}, serial=${s.fanout.serialRecommended}) runs=${s.fanout.runs} (pass=${s.fanout.passed}, fail=${s.fanout.failed})`);
    if (s.execute?.runs) lines.push(`- execute: runs=${s.execute.runs} (pass=${s.execute.passed}, fail=${s.execute.failed})${s.execute.p50Ms !== null ? ` p50=${(s.execute.p50Ms / 1000).toFixed(1)}s` : ''}${s.execute.avgSpeedupX !== null ? ` avg_speedup=${s.execute.avgSpeedupX}x` : ''}`);
    if (s.slices?.dispatched || s.slices?.prepared || s.slices?.landed || s.slices?.landFailed) {
      lines.push(`- slices: dispatched=${s.slices.dispatched} prepared=${s.slices.prepared} landed=${s.slices.landed} failed=${s.slices.landFailed}${s.slices.landP50Ms !== null ? ` land_p50=${(s.slices.landP50Ms / 1000).toFixed(1)}s` : ''}`);
    }
    if (s.worktreeOverlap?.overlapsDetected) lines.push(`- worktree_overlap: detected=${s.worktreeOverlap.overlapsDetected}`);
    const ns = s.northStar || {};
    const nsItems = [['tier2_pass', ns.tier2PassRate], ['worker_pass', ns.workerFirstPassRate], ['merge_pass', ns.mergePassRate], ['tier3_handoff', ns.tier3HandoffRate]].filter(([, v]) => v !== null).map(([k, v]) => `${k}=${v}%`);
    if (nsItems.length) lines.push(`- north_star: ${nsItems.join(', ')}`);
    if (s.pruneCandidates?.length) lines.push(`- prune_candidates (${s.windowDays}d 0-hit): ${s.pruneCandidates.join(', ')}`);
    if (s.topReasonCodes.length) lines.push(`- top reasons: ${s.topReasonCodes.slice(0, 8).map((r) => `${r.code}=${r.count}`).join(', ')}`);
    for (const l of lines) console.log(l);
  });
} else if (command === 'hydrate') {
  const parsed = parseOrDie({ json: 'boolean' });
  if (parsed.positional.length > 1) die('hydrate accepts at most one <dir>');
  const targetDir = path.resolve(parsed.positional[0] || process.cwd());
  if (!fs.existsSync(targetDir)) die(`missing directory: ${targetDir}`, 3);
  const rootDir = repoTopLevel(targetDir) || targetDir;
  const h = hydrateWorktree(rootDir);
  emitOut(parsed.options.json, { dir: rootDir, ...h }, () => {
    console.log(`[hydrate] ${rootDir}: attempted=${h.attempted}${h.tool ? ` tool=${h.tool} ok=${h.ok}` : ` reason=${h.skippedReason}`}`);
    if (h.attempted && !h.ok && h.error) console.error(h.error);
  });
  process.exit(h.attempted && !h.ok ? 1 : 0);
} else if (command === 'record-review') {
  const parsed = parseOrDie({ mode: 'value', verdict: 'value', reviewer: 'value', sha: 'value', 'change-dir': 'value', 'write-review-md': 'boolean', reason: 'value', cwd: 'value', json: 'boolean' });
  if (parsed.positional.length > 0) die('record-review takes options only (--mode --verdict --reviewer ...)');
  const { recordReview } = await import('./lib/review-record.mjs');
  try {
    const out = recordReview({
      cwd: parsed.options.cwd || process.cwd(), mode: parsed.options.mode, verdict: parsed.options.verdict,
      reviewer: parsed.options.reviewer, sha: parsed.options.sha || 'HEAD', changeDir: parsed.options['change-dir'] || null,
      writeReviewMd: Boolean(parsed.options['write-review-md']), reason: parsed.options.reason || '',
    });
    emitOut(parsed.options.json, out, () => {
      console.log(`[record-review] ${out.line} (${out.targets.join(', ')})`);
      if (out.budgetExhausted && out.verdict === 'BLOCKED') {
        console.log(`[record-review] ${out.mode.toUpperCase()} 1+1 review budget exhausted (${out.blockedRounds} BLOCKED rounds); escalate verbatim to human for --verdict HUMAN_ACCEPT or Terminate (see templates/approvals.md).`);
      }
    });
  } catch (err) { die(err.message, 2); }
} else if (command === 'plan') {
  const parsed = parseOrDie(planOptions);
  if (parsed.positional.length !== 1) die('plan needs <change-dir>');
  const dir = changeDirOf(parsed.positional[0], { allowBranchOnly: true });
  const root = repoTopLevel(fs.existsSync(dir) ? dir : process.cwd()) || process.cwd();
  for (const w of hookWarnings(path.basename(dir), root)) console.error(`[pipeline-run] ${w}`);
  const planArgs = [...rest];
  const idx = planArgs.indexOf(parsed.positional[0]);
  if (idx !== -1 && fs.existsSync(dir)) planArgs[idx] = dir;
  forward('next-actions.mjs', planArgs, root);
} else if (command === 'install-hook') {
  const parsed = parseOrDie({ 'replace-hooks': 'boolean' });
  const targets = parsed.positional.length ? parsed.positional.map((i) => path.resolve(i)) : [process.cwd()];
  process.exit(installHooks(targets, Boolean(parsed.options['replace-hooks'])).ok ? 0 : 1);
} else if (command === 'merge') {
  const parsed = parseOrDie({ timeout: 'value', 'allow-attempt-over': 'boolean', 'allow-test-infra': 'boolean', 'strict-oracle': 'boolean' });
  if (parsed.positional.length !== 2) die('merge needs <change-dir> <task-id>');
  const dir = changeDirOf(parsed.positional[0]);
  const taskId = parsed.positional[1];
  const mergeOpts = [
    ...(parsed.options.timeout !== undefined ? [`--timeout=${parsed.options.timeout}`] : []),
    ...(parsed.options['allow-attempt-over'] ? ['--allow-attempt-over'] : []),
    ...(parsed.options['allow-test-infra'] ? ['--allow-test-infra'] : []),
    ...(parsed.options['strict-oracle'] ? ['--strict-oracle'] : []),
  ];
  const change = path.basename(dir);
  const root = repoTopLevel(dir) || repoTopLevel(process.cwd()) || process.cwd();
  const intWt = worktreeForBranch(root, `integration/${change}`);
  const mergeCwd = intWt ? fs.realpathSync(intWt) : root;
  const branch = taskAttemptRefs(mergeCwd, change, taskId).at(-1);
  if (!branch) die(`no branch for ${taskId} under task/${change}/`, 3);
  forward('merge-task.mjs', [branch, taskId, ...mergeOpts], mergeCwd);
} else if (command === 'cleanup') {
  const { runCleanup } = await import('./lib/cleanup.mjs');
  process.exit(runCleanup(rest));
} else if (command === 'prepare-author') {
  const parsed = parseOrDie({ repo: 'value', schema: 'value', scaffold: 'boolean', capability: 'value', hydrate: 'boolean', base: 'value', json: 'boolean' });
  if (parsed.positional.length !== 1) die('prepare-author needs <change-dir>');
  const schema = parsed.options.schema || 'paseo-pipeline';
  if (!['paseo-pipeline', 'paseo-tier2'].includes(schema)) die(`prepare-author --schema must be paseo-pipeline or paseo-tier2, got "${schema}"`);
  const dir = path.resolve(parsed.positional[0]);
  const change = path.basename(dir);
  const root = repoTopLevel(parsed.options.repo ? path.resolve(parsed.options.repo) : existingAncestor(dir));
  if (!root) die('prepare-author must run inside a git repository', 3);

  fs.mkdirSync(dir, { recursive: true });
  const openspecYaml = path.join(dir, '.openspec.yaml');
  if (!fs.existsSync(openspecYaml)) fs.writeFileSync(openspecYaml, `schema: ${schema}\ncreated: ${new Date().toISOString().slice(0, 10)}\n`);

  const head = shaOf(root, 'HEAD');
  const branch = headBranchOf(root) || 'DETACHED';
  const dirtyCount = porcelainRaw(root).split('\n').filter(Boolean).length;
  const baseCandidate = parsed.options.base || defaultBranchOf(root) || null;
  const revCounts = (l, r) => {
    const res = runGit(root, ['rev-list', '--left-right', '--count', `${l}...${r}`]);
    if (res.status !== 0) return null;
    const [behind, ahead] = res.stdout.trim().split(/\s+/).map((n) => Number.parseInt(n, 10));
    return Number.isInteger(behind) && Number.isInteger(ahead) ? { behind, ahead } : null;
  };
  const drift = {
    base: baseCandidate,
    headVsBase: baseCandidate ? revCounts(baseCandidate, 'HEAD') : null,
    originVsBase: baseCandidate && resolveCommit(root, `refs/remotes/origin/${baseCandidate}`) ? revCounts(baseCandidate, `origin/${baseCandidate}`) : null,
  };
  const hydration = parsed.options.hydrate ? hydrateWorktree(root) : null;
  warnHydration(hydration);
  let repoMapPath = null;
  try {
    const { generateRepoMap } = await import('./lib/code-context.mjs');
    const rm = generateRepoMap(root);
    if (rm?.markdown) {
      const targetMap = path.join(root, 'openspec', 'repo-map.md');
      fs.mkdirSync(path.dirname(targetMap), { recursive: true });
      fs.writeFileSync(targetMap, rm.markdown, 'utf8');
      repoMapPath = targetMap;
    }
  } catch {}
  const [preflightRes, namespaceRes] = [runJsonSub('preflight.mjs', [root, '--json'], root), runJsonSub('namespace.mjs', [dir, '--json'], root)];
  const proposalText = fs.existsSync(path.join(dir, 'proposal.md')) ? fs.readFileSync(path.join(dir, 'proposal.md'), 'utf8') : '';
  const sectionCount = (h, pat) => (proposalText.split(h)[1]?.split(/^##\s+/m)[0]?.match(pat) || []).length;
  const ruleCount = sectionCount(/^##\s+What Changes\s*$/m, /^\s*[-*]\s+R\d+\b/gm);
  const specsDir = path.join(dir, 'specs');
  const specFiles = walkFiles(specsDir, { match: (name) => name === 'spec.md' });
  const capabilityCount = Math.max(
    sectionCount(/^##\s+Capabilities\s*$/m, /^\s*[-*]\s+`/gm),
    new Set(specFiles.filter((f) => f !== 'spec.md').map((f) => f.split('/')[0])).size,
  );
  const { findStaleChanges, scanScenarios } = await import('./lib/spec-scan.mjs');
  const stale = findStaleChanges(root, change);
  const splitReasons = [...(ruleCount > 10 ? [`rules=${ruleCount}>10`] : []), ...(capabilityCount > 2 ? [`capabilities=${capabilityCount}>2`] : [])];
  const splitRecommended = splitReasons.length > 0;
  const driftLine = [
    drift.headVsBase && `HEAD vs ${drift.base}: ahead=${drift.headVsBase.ahead}, behind=${drift.headVsBase.behind}`,
    drift.originVsBase && `${drift.base} vs origin/${drift.base}: local_only=${drift.originVsBase.behind}, origin_ahead=${drift.originVsBase.ahead}`,
  ].filter(Boolean).join('; ') || 'none';
  const preflightSummary = preflightRes.data ? `ok=${preflightRes.status === 0} findings=${preflightRes.data.findings?.length ?? 0}` : `exit=${preflightRes.status}`;
  const nsSummary = namespaceRes.data?.scenarios?.length ? namespaceRes.data.scenarios.slice(0, 12).map((s) => `SCEN-${s.prefix}(next=${s.next})`).join(', ') : 'none';

  const scaffolded = [];
  let suggestedScenarios = [];
  const capSlug = String(parsed.options.capability || change).trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'core';
  if (parsed.options.scaffold && schema === 'paseo-tier2') {
    const aw = capSlug.split('-').map((w) => w.replace(/[^a-z]/g, '')).filter(Boolean);
    let prefix = aw.length >= 3 ? aw.slice(0, 4).map((w) => w[0]).join('').toUpperCase()
      : aw.length === 2 ? `${aw[0].slice(0, 2)}${aw[1].slice(0, 2)}`.toUpperCase() : (aw[0] || capSlug.replace(/[^a-z]/g, '') || 'CAP').slice(0, 4).toUpperCase();
    if (prefix.length < 2) prefix = `${prefix}X`.slice(0, 3);
    const existingPrefix = (namespaceRes.data?.scenarios || []).find((i) => i.prefix === prefix);
    const nsNext = existingPrefix ? Math.max(1, Number(existingPrefix.next) || (Number(existingPrefix.max) + 1)) : 1;
    let localMax = 0;
    const scanPrefixText = (text) => {
      for (const found of scanScenarios(text)) {
        const m = /^SCEN-(.*)-(\d+)$/.exec(found.id);
        if (m && m[1] === prefix) localMax = Math.max(localMax, Number.parseInt(m[2], 10));
      }
      for (const m of String(text || '').matchAll(/\bSCEN-([A-Z0-9-]+)-(\d+)\b/g)) if (m[1] === prefix) localMax = Math.max(localMax, Number.parseInt(m[2], 10));
    };
    for (const rel of specFiles) try { scanPrefixText(fs.readFileSync(path.join(specsDir, rel), 'utf8')); } catch {}
    try { if (fs.existsSync(path.join(dir, 'tasks.md'))) scanPrefixText(fs.readFileSync(path.join(dir, 'tasks.md'), 'utf8')); } catch {}
    const startNum = Math.max(nsNext, localMax + 1);
    const [scen01, scen02] = [startNum, startNum + 1].map((n) => `SCEN-${prefix}-${String(n).padStart(2, '0')}`);
    suggestedScenarios = [scen01, scen02];
    const specTarget = path.join(specsDir, capSlug, 'spec.md');
    if (!fs.existsSync(specTarget) && (parsed.options.capability || !specFiles.length)) {
      writeScaffold('spec.md', specTarget, [[/SCEN-<CAP>-01/g, scen01], [/SCEN-<CAP>-02/g, scen02]]);
      scaffolded.push(path.relative(dir, specTarget).split(path.sep).join('/'));
    }
    const tasksTarget = path.join(dir, 'tasks.md');
    if (!fs.existsSync(tasksTarget)) {
      writeScaffold('tasks.md', tasksTarget, [[/SCEN-CAP-01/g, scen01], [/SCEN-CAP-02/g, scen02]]);
      scaffolded.push('tasks.md');
    }
  }

  const stage0Block = [
    '<!-- STAGE0:START -->',
    `- Generated: ${new Date().toISOString()} | Change: \`${change}\` | Branch: \`${branch}\` | HEAD: \`${head.slice(0, 12)}\` | Dirty: ${dirtyCount}`,
    `- Drift: ${driftLine}`,
    `- Preflight: ${preflightSummary}${hydration ? ` | Hydration: ${hydration.ok ? 'ok' : hydration.skippedReason || `exit=${hydration.status}`}` : ''}`,
    `- Namespace prefixes: ${nsSummary}`,
    `- Entropy check: rules=${ruleCount}/10, capabilities=${capabilityCount}/2 (${splitRecommended ? `SPLIT_RECOMMENDED: ${splitReasons.join(', ')}` : 'ok'})`,
    ...(stale.count > 0 ? [`- Workspace changes: ${stale.count} other unarchived directory(s)${stale.advisory ? ' (ARCHIVE_RECOMMENDED)' : ''}`] : []),
    '<!-- STAGE0:END -->',
  ].join('\n');

  const factsPath = path.join(dir, 'baseline-facts.md');
  let preservedBody = ['## Verified Code Facts (Stage 1 — chanpin)', '', '<!-- Append objective path:line facts, real shapes/constraints, and capability gaps only. Keep total file <= 15KB. -->', '', '## Affected Existing Tests', '', '## Capability Gaps & Open Decisions'].join('\n');
  if (fs.existsSync(factsPath)) {
    const existing = fs.readFileSync(factsPath, 'utf8');
    const endMarker = '<!-- STAGE0:END -->';
    const endIdx = existing.indexOf(endMarker);
    const tail = endIdx !== -1 ? existing.slice(endIdx + endMarker.length).trim() : existing.replace(/^#\s+Baseline Facts\s*\r?\n+/i, '').trim();
    if (tail) preservedBody = tail;
  }
  fs.writeFileSync(factsPath, `# Baseline Facts\n\n${stage0Block}\n\n${preservedBody}\n`);

  const nextCommands = schema === 'paseo-tier2' ? [
    `openspec validate ${change} --strict`,
    `node "$PIPELINE_HOME"/pipeline-run.mjs tier2-verify ${baseCandidate || 'main'} --change-dir openspec/changes/${change}`,
    `node "$PIPELINE_HOME"/pipeline-run.mjs brief tier2 --change ${change} --repo . --task T-01`,
  ] : [];
  const payload = {
    change, changeDir: dir, schema, repo: root, head, branch, dirtyCount, drift, ...(hydration ? { hydration } : {}),
    preflight: { exit: preflightRes.status, ...(preflightRes.data ? { findings: preflightRes.data.findings?.length ?? 0 } : {}) },
    namespace: { exit: namespaceRes.status, prefixes: namespaceRes.data?.scenarios?.length ?? 0 },
    baselineFactsPath: factsPath,
    ...(repoMapPath ? { repoMapPath } : {}),
    ...(scaffolded.length ? { scaffolded } : {}), ...(suggestedScenarios.length ? { suggestedScenarios } : {}),
    ...(nextCommands.length ? { nextCommands } : {}),
    splitRecommended, splitReasons, staleChanges: stale.names, ...(stale.advisory ? { staleAdvisory: stale.advisory } : {}),
    ...(schema === 'paseo-pipeline' && !branch.startsWith('author/') ? { worktreeNote: 'If dispatching hanlin in a separate branch-off worktree, pass/sync baseline-facts.md and remove untracked Stage 0 seeds from the default branch before CP-1 --ff-only merge.' } : {}),
  };
  emitOut(parsed.options.json, payload, () => {
    console.log(`[prepare-author] ${change} (${schema}) @ ${head.slice(0, 7)} (${branch}, dirty=${dirtyCount})`);
    console.log(`- baseline-facts: ${factsPath}`);
    if (scaffolded.length) console.log(`- scaffolded: ${scaffolded.join(', ')} (suggested: ${suggestedScenarios.join(', ')})`);
    console.log(`- drift: ${driftLine}\n- preflight: ${preflightSummary} | namespace prefixes: ${nsSummary}`);
    if (stale.advisory) console.log(`ADVISE ${stale.advisory}`);
    if (splitRecommended) console.log(`SPLIT_RECOMMENDED: ${splitReasons.join(', ')}`);
    if (nextCommands.length) {
      console.log('Next commands:');
      for (const l of nextCommands) console.log(`  ${l}`);
    }
    if (payload.worktreeNote) console.log(`- note: ${payload.worktreeNote}`);
  });
} else if (command === 'prepare-integration') {
  const parsed = parseOrDie({ 'worktree-root': 'value', hydrate: 'boolean', 'replace-hooks': 'boolean', json: 'boolean' });
  if (parsed.positional.length !== 1) die('prepare-integration needs <change-dir>');
  const dir = changeDirOf(parsed.positional[0]);
  const root = repoTopLevel(dir);
  if (!root) die('prepare-integration must run inside a git repository', 3);
  const out = ensureIntegrationCheckout({ dir, root, worktreeRoot: parsed.options['worktree-root'] || null, hydrate: Boolean(parsed.options.hydrate), replaceHooks: Boolean(parsed.options['replace-hooks']) });
  emitOut(parsed.options.json, out, () => {
    console.log(`prepared integration: branch=${out.branch} worktree=${out.worktree}`);
    logHydration(out.hydration);
  });
} else if (command === 'prepare-task') {
  const parsed = parseOrDie({ 'worktree-root': 'value', 'workspace-dir': 'value', hydrate: 'boolean', 'ensure-integration': 'boolean', json: 'boolean', 'replace-hooks': 'boolean', 'new-attempt': 'boolean', 'allow-attempt-over': 'boolean' });
  if (parsed.positional.length !== 2) die('prepare-task needs <change-dir> <task-id>');
  const [dir, taskId] = [changeDirOf(parsed.positional[0]), parsed.positional[1]];
  const change = path.basename(dir);
  const [{ parseTasks, isTestPath }, { readTasksMarkdown }, { recommendedWorkerRole }] = await Promise.all([
    import('./lib/tasks.mjs'), import('./lib/tasks-source.mjs'), import('./lib/roles.mjs'),
  ]);
  const task = parseTasks(readTasksMarkdown(dir, change).markdown).tasks.find((i) => i.id === taskId);
  if (!task) die(`unknown task ${taskId} in ${dir}`, 3);
  const root = repoTopLevel(dir);
  if (!root) die('prepare-task must run inside a git repository', 3);
  if (parsed.options['ensure-integration']) ensureIntegrationCheckout({ dir, root, worktreeRoot: parsed.options['worktree-root'] || null, hydrate: Boolean(parsed.options.hydrate), replaceHooks: Boolean(parsed.options['replace-hooks']) });

  const integrationRef = `integration/${change}`;
  const baseBranch = resolveCommit(root, `refs/heads/${integrationRef}`) ? integrationRef : 'HEAD';
  const refs = taskAttemptRefs(root, change, taskId);
  let branch = refs.at(-1) ?? `task/${change}/${taskId}`;
  if (parsed.options['new-attempt'] && refs.length > 0) {
    const nextAttempt = Math.max(...refs.map((r) => Number(r.match(/-a(\d+)$/)?.[1] ?? 1))) + 1;
    if (nextAttempt > 3 && !parsed.options['allow-attempt-over']) die(`${taskId} attempt -a${nextAttempt} exceeds retry cap 3; record human approval and pass --allow-attempt-over`, 37);
    branch = `task/${change}/${taskId}-a${nextAttempt}`;
    ensureBranch(root, branch, baseBranch);
  } else if (!refs.length) ensureBranch(root, branch, baseBranch);

  let worktreePath;
  if (parsed.options['workspace-dir']) {
    worktreePath = path.resolve(parsed.options['workspace-dir']);
    if (!fs.existsSync(worktreePath)) die(`no workspace directory at ${worktreePath}`, 3);
    if (runGit(worktreePath, ['rev-parse', '--is-inside-work-tree']).status !== 0) die(`workspace is not a git worktree: ${worktreePath}`, 3);
    if (commonGitDir(worktreePath) !== commonGitDir(root)) die(`workspace ${worktreePath} belongs to a different git repository`, 2);
    worktreePath = fs.realpathSync(worktreePath);
    const cur = headBranchOf(worktreePath);
    if (cur !== branch) {
      if (filterDirtyPorcelain(porcelainRaw(worktreePath)).realDirtyLines.length > 0) die(`workspace ${worktreePath} has uncommitted changes on ${cur || 'HEAD'}`, 3);
      const sw = runGit(worktreePath, ['checkout', branch]);
      if (sw.status !== 0) die(`cannot attach ${worktreePath} to ${branch}: ${sw.stderr.trim()}`, 1);
    }
  } else {
    worktreePath = ensureBranchWorktree(root, branch, parsed.options['worktree-root'] || null, `task-${change}-${taskId}${branch.match(/-a\d+$/)?.[0] ?? ''}`, 'worktree').worktreePath;
  }

  const hydration = applyHooksAndHydrate(worktreePath, { replaceHooks: Boolean(parsed.options['replace-hooks']), hydrate: Boolean(parsed.options.hydrate) });
  const commits = runGit(worktreePath, ['log', '--format=%H%x00%(trailers:key=Pipeline-Role,valueonly)', '--no-merges', `${baseBranch}..${branch}`]);
  const immutableSet = new Set();
  let hasCeshi = false;
  if (commits.status === 0) {
    for (const line of commits.stdout.split(/\r?\n/).filter(Boolean)) {
      const [sha, cRole] = line.split('\0');
      if (String(cRole || '').trim().toLowerCase() === 'ceshi') {
        hasCeshi = true;
        for (const f of commitFilesZ(worktreePath, sha) || []) immutableSet.add(f.replace(/\\/g, '/'));
      }
    }
  }
  const briefKind = task.review === 'strict' && !hasCeshi ? 'tester' : 'worker';
  const role = briefKind === 'tester' ? 'ceshi' : recommendedWorkerRole(task);
  const testScopes = task.scope.filter(isTestPath);
  const guardScopes = briefKind === 'tester' && testScopes.length ? testScopes : task.scope;
  const guardPath = writeWorktreeTaskGuard(worktreePath, {
    change, taskId, role, readOnly: false,
    scopes: guardScopes,
    immutablePaths: briefKind === 'tester' ? [] : [...immutableSet].sort(),
  });
  const briefRes = runJsonSub('brief.mjs', [briefKind, '--change', change, '--repo', root, '--task', taskId, '--json'], root);
  if (briefRes.status !== 0) die(`brief failed:\n${briefRes.stderr}${briefRes.stdout}`, briefRes.status);
  const titleFull = `[Pipeline] ${role} ${branch.slice(`task/${change}/`.length)} ${change}`;
  const out = {
    change, task: taskId, branch, base: baseBranch, worktree: worktreePath, role, briefKind,
    title: titleFull.length <= 60 ? titleFull : `[Pipeline] ${role} ${branch.slice(`task/${change}/`.length)}`,
    labels: { 'pipeline.change': change }, prompt: briefRes.data.prompt,
    ...(guardPath ? { guardPath } : {}), ...(hydration ? { hydration } : {}),
  };
  emitOut(parsed.options.json, out, () => {
    console.log(`prepared ${taskId}: branch=${branch} worktree=${worktreePath} role=${role} briefKind=${briefKind}`);
    logHydration(hydration);
    console.log(`title="${out.title}" label=pipeline.change=${change}`);
  });
} else if (command === 'cp2-merge') {
  const parsed = parseOrDie({ base: 'value', verify: 'repeat', timeout: 'value', 'skip-drift-verify': 'boolean', 'no-archive': 'boolean', json: 'boolean' });
  if (parsed.positional.length !== 1) die('cp2-merge needs <change-dir>');
  const timeout = parseTimeout(parsed.options.timeout);
  const { resolved: dir, existingDir } = resolveWithExistingRealpath(parsed.positional[0]);
  const root = repoTopLevel(existingDir);
  if (!root) die('not a git repository', 3);
  const primaryRoot = primaryWorktree(root) || root;
  const relChangeDir = relInside(root, dir);
  if (!relChangeDir) die(`change directory ${dir} is outside repository ${root}`, 3);

  const change = path.basename(dir);
  const baseBranch = parsed.options.base || 'main';
  const integrationBranch = `integration/${change}`;
  if (!resolveCommit(root, `refs/heads/${integrationBranch}`)) die(`missing branch ${integrationBranch}`, 3);
  const intWorktree = worktreeForBranch(root, integrationBranch);
  const targetBaseWt = resolveTargetBaseWt({ root: primaryRoot, baseBranch, commandName: 'cp2-merge' });
  const intDirty = intWorktree ? filterDirtyPorcelain(porcelainRaw(intWorktree)).realDirtyLines : [];
  if (intDirty.length > 0) {
    die(`working tree is not clean (${intDirty.length} entries); commit/stash integration work first`, 3);
  }
  const baseShaBefore = shaOf(targetBaseWt, baseBranch);
  const integrationTip = shaOf(targetBaseWt, integrationBranch);

  const [{ parseTasks }, { parseAcceptanceTable }, { findReviewSignoff }, { recordEvent }] = await Promise.all([
    import('./lib/tasks.mjs'), import('./lib/acceptance.mjs'), import('./lib/review-record.mjs'), import('./lib/telemetry.mjs'),
  ]);
  const failCp2 = (verdict, reasonCode, msg) => {
    recordEvent('cp2_merge', { tier: '3', ok: false, verdict, reasonCode });
    die(msg, 3);
  };
  let intTasksMd = null;
  if (intWorktree && fs.existsSync(path.join(intWorktree, relChangeDir, 'tasks.md'))) {
    intTasksMd = fs.readFileSync(path.join(intWorktree, relChangeDir, 'tasks.md'), 'utf8');
  } else {
    const show = runGit(root, ['show', `${integrationBranch}:${relChangeDir}/tasks.md`]);
    if (show.status === 0) intTasksMd = show.stdout;
  }
  if (!intTasksMd) failCp2('incomplete_tasks', 'missing_tasks', `missing tasks.md on ${integrationBranch}; cannot merge unverified change`);
  const parsedInt = parseTasks(intTasksMd);
  const incomplete = parsedInt.tasks.filter((t) => !t.checked || !t.done);
  if (parsedInt.errors.length || !parsedInt.tasks.length || incomplete.length) {
    const detail = !parsedInt.tasks.length ? 'no tasks found' : parsedInt.errors.length ? `${parsedInt.errors.length} tasks.md error(s)` : `incomplete tasks: ${incomplete.map((t) => t.id).join(', ')}`;
    failCp2('incomplete_tasks', 'incomplete_tasks', `refusing cp2-merge: ${integrationBranch} has ${detail} (every task must be checked Done before CP-2)`);
  }

  const gitCommon = commonGitDir(root);
  const pendingDriftMarker = gitCommon ? path.join(gitCommon, `paseo-cp2-pending-${change.replace(/[^A-Za-z0-9._-]/g, '_')}`) : null;
  const driftMarker = readDriftMarker(pendingDriftMarker);
  const { tipSignoff, validSha: signedPreSyncSha } = resolveDriftSignoff({
    signoffCwd: intWorktree || root, root, relChangeDir, tipSha: integrationTip,
    tipRef: intWorktree ? null : integrationBranch, driftMarker, mode: 'final', findReviewSignoff,
  });
  if (tipSignoff?.verdict === 'BLOCKED') failCp2('final_blocked', 'final_blocked', `FINAL review is BLOCKED on ${integrationBranch} (${integrationTip.slice(0, 7)})`);
  if (!signedPreSyncSha) failCp2('missing_final_signoff', 'missing_final_signoff', `refusing cp2-merge: missing valid FINAL signoff (PASS or HUMAN_ACCEPT) for ${integrationBranch} @ ${integrationTip.slice(0, 7)}`);

  const mergeOut = await runVerifiedFastForwardMerge({
    eventName: 'cp2_merge', tier: '3', branch: integrationBranch, baseBranch, branchWt: intWorktree, targetBaseWt,
    baseShaBefore, pendingDriftMarker, driftMarker, skipDriftVerify: Boolean(parsed.options['skip-drift-verify']), timeout, json: parsed.options.json,
    buildMarkerPayload: () => ({ baseSha: baseShaBefore, signedPreSyncSha: driftMarker?.signedPreSyncSha || signedPreSyncSha || integrationTip }),
    resolveVerifyCommands: () => {
      const cmds = [...(parsed.options.verify ?? [])];
      const intChangeDir = intWorktree ? path.join(intWorktree, 'openspec', 'changes', change) : null;
      if (!cmds.length && intChangeDir && fs.existsSync(path.join(intChangeDir, 'acceptance.md'))) {
        for (const row of parseAcceptanceTable(fs.readFileSync(path.join(intChangeDir, 'acceptance.md'), 'utf8')).rows) {
          if (/^yes$/i.test(row.required) && row.verify && !cmds.includes(row.verify)) cmds.push(row.verify);
        }
      }
      if (!cmds.length && intChangeDir && fs.existsSync(path.join(intChangeDir, 'tasks.md'))) {
        for (const t of parseTasks(fs.readFileSync(path.join(intChangeDir, 'tasks.md'), 'utf8')).tasks) {
          const v = String(t.verify || '').replace(/^`(.+)`$/, '$1').trim();
          if (v && !cmds.includes(v)) cmds.push(v);
        }
      }
      return cmds;
    },
    emptyVerifyMessage: 'no Verify commands found in --verify, acceptance.md, or tasks.md',
    missingWtMessage: `pending post-drift Verify requires a checked-out worktree for ${integrationBranch}; check it out, verify, and retry cp2-merge`,
    dirtyWtMessage: `integration worktree ${intWorktree} is dirty; commit or clean changes before retrying cp2-merge`,
    conflictHint: `resolve manually in ${intWorktree} and re-run Verify`,
  });
  const archive = tryArchiveOpenSpecChange(targetBaseWt, change, { skipArchive: Boolean(parsed.options['no-archive']) });
  emitOut(parsed.options.json, { change, base: baseBranch, ...mergeOut, archive }, () => {
    console.log(`cp2-merge ok: ${integrationBranch} -> ${baseBranch} @ ${mergeOut.mergedSha.slice(0, 7)} (rollback=${baseShaBefore.slice(0, 7)}${mergeOut.driftedSynced ? `, synced main drift & verified (${mergeOut.driftVerifyResults.length} cmd)` : ''}${archive.attempted ? `, archive=${archive.ok ? 'ok' : 'warn'}` : ''})`);
  });
} else if (command === 'status') {
  const parsed = parseOrDie({ json: 'boolean' });
  if (parsed.positional.length > 1) die('status accepts one <change-dir>');
  const dir = changeDirOf(parsed.positional[0], { allowBranchOnly: true });
  const change = path.basename(dir);
  const root = repoTopLevel(fs.existsSync(dir) ? dir : process.cwd()) || process.cwd();
  const [{ parseTasks }, { readTasksMarkdown, doneVerification }] = await Promise.all([import('./lib/tasks.mjs'), import('./lib/tasks-source.mjs')]);
  let markdown;
  let tasksSource;
  try { ({ markdown, source: tasksSource } = readTasksMarkdown(dir, change)); } catch (err) { die(`cannot read tasks.md: ${err.message}`, 3); }
  const { tasks, errors } = parseTasks(markdown);
  if (!tasks.length) errors.push({ code: 'EMPTY_TASKS', message: 'tasks.md parsed to zero tasks' });
  if (errors.length) die(`invalid tasks.md (${tasksSource}):\n${errors.map((e) => `${e.code}${e.task ? ` ${e.task}` : ''}: ${e.message}`).join('\n')}`, 3);
  const done = tasks.filter((t) => t.done);
  const headSha = resolveCommit(root, `refs/heads/integration/${change}`);
  const attention = doneVerification(change, tasks, fs.existsSync(dir) ? dir : root, headSha);
  emitOut(parsed.options.json, {
    change, integrationHead: headSha, tasksSource,
    done: done.map((t) => t.id), open: tasks.filter((t) => !t.done).map((t) => t.id), attention,
  }, () => {
    console.log(`${change}${headSha ? ` @ ${headSha.slice(0, 7)}` : ''} (tasks: ${tasksSource})`);
    console.log(`done ${done.length}/${tasks.length}: ${done.map((t) => t.id).join(', ') || 'none'}`);
    for (const t of tasks.filter((i) => !i.done)) console.log(`OPEN ${t.id}: ${t.title}`);
    for (const i of attention) console.log(`ATTENTION ${i.task}: ${i.kind} — ${i.reason}`);
  });
} else if (command === 'escalate-tier2') {
  const parsed = parseOrDie({ into: 'value', branch: 'value', path: 'value', cwd: 'value', hydrate: 'boolean', json: 'boolean' });
  const { repoContext } = await import('./lib/tier-gate.mjs');
  const cwd = path.resolve(parsed.options.cwd || process.cwd());
  let [primaryRoot, wtPath, slug, branch, isInto] = [null, null, null, null, Boolean(parsed.options.into)];
  if (isInto) {
    if (parsed.options.branch || parsed.options.path) die('--into cannot be combined with --branch or --path');
    if (parsed.positional.length > 1) die('Usage: pipeline-run.mjs escalate-tier2 [<slug>] --into <existing-worktree> [--cwd <dir>] [--hydrate] [--json]');
    const wtCandidate = path.resolve(cwd, parsed.options.into);
    if (!fs.existsSync(wtCandidate)) die(`target worktree does not exist: ${wtCandidate}`);
    const wtCtx = repoContext(wtCandidate);
    if (!wtCtx) die(`not a git repository: ${wtCandidate}`);
    if (wtCtx.isPrimary) die(`--into target must be a linked worktree, got primary checkout (${wtCtx.root})`);
    if (filterDirtyPorcelain(porcelainRaw(wtCtx.root)).realDirtyLines.length > 0) die(`target linked worktree ${wtCtx.root} must be clean before pulling primary changes`, 3);
    const rawPrimary = primaryWorktree(wtCtx.root);
    if (!rawPrimary) die(`cannot locate primary checkout for ${wtCtx.root}`);
    [primaryRoot, wtPath, slug, branch] = [fs.realpathSync(rawPrimary), wtCtx.root, parsed.positional[0] || wtCtx.branch || path.basename(wtCtx.root), wtCtx.branch || null];
  } else {
    [slug] = parsed.positional;
    if (!slug || parsed.positional.length > 1 || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(slug)) {
      die('Usage: pipeline-run.mjs escalate-tier2 <slug> [--branch <name>] [--path <dir>] [--cwd <dir>] [--hydrate] [--json]');
    }
    const ctx = repoContext(cwd);
    if (!ctx) die(`not a git repository: ${cwd}`);
    if (!ctx.isPrimary) die(`already in linked worktree (${ctx.root})`);
    primaryRoot = ctx.root;
    branch = parsed.options.branch || `feat/${slug}`;
    if (resolveCommit(ctx.root, `refs/heads/${branch}`)) die(`branch already exists: ${branch}`);
    wtPath = path.resolve(parsed.options.path || path.join(path.dirname(ctx.root), `${path.basename(ctx.root)}-wt-${slug}`));
    if (fs.existsSync(wtPath)) die(`worktree path already exists: ${wtPath}`);
  }
  const mig = migrateDirtyPrimary(primaryRoot, wtPath, Boolean(parsed.options.hydrate));
  if (isInto) {
    const wtHeadRes = runGit(wtPath, ['rev-parse', 'HEAD']);
    if (wtHeadRes.status !== 0) die(`cannot resolve HEAD in ${wtPath}: ${wtHeadRes.stderr}`);
    const wtHead = wtHeadRes.stdout.trim();
    if (wtHead !== mig.baseSha) {
      const wtChanged = new Set(diffNamesZ(wtPath, [`${mig.baseSha}..${wtHead}`]));
      const conflicts = [...mig.migratedFiles, ...mig.deletedFiles].filter((r) => wtChanged.has(r));
      if (conflicts.length) die(`refusing --into migration: target worktree ${branch || wtPath} already modified overlapping file(s): ${conflicts.join(', ')}`);
    }
  } else {
    const wtAdd = runGit(primaryRoot, ['worktree', 'add', '-q', '-b', branch, wtPath, 'HEAD']);
    if (wtAdd.status !== 0) die(`git worktree add failed: ${wtAdd.stderr || wtAdd.stdout}`, 1);
    wtPath = fs.realpathSync(wtPath);
  }
  const hydrated = mig.commit(wtPath);
  const result = { ok: true, ...(isInto ? { mode: 'into' } : {}), slug, branch, worktree: wtPath, primary: primaryRoot, baseSha: mig.baseSha, migratedFiles: mig.migratedFiles, deletedFiles: mig.deletedFiles, hydrated };
  emitOut(parsed.options.json, result, () => console.log(
    `escalate-tier2${isInto ? ' --into' : ''} ok: ${isInto ? `${branch || wtPath} <- ${primaryRoot}` : `${branch} -> ${result.worktree}`} (base=${mig.baseSha.slice(0, 7)}, migrated=${mig.migratedFiles.length}, deleted=${mig.deletedFiles.length})`,
  ));
} else if (command === 'tier2-merge') {
  const parsed = parseOrDie({ base: 'value', 'change-dir': 'value', verify: 'repeat', 'auto-verify': 'boolean', 'no-archive': 'boolean', cwd: 'value', timeout: 'value', 'skip-drift-verify': 'boolean', json: 'boolean' });
  if (parsed.positional.length !== 1) die('tier2-merge needs <branch>');
  const branch = parsed.positional[0];
  const timeout = parseTimeout(parsed.options.timeout);
  const cwd = path.resolve(parsed.options.cwd || process.cwd());
  const root = repoTopLevel(cwd);
  if (!root) die(`not a git repository: ${cwd}`, 3);
  const baseBranch = parsed.options.base || 'main';
  if (branch === baseBranch) die(`branch and --base cannot both be ${baseBranch}`);
  if (!resolveCommit(root, `refs/heads/${branch}`)) die(`missing branch ${branch}`, 3);
  const branchWtRaw = worktreeForBranch(root, branch);
  const branchWt = branchWtRaw ? fs.realpathSync(branchWtRaw) : null;
  if (branchWt && filterDirtyPorcelain(porcelainRaw(branchWt)).realDirtyLines.length > 0) die(`branch worktree ${branchWt} has uncommitted changes; commit/clean and re-run tier2-verify`, 3);
  const targetBaseWt = resolveTargetBaseWt({ root, baseBranch, commandName: 'tier2-merge' });
  const branchTip = shaOf(root, branch);
  const baseShaBefore = shaOf(targetBaseWt, baseBranch);
  const checkCwd = branchWt || root;
  const absChange = parsed.options['change-dir'] ? path.resolve(checkCwd, parsed.options['change-dir']) : null;
  const relChangeDir = absChange ? relInside(checkCwd, absChange) : null;
  if (absChange && !relChangeDir) die(`change directory ${absChange} is outside repository ${checkCwd}`, 3);
  const changeName = absChange ? path.basename(absChange) : null;

  const [{ findReviewSignoff, isSignoffOnlyDescendant }, { scanRepo }, { recordEvent }, { discoverPackageVerifyCommands }] = await Promise.all([
    import('./lib/review-record.mjs'), import('./lib/risk-scan.mjs'), import('./lib/telemetry.mjs'), import('./lib/verify-runner.mjs'),
  ]);
  const failT2 = (verdict, reasonCode, msg) => {
    recordEvent('tier2_merge', { tier: '2', ok: false, verdict, reasonCode, repo: root }, { cwd: root });
    die(msg, 3);
  };
  const gitCommon = commonGitDir(root);
  const pendingDriftMarker = gitCommon ? path.join(gitCommon, `paseo-tier2-pending-${branch.replace(/[^A-Za-z0-9._-]/g, '_')}`) : null;
  const driftMarker = readDriftMarker(pendingDriftMarker);
  const branchGitDir = branchWt ? gitDirOf(branchWt) : null;
  const rFile = branchGitDir ? path.join(branchGitDir, 'paseo-tier2-verify.json') : null;
  let receipt = null;
  if (rFile && fs.existsSync(rFile)) try { receipt = JSON.parse(fs.readFileSync(rFile, 'utf8')); } catch {}
  const shaOk = (saved, sha) => Boolean(saved && saved.allVerifyPassed === true && saved.tip && (saved.tip === sha || isSignoffOnlyDescendant(checkCwd, saved.tip, sha, changeName)));
  let validVerifyReceipt = shaOk(receipt, branchTip);
  let verifiedPreSyncSha = validVerifyReceipt ? receipt.tip : null;
  if (!validVerifyReceipt && driftMarker?.verifiedPreSyncSha && runGit(root, ['merge-base', '--is-ancestor', driftMarker.verifiedPreSyncSha, branchTip]).status === 0 && shaOk(receipt, driftMarker.verifiedPreSyncSha)) {
    validVerifyReceipt = true;
    verifiedPreSyncSha = driftMarker.verifiedPreSyncSha;
  }
  if (!validVerifyReceipt) failT2('missing_verify_receipt', 'missing_verify_receipt', `refusing tier2-merge: missing or stale tier2-verify PASS receipt for ${branch} @ ${branchTip.slice(0, 7)}; run \`pipeline-run.mjs tier2-verify ${baseBranch}\` in its worktree first`);

  const { tipSignoff, validSha: validReviewSha } = resolveDriftSignoff({
    signoffCwd: checkCwd, root, relChangeDir, tipSha: branchTip,
    tipRef: branchWt ? null : branch, driftMarker, mode: 'tier2', findReviewSignoff, branchWt, branch,
  });
  if (tipSignoff?.verdict === 'BLOCKED') failT2('review_blocked', 'review_blocked', `Tier 2 review is BLOCKED on ${branch} (${branchTip.slice(0, 7)})`);
  const risk = scanRepo({ cwd: checkCwd, base: baseBranch, head: branchTip });
  if (risk.reviewRequired && !validReviewSha) failT2('missing_review_signoff', 'missing_review_signoff', `refusing tier2-merge: missing valid Tier 2 review signoff (PASS or HUMAN_ACCEPT) for risky diff on ${branch} @ ${branchTip.slice(0, 7)}`);

  const mergeOut = await runVerifiedFastForwardMerge({
    eventName: 'tier2_merge', tier: '2', branch, baseBranch, branchWt, targetBaseWt, baseShaBefore,
    pendingDriftMarker, driftMarker, skipDriftVerify: Boolean(parsed.options['skip-drift-verify']), timeout, json: parsed.options.json,
    buildMarkerPayload: () => ({ baseSha: baseShaBefore, verifiedPreSyncSha: driftMarker?.verifiedPreSyncSha || verifiedPreSyncSha || branchTip, signedPreSyncSha: driftMarker?.signedPreSyncSha || validReviewSha || branchTip, verifyCommands: receipt?.commands || [] }),
    resolveVerifyCommands: () => {
      let cmds = [...(parsed.options.verify ?? [])];
      if (!cmds.length && Array.isArray(receipt?.commands) && receipt.commands.length) cmds = [...receipt.commands];
      if (!cmds.length && Array.isArray(driftMarker?.verifyCommands) && driftMarker.verifyCommands.length) cmds = [...driftMarker.verifyCommands];
      if (!cmds.length && parsed.options['auto-verify']) cmds = discoverPackageVerifyCommands(branchWt, baseBranch);
      return cmds;
    },
    onDriftVerified: (syncedHead) => { if (rFile && receipt) try { fs.writeFileSync(rFile, JSON.stringify({ ...receipt, tip: syncedHead, at: Date.now() })); } catch {} },
    emptyVerifyMessage: 'no Verify commands found in receipt, --verify, or --auto-verify',
    missingWtMessage: `pending post-drift Verify requires a checked-out worktree for ${branch}`,
    dirtyWtMessage: `branch worktree ${branchWt} is dirty; commit or clean changes before retrying tier2-merge`,
    conflictHint: `resolve manually in ${branchWt} and re-run tier2-verify`,
  });
  const archiveTarget = detectMergedChangeName(targetBaseWt, baseShaBefore, mergeOut.mergedSha, changeName);
  const archive = tryArchiveOpenSpecChange(targetBaseWt, archiveTarget, { skipArchive: Boolean(parsed.options['no-archive']) });
  emitOut(parsed.options.json, { ok: true, branch, base: baseBranch, ...mergeOut, archive }, () => {
    console.log(`tier2-merge ok: ${branch} -> ${baseBranch} @ ${mergeOut.mergedSha.slice(0, 7)} (rollback=${baseShaBefore.slice(0, 7)}${mergeOut.driftedSynced ? `, synced drift & verified (${mergeOut.driftVerifyResults.length} cmd)` : ''}${archive.attempted ? `, archive=${archive.ok ? 'ok' : 'warn'}` : ''})`);
  });
} else if (command === 'tier2-ship') {
  const parsed = parseOrDie({
    base: 'value', branch: 'value', 'change-dir': 'value', verify: 'repeat', 'auto-verify': 'boolean',
    'strict-scope': 'boolean', 'no-fail-fast': 'boolean', 'red-proof': 'boolean', 'no-red-proof': 'boolean',
    'strict-oracle': 'boolean', mutate: 'boolean', 'no-mutate': 'boolean', 'auto-review': 'boolean', 'no-archive': 'boolean', cwd: 'value', timeout: 'value',
    'skip-drift-verify': 'boolean', 'no-cache': 'boolean', json: 'boolean',
  });
  if (parsed.positional.length > 1) die(`Usage: pipeline-run.mjs ${USAGE_HELP['tier2-ship']}`);
  const cwd = path.resolve(parsed.options.cwd || process.cwd());
  const root = repoTopLevel(cwd);
  if (!root) die(`not a git repository: ${cwd}`, 3);
  const branch = parsed.options.branch || headBranchOf(root);
  const wtRaw = parsed.options.branch ? worktreeForBranch(root, branch) : root;
  const wtCwd = wtRaw ? realOrResolved(wtRaw) : root;
  const baseBranch = parsed.positional[0] || parsed.options.base || defaultBranchOf(wtCwd) || 'main';
  if (!branch || branch === baseBranch) die(`tier2-ship must target a feature branch distinct from ${baseBranch}`, 3);

  const sharedFlags = [
    ...(parsed.options['change-dir'] ? ['--change-dir', parsed.options['change-dir']] : []),
    ...((parsed.options.verify ?? []).flatMap((v) => ['--verify', v])),
    ...(parsed.options['auto-verify'] ? ['--auto-verify'] : []),
    ...(parsed.options.timeout !== undefined ? ['--timeout', String(parsed.options.timeout)] : []),
  ];
  const autoRedProof = !parsed.options['no-red-proof'] && process.env.PIPELINE_RED_PROOF !== 'off';
  const verifyArgs = [
    baseBranch, ...sharedFlags,
    ...(parsed.options['strict-scope'] ? ['--strict-scope'] : []),
    ...(parsed.options['no-fail-fast'] ? ['--no-fail-fast'] : []),
    ...((parsed.options['red-proof'] || autoRedProof) ? ['--red-proof'] : []),
    ...(parsed.options['no-red-proof'] ? ['--no-red-proof'] : []),
    ...(parsed.options['strict-oracle'] ? ['--strict-oracle'] : []),
    ...(parsed.options.mutate ? ['--mutate'] : []),
    ...(parsed.options['no-mutate'] ? ['--no-mutate'] : []),
    ...(parsed.options['auto-review'] ? ['--auto-review'] : []),
    ...(parsed.options['no-cache'] ? ['--no-cache'] : []),
    '--cwd', wtCwd, '--json',
  ];
  const verifyRes = runJsonSub('tier2-verify.mjs', verifyArgs, wtCwd);
  const verifyData = verifyRes.data;
  if (verifyRes.status !== 0 || verifyData?.verdict !== 'PASS') {
    const out = {
      ok: false, stage: 'tier2-verify', branch, base: baseBranch,
      verdict: verifyData?.verdict || 'FAIL', verify: verifyData, ...(verifyRes.stderr ? { error: verifyRes.stderr } : {}),
    };
    emitOut(parsed.options.json, out, () => {
      console.error(`[tier2-ship] stopped at tier2-verify: verdict=${out.verdict}`);
      if (verifyRes.stderr) console.error(verifyRes.stderr);
      for (const a of verifyData?.nextActions || []) if (a.briefCmd) console.error(`NEXT: ${a.briefCmd} -> ${a.recordCmd}`);
    });
    process.exit(verifyRes.status || 1);
  }
  const mergeArgs = [
    'tier2-merge', branch, '--base', baseBranch, ...sharedFlags,
    ...(parsed.options['skip-drift-verify'] ? ['--skip-drift-verify'] : []),
    ...(parsed.options['no-archive'] ? ['--no-archive'] : []),
    '--cwd', wtCwd, '--json',
  ];
  const mergeRes = runJsonSub('pipeline-run.mjs', mergeArgs, wtCwd);
  if (mergeRes.status !== 0 || !mergeRes.data?.ok) {
    const out = {
      ok: false, stage: 'tier2-merge', branch, base: baseBranch,
      verify: verifyData, merge: mergeRes.data, error: mergeRes.stderr || mergeRes.stdout || 'tier2-merge failed',
    };
    emitOut(parsed.options.json, out, () => console.error(`[tier2-ship] tier2-merge failed: ${out.error}`));
    process.exit(mergeRes.status || 1);
  }
  emitOut(parsed.options.json, { ok: true, stage: 'shipped', branch, base: baseBranch, verify: verifyData, merge: mergeRes.data }, () => {
    console.log(`tier2-ship ok: ${branch} -> ${baseBranch} @ ${mergeRes.data.mergedSha?.slice(0, 7) || 'HEAD'} (verify=${verifyData.verdict})`);
  });
} else if (command === 'role-spec') {
  const parsed = parseOrDie({ cwd: 'value', config: 'value', json: 'boolean' });
  if (parsed.positional.length !== 1) die('role-spec needs <role> [--cwd <dir>] [--config <file>] [--json]');
  const [{ ROLES, profileIdOf }, { loadProfiles, profilePair, profileMatchTokens }] = await Promise.all([import('./lib/roles.mjs'), import('./lib/paseo.mjs')]);
  const query = parsed.positional[0].trim();
  const key = query.toLowerCase();
  const mappedId = profileIdOf(key).toLowerCase();
  const profiles = loadProfiles({ configPath: parsed.options.config || null }).filter((p) => profilePair(p));
  const matches = profiles.filter((p) => String(p.id || '').trim().toLowerCase() === mappedId || profileMatchTokens(p, { strict: false }).includes(key));
  const available = profiles.map((p) => `${String(p.id || '').replace(/^agent_profile_/, '')}(${p.name || profilePair(p)})`).join(', ');
  if (matches.length !== 1) {
    const availMsg = available ? '; available: ' + available : '';
    die(matches.length > 1 ? `ambiguous role "${query}"; matching profiles: ${matches.map((p) => p.id).join(', ')}` : `unknown role "${query}"${availMsg}`);
  }
  const profile = matches[0];
  const pair = profilePair(profile);
  const pid = String(profile.id || '').trim().toLowerCase();
  const roleEntry = Object.entries(ROLES).find(([r]) => r === key || profileIdOf(r).toLowerCase() === pid);
  const role = roleEntry?.[0] ?? (pid.startsWith('agent_profile_') ? pid.slice('agent_profile_'.length) : query);
  const cmdParts = ['paseo', 'run', '--provider', profile.provider, '--model', profile.model, ...(profile.modeId ? ['--mode', profile.modeId] : []), ...(parsed.options.cwd ? ['--new-workspace', 'local', '--cwd', JSON.stringify(path.resolve(parsed.options.cwd))] : [])];
  const payload = { ok: true, role, profileId: profile.id || null, name: profile.name || null, provider: profile.provider, model: profile.model, pair, modeId: profile.modeId ?? null, thinkingOptionId: profile.thinkingOptionId ?? null, isWriter: Boolean(roleEntry?.[1]?.isWriter), paseoRunCmd: cmdParts.join(' ') };
  emitOut(parsed.options.json, payload, () => {
    console.log(`${payload.role} (${payload.name || payload.profileId}): ${payload.pair}${payload.modeId ? ` mode=${payload.modeId}` : ''}${payload.thinkingOptionId ? ` thinking=${payload.thinkingOptionId}` : ''}\ncmd: ${payload.paseoRunCmd}`);
  });
} else if (command === 'oracle-check') {
  const parsed = parseOrDie({ head: 'value', verify: 'repeat', mutate: 'boolean', 'max-mutants': 'value', strict: 'boolean', cwd: 'value', timeout: 'value', json: 'boolean' });
  const base = parsed.positional[0];
  if (!base || parsed.positional.length > 1) die(`Usage: pipeline-run.mjs ${USAGE_HELP['oracle-check']}`);
  const [{ runRedProof, runMicroMutation, writeOracleProof }, { discoverPackageVerifyCommands }] = await Promise.all([import('./lib/oracle-check.mjs'), import('./lib/verify-runner.mjs')]);
  const [checkCwd, head, timeout, maxMutants] = [path.resolve(parsed.options.cwd || process.cwd()), parsed.options.head || 'HEAD', Number(parsed.options.timeout ?? '120000'), Number(parsed.options['max-mutants'] ?? '6')];
  const cmds = parsed.options.verify?.length ? parsed.options.verify : discoverPackageVerifyCommands(checkCwd, base);
  const redProof = await runRedProof({ cwd: checkCwd, base, head, verifyCommands: cmds, timeout });
  const mutation = parsed.options.mutate ? await runMicroMutation({ cwd: checkCwd, base, head, verifyCommands: cmds, maxMutants, timeout }) : null;
  const tipSha = shaOf(checkCwd, head);
  if (tipSha) writeOracleProof(checkCwd, { tip: tipSha, base, redProof, mutation });
  const ok = !parsed.options.strict || !redProof?.tautological;
  emitOut(parsed.options.json, { ok, base, head: tipSha || head, commands: cmds, redProof, mutation }, () => {
    console.log(`[oracle-check] base=${base.slice(0, 7)} head=${(tipSha || head).slice(0, 7)} red=${redProof?.skipped ? `skipped(${redProof.reason})` : redProof?.verdict}`);
    if (mutation) console.log(`[oracle-check] mutation=${mutation.skipped ? `skipped(${mutation.reason})` : `${mutation.killed}/${mutation.total} (${mutation.scorePct}%)`}`);
  });
  process.exit(ok ? 0 : 39);
} else if (command === 'execute') {
  const parsed = parseOrDie({ mode: 'value', 'worker-cap': 'value', 'max-steers': 'value', 'strict-oracle': 'boolean', 'auto-final': 'boolean', 'dry-run': 'boolean', once: 'boolean', base: 'value', 'poll-timeout': 'value', timeout: 'value', json: 'boolean' });
  const dirArg = parsed.positional[0];
  if (!dirArg || parsed.positional.length > 1) die(`Usage: pipeline-run.mjs ${USAGE_HELP.execute}`);
  const { runExecute } = await import('./lib/executor.mjs');
  const numOpt = (k, def) => (parsed.options[k] !== undefined ? Number(parsed.options[k]) : def);
  const out = await runExecute({
    changeDir: dirArg, mode: parsed.options.mode || 'auto', workerCap: parsed.options['worker-cap'] ? Number(parsed.options['worker-cap']) : 3,
    maxSteers: numOpt('max-steers', 1), dryRun: Boolean(parsed.options['dry-run']), once: Boolean(parsed.options.once),
    strictOracle: Boolean(parsed.options['strict-oracle']), autoFinal: Boolean(parsed.options['auto-final']),
    base: parsed.options.base || 'main', pollTimeoutSec: numOpt('poll-timeout', 600), timeoutMs: numOpt('timeout', 1_800_000),
  });
  emitOut(parsed.options.json, out, () => {
    console.log(`[execute] ${out.change || dirArg} mode=${out.mode} route=${out.route || 'none'} ok=${out.ok}`);
    if (out.dryRun) console.log(`ready=[${(out.ready || []).join(', ')}] wouldDispatch=[${(out.wouldDispatch || []).join(', ')}]`);
    else for (const w of out.wavesExecuted || []) console.log(`wave ${w.wave}: dispatched=[${w.dispatched.join(', ')}] merged=[${w.merged.join(', ')}] failed=${w.failed.length}`);
    if (out.stalledReason) console.error(`[execute] STALLED: ${out.stalledReason}`);
    for (const b of out.blocking || []) console.error(`BLOCK ${b}`);
  });
  process.exit(out.ok ? 0 : 1);
} else if (command === 'repo-map') {
  const parsed = parseOrDie({ cwd: 'value', write: 'boolean', json: 'boolean' });
  if (parsed.positional.length > 0) die(`Usage: pipeline-run.mjs ${USAGE_HELP['repo-map']}`);
  const { generateRepoMap } = await import('./lib/code-context.mjs');
  const targetCwd = path.resolve(parsed.options.cwd || process.cwd());
  const generated = generateRepoMap(targetCwd);
  const outPath = parsed.options.write ? path.join(targetCwd, 'openspec', 'repo-map.md') : null;
  if (outPath) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, generated.markdown, 'utf8');
  }
  emitOut(parsed.options.json, { ok: true, outPath, ...generated }, () => {
    console.log(outPath ? `[repo-map] wrote ${outPath} (${generated.markdown.length}B)` : generated.markdown);
  });
} else if (command === 'fanout') {
  const parsed = parseOrDie({ eval: 'boolean', 'dry-run': 'boolean', force: 'boolean', 'worker-cap': 'value', 'max-steers': 'value', 'strict-oracle': 'boolean', base: 'value', cwd: 'value', 'poll-timeout': 'value', timeout: 'value', json: 'boolean' });
  const manifestPath = parsed.positional[0];
  if (!manifestPath || parsed.positional.length > 1) die(`Usage: pipeline-run.mjs ${USAGE_HELP.fanout}`);
  if (!fs.existsSync(manifestPath)) die(`missing fanout manifest: ${manifestPath}`, 3);
  const { parseFanoutManifest, evaluateFanout, runFanout } = await import('./lib/fanout.mjs');
  let manifest;
  try { manifest = parseFanoutManifest(fs.readFileSync(manifestPath, 'utf8')); }
  catch (err) { die(`invalid fanout manifest: ${err.message}`, 2); }
  const targetCwd = path.resolve(parsed.options.cwd || process.cwd());
  if (parsed.options.eval) {
    const ev = evaluateFanout(manifest, { cwd: targetCwd });
    emitOut(parsed.options.json, ev, () => {
      console.log(`[fanout eval] ${ev.name}: recommendation=${ev.recommendation} reason=${ev.concurrency.reason} netSpeedup=${ev.concurrency.netSpeedup}x (raw=${ev.concurrency.rawSpeedup}x, overhead=${ev.concurrency.overheadMin}m, contextHygiene=${ev.concurrency.contextHygiene})`);
      for (const e of ev.errors) console.error(`ERROR ${e}`);
      for (const o of ev.worktreeOverlaps) console.log(`ADVISE worktree overlap with ${o.branch}: ${o.files.join(', ')}`);
      console.log(`NEXT: ${ev.nextAction}`);
    });
    process.exit(ev.ok ? 0 : 1);
  }
  const numOpt = (k, def) => (parsed.options[k] !== undefined ? Number(parsed.options[k]) : def);
  const out = await runFanout({
    manifest, cwd: targetCwd, dryRun: Boolean(parsed.options['dry-run']), force: Boolean(parsed.options.force),
    workerCap: numOpt('worker-cap', 3), maxSteers: numOpt('max-steers', 1), strictOracle: Boolean(parsed.options['strict-oracle']),
    base: parsed.options.base || null, pollTimeoutSec: numOpt('poll-timeout', 600), timeoutMs: numOpt('timeout', 1_800_000),
  });
  emitOut(parsed.options.json, out, () => {
    console.log(`[fanout] ${manifest.name}: ok=${out.ok}${out.dryRun ? ' (dry-run)' : ''}${out.stage ? ` stage=${out.stage}` : ''}`);
    if (out.error) console.error(out.error);
    if (out.wouldDispatch) console.log(`wouldDispatch=[${out.wouldDispatch.join(', ')}]`);
  });
  process.exit(out.ok ? 0 : 1);
} else if (command === 'radar') {
  const parsed = parseOrDie({ base: 'value', cwd: 'value', json: 'boolean' });
  if (parsed.positional.length > 0) die(`Usage: pipeline-run.mjs ${USAGE_HELP.radar}`);
  const targetCwd = path.resolve(parsed.options.cwd || process.cwd());
  const out = detectWorktreeOverlaps({ cwd: targetCwd, base: parsed.options.base || null });
  emitOut(parsed.options.json, out, () => {
    console.log(`[radar] worktree=${out.currentWorktree || 'none'} base=${out.base || 'none'} checked=${out.checkedWorktrees} overlaps=${out.overlaps.length}`);
    for (const o of out.overlaps) console.log(`OVERLAP ${o.branch} (${o.worktree}): ${o.files.join(', ')}`);
  });
} else if (command === 'dispatch-slice') {
  const parsed = parseOrDie({
    goal: 'value', scope: 'repeat', role: 'value', base: 'value', verify: 'repeat',
    'allow-overlap': 'boolean', 'prepare-only': 'boolean', 'dry-run': 'boolean',
    'worktree-root': 'value', cwd: 'value', json: 'boolean',
  });
  if (parsed.positional.length !== 1) die(`Usage: pipeline-run.mjs ${USAGE_HELP['dispatch-slice']}`);
  const { dispatchSlice } = await import('./lib/slice-dispatch.mjs');
  const out = dispatchSlice({
    slug: parsed.positional[0],
    goal: parsed.options.goal || '',
    scope: parsed.options.scope || [],
    role: parsed.options.role || 'gongbu',
    base: parsed.options.base || null,
    verify: parsed.options.verify || [],
    worktreeRoot: parsed.options['worktree-root'] || null,
    cwd: parsed.options.cwd || process.cwd(),
    allowOverlap: Boolean(parsed.options['allow-overlap']),
    prepareOnly: Boolean(parsed.options['prepare-only']),
    dryRun: Boolean(parsed.options['dry-run']),
    hydrateFn: hydrateWorktree,
    installHooksFn: installHooks,
  });
  emitOut(parsed.options.json, out, () => {
    if (!out.ok) {
      console.error(`[dispatch-slice] FAILED (${out.stage}): ${out.error}`);
      return;
    }
    console.log(`[dispatch-slice] ${out.slug}: branch=${out.branch} role=${out.role} worktree=${out.worktree}${out.agentId ? ` agent=${out.agentId}` : (out.dryRun ? ' (dry-run)' : ' (prepared)')}`);
    if (out.verifyCommands?.length) console.log(`  verify: ${out.verifyCommands.join(' ; ')}`);
  });
  process.exit(out.ok ? 0 : (out.code ?? 1));
} else if (command === 'land-slice') {
  const parsed = parseOrDie({
    base: 'value', verify: 'repeat', 'auto-verify': 'boolean', 'auto-review': 'boolean',
    cleanup: 'boolean', 'no-archive': 'boolean', timeout: 'value', cwd: 'value', json: 'boolean',
  });
  if (parsed.positional.length !== 1) die(`Usage: pipeline-run.mjs ${USAGE_HELP['land-slice']}`);
  const { landSlice } = await import('./lib/slice-dispatch.mjs');
  const out = landSlice({
    branch: parsed.positional[0],
    base: parsed.options.base || null,
    verify: parsed.options.verify || [],
    autoVerify: parsed.options['auto-verify'] !== false,
    autoReview: Boolean(parsed.options['auto-review']),
    cleanup: Boolean(parsed.options.cleanup),
    noArchive: Boolean(parsed.options['no-archive']),
    timeout: parsed.options.timeout || null,
    cwd: parsed.options.cwd || process.cwd(),
  });
  emitOut(parsed.options.json, out, () => {
    if (!out.ok) {
      console.error(`[land-slice] FAILED (${out.stage}): ${out.error}`);
      return;
    }
    console.log(`[land-slice] ok: ${out.branch} -> ${out.base} @ ${out.mergedSha?.slice(0, 7) || 'HEAD'}${out.archive?.attempted ? ` (archive=${out.archive.ok ? 'ok' : 'warn'})` : ''}${out.cleanup ? ` (cleanup wt=${out.cleanup.removedWorktree} branch=${out.cleanup.deletedBranch})` : ''}`);
  });
  process.exit(out.ok ? 0 : (out.code ?? 1));
} else {
  die('usage: pipeline-run.mjs plan|execute|fanout|radar|dispatch-slice|land-slice|prepare-author|prepare-integration|prepare-task|hydrate|record-review|merge|cp2-merge|tier2-merge|tier2-ship|status|cleanup|inspect|freeze|profiles|preflight|scenarios|acceptance|worker-check|tier2-verify|oracle-check|repo-map|escalate-tier2|brief|risk-scan|install-hook|role-spec|report ...', 2);
}
