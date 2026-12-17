// Shared CLI argument parsing, output formatting, and entrypoint guard.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function argValue(args, name) {
  const i = args.indexOf(`--${name}`);
  return i < 0 ? null : args[i + 1];
}

export function positionalArgs(args, valueFlags = []) {
  const skip = new Set(valueFlags.map((n) => (n.startsWith('--') ? n : `--${n}`)));
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    if (skip.has(args[i])) { i += 1; continue; }
    if (!args[i].startsWith('--')) out.push(args[i]);
  }
  return out;
}

export function parseOptions(args, schema) {
  const positional = [];
  const options = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg.startsWith('-')) { positional.push(arg); continue; }
    const m = arg.match(/^--([^=]+)(?:=(.*))?$/);
    const name = m?.[1];
    const type = Object.hasOwn(schema, name) ? schema[name] : undefined;
    if (!m || !type) throw new Error(`unknown option: ${arg}`);
    if (type === 'boolean') {
      if (m[2] !== undefined) throw new Error(`--${name} takes no value`);
      options[name] = true;
      continue;
    }
    const val = m[2] === undefined ? args[++i] : m[2];
    if (!val || val.startsWith('--')) throw new Error(`--${name} needs a value`);
    if (type === 'repeat') (options[name] ??= []).push(val);
    else {
      if (options[name] !== undefined) throw new Error(`duplicate option: --${name}`);
      options[name] = val;
    }
  }
  return { positional, options };
}

export const planOptions = { json: 'boolean', 'worker-cap': 'value', 'idle-minutes': 'value', 'other-change': 'repeat', 'allow-attempt-over': 'repeat' };
const realPath = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
export const isMain = (metaUrl) => Boolean(process.argv[1]) && realPath(fileURLToPath(metaUrl)) === realPath(process.argv[1]);
export const emitOut = (json, payload, renderText) => (json ? console.log(JSON.stringify(payload, null, 2)) : renderText());
export function parseTimeout(raw, fallback = '600000', max = 2147483647) {
  const s = String(raw ?? fallback);
  const n = Number(s);
  if (!/^\d+$/.test(s) || !Number.isSafeInteger(n) || n < 1 || n > max) return null;
  return n;
}
