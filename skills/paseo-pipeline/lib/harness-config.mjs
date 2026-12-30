// Single-source loader & matcher for optional repo-native `.paseo/harness.json` (ADR-0013).
import path from 'node:path';
import { isPathWithinScopes, readJsonObject, normalizeRelPath } from './hook-core.mjs';

const VALID_RISK_CLASSES = new Set(['auth', 'concurrency', 'persistence', 'money', 'external-write']);
export const harnessConfigPath = (repoRoot) => (repoRoot ? path.join(repoRoot, '.paseo', 'harness.json') : null);

export function loadHarnessConfig(repoRoot) {
  const file = harnessConfigPath(repoRoot);
  const raw = file ? readJsonObject(file) : null;
  if (!raw) return null;
  const verifyRaw = raw.verify && typeof raw.verify === 'object' && !Array.isArray(raw.verify) ? raw.verify : {};
  const domains = {};
  if (verifyRaw.domains && typeof verifyRaw.domains === 'object' && !Array.isArray(verifyRaw.domains)) {
    for (const [k, v] of Object.entries(verifyRaw.domains)) {
      const key = normalizeRelPath(k);
      const cmd = typeof v === 'string' ? v.trim() : '';
      if (key && cmd) domains[key] = cmd;
    }
  }
  const riskPaths = {};
  if (raw.riskPaths && typeof raw.riskPaths === 'object' && !Array.isArray(raw.riskPaths)) {
    for (const [cls, globs] of Object.entries(raw.riskPaths)) {
      const key = String(cls || '').trim().toLowerCase();
      if (!VALID_RISK_CLASSES.has(key) || !Array.isArray(globs)) continue;
      const clean = globs.map(normalizeRelPath).filter(Boolean);
      if (clean.length) riskPaths[key] = clean;
    }
  }
  const arr = (v) => (Array.isArray(v) ? v.map((x) => (typeof x === 'string' ? x.trim() : '')).filter(Boolean) : (typeof v === 'string' && v.trim() ? [v.trim()] : []));
  const envMap = {};
  if (verifyRaw.env && typeof verifyRaw.env === 'object' && !Array.isArray(verifyRaw.env)) {
    for (const [k, v] of Object.entries(verifyRaw.env)) {
      const key = String(k || '').trim();
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && typeof v === 'string') envMap[key] = v;
    }
  }
  const ephemeralPaths = arr(verifyRaw.ephemeralPaths).map(normalizeRelPath).filter(Boolean);
  const wtRaw = raw.worktree && typeof raw.worktree === 'object' && !Array.isArray(raw.worktree) ? raw.worktree : {};
  return {
    path: file,
    verify: { fast: arr(verifyRaw.fast), domains, invariants: arr(verifyRaw.invariants), full: arr(verifyRaw.full), fullIncludesInvariants: verifyRaw.fullIncludesInvariants === true, ephemeralPaths, env: envMap },
    riskPaths,
    worktree: { hydrate: typeof wtRaw.hydrate === 'string' && wtRaw.hydrate.trim() ? wtRaw.hydrate.trim() : null },
  };
}

export function matchHarnessDomains(config, changedFiles) {
  const domains = config?.verify?.domains;
  if (!domains || !Object.keys(domains).length || !Array.isArray(changedFiles) || !changedFiles.length) {
    return { commands: [], matchedFiles: [], unmatchedFiles: [...(changedFiles || [])] };
  }
  const entries = Object.entries(domains).sort((a, b) => b[0].length - a[0].length);
  const [cmdSet, matchedFiles, unmatchedFiles] = [new Set(), [], []];
  for (const rawFile of changedFiles) {
    const file = normalizeRelPath(rawFile);
    if (!file) continue;
    let hit = false;
    for (const [scope, cmd] of entries) if (isPathWithinScopes(file, [scope])) { cmdSet.add(cmd); hit = true; }
    (hit ? matchedFiles : unmatchedFiles).push(file);
  }
  return { commands: [...cmdSet], matchedFiles, unmatchedFiles };
}

export function matchHarnessRiskPaths(config, relPath) {
  if (!config?.riskPaths || !relPath) return [];
  return Object.entries(config.riskPaths)
    .filter(([, scopes]) => isPathWithinScopes(relPath, scopes))
    .map(([riskClass]) => ({ riskClass, reason: `path matches .paseo/harness.json riskPaths.${riskClass}` }));
}
