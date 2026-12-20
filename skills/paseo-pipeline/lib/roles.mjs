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
