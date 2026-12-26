// Script-first Entropy GC: dry-run by default; --apply cleans only provably safe residue.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { emitOut } from './cli.mjs';
import { defaultBranchOf, listWorktreesMaybe, porcelainRaw, repoTopLevel, runGit } from './git.mjs';
import { emitTelemetry, readJsonObject } from './hook-core.mjs';
import { filterDirtyPorcelain, realOrResolved } from './paths.mjs';
import { fail, parseOrFail } from './worktree-ops.mjs';

const DEFAULT_BRANCHES = new Set(['main', 'master']);

function loadControlState() {
  const filePath = process.env.PIPELINE_CONTROL_STATE_FILE || path.join(process.env.PASEO_HOME || path.join(os.homedir(), '.paseo'), 'pipeline-control-state.json');
  let sizeBytes = 0;
  try { sizeBytes = fs.statSync(filePath).size; } catch {}
  const raw = readJsonObject(filePath) || {};
  const counts = Object.fromEntries(['agents', 'reviews', 'leases', 'queue', 'continuations'].map((k) => [k, Object.keys(raw[k] || {}).length]));
  return { filePath, sizeBytes, counts, raw };
}

function isTmpReviewSnapshot(wtPath) {
  const norm = realOrResolved(wtPath).replace(/\\/g, '/');
  const tmpNorm = realOrResolved(os.tmpdir()).replace(/\\/g, '/').replace(/\/+$/, '');
  return (norm.startsWith(`${tmpNorm}/`) || /^\/(?:private\/)?tmp\//.test(norm)) && /\/paseo-review-/.test(norm);
}

const mtimeMsOf = (target) => { try { return fs.statSync(target).mtimeMs; } catch { return 0; } };

function listUnarchivedChanges(repoRoot) {
  try {
    return fs.readdirSync(path.join(repoRoot, 'openspec', 'changes'), { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name !== 'archive' && !e.name.startsWith('.'))
      .map((e) => e.name).sort();
  } catch { return []; }
}

export function runEntropyGcData({ repo = process.cwd(), apply = false, ttlMin = 60, now = Date.now() } = {}) {
  const root = repoTopLevel(path.resolve(repo));
  if (!root) fail(`not a git repository: ${repo}`, 3);
  const realRoot = realOrResolved(root);
  const defBranch = defaultBranchOf(root) || 'main';
  const ttlMs = Math.max(0, Number(ttlMin) || 60) * 60_000;
  const controlState = loadControlState();

  const activeAgentPaths = new Set();
  for (const a of Object.values(controlState.raw.agents || {})) {
    if (!a) continue;
    if (a.activeWorktree) activeAgentPaths.add(realOrResolved(a.activeWorktree));
    if (a.inTurn) for (const p of [a.wtRoot, a.cwd]) if (p) activeAgentPaths.add(realOrResolved(p));
  }
  const activeReviewPaths = new Set();
  for (const r of Object.values(controlState.raw.reviews || {})) {
    if (r?.status !== 'running') continue;
    if (r.reviewWorktree) activeReviewPaths.add(realOrResolved(r.reviewWorktree));
    if (r.sourceWorktree) activeAgentPaths.add(realOrResolved(r.sourceWorktree));
  }

  const worktrees = listWorktreesMaybe(root);
  const mergedWorktrees = [];
  const skippedWorktrees = [];
  const staleSnapshots = [];
  const removed = { mergedWorktrees: [], staleSnapshots: [], prunedMetadata: false };

  for (const w of worktrees) {
    if (!w.path) continue;
    const realWt = realOrResolved(w.path);
    if (realWt === realRoot) continue;
    const exists = fs.existsSync(w.path);

    if (!w.branch && isTmpReviewSnapshot(w.path)) {
      if (activeReviewPaths.has(realWt)) { skippedWorktrees.push({ path: w.path, reason: 'active-review' }); continue; }
      const ageMs = exists ? Math.max(0, now - mtimeMsOf(w.path)) : ttlMs + 1;
      if (ageMs >= ttlMs) {
        staleSnapshots.push({ path: w.path, ageMin: Math.round(ageMs / 60_000), exists });
        if (apply && (!exists || runGit(root, ['worktree', 'remove', w.path]).status === 0)) removed.staleSnapshots.push(w.path);
      }
      continue;
    }

    if (!w.branch || DEFAULT_BRANCHES.has(w.branch) || !exists) continue;
    if (activeAgentPaths.has(realWt)) { skippedWorktrees.push({ path: w.path, branch: w.branch, reason: 'active-agent' }); continue; }
    if (filterDirtyPorcelain(porcelainRaw(w.path)).realDirtyLines.length > 0) { skippedWorktrees.push({ path: w.path, branch: w.branch, reason: 'dirty' }); continue; }
    if (runGit(w.path, ['merge-base', '--is-ancestor', 'HEAD', defBranch]).status !== 0) { skippedWorktrees.push({ path: w.path, branch: w.branch, reason: 'unmerged' }); continue; }
    mergedWorktrees.push({ path: w.path, branch: w.branch });
    if (apply && runGit(root, ['worktree', 'remove', w.path]).status === 0) removed.mergedWorktrees.push(w.path);
  }

  if (apply && (removed.staleSnapshots.length > 0 || worktrees.some((w) => w.prunable))) {
    removed.prunedMetadata = runGit(root, ['worktree', 'prune']).status === 0;
  }
  return {
    ok: true, mode: apply ? 'apply' : 'dry-run', repo: realRoot, defaultBranch: defBranch,
    ttlMin: Math.max(0, Number(ttlMin) || 60),
    candidates: { mergedWorktrees, staleSnapshots },
    skippedWorktrees,
    advisories: { unarchivedChangesOnDefault: listUnarchivedChanges(root), controlState: { filePath: controlState.filePath, sizeBytes: controlState.sizeBytes, counts: controlState.counts } },
    ...(apply ? { removed } : {}),
  };
}

export function runEntropyGc(argv = []) {
  const parsed = parseOrFail({ repo: 'value', cwd: 'value', apply: 'boolean', 'ttl-min': 'value', json: 'boolean' }, argv);
  if (parsed.positional.length) fail('Usage: pipeline-run.mjs entropy-gc [--repo <path>] [--apply] [--ttl-min <n>] [--json]', 2);
  const ttlMin = parsed.options['ttl-min'] !== undefined ? Number(parsed.options['ttl-min']) : 60;
  if (!Number.isFinite(ttlMin) || ttlMin < 0) fail('--ttl-min must be a non-negative number', 2);
  const data = runEntropyGcData({ repo: parsed.options.repo || parsed.options.cwd || process.cwd(), apply: Boolean(parsed.options.apply), ttlMin });
  emitTelemetry({ event: 'entropy_gc', ok: true, mode: data.mode, mergedWorktrees: data.candidates.mergedWorktrees.length, staleSnapshots: data.candidates.staleSnapshots.length, unarchivedChanges: data.advisories.unarchivedChangesOnDefault.length, cwd: data.repo });
  emitOut(parsed.options.json, data, () => {
    console.log(`[entropy-gc] mode=${data.mode} repo=${data.repo} default=${data.defaultBranch} ttlMin=${data.ttlMin}`);
    console.log(`  mergedWorktrees=${data.candidates.mergedWorktrees.length} staleSnapshots=${data.candidates.staleSnapshots.length} skipped=${data.skippedWorktrees.length}`);
    for (const w of data.candidates.mergedWorktrees) console.log(`  - merged: ${w.branch} (${w.path})`);
    for (const s of data.candidates.staleSnapshots) console.log(`  - snapshot: ${s.path} (age=${s.ageMin}m${s.exists ? '' : ', missing'})`);
    if (data.advisories.unarchivedChangesOnDefault.length) console.log(`  advisory unarchivedChanges: ${data.advisories.unarchivedChangesOnDefault.join(', ')}`);
    console.log(`  advisory controlState: ${data.advisories.controlState.sizeBytes}B ${JSON.stringify(data.advisories.controlState.counts)}`);
    if (data.removed) console.log(`  removed: worktrees=${data.removed.mergedWorktrees.length} snapshots=${data.removed.staleSnapshots.length} pruned=${data.removed.prunedMetadata}`);
  });
  return 0;
}
