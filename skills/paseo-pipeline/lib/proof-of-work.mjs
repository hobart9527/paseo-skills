// Concise (<60s) Proof-of-Work delivery evidence packet assembler (read-only except --write).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { emitOut } from './cli.mjs';
import { commonGitDir, defaultBranchOf, gitDirOf, parseNameStatusZ, porcelainRaw, repoTopLevel, resolveCommit, runGit } from './git.mjs';
import { emitTelemetry, readJsonObject } from './hook-core.mjs';
import { CHANGE_STATE_FILE, readIncrementalVerifyReceipt, readVerifyReceipt } from './change-state.mjs';
import { findOpenSpecChange, parseTier2Tasks, readChangeBinding, readProposalAmendments, scanScenarios } from './openspec.mjs';
import { filterDirtyPorcelain, isTestPath } from './paths.mjs';
import { activeBlockedStateInfo, findReviewSignoff, readReviewLedger } from './review-record.mjs';
import { scanRepo } from './risk-scan.mjs';
import { isFixtureTelemetryRow, summarizeUsageRows } from './scorecard.mjs';
import { fail, parseOrFail } from './worktree-ops.mjs';

const UI_FILE_RE = /\.(?:tsx|jsx|css|scss|sass|less|vue|svelte)$/i;

function walkMarkdown(dir) {
  const out = [];
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walkMarkdown(full));
    else if (e.isFile() && e.name.endsWith('.md')) out.push(full);
  }
  return out.sort();
}

function readReceiptStatus(rec, fileLabel, headSha, treeSha) {
  if (!rec) return { status: 'MISSING', file: fileLabel, receipt: null };
  const matches = rec.tip === headSha || (Boolean(treeSha) && rec.treeSha === treeSha);
  const durationMs = typeof rec.durationMs === 'number'
    ? rec.durationMs
    : Array.isArray(rec.verifyResults)
      ? rec.verifyResults.reduce((acc, r) => acc + (Number(r.durationMs) || 0), 0)
      : null;
  return {
    status: matches ? 'MATCH' : 'STALE', file: fileLabel, tip: rec.tip || null, treeSha: rec.treeSha || null,
    allVerifyPassed: Boolean(rec.allVerifyPassed), closureRequested: Boolean(rec.closureRequested),
    closureOk: rec.closureOk === undefined ? null : Boolean(rec.closureOk),
    verifyCount: Array.isArray(rec.verifyResults) ? rec.verifyResults.length : 0, durationMs,
  };
}

function collectScenarioMap(root, changeDir, changedTestFiles) {
  if (!changeDir || !fs.existsSync(changeDir)) return [];
  const declared = [...new Set(walkMarkdown(path.join(changeDir, 'specs')).flatMap((f) => scanScenarios(fs.readFileSync(f, 'utf8'))))].sort();
  if (!declared.length) return [];
  const byFile = changedTestFiles.map((rel) => {
    let text = '';
    try { text = fs.readFileSync(path.join(root, rel), 'utf8'); } catch {
      const show = runGit(root, ['show', `HEAD:${rel}`]);
      if (show.status === 0) text = show.stdout;
    }
    return { rel, ids: new Set(scanScenarios(text)) };
  });
  return declared.map((id) => ({
    id,
    testFiles: byFile.filter((f) => f.ids.has(id)).map((f) => f.rel),
  }));
}

function hasUiEvidence(root, changeDir) {
  if (!changeDir) return false;
  const ev = readJsonObject(path.join(changeDir, 'evidence.json'));
  if (ev?.scenarios && typeof ev.scenarios === 'object') {
    for (const entry of Object.values(ev.scenarios)) {
      if (!entry || typeof entry !== 'object') continue;
      if (String(entry.status || '').toUpperCase() !== 'PASS') continue;
      const art = typeof entry.artifact === 'string' ? entry.artifact.trim() : '';
      if (!art) continue;
      const abs = path.resolve(root, art);
      try { if (fs.statSync(abs).size > 0) return true; } catch {}
    }
  }
  const specFiles = walkMarkdown(path.join(changeDir, 'specs'));
  return specFiles.some((f) => {
    try { return /Acceptance waiver:/i.test(fs.readFileSync(f, 'utf8')); } catch { return false; }
  });
}

function computeDiffFootprint(root, mergeBaseSha, dirty) {
  const numArgs = dirty ? ['diff', '--numstat', '-z', mergeBaseSha] : ['diff', '--numstat', '-z', `${mergeBaseSha}...HEAD`];
  const nsArgs = dirty ? ['diff', '--no-renames', '--name-status', '-z', mergeBaseSha] : ['diff', '--no-renames', '--name-status', '-z', `${mergeBaseSha}...HEAD`];
  const numRes = runGit(root, numArgs);
  const nsRes = runGit(root, nsArgs);
  const files = new Map();
  if (nsRes.status === 0) {
    for (const e of parseNameStatusZ(nsRes.stdout)) files.set(e.file, { file: e.file, status: e.status, additions: 0, deletions: 0 });
  }
  if (numRes.status === 0) {
    for (const rec of numRes.stdout.split('\0').filter(Boolean)) {
      const m = rec.match(/^(\d+|-)\t(\d+|-)\t(.+)$/);
      if (!m) continue;
      const add = m[1] === '-' ? 0 : Number(m[1]);
      const del = m[2] === '-' ? 0 : Number(m[2]);
      const file = m[3];
      const existing = files.get(file) || { file, status: 'M', additions: 0, deletions: 0 };
      existing.additions = add;
      existing.deletions = del;
      files.set(file, existing);
    }
  }
  const byDir = new Map();
  let additions = 0;
  let deletions = 0;
  for (const info of files.values()) {
    additions += info.additions;
    deletions += info.deletions;
    const parts = info.file.split('/');
    const top = parts.length > 1 ? parts[0] : '.';
    const cur = byDir.get(top) || { dir: top, files: 0, additions: 0, deletions: 0 };
    cur.files += 1;
    cur.additions += info.additions;
    cur.deletions += info.deletions;
    byDir.set(top, cur);
  }
  return {
    fileCount: files.size,
    fileList: [...files.keys()].sort(),
    additions,
    deletions,
    byTopDir: [...byDir.values()].sort((a, b) => b.files - a.files || a.dir.localeCompare(b.dir)),
  };
}

function readBranchTelemetrySummary(branch, telemetryFile = null) {
  const file = telemetryFile
    ? path.resolve(telemetryFile)
    : (process.env.PIPELINE_TELEMETRY_FILE || path.join(process.env.PASEO_HOME || path.join(os.homedir(), '.paseo'), 'harness-metrics.jsonl'));
  if (!fs.existsSync(file)) return null;
  let delegatedTurns = 0;
  let turns = 0;
  let waveDispatches = 0;
  let queuedDispatches = 0;
  const branchRows = [];
  try {
    const raw = fs.readFileSync(file, 'utf8');
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let r;
      try { r = JSON.parse(line); } catch { continue; }
      if (isFixtureTelemetryRow(r)) continue;
      if (branch && r.branch !== branch) continue;
      branchRows.push(r);
      if (r.event === 'change_turn_audit') { turns += 1; if (r.delegated) delegatedTurns += 1; }
      else if (r.event === 'wave_dispatch') { waveDispatches += 1; if (r.dispatchMode === 'queued_dag') queuedDispatches += 1; }
    }
  } catch { return null; }
  const usage = summarizeUsageRows(branchRows);
  if (!turns && !waveDispatches && usage.usageSamples === 0 && usage.avgTurnDurationMs === null) return null;
  return {
    turns,
    delegatedTurns,
    waveDispatches,
    queuedDispatches,
    ...(usage.usageSamples > 0 || usage.avgTurnDurationMs !== null ? {
      usageSamples: usage.usageSamples,
      peakContextPct: usage.peakContextPct,
      estCostUsd: usage.totalCostUsd,
      avgTurnDurationMs: usage.avgTurnDurationMs,
    } : {}),
  };
}

export function buildProofOfWork({ base = null, cwd = process.cwd(), telemetryFile = null } = {}) {
  const targetCwd = path.resolve(cwd || process.cwd());
  const root = repoTopLevel(targetCwd);
  if (!root) fail(`not a git repository: ${targetCwd}`, 3);
  const gitDir = gitDirOf(root);
  const commonDir = commonGitDir(root);
  const baseRef = base || defaultBranchOf(root) || 'main';
  const baseSha = resolveCommit(root, baseRef);
  if (!baseSha) fail(`invalid base ref: ${baseRef}`, 2);
  const headSha = resolveCommit(root, 'HEAD');
  if (!headSha) fail(`cannot resolve HEAD in ${root}`, 2);
  const branch = runGit(root, ['symbolic-ref', '--short', '-q', 'HEAD']).stdout.trim() || 'detached';
  const treeRes = runGit(root, ['rev-parse', '--verify', 'HEAD^{tree}']);
  const treeSha = treeRes.status === 0 ? treeRes.stdout.trim() : null;
  const mbRes = runGit(root, ['merge-base', baseSha, headSha]);
  const mergeBaseSha = mbRes.status === 0 && mbRes.stdout.trim() ? mbRes.stdout.trim() : baseSha;
  const commitsRes = runGit(root, ['rev-list', '--count', `${mergeBaseSha}..${headSha}`]);
  const commitsAhead = commitsRes.status === 0 ? Number(commitsRes.stdout.trim()) || 0 : 0;

  const dirtyInfo = filterDirtyPorcelain(porcelainRaw(root));
  const clean = dirtyInfo.realDirtyLines.length === 0;
  const dirtyFiles = dirtyInfo.realDirtyLines.map((l) => l.slice(3).trim());

  const binding = readChangeBinding(gitDir);
  const foundChange = findOpenSpecChange({ cwd: root, root, base: baseRef });
  const changeDir = foundChange && !foundChange.error && foundChange.mode !== 'none' ? foundChange.dir : null;
  const bindingMode = binding?.mode === 'openspec' ? 'openspec' : binding?.mode === 'none' ? 'lite' : 'unbound';
  const amendmentText = changeDir ? readProposalAmendments(changeDir) : '';
  const amendmentCount = binding?.amendmentCount ?? (amendmentText ? (amendmentText.match(/^-\s+/gm) || []).length : 0);

  const footprint = computeDiffFootprint(root, mergeBaseSha, !clean);
  const changedTestFiles = footprint.fileList.filter((f) => isTestPath(f));

  let tasks = { done: 0, total: 0, deferred: 0, uncheckedIds: [] };
  if (changeDir && fs.existsSync(path.join(changeDir, 'tasks.md'))) {
    const parsedTasks = parseTier2Tasks(fs.readFileSync(path.join(changeDir, 'tasks.md'), 'utf8'));
    const active = parsedTasks.filter((t) => !t.deferred);
    tasks = {
      done: active.filter((t) => t.checked).length,
      total: active.length,
      deferred: parsedTasks.length - active.length,
      uncheckedIds: active.filter((t) => !t.checked).map((t) => t.id),
    };
  }
  const scenarios = collectScenarioMap(root, changeDir, changedTestFiles);

  const stateFile = path.join(gitDir, CHANGE_STATE_FILE);
  const mainReceipt = readReceiptStatus(readVerifyReceipt(gitDir), stateFile, headSha, treeSha);
  const incObj = readIncrementalVerifyReceipt(gitDir);
  const incReceipt = incObj ? readReceiptStatus(incObj, stateFile, headSha, treeSha) : null;

  const risk = scanRepo({ cwd: root, base: baseSha, head: clean ? headSha : null, workingTree: !clean, binding });
  const ledger = readReviewLedger([commonDir, gitDir]).filter((e) => (e.branch || 'detached') === branch);
  const reviews = ledger.map((e) => ({
    ts: e.ts || null,
    sha: e.sha || null,
    reviewer: e.reviewer || null,
    verdict: e.verdict || null,
    counts: e.counts || null,
    incremental: Boolean(e.incremental),
    reason: e.reason || '',
  }));
  const signoff = findReviewSignoff({ cwd: root, changeDir, sha: headSha, baseRef: baseSha, mode: 'tier2' });
  const signoffOk = Boolean(signoff && ['PASS', 'HUMAN_ACCEPT'].includes(String(signoff.verdict || '').toUpperCase()));
  const blockedState = activeBlockedStateInfo({ cwd: root, mode: 'tier2', branch, gitDirs: [commonDir, gitDir] });
  let unresolvedFinalBlocked = 0;
  for (const e of ledger) {
    if (e.mode !== 'tier2' || e.incremental === true) continue;
    const v = String(e.verdict || '').toUpperCase();
    if (v === 'PASS' || v === 'HUMAN_ACCEPT') unresolvedFinalBlocked = 0;
    else if (v === 'BLOCKED') unresolvedFinalBlocked += 1;
  }
  const signoffIsBlocked = String(signoff?.verdict || '').toUpperCase() === 'BLOCKED';
  const unresolvedBlockedCount = Math.max(unresolvedFinalBlocked, blockedState.count, signoffIsBlocked ? 1 : 0);

  const warnings = [];
  if (!clean) warnings.push({ code: 'DIRTY_WORKTREE', severity: 'blocking', message: `Working tree has ${dirtyFiles.length} uncommitted file(s).` });
  if (mainReceipt.status === 'MISSING') warnings.push({ code: 'VERIFY_MISSING', severity: 'blocking', message: `No ${CHANGE_STATE_FILE} verify receipt found.` });
  else if (mainReceipt.status === 'STALE') warnings.push({ code: 'VERIFY_STALE', severity: 'blocking', message: `Verify receipt targets ${String(mainReceipt.tip || '').slice(0, 7)}, not HEAD ${headSha.slice(0, 7)}.` });
  else if (!mainReceipt.allVerifyPassed) warnings.push({ code: 'VERIFY_FAILED', severity: 'blocking', message: 'HEAD verify receipt did not pass all verification commands.' });
  else if (mainReceipt.closureRequested !== true || mainReceipt.closureOk !== true) {
    warnings.push({ code: 'VERIFY_CLOSURE_MISSING', severity: 'blocking', message: `HEAD verify receipt lacks passing --closure gate (closureRequested=${mainReceipt.closureRequested}, closureOk=${mainReceipt.closureOk}).` });
  }
  if (risk.reviewRequired && !signoffOk) {
    warnings.push({ code: 'REVIEW_UNSATISFIED', severity: 'blocking', message: `risk-scan requires review (${risk.reviewTriggers.join(', ')}), but no valid PASS/HUMAN_ACCEPT signoff matches HEAD.` });
  } else if (unresolvedBlockedCount > 0 && !signoffOk) {
    warnings.push({
      code: 'REVIEW_BLOCKED_UNRESOLVED',
      severity: 'blocking',
      message: `Branch has ${unresolvedBlockedCount} unresolved BLOCKED review round(s) in ledger without a matching PASS/HUMAN_ACCEPT signoff at HEAD.`,
    });
  }
  if (tasks.uncheckedIds.length > 0) {
    warnings.push({ code: 'INCOMPLETE_TASKS', severity: 'blocking', message: `Unchecked OpenSpec tasks: ${tasks.uncheckedIds.join(', ')}.` });
  }
  const uiFiles = footprint.fileList.filter((f) => UI_FILE_RE.test(f));
  if (uiFiles.length > 0 && !hasUiEvidence(root, changeDir)) {
    warnings.push({ code: 'UI_EVIDENCE_MISSING', severity: 'blocking', message: `Changed UI file(s) (${uiFiles.slice(0, 4).join(', ')}) lack evidence.json artifact or spec waiver.` });
  }

  const telemetrySummary = readBranchTelemetrySummary(branch, telemetryFile);
  const readyToShip = warnings.every((w) => w.severity !== 'blocking');

  return {
    identity: {
      branch,
      base: baseRef,
      baseSha,
      headSha,
      commitsAhead,
      clean,
      dirtyFiles,
      bindingMode,
      change: foundChange?.name || binding?.change || null,
      liteReason: binding?.mode === 'none' ? (binding.reason || null) : null,
      strictTdd: Boolean(binding?.strictTdd),
      amendmentCount,
    },
    contract: { tasks, scenarios },
    verify: { main: mainReceipt, incremental: incReceipt },
    riskAndReview: {
      reviewRequired: Boolean(risk.reviewRequired),
      reviewTriggers: risk.reviewTriggers || [],
      classes: risk.classes || [],
      hits: (risk.hits || []).map((h) => ({ class: h.class, file: h.file, reason: h.reason })),
      reviews,
      signoff: signoff ? { ok: signoffOk, verdict: signoff.verdict || null, reviewer: signoff.reviewer || null, sha: signoff.sha || null } : { ok: false, verdict: null, reviewer: null, sha: null },
    },
    diffFootprint: {
      fileCount: footprint.fileCount,
      additions: footprint.additions,
      deletions: footprint.deletions,
      byTopDir: footprint.byTopDir,
    },
    telemetrySummary,
    warnings,
    readyToShip,
  };
}

export function renderProofOfWorkMarkdown(pow) {
  const { identity: id, contract, verify, riskAndReview: rr, diffFootprint: df, warnings } = pow;
  const lines = [
    `# Proof-of-Work: \`${id.branch}\` → \`${id.base}\``,
    ``,
    `**Ready to ship:** ${pow.readyToShip ? 'YES (machine checks clean)' : `NO (${warnings.length} gap(s))`}`,
    ``,
    `## 1. Identity`,
    `- **HEAD:** \`${id.headSha.slice(0, 7)}\` (base \`${id.baseSha.slice(0, 7)}\`, commits ahead: ${id.commitsAhead}, clean: ${id.clean})`,
    `- **Binding:** \`${id.bindingMode}\`${id.change ? ` (\`${id.change}\`)` : ''}${id.liteReason ? ` — ${id.liteReason}` : ''}${id.amendmentCount ? `, amendments=${id.amendmentCount}` : ''}`,
    ``,
    `## 2. Contract & SCEN Traceability`,
    `- **tasks.md:** ${contract.tasks.done}/${contract.tasks.total} done${contract.tasks.uncheckedIds.length ? ` (unchecked: ${contract.tasks.uncheckedIds.join(', ')})` : ''}`,
  ];
  if (contract.scenarios.length) {
    for (const s of contract.scenarios) lines.push(`  - \`${s.id}\`: ${s.testFiles.length ? s.testFiles.join(', ') : '**UNTRACED**'}`);
  } else {
    lines.push(`  - (no declared SCEN-* scenarios)`);
  }
  const m = verify.main;
  lines.push(
    ``,
    `## 3. Outer Gate Verify Receipt`,
    `- **Main receipt:** \`${m.status}\`${m.status !== 'MISSING' ? ` (allVerifyPassed=${m.allVerifyPassed}, closureRequested=${m.closureRequested}, closureOk=${m.closureOk}, durationMs=${m.durationMs ?? 'n/a'})` : ''}`,
    ...(verify.incremental ? [`- **Incremental receipt:** \`${verify.incremental.status}\` (allVerifyPassed=${verify.incremental.allVerifyPassed})`] : []),
    ``,
    `## 4. Risk Scan & Review Ledger`,
    `- **reviewRequired:** ${rr.reviewRequired}${rr.reviewTriggers.length ? ` ([${rr.reviewTriggers.join(', ')}])` : ''}`,
    `- **Signoff:** ${rr.signoff.ok ? `${rr.signoff.verdict} by ${rr.signoff.reviewer || 'human'} @ \`${String(rr.signoff.sha || '').slice(0, 7)}\`` : 'NONE'}`,
    `- **Rounds (${rr.reviews.length}):**`,
    ...rr.reviews.map((r) => `  - \`${String(r.sha || '').slice(0, 7)}\` ${r.verdict} (${r.reviewer || 'human'}${r.incremental ? ', incremental' : ''}${r.counts ? `, P0=${r.counts.p0}/P1=${r.counts.p1}/P2=${r.counts.p2}` : ''})`),
    ``,
    `## 5. Diff Footprint`,
    `- **Totals:** ${df.fileCount} files (+${df.additions} / -${df.deletions})`,
    ...df.byTopDir.map((d) => `  - \`${d.dir}\`: ${d.files} file(s), +${d.additions}/-${d.deletions}`),
    ...(pow.telemetrySummary ? [`- **Telemetry:** ${[
      `turns=${pow.telemetrySummary.turns}`,
      `delegated=${pow.telemetrySummary.delegatedTurns}`,
      `waves=${pow.telemetrySummary.waveDispatches}`,
      `queued=${pow.telemetrySummary.queuedDispatches}`,
      ...(pow.telemetrySummary.peakContextPct !== undefined && pow.telemetrySummary.peakContextPct !== null ? [`peakContextPct=${pow.telemetrySummary.peakContextPct.toFixed(1)}%`] : []),
      ...(pow.telemetrySummary.estCostUsd !== undefined && pow.telemetrySummary.estCostUsd !== null ? [`estCostUsd=$${pow.telemetrySummary.estCostUsd.toFixed(4)}`] : []),
      ...(pow.telemetrySummary.avgTurnDurationMs !== undefined && pow.telemetrySummary.avgTurnDurationMs !== null ? [`avgTurnDurationMs=${pow.telemetrySummary.avgTurnDurationMs}ms`] : []),
    ].join(', ')}`] : []),
    ``,
    `## 6. Gaps & Warnings`,
    ...(warnings.length ? warnings.map((w) => `- **[${w.code}]** (${w.severity}): ${w.message}`) : ['- None.']),
  );
  return lines.join('\n');
}

export function runProofOfWork(argv = []) {
  const parsed = parseOrFail({ cwd: 'value', write: 'value', json: 'boolean' }, argv);
  if (parsed.positional.length > 1) fail('Usage: pipeline-run.mjs proof-of-work [<base>] [--cwd <dir>] [--write <file>] [--json]', 2);
  const data = buildProofOfWork({
    base: parsed.positional[0] || null,
    cwd: parsed.options.cwd || process.cwd(),
  });
  emitTelemetry({ event: 'proof_of_work', ok: true, readyToShip: data.readyToShip, warningCount: data.warnings.length, branch: data.identity.branch, cwd: path.resolve(parsed.options.cwd || process.cwd()) });
  const md = renderProofOfWorkMarkdown(data);
  if (parsed.options.write) {
    const outPath = path.resolve(parsed.options.write);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${md}\n`, 'utf8');
  }
  emitOut(parsed.options.json, data, () => console.log(md));
  return 0;
}
