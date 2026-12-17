// Single authoritative path & scope classifier for Tier 1/2/3 gates and risk scanning.
import fs from 'node:fs';
import path from 'node:path';
import { realOr, isInside, normalizeRelPath, pathsOverlap, isPathWithinScopes } from './hook-core.mjs';

export { realOr as realOrResolved, isInside as isInsideDir, normalizeRelPath, pathsOverlap, isPathWithinScopes };
export const DEFAULT_LIMIT = 3;
export const FIXTURE_DIR = /(?:^|\/)(?:fixtures?|testdata|__snapshots__)(?:\/|$)/i;
export const NON_SUBSTANTIVE_SCOPE = /^(?:openspec\/.*|docs\/.*|[^/]*\.md|run-log\.md)$/i;

const WORKSPACE_ROOTS = new Set(['packages', 'apps', 'services', 'crates', 'skills']);
const SOURCE_TEST_ROOTS = new Set(['src', 'test', 'tests', '__tests__', 'spec', 'e2e']);
const SOURCE_TEST_SCOPE = '(src/test)';

const normSlash = (v) => String(v || '').replace(/\\/g, '/');
const hasPrefix = (rel, prefixes) => prefixes.some((p) => rel === p || rel.startsWith(`${p}/`));

export function isTestPath(file) {
  const value = normSlash(file);
  return /(^|\/)(test|tests|__tests__|spec|e2e|fixtures?|testdata|__snapshots__)(\/|$)/i.test(value)
    || /(?:^|\/)scripts\/specs\//i.test(value)
    || /(?:^|\/)test_[^/]*\.py$/i.test(value)
    || /(?:\.|_)(test|spec|e2e)\.[^.]+$/i.test(value);
}

export function isDocPath(file) {
  const parts = normSlash(file).split('/');
  const ext = path.extname(parts.at(-1) ?? '').toLowerCase();
  return (parts[0] === 'docs' && parts.length > 1) || ext === '.md' || ext === '.mdx';
}

export const UNCOUNTED = (rel) => isTestPath(rel) || isDocPath(rel);
export const EXEMPT = (rel) => hasPrefix(normSlash(rel), ['openspec', '.superpowers']) || UNCOUNTED(rel);
export const CHURN_EXEMPT = (rel) => hasPrefix(normSlash(rel), ['openspec', '.superpowers', 'docs/prototypes', 'docs/specs']);
export const isSubstantiveScope = (scope) => !NON_SUBSTANTIVE_SCOPE.test(String(scope || '').trim());

export function scopeKey(rel) {
  const parts = normSlash(rel).split('/');
  if (parts.length > 2 && WORKSPACE_ROOTS.has(parts[0])) return `${parts[0]}/${parts[1]}`;
  if (parts.length > 1 && SOURCE_TEST_ROOTS.has(parts[0])) return SOURCE_TEST_SCOPE;
  return parts.length > 1 ? parts[0] : '.';
}

export function existingAncestor(target) {
  let cur = path.resolve(target || '.');
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  if (!fs.existsSync(cur)) return process.cwd();
  try { return fs.statSync(cur).isDirectory() ? cur : path.dirname(cur); } catch { return cur; }
}

export function walkFiles(rootDir, {
  match = null, skipDirs = null, skipHidden = false, skipSymlinks = false,
  sort = false, maxFiles = Infinity, maxDepth = Infinity, stopIf = null,
} = {}) {
  const results = [];
  if (!rootDir || !fs.existsSync(rootDir)) return results;
  const queue = [{ rel: '', depth: 0 }];
  while (queue.length > 0 && results.length < maxFiles) {
    const { rel: relDir, depth } = queue.shift();
    if (depth > maxDepth) continue;
    let entries;
    try { entries = fs.readdirSync(relDir ? path.join(rootDir, relDir) : rootDir, { withFileTypes: true }); } catch { continue; }
    if (stopIf && depth > 0 && stopIf(entries, relDir, depth)) continue;
    if (sort) entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if ((skipSymlinks && ent.isSymbolicLink()) || (skipHidden && ent.name.startsWith('.')) || (skipDirs && skipDirs.has(ent.name))) continue;
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (depth < maxDepth) queue.push({ rel, depth: depth + 1 });
      } else if (ent.isFile() && (!match || match(ent.name, rel))) {
        results.push(rel);
        if (results.length >= maxFiles) break;
      }
    }
  }
  return results;
}

export const EPHEMERAL_SCRATCH_RE = /(?:^|\/)(?:handoff-progress\.md|\.DS_Store)$/i;
export function isEphemeralScratch(rel) {
  const normalized = normSlash(rel).replace(/^\/+/, '');
  return normalized.length > 0 && EPHEMERAL_SCRATCH_RE.test(normalized);
}

export function unquotePorcelainPath(rawPath) {
  const t = String(rawPath || '').trim();
  return t.startsWith('"') && t.endsWith('"') && t.length >= 2
    ? t.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\') : t;
}

export function filterDirtyPorcelain(porcelainText, { ephemeralPaths = [] } = {}) {
  const realDirtyLines = [];
  const scratchUntracked = [];
  const extraScopes = Array.isArray(ephemeralPaths) ? ephemeralPaths.filter(Boolean) : [];
  for (const line of String(porcelainText || '').split(/\r?\n/).filter(Boolean)) {
    const rel = unquotePorcelainPath(line.slice(3));
    const isUntracked = line.slice(0, 2) === '??';
    if (isUntracked && (isEphemeralScratch(rel) || (extraScopes.length > 0 && isPathWithinScopes(rel, extraScopes)))) scratchUntracked.push(rel);
    else realDirtyLines.push(line);
  }
  return { realDirtyLines, scratchUntracked, dirtyText: realDirtyLines.join('\n') };
}
