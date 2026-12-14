#!/usr/bin/env node
// Freeze gate: validate the DAG before humans confirm CP-1.
// Deliberately small: syntax, DAG, scenario mapping, wave conflicts, narrow Verify.

import fs from 'node:fs';
import path from 'node:path';
import { parseTaskLine, parseTasks, graphErrors, computeWaves, normalizeScope, isFileWithinScopes, isTestPath, isTaskId, verifyLegs } from './lib/tasks.mjs';
import { dispatchDeps, weightedSpeedup, weightedCriticalPath, assessConcurrency, verifyScope, readsOnlyEdges, pathWithin, resolveModel, LIVE_MODEL, MIN_WIDE_SPEEDUP } from './lib/schedule.mjs';
import { runGit, primaryWorktree, repoTopLevel, defaultBranchOf, diffNamesZ, resolveCommit } from './lib/git.mjs';
import { realOrResolved } from './lib/paths.mjs';
import { loadSpecTree, visibleLines, scanRequirements, analyzeSpecTree } from './lib/spec-scan.mjs';
import { parseAcceptanceTable } from './lib/acceptance.mjs';
import { R0_ROLES } from './lib/roles.mjs';
import { NON_SUBSTANTIVE_SCOPE } from './lib/paths.mjs';
import { legProves, unprovableVerifyReason } from './lib/verify-policy.mjs';
import { recordEvent } from './lib/telemetry.mjs';

const args = process.argv.slice(2);
const flags = new Set();
const positional = [];
const stageTokens = [];
for (let index = 0; index < args.length; index += 1) {
  if (args[index].startsWith('--stage')) {
    stageTokens.push(args[index], args[index + 1]);
    index += 1;
  } else if (args[index].startsWith('--')) flags.add(args[index]);
  else positional.push(args[index]);
}
const json = flags.has('--json');
const explain = flags.has('--explain');
const structural = flags.has('--structural');
const validStage = stageTokens.length === 2 && stageTokens[0] === '--stage' && stageTokens[1] === 'specs' && structural;
if (stageTokens.length && !validStage) {
  console.error('Usage: freeze-check.mjs <change-dir> --structural --stage specs [--json]');
  process.exit(2);
}
const stage = stageTokens.length ? 'specs' : null;
const skipSignerCheck = flags.has('--skip-signer-check');
const strict = flags.has('--strict');
const lightFlag = flags.has('--light');
const changeDir = positional[0];
if (!changeDir) {
  console.error('Usage: freeze-check.mjs <change-dir> [--json] [--explain] [--structural] [--light] [--skip-signer-check] [--strict]');
  process.exit(2);
}
function read(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}
const rawMetaForLight = read(path.join(changeDir, '.openspec.yaml')) || '';
const skipSpecs = /^skip_specs:\s*true\s*$/m.test(rawMetaForLight);
const isFanoutChange = /^fanout:\s*true\s*$/m.test(rawMetaForLight);
const autoLight = (/^schema:\s*paseo-tier2\s*$/m.test(rawMetaForLight) || isFanoutChange)
  && !fs.existsSync(path.join(changeDir, 'proposal.md'))
  && !fs.existsSync(path.join(changeDir, 'acceptance.md'));
const light = lightFlag || autoLight;
const gitIn = (dir, gitArgs) => runGit(dir, gitArgs);
const nulList = (result) => (result.stdout || '').split('\0').filter(Boolean);

// One concrete fix per blocking rule, printed by --explain.
const RULE_FIXES = {
  MALFORMED_LINE: 'rewrite the task line as `- [ ] <n> T-<id> <title>` with a valid id',
  DUPLICATE_ID: 'give every task a unique id',
  MISSING_SCOPE: 'add a non-empty `Write scope:` of repo-relative paths',
  MISSING_VERIFY: 'add an executable `Verify with:` command',
  UNKNOWN_REVIEW: 'use Review: strict, standard, mechanical or deferred',
  UNKNOWN_DEP: 'point Depends on at an existing task id',
  SELF_DEP: 'remove the self-dependency',
  USES_UNKNOWN: 'point Uses at an existing task id (never the task itself)',
  CYCLE: 'break the dependency cycle into a DAG',
  BAD_READS: 'use repo-relative paths without `..` or a leading slash',
  MISSING_READS_PATH: 'point Reads at a baseline path or one covered by a task Write scope; add a dependency on any writer that must run first',
  READ_BEFORE_WRITE: 'add Depends on for the reader-to-writer dependency so the artifact exists before dispatch',
  BAD_ACCEPTANCE_HEADER: 'use the seven columns Scenario, Entry, Tasks, Verify, Required, Result, Evidence in that order',
  BAD_ACCEPTANCE_REQUIRED: 'set Required to yes or no (case-insensitive)',
  MALFORMED_ACCEPTANCE_ROW: 'escape a literal pipe inside a cell as `\\|`, or keep one cell free of `|`; the row must have the header column count',
  VERIFY_JUNK_LEG: 'combine real commands with `&&`, or put shell setup in a `test*.sh` / test script and run that',
  BAD_EST: 'use Est: S, M or L',
  BAD_REQUIRED: 'set Required to yes or no (case-insensitive)',
  BAD_INTERFACE: 'use Interface: <repo-path>[#<symbol>]',
  BAD_IMPLEMENTS: 'use Implements: D-<number>[, D-<number>] (decision ids from design.md)',
  BAD_KIND: 'use Kind: skeleton (or omit it)',
  BAD_ACCEPTANCE_TASKS: 'list the task ids that claim this scenario in tasks.md Scenarios',
  UNKNOWN_ACCEPTANCE_TASK: 'point Tasks at ids declared in tasks.md',
  UNOWNED_ACCEPTANCE_SCEN: 'list a task that claims this SCEN in tasks.md Scenarios',
  UNACCEPTED_SCEN: 'add an acceptance row for every declared SCEN',
  UNACCEPTED_TASK_SCEN: 'list every claiming task id in one or more acceptance row Tasks cells',
  ENTRY_OWNER_UNCLAIMED: 'let the task that writes the Entry claim the SCEN, or make a row owner depend on that writer (e.g. a Kind: skeleton that pre-wires the entry)',
  COLLIDING_SCEN: 'choose a new SCEN id, or re-declare a baseline id under MODIFIED/REMOVED Requirements in this change',
  UNREADABLE_SPEC: 'make the file readable (repair or remove the dangling link/permissions); an unreadable spec cannot be checked',
  DESIGN_NAMES_TASK: 'name decisions and affected modules in design.md; let tasks.md declare Implements:',
  UNKNOWN_DECISION: 'add a decision heading (e.g. `- **D-01 <title>**` under `## Decisions`) in design.md',
  UNKNOWN_SCEN: 'claim a SCEN declared under specs/',
  DUPLICATE_SCEN: 'give each scenario declaration a unique SCEN id and update its task claims',
  NO_SPEC_SCEN: 'declare at least one `### Scenario: SCEN-<PREFIX>-NN` in specs/ before committing the frozen set',
  UNCLAIMED_SCEN: 'assign each declared SCEN to at least one task',
  NO_SCEN: 'claim at least one SCEN, or mark the task Review: mechanical',
  EMPTY_TASKS: 'write at least one parseable task line',
  TEST_FILE_UNOWNED: 'add the referenced file to the Write scope of the task that changes it, or narrow the test',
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

const tasksMarkdown = read(path.join(changeDir, 'tasks.md'));
if (tasksMarkdown === null && stage !== 'specs') {
  if (json) console.log(JSON.stringify({ error: 'tasks.md not found' }));
  else console.error('[freeze-check] tasks.md not found');
  process.exit(1);
}

const { tasks, errors } = parseTasks(tasksMarkdown ?? '');
const blocking = errors.map((error) => `${error.code}${error.task ? ` ${error.task}` : ''}: ${error.message}`);
const advisories = [];
const fixes = new Map();
const blockWithFix = (msg, fix) => {
  blocking.push(msg);
  if (fix) fixes.set(msg.match(/^([A-Z][A-Z0-9_]*)/)[1], fix);
};

function emitFreezeResult(summary, { verdict, count, afterText = null }) {
  recordEvent('freeze_check', {
    tier: '3',
    ok: summary.blocking.length === 0,
    verdict,
    reasonCode: summary.blocking[0]?.match(/^([A-Z0-9_]+)/)?.[1]?.toLowerCase(),
    count,
  }, { cwd: primaryWorktree(summary.change) || summary.change });
  if (json) console.log(JSON.stringify(summary, null, 2));
  else afterText(summary);
  process.exit(summary.blocking.length ? 1 : 0);
}
const repoRoot = repoTopLevel(changeDir);
const specTree = loadSpecTree({ repoRoot, changeDir });

const specAnalysis = analyzeSpecTree({ specTree, changeDir, repoRoot });
const declared = specAnalysis.declared;
for (const message of specAnalysis.duplicates) blocking.push(message);

const claimed = new Map(tasks.flatMap((task) => task.scenarios.map((scen) => [scen.toUpperCase(), task.id])));
for (const task of tasks) {
  for (const scen of task.scenarios) if (!declared.has(scen.toUpperCase())) blocking.push(`UNKNOWN_SCEN ${task.id}: ${scen} is not declared`);
}
for (const [scen, file] of declared) if (!claimed.has(scen)) blocking.push(`UNCLAIMED_SCEN: ${scen} (${file}) has no task`);
for (const problem of specAnalysis.problems) {
  blocking.push(problem.blocking);
  console.error(`[freeze-check] unreadable spec ${problem.path}: ${problem.reason}`);
}
blocking.push(...specAnalysis.collisions);
advisories.push(...specAnalysis.advisories);

// Requirement overlap: another active change already touches a requirement we modify/remove.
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

if (stage === 'specs') {
  const specCodes = new Set(['DUPLICATE_SCEN', 'COLLIDING_SCEN', 'NO_SPEC_SCEN', 'UNREADABLE_SPEC']);
  const specBlocking = blocking.filter((message) => specCodes.has(message.match(/^([A-Z][A-Z0-9_]*)/)?.[1] ?? ''));
  const stageDecision = openDecisionFindings({
    proposal: read(path.join(changeDir, 'proposal.md')),
    tasks: '',
    specText: specTree.current.map((spec) => spec.text).join('\n'),
  });
  specBlocking.push(...stageDecision.blocking);
  for (const message of stageDecision.advisories) advisories.push(message);
  if (declared.size === 0 && !skipSpecs) specBlocking.push('NO_SPEC_SCEN: specs/ declares no SCEN scenario; every capability delta needs at least one');
  else if (declared.size === 0 && skipSpecs) advisories.push('ADVISORY_SKIP_SPECS: .openspec.yaml sets skip_specs: true; skipping SCEN requirement checks');
  const stageAdvisories = [
    ...advisories.filter((message) => /^(?:ADVISORY_SHARED_SCEN|ADVISORY_OPEN_DECISION|ADVISORY_SKIP_SPECS)\b/.test(message)),
    ...reqOverlapAdvisories,
  ];
  const summary = { change: path.resolve(changeDir), stage: 'specs', blocking: [...new Set(specBlocking)], advisories: [...new Set(stageAdvisories)] };
  emitFreezeResult(summary, {
    verdict: 'stage_specs',
    count: declared.size,
    afterText: (s) => {
      console.log(`[freeze-check] ${s.change} (stage specs)`);
      for (const item of s.advisories) console.log(`ADVISE ${item}`);
      for (const item of s.blocking) console.error(`BLOCK ${item}`);
      console.log(s.blocking.length ? `RESULT specs rejected (${s.blocking.length})` : 'RESULT specs ok');
    },
  });
}

for (const message of reqOverlapAdvisories) advisories.push(message);

const graphValid = tasks.length > 0 && graphErrors(errors).length === 0;
const waves = graphValid ? computeWaves(tasks) : new Map();
const sinkIds = new Set(tasks
  .filter((task) => !tasks.some((other) => (other.depends || []).includes(task.id) || (other.uses || []).includes(task.id)))
  .map((task) => task.id));
const waveList = [...waves.entries()].sort((a, b) => a[0] - b[0]).map(([wave, ids]) => ({ wave, ids }));
const maxWidth = graphValid ? waveList.reduce((max, item) => Math.max(max, item.ids.length), 0) : null;

const scopesClash = (left, right) => left.scope.some((scope) => right.scope.some((other) => pathWithin(normalizeScope(scope), normalizeScope(other))));

const byId = new Map(tasks.map((task) => [task.id, task]));
const collectReachable = (startId, edgeFn, cache) => {
  if (cache?.has(startId)) return cache.get(startId);
  const seen = new Set();
  const stack = [...edgeFn(byId.get(startId))];
  while (stack.length) {
    const id = stack.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    const node = byId.get(id);
    if (node) stack.push(...edgeFn(node));
  }
  cache?.set(startId, seen);
  return seen;
};
const dispatchAncestors = (task) => collectReachable(task.id, (n) => (n ? dispatchDeps(n, tasks) : []));
const ancestorsCache = new Map();
const ancestorsOf = (id) => collectReachable(id, (n) => n?.depends || [], ancestorsCache);
const reachCache = new Map();
const reaches = (from, target) => collectReachable(from, (n) => [...(n?.depends || []), ...(n?.uses || [])], reachCache).has(target);
const orderedPair = (left, right) => ancestorsOf(left.id).has(right.id) || ancestorsOf(right.id).has(left.id) || left.uses?.includes(right.id) || right.uses?.includes(left.id);
const skeletonCovers = (skeleton, other) => skeleton.kind === 'skeleton' && other.id !== skeleton.id && reaches(other.id, skeleton.id);
for (let i = 0; i < tasks.length; i += 1) {
  for (let j = i + 1; j < tasks.length; j += 1) {
    const [left, right] = [tasks[i], tasks[j]];
    if (orderedPair(left, right) || skeletonCovers(left, right) || skeletonCovers(right, left)) continue;
    if (scopesClash(left, right)) blocking.push(`SCOPE_CONFLICT ${left.id} and ${right.id}: scopes overlap and neither depends on the other; add Depends on or split scope`);
  }
}

// Uses/Reads/skeleton contract. Dispatch treats Uses as "start as soon as the interface is frozen";
// merge still waits for the producer, so a Uses pair that writes the same files needs a real
// Depends on edge to serialise the writers.
const dependsBetween = (a, b) => ancestorsOf(a).has(b) || ancestorsOf(b).has(a);
const skeletons = tasks.filter((task) => task.kind === 'skeleton');
for (const task of tasks) {
  for (const used of task.uses || []) {
    if (used === task.id || !byId.has(used)) continue;
    const target = byId.get(used);
    if (!target.interface.length) blockWithFix(`USES_WITHOUT_INTERFACE ${task.id}: Uses ${used} but ${used} declares no Interface; freeze the symbol on the producer`, `add Interface: <path>#<symbol> to ${used}, or use Depends on if the implementation is required`);
    const ready = dispatchAncestors(task);
    for (const entry of target.interface) {
      const owners = skeletons.filter((skeleton) => isFileWithinScopes(entry.split('#')[0], skeleton.scope));
      if (owners.length && !owners.some((owner) => ready.has(owner.id))) blocking.push(`INTERFACE_NOT_READY ${task.id}: Uses ${used} but Interface ${entry} has no skeleton owner in its dispatch dependencies`);
    }
    if (scopesClash(task, target) && !dependsBetween(task.id, target.id)) blocking.push(`USES_SCOPE_OVERLAP ${task.id} and ${used}: Write scopes overlap but no Depends on edge exists; Uses only skips the implementation wait`);
  }
  for (const entry of task.interface || []) {
    if (!skeletons.some((s) => isFileWithinScopes(entry.split('#')[0], s.scope))) blocking.push(`INTERFACE_UNOWNED ${task.id}: Interface ${entry} is not inside any Kind: skeleton Write scope`);
  }
  if (task.kind === 'skeleton' && task.review !== 'mechanical') blockWithFix(`SKELETON_NOT_MECHANICAL ${task.id}: Kind: skeleton requires Review: mechanical`, `set Review: mechanical on ${task.id}`);
  if (task.review === 'deferred') {
    if (sinkIds.has(task.id)) blockWithFix(`DEFERRED_NOT_STANDARD ${task.id}: the sink cannot use Review: deferred under the compatibility rule`, 'use Review: standard or strict on the sink; only non-sink standard tasks may defer');
    if (task.riskSurface.some((risk) => risk === 'persistence' || risk === 'security')) blockWithFix(`DEFERRED_NOT_STANDARD ${task.id}: Risk-surface ${task.riskSurface.join(', ')} cannot use Review: deferred; use Review: standard (strict only when an independent Red is wanted)`, 'use Review: standard for persistence/security surfaces (strict only for an independent Red); deferred is only for standard tasks');
  }
}

if (repoRoot) {
  for (const task of tasks) {
    for (const readPath of task.reads) {
      const baseline = gitIn(repoRoot, ['ls-tree', '-r', '--name-only', 'HEAD', '--', readPath]);
      if (baseline.status === 0 && baseline.stdout.trim()) continue;
      const writers = tasks.filter((other) => isFileWithinScopes(readPath, other.scope));
      if (!writers.length) {
        blocking.push(`MISSING_READS_PATH ${task.id}: Reads ${readPath} does not exist in the repository`);
        continue;
      }
      for (const writer of writers) {
        if (writer.id !== task.id && !dispatchAncestors(task).has(writer.id) && !dispatchAncestors(writer).has(task.id)) {
          blocking.push(`READ_BEFORE_WRITE ${task.id}: Reads ${readPath}, which is written by concurrent ${writer.id}; order reader and writer with Depends on`);
        }
      }
    }
  }

  const CLAIMABLE_FILE = /\.(?:[cm]?[jt]sx?|py|go|rs|rb|java|kt|swift|php|sh|bash)$/i;
  const seen = new Set();
  for (const task of tasks) {
    for (const scope of task.scope) {
      const testFile = path.join(repoRoot, scope);
      if (seen.has(testFile) || !isTestPath(scope) || !fs.existsSync(testFile) || !fs.statSync(testFile).isFile()) continue;
      seen.add(testFile);
      const body = read(testFile) ?? '';
      for (const match of body.matchAll(/(['"`])((?:\.{0,2}\/)?[A-Za-z0-9_.@/-]+\.[A-Za-z0-9]+)\1/g)) {
        const raw = match[2];
        if (/^[a-z]+:\/\//i.test(raw)) continue;
        const prefix = body.slice(Math.max(0, match.index - 200), match.index).trimEnd();
        if (/(?:^|[^\w$.])(?:from|import)$|\brequire\s*\($|\bimport\s*\($/.test(prefix)) continue;
        const resolved = raw.startsWith('.') ? path.relative(repoRoot, path.resolve(path.dirname(testFile), raw)) : raw.replace(/^\.\//, '');
        if (!CLAIMABLE_FILE.test(resolved) || resolved.startsWith('..') || resolved.split('/').includes('node_modules')) continue;
        if (!fs.existsSync(path.join(repoRoot, resolved)) || tasks.some((other) => isFileWithinScopes(resolved, other.scope))) continue;
        blockWithFix(`TEST_FILE_UNOWNED ${task.id}: ${scope} asserts on ${resolved}, which is outside every task Write scope; add it to the owning task's Write scope or remove the assertion`, `add ${resolved} to the Write scope of the task that changes it, or narrow the test so it does not reference it`);
      }
    }
  }
}

const SHELL_CONSTRUCT = /\b(?:for|while|if|case|until)\b/;
const CONTROL_LEG = /^(?:set(?:\s|$)|exit(?:\s|$)|true$|false$|do(?:\s|$)|done$|fi$|else$|then$|esac$)/;
for (const task of tasks) {
  const legs = verifyLegs(task.verify);
  const broadLegs = legs.filter((leg) => leg.broad).length;
  const allowed = verifyScope(task);
  const unscoped = legs.filter((leg) => !leg.broad && (!legProves(leg) || leg.paths.some((p) => !isFileWithinScopes(p, allowed))));
  if (SHELL_CONSTRUCT.test(task.verify)) {
    advisories.push(`ADVISORY_SHELL_VERIFY ${task.id}: Verify uses shell control syntax; freeze-check splits legs naively, so only whole-command checks apply`);
  } else {
    const junk = legs.filter((leg) => CONTROL_LEG.test(leg.command));
    if (junk.length) blocking.push(`VERIFY_JUNK_LEG ${task.id}: ${junk.map((leg) => `"${leg.command}"`).join(', ')} is shell setup, not a verify leg`);
    if (/\|\|/.test(task.verify)) blocking.push(`VERIFY_JUNK_LEG ${task.id}: \`||\` is split into two mandatory legs; use \`&&\` or put the check in a \`test*.sh\` script`);
  }
  if (broadLegs && !sinkIds.has(task.id)) blocking.push(`VERIFY_FULL_SUITE_NON_SINK ${task.id}: full-suite command is reserved for the sole sink`);
  const mustBeNarrow = !sinkIds.has(task.id) || (broadLegs === 0 && task.review !== 'mechanical');
  if (mustBeNarrow && (legs.length === 0 || unscoped.length > 0 || broadLegs > 0)) {
    blocking.push(`VERIFY_NOT_NARROW ${task.id}: every Verify leg must name a test/spec path inside Write scope${unscoped.length ? ` (outside: ${unscoped.map((leg) => leg.command).join(', ')})` : ''}`);
  }
}
for (const task of tasks) {
  const testOnly = task.scope.length && task.scope.every((scope) => isTestPath(scope));
  if (sinkIds.has(task.id) && testOnly) {
    advisories.push(`ADVISORY_SINK_TEST_ONLY ${task.id}: sink Write scope has only test paths; check that an upstream scenario task owns the assembly/wiring entry and that this sink's integration verification is legitimate test-only work`);
  }
  if (task.review === 'mechanical' || isFanoutChange) continue;
  if (!task.scenarios.length) blocking.push(`NO_SCEN ${task.id}: non-mechanical task must claim at least one SCEN (or be Review: mechanical)`);
  if (!sinkIds.has(task.id) && testOnly) {
    blocking.push(`FIXTURE_ONLY_TASK ${task.id}: scope has only test paths; fold fixtures into the behavior task that breaks them`);
  }
}


const fullSuiteSinks = tasks.filter((task) => verifyLegs(task.verify).some((leg) => leg.broad));
if (fullSuiteSinks.length > 1) blocking.push(`TOO_MANY_FULL_SUITE_SINKS: ${fullSuiteSinks.map((task) => task.id).join(', ')}`);

// Entry cells mix prose with a real entry point, so a check has to pull the file-shaped tokens
// out. Route, CLI and prose entries have no extension and are left to R0. Extensions run from
// one char (`main.c`) to long compound forms (`application.properties`); the extension must
// contain a letter so version-like numbers (`1.5`) are not read as files.
const entryFileTokens = (cell) => cell.split(/[\s,;()]+/).map((word) => word.replace(/^[`'"]+|[`'"]+$/g, '').replace(/#.*$/, '').replace(/[.:]+$/, ''))
  .filter((word) => /^[^`'"]*\.[A-Za-z0-9]{1,12}$/.test(word) && /[A-Za-z]/.test(word.split('.').pop()) && !word.includes('*'));
// Write scopes are directories or files; a short entry like `ExpenseBillForm.tsx` names the file
// without its directory, so match it as a path suffix too. No repo lookup: the tasks.md scope is
// the only authority here, which keeps the check independent of the worktree.
const entryWriters = (token) => {
  const normalized = normalizeScope(token);
  if (!normalized) return [];
  return tasks.filter((task) => isFileWithinScopes(normalized, task.scope)
    || task.scope.some((scope) => scope === normalized || scope.endsWith(`/${normalized}`))).map((task) => task.id);
};
// A user-reachable Entry names a UI path or an HTTP route. A file-shaped Entry is judged by
// ENTRY_OWNER_UNCLAIMED instead, which already knows who writes the file.
const USER_ENTRY = /(?:^|\s)UI(?:\s|$)|\b(?:GET|POST|PUT|PATCH|DELETE|HEAD)\s+\/\S/i;
const isUserEntry = (cell) => !entryFileTokens(cell).length && USER_ENTRY.test(String(cell || ''));
// Helper-only scope: a util/lib/domain module that can hold logic but cannot render or serve a
// user entry. Anything else (a component, a route, a service, a page) can carry the entry.
const HELPER_DIR = /(?:^|\/)(?:utils?|helpers?|libs?|lib|domain|types?|constants?|models?)(?:\/|$)/i;
const ENTRY_DIR = /(?:^|\/)(?:routes?|routers?|controllers?|handlers?|endpoints?|services?|api|pages?|views?|components?|screens?|app)(?:\/|$)/i;
const RENDER_FILE = /\.(?:tsx|jsx|vue|svelte|html)$/i;
const isHelperOnly = (scope) => HELPER_DIR.test(scope) && !ENTRY_DIR.test(scope) && !RENDER_FILE.test(scope);
const shortEntry = (cell) => {
  const text = String(cell || '').trim();
  return text.length > 60 ? `${text.slice(0, 57)}...` : text;
};
const acceptanceMarkdown = read(path.join(changeDir, 'acceptance.md'));
if (!acceptanceMarkdown) {
  if (!light) blocking.push('MISSING_ACCEPTANCE: acceptance.md not found');
} else {
  const acceptanceScenarios = new Set();
  const requiredRows = [];
  const rowsByScen = new Map();
  const claimsByScen = new Map();
  for (const task of tasks) {
    for (const scen of task.scenarios) {
      const k = scen.toUpperCase();
      (claimsByScen.get(k) ?? claimsByScen.set(k, new Set()).get(k)).add(task.id);
    }
  }
  const parsedTable = parseAcceptanceTable(acceptanceMarkdown);
  if (!parsedTable.headerOk) blocking.push('BAD_ACCEPTANCE_HEADER: acceptance.md needs exactly Scenario, Entry, Tasks, Verify, Required, Result, Evidence in that order');
  for (const entry of parsedTable.entries) {
    if (entry.malformed) {
      const m = entry.malformed;
      blocking.push(`MALFORMED_ACCEPTANCE_ROW acceptance.md:${m.line}: ${m.cells} cells, header has ${m.expectedColumns}; a literal \`|\` must be written \`\\|\``);
      continue;
    }
    const row = entry.row;
    const { line: rowNumber, scen, scenRaw: scenLabel, tasksRaw: rawTasks } = row;
    acceptanceScenarios.add(scen);
    if (!/^(yes|no)$/i.test(row.required)) {
      blocking.push(`BAD_ACCEPTANCE_REQUIRED acceptance.md:${rowNumber}: ${scenLabel} Required must be yes or no`);
      continue;
    }
    const listed = rawTasks.split(',').map((item) => item.trim()).filter(Boolean);
    const ids = listed.filter(isTaskId);
    const bad = listed.filter((item) => !isTaskId(item));
    if (rawTasks && !listed.length) blocking.push(`BAD_ACCEPTANCE_TASKS acceptance.md:${rowNumber} ${scenLabel}: Tasks cell ${rawTasks} names no task id`);
    if (bad.length) blocking.push(`BAD_ACCEPTANCE_TASKS acceptance.md:${rowNumber} ${scenLabel}: Tasks token ${bad.join(', ')} is not a task id`);
    for (const id of ids) if (!byId.has(id)) blocking.push(`UNKNOWN_ACCEPTANCE_TASK ${scenLabel}: ${id} is not a task in tasks.md`);
    if (!rawTasks) blocking.push(`BAD_ACCEPTANCE_TASKS acceptance.md:${rowNumber} ${scenLabel}: Tasks cell is empty; list claiming task id(s): ${[...(claimsByScen.get(scen) ?? [])].join(', ') || '(none)'}`);
    (rowsByScen.get(scen) ?? rowsByScen.set(scen, []).get(scen)).push({ ids, owners: ids, entry: row.entry, line: rowNumber });
    if (/^yes$/i.test(row.required)) requiredRows.push({ scen: scenLabel, verify: row.verify, result: row.result });
  }
  for (const scenario of acceptanceScenarios) if (!declared.has(scenario)) blocking.push(`UNKNOWN_ACCEPTANCE_SCEN: ${scenario} is not declared`);
  for (const [scen, file] of declared) if (!acceptanceScenarios.has(scen)) blocking.push(`UNACCEPTED_SCEN ${scen} (${file}): every declared SCEN needs an acceptance row`);
  for (const [scen, rows] of rowsByScen) {
    const union = new Set(rows.flatMap((row) => row.owners));
    const claims = claimsByScen.get(scen);
    for (const row of rows) {
      for (const id of row.ids) if (!(claims && claims.has(id))) blocking.push(`UNOWNED_ACCEPTANCE_SCEN ${scen}: ${id} does not claim it in tasks.md Scenarios`);
      for (const token of entryFileTokens(row.entry)) {
        const writers = entryWriters(token);
        if (writers.length && !row.owners.some((owner) => writers.includes(owner) || writers.some((writer) => reaches(owner, writer)))) {
          blocking.push(`ENTRY_OWNER_UNCLAIMED ${scen} acceptance.md:${row.line}: Entry ${token} is written by ${writers.join(', ')} but no row owner writes it or depends on its writer`);
        }
      }
      if (isUserEntry(row.entry)) {
        const owners = row.owners.map((id) => byId.get(id)).filter(Boolean);
        if (owners.length) {
          const production = owners.flatMap((owner) => owner.scope.filter((scope) => !isTestPath(scope)));
          if (!production.some((scope) => !isHelperOnly(scope))) {
            advisories.push(`ADVISORY_ENTRY_NOT_EXERCISED ${scen} acceptance.md:${row.line}: Entry ${shortEntry(row.entry)} is a user entry, but ${owners.map((o) => o.id).join(', ')} ${owners.length > 1 ? 'write' : 'writes'} only ${production.join(', ') || '(test paths only)'}; the Verify cannot reach the entry, so name an owner that writes the component or route serving it`);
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

const AFFECTS_MARKER = '影响模块/路径';
const AFFECTS_PATH = /(?:^|[\s`(（,，、:：])((?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\/?)/g;
const designAffects = (visible) => {
  const out = [];
  let current = null;
  for (const line of visible.split('\n')) {
    const heading = line.match(/^\s*[-*]\s*\*\*(D-\d+)\b/);
    if (heading) out.push(current = { id: heading[1], lines: [line] });
    else if (current) current.lines.push(line);
  }
  return out.map((entry) => {
    const carrier = entry.lines.find((line) => line.includes(AFFECTS_MARKER));
    if (!carrier) return null;
    const paths = [...carrier.slice(carrier.indexOf(AFFECTS_MARKER) + AFFECTS_MARKER.length).matchAll(AFFECTS_PATH)].map((m) => m[1].replace(/\/+$/, '')).filter(Boolean);
    return paths.length ? [entry.id, paths] : null;
  }).filter(Boolean);
};
const covers = (scope, target) => {
  const [normalized, base] = [normalizeScope(target), normalizeScope(scope)];
  return Boolean(normalized && base) && (normalized === base || normalized.startsWith(`${base}/`) || base.startsWith(`${normalized}/`));
};
{
  const designMarkdown = read(path.join(changeDir, 'design.md'));
  if (!designMarkdown) {
    for (const task of tasks) for (const d of task.implements) blocking.push(`UNKNOWN_DECISION ${task.id}: Implements ${d} is not a decision heading in design.md`);
  } else {
    const designVisible = visibleLines(designMarkdown).map((entry) => entry.text).join('\n');
    const decisions = new Set([...designVisible.matchAll(/^\s*[-*]\s*\*\*(D-\d+)\b/gm)].map((match) => match[1]));
    for (const task of tasks) {
      const pattern = new RegExp(`(^|[^A-Za-z0-9_-])${task.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_-])`);
      if (pattern.test(designVisible)) blocking.push(`DESIGN_NAMES_TASK ${task.id}: design.md must not name task ids; name decisions and let tasks.md declare Implements:`);
      for (const decision of task.implements) if (!decisions.has(decision)) blocking.push(`UNKNOWN_DECISION ${task.id}: Implements ${decision} is not a decision heading in design.md`);
    }
    const scopes = tasks.flatMap((task) => task.scope);
    for (const [heading, dPaths] of designAffects(designVisible)) {
      for (const token of dPaths) if (!scopes.some((s) => covers(s, token))) advisories.push(`ADVISORY_DECISION_UNOWNED ${heading} design.md: "${token}" is named as affected, but no task writes it; give a task that path in Write scope, or drop it from the decision`);
    }
  }
}

const proposalMarkdown = read(path.join(changeDir, 'proposal.md'));
if (!proposalMarkdown && !light) blocking.push('MISSING_PROPOSAL: proposal.md not found');

function openDecisionFindings({ proposal, tasks, specText }) {
  const hardClasses = new Set(['money', 'auth', 'external-write']);
  const blocking = [];
  const advisories = [];
  const entries = [];
  let inOpen = false;
  let current = null;
  const close = () => {
    if (current) entries.push(current);
    current = null;
  };
  for (const { text: line } of visibleLines(proposal ?? '')) {
    if (/^##\s+/.test(line)) {
      close();
      inOpen = /^##\s+OPEN-DECISION\s*$/.test(line);
      continue;
    }
    if (!inOpen) continue;
    const decision = line.match(/^\s*[-*]\s*\*\*(OD-\d+)\b:?\s*(.*)$/);
    if (decision) {
      close();
      current = { id: decision[1], body: [decision[2]] };
    } else if (current) current.body.push(line);
  }
  close();
  const taskBlocks = [];
  let currentId = null;
  let block = [];
  for (const line of String(tasks ?? '').split(/\r?\n/)) {
    const task = parseTaskLine(line);
    if (task) {
      if (currentId) taskBlocks.push(block.join('\n'));
      currentId = task.id;
      block = [line];
    } else if (currentId) block.push(line);
  }
  if (currentId) taskBlocks.push(block.join('\n'));
  const referenced = (id) => {
    const token = new RegExp(`(?:^|[^A-Za-z0-9_-])${id}(?![A-Za-z0-9_-])`);
    return token.test(specText) || taskBlocks.some((b) => token.test(b));
  };
  for (const { id, body } of entries) {
    const text = body.join('\n');
    if (/(?:^|[;\s])Decided:/im.test(text)) continue;
    const decisionClass = text.match(/(?:^|[;\s])Class:\s*(money|auth|external-write|product)\b/im)?.[1]?.toLowerCase() ?? 'missing';
    if (hardClasses.has(decisionClass) || decisionClass === 'missing') {
      if (referenced(id)) blocking.push(`UNDECIDED_HARD_DECISION ${id}: referenced open hard decision (Class: ${decisionClass}; open)`);
      else advisories.push(`ADVISORY_OPEN_DECISION ${id}: unreferenced open hard decision (Class: ${decisionClass}; open)`);
    } else advisories.push(`ADVISORY_OPEN_DECISION ${id}: open product decision (Class: ${decisionClass}; open)`);
  }
  return { blocking, advisories };
}
const decisionFindings = openDecisionFindings({ proposal: proposalMarkdown, tasks: tasksMarkdown, specText: specTree.current.map((spec) => spec.text).join('\n') });
for (const message of decisionFindings.blocking) blocking.push(message);
for (const message of decisionFindings.advisories) advisories.push(message);

if (!structural && !light) {
  const reviewMarkdown = read(path.join(changeDir, 'review.md'));
  const signoffs = reviewMarkdown ? [
    ...[...reviewMarkdown.matchAll(/^R0:\s*pass\(([^@)]+)@([a-f0-9]{7,40})\)/gim)].map((m) => ({ kind: 'pass', signer: m[1].trim(), sha: m[2], index: m.index })),
    ...[...reviewMarkdown.matchAll(/^R0:\s*human-accept\(@([a-f0-9]{7,40})\)/gim)].map((m) => ({ kind: 'human-accept', sha: m[1], index: m.index })),
  ].sort((a, b) => a.index - b.index) : [];
  const r0Match = signoffs.at(-1);
  const inWorkTree = gitIn(changeDir, ['rev-parse', '--is-inside-work-tree']).status === 0;
  const shaCommit = r0Match && inWorkTree ? resolveCommit(changeDir, `${r0Match.sha}^{commit}`) : null;
  if (!r0Match) {
    blocking.push('MISSING_R0_SIGNOFF: review.md must contain `R0: pass(<reviewer-uuid>@<sha>)` — run anchasi R0 review before freeze — or `R0: human-accept(@<sha>)` when the human accepted the residual risk');
  } else if (r0Match.kind === 'human-accept') {
    const runLog = read(path.join(changeDir, 'run-log.md'));
    if (!runLog || !new RegExp(`^Approval: R0 residual risk accepted for ${r0Match.sha}\\s*[-—:]\\s*\\S`, 'm').test(runLog)) {
      blocking.push(`R0_HUMAN_ACCEPT_UNRECORDED: review.md records \`R0: human-accept(@${r0Match.sha})\` but run-log.md has no matching \`Approval: R0 residual risk accepted for ${r0Match.sha} — <reason>\` line; record the human approval verbatim before freezing`);
    } else {
      advisories.push(`R0_HUMAN_EXCEPTION: freeze relies on a human risk acceptance at ${r0Match.sha}, not an independent anchasi pass; the open items and reasons must be recorded in rulings.md`);
      const rulings = read(path.join(changeDir, 'rulings.md'));
      if (!rulings || !/^(?:[-*]\s+)?R0-\d+-/m.test(rulings)) advisories.push('R0_HUMAN_EXCEPTION_UNRULED: rulings.md has no `R0-<round>-<n>` entries; record each open item and why it was accepted');
    }
  } else {
    if (shaCommit) {
      const signed = gitIn(changeDir, ['log', '--format=%H%x00%(trailers:key=Pipeline-Author,valueonly,separator=%x2C)', r0Match.sha, '--', '.']);
      const signer = r0Match.signer.trim().toLowerCase();
      const sameAgent = (author) => {
        const c = author.trim().toLowerCase();
        return !!c && (c === signer || (c.length >= 7 && signer.startsWith(c)) || (signer.length >= 7 && c.startsWith(signer)));
      };
      const authors = (signed.stdout || '').split('\n').filter(Boolean).flatMap((line) => line.split('\0')[1]?.split(',') ?? []).filter(Boolean);
      if (signed.status === 0 && authors.some(sameAgent)) {
        blocking.push(`R0_SELF_REVIEW: signer ${r0Match.signer} is a Pipeline-Author of a contract commit reachable at ${r0Match.sha}; the contract author cannot mint its own R0 pass — dispatch an independent anchasi R0 review`);
      }
    }
    if (!skipSignerCheck) {
      const { listAgents, inspectAgent, findAgents, nameOf } = await import('./lib/paseo.mjs');
      const signer = r0Match.signer;
      const { agents, error } = listAgents();
      if (error) advisories.push(`R0_SIGNER_UNVERIFIED: ${error}; signer ${signer} was not checked against Paseo`);
      else {
        const hits = findAgents(signer, agents);
        const resolved = hits.length === 1 ? hits[0] : hits.length === 0 ? inspectAgent(signer) : null;
        if (hits.length > 1) blocking.push(`R0_SIGNER_UNKNOWN: signer ${signer} matches ${hits.length} agents; use the full agent uuid`);
        else if (!resolved) blocking.push(`R0_SIGNER_UNKNOWN: signer ${signer} is not a Paseo agent`);
        else if (!new RegExp(`(?:${R0_ROLES.join('|')})`, 'i').test(nameOf(resolved))) advisories.push(`R0_SIGNER_NOT_R0: signer name "${nameOf(resolved)}" does not match an R0 reviewer role (${R0_ROLES.join('/')}); confirm the R0 reviewer identity`);
      }
    }
  }
  if (r0Match && inWorkTree) {
    const sha = r0Match.sha;
    if (!shaCommit) blocking.push(`STALE_R0_SIGNOFF: reviewed commit ${sha} does not exist in this repository`);
    else {
      const diff = gitIn(changeDir, ['diff', '--no-renames', '--name-only', '-z', sha, '--', '.']);
      const untracked = gitIn(changeDir, ['ls-files', '--others', '--exclude-standard', '--full-name', '-z', '--', '.']);
      const changeRoot = path.relative(realOrResolved(repoRoot || changeDir), realOrResolved(changeDir));
      const exemptRecords = new Set(['baseline-facts.md', 'review.md', 'rulings.md', 'run-log.md'].map((file) => path.join(changeRoot, file)));
      const drift = [...new Set([...nulList(diff), ...nulList(untracked)])].filter((file) => !exemptRecords.has(file));
      if (diff.status !== 0) blocking.push(`STALE_R0_SIGNOFF: cannot diff contract against reviewed commit ${sha}`);
      else if (drift.length) blocking.push(`STALE_R0_SIGNOFF: contract changed after R0 reviewed ${sha}: ${drift.slice(0, 5).join(', ')} — re-run anchasi R0`);
      const base = defaultBranchOf(changeDir);
      if (base && gitIn(changeDir, ['merge-base', '--is-ancestor', sha, base]).status === 0) {
        const behind = gitIn(changeDir, ['rev-list', '--count', `${sha}..${base}`]);
        const count = Number.parseInt(behind.stdout.trim(), 10);
        if (behind.status === 0 && count > 0) {
          const message = `${base} has ${count} commit(s) since the frozen base ${sha} (git rev-list --count ${sha}..${base}); rebase the contract or re-verify it against ${base} before dispatch`;
          (strict ? blocking : advisories).push(`${strict ? 'FROZEN_BEHIND_MAIN' : 'ADVISORY_FROZEN_BEHIND'}: ${message}`);
        }
      }
    }
  }
}

{
  const refs = gitIn(changeDir, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/integration/']);
  const defaultBranch = refs.status === 0 ? defaultBranchOf(changeDir) : null;
  if (defaultBranch) {
    const own = `integration/${path.basename(path.resolve(changeDir))}`;
    for (const branch of refs.stdout.split('\n').map((l) => l.trim()).filter((l) => l && l !== own)) {
      const changed = diffNamesZ(changeDir, ['--no-renames', `${defaultBranch}...${branch}`]);
      for (const task of tasks) {
        const overlap = changed.filter((file) => isFileWithinScopes(file, task.scope));
        if (overlap.length) advisories.push(`CROSS_CHANGE_SCOPE_OVERLAP ${task.id} vs ${branch}: ${overlap.slice(0, 5).join(', ')}`);
      }
    }
  }
}

if (tasks.length === 0) blocking.push('EMPTY_TASKS: tasks.md parsed to zero tasks');
const speedup = graphValid ? Number((tasks.length / waveList.length).toFixed(2)) : null;
const weighted = graphValid ? weightedSpeedup(tasks, LIVE_MODEL) : null;
const concurrency = graphValid ? assessConcurrency(tasks, { mode: light ? 'light' : 'full', model: LIVE_MODEL }) : null;
const netSpeedup = concurrency ? concurrency.netSpeedup : null;
const criticalChain = [];
if (graphValid) {
  const weightedChain = weightedCriticalPath(tasks, LIVE_MODEL).chain;
  for (let index = 0; index < weightedChain.length; index += 1) {
    const id = weightedChain[index];
    const previous = index > 0 ? byId.get(weightedChain[index - 1]) : null;
    const current = byId.get(id);
    let via = null;
    if (previous && current) {
      if ((current.uses || []).includes(previous.id) && !(current.depends || []).includes(previous.id)) via = 'uses';
      else if (scopesClash(previous, current)) via = 'scope';
      else if ((previous.reads || []).length
        && (current.reads || []).some((read) => (previous.reads || []).some((other) => pathWithin(read, other)))) via = 'reads';
      else via = 'logical';
    }
    criticalChain.push({ id, via });
  }
}
const policy = resolveModel();
if (graphValid) {
  const chainIds = new Set(criticalChain.map((step) => step.id));
  const edges = readsOnlyEdges(tasks);
  if (edges.length) {
    const rendered = edges.map((edge) => `${edge.task} -> ${edge.dep} (${edge.shared.join(', ')})`
      + (chainIds.has(edge.task) && chainIds.has(edge.dep) ? ' on the critical chain' : ''));
    advisories.push(`ADVISORY_READS_ONLY_EDGE ${rendered.join('; ')}: the pair shares only a read-only fixture and Write scopes do not overlap; merge-task replays it after either side merges. Record in design.md whether the edge is still needed before CP-1.`);
  }
}
const isSubstantiveTask = (task) => (Array.isArray(task?.scope) ? task.scope : [])
  .some((s) => !NON_SUBSTANTIVE_SCOPE.test(String(s).trim()));
const substantiveIds = new Set(tasks.filter(isSubstantiveTask).map((t) => t.id));
const substantiveMaxWidth = graphValid
  ? waveList.reduce((max, wave) => Math.max(max, wave.ids.filter((id) => substantiveIds.has(id)).length), 0)
  : 0;
if (graphValid && maxWidth >= 2 && tasks.length >= 4 && (substantiveIds.size < 4 || substantiveMaxWidth < 2)) {
  advisories.push(`ADVISORY_PSEUDO_TIER3_PADDING: only ${substantiveIds.size} substantive code/test tasks (substantiveMaxWidth=${substantiveMaxWidth}) after excluding doc/run-log-only tasks; routing to Tier 2 handoff`);
}
const specsDirRoot = path.join(changeDir, 'specs');
const capabilityCount = new Set(specTree.current.map((e) => path.relative(specsDirRoot, e.file).split(path.sep)[0]).filter(Boolean)).size;
const distinctSourceScopes = new Set(tasks.flatMap((t) => t.scope).filter((s) => !isTestPath(s) && !NON_SUBSTANTIVE_SCOPE.test(String(s).trim()))).size;
const ruleCount = (() => {
  if (!proposalMarkdown) return 0;
  const whatSection = proposalMarkdown.split(/^##\s+What Changes\s*$/m)[1]?.split(/^##\s+/m)[0] ?? '';
  const explicitRules = (whatSection.match(/^\s*[-*]\s+R\d+\b/gm) || []).length;
  return explicitRules > 0 ? explicitRules : (whatSection.match(/^\s*[-*]\s+\S/gm) || []).length;
})();
const totalScenarios = declared.size;
if (capabilityCount > 2 || ruleCount > 10 || distinctSourceScopes > 12 || tasks.length > 8) {
  advisories.push(`ADVISORY_ENTROPY_SPLIT: change exceeds single-package entropy budget (capabilities=${capabilityCount}/2, rules=${ruleCount}/10, sourceScopes=${distinctSourceScopes}/12, tasks=${tasks.length}/8); split into smaller vertical changes unless explicitly overridden by human`);
}
if (capabilityCount >= 4 || distinctSourceScopes > 24 || totalScenarios > 40) {
  const rulingsMarkdown = read(path.join(changeDir, 'rulings.md')) || '';
  const openSection = String(proposalMarkdown || '').split(/^##\s+OPEN-DECISION\s*$/m)[1]?.split(/^##\s+/m)[0] ?? '';
  const hasProposalEntropyDecision = /(?:entropy|split|capabilit|single-package)/i.test(openSection) && /(?:^|[;\s])Decided:\s*\S+/im.test(openSection);
  const hasRulingsEntropyOverride = /(?:R0-ADV|Decided:)/i.test(rulingsMarkdown) && /(?:entropy|split|capabilit)/i.test(rulingsMarkdown);
  if (!hasProposalEntropyDecision && !hasRulingsEntropyOverride) {
    blocking.push(`UNDECIDED_HARD_DECISION ENTROPY_SPLIT: severe single-package entropy (capabilities=${capabilityCount}/2, sourceScopes=${distinctSourceScopes}/12, scenarios=${totalScenarios}); split into smaller vertical changes or record explicit human decision (\`Decided: <user words, date>\`) in proposal.md OPEN-DECISION`);
  }
}
for (const task of tasks) {
  const taskSrcScopes = task.scope.filter((scope) => !isTestPath(scope) && !NON_SUBSTANTIVE_SCOPE.test(String(scope).trim())).length;
  if (task.scenarios.length > 10 || taskSrcScopes > 10) {
    advisories.push(`ADVISORY_OVERSIZED_TASK ${task.id}: ${task.scenarios.length} scenarios / ${taskSrcScopes} source scopes (>10); split slice or use Review: strict (ceshi Red) on risky surfaces`);
  }
}
const openHardDecisionBlock = blocking.some((item) => item.startsWith('UNDECIDED_HARD_DECISION '));
const lightParallelMet = graphValid && !openHardDecisionBlock && substantiveIds.size >= 2 && substantiveMaxWidth >= 2 && concurrency?.recommend === 'parallel';
const netNegativeFull = Boolean(concurrency && concurrency.netSpeedup < 1.0);
const roiMet = substantiveIds.size >= 4
  && !netNegativeFull
  && ((substantiveMaxWidth >= 3 && (weighted ?? 0) >= MIN_WIDE_SPEEDUP)
    || (substantiveMaxWidth >= 2 && (weighted ?? 0) >= policy.minSpeedup));
if (!light && graphValid && !openHardDecisionBlock && substantiveIds.size >= 4
  && (netNegativeFull
    || (substantiveMaxWidth === 2 && (weighted ?? 0) < policy.minSpeedup)
    || (substantiveMaxWidth >= 3 && (weighted ?? 0) < MIN_WIDE_SPEEDUP))) {
  const reqSpeedup = substantiveMaxWidth >= 3 ? MIN_WIDE_SPEEDUP : policy.minSpeedup;
  advisories.push(netNegativeFull
    ? `ADVISORY_LOW_ROI_HANDOFF: netSpeedup=${concurrency.netSpeedup} (< 1.0 after ${concurrency.overheadMin}m Tier 3 overhead); routing to Tier 2 handoff (or use \`pipeline-run.mjs fanout\`)`
    : `ADVISORY_LOW_ROI_HANDOFF: substantiveMaxWidth=${substantiveMaxWidth} with weightedSpeedup=${weighted} (< ${reqSpeedup}); routing to Tier 2 handoff (use Tier 2 slices (serial, or <=2 disjoint vertical slices with frozen/no shared interfaces) or widen parallelism to >=${reqSpeedup}x)`);
}
const marginalNetRoi = Boolean(!light && graphValid && concurrency && concurrency.recommend === 'serial' && roiMet);
if (marginalNetRoi) {
  advisories.push(`ADVISORY_NET_SPEEDUP_LOW: marginal netSpeedup=${concurrency.netSpeedup}x (below ${concurrency.thresholds.minNetSpeedup}x target after ${concurrency.overheadMin}m Tier 3 overhead; reason=${concurrency.reason}) — route=pipeline allowed, or prefer Tier 2 \`dispatch-slice\` / \`fanout\` for lower ceremony`);
}
const route = graphValid
  ? (openHardDecisionBlock ? null : (light ? (lightParallelMet ? 'parallel-tier2' : 'handoff') : (roiMet ? 'pipeline' : 'handoff')))
  : null;
const openspecMeta = read(path.join(changeDir, '.openspec.yaml')) || '';
if (!light && /^schema:\s*paseo-pipeline\s*$/m.test(openspecMeta) && route === 'pipeline' && !fs.existsSync(path.join(changeDir, 'baseline-facts.md'))) {
  advisories.push('ADVISORY_MISSING_BASELINE_FACTS: baseline-facts.md is missing for paseo-pipeline change; run Stage 0 prepare-author + Stage 1 chanpin recon before Stage 2 hanlin authoring (ADR-0006)');
}
const explanations = [...new Set(blocking)].map((item) => {
  const match = item.match(/^([A-Z][A-Z0-9_]*)\b(?:\s+[^:]*)?:\s*(.*)$/);
  const code = match?.[1] ?? item;
  return { code, reason: match?.[2] ?? item, fix: fixes.get(code) ?? RULE_FIXES[code] ?? 'correct the contract field named in the reason and re-run freeze-check' };
});
const summary = {
  change: path.resolve(changeDir),
  ...(light ? { mode: 'light' } : {}),
  tasks: tasks.length,
  waves: waveList,
  maxWidth,
  maxWidthMeaning: 'largest dispatch-dependency wave; heuristic, not exact maximum concurrency',
  criticalPath: graphValid ? waveList.length : null,
  criticalChain,
  speedup,
  weightedSpeedup: weighted,
  ...(light || explain || marginalNetRoi ? { netSpeedup } : {}),
  ...(light || explain ? { concurrency } : {}),
  weightedSpeedupMeaning: 'unmeasured worker implementation weights; excludes coordination and FINAL review',
  route,
  blocking: [...new Set(blocking)],
  advisories,
  explanations,
};
emitFreezeResult(summary, {
  verdict: route || 'invalid',
  count: tasks.length,
  afterText: (s) => {
    console.log(`[freeze-check] ${s.change}${light ? ' (light)' : ''}`);
    if (graphValid) {
      console.log(`tasks=${tasks.length} waves=${waveList.length} maxWidth=${maxWidth} criticalPath=${waveList.length}${(light || explain || marginalNetRoi) && netSpeedup !== null ? ` netSpeedup=${netSpeedup}` : ''}`);
      console.log('maxWidth is a wave-width heuristic, not exact maximum concurrency; weighted estimates are unmeasured.');
      const routeDetail = openHardDecisionBlock
        ? 'undecided hard decision; resolve OPEN-DECISION'
        : route === 'pipeline'
          ? (marginalNetRoi
            ? `marginal netSpeedup=${netSpeedup}x; consider Tier 2 dispatch-slice/fanout for lower overhead`
            : 'wave-width gate met')
          : route === 'parallel-tier2'
            ? 'light parallel Tier 2 gate met'
            : 'wave-width/task-count gate not met; use Tier 2 handoff';
      console.log(`[ROUTE] ${route}: ${routeDetail}`);
      for (const wave of waveList) console.log(`WAVE ${wave.wave}: ${wave.ids.join(', ')}`);
      console.log(`CRITICAL ${criticalChain.map((step) => (step.via ? `-${step.via}-> ` : '') + step.id).join(' ')}`);
    } else console.log('[ROUTE] invalid: task graph invalid; fix graph errors before routing');
    for (const item of s.advisories) console.log(`ADVISE ${item}`);
    for (const item of s.blocking) console.error(`BLOCK ${item}`);
    if (explain) for (const item of s.explanations) console.error(`EXPLAIN ${item.code}: ${item.reason}\n  fix: ${item.fix}`);
    console.log(s.blocking.length ? `RESULT freeze rejected (${s.blocking.length})` : 'RESULT freeze ok');
  },
});
