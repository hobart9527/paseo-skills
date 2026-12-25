// Unified per-worktree state file (<gitDir>/paseo-change-state.json) with transparent legacy fallback.
import fs from 'node:fs';
import path from 'node:path';

export const CHANGE_STATE_FILE = 'paseo-change-state.json';
export const LEGACY_STATE_FILES = {
  binding: 'paseo-change-binding.json',
  verify: 'paseo-tier2-verify.json',
  verifyIncremental: 'paseo-tier2-verify-incremental.json',
  risk: 'paseo-risk-state.json',
};

const readObj = (file) => {
  try {
    const p = JSON.parse(fs.readFileSync(file, 'utf8'));
    return p && typeof p === 'object' && !Array.isArray(p) ? p : null;
  } catch { return null; }
};

export function readChangeState(gitDir) {
  if (!gitDir) return { version: 1 };
  const unified = readObj(path.join(gitDir, CHANGE_STATE_FILE)) || {};
  const state = { version: 1 };
  for (const [key, legacy] of Object.entries(LEGACY_STATE_FILES)) {
    const val = Object.hasOwn(unified, key) ? unified[key] : readObj(path.join(gitDir, legacy));
    if (val && typeof val === 'object' && !Array.isArray(val)) state[key] = val;
  }
  return state;
}

export function readChangeStateField(gitDir, key) {
  if (!gitDir || !Object.hasOwn(LEGACY_STATE_FILES, key)) return null;
  const unified = readObj(path.join(gitDir, CHANGE_STATE_FILE));
  if (unified && Object.hasOwn(unified, key)) {
    const val = unified[key];
    return val && typeof val === 'object' && !Array.isArray(val) ? val : null;
  }
  return readObj(path.join(gitDir, LEGACY_STATE_FILES[key]));
}

export function patchChangeState(gitDir, patch) {
  if (!gitDir || !patch || typeof patch !== 'object') return null;
  const filePath = path.join(gitDir, CHANGE_STATE_FILE);
  const next = { ...(readObj(filePath) || {}), version: 1 };
  const written = [];
  for (const [key, val] of Object.entries(patch)) {
    if (!Object.hasOwn(LEGACY_STATE_FILES, key)) continue;
    written.push(key);
    if (val === undefined || val === null) delete next[key];
    else next[key] = val;
  }
  fs.mkdirSync(gitDir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, filePath);
  for (const key of written) {
    try { fs.rmSync(path.join(gitDir, LEGACY_STATE_FILES[key]), { force: true }); } catch {}
  }
  return filePath;
}

export const readVerifyReceipt = (gitDir) => readChangeStateField(gitDir, 'verify');
export const readIncrementalVerifyReceipt = (gitDir) => readChangeStateField(gitDir, 'verifyIncremental');
export const readRiskState = (gitDir) => readChangeStateField(gitDir, 'risk');
export const writeVerifyReceipt = (gitDir, val) => patchChangeState(gitDir, { verify: val });
export const writeIncrementalVerifyReceipt = (gitDir, val) => patchChangeState(gitDir, { verifyIncremental: val });
export const writeRiskState = (gitDir, val) => patchChangeState(gitDir, { risk: val });
