// OpenSpec strict-contract discovery, validation, and slice context extraction.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { runGit, repoTopLevel } from './git.mjs';

export const OPENSPEC_MIN_VERSION = '2.4.1';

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
    const clean = String(change).trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(clean)) return { error: `invalid change name "${change}"` };
    const dir = path.join(changesRoot, clean);
    if (!fs.existsSync(dir)) return { error: `OpenSpec change not found: ${path.relative(repoRoot, dir)}` };
    return { name: clean, dir, source: 'explicit' };
  }
  const changed = changedChangeNames(cwd, base);
  if (changed.length > 1) return { error: `multiple OpenSpec changes in diff: ${changed.join(', ')}; pass explicit change` };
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

export function readOpenSpecContract({ dir, task = null, maxBytes = 8000 } = {}) {
  if (!dir) return { specs: '', taskBlock: '', scenarios: [], allScenarios: [], error: null };
  const specFiles = walkMarkdown(path.join(dir, 'specs'));
  let specs = specFiles
    .map((f) => `### ${path.relative(dir, f).replace(/\\/g, '/')}\n${fs.readFileSync(f, 'utf8').trim()}`)
    .join('\n\n');
  if (Buffer.byteLength(specs, 'utf8') > maxBytes) specs = `${specs.slice(0, maxBytes)}\n... [truncated]`;
  const allScenarios = [...new Set(specs.match(/SCEN-[A-Z0-9]+-\d+/gi) || [])];
  let taskBlock = '';
  let taskScenarios = [];
  if (task) {
    const wanted = String(task).trim().toUpperCase();
    let lines;
    try { lines = fs.readFileSync(path.join(dir, 'tasks.md'), 'utf8').split(/\r?\n/); }
    catch { return { specs, taskBlock: '', scenarios: [], allScenarios, error: `missing tasks.md in OpenSpec change ${path.basename(dir)}` }; }
    const esc = wanted.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const start = lines.findIndex((l) => /^\s*-\s*\[[ xX]\]/.test(l) && new RegExp(`\\b${esc}\\b`, 'i').test(l));
    if (start < 0) return { specs, taskBlock: '', scenarios: [], allScenarios, error: `task ${task} not found in OpenSpec change ${path.basename(dir)}/tasks.md` };
    let end = start + 1;
    while (end < lines.length && !/^\s*-\s*\[[ xX]\]/.test(lines[end]) && !/^#{1,3}\s/.test(lines[end])) end++;
    taskBlock = lines.slice(start, end).join('\n').trim();
    taskScenarios = [...new Set(taskBlock.match(/SCEN-[A-Z0-9]+-\d+/gi) || [])];
  }
  return {
    specs,
    taskBlock,
    scenarios: taskScenarios.length ? taskScenarios : allScenarios,
    allScenarios,
    error: null,
  };
}
