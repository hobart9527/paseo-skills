#!/usr/bin/env node
// Freeze gate: validate the DAG, scenario mapping, wave conflicts, and narrow Verify before CP-1.
import fs from 'node:fs';
import path from 'node:path';
import { isMain, emitOut } from './lib/cli.mjs';
import { parseTaskLine, parseTasks, graphErrors, computeWaves, normalizeScope, isFileWithinScopes, isTestPath, isTaskId, verifyLegs } from './lib/tasks.mjs';
import { dispatchDeps, weightedSpeedup, weightedCriticalPath, assessConcurrency, verifyScope, readsOnlyEdges, pathWithin, resolveModel, LIVE_MODEL, LEAN_MODEL, MIN_WIDE_SPEEDUP } from './lib/schedule.mjs';
import { runGit, primaryWorktree, repoTopLevel, defaultBranchOf, diffNamesZ, resolveCommit } from './lib/git.mjs';
import { realOrResolved, NON_SUBSTANTIVE_SCOPE } from './lib/paths.mjs';
import { loadSpecTree, visibleLines, scanRequirements, analyzeSpecTree } from './lib/spec-scan.mjs';
import { parseAcceptanceTable } from './lib/acceptance.mjs';
import { R0_ROLES } from './lib/roles.mjs';
import { legProves, unprovableVerifyReason } from './lib/verify-policy.mjs';
import { recordEvent } from './lib/telemetry.mjs';

const RULE_FIXES = {
  MALFORMED_LINE: 'rewrite the task line as `- [ ] <n> T-<id> <title>` with a valid id',
  DUPLICATE_ID: 'give every task a unique id', MISSING_SCOPE: 'add a non-empty `Write scope:` of repo-relative paths',
  MISSING_VERIFY: 'add an executable `Verify with:` command', UNKNOWN_REVIEW: 'use Review: strict, standard, mechanical or deferred',
  UNKNOWN_DEP: 'point Depends on at an existing task id', SELF_DEP: 'remove the self-dependency',
  USES_UNKNOWN: 'point Uses at an existing task id (never the task itself)', CYCLE: 'break the dependency cycle into a DAG',
  BAD_READS: 'use repo-relative paths without `..` or a leading slash',
  MISSING_READS_PATH: 'point Reads at a baseline path or one covered by a task Write scope; add a dependency on any writer that must run first',
  READ_BEFORE_WRITE: 'add Depends on for the reader-to-writer dependency so the artifact exists before dispatch',
  BAD_ACCEPTANCE_HEADER: 'use the seven columns Scenario, Entry, Tasks, Verify, Required, Result, Evidence in that order',
  BAD_ACCEPTANCE_REQUIRED: 'set Required to yes or no (case-insensitive)',
  MALFORMED_ACCEPTANCE_ROW: 'escape a literal pipe inside a cell as `\\|`, or keep one cell free of `|`; the row must have the header column count',
  VERIFY_JUNK_LEG: 'combine real commands with `&&`, or put shell setup in a `test*.sh` / test script and run that',
  BAD_EST: 'use Est: S, M or L', BAD_REQUIRED: 'set Required to yes or no (case-insensitive)',
  BAD_INTERFACE: 'use Interface: <repo-path>[#<symbol>]', BAD_IMPLEMENTS: 'use Implements: D-<number>[, D-<number>] (decision ids from design.md)',
  BAD_KIND: 'use Kind: skeleton (or omit it)', BAD_ACCEPTANCE_TASKS: 'list the task ids that claim this scenario in tasks.md Scenarios',
  UNKNOWN_ACCEPTANCE_TASK: 'point Tasks at ids declared in tasks.md', UNOWNED_ACCEPTANCE_SCEN: 'list a task that claims this SCEN in tasks.md Scenarios',
  UNACCEPTED_SCEN: 'add an acceptance row for every declared SCEN', UNACCEPTED_TASK_SCEN: 'list every claiming task id in one or more acceptance row Tasks cells',
  ENTRY_OWNER_UNCLAIMED: 'let the task that writes the Entry claim the SCEN, or make a row owner depend on that writer (e.g. a Kind: skeleton that pre-wires the entry)',
  COLLIDING_SCEN: 'choose a new SCEN id, or re-declare a baseline id under MODIFIED/REMOVED Requirements in this change',
  UNREADABLE_SPEC: 'make the file readable (repair or remove the dangling link/permissions); an unreadable spec cannot be checked',
  DESIGN_NAMES_TASK: 'name decisions and affected modules in design.md; let tasks.md declare Implements:',
  UNKNOWN_DECISION: 'add a decision heading (e.g. `- **D-01 <title>**` under `## Decisions`) in design.md',
  UNKNOWN_SCEN: 'claim a SCEN declared under specs/', DUPLICATE_SCEN: 'give each scenario declaration a unique SCEN id and update its task claims',
  NO_SPEC_SCEN: 'declare at least one `### Scenario: SCEN-<PREFIX>-NN` in specs/ before committing the frozen set',
  UNCLAIMED_SCEN: 'assign each declared SCEN to at least one task', NO_SCEN: 'claim at least one SCEN, or mark the task Review: mechanical',
  EMPTY_TASKS: 'write at least one parseable task line', TEST_FILE_UNOWNED: 'add the referenced file to the Write scope of the task that changes it, or narrow the test',
  FROZEN_BEHIND_MAIN: 'rebase the contract onto the default branch (or re-verify it at its tip) and re-run R0',
  R0_HUMAN_ACCEPT_UNRECORDED: 'record the human approval verbatim in run-log.md for the exact reviewed SHA, or get an anchasi pass',
  UNDECIDED_HARD_DECISION: 'get the user decision, record it with `Decided:` in proposal.md, and re-run freeze-check',
  CONTRACT: 'fix the field named in the message; see openspec-schema/templates/tasks.md for the exact shape',
  SCOPE_CONFLICT: 'add a Depends on edge between the pair, or give each task its own files',
  INTERFACE_NOT_READY: 'connect the actual skeleton owner to dispatch readiness, or use Depends on when implementation is required',
  USES_SCOPE_OVERLAP: 'add a Depends on edge between the producer and consumer, or split the overlapping Write scope',
  INTERFACE_UNOWNED: 'move the interface file into a Kind: skeleton task Write scope, or declare the skeleton that owns it',
  VERIFY_FULL_SUITE_NON_SINK: 'replace the full-suite leg with a narrow test path, and leave the suite to the sink',
  VERIFY_NOT_NARROW: 'name a runnable test path inside Write scope or Reads, or add that anchor to Reads (Reads never authorises edits)',
};

const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };
const nulList = (r) => (r.stdout || '').split('\0').filter(Boolean);
const CLAIMABLE_FILE = /\.(?:[cm]?[jt]sx?|py|go|rs|rb|java|kt|swift|php|sh|bash)$/i;
const SHELL_CONSTRUCT = /\b(?:for|while|if|case|until)\b/;
const CONTROL_LEG = /^(?:set(?:\s|$)|exit(?:\s|$)|true$|false$|do(?:\s|$)|done$|fi$|else$|then$|esac$)/;
const USER_ENTRY = /(?:^|\s)UI(?:\s|$)|\b(?:GET|POST|PUT|PATCH|DELETE|HEAD)\s+\/\S/i;
const HIGH_RISK_RISK = /^(?:auth|authz|permissions?|security|money|payments?|billing|ledger|concurrency|persistence|state-?machine|external-write)$/i;
const HIGH_RISK_PATH = /(?:^|\/)(?:auth|authz|permissions?|payments?|billing|money|ledger|state-?machine|concurren\w*|locks?|migrations?)(?:\/|[-_.]|$)/i;
const HELPER_DIR = /(?:^|\/)(?:utils?|helpers?|libs?|lib|domain|types?|constants?|models?)(?:\/|$)/i;
const ENTRY_DIR = /(?:^|\/)(?:routes?|routers?|controllers?|handlers?|endpoints?|services?|api|pages?|views?|components?|screens?|app)(?:\/|$)/i;
const RENDER_FILE = /\.(?:tsx|jsx|vue|svelte|html)$/i;
const AFFECTS_MARKER = '影响模块/路径';
const AFFECTS_PATH = /(?:^|[\s`(（,，、:：])((?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\/?)/g;

function openDecisionFindings({ proposal, tasks, specText }) {
  const hardClasses = new Set(['money', 'auth', 'external-write']);
  const [blocking, advisories, entries] = [[], [], []];
  let [inOpen, cur] = [false, null];
  const close = () => { if (cur) entries.push(cur); cur = null; };
  for (const { text: line } of visibleLines(proposal ?? '')) {
    if (/^##\s+/.test(line)) { close(); inOpen = /^##\s+OPEN-DECISION\s*$/.test(line); continue; }
    if (!inOpen) continue;
    const d = line.match(/^\s*[-*]\s*\*\*(OD-\d+)\b:?\s*(.*)$/);
    if (d) { close(); cur = { id: d[1], body: [d[2]] }; } else if (cur) cur.body.push(line);
  }
  close();
  const taskBlocks = [];
  let [curId, block] = [null, []];
  for (const line of String(tasks ?? '').split(/\r?\n/)) {
    const t = parseTaskLine(line);
    if (t) { if (curId) taskBlocks.push(block.join('\n')); curId = t.id; block = [line]; } else if (curId) block.push(line);
  }
  if (curId) taskBlocks.push(block.join('\n'));
  for (const { id, body } of entries) {
    const text = body.join('\n');
    if (/(?:^|[;\s])Decided:/im.test(text)) continue;
    const cls = text.match(/(?:^|[;\s])Class:\s*(money|auth|external-write|product)\b/im)?.[1]?.toLowerCase() ?? 'missing';
    const tok = new RegExp(`(?:^|[^A-Za-z0-9_-])${id}(?![A-Za-z0-9_-])`);
    const ref = tok.test(specText) || taskBlocks.some((b) => tok.test(b));
    if (hardClasses.has(cls) || cls === 'missing') (ref ? blocking : advisories).push(`${ref ? 'UNDECIDED_HARD_DECISION' : 'ADVISORY_OPEN_DECISION'} ${id}: ${ref ? 'referenced' : 'unreferenced'} open hard decision (Class: ${cls}; open)`);
    else advisories.push(`ADVISORY_OPEN_DECISION ${id}: open product decision (Class: ${cls}; open)`);
  }
  return { blocking, advisories };
}

export async function runFreezeCheck(args = process.argv.slice(2), { quiet = false } = {}) {
  const [flags, positional, stageTokens] = [new Set(), [], []];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i].startsWith('--stage')) { stageTokens.push(args[i], args[i + 1]); i += 1; }
    else if (args[i].startsWith('--')) flags.add(args[i]);
    else positional.push(args[i]);
  }
  const [json, explain, structural, skipSignerCheck, strict, lightFlag] = ['--json', '--explain', '--structural', '--skip-signer-check', '--strict', '--light'].map((f) => flags.has(f));
  if (stageTokens.length && !(stageTokens.length === 2 && stageTokens[0] === '--stage' && stageTokens[1] === 'specs' && structural)) {
    const err = 'Usage: freeze-check.mjs <change-dir> --structural --stage specs [--json]';
    if (!quiet) console.error(err);
    return { status: 2, data: null, stderr: err };
  }
  const stage = stageTokens.length ? 'specs' : null;
  const changeDir = positional[0];
  if (!changeDir) {
    const err = 'Usage: freeze-check.mjs <change-dir> [--json] [--explain] [--structural] [--light] [--skip-signer-check] [--strict]';
    if (!quiet) console.error(err);
    return { status: 2, data: null, stderr: err };
  }

  const rawMeta = read(path.join(changeDir, '.openspec.yaml')) || '';
  const skipSpecs = /^skip_specs:\s*true\s*$/m.test(rawMeta);
  const isFanoutChange = /^fanout:\s*true\s*$/m.test(rawMeta);
  const lean = /^schema:\s*paseo-pipeline-v2\s*$/m.test(rawMeta);
  const light = lightFlag || ((/^schema:\s*paseo-tier2\s*$/m.test(rawMeta) || isFanoutChange) && !fs.existsSync(path.join(changeDir, 'proposal.md')) && !fs.existsSync(path.join(changeDir, 'acceptance.md')));

  const tasksMarkdown = read(path.join(changeDir, 'tasks.md'));
  if (tasksMarkdown === null && stage !== 'specs') {
    if (!quiet) { if (json) console.log(JSON.stringify({ error: 'tasks.md not found' })); else console.error('[freeze-check] tasks.md not found'); }
    return { status: 1, data: { error: 'tasks.md not found' }, stderr: '[freeze-check] tasks.md not found' };
  }

  const { tasks, errors } = parseTasks(tasksMarkdown ?? '');
  const blocking = errors.map((e) => `${e.code}${e.task ? ` ${e.task}` : ''}: ${e.message}`);
  const advisories = [];
  const fixes = new Map();
  const blockWithFix = (msg, fix) => { blocking.push(msg); if (fix) fixes.set(msg.match(/^([A-Z][A-Z0-9_]*)/)[1], fix); };
  const emit = (summary, verdict, count, afterText) => {
    recordEvent('freeze_check', { tier: '3', ok: summary.blocking.length === 0, verdict, reasonCode: summary.blocking[0]?.match(/^([A-Z0-9_]+)/)?.[1]?.toLowerCase(), count }, { cwd: primaryWorktree(summary.change) || summary.change });
    if (!quiet) emitOut(json, summary, () => afterText(summary));
    return { status: summary.blocking.length ? 1 : 0, data: summary, stderr: '' };
  };

  const repoRoot = repoTopLevel(changeDir);
  const specTree = loadSpecTree({ repoRoot, changeDir });
  const specAnalysis = analyzeSpecTree({ specTree, changeDir, repoRoot });
  const { declared } = specAnalysis;
  blocking.push(...specAnalysis.duplicates);
  const claimed = new Map(tasks.flatMap((t) => t.scenarios.map((s) => [s.toUpperCase(), t.id])));
  for (const t of tasks) for (const s of t.scenarios) if (!declared.has(s.toUpperCase())) blocking.push(`UNKNOWN_SCEN ${t.id}: ${s} is not declared`);
  for (const [scen, file] of declared) if (!claimed.has(scen)) blocking.push(`UNCLAIMED_SCEN: ${scen} (${file}) has no task`);
  for (const p of specAnalysis.problems) { blocking.push(p.blocking); if (!quiet) console.error(`[freeze-check] unreadable spec ${p.path}: ${p.reason}`); }
  blocking.push(...specAnalysis.collisions);
  advisories.push(...specAnalysis.advisories);

  const reqOverlapAdvisories = [];
  if (repoRoot) {
    const sections = ['ADDED', 'MODIFIED', 'REMOVED', 'RENAMED'];
    const current = Object.fromEntries(sections.map((s) => [s, new Set()]));
    for (const { text } of specTree.current) for (const f of scanRequirements(text)) current[f.section]?.add(f.name);
    const external = new Map();
    for (const { change, text } of specTree.others) {
      for (const f of scanRequirements(text)) {
        if (!current[f.section]) continue;
        const byChange = external.get(f.name) ?? external.set(f.name, new Map()).get(f.name);
        (byChange.get(change) ?? byChange.set(change, new Set()).get(change)).add(f.section);
      }
    }
    for (const name of [...new Set([...current.MODIFIED, ...current.REMOVED])].sort()) {
      const mine = current.MODIFIED.has(name) ? 'MODIFIED' : 'REMOVED';
      for (const [other, set] of [...(external.get(name) ?? new Map()).entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        const theirs = sections.filter((s) => set.has(s));
        if (theirs.length) reqOverlapAdvisories.push(`ADVISORY_REQ_OVERLAP ${name}: this change ${mine} it, and ${other} also ${theirs.join('/')} it`);
      }
    }
  }

  const currentSpecText = specTree.current.map((s) => s.text).join('\n');
  const proposalMarkdown = read(path.join(changeDir, 'proposal.md'));
  if (stage === 'specs') {
    const specCodes = new Set(['DUPLICATE_SCEN', 'COLLIDING_SCEN', 'NO_SPEC_SCEN', 'UNREADABLE_SPEC']);
    const specBlocking = blocking.filter((m) => specCodes.has(m.match(/^([A-Z][A-Z0-9_]*)/)?.[1] ?? ''));
    const dec = openDecisionFindings({ proposal: proposalMarkdown, tasks: '', specText: currentSpecText });
    specBlocking.push(...dec.blocking);
    advisories.push(...dec.advisories);
    if (declared.size === 0) (skipSpecs ? advisories : specBlocking).push(skipSpecs ? 'ADVISORY_SKIP_SPECS: .openspec.yaml sets skip_specs: true; skipping SCEN requirement checks' : 'NO_SPEC_SCEN: specs/ declares no SCEN scenario; every capability delta needs at least one');
    const summary = { change: path.resolve(changeDir), stage: 'specs', blocking: [...new Set(specBlocking)], advisories: [...new Set([...advisories.filter((m) => /^(?:ADVISORY_SHARED_SCEN|ADVISORY_OPEN_DECISION|ADVISORY_SKIP_SPECS)\b/.test(m)), ...reqOverlapAdvisories])] };
    return emit(summary, 'stage_specs', declared.size, (s) => {
      console.log(`[freeze-check] ${s.change} (stage specs)`);
      for (const i of s.advisories) console.log(`ADVISE ${i}`);
      for (const i of s.blocking) console.error(`BLOCK ${i}`);
      console.log(s.blocking.length ? `RESULT specs rejected (${s.blocking.length})` : 'RESULT specs ok');
    });
  }

  advisories.push(...reqOverlapAdvisories);
  const graphValid = tasks.length > 0 && graphErrors(errors).length === 0;
  const waves = graphValid ? computeWaves(tasks) : new Map();
  const sinkIds = new Set(tasks.filter((t) => !tasks.some((o) => (o.depends || []).includes(t.id) || (o.uses || []).includes(t.id))).map((t) => t.id));
  const waveList = [...waves.entries()].sort((a, b) => a[0] - b[0]).map(([wave, ids]) => ({ wave, ids }));
  const maxWidth = graphValid ? waveList.reduce((m, i) => Math.max(m, i.ids.length), 0) : null;
  const scopesClash = (a, b) => a.scope.some((s) => b.scope.some((o) => pathWithin(normalizeScope(s), normalizeScope(o))));

  const byId = new Map(tasks.map((t) => [t.id, t]));
  const collectReachable = (startId, edgeFn, cache) => {
    if (cache?.has(startId)) return cache.get(startId);
    const seen = new Set();
    const stack = [...edgeFn(byId.get(startId))];
    while (stack.length) { const id = stack.pop(); if (seen.has(id)) continue; seen.add(id); const n = byId.get(id); if (n) stack.push(...edgeFn(n)); }
    cache?.set(startId, seen);
    return seen;
  };
  const [dispCache, ancCache, reachCache] = [new Map(), new Map(), new Map()];
  const dispatchAncestors = (t) => collectReachable(t.id, (n) => (n ? dispatchDeps(n, tasks) : []), dispCache);
  const ancestorsOf = (id) => collectReachable(id, (n) => n?.depends || [], ancCache);
  const reaches = (from, target) => collectReachable(from, (n) => [...(n?.depends || []), ...(n?.uses || [])], reachCache).has(target);
  const dependsBetween = (a, b) => ancestorsOf(a).has(b) || ancestorsOf(b).has(a);
  const skeletonCovers = (s, o) => s.kind === 'skeleton' && o.id !== s.id && reaches(o.id, s.id);

  for (let i = 0; i < tasks.length; i += 1) {
    for (let j = i + 1; j < tasks.length; j += 1) {
      const [l, r] = [tasks[i], tasks[j]];
      if (dependsBetween(l.id, r.id) || l.uses?.includes(r.id) || r.uses?.includes(l.id) || skeletonCovers(l, r) || skeletonCovers(r, l)) continue;
      if (scopesClash(l, r)) blocking.push(`SCOPE_CONFLICT ${l.id} and ${r.id}: scopes overlap and neither depends on the other; add Depends on or split scope`);
    }
  }

  const skeletons = tasks.filter((t) => t.kind === 'skeleton');
  for (const t of tasks) {
    for (const used of t.uses || []) {
      if (used === t.id || !byId.has(used)) continue;
      const target = byId.get(used);
      if (!target.interface.length) blockWithFix(`USES_WITHOUT_INTERFACE ${t.id}: Uses ${used} but ${used} declares no Interface; freeze the symbol on the producer`, `add Interface: <path>#<symbol> to ${used}, or use Depends on if the implementation is required`);
      const ready = dispatchAncestors(t);
      for (const e of target.interface) {
        const owners = skeletons.filter((s) => isFileWithinScopes(e.split('#')[0], s.scope));
        if (owners.length && !owners.some((o) => ready.has(o.id))) blocking.push(`INTERFACE_NOT_READY ${t.id}: Uses ${used} but Interface ${e} has no skeleton owner in its dispatch dependencies`);
      }
      if (scopesClash(t, target) && !dependsBetween(t.id, target.id)) blocking.push(`USES_SCOPE_OVERLAP ${t.id} and ${used}: Write scopes overlap but no Depends on edge exists; Uses only skips the implementation wait`);
    }
    for (const e of t.interface || []) if (!skeletons.some((s) => isFileWithinScopes(e.split('#')[0], s.scope))) blocking.push(`INTERFACE_UNOWNED ${t.id}: Interface ${e} is not inside any Kind: skeleton Write scope`);
    if (t.kind === 'skeleton' && t.review !== 'mechanical') blockWithFix(`SKELETON_NOT_MECHANICAL ${t.id}: Kind: skeleton requires Review: mechanical`, `set Review: mechanical on ${t.id}`);
    if (t.review === 'deferred') {
      if (sinkIds.has(t.id)) blockWithFix(`DEFERRED_NOT_STANDARD ${t.id}: the sink cannot use Review: deferred under the compatibility rule`, 'use Review: standard or strict on the sink; only non-sink standard tasks may defer');
      if (t.riskSurface.some((r) => r === 'persistence' || r === 'security')) blockWithFix(`DEFERRED_NOT_STANDARD ${t.id}: Risk-surface ${t.riskSurface.join(', ')} cannot use Review: deferred; use Review: standard (strict only when an independent Red is wanted)`, 'use Review: standard for persistence/security surfaces (strict only for an independent Red); deferred is only for standard tasks');
    }
  }

  if (repoRoot) {
    // Batched single git ls-tree for all Reads: paths instead of N serial spawns.
    const allReads = [...new Set(tasks.flatMap((t) => t.reads))];
    const baselineFiles = allReads.length ? nulList(runGit(repoRoot, ['ls-tree', '-r', '--name-only', '-z', 'HEAD', '--', ...allReads])) : [];
    const inBaseline = (rp) => baselineFiles.some((f) => f === rp || f.startsWith(`${rp}/`));
    for (const t of tasks) {
      for (const rp of t.reads) {
        if (inBaseline(rp)) continue;
        const writers = tasks.filter((o) => isFileWithinScopes(rp, o.scope));
        if (!writers.length) { blocking.push(`MISSING_READS_PATH ${t.id}: Reads ${rp} does not exist in the repository`); continue; }
        for (const w of writers) if (w.id !== t.id && !dispatchAncestors(t).has(w.id) && !dispatchAncestors(w).has(t.id)) blocking.push(`READ_BEFORE_WRITE ${t.id}: Reads ${rp}, which is written by concurrent ${w.id}; order reader and writer with Depends on`);
      }
    }
    const seen = new Set();
    for (const t of tasks) {
      for (const scope of t.scope) {
        const testFile = path.join(repoRoot, scope);
        if (seen.has(testFile) || !isTestPath(scope) || !fs.existsSync(testFile) || !fs.statSync(testFile).isFile()) continue;
        seen.add(testFile);
        const body = read(testFile) ?? '';
        for (const m of body.matchAll(/(['"`])((?:\.{0,2}\/)?[A-Za-z0-9_.@/-]+\.[A-Za-z0-9]+)\1/g)) {
          const raw = m[2];
          if (/^[a-z]+:\/\//i.test(raw)) continue;
          const prefix = body.slice(Math.max(0, m.index - 200), m.index).trimEnd();
          if (/(?:^|[^\w$.])(?:from|import)$|\brequire\s*\($|\bimport\s*\($/.test(prefix)) continue;
          const resolved = raw.startsWith('.') ? path.relative(repoRoot, path.resolve(path.dirname(testFile), raw)) : raw.replace(/^\.\//, '');
          if (!CLAIMABLE_FILE.test(resolved) || resolved.startsWith('..') || resolved.split('/').includes('node_modules')) continue;
          if (!fs.existsSync(path.join(repoRoot, resolved)) || tasks.some((o) => isFileWithinScopes(resolved, o.scope))) continue;
          blockWithFix(`TEST_FILE_UNOWNED ${t.id}: ${scope} asserts on ${resolved}, which is outside every task Write scope; add it to the owning task's Write scope or remove the assertion`, `add ${resolved} to the Write scope of the task that changes it, or narrow the test so it does not reference it`);
        }
      }
    }
  }

  const fullSuiteSinks = [];
  for (const t of tasks) {
    const legs = verifyLegs(t.verify);
    const broadLegs = legs.filter((l) => l.broad).length;
    if (broadLegs) fullSuiteSinks.push(t.id);
    const allowed = verifyScope(t);
    const unscoped = legs.filter((l) => !l.broad && (!legProves(l) || l.paths.some((p) => !isFileWithinScopes(p, allowed))));
    if (SHELL_CONSTRUCT.test(t.verify)) advisories.push(`ADVISORY_SHELL_VERIFY ${t.id}: Verify uses shell control syntax; freeze-check splits legs naively, so only whole-command checks apply`);
    else {
      const junk = legs.filter((l) => CONTROL_LEG.test(l.command));
      if (junk.length) blocking.push(`VERIFY_JUNK_LEG ${t.id}: ${junk.map((l) => `"${l.command}"`).join(', ')} is shell setup, not a verify leg`);
      if (/\|\|/.test(t.verify)) blocking.push(`VERIFY_JUNK_LEG ${t.id}: \`||\` is split into two mandatory legs; use \`&&\` or put the check in a \`test*.sh\` script`);
    }
    if (broadLegs && !sinkIds.has(t.id)) blocking.push(`VERIFY_FULL_SUITE_NON_SINK ${t.id}: full-suite command is reserved for the sole sink`);
    if ((!sinkIds.has(t.id) || (broadLegs === 0 && t.review !== 'mechanical')) && (!legs.length || unscoped.length || broadLegs)) {
      blocking.push(`VERIFY_NOT_NARROW ${t.id}: every Verify leg must name a test/spec path inside Write scope${unscoped.length ? ` (outside: ${unscoped.map((l) => l.command).join(', ')})` : ''}`);
    }
    const testOnly = t.scope.length && t.scope.every(isTestPath);
    if (sinkIds.has(t.id) && testOnly) advisories.push(`ADVISORY_SINK_TEST_ONLY ${t.id}: sink Write scope has only test paths; check that an upstream scenario task owns the assembly/wiring entry and that this sink's integration verification is legitimate test-only work`);
    if (t.review !== 'mechanical' && !isFanoutChange) {
      if (!t.scenarios.length) blocking.push(`NO_SCEN ${t.id}: non-mechanical task must claim at least one SCEN (or be Review: mechanical)`);
      if (!sinkIds.has(t.id) && testOnly) blocking.push(`FIXTURE_ONLY_TASK ${t.id}: scope has only test paths; fold fixtures into the behavior task that breaks them`);
    }
  }
  if (fullSuiteSinks.length > 1) blocking.push(`TOO_MANY_FULL_SUITE_SINKS: ${fullSuiteSinks.join(', ')}`);

  const entryFileTokens = (cell) => cell.split(/[\s,;()]+/).map((w) => w.replace(/^[`'"]+|[`'"]+$/g, '').replace(/#.*$/, '').replace(/[.:]+$/, '')).filter((w) => /^[^`'"]*\.[A-Za-z0-9]{1,12}$/.test(w) && /[A-Za-z]/.test(w.split('.').pop()) && !w.includes('*'));
  const entryWriters = (tok) => { const n = normalizeScope(tok); return n ? tasks.filter((t) => isFileWithinScopes(n, t.scope) || t.scope.some((s) => s === n || s.endsWith(`/${n}`))).map((t) => t.id) : []; };
  const isHelperOnly = (s) => HELPER_DIR.test(s) && !ENTRY_DIR.test(s) && !RENDER_FILE.test(s);

  const acceptanceMarkdown = read(path.join(changeDir, 'acceptance.md'));
  if (!acceptanceMarkdown) { if (!light && !lean) blocking.push('MISSING_ACCEPTANCE: acceptance.md not found'); }
  else {
    const [acceptanceScenarios, requiredRows, rowsByScen, claimsByScen] = [new Set(), [], new Map(), new Map()];
    for (const t of tasks) for (const s of t.scenarios) (claimsByScen.get(s.toUpperCase()) ?? claimsByScen.set(s.toUpperCase(), new Set()).get(s.toUpperCase())).add(t.id);
    const parsedTable = parseAcceptanceTable(acceptanceMarkdown);
    if (!parsedTable.headerOk) blocking.push('BAD_ACCEPTANCE_HEADER: acceptance.md needs exactly Scenario, Entry, Tasks, Verify, Required, Result, Evidence in that order');
    for (const entry of parsedTable.entries) {
      if (entry.malformed) { blocking.push(`MALFORMED_ACCEPTANCE_ROW acceptance.md:${entry.malformed.line}: ${entry.malformed.cells} cells, header has ${entry.malformed.expectedColumns}; a literal \`|\` must be written \`\\|\``); continue; }
      const { line: ln, scen, scenRaw: lbl, tasksRaw: rawTasks, required, entry: ent, verify, result } = entry.row;
      acceptanceScenarios.add(scen);
      if (!/^(yes|no)$/i.test(required)) { blocking.push(`BAD_ACCEPTANCE_REQUIRED acceptance.md:${ln}: ${lbl} Required must be yes or no`); continue; }
      const listed = rawTasks.split(',').map((i) => i.trim()).filter(Boolean);
      const [ids, bad] = [listed.filter(isTaskId), listed.filter((i) => !isTaskId(i))];
      if (rawTasks && !listed.length) blocking.push(`BAD_ACCEPTANCE_TASKS acceptance.md:${ln} ${lbl}: Tasks cell ${rawTasks} names no task id`);
      if (bad.length) blocking.push(`BAD_ACCEPTANCE_TASKS acceptance.md:${ln} ${lbl}: Tasks token ${bad.join(', ')} is not a task id`);
      for (const id of ids) if (!byId.has(id)) blocking.push(`UNKNOWN_ACCEPTANCE_TASK ${lbl}: ${id} is not a task in tasks.md`);
      if (!rawTasks) blocking.push(`BAD_ACCEPTANCE_TASKS acceptance.md:${ln} ${lbl}: Tasks cell is empty; list claiming task id(s): ${[...(claimsByScen.get(scen) ?? [])].join(', ') || '(none)'}`);
      (rowsByScen.get(scen) ?? rowsByScen.set(scen, []).get(scen)).push({ ids, owners: ids, entry: ent, line: ln });
      if (/^yes$/i.test(required)) requiredRows.push({ scen: lbl, verify, result });
    }
    for (const s of acceptanceScenarios) if (!declared.has(s)) blocking.push(`UNKNOWN_ACCEPTANCE_SCEN: ${s} is not declared`);
    for (const [s, f] of declared) if (!acceptanceScenarios.has(s)) blocking.push(`UNACCEPTED_SCEN ${s} (${f}): every declared SCEN needs an acceptance row`);
    for (const [scen, rows] of rowsByScen) {
      const [union, claims] = [new Set(rows.flatMap((r) => r.owners)), claimsByScen.get(scen)];
      for (const row of rows) {
        for (const id of row.ids) if (!claims?.has(id)) blocking.push(`UNOWNED_ACCEPTANCE_SCEN ${scen}: ${id} does not claim it in tasks.md Scenarios`);
        const fileTokens = entryFileTokens(row.entry);
        for (const tok of fileTokens) {
          const writers = entryWriters(tok);
          if (writers.length && !row.owners.some((o) => writers.includes(o) || writers.some((w) => reaches(o, w)))) {
            blocking.push(`ENTRY_OWNER_UNCLAIMED ${scen} acceptance.md:${row.line}: Entry ${tok} is written by ${writers.join(', ')} but no row owner writes it or depends on its writer`);
          }
        }
        if (!fileTokens.length && USER_ENTRY.test(String(row.entry || ''))) {
          const owners = row.owners.map((id) => byId.get(id)).filter(Boolean);
          if (owners.length) {
            const prod = owners.flatMap((o) => o.scope.filter((s) => !isTestPath(s)));
            if (!prod.some((s) => !isHelperOnly(s))) {
              const txt = String(row.entry || '').trim();
              advisories.push(`ADVISORY_ENTRY_NOT_EXERCISED ${scen} acceptance.md:${row.line}: Entry ${txt.length > 60 ? `${txt.slice(0, 57)}...` : txt} is a user entry, but ${owners.map((o) => o.id).join(', ')} ${owners.length > 1 ? 'write' : 'writes'} only ${prod.join(', ') || '(test paths only)'}; the Verify cannot reach the entry, so name an owner that writes the component or route serving it`);
            }
          }
        }
      }
      for (const id of claims ?? []) if (!union.has(id)) blocking.push(`UNACCEPTED_TASK_SCEN ${id}: ${scen} is claimed but no acceptance row lists ${id}`);
    }
    if (!requiredRows.length && !(skipSpecs && declared.size === 0)) blocking.push('MISSING_REQUIRED_ACCEPTANCE: acceptance.md has no Required=yes row');
    for (const row of requiredRows) {
      if (row.result !== 'PENDING') blocking.push(`ACCEPTANCE_NOT_FROZEN ${row.scen}: Result must start PENDING`);
      if (/^`?\s*(?:!|manual|手工|自然语言)/i.test(row.verify)) blocking.push(`BAD_ACCEPTANCE_VERIFY ${row.scen}: Required=yes needs one executable command`);
      else {
        const reason = unprovableVerifyReason(row.verify.replace(/^`+|`+$/g, '').trim());
        if (reason) blocking.push(`BAD_ACCEPTANCE_VERIFY ${row.scen}: ${reason}; put the check in a script whose name starts with \`test\` (e.g. \`bash scripts/test-<name>.sh\`) or that lives under a test path, and run that — the script returns its own status`);
      }
    }
  }

  const designMarkdown = read(path.join(changeDir, 'design.md'));
  if (!designMarkdown) {
    for (const t of tasks) for (const d of t.implements) blocking.push(`UNKNOWN_DECISION ${t.id}: Implements ${d} is not a decision heading in design.md`);
  } else {
    const designVisible = visibleLines(designMarkdown).map((e) => e.text).join('\n');
    const decisions = new Set([...designVisible.matchAll(/^\s*[-*]\s*\*\*(D-\d+)\b/gm)].map((m) => m[1]));
    for (const t of tasks) {
      if (new RegExp(`(^|[^A-Za-z0-9_-])${t.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_-])`).test(designVisible)) blocking.push(`DESIGN_NAMES_TASK ${t.id}: design.md must not name task ids; name decisions and let tasks.md declare Implements:`);
      for (const d of t.implements) if (!decisions.has(d)) blocking.push(`UNKNOWN_DECISION ${t.id}: Implements ${d} is not a decision heading in design.md`);
    }
    const scopes = tasks.flatMap((t) => t.scope);
    let cur = null;
    const entries = [];
    for (const line of designVisible.split('\n')) {
      const h = line.match(/^\s*[-*]\s*\*\*(D-\d+)\b/);
      if (h) entries.push(cur = { id: h[1], lines: [line] }); else if (cur) cur.lines.push(line);
    }
    for (const e of entries) {
      const carrier = e.lines.find((l) => l.includes(AFFECTS_MARKER));
      if (!carrier) continue;
      for (const tok of [...carrier.slice(carrier.indexOf(AFFECTS_MARKER) + AFFECTS_MARKER.length).matchAll(AFFECTS_PATH)].map((m) => m[1].replace(/\/+$/, '')).filter(Boolean)) {
        if (!scopes.some((s) => pathWithin(normalizeScope(s), normalizeScope(tok)))) advisories.push(`ADVISORY_DECISION_UNOWNED ${e.id} design.md: "${tok}" is named as affected, but no task writes it; give a task that path in Write scope, or drop it from the decision`);
      }
    }
  }

  if (!proposalMarkdown && !light && !lean) blocking.push('MISSING_PROPOSAL: proposal.md not found');
  const dec = openDecisionFindings({ proposal: proposalMarkdown, tasks: tasksMarkdown, specText: currentSpecText });
  blocking.push(...dec.blocking);
  advisories.push(...dec.advisories);

  if (!structural && !light) {
    const reviewMd = read(path.join(changeDir, 'review.md'));
    const signoffs = reviewMd ? [
      ...[...reviewMd.matchAll(/^R0:\s*pass\(([^@)]+)@([a-f0-9]{7,40})\)/gim)].map((m) => ({ kind: 'pass', signer: m[1].trim(), sha: m[2], index: m.index })),
      ...(lean ? [...reviewMd.matchAll(/^R0:\s*mechanical\(@([a-f0-9]{7,40})\)/gim)].map((m) => ({ kind: 'mechanical', sha: m[1], index: m.index })) : []),
      ...[...reviewMd.matchAll(/^R0:\s*human-accept\(@([a-f0-9]{7,40})\)/gim)].map((m) => ({ kind: 'human-accept', sha: m[1], index: m.index })),
    ].sort((a, b) => a.index - b.index) : [];
    const r0Match = signoffs.at(-1);
    const inWorkTree = runGit(changeDir, ['rev-parse', '--is-inside-work-tree']).status === 0;
    const shaCommit = r0Match && inWorkTree ? resolveCommit(changeDir, `${r0Match.sha}^{commit}`) : null;
    if (!r0Match) blocking.push('MISSING_R0_SIGNOFF: review.md must contain `R0: pass(<reviewer-uuid>@<sha>)` — run anchasi R0 review before freeze — or `R0: human-accept(@<sha>)` when the human accepted the residual risk');
    else if (r0Match.kind === 'mechanical') {
      const factsText = read(path.join(changeDir, 'baseline-facts.md')) || '';
      const openDecision = /OPEN-DECISION/.test(`${factsText}\n${tasksMarkdown}`) && !/Decided:\s*\S/.test(`${factsText}\n${tasksMarkdown}`);
      const risky = tasks.filter((t) => t.review === 'adversarial' || t.review === 'strict' || t.scope.some((sc) => HIGH_RISK_PATH.test(sc)) || (t.riskSurface || []).some((r) => HIGH_RISK_RISK.test(r)));
      if (!tasks.some((t) => t.kind === 'skeleton')) blocking.push('R0_MECHANICAL_INELIGIBLE: no Wave 0 `Kind: skeleton` task; run a Fast R0 (`R0: pass(<uuid>@<sha>)`) instead');
      if (openDecision) blocking.push('R0_MECHANICAL_INELIGIBLE: unresolved OPEN-DECISION; resolve it or run a Fast R0');
      if (risky.length) blocking.push(`R0_MECHANICAL_INELIGIBLE: high-risk surface (${risky.map((t) => t.id).join(', ')}: auth/money/state-machine path or strict/adversarial review); run a single-round Fast R0`);
    } else if (r0Match.kind === 'human-accept') {
      const runLog = read(path.join(changeDir, 'run-log.md'));
      if (!runLog || !new RegExp(`^Approval: R0 residual risk accepted for ${r0Match.sha}\\s*[-—:]\\s*\\S`, 'm').test(runLog)) {
        blocking.push(`R0_HUMAN_ACCEPT_UNRECORDED: review.md records \`R0: human-accept(@${r0Match.sha})\` but run-log.md has no matching \`Approval: R0 residual risk accepted for ${r0Match.sha} — <reason>\` line; record the human approval verbatim before freezing`);
      } else {
        advisories.push(`R0_HUMAN_EXCEPTION: freeze relies on a human risk acceptance at ${r0Match.sha}, not an independent anchasi pass; the open items and reasons must be recorded in rulings.md`);
        if (!/^(?:[-*]\s+)?R0-\d+-/m.test(read(path.join(changeDir, 'rulings.md')) || '')) advisories.push('R0_HUMAN_EXCEPTION_UNRULED: rulings.md has no `R0-<round>-<n>` entries; record each open item and why it was accepted');
      }
    } else {
      if (shaCommit) {
        const signed = runGit(changeDir, ['log', '--format=%H%x00%(trailers:key=Pipeline-Author,valueonly,separator=%x2C)', r0Match.sha, '--', '.']);
        const signer = r0Match.signer.trim().toLowerCase();
        const authors = (signed.stdout || '').split('\n').filter(Boolean).flatMap((l) => l.split('\0')[1]?.split(',') ?? []).filter(Boolean);
        if (signed.status === 0 && authors.some((a) => { const c = a.trim().toLowerCase(); return !!c && (c === signer || (c.length >= 7 && signer.startsWith(c)) || (signer.length >= 7 && c.startsWith(signer))); })) {
          blocking.push(`R0_SELF_REVIEW: signer ${r0Match.signer} is a Pipeline-Author of a contract commit reachable at ${r0Match.sha}; the contract author cannot mint its own R0 pass — dispatch an independent anchasi R0 review`);
        }
      }
      if (!skipSignerCheck) {
        const { listAgents, inspectAgent, findAgents, nameOf } = await import('./lib/paseo.mjs');
        const { agents, error } = listAgents();
        if (error) advisories.push(`R0_SIGNER_UNVERIFIED: ${error}; signer ${r0Match.signer} was not checked against Paseo`);
        else {
          const hits = findAgents(r0Match.signer, agents);
          const resolved = hits.length === 1 ? hits[0] : hits.length === 0 ? inspectAgent(r0Match.signer) : null;
          if (hits.length > 1) blocking.push(`R0_SIGNER_UNKNOWN: signer ${r0Match.signer} matches ${hits.length} agents; use the full agent uuid`);
          else if (!resolved) blocking.push(`R0_SIGNER_UNKNOWN: signer ${r0Match.signer} is not a Paseo agent`);
          else if (!new RegExp(`(?:${R0_ROLES.join('|')})`, 'i').test(nameOf(resolved))) advisories.push(`R0_SIGNER_NOT_R0: signer name "${nameOf(resolved)}" does not match an R0 reviewer role (${R0_ROLES.join('/')}); confirm the R0 reviewer identity`);
        }
      }
    }
    if (r0Match && inWorkTree) {
      if (!shaCommit) blocking.push(`STALE_R0_SIGNOFF: reviewed commit ${r0Match.sha} does not exist in this repository`);
      else {
        const diff = runGit(changeDir, ['diff', '--no-renames', '--name-only', '-z', r0Match.sha, '--', '.']);
        const untracked = runGit(changeDir, ['ls-files', '--others', '--exclude-standard', '--full-name', '-z', '--', '.']);
        const changeRoot = path.relative(realOrResolved(repoRoot || changeDir), realOrResolved(changeDir));
        const exempt = new Set(['baseline-facts.md', 'review.md', 'rulings.md', 'run-log.md'].map((f) => path.join(changeRoot, f)));
        const drift = [...new Set([...nulList(diff), ...nulList(untracked)])].filter((f) => !exempt.has(f));
        if (diff.status !== 0) blocking.push(`STALE_R0_SIGNOFF: cannot diff contract against reviewed commit ${r0Match.sha}`);
        else if (drift.length) blocking.push(`STALE_R0_SIGNOFF: contract changed after R0 reviewed ${r0Match.sha}: ${drift.slice(0, 5).join(', ')} — re-run anchasi R0`);
        const base = defaultBranchOf(changeDir);
        if (base && runGit(changeDir, ['merge-base', '--is-ancestor', r0Match.sha, base]).status === 0) {
          const behind = runGit(changeDir, ['rev-list', '--count', `${r0Match.sha}..${base}`]);
          const count = Number.parseInt(behind.stdout.trim(), 10);
          if (behind.status === 0 && count > 0) {
            (strict ? blocking : advisories).push(`${strict ? 'FROZEN_BEHIND_MAIN' : 'ADVISORY_FROZEN_BEHIND'}: ${base} has ${count} commit(s) since the frozen base ${r0Match.sha} (git rev-list --count ${r0Match.sha}..${base}); rebase the contract or re-verify it against ${base} before dispatch`);
          }
        }
      }
    }
  }

  const intRefs = runGit(changeDir, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/integration/']);
  const defaultBranch = intRefs.status === 0 ? defaultBranchOf(changeDir) : null;
  if (defaultBranch) {
    const own = `integration/${path.basename(path.resolve(changeDir))}`;
    for (const br of intRefs.stdout.split('\n').map((l) => l.trim()).filter((l) => l && l !== own)) {
      const changed = diffNamesZ(changeDir, ['--no-renames', `${defaultBranch}...${br}`]);
      for (const t of tasks) {
        const overlap = changed.filter((f) => isFileWithinScopes(f, t.scope));
        if (overlap.length) advisories.push(`CROSS_CHANGE_SCOPE_OVERLAP ${t.id} vs ${br}: ${overlap.slice(0, 5).join(', ')}`);
      }
    }
  }

  if (!tasks.length) blocking.push('EMPTY_TASKS: tasks.md parsed to zero tasks');
  const speedup = graphValid ? Number((tasks.length / waveList.length).toFixed(2)) : null;
  const evalModel = lean ? LEAN_MODEL : LIVE_MODEL;
  const weighted = graphValid ? weightedSpeedup(tasks, evalModel) : null;
  const concurrency = graphValid ? assessConcurrency(tasks, { mode: light ? 'light' : (lean ? 'lean' : 'full'), model: evalModel }) : null;
  const netSpeedup = concurrency ? concurrency.netSpeedup : null;
  const criticalChain = graphValid ? weightedCriticalPath(tasks, evalModel).chain.map((id, idx, arr) => {
    const [prev, cur] = [idx > 0 ? byId.get(arr[idx - 1]) : null, byId.get(id)];
    const via = !prev || !cur ? null : (cur.uses?.includes(prev.id) && !cur.depends?.includes(prev.id)) ? 'uses' : scopesClash(prev, cur) ? 'scope' : (prev.reads?.length && cur.reads?.some((r) => prev.reads.some((o) => pathWithin(r, o)))) ? 'reads' : 'logical';
    return { id, via };
  }) : [];

  const policy = resolveModel();
  if (graphValid) {
    const chainIds = new Set(criticalChain.map((s) => s.id));
    const edges = readsOnlyEdges(tasks);
    if (edges.length) advisories.push(`ADVISORY_READS_ONLY_EDGE ${edges.map((e) => `${e.task} -> ${e.dep} (${e.shared.join(', ')})${chainIds.has(e.task) && chainIds.has(e.dep) ? ' on the critical chain' : ''}`).join('; ')}: the pair shares only a read-only fixture and Write scopes do not overlap; merge-task replays it after either side merges. Record in design.md whether the edge is still needed before CP-1.`);
  }

  const substantiveIds = new Set(tasks.filter((t) => (t.scope || []).some((s) => !NON_SUBSTANTIVE_SCOPE.test(String(s).trim()))).map((t) => t.id));
  const substantiveMaxWidth = graphValid ? waveList.reduce((m, w) => Math.max(m, w.ids.filter((id) => substantiveIds.has(id)).length), 0) : 0;
  if (graphValid && maxWidth >= 2 && tasks.length >= 4 && (substantiveIds.size < 4 || substantiveMaxWidth < 2)) {
    advisories.push(`ADVISORY_PSEUDO_TIER3_PADDING: only ${substantiveIds.size} substantive code/test tasks (substantiveMaxWidth=${substantiveMaxWidth}) after excluding doc/run-log-only tasks; routing to Tier 2 handoff`);
  }
  const capabilityCount = new Set(specTree.current.map((e) => path.relative(path.join(changeDir, 'specs'), e.file).split(path.sep)[0]).filter(Boolean)).size;
  const distinctSourceScopes = new Set(tasks.flatMap((t) => t.scope).filter((s) => !isTestPath(s) && !NON_SUBSTANTIVE_SCOPE.test(String(s).trim()))).size;
  const whatSec = (proposalMarkdown || '').split(/^##\s+What Changes\s*$/m)[1]?.split(/^##\s+/m)[0] ?? '';
  const ruleCount = (whatSec.match(/^\s*[-*]\s+R\d+\b/gm) || []).length || (whatSec.match(/^\s*[-*]\s+\S/gm) || []).length;
  if (capabilityCount > 2 || ruleCount > 10 || distinctSourceScopes > 12 || tasks.length > 8) {
    advisories.push(`ADVISORY_ENTROPY_SPLIT: change exceeds single-package entropy budget (capabilities=${capabilityCount}/2, rules=${ruleCount}/10, sourceScopes=${distinctSourceScopes}/12, tasks=${tasks.length}/8); split into smaller vertical changes unless explicitly overridden by human`);
  }
  if (capabilityCount >= 4 || distinctSourceScopes > 24 || declared.size > 40) {
    const openSec = String(proposalMarkdown || '').split(/^##\s+OPEN-DECISION\s*$/m)[1]?.split(/^##\s+/m)[0] ?? '';
    const rulings = read(path.join(changeDir, 'rulings.md')) || '';
    if (!((/(?:entropy|split|capabilit|single-package)/i.test(openSec) && /(?:^|[;\s])Decided:\s*\S+/im.test(openSec)) || (/(?:R0-ADV|Decided:)/i.test(rulings) && /(?:entropy|split|capabilit)/i.test(rulings)))) {
      blocking.push(`UNDECIDED_HARD_DECISION ENTROPY_SPLIT: severe single-package entropy (capabilities=${capabilityCount}/2, sourceScopes=${distinctSourceScopes}/12, scenarios=${declared.size}); split into smaller vertical changes or record explicit human decision (\`Decided: <user words, date>\`) in proposal.md OPEN-DECISION`);
    }
  }
  for (const t of tasks) {
    const srcCount = t.scope.filter((s) => !isTestPath(s) && !NON_SUBSTANTIVE_SCOPE.test(String(s).trim())).length;
    if (t.scenarios.length > 10 || srcCount > 10) advisories.push(`ADVISORY_OVERSIZED_TASK ${t.id}: ${t.scenarios.length} scenarios / ${srcCount} source scopes (>10); split slice or use Review: strict (ceshi Red) on risky surfaces`);
    else if (t.kind !== 'skeleton' && srcCount > 5) advisories.push(`ADVISORY_MICRO_SLICE_WIDE ${t.id}: ${srcCount} source scopes (>5 micro-slice target); split into <=5-file slices (<=500 LOC) to curb FINAL rework`);
  }

  const fanOut = new Map(tasks.map((t) => [t.id, tasks.filter((o) => o.id !== t.id && dispatchDeps(o, tasks).includes(t.id)).length]));
  for (const t of tasks) {
    if (t.kind === 'skeleton') continue;
    const fo = fanOut.get(t.id) ?? 0;
    if (fo >= 2 && (t.est === 'L' || t.scenarios.length > 6)) {
      (lean || flags.has('--strict-hub') ? blocking : advisories).push(`${lean || flags.has('--strict-hub') ? 'BLOCK_HUB_BOTTLENECK' : 'ADVISORY_HUB_BOTTLENECK'} ${t.id}: fanOut=${fo}, Est=${t.est || 'M'}, scenarios=${t.scenarios.length}; move shared types/contracts/stubs into a Wave 0 \`Kind: skeleton\` task and let consumers use \`Uses: ${t.id}\`, or split into orthogonal slices of <=5 scenarios`);
    }
    if (t.review === 'strict' && fo >= 1) advisories.push(`ADVISORY_SERIAL_STRICT_PENALTY ${t.id}: Review: strict serializes ceshi -> implementer on a task with ${fo} downstream consumer(s); prefer Review: standard or adversarial`);
  }
  if (lean) {
    const bytes = ['baseline-facts.md', 'tasks.md', 'proposal.md', 'design.md', 'acceptance.md'].reduce((n, f) => n + Buffer.byteLength(read(path.join(changeDir, f)) || ''), 0) + specTree.current.reduce((n, e) => n + Buffer.byteLength(read(e.file) || ''), 0);
    if (bytes > 20 * 1024) advisories.push(`ADVISORY_CONTRACT_BLOAT: contract is ${(bytes / 1024).toFixed(1)}KB (> 20KB lean budget); cut prose, keep SCEN assertions and tasks.md only`);
  }

  const openHardDecisionBlock = blocking.some((i) => i.startsWith('UNDECIDED_HARD_DECISION '));
  const lightParallelMet = graphValid && !openHardDecisionBlock && substantiveIds.size >= 2 && substantiveMaxWidth >= 2 && concurrency?.recommend === 'parallel';
  const netNegativeFull = Boolean(concurrency && concurrency.netSpeedup < 1.0);
  const roiMet = substantiveIds.size >= 4 && !netNegativeFull && ((substantiveMaxWidth >= 3 && (weighted ?? 0) >= MIN_WIDE_SPEEDUP) || (substantiveMaxWidth >= 2 && (weighted ?? 0) >= policy.minSpeedup));
  if (!light && graphValid && !openHardDecisionBlock && substantiveIds.size >= 4 && (netNegativeFull || (substantiveMaxWidth === 2 && (weighted ?? 0) < policy.minSpeedup) || (substantiveMaxWidth >= 3 && (weighted ?? 0) < MIN_WIDE_SPEEDUP))) {
    const req = substantiveMaxWidth >= 3 ? MIN_WIDE_SPEEDUP : policy.minSpeedup;
    advisories.push(netNegativeFull ? `ADVISORY_LOW_ROI_HANDOFF: netSpeedup=${concurrency.netSpeedup} (< 1.0 after ${concurrency.overheadMin}m Tier 3 overhead); routing to Tier 2 handoff (or use \`pipeline-run.mjs fanout\`)` : `ADVISORY_LOW_ROI_HANDOFF: substantiveMaxWidth=${substantiveMaxWidth} with weightedSpeedup=${weighted} (< ${req}); routing to Tier 2 handoff (use Tier 2 slices (serial, or <=2 disjoint vertical slices with frozen/no shared interfaces) or widen parallelism to >=${req}x)`);
  }
  const marginalNetRoi = Boolean(!light && graphValid && concurrency && concurrency.recommend === 'serial' && roiMet);
  if (marginalNetRoi) advisories.push(`ADVISORY_NET_SPEEDUP_LOW: marginal netSpeedup=${concurrency.netSpeedup}x (below ${concurrency.thresholds.minNetSpeedup}x target after ${concurrency.overheadMin}m Tier 3 overhead; reason=${concurrency.reason}) — route=pipeline allowed, or prefer Tier 2 \`dispatch-slice\` / \`fanout\` for lower ceremony`);
  const route = graphValid ? (openHardDecisionBlock ? null : (light ? (lightParallelMet ? 'parallel-tier2' : 'handoff') : (roiMet ? 'pipeline' : 'handoff'))) : null;
  if (!light && /^schema:\s*paseo-pipeline(?:-v2)?\s*$/m.test(rawMeta) && route === 'pipeline' && !fs.existsSync(path.join(changeDir, 'baseline-facts.md'))) {
    advisories.push('ADVISORY_MISSING_BASELINE_FACTS: baseline-facts.md is missing for paseo-pipeline change; run Stage 0 prepare-author + Stage 1 chanpin recon before Stage 2 hanlin authoring (ADR-0006)');
  }

  const uniqBlocking = [...new Set(blocking)];
  const explanations = uniqBlocking.map((item) => {
    const m = item.match(/^([A-Z][A-Z0-9_]*)\b(?:\s+[^:]*)?:\s*(.*)$/);
    const code = m?.[1] ?? item;
    return { code, reason: m?.[2] ?? item, fix: fixes.get(code) ?? RULE_FIXES[code] ?? 'correct the contract field named in the reason and re-run freeze-check' };
  });
  const summary = {
    change: path.resolve(changeDir), ...(light ? { mode: 'light' } : {}), tasks: tasks.length, waves: waveList, maxWidth,
    maxWidthMeaning: 'largest dispatch-dependency wave; heuristic, not exact maximum concurrency', criticalPath: graphValid ? waveList.length : null,
    criticalChain, speedup, weightedSpeedup: weighted, ...(light || explain || marginalNetRoi ? { netSpeedup } : {}), ...(light || explain ? { concurrency } : {}),
    weightedSpeedupMeaning: 'unmeasured worker implementation weights; excludes coordination and FINAL review', route, blocking: uniqBlocking, advisories, explanations,
  };
  return emit(summary, route || 'invalid', tasks.length, (s) => {
    console.log(`[freeze-check] ${s.change}${light ? ' (light)' : ''}`);
    if (graphValid) {
      console.log(`tasks=${tasks.length} waves=${waveList.length} maxWidth=${maxWidth} criticalPath=${waveList.length}${(light || explain || marginalNetRoi) && netSpeedup !== null ? ` netSpeedup=${netSpeedup}` : ''}\nmaxWidth is a wave-width heuristic, not exact maximum concurrency; weighted estimates are unmeasured.`);
      const detail = openHardDecisionBlock ? 'undecided hard decision; resolve OPEN-DECISION' : route === 'pipeline' ? (marginalNetRoi ? `marginal netSpeedup=${netSpeedup}x; consider Tier 2 dispatch-slice/fanout for lower overhead` : 'wave-width gate met') : route === 'parallel-tier2' ? 'light parallel Tier 2 gate met' : 'wave-width/task-count gate not met; use Tier 2 handoff';
      console.log(`[ROUTE] ${route}: ${detail}`);
      for (const w of waveList) console.log(`WAVE ${w.wave}: ${w.ids.join(', ')}`);
      console.log(`CRITICAL ${criticalChain.map((st) => (st.via ? `-${st.via}-> ` : '') + st.id).join(' ')}`);
    } else console.log('[ROUTE] invalid: task graph invalid; fix graph errors before routing');
    for (const i of s.advisories) console.log(`ADVISE ${i}`);
    for (const i of s.blocking) console.error(`BLOCK ${i}`);
    if (explain) for (const i of s.explanations) console.error(`EXPLAIN ${i.code}: ${i.reason}\n  fix: ${i.fix}`);
    console.log(s.blocking.length ? `RESULT freeze rejected (${s.blocking.length})` : 'RESULT freeze ok');
  });
}

if (isMain(import.meta.url)) runFreezeCheck().then((r) => process.exit(r.status));
