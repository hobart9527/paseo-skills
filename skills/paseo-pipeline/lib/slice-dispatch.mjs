// Atomic 1-call Tier 2 micro-slice dispatch & landing (single default concurrent track).
import fs from 'node:fs';
import path from 'node:path';
import { runGit, repoTopLevel, primaryWorktree, defaultBranchOf, listWorktreesMaybe, gitDirOf, resolveCommit, detectWorktreeOverlaps } from './git.mjs';
import { normalizeRelPath, readWorktreeBranch, writeTaskGuard, clearTaskGuard, readTaskGuard, isPathWithinScopes, pathsOverlap, emitTelemetry } from './hook-core.mjs';
import { IMPLEMENTER_ROLES } from './roles.mjs';
import { discoverIncrementalVerifyCommands, isStaticVerifyCommand, proveVerifyCommand, runVerifyCommand } from './verify-runner.mjs';
import { loadRepoMap, summarizeScopeSymbols, summarizeImportedSignatures, extractScopeReadDependencies, walkRepoFiles } from './code-context.mjs';
import { ensureLocalWorkspace, dispatchPaseoAgent, archiveLocalWorkspaceForPath } from './paseo.mjs';
import { loadHarnessConfig, matchHarnessDomains } from './harness-config.mjs';
import { isTestPath, isDocPath, filterDirtyPorcelain } from './paths.mjs';
import { findOpenSpecChange, validateOpenSpecChange, readOpenSpecContract, readChangeBinding, writeChangeBinding, checkContractStructure, markTaskCompleted, parseTier2Tasks, computeSpecHash, checkSpecIntegrity, scanScenarios, readProjectConstitution, isStrictTddEnabled } from './openspec.mjs';

const VALID_ROLES = new Set([...IMPLEMENTER_ROLES, 'ceshi']);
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

function contractBriefBlock(openSpec, taskId) {
  if (!openSpec) return [];
  return [
    '', '## OpenSpec Change Contract',
    `- Change: \`openspec/changes/${openSpec.name}/\` (do not edit contract files inside a worker; coordinator uses amend-change for <=2 same-target refinements)`,
    ...(taskId ? [`- Assigned task: \`${taskId}\``] : []),
    ...(openSpec.scenarios?.length ? [`- Scenarios: ${openSpec.scenarios.join(', ')}`] : []),
    ...(openSpec.specs ? ['', openSpec.specs] : []),
    ...(openSpec.taskBlock ? ['', '#### Assigned Task', openSpec.taskBlock] : []),
  ];
}

function buildSliceBrief({ slug, goal, role = 'gongbu', branch, baseBranch, scopes, verifyCommands, harnessCfg, repoRoot, constitutionRoot = repoRoot, openSpec = null, taskId = null }) {
  const repoMap = loadRepoMap(repoRoot, 2200);
  const preWalked = scopes.length ? walkRepoFiles(repoRoot, 250) : null;
  const scopeOutline = scopes.length ? summarizeScopeSymbols(repoRoot, scopes, 1400, preWalked) : '';
  const importedSigs = scopes.length ? summarizeImportedSignatures(repoRoot, scopes, 1200, preWalked) : '';
  const constitution = readProjectConstitution(constitutionRoot, 2000);
  return [
    `# Tier 2 Slice: ${slug}`, '', `## Goal`, goal, '',
    `## Frozen Slice Contract`, `- Branch: \`${branch}\` (base: \`${baseBranch}\`)`,
    `- Write scope (enforced by PreToolUse guard): ${scopes.join(', ')}`,
    ...(verifyCommands.length ? [`- Verify commands:\n${verifyCommands.map((c) => `  - \`${c}\``).join('\n')}`] : []),
    ...(harnessCfg?.verify?.invariants?.length ? [`- Repo invariants: ${harnessCfg.verify.invariants.join(' ; ')}`] : []),
    '', `## Execution Craft & Rules`,
    ...(role === 'ceshi' ? ['- **Immutable Red Oracle (`ceshi`):** Write test-only failing behavioral acceptance tests covering every claimed `SCEN-*` ID. Never edit production code. Tests MUST fail genuinely (non-zero exit, no missing deps) before implementation starts.'] : []),
    '- **Baseline-First & Behavioral Verification:** Run Verify once before editing (missing deps = env fault). For bug fixes, reproduce with a narrow Red test first; tests must exercise real behavior and fail if prod change is reverted.',
    '- **Frozen Scope & Isolation:** Stay strictly inside your Write scope and this linked worktree; never edit primary checkout or probe guard configs.',
    '- **Tool Hygiene:** Use parallel native `Read(file_path, offset, limit)`, `Grep`, and `Glob` for code inspection (large Bash outputs are truncated at 8KB by PostToolUse; reserve Bash for tests and git).',
    '- **Pre-Commit Shift-Left Self-Check:**',
    '  Before committing, verify every claimed `SCEN-*` and the 4 baseline invariants (data/money integrity, auth/security, crash/recovery, concurrency) with real-entry tests that fail if production code is reverted.',
    '- **Verify & Commit:** Iterate with `node "$PIPELINE_HOME/pipeline-run.mjs" tier2-verify ' + baseBranch + ' --working-tree --fast`. Never weaken assertions or skip tests. Run `git diff --stat`, commit cleanly with trailer `Pipeline-Role: ' + role + '`, target <=20 turns / <=60 tool calls (hard stop at 120). Do NOT merge to main or spawn nested child agents.',
    ...contractBriefBlock(openSpec, taskId),
    ...(repoMap ? ['', '## Living Repo Map', repoMap] : []),
    ...(scopeOutline ? ['', '## Scope Symbol Outline', scopeOutline] : []),
    ...(importedSigs ? ['', '## 1-Hop Imported Callee Signatures', importedSigs] : []),
    ...(constitution ? ['', '## Project Domain Constitution', constitution] : []),
  ].join('\n');
}

// Model tools may only land into an existing linked feature checkout. Never infer
// permission from a tool argument; keep manual CLI operations separate.
function featureTarget(root, base) {
  const remote = runGit(root, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']).stdout.trim();
  if (!base || ['main', 'master', remote.replace(/^origin\//, '')].includes(base) || /^(slice|task)\//.test(base)) return false;
  return listWorktreesMaybe(root).some(w => w.branch === base && fs.realpathSync(w.path) !== root);
}

const manualOnly = () => ({ ok: false, code: 43, stage: 'authorization', error: 'Plugin requires a linked non-default feature target. Default merge, cleanup and overrides require separate human approval.' });

function existingSliceCount(originRoot, baseBranch, currentBranch) {
  const names = new Set();
  for (const wt of listWorktreesMaybe(originRoot)) {
    if (wt.prunable || !wt.branch) continue;
    if (wt.branch !== currentBranch && wt.branch.startsWith('slice/')) names.add(wt.branch);
  }
  const refs = runGit(originRoot, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/slice/']);
  if (refs.status === 0) {
    for (const name of refs.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
      if (name === currentBranch || !resolveCommit(originRoot, name)) continue;
      if (runGit(originRoot, ['merge-base', '--is-ancestor', name, baseBranch]).status === 0) names.add(name);
    }
  }
  return names.size;
}

function tier2SpecGateFailure({ slug, branch, baseBranch, reasons, originRoot }) {
  const prepareCmd = `node "$PIPELINE_HOME/pipeline-run.mjs" prepare-author openspec/changes/<name> --repo ${JSON.stringify(originRoot)} --schema paseo-tier2 --scaffold`;
  const bindCmd = 'node "$PIPELINE_HOME/pipeline-run.mjs" bind-change <name>';
  const noneCmd = 'node "$PIPELINE_HOME/pipeline-run.mjs" bind-change --none "<reason>"';
  const escapeFlag = '--contract-none "<reason>"';
  return {
    ok: false, code: 45, stage: 'openspec', gate: 'tier2-spec', slug, branch, base: baseBranch, reasons,
    recovery: { prepareAuthor: prepareCmd, bindChange: bindCmd, bindNone: noneCmd, contractNone: escapeFlag },
    error: `Tier 2-Spec contract gate: ${reasons.join('; ')} without a bound OpenSpec change or --contract-none. Recover with: 1) ${prepareCmd} && ${bindCmd}; 2) opt out with ${noneCmd} or pass ${escapeFlag}.`,
  };
}

export function dispatchSlice({
  slug, goal = '', scope = [], role = 'gongbu', base = null, verify = [], worktreeRoot = null,
  cwd = process.cwd(), featureOnly = false, allowOverlap = false, prepareOnly = false, dryRun = false, cli = false, hydrateFn = null, driver = null,
  change = null, task = null, contractNone = null,
} = {}) {
  const [cleanSlug, cleanGoal, chosenRole, scopes] = [String(slug || '').trim(), String(goal || '').trim(), String(role || 'gongbu').trim().toLowerCase(), normalizeScopes(scope)];
  if (!cleanSlug || !VALID_SLUG.test(cleanSlug)) return { ok: false, code: 2, stage: 'validate', error: `invalid slice slug "${cleanSlug}" (expected [a-z0-9][a-z0-9._-]{0,47})` };
  if (!cleanGoal) return { ok: false, code: 2, stage: 'validate', error: 'dispatch-slice requires --goal "<objective>"' };
  if (!scopes.length) return { ok: false, code: 2, stage: 'validate', error: 'dispatch-slice requires non-empty --scope "<path1,path2>"' };
  if (!VALID_ROLES.has(chosenRole)) return { ok: false, code: 2, stage: 'validate', error: `invalid --role "${chosenRole}" (allowed: ${[...VALID_ROLES].join(', ')})` };
  if (chosenRole === 'ceshi') {
    const nonTestScopes = scopes.filter((s) => !isTestPath(s));
    if (nonTestScopes.length > 0) {
      return { ok: false, code: 2, stage: 'validate', error: `ceshi role may only scope test files (isTestPath); non-test path(s) rejected: ${nonTestScopes.join(', ')}` };
    }
  }

  const root = repoTopLevel(path.resolve(cwd));
  if (!root) return { ok: false, code: 3, stage: 'validate', error: `not a git repository: ${cwd}` };
  const originRoot = primaryWorktree(root) || root;
  const defBranch = defaultBranchOf(originRoot) || 'main';
  const callerBranch = root !== originRoot ? readWorktreeBranch(gitDirOf(root)) : null;
  const defaultBase = callerBranch && !callerBranch.startsWith('slice/') && callerBranch !== defBranch ? callerBranch : defBranch;
  const baseBranch = base || defaultBase;
  if (featureOnly && (allowOverlap || !featureTarget(originRoot, baseBranch))) return manualOnly();
  if (!resolveCommit(originRoot, baseBranch)) return { ok: false, code: 3, stage: 'validate', error: `cannot resolve base ref "${baseBranch}"` };

  const baseWt = listWorktreesMaybe(originRoot).find((w) => !w.prunable && w.branch === baseBranch);
  const contextRoot = baseWt?.path ? fs.realpathSync(baseWt.path) : (callerBranch === baseBranch ? root : originRoot);
  const parentBinding = readChangeBinding(gitDirOf(root)) || (baseWt?.path ? readChangeBinding(gitDirOf(baseWt.path)) : null);
  const taskId = task ? String(task).trim().toUpperCase() : null;
  const changeInfo = findOpenSpecChange({ cwd: root, root, base: baseBranch, change });
  if (changeInfo?.error) return { ok: false, code: 2, stage: 'openspec', error: changeInfo.error };
  const boundNone = changeInfo?.mode === 'none';
  let openSpec = null;
  let structure = null;
  if (changeInfo?.name) {
    const integrity = checkSpecIntegrity({ dir: changeInfo.dir, binding: parentBinding, changeName: changeInfo.name });
    if (!integrity.ok) {
      if (!dryRun) emitTelemetry({ event: 'slice_dispatch', verdict: 'spec_drift', reasonCode: 'SPEC_DRIFT', tier: '2', ok: false, stage: 'openspec', change: changeInfo.name, cwd: originRoot });
      return { ok: false, code: 47, stage: 'openspec', reasonCode: 'SPEC_DRIFT', error: integrity.error };
    }
    const validated = validateOpenSpecChange({ cwd: root, name: changeInfo.name });
    if (!validated.ok) {
      return { ok: false, code: 44, stage: 'openspec', error: `OpenSpec validate --strict failed for ${changeInfo.name}: ${validated.error}` };
    }
    const contract = readOpenSpecContract({ dir: changeInfo.dir, task: taskId });
    if (contract.error) return { ok: false, code: 2, stage: 'openspec', error: contract.error };
    structure = checkContractStructure({ dir: changeInfo.dir, repoRoot: contextRoot });
    if (!structure.ok) {
      return { ok: false, code: 46, stage: 'openspec', gate: 'contract-check', error: `OpenSpec contract check failed for ${changeInfo.name}: ${structure.errors.map((e) => e.message).join('; ')}`, structure };
    }
    openSpec = { ...changeInfo, ...contract };
  } else if (taskId) {
    return { ok: false, code: 2, stage: 'openspec', error: `--task ${taskId} requires --change <name> or a unique active OpenSpec change` };
  }
  const boundOpenSpec = parentBinding?.mode === 'openspec' && (!openSpec || parentBinding.change === openSpec.name) ? parentBinding : null;
  const boundImmutableTests = Array.isArray(boundOpenSpec?.immutableTests) ? boundOpenSpec.immutableTests : [];
  const strictTdd = Boolean(boundOpenSpec && isStrictTddEnabled(openSpec?.dir, boundOpenSpec));
  if (boundOpenSpec && chosenRole !== 'ceshi') {
    if (strictTdd && boundImmutableTests.length === 0) {
      if (!dryRun) emitTelemetry({ event: 'slice_dispatch', verdict: 'red_oracle_required', reasonCode: 'RED_ORACLE_REQUIRED', role: chosenRole, tier: '2', ok: false, stage: 'openspec', change: boundOpenSpec.change, cwd: originRoot });
      return {
        ok: false,
        code: 48,
        stage: 'openspec',
        reasonCode: 'RED_ORACLE_REQUIRED',
        error: `RED_ORACLE_REQUIRED: strict-tdd change "${boundOpenSpec.change}" has no landed ceshi Red acceptance tests yet. Dispatch a role="ceshi" test-only slice first.`,
      };
    }
    const overlappingImmutable = scopes.filter((s) => boundImmutableTests.some((t) => pathsOverlap(s, t)));
    if (overlappingImmutable.length > 0) {
      if (!dryRun) emitTelemetry({ event: 'slice_dispatch', verdict: 'immutable_test_in_scope', reasonCode: 'IMMUTABLE_TEST_IN_SCOPE', role: chosenRole, tier: '2', ok: false, stage: 'openspec', change: boundOpenSpec.change, cwd: originRoot });
      return {
        ok: false,
        code: 48,
        stage: 'openspec',
        reasonCode: 'IMMUTABLE_TEST_IN_SCOPE',
        overlappingImmutable,
        error: `IMMUTABLE_TEST_IN_SCOPE: implementer (${chosenRole}) scope overlaps locked immutable Red test(s): ${overlappingImmutable.join(', ')}. Only role="ceshi" may amend immutable test files.`,
      };
    }
  }
  const contractFields = { change: openSpec?.name || null, task: taskId, scenarios: openSpec?.scenarios || [] };
  const branch = `slice/${cleanSlug}`;

  const preWalked = scopes.length ? walkRepoFiles(contextRoot, 250) : null;
  const readScopes = extractScopeReadDependencies(contextRoot, scopes, preWalked);
  const radar = detectWorktreeOverlaps({ cwd: originRoot, base: baseBranch, targetFiles: scopes, targetReadFiles: readScopes });
  if (radar.overlaps.length && !allowOverlap) {
    if (!dryRun) emitTelemetry({ event: 'slice_dispatch', verdict: 'overlap_blocked', tier: '2', ok: false, stage: 'radar', cwd: originRoot });
    return { ok: false, code: 40, stage: 'radar', slug: cleanSlug, overlaps: radar.overlaps, error: `Write scope overlaps active sibling worktree(s): ${radar.overlaps.map((o) => `${o.branch} (${o.files.slice(0, 4).join(', ')})`).join('; ')}. Do NOT bypass the pipeline with direct edits; check \`wave_status\` and wait for the active slice to land, pick a disjoint slice, or pass --allow-overlap only with explicit approval.` };
  }
  if (radar.rwDependencies?.length && !allowOverlap) {
    if (!dryRun) emitTelemetry({ event: 'slice_dispatch', verdict: 'rw_blocked', tier: '2', ok: false, stage: 'rw-radar', cwd: originRoot });
    return {
      ok: false, code: 41, stage: 'rw-radar', slug: cleanSlug, rwDependencies: radar.rwDependencies, readScopes,
      error: `RW-Scope coupling with active sibling worktree(s): ${radar.rwDependencies.map((d) => `${d.branch} [${d.direction}] (${d.files.slice(0, 4).join(', ')})`).join('; ')}. Do NOT bypass the pipeline with direct edits; land the contract/interface slice first (Wave 0) or check \`wave_status\` and wait for the active slice.`,
    };
  }

  const sourceScopes = scopes.filter((s) => !isTestPath(s) && !isDocPath(s));
  const touchesSpecs = scopes.some((s) => /^docs\/specs(?:\/|$)/.test(normalizeRelPath(s)));
  const onFeatureBranch = baseBranch !== defBranch && !/^slice\//.test(baseBranch);
  const sliceCount = existingSliceCount(originRoot, baseBranch, branch);
  const contractNoneReason = contractNone ? String(contractNone).trim() : '';
  const gateReasons = [];
  if (onFeatureBranch && sliceCount >= 1) gateReasons.push(`${sliceCount} existing slice branch/worktree on ${baseBranch}`);
  if (onFeatureBranch && touchesSpecs) gateReasons.push('scope touches docs/specs/');
  if (onFeatureBranch && sourceScopes.length > MICRO_SLICE_MAX_SRC_FILES) gateReasons.push(`${sourceScopes.length} source files in scope (>${MICRO_SLICE_MAX_SRC_FILES})`);
  if (gateReasons.length && !openSpec && !boundNone && !contractNoneReason) {
    if (!dryRun) emitTelemetry({ event: 'slice_dispatch', verdict: 'contract_blocked', tier: '2', ok: false, stage: 'openspec', cwd: originRoot });
    return tier2SpecGateFailure({ slug: cleanSlug, branch, baseBranch, reasons: gateReasons, originRoot });
  }

  const wtRoot = worktreeRoot ? path.resolve(worktreeRoot) : path.join(path.dirname(originRoot), `${path.basename(originRoot)}-slices`);
  const existingWt = listWorktreesMaybe(originRoot).find((w) => w.branch === branch)?.path || null;
  const targetWt = existingWt || path.join(wtRoot, `slice-${cleanSlug}`);
  const harnessCfg = loadHarnessConfig(contextRoot);
  let verifyCommands = (Array.isArray(verify) ? verify : (verify ? [verify] : [])).map((v) => String(v || '').trim()).filter(Boolean);
  if (!verifyCommands.length && harnessCfg) verifyCommands = [...new Set([...(harnessCfg.verify.fast || []), ...matchHarnessDomains(harnessCfg, scopes).commands, ...(harnessCfg.verify.invariants || [])])];
  if (!verifyCommands.length) verifyCommands = discoverIncrementalVerifyCommands(contextRoot, baseBranch, { files: scopes }).commands || [];

  const title = `[Slice] ${chosenRole} ${cleanSlug}`.slice(0, 60);
  const advisories = [...computeSliceAdvisories(contextRoot, scopes), ...(structure?.advisories || [])];
  const nextCommand = `node "$PIPELINE_HOME/pipeline-run.mjs" land-slice ${branch} --base ${baseBranch} --cleanup --json`;
  const brief = buildSliceBrief({ slug: cleanSlug, goal: cleanGoal, role: chosenRole, branch, baseBranch, scopes, verifyCommands, harnessCfg, repoRoot: contextRoot, constitutionRoot: contextRoot, openSpec, taskId });
  const createAgentPayload = {
    provider: chosenRole,
    title,
    initialPrompt: brief,
    notifyOnFinish: true,
    labels: {
      'pipeline.slice': cleanSlug,
      'pipeline.role': chosenRole,
      ...(openSpec?.name ? { 'openspec.change': openSpec.name } : {}),
      ...(taskId ? { 'openspec.task': taskId } : {}),
    },
  };
  if (dryRun) return { ok: true, dryRun: true, slug: cleanSlug, role: chosenRole, ...contractFields, branch, base: baseBranch, worktree: targetWt, scopes, readScopes, verifyCommands, overlaps: radar.overlaps, rwDependencies: radar.rwDependencies || [], advisories, nextCommand, createAgentPayload };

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

  const hydration = typeof hydrateFn === 'function' ? hydrateFn(worktreePath) : null;
  const childGitDir = gitDirOf(worktreePath);
  const bindingToInherit = parentBinding || (openSpec ? { mode: 'openspec', change: openSpec.name, specHash: computeSpecHash(openSpec.dir), immutableTests: [] } : (contractNoneReason ? { mode: 'none', reason: contractNoneReason } : (boundNone ? { mode: 'none', reason: changeInfo.reason } : null)));
  if (bindingToInherit) writeChangeBinding(childGitDir, bindingToInherit);
  const guardImmutablePaths = chosenRole !== 'ceshi' ? [...boundImmutableTests] : [];
  const guardPath = writeTaskGuard(childGitDir, { taskId: `slice:${cleanSlug}`, role: chosenRole, task: taskId, change: openSpec?.name || null, scenarios: openSpec?.scenarios || [], scopes, readScopes, immutablePaths: guardImmutablePaths });
  if (prepareOnly) {
    emitTelemetry({ event: 'slice_dispatch', verdict: 'prepared', tier: '2', ok: true, cwd: originRoot });
    return { ok: true, prepared: true, dispatchMode: 'mcp', slug: cleanSlug, role: chosenRole, ...contractFields, branch, base: baseBranch, worktree: worktreePath, createdBranch, createdWorktree, scopes, readScopes, verifyCommands, guardPath, hydration, advisories, nextCommand, createAgentPayload };
  }

  const ws = (driver?.ensureWorkspace || ensureLocalWorkspace)(worktreePath, { title: `[slice] ${cleanSlug}` });
  if (!ws?.ok) return { ok: false, code: 3, stage: 'workspace', worktree: worktreePath, branch, error: ws?.error || 'workspace setup failed' };
  const mcpPayload = { ...createAgentPayload, workspaceId: ws.workspaceId };
  if (!cli && typeof driver?.dispatchAgent !== 'function') {
    emitTelemetry({ event: 'slice_dispatch', verdict: 'prepared', tier: '2', ok: true, cwd: originRoot });
    return { ok: true, prepared: true, dispatchMode: 'mcp', slug: cleanSlug, role: chosenRole, ...contractFields, branch, base: baseBranch, worktree: worktreePath, workspaceId: ws.workspaceId, createdBranch, createdWorktree, scopes, readScopes, verifyCommands, guardPath, hydration, advisories, nextCommand, createAgentPayload: mcpPayload };
  }
  const disp = (driver?.dispatchAgent || dispatchPaseoAgent)({ role: chosenRole, title, prompt: brief, workspaceId: ws.workspaceId, cwd: worktreePath, labels: createAgentPayload.labels });
  if (!disp?.ok) {
    return { ok: false, code: 1, stage: 'dispatch', worktree: worktreePath, branch, workspaceId: ws.workspaceId, error: disp?.error || 'dispatch failed' };
  }
  const cliWarning = cli && typeof driver?.dispatchAgent !== 'function'
    ? 'CLI dispatch registers no completion callback; run `paseo wait <agentId>` if parent wakeup is needed.'
    : undefined;
  emitTelemetry({ event: 'slice_dispatch', verdict: 'dispatched', tier: '2', ok: true, cwd: originRoot });
  return { ok: true, dispatchMode: 'cli', slug: cleanSlug, role: chosenRole, ...contractFields, branch, base: baseBranch, worktree: worktreePath, workspaceId: ws.workspaceId, agentId: disp.agentId, scopes, readScopes, verifyCommands, guardPath, hydration, advisories, nextCommand, createAgentPayload: mcpPayload, ...(cliWarning ? { cliWarning } : {}) };
}

function computeNextWave(targetBase, baseBinding, sliceChange, hasSliceTask) {
  if (!targetBase) return null;
  const changeName = (hasSliceTask && sliceChange)
    ? sliceChange
    : (baseBinding?.mode === 'openspec' && baseBinding.change
      ? baseBinding.change
      : (baseBinding?.mode === 'none' ? null : sliceChange));
  if (!changeName) return null;
  const tasksPath = path.join(targetBase, 'openspec', 'changes', changeName, 'tasks.md');
  let raw = '';
  try { raw = fs.readFileSync(tasksPath, 'utf8'); } catch { return null; }
  const tasks = parseTier2Tasks(raw);
  if (!tasks.length) return null;
  const doneSet = new Set(tasks.filter((t) => t.checked || t.deferred).map((t) => t.id));
  const uncheckedTasks = tasks.filter((t) => !t.checked && !t.deferred);
  const unchecked = uncheckedTasks.map((t) => t.id);
  const allChecked = unchecked.length === 0;
  const parseDeps = (dep) => String(dep || '')
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter((s) => s && !/^(?:NONE|-|—|N\/A)$/i.test(s));
  const readyTasks = uncheckedTasks.filter((t) => parseDeps(t.dependsOn).every((d) => doneSet.has(d)));
  const ready = readyTasks.map((t) => t.id);
  const defaultBranch = defaultBranchOf(targetBase) || 'main';
  let cue;
  if (allChecked) {
    cue = `All tasks checked — proceed immediately to tier2-verify ${defaultBranch} --closure (risk-scan & review run automatically when required) before reporting final result.`;
  } else if (ready.length > 0) {
    cue = `Next ready tasks: ${ready.join(', ')} — continue in the same feat/* worktree (use same-worktree disjoint file leases or optional slice_dispatch only when needed) without pausing for user input.`;
  } else {
    cue = `Remaining blocked tasks: ${unchecked.join(', ')} — inspect tasks.md dependencies and continue.`;
  }
  return { change: changeName, allChecked, ready, unchecked, cue };
}

export async function landSlice({ branch, base = null, verify = [], autoVerify = true, autoReview = false, cleanup = false, cleanupSlice = false, noArchive = false, featureOnly = false, skipScopeAudit = false, timeout = null, contractNone = null, cwd = process.cwd() } = {}) {
  const root = repoTopLevel(path.resolve(cwd));
  if (!root) return { ok: false, code: 3, stage: 'git', error: `not a git repository: ${cwd}` };
  const originRoot = primaryWorktree(root) || root;
  const defBranch = defaultBranchOf(originRoot) || 'main';
  const callerBranch = root !== originRoot ? readWorktreeBranch(gitDirOf(root)) : null;
  const inferredBase = callerBranch && callerBranch !== branch && !callerBranch.startsWith('slice/') && callerBranch !== defBranch ? callerBranch : defBranch;
  const baseBranch = base || inferredBase;
  if (featureOnly && (skipScopeAudit || !branch.startsWith('slice/') || !featureTarget(originRoot, baseBranch))) return manualOnly();
  const wtRaw = listWorktreesMaybe(originRoot).find((w) => w.branch === branch)?.path || null;
  const wtCwd = wtRaw ? fs.realpathSync(wtRaw) : originRoot;
  const gDir = wtRaw ? gitDirOf(wtCwd) : null;
  const sliceGuard = gDir ? readTaskGuard(gDir) : null;
  const targetBaseRaw = listWorktreesMaybe(originRoot).find((w) => !w.prunable && w.branch === baseBranch)?.path
    || (readWorktreeBranch(gitDirOf(originRoot)) === baseBranch ? originRoot : null);
  const targetBase = targetBaseRaw ? (() => { try { return fs.realpathSync(targetBaseRaw); } catch { return targetBaseRaw; } })() : null;
  const baseBinding = targetBase ? readChangeBinding(gitDirOf(targetBase)) : null;

  const diffFiles = () => {
    const diff = runGit(wtCwd, ['diff', '--no-renames', '--name-only', '-z', `${baseBranch}...${branch}`, '--']);
    if (diff.status !== 0) return null;
    return diff.stdout.split('\0').map(normalizeRelPath).filter((f) => f && f !== 'handoff-progress.md');
  };

  if (sliceGuard?.role === 'ceshi') {
    if (!targetBase) return { ok: false, code: 3, stage: 'git', error: `checkout ${baseBranch} in a clean worktree before landing ceshi slice` };
    if (filterDirtyPorcelain(runGit(wtCwd, ['status', '--porcelain=v1', '--untracked-files=all']).stdout).realDirtyLines.length > 0) {
      return { ok: false, code: 3, stage: 'git', error: `ceshi slice worktree ${wtCwd} has uncommitted changes` };
    }
    if (filterDirtyPorcelain(runGit(targetBase, ['status', '--porcelain=v1', '--untracked-files=all']).stdout).realDirtyLines.length > 0) {
      return { ok: false, code: 3, stage: 'git', error: `${baseBranch} worktree ${targetBase} has uncommitted changes` };
    }
    const changed = diffFiles();
    if (!changed) return { ok: false, code: 42, stage: 'scope-audit', error: 'Cannot read ceshi slice diff' };
    const nonTestFiles = changed.filter((f) => !isTestPath(f));
    if (nonTestFiles.length > 0) {
      return { ok: false, code: 42, stage: 'scope-audit', branch, base: baseBranch, escapedFiles: nonTestFiles, error: `ceshi Red slice may only modify test files; non-test file(s) rejected: ${nonTestFiles.join(', ')}` };
    }
    if (!skipScopeAudit && Array.isArray(sliceGuard.scopes) && sliceGuard.scopes.length > 0) {
      const escapedFiles = changed.filter((f) => !isPathWithinScopes(f, sliceGuard.scopes));
      if (escapedFiles.length > 0) {
        return { ok: false, code: 42, stage: 'scope-audit', branch, base: baseBranch, escapedFiles, allowedScopes: sliceGuard.scopes, error: `Cross-provider diff scope audit failed: ${escapedFiles.join(', ')} outside frozen Write scope (${sliceGuard.scopes.join(', ')}).` };
      }
    }
    let claimedScenarios = Array.isArray(sliceGuard.scenarios) ? sliceGuard.scenarios.map((s) => String(s).toUpperCase()) : [];
    if (!claimedScenarios.length && sliceGuard.task && sliceGuard.change) {
      const changeDir = path.join(targetBase, 'openspec', 'changes', sliceGuard.change);
      if (fs.existsSync(changeDir)) {
        const contract = readOpenSpecContract({ dir: changeDir, task: sliceGuard.task });
        if (!contract.error && Array.isArray(contract.scenarios)) claimedScenarios = contract.scenarios.map((s) => String(s).toUpperCase());
      }
    }
    const testTexts = [];
    for (const rel of changed.filter((f) => isTestPath(f))) {
      try { testTexts.push(fs.readFileSync(path.join(wtCwd, rel), 'utf8')); continue; } catch {}
      const show = runGit(wtCwd, ['show', `${branch}:${rel}`]);
      if (show.status === 0) testTexts.push(show.stdout);
    }
    const traced = new Set(scanScenarios(testTexts.join('\n')));
    const untracedScenarios = claimedScenarios.filter((id) => !traced.has(id));
    if (untracedScenarios.length > 0) {
      return { ok: false, code: 42, stage: 'scen-trace', reasonCode: 'SCEN_UNTRACED', branch, base: baseBranch, untracedScenarios, error: `SCEN_UNTRACED: ceshi Red slice missing claimed SCEN ID(s) in changed test files: ${untracedScenarios.join(', ')}` };
    }
    let mergeTip = resolveCommit(originRoot, `refs/heads/${branch}`);
    const baseShaBefore = resolveCommit(targetBase, baseBranch);
    if (!mergeTip || !baseShaBefore) return { ok: false, code: 3, stage: 'git', error: `cannot resolve ${branch} or ${baseBranch}` };
    const { syncDriftMerge } = await import('./merge-ops.mjs');
    if (runGit(targetBase, ['merge-base', '--is-ancestor', baseShaBefore, mergeTip]).status !== 0) {
      const sync = syncDriftMerge(wtCwd, mergeTip, baseShaBefore, { baseBranch, branch });
      if (!sync.ok) return { ok: false, code: sync.code || 10, stage: 'drift-sync', error: sync.error };
      mergeTip = sync.mergeTip;
    }
    let verifyList = (Array.isArray(verify) ? verify : [verify]).filter(Boolean);
    if (!verifyList.length) verifyList = discoverIncrementalVerifyCommands(wtCwd, baseBranch, { files: changed }).commands || [];
    verifyList = verifyList.filter((cmd) => !isStaticVerifyCommand(cmd));
    if (!verifyList.length) return { ok: false, code: 2, stage: 'red-oracle', error: 'ceshi land-slice requires at least one non-static Red test verify command' };
    const redVerifyResults = [];
    for (const cmd of verifyList) {
      const proved = proveVerifyCommand(cmd);
      if (!proved.ok) return { ok: false, code: 2, stage: 'red-oracle', error: `unprovable Red verify "${cmd}": ${proved.reason}` };
      const res = await runVerifyCommand(proved.command, { cwd: wtCwd, timeout: Number(timeout || 300_000) });
      if (res.missingDependency) {
        return { ok: false, code: 1, stage: 'red-oracle', reasonCode: 'MISSING_DEPENDENCY', error: `Red verify command failed due to missing dependency (env fault, not a valid Red failure): ${proved.command}` };
      }
      if (res.timedOut || res.signal || res.overflow || res.error || res.status === null) {
        return {
          ok: false, code: 48, stage: 'red-oracle', reasonCode: 'RED_TEST_EXECUTION_FAULT',
          error: `RED_TEST_EXECUTION_FAULT: Red verify command failed with execution fault (${proved.command}; timedOut=${Boolean(res.timedOut)} signal=${res.signal || 'none'} overflow=${Boolean(res.overflow)} error=${res.error || 'none'}).`,
        };
      }
      if (res.ok || res.status === 0) {
        return { ok: false, code: 48, stage: 'red-oracle', reasonCode: 'RED_TEST_PASSED_PREMATURELY', error: `RED_TEST_PASSED_PREMATURELY: Red verify command exited 0 (${proved.command}); ceshi acceptance tests must fail genuinely before implementation.` };
      }
      const hasSyntaxOrLinkage = /\b(?:SyntaxError|ERR_INVALID_MODULE_SPECIFIER|IndentationError|ParseError|CompileError)\b/.test(String(res.output || ''));
      const hasNoExecutedFailure = Boolean(res.testSummary && (res.testSummary.empty || res.testSummary.failed === 0));
      if (hasSyntaxOrLinkage || hasNoExecutedFailure) {
        return {
          ok: false, code: 48, stage: 'red-oracle', reasonCode: 'RED_TEST_EXECUTION_FAULT',
          error: `RED_TEST_EXECUTION_FAULT: Red verify command did not fail on real test assertions (${proved.command}${hasSyntaxOrLinkage ? '; syntax/parse/module-linkage error detected' : '; 0 failed assertions in test summary'}).`,
        };
      }
      redVerifyResults.push({ command: proved.command, status: res.status, ok: false, redConfirmed: true, durationMs: res.durationMs });
    }
    if (resolveCommit(originRoot, `refs/heads/${branch}`) !== mergeTip || resolveCommit(targetBase, 'HEAD') !== baseShaBefore) {
      return { ok: false, code: 3, stage: 'git', error: 'Source or target changed during ceshi Red verification' };
    }
    const ff = runGit(targetBase, ['merge', '--ff-only', mergeTip]);
    if (ff.status !== 0) return { ok: false, code: 1, stage: 'merge', error: `fast-forward merge of ceshi slice failed: ${ff.stderr}` };
    const mergedSha = resolveCommit(targetBase, 'HEAD');
    let taskLedger = null;
    if (sliceGuard?.task && sliceGuard?.change) {
      const changeDir = path.join(targetBase, 'openspec', 'changes', sliceGuard.change);
      if (fs.existsSync(changeDir)) {
        const marked = markTaskCompleted({ dir: changeDir, task: sliceGuard.task, sha: mergedSha });
        if (marked.ok && marked.changed) {
          const rel = path.posix.join('openspec', 'changes', sliceGuard.change, 'tasks.md');
          const add = runGit(targetBase, ['add', rel]);
          const cm = add.status === 0 ? runGit(targetBase, ['commit', '-m', `chore(openspec): mark ${marked.task} complete`]) : null;
          taskLedger = { attempted: true, ...marked, committed: Boolean(cm && cm.status === 0), ...(cm && cm.status === 0 ? { commitSha: resolveCommit(targetBase, 'HEAD') } : {}) };
        } else taskLedger = { attempted: true, ...marked };
      }
    }
    const landedTests = changed.filter((f) => isTestPath(f));
    const currentBaseBinding = readChangeBinding(gitDirOf(targetBase));
    const bindingChange = (currentBaseBinding?.mode === 'openspec' ? currentBaseBinding.change : null) || sliceGuard.change || null;
    let immutableTests = [];
    if (bindingChange && fs.existsSync(path.join(targetBase, 'openspec', 'changes', bindingChange))) {
      const existingImmutable = currentBaseBinding?.mode === 'openspec' && currentBaseBinding.change === bindingChange && Array.isArray(currentBaseBinding.immutableTests)
        ? currentBaseBinding.immutableTests
        : [];
      immutableTests = [...new Set([...existingImmutable, ...landedTests].map(normalizeRelPath).filter(Boolean))].sort();
      const specHash = currentBaseBinding?.mode === 'openspec' && currentBaseBinding.change === bindingChange && currentBaseBinding.specHash
        ? currentBaseBinding.specHash
        : computeSpecHash(path.join(targetBase, 'openspec', 'changes', bindingChange));
      writeChangeBinding(gitDirOf(targetBase), { mode: 'openspec', change: bindingChange, specHash, immutableTests, strictTdd: baseBinding?.strictTdd === true, amendmentCount: baseBinding?.amendmentCount || 0 });
    }
    const updatedBaseBinding = readChangeBinding(gitDirOf(targetBase));
    const immutableTaskOverlaps = [];
    if (immutableTests.length && updatedBaseBinding?.mode === 'openspec' && updatedBaseBinding.change) {
      const tPath = path.join(targetBase, 'openspec', 'changes', updatedBaseBinding.change, 'tasks.md');
      try {
        for (const t of parseTier2Tasks(fs.readFileSync(tPath, 'utf8'))) {
          if (t.checked || t.deferred) continue;
          const hits = t.writeScope.filter((s) => immutableTests.some((im) => pathsOverlap(s, im)));
          if (hits.length) immutableTaskOverlaps.push({ task: t.id, files: hits });
        }
      } catch {}
    }
    const nextWave = computeNextWave(targetBase, updatedBaseBinding, sliceGuard?.change || null, Boolean(sliceGuard?.task));
    const shouldCleanup = Boolean(cleanup || cleanupSlice);
    let cleanupInfo = null;
    if (gDir) clearTaskGuard(gDir);
    if (shouldCleanup && wtRaw && wtCwd !== originRoot) {
      const isMergedIntoBase = runGit(originRoot, ['merge-base', '--is-ancestor', branch, baseBranch]).status === 0;
      const rmWt = isMergedIntoBase ? runGit(originRoot, ['worktree', 'remove', wtCwd]) : { status: 1 };
      const delBr = !featureOnly && rmWt.status === 0 && isMergedIntoBase ? runGit(originRoot, ['branch', '-D', branch]) : { status: 1 };
      const wsArch = rmWt.status === 0 ? archiveLocalWorkspaceForPath(wtCwd) : null;
      cleanupInfo = { removedWorktree: rmWt.status === 0, deletedBranch: !featureOnly && delBr.status === 0, ...(wsArch && !wsArch.skipped ? { archivedWorkspace: wsArch.archived === true, ...(wsArch.workspaceId ? { workspaceId: wsArch.workspaceId } : {}) } : {}) };
    }
    emitTelemetry({ event: 'slice_land', verdict: 'ceshi_red_landed', tier: '2', ok: true, cwd: originRoot });
    return { ok: true, role: 'ceshi', branch, base: baseBranch, mergedSha, immutableTests, ...(immutableTaskOverlaps.length ? { immutableTaskOverlaps } : {}), redVerifyResults, taskLedger, nextWave, cleanup: cleanupInfo };
  }

  if (!skipScopeAudit) {
    const guard = sliceGuard;
    if ((featureOnly || branch.startsWith('slice/')) && !guard?.scopes?.length) {
      return { ok: false, code: 42, stage: 'scope-audit', error: 'Missing frozen slice guard' };
    }
    const changed = diffFiles();
    if (!changed) return { ok: false, code: 42, stage: 'scope-audit', error: 'Cannot read slice diff' };
    const lockedImmutable = [...new Set([
      ...(Array.isArray(guard?.immutablePaths) ? guard.immutablePaths : []),
      ...(Array.isArray(baseBinding?.immutableTests) ? baseBinding.immutableTests : []),
    ].map(normalizeRelPath).filter(Boolean))];
    const immutableViolations = changed.filter((f) => lockedImmutable.some((p) => pathsOverlap(f, p)));
    if (immutableViolations.length > 0) {
      emitTelemetry({ event: 'slice_land', verdict: 'immutable_test_modified', tier: '2', ok: false, stage: 'scope-audit', cwd: originRoot });
      return {
        ok: false, code: 42, stage: 'scope-audit', reasonCode: 'IMMUTABLE_TEST_MODIFIED', branch, base: baseBranch,
        escapedFiles: immutableViolations, immutableViolations,
        error: `Cross-provider immutable test audit failed: non-ceshi slice modified locked Red test(s): ${immutableViolations.join(', ')}. Revert edits to immutable test files.`,
      };
    }
    if (guard && Array.isArray(guard.scopes) && guard.scopes.length > 0) {
      const escapedFiles = changed.filter((f) => !isPathWithinScopes(f, guard.scopes));
      if (escapedFiles.length > 0) {
        emitTelemetry({ event: 'slice_land', verdict: 'scope_audit_failed', tier: '2', ok: false, stage: 'scope-audit', cwd: originRoot });
        return {
          ok: false, code: 42, stage: 'scope-audit', branch, base: baseBranch, escapedFiles, allowedScopes: guard.scopes,
          error: `Cross-provider diff scope audit failed: ${escapedFiles.join(', ')} outside frozen Write scope (${guard.scopes.join(', ')}). Revert out-of-scope edits or pass --skip-scope-audit if explicitly approved.`,
        };
      }
    }
  }
  const verifyList = (Array.isArray(verify) ? verify : [verify]).filter(Boolean);
  const deferReview = branch.startsWith('slice/') && baseBranch !== defBranch && !autoReview;
  const incrementalLanding = branch.startsWith('slice/') && baseBranch !== defBranch && !['main', 'master'].includes(baseBranch);
  const shipArgs = [
    baseBranch, '--branch', branch, ...verifyList.flatMap((v) => ['--verify', v]),
    ...(!verifyList.length && autoVerify ? ['--auto-verify'] : []),
    ...(incrementalLanding ? ['--incremental'] : []),
    ...(autoReview ? ['--auto-review'] : []), ...(noArchive ? ['--no-archive'] : []),
    ...(deferReview ? ['--defer-review'] : []),
    ...(contractNone ? ['--contract-none', String(contractNone)] : []),
    ...(timeout ? ['--timeout', String(timeout)] : []), '--cwd', wtCwd, '--json',
  ];
  const { runTier2Ship } = await import('./merge-ops.mjs');
  let shipRes;
  try { shipRes = await runTier2Ship(shipArgs, { cwd: wtCwd, quiet: true }); }
  catch (err) { shipRes = { status: err.code || 1, data: { ok: false, stage: 'tier2-ship', error: err.message } }; }

  if (shipRes.status !== 0 || !shipRes.data?.ok) {
    emitTelemetry({ event: 'slice_land', verdict: 'failed', tier: '2', ok: false, stage: shipRes.data?.stage || 'tier2-ship', cwd: originRoot });
    return { ok: false, code: shipRes.status || 1, stage: shipRes.data?.stage || 'tier2-ship', branch, base: baseBranch, ship: shipRes.data, error: shipRes.data?.error || 'tier2-ship failed' };
  }

  let taskLedger = null;
  if (sliceGuard?.task && sliceGuard?.change) {
    const changeDir = targetBase ? path.join(targetBase, 'openspec', 'changes', sliceGuard.change) : null;
    if (changeDir && fs.existsSync(changeDir)) {
      const marked = markTaskCompleted({ dir: changeDir, task: sliceGuard.task, sha: shipRes.data.merge?.mergedSha || null });
      if (marked.ok && marked.changed) {
        const rel = path.posix.join('openspec', 'changes', sliceGuard.change, 'tasks.md');
        const add = runGit(targetBase, ['add', rel]);
        const cm = add.status === 0 ? runGit(targetBase, ['commit', '-m', `chore(openspec): mark ${marked.task} complete`]) : null;
        taskLedger = {
          attempted: true, ...marked,
          committed: Boolean(cm && cm.status === 0),
          ...(cm && cm.status === 0 ? { commitSha: resolveCommit(targetBase, 'HEAD') } : {}),
          ...(add.status !== 0 ? { error: add.stderr.trim() } : (cm && cm.status !== 0 ? { error: cm.stderr.trim() } : {})),
        };
      } else taskLedger = { attempted: true, ...marked };
    }
  }
  const updatedBaseBinding = targetBase ? readChangeBinding(gitDirOf(targetBase)) : null;
  const nextWave = computeNextWave(targetBase, updatedBaseBinding, sliceGuard?.change || null, Boolean(sliceGuard?.task));

  const shouldCleanup = Boolean(cleanup || cleanupSlice);
  let cleanupInfo = null;
  if (gDir) clearTaskGuard(gDir);
  if (shouldCleanup && wtRaw && wtCwd !== originRoot) {
    const isMergedIntoBase = runGit(originRoot, ['merge-base', '--is-ancestor', branch, baseBranch]).status === 0;
    if (featureOnly) {
      if (isMergedIntoBase) {
        const rmWt = runGit(originRoot, ['worktree', 'remove', wtCwd]);
        const wsArch = rmWt.status === 0 ? archiveLocalWorkspaceForPath(wtCwd) : null;
        cleanupInfo = {
          removedWorktree: rmWt.status === 0,
          deletedBranch: false,
          ...(wsArch && !wsArch.skipped ? { archivedWorkspace: wsArch.archived === true, ...(wsArch.workspaceId ? { workspaceId: wsArch.workspaceId } : {}) } : {}),
        };
      } else {
        cleanupInfo = { removedWorktree: false, deletedBranch: false };
      }
    } else {
      const rmWt = runGit(originRoot, ['worktree', 'remove', wtCwd]);
      const mergedAfter = rmWt.status === 0 && isMergedIntoBase;
      const delBr = mergedAfter ? runGit(originRoot, ['branch', '-D', branch]) : { status: 1 };
      const wsArch = rmWt.status === 0 ? archiveLocalWorkspaceForPath(wtCwd) : null;
      cleanupInfo = {
        removedWorktree: rmWt.status === 0,
        deletedBranch: delBr.status === 0,
        ...(wsArch && !wsArch.skipped ? { archivedWorkspace: wsArch.archived === true, ...(wsArch.workspaceId ? { workspaceId: wsArch.workspaceId } : {}) } : {}),
      };
    }
  }
  emitTelemetry({ event: 'slice_land', verdict: 'landed', tier: '2', ok: true, cwd: originRoot });
  return { ok: true, branch, base: baseBranch, mergedSha: shipRes.data.merge?.mergedSha || null, archive: shipRes.data.merge?.archive || null, taskLedger, nextWave, cleanup: cleanupInfo, ship: shipRes.data };
}
