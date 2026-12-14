// Emergent Slice Orchestration: single-action collision-checked dispatch & Merge-on-Green landing (ADR-0013).
// Bridges single-worktree Tier 2 and static-DAG Tier 3 without introducing a daemon or external state DB.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  runGit, repoTopLevel, primaryWorktree, defaultBranchOf, resolveCommit,
  worktreeForBranch, gitDirOf, detectWorktreeOverlaps,
} from './git.mjs';
import { realOrResolved } from './paths.mjs';
import { loadHarnessConfig, matchHarnessDomains } from './harness-config.mjs';
import { discoverIncrementalVerifyCommands } from './verify-runner.mjs';
import { summarizeScopeSymbols, summarizeImportedSignatures, loadRepoMap, generateRepoMap } from './code-context.mjs';
import { ensureLocalWorkspace, dispatchPaseoAgent } from './paseo.mjs';
import { recordEvent } from './telemetry.mjs';

const SKILL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VALID_SLUG = /^[a-z0-9][a-z0-9._-]{0,47}$/i;
const ALLOWED_ROLES = new Set(['gongbu', 'gaogong', 'jiangzuo']);

function normalizeScopes(rawScope) {
  const arr = Array.isArray(rawScope) ? rawScope : (typeof rawScope === 'string' ? [rawScope] : []);
  return [...new Set(
    arr.flatMap((entry) => String(entry || '').split(','))
      .map((s) => s.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, ''))
      .filter(Boolean),
  )];
}

function buildSliceBrief({ slug, goal, scopes, base, worktree, branch, role, verifyCommands, harnessCfg, repoRoot }) {
  const lines = [
    `# Slice Brief: ${slug}`,
    '',
    '## Layer 1 — Stable Repo & Verify Context',
    `- Worktree: \`${worktree}\` (branch \`${branch}\`, base \`${base}\`)`,
    `- Role: \`${role}\` | Frozen Write Scope: ${scopes.map((s) => `\`${s}\``).join(', ')}`,
  ];
  const repoMapText = loadRepoMap(repoRoot, 2200) || (() => {
    try { return generateRepoMap(repoRoot)?.markdown?.trim().slice(0, 1800) || ''; } catch { return ''; }
  })();
  if (repoMapText) lines.push('', '### Repo Map (excerpt)', repoMapText.trim());

  lines.push('', '## Layer 2 — Slice Goal & Contracts', goal.trim());

  try {
    const scopeSyms = summarizeScopeSymbols(repoRoot, scopes, 1800);
    const impSyms = summarizeImportedSignatures(repoRoot, scopes, 1400);
    if (scopeSyms) lines.push('', '### Target Scope Signatures', scopeSyms.trim());
    if (impSyms) lines.push('', '### 1-Hop Imported Signatures', impSyms.trim());
  } catch {}

  lines.push('', '## Layer 3 — Mandatory Execution & Verification');
  if (verifyCommands.length) {
    lines.push('- Run Verify before committing:');
    for (const cmd of verifyCommands) lines.push(`  - \`${cmd}\``);
  } else {
    lines.push(`- Run \`node "$PIPELINE_HOME"/pipeline-run.mjs tier2-verify ${base} --auto-verify --working-tree\``);
  }
  if (harnessCfg?.verify?.invariants?.length) {
    lines.push(`- Repo invariants (mandatory): ${harnessCfg.verify.invariants.map((c) => `\`${c}\``).join(' && ')}`);
  }
  lines.push(
    '- Stay strictly inside the frozen Write scope above (enforced by `paseo-task-guard.json`).',
    '- Prefer parallel native `Grep`/`Glob`/`Read` over serial Bash reads.',
    '- Commit cleanly in this worktree when green; do NOT push or merge into default branch.',
    '- Report concise summary: changed files, exact Verify command output, and commit SHA.',
  );
  return lines.join('\n');
}

export function dispatchSlice({
  slug,
  goal,
  scope,
  role = 'gongbu',
  base = null,
  verify = [],
  worktreeRoot = null,
  cwd = process.cwd(),
  allowOverlap = false,
  prepareOnly = false,
  dryRun = false,
  hydrateFn = null,
  installHooksFn = null,
  driver = null,
} = {}) {
  const startedAt = Date.now();
  const cleanSlug = String(slug || '').trim();
  if (!cleanSlug || !VALID_SLUG.test(cleanSlug)) {
    return { ok: false, code: 2, stage: 'validate', error: `invalid slice slug "${cleanSlug}" (expected [a-z0-9][a-z0-9._-]{0,47})` };
  }
  const cleanGoal = String(goal || '').trim();
  if (!cleanGoal) {
    return { ok: false, code: 2, stage: 'validate', error: 'dispatch-slice requires --goal "<objective>"' };
  }
  const scopes = normalizeScopes(scope);
  if (!scopes.length) {
    return { ok: false, code: 2, stage: 'validate', error: 'dispatch-slice requires non-empty --scope "<path1,path2>"' };
  }
  const cleanRole = String(role || 'gongbu').trim().toLowerCase();
  if (!ALLOWED_ROLES.has(cleanRole)) {
    return { ok: false, code: 2, stage: 'validate', error: `invalid --role "${cleanRole}" (allowed: gongbu, gaogong, jiangzuo)` };
  }

  const root = repoTopLevel(path.resolve(cwd));
  if (!root) return { ok: false, code: 3, stage: 'validate', error: `not a git repository: ${cwd}` };
  const originRoot = primaryWorktree(root) || root;
  const baseBranch = base || defaultBranchOf(originRoot) || 'main';
  const baseSha = resolveCommit(originRoot, baseBranch);
  if (!baseSha) return { ok: false, code: 3, stage: 'validate', error: `cannot resolve base ref "${baseBranch}"` };

  // 1. Pre-dispatch collision radar (eliminates silent sibling worktree overlaps).
  const radar = detectWorktreeOverlaps({ cwd: originRoot, base: baseBranch, targetFiles: scopes });
  if (radar.overlaps.length > 0 && !allowOverlap) {
    recordEvent('worktree_overlap', { tier: '2', action: 'deny', reasonCode: 'slice_dispatch_overlap', count: radar.overlaps.length, repo: originRoot }, { cwd: originRoot });
    const summary = radar.overlaps.map((o) => `${o.branch} (${o.files.slice(0, 4).join(', ')})`).join('; ');
    return {
      ok: false,
      code: 40,
      stage: 'radar',
      slug: cleanSlug,
      overlaps: radar.overlaps,
      error: `Write scope overlaps active sibling worktree(s): ${summary}. Serialize onto the active branch or pass --allow-overlap to override.`,
    };
  }

  const branch = `slice/${cleanSlug}`;
  const wtBaseDir = worktreeRoot ? path.resolve(worktreeRoot) : path.join(path.dirname(originRoot), `${path.basename(originRoot)}-slices`);
  const expectedWtPath = worktreeForBranch(originRoot, branch) || path.join(wtBaseDir, `slice-${cleanSlug}`);

  const harnessCfg = loadHarnessConfig(originRoot);
  const explicitVerify = (Array.isArray(verify) ? verify : (verify ? [verify] : [])).map((v) => String(v || '').trim()).filter(Boolean);
  let verifyCommands = [...explicitVerify];
  if (!verifyCommands.length && harnessCfg) {
    const dom = matchHarnessDomains(harnessCfg, scopes);
    verifyCommands = [...new Set([...(harnessCfg.verify.fast || []), ...dom.commands, ...(harnessCfg.verify.invariants || [])])];
  }
  if (!verifyCommands.length) {
    const inc = discoverIncrementalVerifyCommands(originRoot, baseBranch, { files: scopes });
    verifyCommands = inc.commands || [];
  }

  if (dryRun) {
    const prompt = buildSliceBrief({
      slug: cleanSlug, goal: cleanGoal, scopes, base: baseBranch, worktree: expectedWtPath, branch, role: cleanRole,
      verifyCommands, harnessCfg, repoRoot: originRoot,
    });
    return {
      ok: true, dryRun: true, slug: cleanSlug, branch, base: baseBranch, worktree: expectedWtPath, role: cleanRole,
      scopes, verifyCommands, overlaps: radar.overlaps,
      createAgentPayload: {
        provider: cleanRole,
        title: `[Slice] ${cleanRole} ${cleanSlug}`.slice(0, 60),
        initialPrompt: prompt,
        notifyOnFinish: true,
        labels: { 'pipeline.slice': cleanSlug, 'pipeline.role': cleanRole },
      },
    };
  }

  // 2. Create branch & linked worktree + hydrate + author hook + PreToolUse scope lock.
  let createdBranch = false;
  if (!resolveCommit(originRoot, `refs/heads/${branch}`)) {
    const mk = runGit(originRoot, ['branch', branch, baseBranch]);
    if (mk.status !== 0) return { ok: false, code: 1, stage: 'branch', error: `cannot create branch ${branch}: ${mk.stderr.trim()}` };
    createdBranch = true;
  }
  let wtPath = worktreeForBranch(originRoot, branch);
  let createdWorktree = false;
  if (!wtPath) {
    fs.mkdirSync(wtBaseDir, { recursive: true });
    const addWt = runGit(originRoot, ['worktree', 'add', expectedWtPath, branch]);
    if (addWt.status !== 0) return { ok: false, code: 1, stage: 'worktree', error: `cannot create worktree ${expectedWtPath}: ${addWt.stderr.trim()}` };
    wtPath = expectedWtPath;
    createdWorktree = true;
  }
  wtPath = realOrResolved(wtPath);

  if (typeof installHooksFn === 'function') {
    installHooksFn([wtPath], false, { quiet: true });
  }
  const hydration = typeof hydrateFn === 'function' ? hydrateFn(wtPath) : null;

  const gDir = gitDirOf(wtPath);
  let guardPath = null;
  if (gDir) {
    guardPath = path.join(gDir, 'paseo-task-guard.json');
    fs.writeFileSync(guardPath, `${JSON.stringify({
      version: 1,
      slice: cleanSlug,
      taskId: `SLICE-${cleanSlug}`,
      role: cleanRole,
      readOnly: false,
      scopes,
      immutablePaths: [],
      updatedAt: Date.now(),
    }, null, 2)}\n`, 'utf8');
  }

  // 3. Compile 3-layer cache-first brief.
  const prompt = buildSliceBrief({
    slug: cleanSlug, goal: cleanGoal, scopes, base: baseBranch, worktree: wtPath, branch, role: cleanRole,
    verifyCommands, harnessCfg, repoRoot: originRoot,
  });
  const title = `[Slice] ${cleanRole} ${cleanSlug}`.slice(0, 60);
  const labels = { 'pipeline.slice': cleanSlug, 'pipeline.role': cleanRole };

  if (prepareOnly) {
    recordEvent('slice_dispatch', {
      tier: '2', ok: true, verdict: 'prepared', count: scopes.length,
      durationMs: Math.max(0, Date.now() - startedAt), repo: originRoot,
    }, { cwd: originRoot });
    return {
      ok: true, prepared: true, slug: cleanSlug, branch, base: baseBranch, worktree: wtPath,
      createdBranch, createdWorktree, role: cleanRole, scopes, verifyCommands, guardPath, hydration,
      createAgentPayload: { provider: cleanRole, title, initialPrompt: prompt, notifyOnFinish: true, labels },
    };
  }

  // 4. Register Paseo workspace & dispatch worker asynchronously.
  const ensureWs = driver?.ensureWorkspace || ensureLocalWorkspace;
  const dispatch = driver?.dispatchAgent || dispatchPaseoAgent;
  const ws = ensureWs(wtPath, { title: `slice ${cleanSlug}` });
  if (!ws?.ok) {
    return { ok: false, code: 1, stage: 'workspace', slug: cleanSlug, branch, worktree: wtPath, error: ws?.error || 'ensureLocalWorkspace failed' };
  }
  const disp = dispatch({
    role: cleanRole,
    title,
    prompt,
    workspaceId: ws.workspaceId,
    cwd: wtPath,
    labels,
  });
  if (!disp?.ok) {
    return { ok: false, code: 1, stage: 'dispatch', slug: cleanSlug, branch, worktree: wtPath, workspaceId: ws.workspaceId, error: disp?.error || 'dispatchPaseoAgent failed' };
  }
  recordEvent('slice_dispatch', {
    tier: '2', ok: true, verdict: 'dispatched', count: scopes.length,
    durationMs: Math.max(0, Date.now() - startedAt), repo: originRoot,
  }, { cwd: originRoot });
  return {
    ok: true,
    dispatched: true,
    slug: cleanSlug,
    branch,
    base: baseBranch,
    worktree: wtPath,
    workspaceId: ws.workspaceId,
    agentId: disp.agentId,
    role: cleanRole,
    scopes,
    verifyCommands,
    guardPath,
    hydration,
  };
}

export function landSlice({
  branch,
  base = null,
  verify = [],
  autoVerify = true,
  autoReview = false,
  cleanup = false,
  noArchive = false,
  timeout = null,
  cwd = process.cwd(),
} = {}) {
  const startedAt = Date.now();
  const root = repoTopLevel(path.resolve(cwd));
  if (!root) return { ok: false, code: 3, stage: 'validate', error: `not a git repository: ${cwd}` };
  const originRoot = primaryWorktree(root) || root;
  const baseBranch = base || defaultBranchOf(originRoot) || 'main';
  const targetBranch = String(branch || '').trim();
  if (!targetBranch || targetBranch === baseBranch) {
    return { ok: false, code: 2, stage: 'validate', error: `land-slice requires a feature/slice branch distinct from ${baseBranch}` };
  }
  const wtRaw = worktreeForBranch(originRoot, targetBranch);
  const wtPath = wtRaw ? realOrResolved(wtRaw) : null;

  const shipArgs = [
    path.join(SKILL_DIR, 'pipeline-run.mjs'), 'tier2-ship', baseBranch,
    '--branch', targetBranch,
    ...((Array.isArray(verify) ? verify : []).flatMap((v) => ['--verify', v])),
    ...(!verify?.length && autoVerify ? ['--auto-verify'] : []),
    ...(autoReview ? ['--auto-review'] : []),
    ...(noArchive ? ['--no-archive'] : []),
    ...(timeout ? ['--timeout', String(timeout)] : []),
    '--cwd', wtPath || originRoot,
    '--json',
  ];
  const shipRes = spawnSync(process.execPath, shipArgs, { cwd: wtPath || originRoot, encoding: 'utf8' });
  let shipData = null;
  try { shipData = JSON.parse(shipRes.stdout || '{}'); } catch {}
  if (shipRes.status !== 0 || !shipData?.ok) {
    const failStage = shipData?.stage || 'tier2-ship';
    recordEvent('slice_land', {
      tier: '2', ok: false, verdict: 'failed', reasonCode: failStage,
      durationMs: Math.max(0, Date.now() - startedAt), repo: originRoot,
    }, { cwd: originRoot });
    return {
      ok: false,
      code: shipRes.status ?? 1,
      stage: failStage,
      branch: targetBranch,
      base: baseBranch,
      ship: shipData,
      error: shipData?.error || (shipRes.stderr || shipRes.stdout || 'tier2-ship failed').trim(),
    };
  }

  // Release the slice's reserved guard lock even when --cleanup is omitted, so subsequent slices
  // are not blocked by an already-landed worktree.
  if (wtPath && wtPath !== originRoot) {
    const gDir = gitDirOf(wtPath);
    if (gDir) {
      try { fs.rmSync(path.join(gDir, 'paseo-task-guard.json'), { force: true }); } catch {}
    }
  }

  let cleaned = null;
  if (cleanup) {
    const removedWorktree = wtPath && wtPath !== originRoot
      ? runGit(originRoot, ['worktree', 'remove', wtPath]).status === 0
      : false;
    const deletedBranch = runGit(originRoot, ['branch', '-d', targetBranch]).status === 0;
    cleaned = { removedWorktree, deletedBranch };
  }
  recordEvent('slice_land', {
    tier: '2', ok: true, verdict: 'landed', reasonCode: 'clean',
    durationMs: Math.max(0, Date.now() - startedAt), repo: originRoot,
  }, { cwd: originRoot });
  return {
    ok: true,
    stage: 'landed',
    branch: targetBranch,
    base: baseBranch,
    mergedSha: shipData?.merge?.mergedSha || null,
    archive: shipData?.merge?.archive || null,
    verify: shipData?.verify || null,
    ...(cleaned ? { cleanup: cleaned } : {}),
  };
}
