#!/usr/bin/env node
// Stop hook: verifies primary-checkout edits (catching Bash writes), churn, and risk sentinel.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readStdinJson, sessionSnapFile, hasActiveChildSubscriptions, isInside, realOr } from '../lib/hook-core.mjs';

function cwdMatchesAgentWorkspace(hookCwd) {
  const agentCwd = String(process.env.PASEO_AGENT_CWD || '').trim();
  return !agentCwd || !hookCwd || isInside(realOr(agentCwd), realOr(hookCwd));
}

async function main() {
  const payload = await readStdinJson();
  if (!payload || payload.stop_hook_active || process.env.PIPELINE_TIER_GATE === 'off') return;
  if (cwdMatchesAgentWorkspace(payload.cwd) && hasActiveChildSubscriptions().active) return;
  if (typeof payload.session_id !== 'string' || !payload.session_id || !fs.existsSync(sessionSnapFile(payload.session_id))) return;
  const { assessStop } = await import('../lib/tier-gate.mjs');
  const verdict = assessStop({ cwd: payload.cwd ?? process.cwd(), sessionId: payload.session_id });
  if (verdict.verdict === 'block') fs.writeSync(1, `${JSON.stringify({ decision: 'block', reason: verdict.reason })}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  try { await main(); } catch (err) {
    const { logHookError } = await import('../lib/tier-gate.mjs');
    logHookError('tier-stop-hook', err);
  }
}
