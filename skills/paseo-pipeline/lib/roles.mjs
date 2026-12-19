// Single authoritative role registry for Paseo Pipeline and Tier 2 gates.
export const ROLES = {
  chanpin: { kind: 'control', brief: 'skills/paseo-pipeline/templates/recon.md', stageTitles: ['FULL', 'RECON'], fallbacks: ['gongbu'] },
  hanlin: { kind: 'author', brief: 'skills/paseo-pipeline/templates/author.md', stageTitles: ['FULL', 'REVISE', 'R0', 'FINAL'], canSignR0: true, fallbacks: ['gongbu', 'gaogong'] },
  neon: { kind: 'reviewer', legacy: true, profileId: 'agent_profile_mvvzv70y_bweu1x85oc9', brief: 'skills/paseo-pipeline/templates/reviewer.md', stageTitles: ['R0', 'FINAL'], canSignR0: true, fallbacks: ['anchasi', 'hanlin'] },
  anchasi: { kind: 'reviewer', brief: 'Tier 3 skills/paseo-pipeline/templates/reviewer.md; Tier 2 docs/tier2-reviewer-brief.md', stageTitles: ['FINAL', 'R0'], canSignR0: true, fallbacks: ['hanlin', 'gaogong'] },
  ceshi: { kind: 'tester', brief: 'skills/paseo-pipeline/templates/tester.md', isWriter: true, fallbacks: ['gongbu', 'jiangzuo'] },
  gongbu: { kind: 'writer', brief: 'skills/paseo-pipeline/templates/worker.md', isWriter: true, isImplementer: true, stageTitles: ['FULL'], fallbacks: ['gaogong'] },
  gaogong: { kind: 'writer', brief: 'skills/paseo-pipeline/templates/worker.md', isWriter: true, isImplementer: true, stageTitles: ['FULL'], fallbacks: ['gongbu'] },
  jiangzuo: { kind: 'writer', brief: 'skills/paseo-pipeline/templates/worker.md', isWriter: true, isImplementer: true, stageTitles: ['FULL'], fallbacks: ['gongbu'] },
  shangshu: { kind: 'control', brief: 'skills/paseo-pipeline/SKILL.md', stageTitles: ['FULL'], fallbacks: ['gongbu'] },
};

export const ROLE_NAMES = Object.keys(ROLES);
export const ROLE_PROFILE_IDS = Object.fromEntries(Object.entries(ROLES).filter(([, m]) => m.profileId).map(([id, m]) => [id, m.profileId]));
export const AUTHOR_ROLES = ROLE_NAMES.filter((id) => ROLES[id].kind === 'author');
export const IMPLEMENTER_ROLES = ROLE_NAMES.filter((id) => ROLES[id].isImplementer);
export const WRITER_ROLES = new Set(ROLE_NAMES.filter((id) => ROLES[id].isWriter));
export const R0_ROLES = ROLE_NAMES.filter((id) => ROLES[id].canSignR0);
export const NON_WORKER_STAGE_ROLES = ROLE_NAMES.filter((id) => !ROLES[id].legacy && Array.isArray(ROLES[id].stageTitles));
export const RECOGNIZED_NON_WORKER_STAGE_ROLES = ROLE_NAMES.filter((id) => Array.isArray(ROLES[id].stageTitles));
export const AUTHORING_COMMIT_ROLES = new Set([...WRITER_ROLES, ...AUTHOR_ROLES]);
export const profileIdOf = (role) => ROLE_PROFILE_IDS[role] ?? `agent_profile_${role}`;
export function roleFallbackChain(roleName) {
  const key = String(roleName || '').trim().toLowerCase();
  if (!key) return [];
  return [...new Set([key, ...(ROLES[key]?.fallbacks || [])])];
}

const UI_SCOPE_RE = /\.(?:tsx|jsx|vue|svelte)$|(?:^|\/)(?:ui|components|pages|views|styles)(?:\/|$)/i;
const HIGH_RISK_SURFACE_RE = /^(?:auth|concurrency|persistence|money|external-write)$/i;
const BROAD_SCOPE_THRESHOLD = 3;

export const WORKER_BUDGETS = Object.freeze({
  gongbu: Object.freeze({ softSteps: 60, hardSteps: 100, softTurns: 20 }),
  gaogong: Object.freeze({ softSteps: 50, hardSteps: 80, softTurns: 18 }),
  jiangzuo: Object.freeze({ softSteps: 50, hardSteps: 85, softTurns: 18 }),
  ceshi: Object.freeze({ softSteps: 45, hardSteps: 75, softTurns: 15 }),
});

export function workerBudgetForRole(roleName) {
  const key = String(roleName || '').trim().toLowerCase();
  return WORKER_BUDGETS[key] || WORKER_BUDGETS.gongbu;
}

export function recommendedWorkerRole(task, extra = {}) {
  const scope = Array.isArray(task?.scope) ? task.scope : [];
  const rawRisks = [
    ...(Array.isArray(task?.riskSurface) ? task.riskSurface : []),
    ...(typeof extra['risk-surface'] === 'string'
      ? extra['risk-surface'].replace(/[\[\]]/g, '').split(/[,\s]+/)
      : (Array.isArray(extra['risk-surface']) ? extra['risk-surface'] : [])),
  ].map((item) => String(item).trim()).filter(Boolean);
  const hasHighRisk = rawRisks.some((r) => HIGH_RISK_SURFACE_RE.test(r));
  const isBroadScope = scope.length > BROAD_SCOPE_THRESHOLD;
  if (hasHighRisk) return 'gaogong';
  if (isBroadScope) return 'gongbu';
  if (scope.some((item) => UI_SCOPE_RE.test(String(item)))) return 'jiangzuo';
  return task?.est === 'L' ? 'gaogong' : 'gongbu';
}
