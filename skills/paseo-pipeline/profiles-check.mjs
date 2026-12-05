#!/usr/bin/env node
// Read-only check: Paseo agent profiles vs SKILL.md `## Roles` table & family heterogeneity.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROLE_PROFILE_IDS, AUTHOR_ROLES, IMPLEMENTER_ROLES, profileIdOf } from './lib/roles.mjs';
import { loadProfiles } from './lib/paseo.mjs';

export { ROLE_PROFILE_IDS, profileIdOf };

const FALSE_READONLY = /纯只读|只读无写权限/;
const AUTHOR_BRIEF = 'templates/author.md';
const FAMILY_ALIASES = [
  [/^(?:gpt|codex|openai|o[134])(?:$|[-_.])/, 'openai'],
  [/^(?:cc|claude|sonnet|opus|haiku|anthropic)(?:$|[-_.])/, 'anthropic'],
  [/gemini|^google$/, 'google'],
  [/^(?:flash|deepseek)(?:$|[-_.])/, 'deepseek'],
  [/glm|^zhipu$/, 'zhipu'],
  [/kimi|moonshot/, 'moonshot'],
  [/qwen|^alibaba$/, 'qwen'],
  [/meta|llama/, 'meta'],
];

const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};

export function rolesOf(skillText) {
  const section = skillText.split(/^## Roles\s*$/m)[1]?.split(/^## /m)[0] ?? '';
  return [...section.matchAll(/^\|[^|\n]*`([a-z]+)`[^|\n]*\|/gm)].map((m) => m[1]);
}

export function field(notes, key) {
  return new RegExp(`^\\s*${key}\\s*[:：]\\s*(.+?)\\s*$`, 'im').exec(notes ?? '')?.[1] ?? null;
}

export function normalizeFamily(raw) {
  const key = String(raw ?? '').trim().toLowerCase();
  if (!key) return null;
  return FAMILY_ALIASES.find(([pattern]) => pattern.test(key))?.[1] ?? key;
}

export function inferFamily(profile) {
  const explicit = field(profile?.notes, 'family');
  if (explicit) return normalizeFamily(explicit);
  const modelTail = String(profile?.model ?? '').trim().toLowerCase().split('/').pop() || '';
  const hit = FAMILY_ALIASES.find(([pattern]) => pattern.test(modelTail))?.[1];
  if (hit) return hit;
  return String(profile?.provider ?? '').trim().toLowerCase() === 'antigravity' ? 'google' : null;
}

export function check(roles, profiles, root = null) {
  const findings = [];
  const advisories = [];
  const byRole = new Map();
  for (const role of roles) {
    const p = profiles.find((x) => x?.id === profileIdOf(role));
    if (!p) {
      findings.push(`MISSING_PROFILE ${role} (${profileIdOf(role)})`);
      continue;
    }
    byRole.set(role, p);
    if (FALSE_READONLY.test(p.notes ?? '')) findings.push(`FALSE_READONLY ${role}`);
    const brief = field(p.notes, 'brief');
    if (brief && brief !== 'none') {
      const parts = brief.split(';').map((x) => x.trim().replace(/^Tier\s+\d+\s+/, '')).filter(Boolean);
      if (root) for (const part of parts) if (!fs.existsSync(path.resolve(root, part))) findings.push(`MISSING_BRIEF ${role} ${part}`);
      if (!AUTHOR_ROLES.includes(role) && parts.some((p) => p.endsWith(AUTHOR_BRIEF))) {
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

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const json = process.argv.slice(2).includes('--json');
  let roles;
  let profiles;
  try {
    const args = process.argv.slice(2);
    const seen = new Set();
    for (let i = 0; i < args.length;) {
      if (args[i] === '--json') {
        i += 1;
        continue;
      }
      if (!['--skill', '--config', '--root'].includes(args[i]) || seen.has(args[i]) || !args[i + 1] || args[i + 1].startsWith('--')) {
        throw new Error('expected unique --skill/--config flags with file paths');
      }
      seen.add(args[i]);
      i += 2;
    }
    const skillFile = arg('--skill', path.join(here, 'SKILL.md'));
    roles = rolesOf(fs.readFileSync(skillFile, 'utf8'));
    profiles = loadProfiles({ configPath: arg('--config', path.join(os.homedir(), '.paseo', 'config.json')), strict: true });
    if (!roles.length) throw new Error(`no roles parsed from ${skillFile}`);
  } catch (err) {
    console.error(`Usage: profiles-check.mjs [--skill SKILL.md] [--config ~/.paseo/config.json] [--root repo]\n${err.message}`);
    process.exit(2);
  }
  const { findings, advisories } = check(roles, profiles, arg('--root', path.resolve(here, '..', '..')));
  if (json) {
    console.log(JSON.stringify({ roles, findings, advisories, ok: findings.length === 0 }));
    process.exit(findings.length ? 1 : 0);
  }
  for (const item of advisories) console.log(`ADVISE ${item}`);
  console.log(findings.length ? findings.join('\n') : `profiles ok (${roles.length} roles)`);
  process.exit(findings.length ? 1 : 0);
}
