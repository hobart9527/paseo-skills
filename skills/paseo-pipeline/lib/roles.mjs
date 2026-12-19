// Single authoritative role registry for Paseo micro-slice and review dispatch.
// Canonical data lives in plugin/server/roles.json so the daemon plugin and
// zero-dependency CLI hooks consume the exact same role table.
import fs from 'node:fs';

export const ROLES = JSON.parse(
  fs.readFileSync(new URL('../plugin/server/roles.json', import.meta.url), 'utf8'),
);

export const ROLE_NAMES = Object.keys(ROLES);
export const IMPLEMENTER_ROLES = ROLE_NAMES.filter((id) => ROLES[id].isImplementer);
export const WRITER_ROLES = new Set(ROLE_NAMES.filter((id) => ROLES[id].isWriter));
export const profileIdOf = (role) => `agent_profile_${role}`;

export function roleFallbackChain(roleName) {
  const key = String(roleName || '').trim().toLowerCase();
  return key ? [...new Set([key, ...(ROLES[key]?.fallbacks || [])])] : [];
}

const UI_SCOPE_RE = /\.(?:tsx|jsx|vue|svelte)$|(?:^|\/)(?:ui|components|pages|views|styles)(?:\/|$)/i;

export const WORKER_BUDGETS = Object.freeze({
  gongbu: Object.freeze({ softSteps: 60, hardSteps: 100, softTurns: 20 }),
  gaogong: Object.freeze({ softSteps: 50, hardSteps: 80, softTurns: 18 }),
  jiangzuo: Object.freeze({ softSteps: 50, hardSteps: 85, softTurns: 18 }),
  ceshi: Object.freeze({ softSteps: 45, hardSteps: 75, softTurns: 15 }),
});

export const workerBudgetForRole = (roleName) => WORKER_BUDGETS[String(roleName || '').trim().toLowerCase()] || WORKER_BUDGETS.gongbu;

// Default every slice to gongbu. Only UI-specific slices recommend jiangzuo;
// gaogong stays an explicit escalation after gongbu fails or for a genuinely
// unsliceable hard problem, never a static risk/estimate promotion.
export function recommendedWorkerRole(task = {}) {
  const scope = Array.isArray(task?.scope) ? task.scope : [];
  if (scope.length > 0 && scope.every((item) => UI_SCOPE_RE.test(String(item)))) return 'jiangzuo';
  return 'gongbu';
}
