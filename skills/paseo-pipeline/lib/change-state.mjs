// Unified per-worktree state file (<gitDir>/paseo-change-state.json) with transparent legacy fallback & dir-lock RMW.
import fs from 'node:fs';
import path from 'node:path';

export const CHANGE_STATE_FILE = 'paseo-change-state.json';
export const LEGACY_STATE_FILES = {
  binding: 'paseo-change-binding.json',
  verify: 'paseo-tier2-verify.json',
  verifyIncremental: 'paseo-tier2-verify-incremental.json',
  risk: 'paseo-risk-state.json',
};
const UNIFIED_ONLY_KEYS = new Set(['workflow']);
const isValidKey = (key) => Object.hasOwn(LEGACY_STATE_FILES, key) || UNIFIED_ONLY_KEYS.has(key);

const SLEEP_BUF = typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : null;
const sleepMsSync = (ms) => {
  const wait = Math.max(1, Math.floor(Number(ms) || 1));
  if (SLEEP_BUF) try { Atomics.wait(SLEEP_BUF, 0, 0, wait); return; } catch {}
  const end = Date.now() + wait;
  while (Date.now() < end) {}
};

export function withDirLock(lockDir, fn, { timeoutMs = 2500, staleMs = 10_000, pollMs = 25 } = {}) {
  fs.mkdirSync(path.dirname(lockDir), { recursive: true });
  const deadline = Date.now() + Math.max(0, timeoutMs);
  let acquired = false;
  for (;;) {
    try { fs.mkdirSync(lockDir); acquired = true; break; }
    catch (err) {
      if (err?.code !== 'EEXIST') break;
      try { if (Date.now() - fs.statSync(lockDir).mtimeMs > staleMs) fs.rmSync(lockDir, { recursive: true, force: true }); } catch {}
      if (Date.now() >= deadline) break;
      sleepMsSync(pollMs);
    }
  }
  if (!acquired) return { acquired: false, value: undefined };
  try { return { acquired: true, value: fn() }; }
  finally { try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch {} }
}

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
  for (const key of UNIFIED_ONLY_KEYS) {
    const val = Object.hasOwn(unified, key) ? unified[key] : null;
    if (val && typeof val === 'object' && !Array.isArray(val)) state[key] = val;
  }
  return state;
}
export function readChangeStateField(gitDir, key) {
  if (!gitDir || !isValidKey(key)) return null;
  const unified = readObj(path.join(gitDir, CHANGE_STATE_FILE));
  if (unified && Object.hasOwn(unified, key)) return unified[key] && typeof unified[key] === 'object' && !Array.isArray(unified[key]) ? unified[key] : null;
  return Object.hasOwn(LEGACY_STATE_FILES, key) ? readObj(path.join(gitDir, LEGACY_STATE_FILES[key])) : null;
}
export function patchChangeState(gitDir, patch) {
  if (!gitDir || !patch || typeof patch !== 'object') return null;
  const filePath = path.join(gitDir, CHANGE_STATE_FILE);
  const res = withDirLock(`${filePath}.lock`, () => {
    const next = { ...(readObj(filePath) || {}), version: 1 };
    const written = [];
    for (const [key, val] of Object.entries(patch)) {
      if (!isValidKey(key)) continue;
      if (Object.hasOwn(LEGACY_STATE_FILES, key)) written.push(key);
      if (val == null) delete next[key]; else next[key] = val;
    }
    const tmp = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, filePath);
    for (const key of written) try { fs.rmSync(path.join(gitDir, LEGACY_STATE_FILES[key]), { force: true }); } catch {}
    return filePath;
  }, { timeoutMs: 5000, staleMs: 10_000, pollMs: 15 });
  if (!res.acquired) throw new Error(`Timed out acquiring lock for ${filePath}`);
  return res.value;
}

export const readVerifyReceipt = (gitDir) => readChangeStateField(gitDir, 'verify');
export const readIncrementalVerifyReceipt = (gitDir) => readChangeStateField(gitDir, 'verifyIncremental');
export const readRiskState = (gitDir) => readChangeStateField(gitDir, 'risk');
export const readChangeWorkflow = (gitDir) => readChangeStateField(gitDir, 'workflow');
export const writeVerifyReceipt = (gitDir, val) => patchChangeState(gitDir, { verify: val });
export const writeIncrementalVerifyReceipt = (gitDir, val) => patchChangeState(gitDir, { verifyIncremental: val });
export const writeRiskState = (gitDir, val) => patchChangeState(gitDir, { risk: val });
export const writeChangeWorkflow = (gitDir, val) => patchChangeState(gitDir, { workflow: val == null ? null : { ...val, updatedAt: val.updatedAt || new Date().toISOString() } });
