// Single authoritative role registry for Paseo micro-slice and review dispatch.
export const ROLES = {
  chanpin: { kind: 'control', fallbacks: ['gongbu'] },
  hanlin: { kind: 'author', fallbacks: ['gongbu', 'gaogong'] },
  anchasi: { kind: 'reviewer', fallbacks: ['hanlin', 'gaogong'] },
  ceshi: { kind: 'tester', isWriter: true, fallbacks: ['gongbu', 'jiangzuo'] },
  gongbu: { kind: 'writer', isWriter: true, isImplementer: true, fallbacks: ['gaogong'] },
  gaogong: { kind: 'writer', isWriter: true, isImplementer: true, fallbacks: ['gongbu'] },
  jiangzuo: { kind: 'writer', isWriter: true, isImplementer: true, fallbacks: ['gongbu'] },
  shangshu: { kind: 'control', fallbacks: ['gongbu'] },
};

export const ROLE_NAMES = Object.keys(ROLES);
export const IMPLEMENTER_ROLES = ROLE_NAMES.filter((id) => ROLES[id].isImplementer);
export const WRITER_ROLES = new Set(ROLE_NAMES.filter((id) => ROLES[id].isWriter));
export const profileIdOf = (role) => `agent_profile_${role}`;

export function roleFallbackChain(roleName) {
  const key = String(roleName || '').trim().toLowerCase();
  return key ? [...new Set([key, ...(ROLES[key]?.fallbacks || [])])] : [];
}

const UI_SCOPE_RE = /\.(?:tsx|jsx|vue|svelte)$|(?:^|\/)(?:ui|components|pages|views|styles)(?:\/|$)/i;
const HIGH_RISK_SURFACE_RE = /^(?:auth|concurrency|persistence|money|external-write)$/i;

export const WORKER_BUDGETS = Object.freeze({
  gongbu: Object.freeze({ softSteps: 60, hardSteps: 100, softTurns: 20 }),
  gaogong: Object.freeze({ softSteps: 50, hardSteps: 80, softTurns: 18 }),
  jiangzuo: Object.freeze({ softSteps: 50, hardSteps: 85, softTurns: 18 }),
  ceshi: Object.freeze({ softSteps: 45, hardSteps: 75, softTurns: 15 }),
});

export const workerBudgetForRole = (roleName) => WORKER_BUDGETS[String(roleName || '').trim().toLowerCase()] || WORKER_BUDGETS.gongbu;

export function recommendedWorkerRole(task = {}, extra = {}) {
  const scope = Array.isArray(task?.scope) ? task.scope : [];
  const rawRisks = [
    ...(Array.isArray(task?.riskSurface) ? task.riskSurface : []),
    ...(typeof extra['risk-surface'] === 'string' ? extra['risk-surface'].replace(/[\[\]]/g, '').split(/[,\s]+/) : (Array.isArray(extra['risk-surface']) ? extra['risk-surface'] : [])),
  ].map((item) => String(item).trim()).filter(Boolean);
  if (rawRisks.some((r) => HIGH_RISK_SURFACE_RE.test(r))) return 'gaogong';
  if (scope.length > 3) return 'gongbu';
  if (scope.some((item) => UI_SCOPE_RE.test(String(item)))) return 'jiangzuo';
  return task?.est === 'L' ? 'gaogong' : 'gongbu';
}
