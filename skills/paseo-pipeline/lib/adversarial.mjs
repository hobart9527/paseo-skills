// Fixed deterministic adversarial checklist per `Risk-surface` (aligned with RISK_CLASSES).
const CHECKLISTS = {
  persistence: ['state survives reload / process restart', 'concurrent writers do not lose or duplicate the last write', 'partial write (crash between steps) leaves recoverable state, not a torn record', 'missing or corrupt persisted state falls back to a defined default'],
  'public-api': ['caller sends an extra or renamed field; the documented response shape is unchanged', 'caller omits an optional field; defaults apply and the call still succeeds', 'caller sends a wrong type; the documented error is returned, not a stack trace', 'unknown endpoint/method returns the documented status code'],
  'error-handling': ['upstream throws; the caller receives the documented error and the process stays alive', 'upstream returns an empty result; the empty case is handled explicitly', 'upstream times out; the timeout is bounded and surfaced as the documented error', 'upstream returns malformed data; parsing failure is caught and classified'],
  concurrency: ['two in-flight requests: the documented policy (last-write-wins vs conflict) holds', 'a second request arrives before the first commits; no interleaved partial state', 'duplicate/retried request does not apply the effect twice', 'cancel or abort during an in-flight operation releases resources'],
  irreversible: ['re-running after a partial failure is idempotent or refuses with the documented error', 'failure between destructive steps does not leave resources half-deleted', 'the operation refuses to run without its required confirmation/guard'],
  security: ['an unauthenticated or under-privileged caller is rejected at the boundary', 'tenant/account isolation: one caller cannot read or mutate another tenant\'s data', 'untrusted input is not interpolated into a command, query or path', 'errors and logs do not leak secrets or full internal paths'],
  performance: ['the large/boundary input completes within the documented budget', 'a slow upstream does not block unrelated requests', 'repeated calls do not grow memory or open handles without bound'],
  migration: ['old-format data is read correctly and upgraded once', 'rollback after a partial migration leaves the previous format usable', 'mixed old/new versions during rollout do not corrupt records'],
  idempotency: ['the same request submitted twice has the same effect as once', 'a retry after a lost response returns the original result, not a duplicate'],
  none: [],
};

const ALIASES = {
  'public api': 'public-api', publicapi: 'public-api',
  'error handling': 'error-handling', errorhandling: 'error-handling',
  'data-integrity': 'persistence', 'data integrity': 'persistence', state: 'persistence',
  idempotent: 'idempotency', migrations: 'migration', security: 'security', perf: 'performance',
  auth: 'security', money: 'irreversible', 'external-write': 'irreversible',
};

export function checklistForSurfaces(raw) {
  const checklist = [];
  for (const surface of String(raw || '').split(/[,\n]/).map((i) => i.replace(/^\[|\]$/g, '').trim()).filter((i) => i && i.toLowerCase() !== 'none')) {
    const key = surface.toLowerCase();
    const canonical = ALIASES[key] || key;
    const items = Object.hasOwn(CHECKLISTS, canonical)
      ? CHECKLISTS[canonical]
      : [`unmapped risk surface "${surface}": derive one adversarial case from the task Scenarios and a second from its Verify boundary`];
    for (const item of items) if (!checklist.includes(item)) checklist.push(item);
  }
  return checklist;
}
