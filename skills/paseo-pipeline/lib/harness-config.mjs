// Single-source loader & matcher for optional repo-native `.paseo/harness.json` (ADR-0013).
// Eliminates brittle heuristic guessing for verify commands, domain suites, invariants, risk paths, and hydration.
import fs from 'node:fs';
import path from 'node:path';
import { isPathWithinScopes } from './hook-core.mjs';

const VALID_RISK_CLASSES = new Set(['auth', 'concurrency', 'persistence', 'money', 'external-write']);

export function harnessConfigPath(repoRoot) {
  return repoRoot ? path.join(repoRoot, '.paseo', 'harness.json') : null;
}

export function loadHarnessConfig(repoRoot) {
  const file = harnessConfigPath(repoRoot);
  if (!file || !fs.existsSync(file)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const verifyRaw = raw.verify && typeof raw.verify === 'object' && !Array.isArray(raw.verify) ? raw.verify : {};
    const domains = {};
    if (verifyRaw.domains && typeof verifyRaw.domains === 'object' && !Array.isArray(verifyRaw.domains)) {
      for (const [k, v] of Object.entries(verifyRaw.domains)) {
        const key = String(k || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
        const cmd = typeof v === 'string' ? v.trim() : '';
        if (key && cmd) domains[key] = cmd;
      }
    }
    const riskPaths = {};
    if (raw.riskPaths && typeof raw.riskPaths === 'object' && !Array.isArray(raw.riskPaths)) {
      for (const [cls, globs] of Object.entries(raw.riskPaths)) {
        const key = String(cls || '').trim().toLowerCase();
        if (!VALID_RISK_CLASSES.has(key) || !Array.isArray(globs)) continue;
        const clean = globs.map((g) => String(g || '').trim().replace(/\\/g, '/').replace(/^\.\//, '')).filter(Boolean);
        if (clean.length) riskPaths[key] = clean;
      }
    }
    const strOrNull = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
    const arrOrSingle = (v) => (Array.isArray(v)
      ? v.map((x) => (typeof x === 'string' ? x.trim() : '')).filter(Boolean)
      : (typeof v === 'string' && v.trim() ? [v.trim()] : []));
    const worktreeRaw = raw.worktree && typeof raw.worktree === 'object' && !Array.isArray(raw.worktree) ? raw.worktree : {};
    return {
      path: file,
      verify: {
        fast: arrOrSingle(verifyRaw.fast),
        domains,
        invariants: arrOrSingle(verifyRaw.invariants),
        full: arrOrSingle(verifyRaw.full),
      },
      riskPaths,
      worktree: {
        hydrate: strOrNull(worktreeRaw.hydrate),
      },
    };
  } catch {
    return null;
  }
}

export function matchHarnessDomains(config, changedFiles) {
  const domains = config?.verify?.domains;
  if (!domains || !Object.keys(domains).length || !Array.isArray(changedFiles) || !changedFiles.length) {
    return { commands: [], matchedFiles: [], unmatchedFiles: [...(changedFiles || [])] };
  }
  const domainEntries = Object.entries(domains).sort((a, b) => b[0].length - a[0].length);
  const cmdSet = new Set();
  const matchedFiles = [];
  const unmatchedFiles = [];
  for (const rawFile of changedFiles) {
    const file = String(rawFile || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!file) continue;
    let hit = false;
    for (const [scope, cmd] of domainEntries) {
      if (isPathWithinScopes(file, [scope])) {
        cmdSet.add(cmd);
        hit = true;
      }
    }
    if (hit) matchedFiles.push(file);
    else unmatchedFiles.push(file);
  }
  return { commands: [...cmdSet], matchedFiles, unmatchedFiles };
}

export function matchHarnessRiskPaths(config, relPath) {
  const riskPaths = config?.riskPaths;
  if (!riskPaths || !relPath) return [];
  const hits = [];
  for (const [riskClass, scopes] of Object.entries(riskPaths)) {
    if (isPathWithinScopes(relPath, scopes)) {
      hits.push({ riskClass, reason: `path matches .paseo/harness.json riskPaths.${riskClass}` });
    }
  }
  return hits;
}
