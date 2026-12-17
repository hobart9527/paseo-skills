// Minimal tasks.md parser for the converged pipeline. State lives in git.
import { dispatchDeps, mergeDeps } from './schedule.mjs';
import { isTestPath } from './paths.mjs';
import { isPathWithinScopes } from './hook-core.mjs';

export { isTestPath };

const TASK_LINE = /^\s*[-*]\s*\[([ xX])\]\s+(?:(?:\d+(?:\.\d+)*)\s+)?([A-Za-z][A-Za-z0-9]*-\d+)(?::\s*|\s+)(.*)$/;
const FIELD_LINE = /^\s+[-*]\s+([^:]+):\s*(.*)$/;
const CHECKBOX_LINE = /^\s*[-*]\s*\[([ xX])\]\s*(.*)$/;
const TASK_ID = /^[A-Za-z][A-Za-z0-9]*-\d+$/;
const DONE_LINE = /^source=([0-9a-f]{7,40})\s+review=(\S+)$/;
const REVIEWER_ID = String.raw`mechanical|deferred|[0-9a-f]{7,40}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}`;
const REVIEW_TAG = new RegExp(String.raw`^pass\((${REVIEWER_ID})@([0-9a-f]{7,40})\/([0-9a-f]{7,40})\)$`);
export const REVIEW_MODES = ['standard', 'strict', 'adversarial', 'mechanical', 'deferred'];
const INTERFACE_SYMBOL = /^[^\s#]+$/;
const DECISION_ID = /^D-\d+$/;

export const auditTestInfra = (files) => (files || []).filter((f) => /(?:^|\/)test\/setup\//.test(f) || /(?:^|\/)(?:jest|vitest)\.config\.[^/]+$/.test(f));
export const isTaskId = (v) => typeof v === 'string' && TASK_ID.test(v);
export const isReviewTag = (v) => typeof v === 'string' && REVIEW_TAG.test(v);
export function parseReviewTag(v) {
  const m = String(v || '').match(REVIEW_TAG);
  return m ? { reviewer: m[1], tip: m[2], base: m[3] } : null;
}
export function normalizeScope(v) {
  const raw = String(v || '').trim().replace(/^(?:\.\/+)+/, '').replace(/\/+$/, '');
  return (!raw || raw.startsWith('/') || raw.includes('..')) ? null : raw.split('/').filter(Boolean).join('/');
}
const splitList = (v) => String(v || '').split(/[,\n]/).map((s) => s.trim()).filter((s) => s && s.toLowerCase() !== 'none');
const normalizeCommand = (v) => {
  const raw = String(v || '').trim();
  return raw.length >= 2 && raw.startsWith('`') && raw.endsWith('`') ? raw.slice(1, -1).trim() : raw;
};
export function parseTaskLine(line) {
  const m = String(line || '').match(TASK_LINE);
  return m ? { checked: m[1].toLowerCase() === 'x', id: m[2], title: m[3].trim() } : null;
}

export function parseTasks(markdown) {
  const [errors, tasks, byId] = [[], [], new Map()];
  let cur = null;
  const addErr = (code, message, extra = {}) => errors.push({ code, ...(cur ? { task: cur.id } : {}), message, ...extra });
  const addMapped = (value, code, label, mapFn, out) => {
    for (const item of splitList(value)) {
      const mapped = mapFn(item);
      if (!mapped) addErr(code, `bad ${label}: ${item}`);
      else out.push(mapped);
    }
  };
  const lines = String(markdown || '').split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const tm = line.match(TASK_LINE);
    if (tm) {
      const [, checked, id, title] = tm;
      if (!isTaskId(id)) { errors.push({ code: 'MALFORMED_LINE', message: `bad task id: ${id}`, line: index + 1 }); cur = null; continue; }
      if (byId.has(id)) errors.push({ code: 'DUPLICATE_ID', task: id, message: `duplicate task ${id}` });
      cur = {
        id, title: title.trim(), checked: checked.toLowerCase() === 'x', depends: [], uses: [], scope: [], reads: [],
        est: 'M', estExplicit: false, kind: null, interface: [], implements: [], riskSurface: [], riskSurfaceRaw: '',
        verify: '', entry: '', entryByScen: {}, required: 'yes', requiredExplicit: false, scenarios: [], review: 'standard', done: null, line: index + 1,
      };
      tasks.push(cur);
      byId.set(id, cur);
      continue;
    }
    if (CHECKBOX_LINE.test(line)) { errors.push({ code: 'MALFORMED_LINE', message: 'checkbox task line lacks a valid <letters>-<digits> ID', line: index + 1 }); cur = null; continue; }
    const field = line.match(FIELD_LINE);
    if (!field) { if (cur && /^\s*[^#\s]/.test(line)) cur = null; continue; }
    if (!cur) continue;
    const [key, value] = [field[1].trim().toLowerCase(), field[2]];
    if (key === 'depends on') cur.depends.push(...splitList(value));
    else if (key === 'uses') cur.uses.push(...splitList(value));
    else if (key === 'write scope') cur.scope.push(...splitList(value).map(normalizeScope).filter(Boolean));
    else if (key === 'reads') addMapped(value, 'BAD_READS', 'Reads path', normalizeScope, cur.reads);
    else if (key === 'est') {
      const est = value.trim().toUpperCase();
      if (est && !['S', 'M', 'L'].includes(est)) addErr('BAD_EST', `Est must be S, M or L: ${value}`);
      else if (est) { cur.est = est; cur.estExplicit = true; }
    } else if (key === 'kind') {
      const kind = value.trim().toLowerCase();
      if (kind && kind !== 'none' && kind !== 'skeleton') addErr('BAD_KIND', `Kind must be skeleton or none: ${value}`);
      else if (kind === 'skeleton') cur.kind = 'skeleton';
    } else if (key === 'interface') {
      addMapped(value, 'BAD_INTERFACE', 'Interface entry', (e) => {
        const parts = e.split('#');
        const norm = normalizeScope(parts[0]);
        const sym = parts[1] ?? '';
        return (!norm || parts.length > 2 || (parts.length === 2 && !INTERFACE_SYMBOL.test(sym))) ? null : (sym ? `${norm}#${sym}` : norm);
      }, cur.interface);
    } else if (key === 'implements') addMapped(value, 'BAD_IMPLEMENTS', 'Implements entry', (e) => (DECISION_ID.test(e) ? e : null), cur.implements);
    else if (key === 'risk-surface' || key === 'risk surface') {
      cur.riskSurfaceRaw = value.trim();
      cur.riskSurface.push(...splitList(value.replace(/[\[\]]/g, '')).map((i) => i.toLowerCase()));
    } else if (key === 'verify with') cur.verify = `${cur.verify} ${normalizeCommand(value)}`.trim();
    else if (key === 'entry') {
      cur.entry = value.trim();
      for (const part of cur.entry.split(';').map((s) => s.trim()).filter(Boolean)) {
        const mapped = part.match(/^(SCEN-[A-Za-z0-9-]+)\s*=\s*(.+)$/i);
        if (mapped) cur.entryByScen[mapped[1].toUpperCase()] = mapped[2].trim();
      }
    } else if (key === 'required') {
      const req = value.trim().replace(/^`+|`+$/g, '').toLowerCase();
      if (req && req !== 'yes' && req !== 'no') addErr('BAD_REQUIRED', `Required must be yes or no: ${value}`);
      else if (req) { cur.required = req; cur.requiredExplicit = true; }
    } else if (key === 'scen' || key === 'scenarios') cur.scenarios.push(...splitList(value));
    else if (key === 'review') cur.review = value.trim().toLowerCase() || 'standard';
    else if (key === 'done') {
      const done = value.trim().match(DONE_LINE);
      if (!done) addErr('BAD_DONE_LINE', `bad Done line: ${value}`);
      else cur.done = { source: done[1], review: done[2] };
    }
  }

  const ids = new Set(tasks.map((t) => t.id));
  for (const t of tasks) {
    if (!t.scope.length) errors.push({ code: 'MISSING_SCOPE', task: t.id, message: `${t.id} has no Write scope` });
    if (!t.verify) errors.push({ code: 'MISSING_VERIFY', task: t.id, message: `${t.id} has no Verify with` });
    if (!REVIEW_MODES.includes(t.review)) errors.push({ code: 'UNKNOWN_REVIEW', task: t.id, message: `${t.id} has unknown Review: ${t.review}` });
    for (const dep of t.depends) {
      if (!ids.has(dep)) errors.push({ code: 'UNKNOWN_DEP', task: t.id, message: `${t.id} depends on unknown ${dep}` });
      if (dep === t.id) errors.push({ code: 'SELF_DEP', task: t.id, message: `${t.id} depends on itself` });
    }
    for (const u of new Set(t.uses)) if (u === t.id || !ids.has(u)) errors.push({ code: 'USES_UNKNOWN', task: t.id, message: `Uses ${u} must name another task in this file` });
  }
  const graph = new Map(tasks.map((t) => [t.id, mergeDeps(t).filter((id) => ids.has(id) && id !== t.id)]));
  const state = new Map([...ids].map((id) => [id, 0]));
  const visit = (id, trail = []) => {
    if (state.get(id) === 2) return;
    if (state.get(id) === 1) { errors.push({ code: 'CYCLE', task: id, message: `dependency cycle: ${[...trail.slice(trail.indexOf(id)), id].join(' -> ')}` }); return; }
    state.set(id, 1);
    for (const dep of graph.get(id) || []) visit(dep, [...trail, id]);
    state.set(id, 2);
  };
  for (const id of ids) visit(id);
  return { tasks, errors };
}

const GRAPH_CODES = new Set(['MALFORMED_LINE', 'DUPLICATE_ID', 'UNKNOWN_DEP', 'SELF_DEP', 'USES_UNKNOWN', 'CYCLE']);
export const graphErrors = (errors) => errors.filter((e) => GRAPH_CODES.has(e.code));
export const taskErrorsFor = (errors, taskId) => errors.filter((e) => e.task === taskId && !['UNKNOWN_DEP', 'SELF_DEP', 'CYCLE'].includes(e.code));
export function isFileWithinScopes(filePath, scopes) {
  const norm = normalizeScope(filePath);
  return norm ? isPathWithinScopes(norm, scopes) : false;
}

export const FULL_SUITE_LEG = /(?:^|[\s;&|])(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b|(?:^|[\s;&|])(?:node\s+--test|pytest|py\.test|vitest|jest|mocha|ava|phpunit|tox|nox|cargo\s+test|go\s+test|make\s+(?:test|check)|dotnet\s+test)(?=\s|$)/i;
export const commandParts = (v) => String(v || '').split(/&&|\|\||;|\|/).map((p) => p.trim()).filter(Boolean);
export const legPaths = (part) => String(part || '').split(/\s+/)
  .map((t) => t.replace(/^['"]|['"]$/g, ''))
  .filter((t) => t && !t.startsWith('-') && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(t))
  .map((t) => t.replace(/^\.\//, '').replace(/(?:\/\.\.\.|\/)$/, ''))
  .filter((t) => t && t !== '.' && t !== '...' && (t.includes('/') || /\.[A-Za-z0-9]+$/.test(t)));

const CWD_OPTION = /^(?:--prefix|-C|--dir|--cwd)(?:=(\S+))?$/;
function normalizeRelativeDir(v) {
  const raw = String(v || '').replace(/^['"]|['"]$/g, '');
  if (raw.startsWith('/')) return null;
  const segs = [];
  for (const s of raw.split('/')) {
    if (!s || s === '.') continue;
    if (s === '..') { if (!segs.length) return null; segs.pop(); } else segs.push(s);
  }
  return segs.join('/');
}
const resolveLegPath = (cwd, p) => (p.startsWith('/') ? p : (normalizeRelativeDir(cwd ? `${cwd}/${p}` : p) ?? p));

export function verifyLegs(value) {
  return commandParts(value).map((command) => {
    const tokens = command.split(/\s+/).map((t) => t.replace(/^['"]|['"]$/g, ''));
    let cwd = null;
    const strip = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const m = CWD_OPTION.exec(tokens[i]);
      if (!m) continue;
      const val = m[1] ?? tokens[i + 1];
      const res = val && !val.startsWith('-') ? normalizeRelativeDir(val) : null;
      if (res === null) continue;
      cwd = res;
      strip.push(i);
      if (!m[1]) strip.push(i + 1);
    }
    const scoped = strip.length ? command.split(/\s+/).filter((_, i) => !strip.includes(i)).join(' ') : command;
    const paths = [...new Set(legPaths(scoped).map((p) => resolveLegPath(cwd, p)))];
    return { command, paths, broad: paths.length === 0 && FULL_SUITE_LEG.test(scoped) };
  });
}

export function entryForScenario(task, scenId) {
  const key = String(scenId || '').toUpperCase();
  if (task?.entryByScen && Object.hasOwn(task.entryByScen, key)) return task.entryByScen[key];
  const raw = String(task?.entry || '').trim();
  return !raw || /(?:^|;)\s*SCEN-[A-Za-z0-9-]+\s*=/i.test(raw) ? '' : raw;
}
export const requiredForScenario = (task) => (task?.requiredExplicit ? task.required : null);

export function computeWaves(tasks) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const cache = new Map();
  const visit = (t) => {
    if (cache.has(t.id)) return cache.get(t.id);
    cache.set(t.id, 0);
    const deps = dispatchDeps(t, tasks).filter((id) => byId.has(id));
    const wave = deps.length ? 1 + Math.max(...deps.map((id) => visit(byId.get(id)))) : 1;
    cache.set(t.id, wave);
    return wave;
  };
  const waves = new Map();
  for (const t of tasks) { const w = visit(t); (waves.get(w) ?? waves.set(w, []).get(w)).push(t.id); }
  return waves;
}
