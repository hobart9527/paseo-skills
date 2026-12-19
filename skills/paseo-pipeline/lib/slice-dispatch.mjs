// Atomic 1-call Tier 2 slice dispatch & landing (no Node-spawning-Node waterfalls).
import fs from 'node:fs';
import path from 'node:path';
import { runGit, repoTopLevel, primaryWorktree, defaultBranchOf, listWorktreesMaybe, gitDirOf, resolveCommit, detectWorktreeOverlaps } from './git.mjs';
import { normalizeRelPath, readWorktreeBranch, writeTaskGuard, clearTaskGuard } from './hook-core.mjs';
import { IMPLEMENTER_ROLES } from './roles.mjs';
import { discoverIncrementalVerifyCommands } from './verify-runner.mjs';
import { loadRepoMap, summarizeScopeSymbols, summarizeImportedSignatures, walkRepoFiles } from './code-context.mjs';
import { ensureLocalWorkspace, dispatchPaseoAgent } from './paseo.mjs';
import { loadHarnessConfig, matchHarnessDomains } from './harness-config.mjs';
import { isTestPath } from './paths.mjs';
import { recordEvent } from './telemetry.mjs';

const VALID_ROLES = new Set(IMPLEMENTER_ROLES);
const VALID_SLUG = /^[a-z0-9][a-z0-9._-]{0,47}$/i;
const MICRO_SLICE_MAX_SRC_FILES = 5;
const MONOLITH_FILE_LINES = 1500;
const normalizeScopes = (input) => [...new Set((Array.isArray(input) ? input : [input]).flatMap((s) => String(s || '').split(',')).map((s) => normalizeRelPath(s)).filter(Boolean))];

function computeSliceAdvisories(repoRoot, scopes) {
  const advisories = [];
  const srcScopes = scopes.filter((s) => !isTestPath(s) && !s.toLowerCase().endsWith('.md'));
  if (srcScopes.length > MICRO_SLICE_MAX_SRC_FILES) {
    advisories.push(`ADVISORY_MICRO_SLICE_WIDE: ${srcScopes.length} source scopes (target <=${MICRO_SLICE_MAX_SRC_FILES} files / <=500 LOC) — consider splitting to reduce review rework`);
  }
  for (const rel of srcScopes.slice(0, 12)) {
    const abs = path.join(repoRoot, rel);
    try {
      const st = fs.statSync(abs);
      if (!st.isFile() || st.size < 20_000) continue;
      const lines = fs.readFileSync(abs, 'utf8').replace(/\r?\n$/, '').split(/\r?\n/).length;
      if (lines > MONOLITH_FILE_LINES) {
        advisories.push(`ADVISORY_MONOLITH_FILE: ${rel} has ${lines} lines (>${MONOLITH_FILE_LINES}) — prefer a preparatory split slice before piling feature logic`);
      }
    } catch {}
  }
  return advisories;
}

function buildSliceBrief({ slug, goal, role = 'gongbu', branch, baseBranch, scopes, verifyCommands, harnessCfg, repoRoot }) {
  const repoMap = loadRepoMap(repoRoot, 2200);
  const preWalked = scopes.length ? walkRepoFiles(repoRoot, 250) : null;
  const scopeOutline = scopes.length ? summarizeScopeSymbols(repoRoot, scopes, 1400, preWalked) : '';
  const importedSigs = scopes.length ? summarizeImportedSignatures(repoRoot, scopes, 1200, preWalked) : '';
  return [
    `# Tier 2 Slice: ${slug}`, '', `## Goal`, goal, '',
    `## Frozen Slice Contract`, `- Branch: \`${branch}\` (base: \`${baseBranch}\`)`,
    `- Write scope (enforced by PreToolUse guard): ${scopes.join(', ')}`,
    ...(verifyCommands.length ? [`- Verify commands:\n${verifyCommands.map((c) => `  - \`${c}\``).join('\n')}`] : []),
    ...(harnessCfg?.verify?.invariants?.length ? [`- Repo invariants: ${harnessCfg.verify.invariants.join(' ; ')}`] : []),
    '', `## Execution Craft & Rules`,
    '- **Baseline-First & Behavioral Verification:** Run Verify once before editing (missing deps = env fault). For bug fixes, reproduce the failure with a narrow Red test first; for new features, either order is allowed (tests must exercise real behavior and fail if prod change is reverted). Extend existing concept owners rather than patching symptoms.',
    '- **Frozen Scope & Isolation:** Stay strictly inside your Write scope and this linked worktree; never edit the primary checkout or probe hook/guard configs (`paseo-task-guard.json`, `~/.paseo`).',
    '- **Tool Hygiene:** Use parallel native `Read(file_path, offset, limit)`, `Grep`, and `Glob` for code inspection (large Bash `cat`/`sed`/`head`/`tail` file dumps are blocked by PreToolUse; reserve Bash for tests and git).',
    '- **Verify & Out-of-Scope Failures:** Run `node "$PIPELINE_HOME/pipeline-run.mjs" tier2-verify ' + baseBranch + ' --working-tree --fast` while iterating (chain separate test scripts serially, never in parallel `Bash` calls that share/clean test DBs). Never weaken assertions or skip tests; if contract-compliant changes break out-of-scope tests, commit valid in-scope work (report `PARTIAL`/`BLOCKED` if Verify fails) and list the exact out-of-scope failing tests.',
    `- **Pre-Commit Stat Check & Commit:** Run \`git diff --stat\` once to verify only Write-scope files changed, commit cleanly (\`git commit -m\` or \`-F - <<'EOF'\`) with trailer \`Pipeline-Role: ${role}\`, target ≤20 turns / ≤60 tool calls (hard checkpoint at 100; iterate on narrow changed tests only). Do NOT merge to main or spawn nested child agents; return concise summary + commit SHA + Verify output.`,
    ...(repoMap ? ['', '## Living Repo Map', repoMap] : []),
    ...(scopeOutline ? ['', '## Scope Symbol Outline', scopeOutline] : []),
    ...(importedSigs ? ['', '## 1-Hop Imported Callee Signatures', importedSigs] : []),
  ].join('\n');
}

export function dispatchSlice({
  slug, goal = '', scope = [], role = 'gongbu', base = null, verify = [], worktreeRoot = null,
  cwd = process.cwd(), allowOverlap = false, prepareOnly = false, dryRun = false, cli = false, hydrateFn = null, installHooksFn = null, driver = null,
} = {}) {
  const [cleanSlug, cleanGoal, chosenRole, scopes] = [String(slug || '').trim(), String(goal || '').trim(), String(role || 'gongbu').trim().toLowerCase(), normalizeScopes(scope)];
  if (!cleanSlug || !VALID_SLUG.test(cleanSlug)) return { ok: false, code: 2, stage: 'validate', error: `invalid slice slug "${cleanSlug}" (expected [a-z0-9][a-z0-9._-]{0,47})` };
  if (!cleanGoal) return { ok: false, code: 2, stage: 'validate', error: 'dispatch-slice requires --goal "<objective>"' };
  if (!scopes.length) return { ok: false, code: 2, stage: 'validate', error: 'dispatch-slice requires non-empty --scope "<path1,path2>"' };
  if (!VALID_ROLES.has(chosenRole)) return { ok: false, code: 2, stage: 'validate', error: `invalid --role "${chosenRole}" (allowed: ${IMPLEMENTER_ROLES.join(', ')})` };

  const root = repoTopLevel(path.resolve(cwd));
  if (!root) return { ok: false, code: 3, stage: 'validate', error: `not a git repository: ${cwd}` };
  const originRoot = primaryWorktree(root) || root;
  const defBranch = defaultBranchOf(originRoot) || 'main';
  const callerBranch = root !== originRoot ? readWorktreeBranch(gitDirOf(root)) : null;
  const defaultBase = callerBranch && !callerBranch.startsWith('slice/') && callerBranch !== defBranch ? callerBranch : defBranch;
  const baseBranch = base || defaultBase;
  if (!resolveCommit(originRoot, baseBranch)) return { ok: false, code: 3, stage: 'validate', error: `cannot resolve base ref "${baseBranch}"` };

  const radar = detectWorktreeOverlaps({ cwd: originRoot, base: baseBranch, targetFiles: scopes });
  if (radar.overlaps.length && !allowOverlap) {
    recordEvent('worktree_overlap', { tier: '2', action: 'deny', reasonCode: 'slice_dispatch_overlap', count: radar.overlaps.length, repo: originRoot }, { cwd: originRoot });
    return { ok: false, code: 40, stage: 'radar', slug: cleanSlug, overlaps: radar.overlaps, error: `Write scope overlaps active sibling worktree(s): ${radar.overlaps.map((o) => `${o.branch} (${o.files.slice(0, 4).join(', ')})`).join('; ')}. Serialize onto the active branch or pass --allow-overlap to override.` };
  }

  const branch = `slice/${cleanSlug}`;
  const wtRoot = worktreeRoot ? path.resolve(worktreeRoot) : path.join(path.dirname(originRoot), `${path.basename(originRoot)}-slices`);
  const existingWt = listWorktreesMaybe(originRoot).find((w) => w.branch === branch)?.path || null;
  const targetWt = existingWt || path.join(wtRoot, `slice-${cleanSlug}`);
  const harnessCfg = loadHarnessConfig(originRoot);
  let verifyCommands = (Array.isArray(verify) ? verify : (verify ? [verify] : [])).map((v) => String(v || '').trim()).filter(Boolean);
  if (!verifyCommands.length && harnessCfg) verifyCommands = [...new Set([...(harnessCfg.verify.fast || []), ...matchHarnessDomains(harnessCfg, scopes).commands, ...(harnessCfg.verify.invariants || [])])];
  if (!verifyCommands.length) verifyCommands = discoverIncrementalVerifyCommands(originRoot, baseBranch, { files: scopes }).commands || [];

  const title = `[Slice] ${chosenRole} ${cleanSlug}`.slice(0, 60);
  const advisories = computeSliceAdvisories(originRoot, scopes);
  const nextCommand = `node "$PIPELINE_HOME/pipeline-run.mjs" land-slice ${branch} --base ${baseBranch} --cleanup --json`;
  const brief = buildSliceBrief({ slug: cleanSlug, goal: cleanGoal, role: chosenRole, branch, baseBranch, scopes, verifyCommands, harnessCfg, repoRoot: originRoot });
  const createAgentPayload = { provider: chosenRole, title, initialPrompt: brief, notifyOnFinish: true, labels: { 'pipeline.slice': cleanSlug, 'pipeline.role': chosenRole } };
  if (dryRun) return { ok: true, dryRun: true, slug: cleanSlug, role: chosenRole, branch, base: baseBranch, worktree: targetWt, scopes, verifyCommands, overlaps: radar.overlaps, advisories, nextCommand, createAgentPayload };

  const createdBranch = !resolveCommit(originRoot, `refs/heads/${branch}`);
  if (createdBranch) {
    const mk = runGit(originRoot, ['branch', branch, baseBranch]);
    if (mk.status !== 0) return { ok: false, code: 1, stage: 'branch', error: `cannot create branch ${branch}: ${mk.stderr.trim()}` };
  }
  let [worktreePath, createdWorktree] = [existingWt, false];
  if (!worktreePath) {
    fs.mkdirSync(wtRoot, { recursive: true });
    const add = runGit(originRoot, ['worktree', 'add', targetWt, branch]);
    if (add.status !== 0) return { ok: false, code: 1, stage: 'worktree', error: `cannot create worktree ${targetWt}: ${add.stderr.trim()}` };
    worktreePath = fs.realpathSync(targetWt);
    createdWorktree = true;
  } else worktreePath = fs.realpathSync(worktreePath);

  if (typeof installHooksFn === 'function') installHooksFn([worktreePath], false, { quiet: true });
  const hydration = typeof hydrateFn === 'function' ? hydrateFn(worktreePath) : null;
  const guardPath = writeTaskGuard(gitDirOf(worktreePath), { taskId: `slice:${cleanSlug}`, role: chosenRole, change: cleanSlug, scopes, immutablePaths: [] });
  if (prepareOnly) {
    recordEvent('slice_dispatch', { tier: '2', ok: true, verdict: 'prepared', count: scopes.length, repo: originRoot }, { cwd: originRoot });
    return { ok: true, prepared: true, dispatchMode: 'mcp', slug: cleanSlug, role: chosenRole, branch, base: baseBranch, worktree: worktreePath, createdBranch, createdWorktree, scopes, verifyCommands, guardPath, hydration, advisories, nextCommand, createAgentPayload };
  }

  const ws = (driver?.ensureWorkspace || ensureLocalWorkspace)(worktreePath, { title: `[slice] ${cleanSlug}` });
  if (!ws?.ok) return { ok: false, code: 3, stage: 'workspace', worktree: worktreePath, branch, error: ws?.error || 'workspace setup failed' };
  const mcpPayload = { ...createAgentPayload, workspaceId: ws.workspaceId };
  if (!cli && typeof driver?.dispatchAgent !== 'function') {
    recordEvent('slice_dispatch', { tier: '2', ok: true, verdict: 'prepared', dispatchMode: 'mcp', count: scopes.length, repo: originRoot }, { cwd: originRoot });
    return { ok: true, prepared: true, dispatchMode: 'mcp', slug: cleanSlug, role: chosenRole, branch, base: baseBranch, worktree: worktreePath, workspaceId: ws.workspaceId, createdBranch, createdWorktree, scopes, verifyCommands, guardPath, hydration, advisories, nextCommand, createAgentPayload: mcpPayload };
  }
  const disp = (driver?.dispatchAgent || dispatchPaseoAgent)({ role: chosenRole, title, prompt: brief, workspaceId: ws.workspaceId, cwd: worktreePath, labels: createAgentPayload.labels });
  if (!disp?.ok) {
    recordEvent('slice_dispatch', { tier: '2', ok: false, verdict: 'dispatch_failed', reasonCode: 'dispatch_failed', repo: originRoot }, { cwd: originRoot });
    return { ok: false, code: 1, stage: 'dispatch', worktree: worktreePath, branch, workspaceId: ws.workspaceId, error: disp?.error || 'dispatch failed' };
  }
  recordEvent('slice_dispatch', { tier: '2', ok: true, verdict: 'dispatched', count: scopes.length, repo: originRoot }, { cwd: originRoot });
  const cliWarning = cli && typeof driver?.dispatchAgent !== 'function'
    ? 'CLI dispatch registers no completion callback; run `paseo wait <agentId>` if parent wakeup is needed.'
    : undefined;
  return { ok: true, dispatchMode: 'cli', slug: cleanSlug, role: chosenRole, branch, base: baseBranch, worktree: worktreePath, workspaceId: ws.workspaceId, agentId: disp.agentId, scopes, verifyCommands, guardPath, hydration, advisories, nextCommand, createAgentPayload: mcpPayload, ...(cliWarning ? { cliWarning } : {}) };
}

export async function landSlice({ branch, base = null, verify = [], autoVerify = true, autoReview = false, cleanup = false, noArchive = false, timeout = null, cwd = process.cwd() } = {}) {
  const startedAt = Date.now();
  const root = repoTopLevel(path.resolve(cwd));
  if (!root) return { ok: false, code: 3, stage: 'git', error: `not a git repository: ${cwd}` };
  const originRoot = primaryWorktree(root) || root;
  const defBranch = defaultBranchOf(originRoot) || 'main';
  const callerBranch = root !== originRoot ? readWorktreeBranch(gitDirOf(root)) : null;
  const inferredBase = callerBranch && callerBranch !== branch && !callerBranch.startsWith('slice/') && callerBranch !== defBranch
    ? callerBranch
    : defBranch;
  const baseBranch = base || inferredBase;
  const wtRaw = listWorktreesMaybe(originRoot).find((w) => w.branch === branch)?.path || null;
  const wtCwd = wtRaw ? fs.realpathSync(wtRaw) : originRoot;
  const verifyList = (Array.isArray(verify) ? verify : [verify]).filter(Boolean);
  const shipArgs = [
    baseBranch, '--branch', branch, ...verifyList.flatMap((v) => ['--verify', v]),
    ...(!verifyList.length && autoVerify ? ['--auto-verify'] : []),
    ...(autoReview ? ['--auto-review'] : []), ...(noArchive ? ['--no-archive'] : []),
    ...(timeout ? ['--timeout', String(timeout)] : []), '--cwd', wtCwd, '--json',
  ];
  const { runTier2Ship } = await import('./merge-ops.mjs');
  let shipRes;
  try { shipRes = await runTier2Ship(shipArgs, { cwd: wtCwd, quiet: true }); }
  catch (err) { shipRes = { status: err.code || 1, data: { ok: false, stage: 'tier2-ship', error: err.message } }; }

  if (shipRes.status !== 0 || !shipRes.data?.ok) {
    recordEvent('slice_land', { tier: '2', ok: false, verdict: shipRes.data?.verdict || 'FAIL', reasonCode: shipRes.data?.stage || 'ship_failed', durationMs: Date.now() - startedAt, repo: originRoot }, { cwd: originRoot });
    return { ok: false, code: shipRes.status || 1, stage: shipRes.data?.stage || 'tier2-ship', branch, base: baseBranch, ship: shipRes.data, error: shipRes.data?.error || 'tier2-ship failed' };
  }

  let cleanupInfo = null;
  const gDir = wtRaw ? gitDirOf(wtCwd) : null;
  if (gDir) clearTaskGuard(gDir);
  if (cleanup && wtRaw && wtCwd !== originRoot) {
    const rmWt = runGit(originRoot, ['worktree', 'remove', wtCwd]);
    const delBr = rmWt.status === 0 ? runGit(originRoot, ['branch', '-d', branch]) : { status: 1 };
    cleanupInfo = { removedWorktree: rmWt.status === 0, deletedBranch: delBr.status === 0 };
  }
  recordEvent('slice_land', { tier: '2', ok: true, verdict: 'landed', durationMs: Date.now() - startedAt, repo: originRoot }, { cwd: originRoot });
  return { ok: true, branch, base: baseBranch, mergedSha: shipRes.data.merge?.mergedSha || null, archive: shipRes.data.merge?.archive || null, cleanup: cleanupInfo, ship: shipRes.data };
}
