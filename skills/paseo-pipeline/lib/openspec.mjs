// OpenSpec strict-contract discovery, validation, static contract checks, and slice context extraction.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { runGit, repoTopLevel, gitDirOf, listWorktreesMaybe } from './git.mjs';
import { normalizeRelPath, isTestPath, isDocPath, pathsOverlap, isEphemeralScratch } from './paths.mjs';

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
      const immutableTests = normalizePathList(parsed.immutableTests);
      return {
        mode: 'openspec',
        change,
        ...(specHash ? { specHash } : {}),
        immutableTests,
        ...(typeof parsed.updatedAt === 'string' ? { updatedAt: parsed.updatedAt } : {}),
      };
    }
    return null;
  } catch { return null; }
}

export function writeChangeBinding(gitDir, binding) {
  if (!gitDir) return null;
  let entry;
  if (binding?.mode === 'none') {
    entry = { mode: 'none', reason: String(binding.reason || '').trim() };
    if (!entry.reason) return null;
  } else {
    const change = cleanChangeName(binding?.change);
    if (!change) return null;
    const specHash = typeof binding?.specHash === 'string' && binding.specHash.trim() ? binding.specHash.trim() : null;
    entry = {
      mode: 'openspec',
      change,
      ...(specHash ? { specHash } : {}),
      immutableTests: normalizePathList(binding?.immutableTests),
    };
  }
  fs.mkdirSync(gitDir, { recursive: true });
  const filePath = path.join(gitDir, BINDING_FILE);
  fs.writeFileSync(filePath, `${JSON.stringify({ ...entry, updatedAt: new Date().toISOString() }, null, 2)}\n`, 'utf8');
  return filePath;
}

export function computeSpecHash(dir) {
  if (!dir || !fs.existsSync(dir)) return null;
  const specFiles = walkMarkdown(path.join(dir, 'specs')).map((full) => ({
    rel: path.relative(dir, full).replace(/\\/g, '/'),
    content: fs.readFileSync(full, 'utf8').replace(/\r\n/g, '\n'),
  }));
  const tasksPath = path.join(dir, 'tasks.md');
  if (fs.existsSync(tasksPath)) {
    const normalizedTasks = fs.readFileSync(tasksPath, 'utf8')
      .replace(/\r\n/g, '\n')
      .replace(/^\s*-\s*\[[ xX]\]/gm, '- [ ]');
    specFiles.push({ rel: 'tasks.md', content: normalizedTasks });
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
  const actual = computeSpecHash(dir);
  if (!actual || actual !== binding.specHash) {
    return {
      ok: false,
      checked: true,
      code: 47,
      reasonCode: 'SPEC_DRIFT',
      expected: binding.specHash,
      actual,
      error: `SPEC_DRIFT: frozen specHash (${binding.specHash.slice(0, 12)}) diverges from live ${targetName} (${actual ? actual.slice(0, 12) : 'missing'}); restore specs/tasks or explicitly re-bind.`,
    };
  }
  return { ok: true, checked: true, specHash: actual };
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

export function clearChangeBinding(gitDir) {
  if (!gitDir) return false;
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
    if (!fs.existsSync(dir)) return { error: `bound OpenSpec change not found: ${path.relative(repoRoot, dir)}; run bind-change --clear or bind-change <name>` };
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
        dependsOn: null, writeScope: [], entry: '', verifyWith: '', scenarios: [], deferred: false, text: [line],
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
      else if (key === 'scenarios') cur.scenarios.push(...matchScens(val));
      else if (key === 'deferred') cur.deferred = Boolean(val) && !/^(?:no|false|none)$/i.test(val);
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

export function checkContractStructure({ dir, repoRoot = null } = {}) {
  const errors = [];
  const advisories = [];
  const absDir = dir ? path.resolve(dir) : '';
  if (!absDir || !fs.existsSync(absDir)) {
    return { ok: false, errors: [{ code: 'MISSING_CHANGE_DIR', scenarios: [], message: `OpenSpec change directory not found: ${dir || ''}` }], advisories, declaredScenarios: [], claimedScenarios: [], tasks: [], staleChanges: [] };
  }
  const root = repoRoot || path.resolve(absDir, '..', '..', '..');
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
  if (!fs.existsSync(tasksPath)) errors.push({ code: 'MISSING_TASKS', scenarios: [], message: `missing tasks.md in OpenSpec change ${path.basename(absDir)}` });
  else tasks = parseTier2Tasks(fs.readFileSync(tasksPath, 'utf8'));
  const claimedSet = new Set(tasks.flatMap((t) => t.scenarios));
  const unclaimed = declared.filter((id) => !claimedSet.has(id));
  if (unclaimed.length) errors.push({ code: 'SCEN_UNCLAIMED_IN_TASKS', scenarios: unclaimed, message: `Spec SCEN ids unclaimed in tasks.md: ${unclaimed.join(', ')}` });
  const undeclared = [...claimedSet].filter((id) => !counts.has(id)).sort();
  if (undeclared.length) errors.push({ code: 'SCEN_UNDECLARED_IN_SPECS', scenarios: undeclared, message: `Task SCEN ids not declared in specs/: ${undeclared.join(', ')}` });
  for (const t of tasks) {
    const src = t.writeScope.filter((s) => !isTestPath(s) && !isDocPath(s));
    if (src.length > 5) advisories.push(`ADVISORY_TASK_WIDE: task ${t.id} writes ${src.length} source files (>5); split into a vertical micro-slice`);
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
  const stale = findStaleChanges({ root, exclude: path.basename(absDir) });
  if (stale.length) advisories.push(`ADVISE_ARCHIVE_STALE: ${stale.length} other unarchived OpenSpec change(s): ${stale.join(', ')}`);
  return {
    ok: errors.length === 0,
    errors, advisories,
    declaredScenarios: declared,
    claimedScenarios: [...claimedSet].sort(),
    tasks: tasks.map((t) => ({ id: t.id, checked: t.checked, deferred: t.deferred, dependsOn: t.dependsOn, writeScope: t.writeScope, scenarios: t.scenarios })),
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

export function listExistingCapabilities(repoRoot, { maxBytes = 2400 } = {}) {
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
  const out = [];
  let remaining = maxBytes - 2;
  for (const cap of caps) {
    const base = { ...cap, purpose: '' };
    const baseBytes = Buffer.byteLength(JSON.stringify(base), 'utf8') + 1;
    if (remaining < baseBytes) break;
    remaining -= baseBytes;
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

export function checkSpecClosure({ cwd = process.cwd(), base, head = 'HEAD', dir = null, binding = null } = {}) {
  if (!dir || !fs.existsSync(dir)) {
    return { ok: true, skipped: true, reason: 'no-change', uncheckedTasks: [], untracedScenarios: [], declaredScenarios: [], tracedScenarios: [], missingImmutableTests: [], specHashValid: true, advisories: [] };
  }
  const changeName = path.basename(dir);
  const effectiveBinding = binding || readChangeBinding(gitDirOf(cwd));
  const declaredScenarios = [...new Set(walkMarkdown(path.join(dir, 'specs')).flatMap((f) => scanScenarios(fs.readFileSync(f, 'utf8'))))].sort();
  const tasksPath = path.join(dir, 'tasks.md');
  const tasks = fs.existsSync(tasksPath) ? parseTier2Tasks(fs.readFileSync(tasksPath, 'utf8')) : [];
  const uncheckedTasks = tasks.filter((t) => !t.checked && !t.deferred).map((t) => t.id);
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
  const ok = errors.length === 0;
  return {
    ok,
    skipped: false,
    uncheckedTasks,
    untracedScenarios,
    declaredScenarios,
    tracedScenarios: [...traced].sort(),
    missingImmutableTests,
    specHashValid,
    advisories: [],
    ...(!specHashValid ? { code: 47, reasonCode: 'SPEC_DRIFT' } : {}),
    ...(ok ? {} : { error: `spec closure failed: ${errors.join('; ')}` }),
  };
}
