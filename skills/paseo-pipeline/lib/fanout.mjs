// Zero-Spec Lightweight Parallel Fanout (ADR-0012).
// Compiles a small slice manifest (e.g. 2-4 disjoint technical waves or post-review repair waves)
// into a minimal `paseo-tier2` (`fanout: true`) change directory and delegates execution to the
// single shared continuous supervisor (`lib/executor.mjs`).
import fs from 'node:fs';
import path from 'node:path';
import { assessConcurrency, LIVE_MODEL } from './schedule.mjs';
import { proveVerifyCommand } from './verify-policy.mjs';
import { filterDirtyPorcelain } from './paths.mjs';
import { detectWorktreeOverlaps, runGit, repoTopLevel, primaryWorktree, defaultBranchOf, worktreeForBranch } from './git.mjs';
import { runExecute } from './executor.mjs';
import { recordEvent } from './telemetry.mjs';

const VALID_EST = new Set(['S', 'M', 'L']);
const VALID_SLUG = /^[a-z0-9][a-z0-9_-]{1,48}$/i;

function normalizeSlice(raw, index) {
  const id = String(raw?.id || `T-${String(index + 1).padStart(2, '0')}`).trim();
  const title = String(raw?.title || raw?.goal || `Slice ${id}`).trim();
  const scope = (Array.isArray(raw?.scope) ? raw.scope : (typeof raw?.scope === 'string' ? raw.scope.split(',') : []))
    .map((s) => String(s || '').trim().replace(/\\/g, '/').replace(/^\.\//, '')).filter(Boolean);
  const depends = (Array.isArray(raw?.depends) ? raw.depends : []).map((d) => String(d || '').trim()).filter(Boolean);
  const uses = (Array.isArray(raw?.uses) ? raw.uses : []).map((d) => String(d || '').trim()).filter(Boolean);
  const verify = String(raw?.verify || '').trim();
  const estRaw = String(raw?.est || 'M').trim().toUpperCase();
  const est = VALID_EST.has(estRaw) ? estRaw : 'M';
  const riskSurface = (Array.isArray(raw?.riskSurface) ? raw.riskSurface : (raw?.riskSurface ? [raw.riskSurface] : []))
    .map((r) => String(r || '').trim().toLowerCase()).filter(Boolean);
  const role = raw?.role ? String(raw.role).trim().toLowerCase() : null;
  const entry = String(raw?.entry || scope[0] || '').trim();
  return { id, title, scope, depends, uses, verify, est, riskSurface, role, entry, review: 'mechanical', scenarios: [] };
}

export function parseFanoutManifest(rawInput) {
  const data = typeof rawInput === 'string' ? JSON.parse(rawInput) : rawInput;
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('fanout manifest must be a JSON object');
  }
  const name = String(data.name || data.change || '').trim();
  if (!name || !VALID_SLUG.test(name)) {
    throw new Error(`invalid fanout manifest name "${name}" (expected [a-z0-9][a-z0-9_-]{1,48})`);
  }
  const rawSlices = Array.isArray(data.slices) ? data.slices : (Array.isArray(data.tasks) ? data.tasks : []);
  if (!rawSlices.length) throw new Error('fanout manifest must define a non-empty `slices` array');
  const slices = rawSlices.map(normalizeSlice);
  const ids = new Set();
  const errors = [];
  for (const s of slices) {
    if (ids.has(s.id)) errors.push(`DUPLICATE_SLICE_ID ${s.id}`);
    ids.add(s.id);
    if (!s.scope.length) errors.push(`MISSING_SCOPE ${s.id}: slice needs non-empty scope[]`);
    if (!s.verify) errors.push(`MISSING_VERIFY ${s.id}: slice needs executable verify command`);
    else {
      const proved = proveVerifyCommand(s.verify);
      if (!proved.ok) errors.push(`UNPROVABLE_VERIFY ${s.id}: ${proved.reason}`);
    }
  }
  for (const s of slices) {
    for (const dep of [...s.depends, ...s.uses]) {
      if (dep === s.id) errors.push(`SELF_DEP ${s.id}`);
      else if (!ids.has(dep)) errors.push(`UNKNOWN_DEP ${s.id}: ${dep}`);
    }
  }
  const estimatedDiffLines = typeof data.estimatedDiffLines === 'number' && Number.isFinite(data.estimatedDiffLines)
    ? data.estimatedDiffLines
    : null;
  return {
    name,
    base: typeof data.base === 'string' && data.base.trim() ? data.base.trim() : null,
    estimatedDiffLines,
    slices,
    errors,
  };
}

export function evaluateFanout(manifest, { cwd = process.cwd() } = {}) {
  const parsed = manifest?.slices && Array.isArray(manifest.errors) ? manifest : parseFanoutManifest(manifest);
  const concurrency = assessConcurrency(parsed.slices, {
    mode: 'light',
    model: LIVE_MODEL,
    estimatedDiffLines: parsed.estimatedDiffLines,
  });
  const allScopes = [...new Set(parsed.slices.flatMap((s) => s.scope))];
  const repoRoot = repoTopLevel(cwd);
  const originRoot = repoRoot ? (primaryWorktree(repoRoot) || repoRoot) : null;
  const baseRef = parsed.base || (repoRoot ? defaultBranchOf(repoRoot) : null) || 'main';
  const radar = repoRoot ? detectWorktreeOverlaps({ cwd: repoRoot, base: baseRef, targetFiles: allScopes }) : { overlaps: [] };

  const ok = parsed.errors.length === 0;
  const recommendation = ok ? concurrency.recommend : 'invalid';
  recordEvent('fanout_eval', {
    tier: '2',
    verdict: recommendation,
    ok,
    reasonCode: ok ? concurrency.reason : 'invalid_manifest',
    count: parsed.slices.length,
    repo: originRoot || cwd,
  }, { cwd: originRoot || cwd });

  return {
    ok,
    name: parsed.name,
    base: baseRef,
    recommendation,
    concurrency,
    errors: parsed.errors,
    worktreeOverlaps: radar.overlaps,
    nextAction: !ok
      ? 'Fix manifest errors before dispatching.'
      : (recommendation === 'parallel'
        ? `Parallel fanout justified (${concurrency.reason}; netSpeedup=${concurrency.netSpeedup}x${concurrency.contextHygiene ? ', context-hygiene' : ''}). Run \`pipeline-run.mjs fanout <manifest>\` to execute.`
        : `Serial Tier 2 recommended (${concurrency.reason}; netSpeedup=${concurrency.netSpeedup}x < ${concurrency.thresholds.minNetSpeedup}x). Execute sequentially in one linked worktree (or pass --force to override).`),
  };
}

export function renderFanoutTasksMarkdown(parsed) {
  const lines = [`# Tasks: ${parsed.name} (Zero-Spec Fanout)`, ''];
  parsed.slices.forEach((s, idx) => {
    lines.push(`- [ ] 1.${idx + 1} ${s.id} ${s.title}`);
    lines.push(`  - Depends on: ${s.depends.length ? s.depends.join(', ') : 'none'}`);
    if (s.uses.length) lines.push(`  - Uses: ${s.uses.join(', ')}`);
    lines.push(`  - Write scope: ${s.scope.join(', ')}`);
    lines.push(`  - Entry: ${s.entry || s.scope[0]}`);
    lines.push(`  - Est: ${s.est}`);
    lines.push('  - Review: mechanical');
    if (s.riskSurface.length) lines.push(`  - Risk-surface: ${s.riskSurface.join(', ')}`);
    lines.push(`  - Verify with: \`${s.verify}\``);
  });
  return `${lines.join('\n')}\n`;
}

export function materializeFanoutChange(parsed, repoRoot) {
  const changeDir = path.join(repoRoot, 'openspec', 'changes', parsed.name);
  fs.mkdirSync(changeDir, { recursive: true });
  fs.writeFileSync(path.join(changeDir, '.openspec.yaml'), 'schema: paseo-tier2\nfanout: true\n');
  fs.writeFileSync(path.join(changeDir, 'tasks.md'), renderFanoutTasksMarkdown(parsed));
  return changeDir;
}

export async function runFanout({
  manifest, cwd = process.cwd(), dryRun = false, force = false,
  workerCap = 3, maxSteers = 1, strictOracle = false, base = null,
  pollTimeoutSec = 600, timeoutMs = 1_800_000, driver = null,
} = {}) {
  const parsed = manifest?.slices && Array.isArray(manifest.errors) ? manifest : parseFanoutManifest(manifest);
  const evaluation = evaluateFanout(parsed, { cwd });
  if (!evaluation.ok) {
    return { ok: false, stage: 'eval', evaluation, error: evaluation.errors.join('; ') };
  }
  if (evaluation.recommendation !== 'parallel' && !force) {
    return {
      ok: false,
      stage: 'roi_gate',
      evaluation,
      error: `fanout ROI gate recommends serial Tier 2 (${evaluation.concurrency.reason}; netSpeedup=${evaluation.concurrency.netSpeedup}x). Pass --force to override.`,
    };
  }
  const repoRoot = repoTopLevel(cwd);
  if (!repoRoot) return { ok: false, stage: 'repo', evaluation, error: `not a git repository: ${cwd}` };
  const originRoot = primaryWorktree(repoRoot) || repoRoot;
  const baseRef = base || parsed.base || defaultBranchOf(originRoot) || 'main';

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      stage: 'dry_run',
      name: parsed.name,
      base: baseRef,
      evaluation,
      wouldDispatch: parsed.slices.filter((s) => s.depends.length === 0).map((s) => s.id).slice(0, workerCap),
    };
  }

  // Materialize the Zero-Spec fanout manifest exclusively inside an isolated `integration/<name>`
  // worktree branched from `baseRef` so the primary checkout / default branch is never mutated.
  const intBranch = `integration/${parsed.name}`;
  let intWorktree = worktreeForBranch(originRoot, intBranch);
  const existingWorktree = Boolean(intWorktree);
  if (!intWorktree) {
    const wtRoot = path.join(originRoot, '.claude', 'worktrees');
    fs.mkdirSync(wtRoot, { recursive: true });
    intWorktree = path.join(wtRoot, `integration-${parsed.name}`);
    const branchExists = runGit(originRoot, ['rev-parse', '--verify', '--quiet', `refs/heads/${intBranch}`]).status === 0;
    const addArgs = branchExists
      ? ['worktree', 'add', '-q', intWorktree, intBranch]
      : ['worktree', 'add', '-q', '-b', intBranch, intWorktree, baseRef];
    const addRes = runGit(originRoot, addArgs);
    if (addRes.status !== 0) {
      return { ok: false, stage: 'prepare_integration', evaluation, error: `failed to create ${intBranch}: ${(addRes.stderr || addRes.stdout || '').trim()}` };
    }
  }
  const intReal = fs.realpathSync(intWorktree);
  // Guard against overwriting uncommitted edits, unrelated staged files, or prior fanout/OpenSpec progress.
  const intPorcelain = filterDirtyPorcelain(runGit(intReal, ['status', '--porcelain=v1', '--untracked-files=all']).stdout).dirtyText;
  if (intPorcelain) {
    return { ok: false, stage: 'dirty_integration', evaluation, error: `existing ${intBranch} worktree has uncommitted/staged changes; clean or commit before running fanout` };
  }
  const targetChangeDir = path.join(intReal, 'openspec', 'changes', parsed.name);
  const existingMetaPath = path.join(targetChangeDir, '.openspec.yaml');
  const existingTasksPath = path.join(targetChangeDir, 'tasks.md');
  const renderedTasks = renderFanoutTasksMarkdown(parsed);
  if (fs.existsSync(targetChangeDir)) {
    const existingMeta = fs.existsSync(existingMetaPath) ? fs.readFileSync(existingMetaPath, 'utf8') : '';
    if (!/^fanout:\s*true\s*$/m.test(existingMeta)) {
      return { ok: false, stage: 'incompatible_reuse', evaluation, error: `${intBranch} already contains a non-fanout change at openspec/changes/${parsed.name}; choose a distinct manifest name` };
    }
    if (fs.existsSync(existingTasksPath)) {
      const existingTasks = fs.readFileSync(existingTasksPath, 'utf8');
      if (/^\s*-\s*\[x\]/im.test(existingTasks) || existingTasks !== renderedTasks) {
        return {
          ok: false,
          stage: 'existing_fanout_state',
          evaluation,
          error: `${intBranch} already has an existing fanout manifest or completed task state${existingWorktree ? ' (reused worktree)' : ''}; resume via \`pipeline-run.mjs execute ${targetChangeDir} --mode light\` or use a fresh name`,
        };
      }
    }
  }

  const changeDir = materializeFanoutChange(parsed, intReal);
  const relChange = path.relative(intReal, changeDir).split(path.sep).join('/');
  const manifestFiles = [`${relChange}/.openspec.yaml`, `${relChange}/tasks.md`];
  const statusCheck = runGit(intReal, ['status', '--porcelain=v1', '--', ...manifestFiles]);
  if (statusCheck.status === 0 && statusCheck.stdout.trim()) {
    const addM = runGit(intReal, ['add', '--', ...manifestFiles]);
    const comM = addM.status === 0
      ? runGit(intReal, ['commit', '-qm', `chore(fanout): freeze ${parsed.name} slice manifest`, '--', ...manifestFiles])
      : addM;
    if (comM.status !== 0) {
      return { ok: false, stage: 'freeze_manifest', evaluation, error: `failed to commit fanout manifest on ${intBranch}: ${(comM.stderr || comM.stdout || '').trim()}` };
    }
  }

  const execRes = await runExecute({
    changeDir,
    mode: 'light',
    workerCap,
    maxSteers,
    strictOracle,
    base: baseRef,
    pollTimeoutSec,
    timeoutMs,
    driver,
  });

  recordEvent('fanout_run', {
    tier: '2',
    ok: Boolean(execRes.ok),
    reasonCode: execRes.ok ? 'completed' : 'failed',
    count: parsed.slices.length,
    ...(typeof execRes.metrics?.durationMs === 'number' ? { durationMs: execRes.metrics.durationMs } : {}),
    ...(typeof execRes.metrics?.speedupX === 'number' ? { speedupX: execRes.metrics.speedupX } : {}),
    repo: originRoot,
  }, { cwd: originRoot });

  return { ...execRes, evaluation, fanout: true };
}
