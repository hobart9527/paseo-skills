#!/usr/bin/env node
// Unified CLI facade for the single micro-slice delivery track.
import fs from 'node:fs';
import path from 'node:path';
import { emitOut } from './lib/cli.mjs';

const USAGE = {
  'dispatch-slice': 'dispatch-slice <slug> --goal "<text>" --scope "<p1,p2>" [--role gongbu|gaogong|jiangzuo|ceshi] [--change <openspec-change>] [--task <T-id>] [--contract-none "<reason>"] [--base main] [--verify <cmd>]... [--allow-overlap] [--prepare-only] [--dry-run] [--cli] [--worktree-root <dir>] [--cwd <dir>] [--json]',
  'land-slice': 'land-slice <branch> [--base main] [--verify <cmd>]... [--auto-verify] [--auto-review] [--cleanup] [--no-archive] [--contract-none "<reason>"] [--skip-scope-audit] [--timeout ms] [--cwd <dir>] [--json]',
  'tier2-verify': 'tier2-verify <base> [--change-dir <dir>] [--verify <cmd>]... [--auto-verify] [--fast] [--incremental] [--working-tree] [--no-fail-fast] [--auto-review] [--closure] [--contract-none "<reason>"] [--allow-preexisting-baseline-fail "<reason>"] [--defer-review] [--cwd <dir>] [--timeout ms] [--no-cache] [--json]',
  'tier2-merge': 'tier2-merge <branch> [--base main] [--change-dir <dir>] [--verify <cmd>]... [--auto-verify] [--no-archive] [--defer-review] [--cwd <dir>] [--timeout ms] [--skip-drift-verify] [--json]',
  'tier2-ship': 'tier2-ship [<base>] [--base <name>] [--branch <name>] [--change-dir <dir>] [--verify <cmd>]... [--auto-verify] [--auto-review] [--no-archive] [--cleanup] [--closure] [--contract-none "<reason>"] [--allow-preexisting-baseline-fail "<reason>"] [--defer-review] [--cwd <dir>] [--timeout ms] [--skip-drift-verify] [--json]',
  'bind-change': 'bind-change [<name> [--pending] [--strict-tdd] [--adopt-existing --reason "<text>"]|--none "<reason>"|--clear] [--cwd <dir>] [--json]',
  'amend-change': 'amend-change --reason "<text>" [--change <name>] [--cwd <dir>] [--json]',
  'quick-fix': 'quick-fix <slug> [--into-branch <feat>] [--path <dir>] [--cwd <dir>] [--hydrate] [--json]',
  'contract-check': 'contract-check [--change <name>] [--cwd <dir>] [--json]',
  'escalate-tier2': 'escalate-tier2 [<slug>] [--into <worktree>] [--branch <name>] [--path <dir>] [--cwd <dir>] [--hydrate] [--json]',
  'risk-scan': 'risk-scan <base> [<head>] [--cwd <dir>] [--working-tree] [--files <p1,p2>] [--tracked-only] [--json] [--require-clean]',
  brief: 'brief <tier2|tier2-review|repair> --repo <path> [--change <name>] [--base <sha>] [--goal <text>] [--inherit-facts <file>] [--findings <file>] [--json]',
  'record-review': 'record-review --mode tier2|tier1 --verdict PASS|BLOCKED|INCOMPLETE|HUMAN_ACCEPT --reviewer <id> [--sha <ref>] [--p0 <n>] [--p1 <n>] [--p2 <n>] [--change-dir <dir>] [--write-review-md] [--reason <text>] [--extra-round] [--incremental] [--cwd <dir>] [--json]',
  radar: 'radar [--base main] [--cwd <dir>] [--json]',
  'repo-map': 'repo-map [--cwd <dir>] [--write] [--json]',
  hydrate: 'hydrate [<dir>] [--json]',
  'prepare-author': 'prepare-author <change-dir> [--repo <path>] [--schema paseo-tier2] [--scaffold] [--capability <cap>] [--hydrate] [--base main] [--json]',
  scorecard: 'scorecard [--days <n>] [--since <iso-or-ms>] [--repo <path>] [--telemetry <file>] [--cwd <dir>] [--json]',
  'proof-of-work': 'proof-of-work [<base>] [--cwd <dir>] [--write <file>] [--json]',
  'role-spec': 'role-spec <role> [--cwd <dir>] [--config <file>] [--json]',
};

const [command, ...rest] = process.argv.slice(2);
if (!command || command === '--help' || command === '-h') {
  console.log('Usage: pipeline-run.mjs <subcommand> [options]\n\nSubcommands:\n' + Object.values(USAGE).map((l) => `  ${l}`).join('\n'));
  process.exit(0);
}
if ((rest.includes('--help') || rest.includes('-h')) && Object.hasOwn(USAGE, command)) {
  console.log(`Usage: pipeline-run.mjs ${USAGE[command]}`);
  process.exit(0);
}

const DIRECT = {
  brief: ['./brief.mjs', 'runBrief'],
  'tier2-verify': ['./tier2-verify.mjs', 'runTier2Verify'],
  'risk-scan': ['./risk-scan.mjs', 'runRiskScan'],
  'prepare-author': ['./lib/worktree-ops.mjs', 'prepareAuthor'],
  'tier2-merge': ['./lib/merge-ops.mjs', 'runTier2Merge'],
  'tier2-ship': ['./lib/merge-ops.mjs', 'runTier2Ship'],
  'escalate-tier2': ['./lib/merge-ops.mjs', 'runEscalateTier2'],
  'quick-fix': ['./lib/merge-ops.mjs', 'runQuickFix'],
  scorecard: ['./lib/scorecard.mjs', 'runScorecard'],
  'proof-of-work': ['./lib/proof-of-work.mjs', 'runProofOfWork'],
};

async function dispatch() {
  if (Object.hasOwn(DIRECT, command)) {
    const [modPath, fnName] = DIRECT[command];
    const res = await (await import(modPath))[fnName](rest);
    return typeof res === 'number' ? res : res.status;
  }
  const { fail, parseOrFail, hydrateWorktree } = await import('./lib/worktree-ops.mjs');
  const git = () => import('./lib/git.mjs');

  if (command === 'hydrate') {
    const parsed = parseOrFail({ json: 'boolean' }, rest);
    if (parsed.positional.length > 1) fail('hydrate accepts at most one <dir>');
    const targetDir = path.resolve(parsed.positional[0] || process.cwd());
    if (!fs.existsSync(targetDir)) fail(`missing directory: ${targetDir}`, 3);
    const rootDir = (await git()).repoTopLevel(targetDir) || targetDir;
    const h = hydrateWorktree(rootDir);
    emitOut(parsed.options.json, { dir: rootDir, ...h }, () => { console.log(`[hydrate] ${rootDir}: attempted=${h.attempted}${h.tool ? ` tool=${h.tool} ok=${h.ok}` : ` reason=${h.skippedReason}`}`); if (h.attempted && !h.ok && h.error) console.error(h.error); });
    return h.attempted && !h.ok ? 1 : 0;
  }
  if (command === 'bind-change') {
    const parsed = parseOrFail({ none: 'value', clear: 'boolean', pending: 'boolean', 'strict-tdd': 'boolean', 'adopt-existing': 'boolean', reason: 'value', cwd: 'value', json: 'boolean' }, rest);
    if (parsed.positional.length > 1) fail(`Usage: pipeline-run.mjs ${USAGE['bind-change']}`);
    const targetCwd = path.resolve(parsed.options.cwd || process.cwd());
    const g = await git();
    const gitDir = g.gitDirOf(targetCwd);
    if (!gitDir) fail(`not a git repository: ${targetCwd}`, 3);
    const os = await import('./lib/openspec.mjs');
    const name = parsed.positional[0] || null;
    const modeCount = [Boolean(name), parsed.options.none !== undefined, Boolean(parsed.options.clear)].filter(Boolean).length;
    if (modeCount !== 1) fail(`Usage: pipeline-run.mjs ${USAGE['bind-change']}`, 2);
    let out;
    const failBindingLocked = (message) => {
      const errOut = { ok: false, code: 49, stage: 'bind', reasonCode: 'BINDING_STATE_LOCKED', error: message };
      emitOut(parsed.options.json, errOut, () => console.error(`[bind-change] FAIL (BINDING_STATE_LOCKED): ${message}`));
      return 49;
    };
    const tryWriteBinding = (fn) => {
      try { return { ok: true, value: fn() }; }
      catch (err) {
        if (err?.reasonCode === 'BINDING_STATE_LOCKED') return { ok: false, message: err.message };
        throw err;
      }
    };
    if (parsed.options.clear) {
      if (!os.clearChangeBinding(gitDir)) return failBindingLocked('Cannot clear an active OpenSpec binding (pending or validated) via bind-change --clear; finish `bind-change <name>` or let tier2-ship close/archive it.');
      out = { ok: true, mode: 'cleared', gitDir, binding: null };
    } else if (parsed.options.none !== undefined) {
      const reason = String(parsed.options.none).trim();
      if (!reason) fail('bind-change --none requires a non-empty reason', 2);
      if (os.readChangeBinding(gitDir)?.mode === 'openspec') {
        return failBindingLocked('Cannot downgrade an active OpenSpec binding to Tier 2-Lite (--none); OpenSpec binding state is monotonic on this worktree.');
      }
      const writeRes = tryWriteBinding(() => os.writeChangeBinding(gitDir, { mode: 'none', reason }));
      if (!writeRes.ok) return failBindingLocked(writeRes.message);
      const bindingPath = writeRes.value;
      if (!bindingPath) fail('failed to write change binding', 1);
      g.ensureManagedGitHooks(targetCwd);
      let liteHighRisk = false;
      try {
        const defBranch = g.defaultBranchOf(targetCwd) || 'main';
        const rs = (await import('./lib/risk-scan.mjs')).scanRepo({ cwd: targetCwd, base: defBranch, head: 'HEAD', trackedOnly: true });
        if (rs.reviewRequired && rs.sourceFiles.length > 5) {
          liteHighRisk = true;
          const { emitTelemetry } = await import('./lib/hook-core.mjs');
          emitTelemetry({ event: 'lite_high_risk', verdict: 'advisory', sourceFiles: rs.sourceFiles.length, classes: rs.classes, cwd: targetCwd });
        }
      } catch {}
      const reminder = 'Tier 2-Lite (--none) skips heavy OpenSpec only; outer tier2-verify and high-risk anchasi review (slice_review) still apply before shipping to default branch.';
      out = { ok: true, mode: 'none', reason, bindingPath, reminder, ...(liteHighRisk ? { liteHighRisk: true } : {}), binding: os.readChangeBinding(gitDir) };
    } else {
      const rootDir = g.repoTopLevel(targetCwd) || targetCwd;
      const existingBinding = os.readChangeBinding(gitDir);
      if (parsed.options.pending) {
        if (!name) fail('bind-change --pending requires <change-name>', 2);
        const writeRes = tryWriteBinding(() => os.writeChangeBinding(gitDir, {
          mode: 'openspec',
          change: name,
          pendingSpec: true,
          immutableTests: [],
        }));
        if (!writeRes.ok) return failBindingLocked(writeRes.message);
        const bindingPath = writeRes.value;
        if (!bindingPath) fail('failed to write pending change binding', 1);
        g.ensureManagedGitHooks(targetCwd);
        out = { ok: true, mode: 'openspec', change: name, pendingSpec: true, bindingPath, binding: os.readChangeBinding(gitDir) };
        emitOut(parsed.options.json, out, () => console.log(`[bind-change] pendingSpec: ${out.change} (${out.bindingPath})`));
        return 0;
      }
      const found = os.findOpenSpecChange({ cwd: targetCwd, root: rootDir, change: name });
      if (found?.error) fail(found.error, 2);
      const adoptExisting = Boolean(parsed.options['adopt-existing']);
      const adoptReason = String(parsed.options.reason || '').replace(/\s+/g, ' ').trim();
      if (adoptExisting && adoptReason.length < 10) {
        fail('bind-change --adopt-existing requires --reason "<text>" (>=10 chars) explaining why spec is adopted mid-flight', 2);
      }
      if (adoptExisting && existingBinding?.pendingSpec === true) {
        const errOut = {
          ok: false,
          code: 48,
          stage: 'openspec',
          reasonCode: 'SPEC_PENDING_NO_ADOPT',
          change: found.name,
          error: `SPEC_PENDING_NO_ADOPT: ${found.name} was started with size="spec" (pendingSpec=true). Refusing --adopt-existing unconditionally on pendingSpec bindings; revert premature edits or use a fresh worktree.`,
        };
        emitOut(parsed.options.json, errOut, () => console.error(`[bind-change] FAIL (${errOut.reasonCode}): ${errOut.error}`));
        return 48;
      }
      const currentBranch = g.runGit(targetCwd, ['symbolic-ref', '--short', '-q', 'HEAD']).stdout.trim();
      const defBranch = g.defaultBranchOf(rootDir) || 'main';
      if (currentBranch && currentBranch !== defBranch && !adoptExisting) {
        const preExisting = os.findPreExistingNonSpecChanges({ cwd: targetCwd, base: defBranch });
        if (preExisting.length > 0) {
          const errOut = {
            ok: false,
            code: 47,
            stage: 'openspec',
            reasonCode: 'SPEC_AFTER_CODE',
            change: found.name,
            base: defBranch,
            files: preExisting,
            error: `SPEC_AFTER_CODE: refusing to bind ${found.name} on ${currentBranch}; non-openspec file(s) already changed ahead of ${defBranch}: ${preExisting.slice(0, 8).join(', ')}. To adopt mid-flight honestly (triggers reverse spec review), run \`bind-change ${found.name} --adopt-existing --reason "<text>"\`.`,
          };
          emitOut(parsed.options.json, errOut, () => console.error(`[bind-change] FAIL (${errOut.reasonCode}): ${errOut.error}`));
          return 47;
        }
      }
      const validated = os.validateOpenSpecChange({ cwd: targetCwd, name: found.name });
      if (!validated.ok) {
        const errOut = {
          ok: false,
          code: 44,
          stage: 'openspec',
          reasonCode: 'STRICT_VALIDATE_FAILED',
          change: found.name,
          error: `OpenSpec validate --strict failed for ${found.name}: ${validated.error}`,
        };
        emitOut(parsed.options.json, errOut, () => console.error(`[bind-change] FAIL (${errOut.reasonCode}): ${errOut.error}`));
        return 44;
      }
      const existing = os.readChangeBinding(gitDir);
      const existingImmutableTests = existing?.mode === 'openspec' && existing.change === found.name && Array.isArray(existing.immutableTests)
        ? existing.immutableTests
        : [];
      const strictTdd = Boolean(parsed.options['strict-tdd']) || os.isStrictTddEnabled(found.dir, existing);
      const structure = os.checkContractStructure({
        dir: found.dir,
        repoRoot: rootDir,
        binding: existing,
        requireFilledFacts: true,
        checkImmutableOverlap: true,
        requireExplicitFileScopes: strictTdd,
        base: defBranch,
        emitSizeTelemetry: true,
      });
      if (!structure.ok) {
        const errOut = {
          ok: false,
          code: 46,
          stage: 'openspec',
          reasonCode: 'CONTRACT_CHECK_FAILED',
          change: found.name,
          errors: structure.errors,
          advisories: structure.advisories,
          error: `OpenSpec contract check failed for ${found.name}: ${structure.errors.map((e) => e.message).join('; ')}`,
        };
        emitOut(parsed.options.json, errOut, () => console.error(`[bind-change] FAIL (${errOut.reasonCode}): ${errOut.error}`));
        return 46;
      }
      const specHash = os.computeSpecHash(found.dir, { includeTasks: strictTdd });
      const specHashScope = strictTdd ? 'specs+tasks' : 'specs';
      const amendmentCount = existing?.mode === 'openspec' && existing.change === found.name ? (existing.amendmentCount || 0) : 0;
      const bindingPath = (() => {
        try {
          return os.writeChangeBinding(gitDir, {
            mode: 'openspec',
            change: found.name,
            specHash,
            specHashScope,
            immutableTests: existingImmutableTests,
            strictTdd,
            ...(adoptExisting ? { adoptedMidflight: true, adoptedReason: adoptReason } : {}),
            amendmentCount,
          });
        } catch (err) {
          if (err?.reasonCode === 'BINDING_STATE_LOCKED') return null;
          throw err;
        }
      })();
      if (!bindingPath && os.readChangeBinding(gitDir)?.change !== found.name) {
        return failBindingLocked(`Refusing to overwrite an existing OpenSpec binding on this worktree with "${found.name}".`);
      }
      if (!bindingPath) fail('failed to write change binding', 1);
      g.ensureManagedGitHooks(targetCwd);
      if (adoptExisting) {
        const { emitTelemetry } = await import('./lib/hook-core.mjs');
        emitTelemetry({ event: 'spec_adopted_midflight', verdict: 'adopted', ok: true, cwd: targetCwd, change: found.name });
      }
      out = { ok: true, mode: 'openspec', change: found.name, specHash, specHashScope, strictTdd, ...(adoptExisting ? { adoptedMidflight: true } : {}), amendmentCount, immutableTests: existingImmutableTests, bindingPath, binding: os.readChangeBinding(gitDir) };
    }
    emitOut(parsed.options.json, out, () => {
      console.log(out.mode === 'cleared' ? `[bind-change] cleared (${gitDir})` : out.mode === 'none' ? `[bind-change] none: ${out.reason}` : `[bind-change] openspec: ${out.change}${out.strictTdd ? ' [strict-tdd]' : ''}${out.adoptedMidflight ? ' [adopted-midflight]' : ''} (${out.bindingPath})`);
      if (out.reminder) console.log(`NOTE: ${out.reminder}`);
    });
    return 0;
  }
  if (command === 'amend-change') {
    const parsed = parseOrFail({ reason: 'value', change: 'value', cwd: 'value', json: 'boolean' }, rest);
    if (parsed.positional.length) fail(`Usage: pipeline-run.mjs ${USAGE['amend-change']}`, 2);
    const targetCwd = path.resolve(parsed.options.cwd || process.cwd());
    const g = await git();
    const rootDir = g.repoTopLevel(targetCwd);
    if (!rootDir) fail(`not a git repository: ${targetCwd}`, 3);
    const os = await import('./lib/openspec.mjs');
    const found = os.findOpenSpecChange({ cwd: targetCwd, root: rootDir, base: null, change: parsed.options.change || null });
    if (found?.error) fail(found.error, 2);
    if (!found || found.mode === 'none') fail('no bound OpenSpec change to amend', 2);
    const out = os.amendChange({ cwd: targetCwd, dir: found.dir, reason: parsed.options.reason || '' });
    emitOut(parsed.options.json, out, () => {
      if (!out.ok) { console.error(`[amend-change] FAIL: ${out.error}`); return; }
      console.log(`[amend-change] ok: ${out.change} (#${out.amendmentCount}, specHash=${out.specHash?.slice(0, 12)})`);
      if (out.warning) console.log(`WARN: ${out.warning}`);
    });
    return out.ok ? 0 : (out.code ?? 1);
  }
  if (command === 'contract-check') {
    const parsed = parseOrFail({ change: 'value', base: 'value', closure: 'boolean', cwd: 'value', json: 'boolean' }, rest);
    if (parsed.positional.length) fail(`Usage: pipeline-run.mjs ${USAGE['contract-check']}`, 2);
    const targetCwd = path.resolve(parsed.options.cwd || process.cwd());
    const g = await git();
    const rootDir = g.repoTopLevel(targetCwd);
    if (!rootDir) fail(`not a git repository: ${targetCwd}`, 3);
    const os = await import('./lib/openspec.mjs');
    const found = os.findOpenSpecChange({ cwd: targetCwd, root: rootDir, base: null, change: parsed.options.change || null });
    if (found?.error) fail(found.error, 2);
    if (!found || found.mode === 'none') {
      const out = { ok: true, skipped: true, reason: found?.mode === 'none' ? 'bound-none' : 'no-change', change: null, source: found?.source || null, ...(found?.mode === 'none' ? { noneReason: found.reason } : {}) };
      emitOut(parsed.options.json, out, () => console.log(`[contract-check] skipped (${out.reason})`));
      return 0;
    }
    const startedAt = Date.now();
    const baseRef = parsed.options.base || g.defaultBranchOf(rootDir) || 'main';
    const result = os.checkContractStructure({ dir: found.dir, repoRoot: rootDir, requireFilledFacts: true, checkImmutableOverlap: true, base: baseRef, emitSizeTelemetry: true });
    let closure = null;
    if (parsed.options.closure) {
      closure = os.checkSpecClosure({ cwd: targetCwd, base: baseRef, head: 'HEAD', dir: found.dir });
    }
    const ok = result.ok && (!closure || closure.ok);
    const out = { ...result, ...(closure ? { closure } : {}), ok, change: found.name, source: found.source, durationMs: Date.now() - startedAt };
    emitOut(parsed.options.json, out, () => {
      console.log(`[contract-check] ${found.name} (${found.source}): ${ok ? 'PASS' : 'FAIL'} errors=${result.errors.length} advisories=${result.advisories.length}${closure ? ` untracedScenarios=${closure.untracedScenarios?.length || 0}` : ''} (${out.durationMs}ms)`);
      for (const e of result.errors) console.error(`FAIL: ${e.code}: ${e.message}`);
      if (closure && !closure.ok) console.error(`FAIL: closure: ${closure.error || `untraced SCEN ID(s): ${(closure.untracedScenarios || []).join(', ')}`}`);
      for (const a of result.advisories) console.log(`ADVISE: ${a}`);
    });
    return ok ? 0 : 1;
  }
  if (command === 'record-review') {
    const parsed = parseOrFail({ mode: 'value', verdict: 'value', reviewer: 'value', sha: 'value', p0: 'value', p1: 'value', p2: 'value', 'change-dir': 'value', 'write-review-md': 'boolean', reason: 'value', 'extra-round': 'boolean', incremental: 'boolean', cwd: 'value', json: 'boolean' }, rest);
    if (parsed.positional.length) fail('record-review takes options only (--mode --verdict --reviewer ...)');
    const hasCounts = parsed.options.p0 !== undefined || parsed.options.p1 !== undefined || parsed.options.p2 !== undefined;
    const counts = hasCounts ? { p0: parsed.options.p0, p1: parsed.options.p1, p2: parsed.options.p2 } : null;
    try {
      const out = (await import('./lib/review-record.mjs')).recordReview({ cwd: parsed.options.cwd || process.cwd(), mode: parsed.options.mode || 'tier2', verdict: parsed.options.verdict, reviewer: parsed.options.reviewer, sha: parsed.options.sha || 'HEAD', changeDir: parsed.options['change-dir'] || null, writeReviewMd: Boolean(parsed.options['write-review-md']), reason: parsed.options.reason || '', extraRound: Boolean(parsed.options['extra-round']), incremental: Boolean(parsed.options.incremental), counts });
      emitOut(parsed.options.json, out, () => {
        console.log(`[record-review] ${out.line} (${out.targets.join(', ')})`);
        if (out.budgetExhausted && out.verdict === 'BLOCKED') {
          console.log(`[record-review] ${out.mode.toUpperCase()} review budget exhausted (blockedRounds=${out.blockedRounds}, max=${out.effectiveMaxRounds}); escalate verbatim to human.`);
        } else if (out.verdict === 'BLOCKED' && out.converging) {
          console.log(`[record-review] ${out.mode.toUpperCase()} converging (0 P0, <=1 P1); 1 final auto-recheck round allowed on a new SHA (hard cap ${out.effectiveMaxRounds}).`);
        }
      });
      return 0;
    } catch (e) { fail(e.message, 2); }
  }
  if (command === 'radar') {
    const parsed = parseOrFail({ base: 'value', cwd: 'value', json: 'boolean' }, rest);
    if (parsed.positional.length) fail(`Usage: pipeline-run.mjs ${USAGE.radar}`);
    const out = (await git()).detectWorktreeOverlaps({ cwd: path.resolve(parsed.options.cwd || process.cwd()), base: parsed.options.base || null });
    emitOut(parsed.options.json, out, () => { console.log(`[radar] worktree=${out.currentWorktree || 'none'} base=${out.base || 'none'} checked=${out.checkedWorktrees} overlaps=${out.overlaps.length}`); for (const o of out.overlaps) console.log(`OVERLAP ${o.branch} (${o.worktree}): ${o.files.join(', ')}`); });
    return 0;
  }
  if (command === 'repo-map') {
    const parsed = parseOrFail({ cwd: 'value', write: 'boolean', json: 'boolean' }, rest);
    if (parsed.positional.length) fail(`Usage: pipeline-run.mjs ${USAGE['repo-map']}`);
    const targetCwd = path.resolve(parsed.options.cwd || process.cwd());
    const generated = (await import('./lib/code-context.mjs')).generateRepoMap(targetCwd);
    const outPath = parsed.options.write ? path.join(targetCwd, 'openspec', 'repo-map.md') : null;
    if (outPath) { fs.mkdirSync(path.dirname(outPath), { recursive: true }); fs.writeFileSync(outPath, generated.markdown, 'utf8'); }
    emitOut(parsed.options.json, { ok: true, outPath, ...generated }, () => console.log(outPath ? `[repo-map] wrote ${outPath} (${generated.markdown.length}B)` : generated.markdown));
    return 0;
  }
  if (command === 'role-spec') {
    const parsed = parseOrFail({ cwd: 'value', config: 'value', json: 'boolean' }, rest);
    if (parsed.positional.length !== 1) fail('role-spec needs <role> [--cwd <dir>] [--config <file>] [--json]');
    const [{ ROLES, profileIdOf }, { loadProfiles, profilePair, profileMatchTokens }] = await Promise.all([import('./lib/roles.mjs'), import('./lib/paseo.mjs')]);
    const [query, key] = [parsed.positional[0].trim(), parsed.positional[0].trim().toLowerCase()];
    const mappedId = profileIdOf(key).toLowerCase();
    const profiles = loadProfiles({ configPath: parsed.options.config || null }).filter(profilePair);
    const matches = profiles.filter((p) => String(p.id || '').trim().toLowerCase() === mappedId || profileMatchTokens(p, { strict: false }).includes(key));
    if (matches.length !== 1) fail(matches.length > 1 ? `ambiguous role "${query}"` : `unknown role "${query}"`);
    const p = matches[0];
    const pid = String(p.id || '').trim().toLowerCase();
    const entry = Object.entries(ROLES).find(([r]) => r === key || profileIdOf(r).toLowerCase() === pid);
    const role = entry?.[0] ?? (pid.startsWith('agent_profile_') ? pid.slice(14) : query);
    const cmdParts = ['paseo', 'run', '--provider', p.provider, '--model', p.model, ...(p.modeId ? ['--mode', p.modeId] : []), ...(parsed.options.cwd ? ['--new-workspace', 'local', '--cwd', JSON.stringify(path.resolve(parsed.options.cwd))] : [])];
    const payload = { ok: true, role, profileId: p.id || null, name: p.name || null, provider: p.provider, model: p.model, pair: profilePair(p), modeId: p.modeId ?? null, thinkingOptionId: p.thinkingOptionId ?? null, isWriter: Boolean(entry?.[1]?.isWriter), paseoRunCmd: cmdParts.join(' ') };
    emitOut(parsed.options.json, payload, () => console.log(`${payload.role} (${payload.name || payload.profileId}): ${payload.pair}\ncmd: ${payload.paseoRunCmd}`));
    return 0;
  }
  if (command === 'dispatch-slice') {
    const parsed = parseOrFail({ goal: 'value', scope: 'repeat', role: 'value', base: 'value', change: 'value', task: 'value', 'contract-none': 'value', verify: 'repeat', 'feature-only': 'boolean', 'allow-overlap': 'boolean', 'prepare-only': 'boolean', 'dry-run': 'boolean', cli: 'boolean', 'worktree-root': 'value', cwd: 'value', json: 'boolean' }, rest);
    if (parsed.positional.length !== 1) fail(`Usage: pipeline-run.mjs ${USAGE['dispatch-slice']}`);
    const out = (await import('./lib/slice-dispatch.mjs')).dispatchSlice({ slug: parsed.positional[0], goal: parsed.options.goal || '', scope: parsed.options.scope || [], role: parsed.options.role || 'gongbu', base: parsed.options.base || null, change: parsed.options.change || null, task: parsed.options.task || null, contractNone: parsed.options['contract-none'] || null, verify: parsed.options.verify || [], worktreeRoot: parsed.options['worktree-root'] || null, cwd: parsed.options.cwd || process.cwd(), featureOnly: Boolean(parsed.options['feature-only']), allowOverlap: Boolean(parsed.options['allow-overlap']), prepareOnly: Boolean(parsed.options['prepare-only']), dryRun: Boolean(parsed.options['dry-run']), cli: Boolean(parsed.options.cli), hydrateFn: hydrateWorktree });
    emitOut(parsed.options.json, out, () => {
      if (!out.ok) { console.error(`[dispatch-slice] FAILED (${out.stage}): ${out.error}`); return; }
      const stateLabel = out.agentId ? ` agent=${out.agentId}` : (out.dryRun ? ' (dry-run)' : (out.workspaceId ? ` workspace=${out.workspaceId}` : ' (prepared)'));
      console.log(`[dispatch-slice] ${out.slug}: branch=${out.branch} role=${out.role} worktree=${out.worktree}${stateLabel}`);
      if (out.verifyCommands?.length) console.log(`  verify: ${out.verifyCommands.join(' ; ')}`);
      if (out.cliWarning) console.log(`  warning: ${out.cliWarning}`);
      if (!out.agentId && !out.dryRun && out.workspaceId) console.log(`  payload: ${JSON.stringify(out.createAgentPayload)}`);
    });
    return out.ok ? 0 : (out.code ?? 1);
  }
  if (command === 'land-slice') {
    const parsed = parseOrFail({ base: 'value', verify: 'repeat', 'auto-verify': 'boolean', 'auto-review': 'boolean', cleanup: 'boolean', 'no-archive': 'boolean', 'feature-only': 'boolean', 'skip-scope-audit': 'boolean', 'contract-none': 'value', timeout: 'value', cwd: 'value', json: 'boolean' }, rest);
    if (parsed.positional.length !== 1) fail(`Usage: pipeline-run.mjs ${USAGE['land-slice']}`);
    const out = await (await import('./lib/slice-dispatch.mjs')).landSlice({ branch: parsed.positional[0], base: parsed.options.base || null, verify: parsed.options.verify || [], autoVerify: parsed.options['auto-verify'] !== false, autoReview: Boolean(parsed.options['auto-review']), cleanup: Boolean(parsed.options.cleanup), noArchive: Boolean(parsed.options['no-archive']), featureOnly: Boolean(parsed.options['feature-only']), skipScopeAudit: Boolean(parsed.options['skip-scope-audit']), contractNone: parsed.options['contract-none'] || null, timeout: parsed.options.timeout || null, cwd: parsed.options.cwd || process.cwd() });
    emitOut(parsed.options.json, out, () => { if (!out.ok) { console.error(`[land-slice] FAILED (${out.stage}): ${out.error}`); return; } console.log(`[land-slice] ok: ${out.branch} -> ${out.base} @ ${out.mergedSha?.slice(0, 7) || 'HEAD'}${out.cleanup ? ` (cleanup wt=${out.cleanup.removedWorktree} branch=${out.cleanup.deletedBranch})` : ''}`); });
    return out.ok ? 0 : (out.code ?? 1);
  }
  fail(`usage: pipeline-run.mjs ${Object.keys(USAGE).join('|')} ...`, 2);
}

try { process.exitCode = await dispatch(); }
catch (err) {
  console.error(`[pipeline-run] ${err.message}`);
  process.exitCode = typeof err?.code === 'number' ? err.code : 1;
}
