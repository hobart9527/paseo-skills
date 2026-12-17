#!/usr/bin/env node
// Read-only check: Paseo agent profiles vs SKILL.md `## Roles` table & family heterogeneity.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from './lib/cli.mjs';
import { ROLE_PROFILE_IDS, AUTHOR_ROLES, IMPLEMENTER_ROLES, profileIdOf } from './lib/roles.mjs';
import { loadProfiles } from './lib/paseo.mjs';

export { ROLE_PROFILE_IDS, profileIdOf };

const FALSE_READONLY = /纯只读|只读无写权限/;
const AUTHOR_BRIEF = 'templates/author.md';
const FAMILY_ALIASES = [
  [/^(?:gpt|codex|openai|o[134])(?:$|[-_.])/, 'openai'],
  [/^(?:cc|claude|sonnet|opus|haiku|anthropic)(?:$|[-_.])/, 'anthropic'],
  [/gemini|^google$/, 'google'], [/^(?:flash|deepseek)(?:$|[-_.])/, 'deepseek'],
  [/glm|^zhipu$/, 'zhipu'], [/kimi|moonshot/, 'moonshot'], [/qwen|^alibaba$/, 'qwen'], [/meta|llama/, 'meta'],
];

export const rolesOf = (skillText) => [...(skillText.split(/^## Roles\s*$/m)[1]?.split(/^## /m)[0] ?? '').matchAll(/^\|[^|\n]*`([a-z]+)`[^|\n]*\|/gm)].map((m) => m[1]);
export const field = (notes, key) => new RegExp(`^\\s*${key}\\s*[:：]\\s*(.+?)\\s*$`, 'im').exec(notes ?? '')?.[1] ?? null;
export const normalizeFamily = (raw) => {
  const key = String(raw ?? '').trim().toLowerCase();
  return key ? (FAMILY_ALIASES.find(([p]) => p.test(key))?.[1] ?? key) : null;
};
export function inferFamily(profile) {
  const explicit = field(profile?.notes, 'family');
  if (explicit) return normalizeFamily(explicit);
  const tail = String(profile?.model ?? '').trim().toLowerCase().split('/').pop() || '';
  return FAMILY_ALIASES.find(([p]) => p.test(tail))?.[1] ?? (String(profile?.provider ?? '').trim().toLowerCase() === 'antigravity' ? 'google' : null);
}

export function check(roles, profiles, root = null) {
  const [findings, advisories, byRole] = [[], [], new Map()];
  for (const role of roles) {
    const p = profiles.find((x) => x?.id === profileIdOf(role));
    if (!p) { findings.push(`MISSING_PROFILE ${role} (${profileIdOf(role)})`); continue; }
    byRole.set(role, p);
    if (FALSE_READONLY.test(p.notes ?? '')) findings.push(`FALSE_READONLY ${role}`);
    const brief = field(p.notes, 'brief');
    if (brief && brief !== 'none') {
      const parts = brief.split(';').map((x) => x.trim().replace(/^Tier\s+\d+\s+/, '')).filter(Boolean);
      if (root) for (const part of parts) if (!fs.existsSync(path.resolve(root, part))) findings.push(`MISSING_BRIEF ${role} ${part}`);
      if (!AUTHOR_ROLES.includes(role) && parts.some((x) => x.endsWith(AUTHOR_BRIEF))) {
        advisories.push(`ADVISORY_BRIEF_OUT_OF_SCOPE ${role}: brief ${AUTHOR_BRIEF} belongs to ${AUTHOR_ROLES.join('/')}, and ${role} does not write the contract; point it at a brief matching its use: boundary`);
      }
    }
  }
  const fam = (r) => inferFamily(byRole.get(r));
  const clash = (a, b) => fam(a) && fam(a) === fam(b) && advisories.push(`ADVISORY_FAMILY_CLASH ${a} ${b} (${fam(a)})`);
  for (const w of IMPLEMENTER_ROLES) clash('anchasi', w);
  clash('ceshi', 'gongbu');
  if (roles.includes('neon') && fam('chanpin') && fam('chanpin') === fam('neon')) {
    advisories.push(`ADVISORY_FAMILY_PAIR chanpin neon (${fam('chanpin')}): if chanpin drafts Proposal content, neon must not review its R0`);
  }
  return { findings, advisories };
}

export function runProfilesCheck(args = process.argv.slice(2), { quiet = false } = {}) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const json = args.includes('--json');
  const opts = {};
  let roles;
  let profiles;
  try {
    for (let i = 0; i < args.length;) {
      if (args[i] === '--json') { i += 1; continue; }
      if (!['--skill', '--config', '--root'].includes(args[i]) || Object.hasOwn(opts, args[i]) || !args[i + 1] || args[i + 1].startsWith('--')) {
        throw new Error('expected unique --skill/--config flags with file paths');
      }
      opts[args[i]] = args[i + 1];
      i += 2;
    }
    const skillFile = opts['--skill'] || path.join(here, 'SKILL.md');
    roles = rolesOf(fs.readFileSync(skillFile, 'utf8'));
    profiles = loadProfiles({ configPath: opts['--config'] || path.join(os.homedir(), '.paseo', 'config.json'), strict: true });
    if (!roles.length) throw new Error(`no roles parsed from ${skillFile}`);
  } catch (err) {
    const msg = `Usage: profiles-check.mjs [--skill SKILL.md] [--config ~/.paseo/config.json] [--root repo]\n${err.message}`;
    if (!quiet) console.error(msg);
    return { status: 2, stderr: msg };
  }
  const { findings, advisories } = check(roles, profiles, opts['--root'] || path.resolve(here, '..', '..'));
  const data = { roles, findings, advisories, ok: findings.length === 0 };
  if (!quiet) {
    if (json) console.log(JSON.stringify(data));
    else {
      for (const item of advisories) console.log(`ADVISE ${item}`);
      console.log(findings.length ? findings.join('\n') : `profiles ok (${roles.length} roles)`);
    }
  }
  return { status: findings.length ? 1 : 0, data };
}

if (isMain(import.meta.url)) process.exit(runProfilesCheck().status);
