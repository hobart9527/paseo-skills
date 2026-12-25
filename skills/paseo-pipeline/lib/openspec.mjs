// OpenSpec strict-contract discovery, validation, static contract checks, and slice context extraction.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { runGit, repoTopLevel, gitDirOf, listWorktreesMaybe, resolveCommit, defaultBranchOf } from './git.mjs';
import { normalizeRelPath, isTestPath, isDocPath, pathsOverlap, isEphemeralScratch } from './paths.mjs';
import { emitTelemetry } from './hook-core.mjs';

export const OPENSPEC_MIN_VERSION = '2.4.1';
const BINDING_FILE = 'paseo-change-binding.json';
const SCEN_ID_RE = /SCEN-[A-Z0-9]+-\d+/gi;
const matchScens = (text) => String(text || '').match(SCEN_ID_RE) || [];

function cleanChangeName(raw) {
  const clean = String(raw || '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(clean) ? clean : null;
}

const normalizePathList = (list) => [...new Set((Array.isArray(list) ? list : []).map((p) => normalizeRelPath(p)).filter(Boolean))].sort();

export function readChangeBinding(gitDir) {
  if (!gitDir) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(gitDir, BINDING_FILE), 'utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.mode === 'none') return { mode: 'none', reason: String(parsed.reason || '') };
    if (parsed.mode === 'openspec') {
      const change = cleanChangeName(parsed.change);
      if (!change) return null;
      const specHash = typeof parsed.specHash === 'string' && parsed.specHash.trim() ? parsed.specHash.trim() : null;
      const specHashScope = parsed.specHashScope === 'specs+tasks' || parsed.specHashScope === 'specs' ? parsed.specHashScope : null;
      const immutableTests = normalizePathList(parsed.immutableTests);
      const strictTdd = parsed.strictTdd === true;
      const adoptedMidflight = parsed.adoptedMidflight === true;
      const pendingSpec = parsed.pendingSpec === true;
      const adoptedReason = typeof parsed.adoptedReason === 'string' && parsed.adoptedReason.trim() ? parsed.adoptedReason.trim() : null;
      const amendmentCount = Number.isInteger(parsed.amendmentCount) && parsed.amendmentCount > 0 ? parsed.amendmentCount : 0;
      return {
        mode: 'openspec',
        change,
        ...(specHash ? { specHash } : {}),
        ...(specHashScope ? { specHashScope } : {}),
        immutableTests,
        ...(strictTdd ? { strictTdd: true } : {}),
        ...(pendingSpec ? { pendingSpec: true } : {}),
        ...(adoptedMidflight ? { adoptedMidflight: true } : {}),
        ...(adoptedReason ? { adoptedReason } : {}),
        ...(amendmentCount ? { amendmentCount } : {}),
        ...(typeof parsed.updatedAt === 'string' ? { updatedAt: parsed.updatedAt } : {}),
      };
    }
    return null;
  } catch { return null; }
}

export function writeChangeBinding(gitDir, binding, { allowInternal = false } = {}) {
  if (!gitDir) return null;
  let entry;
  if (binding?.mode === 'none') {
    entry = { mode: 'none', reason: String(binding.reason || '').trim() };
    if (!entry.reason) return null;
  } else {
    const change = cleanChangeName(binding?.change);
    if (!change) return null;
    const specHash = typeof binding?.specHash === 'string' && binding.specHash.trim() ? binding.specHash.trim() : null;
    const specHashScope = binding?.specHashScope === 'specs+tasks' || binding?.specHashScope === 'specs' ? binding.specHashScope : null;
    const strictTdd = binding?.strictTdd === true;
    const pendingSpec = binding?.pendingSpec === true;
    const adoptedMidflight = binding?.adoptedMidflight === true;
    const adoptedReason = typeof binding?.adoptedReason === 'string' && binding.adoptedReason.trim() ? binding.adoptedReason.trim() : null;
    const amendmentCount = Number.isInteger(binding?.amendmentCount) && binding.amendmentCount > 0 ? binding.amendmentCount : 0;
    entry = {
      mode: 'openspec',
      change,
      ...(specHash ? { specHash } : {}),
      ...(specHashScope ? { specHashScope } : {}),
      immutableTests: normalizePathList(binding?.immutableTests),
      ...(strictTdd ? { strictTdd: true } : {}),
      ...(pendingSpec ? { pendingSpec: true } : {}),
      ...(adoptedMidflight ? { adoptedMidflight: true } : {}),
      ...(adoptedReason ? { adoptedReason } : {}),
      ...(amendmentCount ? { amendmentCount } : {}),
    };
  }
  if (!allowInternal) {
    const existing = readChangeBinding(gitDir);
    if (existing?.mode === 'openspec') {
      const sameOpenSpec = entry.mode === 'openspec' && entry.change === existing.change;
      const pendingDowngrade = sameOpenSpec && entry.pendingSpec === true && existing.pendingSpec !== true;
      if (!sameOpenSpec || pendingDowngrade) {
        const err = new Error(`BINDING_STATE_LOCKED: cannot overwrite ${existing.pendingSpec ? 'pending' : 'bound'} OpenSpec contract "${existing.change}" with ${entry.mode !== 'openspec' ? 'mode "none"' : pendingDowngrade ? 'a pending re-lock' : `change "${entry.change}"`}; finish \`bind-change ${existing.change}\` or let tier2-ship close/archive it.`);
        err.reasonCode = 'BINDING_STATE_LOCKED';
        err.exitCode = 49;
        throw err;
      }
    }
  }
  fs.mkdirSync(gitDir, { recursive: true });
  const filePath = path.join(gitDir, BINDING_FILE);
  fs.writeFileSync(filePath, `${JSON.stringify({ ...entry, updatedAt: new Date().toISOString() }, null, 2)}\n`, 'utf8');
  return filePath;
}

// ADR-0019: WHAT vs HOW separation — default mode freezes specs/**/*.md only;
// strictTdd (--strict-tdd) freezes both specs/**/*.md and checkbox-normalized tasks.md.
export function computeSpecHash(dir, { includeTasks = false } = {}) {
  if (!dir || !fs.existsSync(dir)) return null;
  const specFiles = walkMarkdown(path.join(dir, 'specs')).map((full) => ({
    rel: path.relative(dir, full).replace(/\\/g, '/'),
    content: fs.readFileSync(full, 'utf8').replace(/\r\n/g, '\n'),
  }));
  if (includeTasks) {
    const tasksPath = path.join(dir, 'tasks.md');
    if (fs.existsSync(tasksPath)) {
      const normalizedTasks = fs.readFileSync(tasksPath, 'utf8')
        .replace(/\r\n/g, '\n')
        .replace(/^\s*-\s*\[[ xX]\]/gm, '- [ ]');
      specFiles.push({ rel: 'tasks.md', content: normalizedTasks });
    }
  }
  specFiles.sort((a, b) => a.rel.localeCompare(b.rel));
  const hash = crypto.createHash('sha256');
  for (const { rel, content } of specFiles) {
    hash.update(`${rel}\0`).update(content, 'utf8').update('\0');
  }
  return hash.digest('hex');
}

export function checkSpecIntegrity({ dir, binding = null, changeName = null } = {}) {
  const targetName = changeName || (dir ? path.basename(dir) : null);
  if (!binding || binding.mode !== 'openspec' || !binding.specHash || (targetName && binding.change !== targetName)) {
    return { ok: true, checked: false };
  }
  const includeTasks = binding.specHashScope === 'specs+tasks' || binding.strictTdd === true;
  const actual = computeSpecHash(dir, { includeTasks });
  if (!actual || actual !== binding.specHash) {
    return {
      ok: false,
      checked: true,
      code: 47,
      reasonCode: 'SPEC_DRIFT',
      expected: binding.specHash,
      actual,
      error: `SPEC_DRIFT: frozen specHash (${binding.specHash.slice(0, 12)}) diverges from live ${targetName} (${actual ? actual.slice(0, 12) : 'missing'}); use amend-change for <=2 same-target refinements, restore specs, or explicitly re-bind.`,
    };
  }
  return { ok: true, checked: true, specHash: actual };
}

export function readProposalAmendments(dir, maxBytes = 2400) {
  if (!dir) return '';
  const proposalPath = path.join(dir, 'proposal.md');
  let raw = '';
  try { raw = fs.readFileSync(proposalPath, 'utf8').replace(/\r\n/g, '\n'); } catch { return ''; }
  const lines = raw.split('\n');
  const start = lines.findIndex((l) => /^##\s+Amendments\b/i.test(l));
  if (start < 0) return '';
  let end = start + 1;
  while (end < lines.length && !/^##\s+/.test(lines[end])) end += 1;
  const body = lines.slice(start + 1, end).join('\n').trim();
  if (!body) return '';
  return capUtf8(body, maxBytes);
}

export function findPreExistingNonSpecChanges({ cwd, base } = {}) {
  const files = new Set();
  const add = (out) => {
    for (const raw of String(out || '').split('\0')) {
      const rel = normalizeRelPath(raw);
      if (!rel || rel === 'openspec' || rel.startsWith('openspec/') || isEphemeralScratch(rel)) continue;
      files.add(rel);
    }
  };
  const cmds = [
    ...(base ? [['diff', '--no-renames', '--name-only', '-z', `${base}...HEAD`]] : []),
    ['diff', '--no-renames', '--name-only', '-z'],
    ['diff', '--cached', '--no-renames', '--name-only', '-z'],
    ['ls-files', '--others', '--exclude-standard', '-z'],
  ];
  for (const args of cmds) {
    const res = runGit(cwd, args);
    if (res.status === 0) add(res.stdout);
  }
  return [...files].sort();
}

export function isStrictTddEnabled(dir, binding = null) {
  if (binding?.strictTdd === true) return true;
  if (!dir) return false;
  try {
    const raw = fs.readFileSync(path.join(dir, '.openspec.yaml'), 'utf8');
    return /^\s*strict_tdd\s*:\s*true\s*$/im.test(raw);
  } catch { return false; }
}

const MAX_AMENDMENTS_BEFORE_SPLIT = 2;

export function amendChange({ cwd = process.cwd(), dir, binding = null, reason = '', skipStrictValidate = false } = {}) {
  const cleanReason = String(reason || '').replace(/\s+/g, ' ').trim();
  if (cleanReason.length < 10) {
    return { ok: false, code: 2, error: 'amend-change requires --reason with at least 10 characters explaining the same-target adjustment.' };
  }
  if (!dir || !fs.existsSync(dir)) {
    return { ok: false, code: 2, error: `OpenSpec change directory not found: ${dir || ''}` };
  }
  const changeName = path.basename(dir);
  const gitDir = gitDirOf(cwd);
  const existing = binding || readChangeBinding(gitDir);
  if (!existing || existing.mode !== 'openspec' || existing.change !== changeName) {
    return { ok: false, code: 2, error: `Change "${changeName}" is not bound in ${cwd}; run bind-change ${changeName} first.` };
  }
  if (existing.pendingSpec === true) {
    return {
      ok: false,
      code: 48,
      reasonCode: 'SPEC_PENDING_AMEND',
      error: `SPEC_PENDING_AMEND: Change "${changeName}" is still pending initial binding. Complete \`bind-change ${changeName}\` before amending; amendments cannot clear the contract-before-code lock.`,
    };
  }
  const rootDir = repoTopLevel(cwd) || cwd;
  const includeTasks = existing.specHashScope === 'specs+tasks' || existing.strictTdd === true;
  if (!skipStrictValidate) {
    const validated = validateOpenSpecChange({ cwd, name: changeName });
    if (!validated.ok) {
      return { ok: false, code: 44, reasonCode: 'STRICT_VALIDATE_FAILED', error: `amend-change aborted: OpenSpec validate --strict failed for ${changeName}: ${validated.error}` };
    }
    const structure = checkContractStructure({
      dir,
      repoRoot: rootDir,
      binding: existing,
      requireFilledFacts: false,
      checkImmutableOverlap: true,
      requireExplicitFileScopes: existing.strictTdd === true,
      emitSizeTelemetry: true,
    });
    if (!structure.ok) {
      return {
        ok: false,
        code: 46,
        reasonCode: 'CONTRACT_CHECK_FAILED',
        errors: structure.errors,
        error: `amend-change aborted: contract-check failed for ${changeName}: ${structure.errors.map((e) => e.message).join('; ')}`,
      };
    }
  }
  const proposalPath = path.join(dir, 'proposal.md');
  const today = new Date().toISOString().slice(0, 10);
  const bullet = `- ${today}: ${cleanReason}`;
  if (fs.existsSync(proposalPath)) {
    const raw = fs.readFileSync(proposalPath, 'utf8').replace(/\r\n/g, '\n');
    const lines = raw.split('\n');
    const idx = lines.findIndex((l) => /^##\s+Amendments\b/i.test(l));
    if (idx >= 0) {
      let end = idx + 1;
      while (end < lines.length && !/^##\s+/.test(lines[end])) end += 1;
      while (end > idx + 1 && !lines[end - 1].trim()) end -= 1;
      lines.splice(end, 0, bullet);
      fs.writeFileSync(proposalPath, `${lines.join('\n').replace(/\n+$/, '')}\n`, 'utf8');
    } else {
      fs.writeFileSync(proposalPath, `${raw.trimEnd()}\n\n## Amendments\n\n${bullet}\n`, 'utf8');
    }
  } else {
    fs.writeFileSync(proposalPath, `# Proposal: ${changeName}\n\n## Amendments\n\n${bullet}\n`, 'utf8');
  }
  const specHash = computeSpecHash(dir, { includeTasks });
  const specHashScope = includeTasks ? 'specs+tasks' : 'specs';
  const amendmentCount = (Number.isInteger(existing.amendmentCount) ? existing.amendmentCount : 0) + 1;
  const bindingPath = writeChangeBinding(gitDir, {
    mode: 'openspec',
    change: changeName,
    specHash,
    specHashScope,
    immutableTests: existing.immutableTests || [],
    strictTdd: existing.strictTdd === true,
    adoptedMidflight: existing.adoptedMidflight === true,
    adoptedReason: existing.adoptedReason || null,
    amendmentCount,
  });
  const warned = amendmentCount > MAX_AMENDMENTS_BEFORE_SPLIT;
  emitTelemetry({ event: 'spec_amended', verdict: warned ? 'split_recommended' : 'amended', ok: true, cwd, change: changeName, amendmentCount });
  return {
    ok: true,
    change: changeName,
    proposalPath,
    bindingPath,
    specHash,
    specHashScope,
    amendmentCount,
    warned,
    ...(warned ? { warning: `Change "${changeName}" has ${amendmentCount} amendments (>${MAX_AMENDMENTS_BEFORE_SPLIT}); ship this minimal closed loop to main and open a new Change for further scope.` } : {}),
  };
}

export function clearChangeBinding(gitDir, { allowInternal = false } = {}) {
  if (!gitDir) return false;
  if (!allowInternal && readChangeBinding(gitDir)?.mode === 'openspec') return false;
  try { fs.rmSync(path.join(gitDir, BINDING_FILE), { force: true }); return true; }
  catch { return false; }
}

function baseWorktreeGitDir(repoRoot, base) {
  if (!base) return null;
  const wt = listWorktreesMaybe(repoRoot).find((w) => !w.prunable && w.branch === base);
  return wt?.path ? gitDirOf(wt.path) : null;
}

function activeChangeNames(root) {
  const dir = path.join(root, 'openspec', 'changes');
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  return entries
    .filter((e) => e.isDirectory() && e.name !== 'archive' && !e.name.startsWith('.'))
    .filter((e) => {
      const d = path.join(dir, e.name);
      return fs.existsSync(path.join(d, '.openspec.yaml')) || fs.existsSync(path.join(d, 'tasks.md')) || fs.existsSync(path.join(d, 'specs'));
    })
    .map((e) => e.name)
    .sort();
}

function changedChangeNames(cwd, base) {
  const names = new Set();
  const add = (out) => {
    for (const rel of String(out || '').split('\0').filter(Boolean)) {
      const m = rel.replace(/\\/g, '/').match(/^openspec\/changes\/([^/]+)\//);
      if (m && m[1] !== 'archive' && !m[1].startsWith('.')) names.add(m[1]);
    }
  };
  const cmds = [
    ...(base ? [['diff', '--name-only', '-z', `${base}...HEAD`]] : []),
    ['diff', '--name-only', '-z'],
    ['diff', '--cached', '--name-only', '-z'],
    ['ls-files', '--others', '--exclude-standard', '-z'],
  ];
  for (const args of cmds) {
    const res = runGit(cwd, args);
    if (res.status === 0) add(res.stdout);
  }
  return [...names].sort();
}

export function findOpenSpecChange({ cwd, root = null, base = null, change = null } = {}) {
  const repoRoot = root || repoTopLevel(cwd) || path.resolve(cwd);
  const changesRoot = path.join(repoRoot, 'openspec', 'changes');
  if (change) {
    const clean = cleanChangeName(change);
    if (!clean) return { error: `invalid change name "${change}"` };
    const dir = path.join(changesRoot, clean);
    if (!fs.existsSync(dir)) return { error: `OpenSpec change not found: ${path.relative(repoRoot, dir)}` };
    return { name: clean, dir, source: 'explicit' };
  }
  const binding = readChangeBinding(gitDirOf(cwd)) || readChangeBinding(baseWorktreeGitDir(repoRoot, base));
  if (binding) {
    if (binding.mode === 'none') return { mode: 'none', reason: binding.reason || '', source: 'binding' };
    const dir = path.join(changesRoot, binding.change);
    if (!fs.existsSync(dir)) return { error: `bound OpenSpec change not found: ${path.relative(repoRoot, dir)}; bind it in this worktree with bind-change <name> or pass an explicit change` };
    return { name: binding.change, dir, source: 'binding' };
  }
  const changed = changedChangeNames(cwd, base);
  if (changed.length > 1) return { error: `multiple OpenSpec changes in diff: ${changed.join(', ')}; pass explicit change or run bind-change` };
  if (changed.length === 1) {
    const dir = path.join(changesRoot, changed[0]);
    if (fs.existsSync(dir)) return { name: changed[0], dir, source: 'diff' };
  }
  const active = activeChangeNames(repoRoot);
  if (active.length === 1) return { name: active[0], dir: path.join(changesRoot, active[0]), source: 'active' };
  return null;
}

export function validateOpenSpecChange({ cwd, name }) {
  const res = spawnSync('openspec', ['validate', name, '--strict'], { cwd, encoding: 'utf8', timeout: 60_000 });
  const ok = !res.error && res.status === 0;
  const error = ok ? '' : (res.error?.message || `${res.stderr || ''}\n${res.stdout || ''}`.trim() || `exit ${res.status}`).slice(0, 300);
  return { ok, status: res.status ?? 1, error };
}

function walkMarkdown(dir) {
  const out = [];
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walkMarkdown(full));
    else if (e.isFile() && e.name.endsWith('.md')) out.push(full);
  }
  return out;
}

// Mask fenced code blocks and HTML comments so SCEN/task scanning ignores examples.
export function visibleLines(text) {
  const out = [];
  let fence = null;
  let inComment = false;
  for (const raw of String(text || '').split(/\r?\n/)) {
    if (fence) {
      const close = raw.match(/^\s*(`{3,}|~{3,})\s*$/);
      if (close && close[1][0] === fence) fence = null;
      out.push('');
      continue;
    }
    const open = raw.match(/^\s*(`{3,}|~{3,})/);
    if (open) { fence = open[1][0]; out.push(''); continue; }
    let res = '';
    for (let i = 0; i < raw.length;) {
      if (inComment) {
        const end = raw.indexOf('-->', i);
        if (end < 0) break;
        inComment = false;
        i = end + 3;
      } else {
        const start = raw.indexOf('<!--', i);
        if (start < 0) { res += raw.slice(i); break; }
        res += raw.slice(i, start);
        inComment = true;
        i = start + 4;
      }
    }
    out.push(res);
  }
  return out;
}

export function scanScenarios(text) {
  const visible = visibleLines(text).join('\n');
  return [...new Set(matchScens(visible).map((id) => id.toUpperCase()))];
}

export function parseTier2Tasks(text) {
  const lines = visibleLines(text);
  const tasks = [];
  let cur = null;
  const push = () => { if (cur) tasks.push(cur); cur = null; };
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^#{1,3}\s/.test(line)) { push(); continue; }
    const m = line.match(/^\s*-\s*\[([ xX])\]\s*(.*)$/);
    if (m) {
      push();
      const body = m[2].trim();
      const idMatch = body.match(/\b(T-[A-Z0-9]+)\b/i);
      cur = {
        id: idMatch ? idMatch[1].toUpperCase() : `TASK-${tasks.length + 1}`,
        title: body, checked: m[1].toLowerCase() === 'x', line: i,
        dependsOn: null, writeScope: [], entry: '', verifyWith: '', acceptance: '', scenarios: [], deferred: false, scopeReason: '', text: [line],
      };
      continue;
    }
    if (!cur) continue;
    if (!line.trim()) continue;
    cur.text.push(line);
    const field = line.match(/^\s*(?:[-*]\s*)?([A-Za-z][A-Za-z /-]*?):\s*(.*)$/);
    if (field) {
      const key = field[1].trim().toLowerCase();
      const val = field[2].trim();
      if (key === 'depends on') cur.dependsOn = val;
      else if (key === 'write scope') cur.writeScope = val.split(',').map((s) => normalizeRelPath(s)).filter(Boolean);
      else if (key === 'entry') cur.entry = val;
      else if (key === 'verify with') cur.verifyWith = val;
      else if (key === 'acceptance') cur.acceptance = val;
      else if (key === 'scenarios') cur.scenarios.push(...matchScens(val));
      else if (key === 'deferred') cur.deferred = Boolean(val) && !/^(?:no|false|none)$/i.test(val);
      else if (key === 'scope-reason' || key === 'scope reason') cur.scopeReason = val;
      continue;
    }
    if (/\bSCEN-/i.test(line)) cur.scenarios.push(...matchScens(line));
  }
  push();
  for (const t of tasks) {
    t.scenarios = [...new Set(t.scenarios.map((id) => id.toUpperCase()))];
    if (/\[deferred\]|\(deferred\)/i.test(t.title)) t.deferred = true;
    if (t.dependsOn !== null) {
      const dep = String(t.dependsOn).trim();
      t.dependsOn = /^(?:none|-|—|n\/a)$/i.test(dep) || !dep ? null : dep;
    }
  }
  return tasks;
}

export function findStaleChanges({ root, exclude = null, threshold = 3 } = {}) {
  const others = activeChangeNames(root).filter((name) => name !== exclude);
  return others.length > threshold ? others : [];
}

const MONOLITH_FILE_LINES = 1500;
const CHANGE_MAX_TASKS = 5;
const CHANGE_MAX_SRC_FILES = 15;
const MIN_SCOPE_REASON_CHARS = 15;
const PSEUDO_CLOSURE_TITLE_RE = /\b(?:closure|tier2-verify[^\n]*--closure)\b/i;
const NORMATIVE_LINE_RE = /^\s*(?:[-*]\s+)?(?:\*\*)?(?:WHEN|THEN)\b/i;
const UNRESOLVED_PLACEHOLDER_RE = /(?:<(?:\s*R1\.\.R5[^>]*|SCEN-[^>]*|TODO(?:\s[^>]*)?|TBD(?:\s[^>]*)?)>|(?:^|[\s(])(?:TODO|TBD)\s*:)/i;
const MD_LINK_RE = /(?<!!)\[[^\]]*\]\(([^)]+)\)/g;
const PROD_TELEMETRY_SHELL_WRITE_RE = /(?:>>|>\s*['"]?)[^\n;]{0,200}?\.paseo[/\\]+harness-metrics\.jsonl/;
const PROD_TELEMETRY_CALL_RE = /\b(?:writeFile(?:Sync)?|appendFile(?:Sync)?|createWriteStream|openSync)\s*\(/g;
const PROD_TELEMETRY_TARGET_RE = /(?:\.paseo[/\\]+harness-metrics\.jsonl|['"]\.paseo['"]\s*,\s*['"]harness-metrics\.jsonl['"])/;

function hasDirectProdTelemetryWrite(raw) {
  if (PROD_TELEMETRY_SHELL_WRITE_RE.test(raw)) return true;
  PROD_TELEMETRY_CALL_RE.lastIndex = 0;
  let m;
  while ((m = PROD_TELEMETRY_CALL_RE.exec(raw)) !== null) {
    const openIdx = m.index + m[0].length - 1;
    const limit = Math.min(raw.length, openIdx + 1000);
    let depth = 1;
    let quote = null;
    let endIdx = limit;
    for (let i = openIdx + 1; i < limit; i += 1) {
      const ch = raw[i];
      if (quote) {
        if (ch === '\\') { i += 1; continue; }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '\'' || ch === '"' || ch === '`') { quote = ch; continue; }
      if (ch === '(') depth += 1;
      else if (ch === ')') {
        depth -= 1;
        if (depth === 0) { endIdx = i; break; }
      }
    }
    const args = raw.slice(openIdx + 1, endIdx);
    if (PROD_TELEMETRY_TARGET_RE.test(args)) return true;
  }
  return false;
}
const TEST_SPAWN_OR_TELEMETRY_REF_RE = /harness-metrics\.jsonl|\b(?:pipeline-run\.mjs|tier2-verify|tool-guard-hook|tool-output-hook)\b/;
const TEST_TELEMETRY_ISOLATION_ENV_RE = /\b(?:PIPELINE_TELEMETRY|PIPELINE_TELEMETRY_FILE|PASEO_HOME)\b/;

const stripInlineCode = (line) => String(line || '').replace(/`+[^`]*`+/g, '');

function lintMechanicalContract({ absDir, root, tasks, errors, advisories }) {
  // 1. Unresolved template placeholders in normative WHEN/THEN lines of specs/**/*.md and tasks.md
  const placeholderFiles = [
    ...walkMarkdown(path.join(absDir, 'specs')),
    ...(fs.existsSync(path.join(absDir, 'tasks.md')) ? [path.join(absDir, 'tasks.md')] : []),
  ];
  for (const file of placeholderFiles) {
    let raw = '';
    try { raw = fs.readFileSync(file, 'utf8'); } catch { continue; }
    const rel = path.relative(root, file).replace(/\\/g, '/');
    const lines = visibleLines(raw);
    for (let i = 0; i < lines.length; i += 1) {
      const stripped = stripInlineCode(lines[i]);
      if (!NORMATIVE_LINE_RE.test(stripped)) continue;
      const m = UNRESOLVED_PLACEHOLDER_RE.exec(stripped);
      if (m) {
        errors.push({
          code: 'ERR_UNRESOLVED_PLACEHOLDER',
          scenarios: [],
          message: `${rel}:${i + 1} has unresolved template placeholder "${m[0].trim()}" on normative WHEN/THEN line`,
        });
      }
    }
  }

  // 2. Broken local relative Markdown links in openspec/changes/<name>/**/*.md and existing Write-scope .md files
  const docFiles = new Set(walkMarkdown(absDir));
  const testFiles = new Set();
  for (const t of tasks) {
    for (const rel of t.writeScope) {
      const abs = path.resolve(root, rel);
      if (!abs.startsWith(`${root}${path.sep}`) || !fs.existsSync(abs)) continue;
      try { if (!fs.statSync(abs).isFile()) continue; } catch { continue; }
      if (rel.toLowerCase().endsWith('.md')) docFiles.add(abs);
      if (isTestPath(rel)) testFiles.add(abs);
    }
  }
  const seenBroken = new Set();
  for (const file of docFiles) {
    let raw = '';
    try { raw = fs.readFileSync(file, 'utf8'); } catch { continue; }
    const relFile = path.relative(root, file).replace(/\\/g, '/');
    const baseDir = path.dirname(file);
    const lines = visibleLines(raw);
    for (let i = 0; i < lines.length; i += 1) {
      const stripped = stripInlineCode(lines[i]);
      if (!stripped.includes('](')) continue;
      MD_LINK_RE.lastIndex = 0;
      let m;
      while ((m = MD_LINK_RE.exec(stripped)) !== null) {
        let target = m[1].trim();
        if (target.startsWith('<') && target.endsWith('>')) target = target.slice(1, -1).trim();
        else target = target.split(/\s+/)[0] || '';
        if (!target || target.startsWith('#') || /^(?:https?:\/\/|file:\/\/|mailto:|data:)/i.test(target)) continue;
        const cleanTarget = target.split('#')[0].split('?')[0];
        if (!cleanTarget) continue;
        let decoded = cleanTarget;
        try { decoded = decodeURIComponent(cleanTarget); } catch {}
        const resolved = decoded.startsWith('/') ? path.resolve(root, decoded.slice(1)) : path.resolve(baseDir, decoded);
        const relToRoot = path.relative(root, resolved);
        const insideRepo = relToRoot && !relToRoot.startsWith('..') && !path.isAbsolute(relToRoot);
        if (!insideRepo || !fs.existsSync(resolved)) {
          const key = `${relFile}:${i + 1}:${target}`;
          if (seenBroken.has(key)) continue;
          seenBroken.add(key);
          errors.push({
            code: 'ERR_BROKEN_DOC_LINK',
            scenarios: [],
            message: `${relFile}:${i + 1} has broken local Markdown link "${target}"`,
          });
        }
      }
    }
  }

  // 3. Test telemetry isolation static check on existing test files in tasks.md Write scope
  for (const file of testFiles) {
    let raw = '';
    try { raw = fs.readFileSync(file, 'utf8'); } catch { continue; }
    const relFile = path.relative(root, file).replace(/\\/g, '/');
    if (hasDirectProdTelemetryWrite(raw)) {
      errors.push({
        code: 'ERR_TEST_PROD_TELEMETRY_WRITE',
        scenarios: [],
        message: `${relFile} hardcodes direct writes to .paseo/harness-metrics.jsonl; isolate telemetry via PIPELINE_TELEMETRY_FILE or temp PASEO_HOME`,
      });
    } else if (TEST_SPAWN_OR_TELEMETRY_REF_RE.test(raw) && !TEST_TELEMETRY_ISOLATION_ENV_RE.test(raw)) {
      advisories.push(`ADVISORY_TEST_TELEMETRY_UNISOLATED: ${relFile} references harness-metrics.jsonl or spawns pipeline-run.mjs/hooks without configuring PIPELINE_TELEMETRY, PIPELINE_TELEMETRY_FILE, or PASEO_HOME`);
    }
  }
}

function isExistingDir(root, rel) {
  try { return fs.statSync(path.join(root, rel)).isDirectory(); } catch { return false; }
}

function countFileLines(root, rel) {
  try {
    const abs = path.join(root, rel);
    const st = fs.statSync(abs);
    if (!st.isFile() || st.size < 20_000) return 0;
    return fs.readFileSync(abs, 'utf8').replace(/\r?\n$/, '').split(/\r?\n/).length;
  } catch { return 0; }
}

function validateBaselineFacts(absDir, repoRoot, baseRef = null) {
  const factsPath = path.join(absDir, 'baseline-facts.md');
  if (!fs.existsSync(factsPath)) {
    return { code: 'ERR_EMPTY_BASELINE_FACTS', message: 'baseline-facts.md is missing; fill "## Verified Code Facts" with real pre-change `path:line` facts before binding' };
  }
  let text = '';
  try { text = fs.readFileSync(factsPath, 'utf8'); } catch { return { code: 'ERR_EMPTY_BASELINE_FACTS', message: 'baseline-facts.md is unreadable' }; }
  const lines = visibleLines(text);
  const start = lines.findIndex((l) => /^##\s+Verified Code Facts\b/i.test(l));
  if (start < 0) {
    return { code: 'ERR_EMPTY_BASELINE_FACTS', message: 'baseline-facts.md is missing the "## Verified Code Facts" section header' };
  }
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^##\s+/.test(lines[i])) { end = i; break; }
  }
  const sectionLines = lines.slice(start + 1, end).filter((l) => l.trim().length > 0);
  const refs = [];
  const refRe = /`?((?:[\w.@+-]+\/)*[\w.@+-]+):(\d+)(?:-\d+)?`?/g;
  for (const line of sectionLines) {
    for (const m of line.matchAll(refRe)) {
      refs.push({ rel: normalizeRelPath(m[1]), line: Number(m[2]) });
    }
  }
  if (!refs.length) {
    return { code: 'ERR_EMPTY_BASELINE_FACTS', message: 'baseline-facts.md "## Verified Code Facts" has no concrete `path:line` facts (e.g. `src/app.mjs:12`)' };
  }
  if (!repoRoot || !gitDirOf(repoRoot)) return { code: null };
  const candidates = [baseRef, defaultBranchOf(repoRoot), 'main', 'master', 'HEAD'].filter(Boolean);
  let baseSha = null;
  for (const cand of candidates) {
    const sha = resolveCommit(repoRoot, cand);
    if (sha) { baseSha = sha; break; }
  }
  if (!baseSha) return { code: null };
  const seen = new Set();
  for (const ref of refs) {
    const key = `${ref.rel}:${ref.line}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (!ref.rel || ref.rel.startsWith('../') || ref.rel === '..') {
      return { code: 'ERR_INVALID_BASELINE_FACTS', message: `baseline-facts.md cites out-of-repo path "${ref.rel}"` };
    }
    const typeRes = runGit(repoRoot, ['cat-file', '-t', `${baseSha}:${ref.rel}`]);
    const objType = typeRes.status === 0 ? typeRes.stdout.trim() : '';
    if (objType !== 'blob') {
      return { code: 'ERR_INVALID_BASELINE_FACTS', message: `baseline-facts.md cites "${ref.rel}:${ref.line}" which is ${objType ? `a ${objType} (directory/non-file)` : 'missing'} at base ${baseSha.slice(0, 12)} (must cite a real file at base, not a directory or new file)` };
    }
    const show = runGit(repoRoot, ['show', `${baseSha}:${ref.rel}`]);
    const rawContent = show.status === 0 ? show.stdout : '';
    const lineCount = rawContent.length === 0 ? 0 : rawContent.split('\n').length - (rawContent.endsWith('\n') ? 1 : 0);
    if (ref.line < 1 || ref.line > lineCount) {
      return { code: 'ERR_INVALID_BASELINE_FACTS', message: `baseline-facts.md cites invalid line ${ref.rel}:${ref.line} (file has ${lineCount} physical lines at base)` };
    }
  }
  return { code: null };
}

export function checkContractStructure({ dir, repoRoot = null, binding = null, requireFilledFacts = false, checkImmutableOverlap = false, requireExplicitFileScopes = true, base = null, emitSizeTelemetry = false } = {}) {
  const errors = [];
  const advisories = [];
  const absDir = dir ? path.resolve(dir) : '';
  if (!absDir || !fs.existsSync(absDir)) {
    return { ok: false, errors: [{ code: 'MISSING_CHANGE_DIR', scenarios: [], message: `OpenSpec change directory not found: ${dir || ''}` }], advisories, declaredScenarios: [], claimedScenarios: [], tasks: [], staleChanges: [] };
  }
  const root = repoRoot || path.resolve(absDir, '..', '..', '..');
  const changeName = path.basename(absDir);
  const effectiveBinding = binding || readChangeBinding(gitDirOf(root));
  const lockedImmutable = (effectiveBinding?.mode === 'openspec' && effectiveBinding.change === changeName && Array.isArray(effectiveBinding.immutableTests))
    ? effectiveBinding.immutableTests
    : [];
  const counts = new Map();
  for (const file of walkMarkdown(path.join(absDir, 'specs'))) {
    for (const line of visibleLines(fs.readFileSync(file, 'utf8'))) {
      for (const id of matchScens(line)) {
        const upper = id.toUpperCase();
        counts.set(upper, (counts.get(upper) || 0) + 1);
      }
    }
  }
  const declared = [...counts.keys()].sort();
  const duplicates = [...counts.entries()].filter(([, n]) => n > 1).map(([id]) => id).sort();
  if (duplicates.length) errors.push({ code: 'DUPLICATE_SCEN_ID', scenarios: duplicates, message: `Duplicate SCEN IDs in specs/: ${duplicates.join(', ')}` });
  const tasksPath = path.join(absDir, 'tasks.md');
  let tasks = [];
  let tasksRaw = '';
  if (!fs.existsSync(tasksPath)) errors.push({ code: 'MISSING_TASKS', scenarios: [], message: `missing tasks.md in OpenSpec change ${changeName}` });
  else {
    tasksRaw = fs.readFileSync(tasksPath, 'utf8');
    tasks = parseTier2Tasks(tasksRaw);
  }
  const claimedSet = new Set(tasks.flatMap((t) => t.scenarios));
  const unclaimed = declared.filter((id) => !claimedSet.has(id));
  if (unclaimed.length) errors.push({ code: 'SCEN_UNCLAIMED_IN_TASKS', scenarios: unclaimed, message: `Spec SCEN ids unclaimed in tasks.md: ${unclaimed.join(', ')}` });
  const undeclared = [...claimedSet].filter((id) => !counts.has(id)).sort();
  if (undeclared.length) errors.push({ code: 'SCEN_UNDECLARED_IN_SPECS', scenarios: undeclared, message: `Task SCEN ids not declared in specs/: ${undeclared.join(', ')}` });

  // Tier 1: absolute hard-fail anti-patterns
  if (requireFilledFacts) {
    const bf = validateBaselineFacts(absDir, root, base);
    if (bf.code) errors.push({ code: bf.code, scenarios: [], message: bf.message });
  }
  const allSrcFiles = new Set();
  for (const t of tasks) {
    const dirScopes = t.writeScope.filter((s) => s.endsWith('/') || isExistingDir(root, s));
    if (dirScopes.length) {
      if (requireExplicitFileScopes) {
        errors.push({ code: 'ERR_DIR_SCOPE', scenarios: t.scenarios, message: `task ${t.id} uses directory-level Write scope (${dirScopes.join(', ')}); list explicit files instead` });
      } else {
        advisories.push(`ADVISORY_DIR_SCOPE: task ${t.id} uses directory-level Write scope (${dirScopes.join(', ')}); list explicit files before using parallel leases or slice_dispatch`);
      }
    }
    const src = t.writeScope.filter((s) => !isTestPath(s) && !isDocPath(s));
    for (const s of src) allSrcFiles.add(s);
    const allOpenSpec = t.writeScope.length > 0 && t.writeScope.every((s) => s === 'openspec' || s.startsWith('openspec/'));
    if (allOpenSpec || (!t.checked && PSEUDO_CLOSURE_TITLE_RE.test(t.title) && src.length === 0)) {
      errors.push({ code: 'ERR_PSEUDO_CLOSURE_TASK', scenarios: t.scenarios, message: `task ${t.id} is a pseudo closure/openspec-only task; closure verification is run via tier2-verify --closure, not a task` });
    }
    if (checkImmutableOverlap && lockedImmutable.length) {
      const overlaps = t.writeScope.filter((s) => lockedImmutable.some((im) => pathsOverlap(s, im)));
      if (overlaps.length) {
        errors.push({ code: 'ERR_IMMUTABLE_TEST_IN_SCOPE', scenarios: t.scenarios, message: `task ${t.id} Write scope overlaps locked immutable Red test(s): ${overlaps.join(', ')}` });
      }
    }
    // Tier 2 (ADR-0019): soft sizing advisories (stop forcing artificial micro-slicing).
    const hasReason = String(t.scopeReason || '').trim().length >= MIN_SCOPE_REASON_CHARS;
    if (src.length > 5) {
      advisories.push(`ADVISORY_TASK_WIDE${hasReason ? '_OVERRIDE' : ''}: task ${t.id} writes ${src.length} source files (>5)${hasReason ? ' with Scope-reason' : '; verify cohesion or split vertically if subsystems are independent'}`);
      if (emitSizeTelemetry === true) {
        emitTelemetry({ event: 'contract_scope_override', verdict: 'task_wide', ok: true, cwd: root, change: changeName, task: t.id, count: src.length });
      }
    }
    const monoliths = src.filter((s) => countFileLines(root, s) > MONOLITH_FILE_LINES);
    if (monoliths.length >= 2) {
      advisories.push(`ADVISORY_MONOLITH_BUNDLE${hasReason ? '_OVERRIDE' : ''}: task ${t.id} bundles ${monoliths.length} monolith files (>${MONOLITH_FILE_LINES} LOC): ${monoliths.join(', ')}${hasReason ? ' with Scope-reason' : ''}`);
      if (emitSizeTelemetry === true) {
        emitTelemetry({ event: 'contract_scope_override', verdict: 'monolith_bundle', ok: true, cwd: root, change: changeName, task: t.id, count: monoliths.length });
      }
    }
  }
  // Tier 3: change-level total size (strong advisory + telemetry)
  const activeTasks = tasks.filter((t) => !t.deferred);
  if (activeTasks.length >= 2 && tasksRaw && !/^##\s+Design Seams\b/im.test(tasksRaw)) {
    errors.push({ code: 'ERR_MISSING_DESIGN_SEAMS', scenarios: [], message: `tasks.md has ${activeTasks.length} active tasks without a "## Design Seams" section; lock reused owners and shared interfaces before coding` });
  }
  for (const t of activeTasks) {
    if (/\b(?:web\s*ui|browser|e2e)\b/i.test(t.entry || '') && !String(t.acceptance || '').trim()) {
      errors.push({ code: 'ERR_MISSING_UI_ACCEPTANCE', scenarios: t.scenarios, message: `task ${t.id} declares UI Entry ("${t.entry}") without an "Acceptance:" real-verification line` });
    }
  }
  if (activeTasks.length > CHANGE_MAX_TASKS || allSrcFiles.size > CHANGE_MAX_SRC_FILES) {
    advisories.push(`ADVISORY_CHANGE_OVERSIZED: change ${changeName} has ${activeTasks.length} tasks (target <=${CHANGE_MAX_TASKS}) and ${allSrcFiles.size} source files (target <=${CHANGE_MAX_SRC_FILES}); consider splitting into smaller changes`);
    if (emitSizeTelemetry === true) {
      emitTelemetry({ event: 'contract_change_oversized', verdict: 'advisory', ok: true, cwd: root, change: changeName, tasks: activeTasks.length, sourceFiles: allSrcFiles.size });
    }
  }
  for (let i = 0; i < tasks.length; i += 1) {
    for (let j = i + 1; j < tasks.length; j += 1) {
      const [a, b] = [tasks[i], tasks[j]];
      const shared = [...new Set(a.writeScope.filter((s) => b.writeScope.some((o) => pathsOverlap(s, o))))];
      if (!shared.length) continue;
      const dep = String(a.dependsOn || '').toUpperCase().includes(b.id) || String(b.dependsOn || '').toUpperCase().includes(a.id);
      if (!dep) advisories.push(`ADVISORY_SHARED_SCOPE_NO_WAVE0: tasks ${a.id} and ${b.id} share write scope (${shared.slice(0, 3).join(', ')}) without Depends on:; add a Wave 0 interface contract task`);
    }
  }
  const stale = findStaleChanges({ root, exclude: changeName });
  if (stale.length) advisories.push(`ADVISE_ARCHIVE_STALE: ${stale.length} other unarchived OpenSpec change(s): ${stale.join(', ')}`);
  lintMechanicalContract({ absDir, root, tasks, errors, advisories });
  return {
    ok: errors.length === 0,
    errors, advisories,
    declaredScenarios: declared,
    claimedScenarios: [...claimedSet].sort(),
    tasks: tasks.map((t) => ({ id: t.id, checked: t.checked, deferred: t.deferred, dependsOn: t.dependsOn, writeScope: t.writeScope, scenarios: t.scenarios, ...(t.scopeReason ? { scopeReason: t.scopeReason } : {}) })),
    staleChanges: stale,
  };
}

function extractSharedContext(files) {
  const parts = [];
  for (const { text } of files) {
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      if (/^##\s+Purpose\b/i.test(lines[i])) {
        let end = i + 1;
        while (end < lines.length && !/^##\s+/.test(lines[end])) end += 1;
        parts.push(lines.slice(i, end).join('\n').trim());
        i = end - 1;
      } else if (/^\s*(?:[-*]\s*)?(?:\*\*|#+\s*)?invariants?\b/i.test(lines[i])) {
        parts.push(lines[i].trim());
      }
    }
  }
  return [...new Set(parts.filter(Boolean))].join('\n\n');
}

function parseSpecBlocks(files) {
  const blocks = [];
  for (const { rel, text } of files) {
    const lines = text.split(/\r?\n/);
    const reqStarts = [];
    for (let i = 0; i < lines.length; i += 1) if (/^###\s+Requirement:/i.test(lines[i])) reqStarts.push(i);
    for (let r = 0; r < reqStarts.length; r += 1) {
      const start = reqStarts[r];
      let end = r + 1 < reqStarts.length ? reqStarts[r + 1] : lines.length;
      for (let k = start + 1; k < end; k += 1) if (/^#{1,2}\s/.test(lines[k])) { end = k; break; }
      const chunk = lines.slice(start, end);
      const scenStarts = [];
      for (let k = 0; k < chunk.length; k += 1) if (/^####\s+Scenario:/i.test(chunk[k])) scenStarts.push(k);
      if (!scenStarts.length) {
        const ids = scanScenarios(chunk.join('\n'));
        if (ids.length) blocks.push({ rel, ids, text: chunk.join('\n').trim() });
        continue;
      }
      const reqIntro = chunk.slice(0, scenStarts[0]).join('\n').trim();
      for (let j = 0; j < scenStarts.length; j += 1) {
        const a = scenStarts[j];
        const b = j + 1 < scenStarts.length ? scenStarts[j + 1] : chunk.length;
        const scenText = chunk.slice(a, b).join('\n').trim();
        const ids = scanScenarios(scenText);
        if (!ids.length) {
          const m = chunk[a].match(/SCEN-[A-Z0-9]+-\d+/i);
          if (m) ids.push(m[0].toUpperCase());
        }
        blocks.push({ rel, ids, text: `${reqIntro}\n${scenText}`.trim() });
      }
    }
  }
  return blocks;
}

export function readOpenSpecContract({ dir, task = null, maxBytes = 8000 } = {}) {
  if (!dir) return { specs: '', taskBlock: '', scenarios: [], allScenarios: [], error: null };
  const specFiles = walkMarkdown(path.join(dir, 'specs')).map((f) => ({
    rel: path.relative(dir, f).replace(/\\/g, '/'),
    text: fs.readFileSync(f, 'utf8'),
  }));
  const allScenarios = [...new Set(specFiles.flatMap((f) => scanScenarios(f.text)))].sort();
  const blocks = parseSpecBlocks(specFiles);
  const shared = extractSharedContext(specFiles);
  const fullSpecs = specFiles.map((f) => `### ${f.rel}\n${f.text.trim()}`).join('\n\n');
  if (!task) {
    let specs = fullSpecs;
    if (Number.isFinite(maxBytes) && maxBytes > 0 && Buffer.byteLength(specs, 'utf8') > maxBytes) specs = `${specs.slice(0, maxBytes)}\n... [truncated]`;
    return { specs, taskBlock: '', scenarios: allScenarios, allScenarios, error: null };
  }
  const wanted = String(task).trim().toUpperCase();
  let lines;
  try { lines = fs.readFileSync(path.join(dir, 'tasks.md'), 'utf8').split(/\r?\n/); }
  catch { return { specs: shared, taskBlock: '', scenarios: [], allScenarios, error: `missing tasks.md in OpenSpec change ${path.basename(dir)}` }; }
  const esc = wanted.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const start = lines.findIndex((l) => /^\s*-\s*\[[ xX]\]/.test(l) && new RegExp(`\\b${esc}\\b`, 'i').test(l));
  if (start < 0) return { specs: shared, taskBlock: '', scenarios: [], allScenarios, error: `task ${task} not found in OpenSpec change ${path.basename(dir)}/tasks.md` };
  let end = start + 1;
  while (end < lines.length && !/^\s*-\s*\[[ xX]\]/.test(lines[end]) && !/^#{1,3}\s/.test(lines[end])) end += 1;
  const taskBlock = lines.slice(start, end).join('\n').trim();
  const taskScenarios = [...new Set(matchScens(taskBlock).map((id) => id.toUpperCase()))];
  const wantedSet = new Set(taskScenarios);
  const selected = [];
  const seen = new Set();
  for (const block of blocks) {
    if (!block.ids.some((id) => wantedSet.has(id)) || seen.has(block.text)) continue;
    seen.add(block.text);
    selected.push(`### ${block.rel}\n${block.text}`);
  }
  const parts = [shared, ...selected].filter(Boolean);
  const specs = parts.length ? parts.join('\n\n').trim() : fullSpecs;
  return {
    specs, taskBlock,
    scenarios: taskScenarios.length ? taskScenarios : allScenarios,
    allScenarios, error: null,
  };
}

function capUtf8(text, maxBytes) {
  const value = String(text ?? '');
  if (!Number.isFinite(maxBytes) || maxBytes < 0) return value;
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value;
  let out = '';
  let bytes = 0;
  for (const ch of value) {
    const n = Buffer.byteLength(ch, 'utf8');
    if (bytes + n > maxBytes) break;
    out += ch;
    bytes += n;
  }
  return out.trimEnd();
}

function extractPurposeSummary(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    if (/^##\s+Purpose\b/i.test(lines[i])) {
      const body = [];
      for (let j = i + 1; j < lines.length; j += 1) {
        if (/^#{1,2}\s/.test(lines[j])) break;
        body.push(lines[j]);
      }
      const summary = body.join(' ').replace(/\s+/g, ' ').trim();
      if (summary) return summary;
    }
  }
  for (const line of lines) {
    const m = line.match(/^\s*(?:[-*]\s*)?(?:\*\*)?Purpose(?:\*\*)?\s*:\s*(.+)$/i);
    if (m && m[1].trim()) return m[1].trim();
  }
  return '';
}

const QUERY_STOP_WORDS = new Set(['the', 'and', 'for', 'with', 'fix', 'add', 'new', 'update', 'ux', 'ui', 'feat', 'refactor']);

export function tokenizeCapabilityQuery(query) {
  return [...new Set(String(query || '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 2 && !QUERY_STOP_WORDS.has(w)))];
}

export function matchCapabilitiesForQuery(caps, query) {
  const tokens = tokenizeCapabilityQuery(query);
  if (!tokens.length || !Array.isArray(caps) || !caps.length) return [];
  const qNorm = String(query || '').trim().toLowerCase();
  return caps
    .map((cap) => {
      const idLower = String(cap.id || '').toLowerCase();
      const idTokens = new Set(tokenizeCapabilityQuery(idLower));
      const purposeLower = String(cap.purpose || '').toLowerCase();
      let score = 0;
      if (qNorm && idLower === qNorm) score += 100;
      for (const tok of tokens) {
        if (idTokens.has(tok)) score += 3;
        else if (idLower.includes(tok)) score += 1;
        else if (purposeLower.includes(tok)) score += 0.5;
      }
      return { cap, score };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.cap.id.localeCompare(b.cap.id));
}

export function listExistingCapabilities(repoRoot, { maxBytes = 2400, query = '' } = {}) {
  const root = repoRoot || process.cwd();
  const specsRoot = path.join(root, 'openspec', 'specs');
  const files = walkMarkdown(specsRoot).filter((f) => path.basename(f) === 'spec.md');
  const caps = [];
  for (const file of files) {
    const relDir = path.relative(specsRoot, path.dirname(file)).split(path.sep).join('/');
    if (!relDir || relDir.startsWith('..')) continue;
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    caps.push({
      id: relDir,
      relPath: path.relative(root, file).split(path.sep).join('/'),
      purpose: extractPurposeSummary(text),
    });
  }
  caps.sort((a, b) => a.id.localeCompare(b.id));
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return caps;
  if (Buffer.byteLength(JSON.stringify(caps), 'utf8') <= maxBytes) return caps;
  // Two-stage ranking: keep all IDs compact, expand purpose for query-matched capabilities first.
  const rankedIds = new Set(matchCapabilitiesForQuery(caps, query).slice(0, 8).map((m) => m.cap.id));
  const ordered = [
    ...caps.filter((c) => rankedIds.has(c.id)),
    ...caps.filter((c) => !rankedIds.has(c.id)),
  ];
  const out = [];
  let remaining = maxBytes - 2;
  for (const cap of ordered) {
    const base = { ...cap, purpose: '' };
    const baseBytes = Buffer.byteLength(JSON.stringify(base), 'utf8') + 1;
    if (remaining < baseBytes) break;
    remaining -= baseBytes;
    const wantPurpose = !rankedIds.size || rankedIds.has(cap.id);
    if (!wantPurpose) {
      out.push(base);
      continue;
    }
    const fullBytes = Buffer.byteLength(JSON.stringify(cap), 'utf8') - Buffer.byteLength(JSON.stringify(base), 'utf8');
    if (fullBytes <= remaining) {
      out.push(cap);
      remaining -= fullBytes;
      continue;
    }
    const encodedBase = Buffer.byteLength(JSON.stringify(base), 'utf8');
    let trimmed = '';
    let trimmedBytes = 0;
    for (const ch of cap.purpose) {
      const candidate = { ...cap, purpose: trimmed + ch };
      const extra = Buffer.byteLength(JSON.stringify(candidate), 'utf8') - encodedBase;
      if (extra > remaining) break;
      trimmed += ch;
      trimmedBytes = extra;
    }
    out.push({ ...cap, purpose: trimmed });
    remaining -= trimmedBytes;
  }
  out.sort((a, b) => a.id.localeCompare(b.id));
  return out;
}

function extractYamlTopLevelSection(lines, key) {
  const re = new RegExp(`^${key}\\s*:\\s*(.*)$`);
  const blocks = [];
  for (let i = 0; i < lines.length; i += 1) {
    const m = lines[i].match(re);
    if (!m) continue;
    const collected = [];
    const inline = m[1].trim();
    if (inline && !/^[|>][-+]?\d*$/.test(inline)) collected.push(inline);
    for (let j = i + 1; j < lines.length; j += 1) {
      const line = lines[j];
      if (/^[A-Za-z0-9_][A-Za-z0-9_.-]*\s*:/.test(line) || /^---\s*$/.test(line)) break;
      collected.push(line);
    }
    let body = collected.join('\n').replace(/^\n+/, '').trimEnd();
    if (!body.trim()) continue;
    blocks.push(`${key}:\n${body}`);
  }
  return blocks.join('\n');
}

export function readProjectConstitution(repoRoot, maxBytes = 2000) {
  const root = repoRoot || process.cwd();
  let raw;
  try { raw = fs.readFileSync(path.join(root, 'openspec', 'config.yaml'), 'utf8'); } catch { return ''; }
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  const sections = ['context', 'rules']
    .map((key) => extractYamlTopLevelSection(lines, key))
    .filter(Boolean);
  const text = sections.join('\n').trim();
  if (!text) return '';
  const capped = capUtf8(text, maxBytes).trim();
  return capped;
}

export function markTaskCompleted({ dir, task, sha = null } = {}) {
  if (!dir || !task) return { ok: false, changed: false, error: 'missing change dir or task id' };
  const tasksPath = path.join(dir, 'tasks.md');
  let raw;
  try { raw = fs.readFileSync(tasksPath, 'utf8'); } catch { return { ok: false, changed: false, error: `missing tasks.md in OpenSpec change ${path.basename(dir)}` }; }
  const lines = raw.split(/\r?\n/);
  const wanted = String(task).trim().toUpperCase();
  const esc = wanted.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`\\b${esc}\\b`, 'i');
  const hit = lines.findIndex((l) => /^\s*-\s*\[ \]/.test(l) && re.test(l));
  if (hit < 0) {
    const already = lines.some((l) => /^\s*-\s*\[[xX]\]/.test(l) && re.test(l));
    return already
      ? { ok: true, changed: false, task: wanted, alreadyCompleted: true, ...(sha ? { sha } : {}) }
      : { ok: false, changed: false, error: `task ${task} not found in ${path.basename(dir)}/tasks.md` };
  }
  lines[hit] = lines[hit].replace(/^(\s*-\s*)\[ \]/, '$1[x]');
  fs.writeFileSync(tasksPath, lines.join('\n'), 'utf8');
  return { ok: true, changed: true, task: wanted, ...(sha ? { sha } : {}) };
}

export function collectSpecAcceptanceWaivers(dir) {
  const waived = new Set();
  if (!dir || !fs.existsSync(dir)) return waived;
  for (const file of walkMarkdown(path.join(dir, 'specs'))) {
    let currentScens = [];
    for (const line of visibleLines(fs.readFileSync(file, 'utf8'))) {
      if (/^#{2,5}\s/.test(line.trim())) {
        const ids = matchScens(line).map((s) => s.toUpperCase());
        if (/^####\s+Scenario\b/i.test(line.trim())) currentScens = ids;
        else if (/^#{2,3}\s/.test(line.trim())) currentScens = [];
      }
      const m = line.match(/Acceptance\s+waiver\*{0,2}\s*:\s*(.+)$/i);
      if (m && currentScens.length) {
        const reason = m[1].replace(/^[*:\s]+|\*+$/g, '').trim();
        if (reason.length >= 10) for (const id of currentScens) waived.add(id);
      }
    }
  }
  return waived;
}

export function checkSpecClosure({ cwd = process.cwd(), base, head = 'HEAD', dir = null, binding = null } = {}) {
  if (!dir || !fs.existsSync(dir)) {
    return { ok: true, skipped: true, reason: 'no-change', uncheckedTasks: [], untracedScenarios: [], declaredScenarios: [], tracedScenarios: [], missingImmutableTests: [], specHashValid: true, advisories: [] };
  }
  const changeName = path.basename(dir);
  const effectiveBinding = binding || readChangeBinding(gitDirOf(cwd));
  if (effectiveBinding?.mode === 'openspec' && effectiveBinding.pendingSpec === true) {
    return {
      ok: false,
      skipped: false,
      code: 48,
      reasonCode: 'SPEC_PENDING',
      uncheckedTasks: [],
      untracedScenarios: [],
      declaredScenarios: [],
      tracedScenarios: [],
      missingImmutableTests: [],
      specHashValid: false,
      advisories: [],
      error: `SPEC_PENDING: OpenSpec change ${effectiveBinding.change || changeName} was started as size="spec" but bind-change has not completed yet. Finish baseline-facts.md/specs/tasks and run \`pipeline-run.mjs bind-change ${effectiveBinding.change || changeName}\` before closure.`,
    };
  }
  const declaredScenarios = [...new Set(walkMarkdown(path.join(dir, 'specs')).flatMap((f) => scanScenarios(fs.readFileSync(f, 'utf8'))))].sort();
  const tasksPath = path.join(dir, 'tasks.md');
  const tasks = fs.existsSync(tasksPath) ? parseTier2Tasks(fs.readFileSync(tasksPath, 'utf8')) : [];
  const uncheckedTasks = tasks.filter((t) => !t.checked && !t.deferred).map((t) => t.id);
  const uiTasks = tasks.filter((t) => !t.deferred && /\b(?:web\s*ui|browser|e2e)\b/i.test(t.entry || ''));
  const refHead = head || 'HEAD';
  let changed = [];
  const diff = runGit(cwd, ['diff', '--no-renames', '--name-only', '-z', `${base}...${refHead}`]);
  if (diff.status === 0) changed = diff.stdout.split('\0').filter(Boolean);
  else {
    const fallback = runGit(cwd, ['diff', '--no-renames', '--name-only', '-z', `${base}..${refHead}`]);
    if (fallback.status === 0) changed = fallback.stdout.split('\0').filter(Boolean);
  }
  const traceText = [];
  for (const rel of changed.filter((f) => isTestPath(f))) {
    try { traceText.push(fs.readFileSync(path.join(cwd, rel), 'utf8')); continue; } catch {}
    const show = runGit(cwd, ['show', `${refHead}:${rel}`]);
    if (show.status === 0) traceText.push(show.stdout);
  }
  const traced = new Set(scanScenarios(traceText.join('\n')));
  const evidenceScenarios = [];
  const evidenceFile = path.join(dir, 'evidence.json');
  const declaredSet = new Set(declaredScenarios);
  const cwdReal = (() => { try { return fs.realpathSync(cwd); } catch { return path.resolve(cwd); } })();
  if (fs.existsSync(evidenceFile)) {
    try {
      const ev = JSON.parse(fs.readFileSync(evidenceFile, 'utf8'));
      const map = ev?.scenarios && typeof ev.scenarios === 'object' ? ev.scenarios : {};
      for (const [rawId, entry] of Object.entries(map)) {
        const id = String(rawId || '').trim().toUpperCase();
        if (!id || !declaredSet.has(id) || !entry || typeof entry !== 'object') continue;
        if (String(entry.status || '').toUpperCase() !== 'PASS') continue;
        if (typeof entry.artifact !== 'string' || !entry.artifact.trim()) continue;
        const artAbs = path.resolve(cwd, entry.artifact.trim());
        const relArt = path.relative(cwd, artAbs).split(path.sep).join('/');
        if (!relArt || relArt.startsWith('..') || path.isAbsolute(relArt) || relArt === 'openspec' || relArt.startsWith('openspec/')) continue;
        try {
          const realArt = fs.realpathSync(artAbs);
          const relReal = path.relative(cwdReal, realArt).split(path.sep).join('/');
          if (!relReal || relReal.startsWith('..') || relReal === 'openspec' || relReal.startsWith('openspec/')) continue;
          const st = fs.statSync(realArt);
          if (st.isFile() && st.size > 0 && !evidenceScenarios.includes(id)) evidenceScenarios.push(id);
        } catch {}
      }
    } catch {}
  }
  const specWaivers = collectSpecAcceptanceWaivers(dir);
  const uiAcceptancePool = new Set([...evidenceScenarios, ...specWaivers]);
  const uncoveredUiTasks = uiTasks.filter((t) => {
    const ids = Array.isArray(t.scenarios) ? t.scenarios.map((s) => s.toUpperCase()) : [];
    if (ids.length > 0) return !ids.every((id) => uiAcceptancePool.has(id));
    return uiAcceptancePool.size === 0;
  });
  const missingUiAcceptance = uncoveredUiTasks.length > 0;
  const untracedScenarios = declaredScenarios.filter((id) => !traced.has(id));
  const integrity = checkSpecIntegrity({ dir, binding: effectiveBinding, changeName });
  const specHashValid = integrity.ok;
  const boundImmutable = effectiveBinding?.mode === 'openspec' && effectiveBinding.change === changeName && Array.isArray(effectiveBinding.immutableTests)
    ? effectiveBinding.immutableTests
    : [];
  const missingImmutableTests = boundImmutable.filter((rel) => !fs.existsSync(path.join(cwd, rel)));
  const errors = [];
  if (!specHashValid) errors.push(integrity.error);
  if (uncheckedTasks.length) errors.push(`unchecked non-deferred task(s): ${uncheckedTasks.join(', ')}`);
  if (untracedScenarios.length) errors.push(`untraced SCEN ID(s): ${untracedScenarios.join(', ')}`);
  if (missingImmutableTests.length) errors.push(`missing immutable test file(s): ${missingImmutableTests.join(', ')}`);
  if (missingUiAcceptance) errors.push(`UI entry task(s) (${uncoveredUiTasks.map((t) => t.id).join(', ')}) require non-empty artifact evidence in evidence.json (inside repo outside openspec/) or a spec-locked "Acceptance waiver:" line in specs/`);
  const ok = errors.length === 0;
  return {
    ok,
    skipped: false,
    uncheckedTasks,
    untracedScenarios,
    declaredScenarios,
    tracedScenarios: [...traced].sort(),
    ...(evidenceScenarios.length ? { evidenceScenarios: [...evidenceScenarios].sort() } : {}),
    ...(missingUiAcceptance ? { missingUiAcceptance: true, uiTasks: uncoveredUiTasks.map((t) => t.id) } : {}),
    missingImmutableTests,
    specHashValid,
    advisories: [],
    ...(!specHashValid ? { code: 47, reasonCode: 'SPEC_DRIFT' } : {}),
    ...(ok ? {} : { error: `spec closure failed: ${errors.join('; ')}` }),
  };
}
