// Verify command safety & provability prover shared by Tier 2 and Tier 3 gates (F-1..F-7).
import fs from 'node:fs';
import path from 'node:path';
import { FIXTURE_DIR, isTestPath } from './paths.mjs';
import { FULL_SUITE_LEG, legPaths, verifyLegs } from './tasks.mjs';

export const verifyTestPath = (p) => isTestPath(p) && !FIXTURE_DIR.test(p);
export const testScript = (cmd) => /^(?:(?:bash|sh)\s+)?(?:\.\/)?(?:[\w.-]+\/)*test(?:[._-][\w.-]+)?\.(?:sh|bash)(?:\s|$)/i.test(cmd)
  && !FIXTURE_DIR.test(cmd.replace(/^(?:bash|sh)\s+/, '').split(/\s/)[0]);

export function fixtureOnlyLeg(leg) {
  const tokens = leg.command.split(/\s+/);
  const targets = tokens.flatMap((tok, i) => {
    const prev = tokens[i - 1] ?? '';
    return /^-/.test(prev) && !/=/.test(prev) && prev !== '--' && prev !== '--test' ? [] : legPaths(tok);
  });
  return targets.length > 0 && targets.every((p) => FIXTURE_DIR.test(p));
}

export const legProves = (leg) => (FULL_SUITE_LEG.test(leg.command) && !fixtureOnlyLeg(leg)) || testScript(leg.command) || leg.paths.some(verifyTestPath);

export function acceptanceLegProves(leg) {
  if (leg.broad || legProves(leg)) return true;
  const cmd = leg.command.replace(/^\s*(?:[A-Za-z_]\w*=\S*\s+)+/, '');
  return /^(?:npm|pnpm|yarn|bun)\s+(?:--?[a-z-]+(?:=\S+)?\s+)*[A-Za-z]/.test(cmd)
    || /^(?:npx\s+)?(?:tsc|eslint|biome|swc|babel)\b/.test(cmd)
    || /^(?:make|cargo|go|dotnet|mvn|gradle)\s+(?:build|check|test|lint|vet)\b/.test(cmd);
}

export const maskQuotes = (text) => text.replace(/'[^']*'|"[^"]*"/g, (s) => `${s[0]}${'x'.repeat(Math.max(0, s.length - 2))}${s[0]}`);

export function maskShell(text) {
  let [out, q] = ['', null];
  for (const ch of text) {
    if (q === "'") { if (ch === "'") q = null; out += ch === "'" || ch === '\n' ? ch : 'x'; }
    else if (q === '"') {
      if (ch === '`' || ch === '\\' || ch === '$' || (out.endsWith('$') && (ch === '(' || ch === '{'))) out += ch;
      else if (ch === '"') { q = null; out += ch; }
      else out += ch === '\n' ? ch : 'x';
    } else if (ch === "'" || ch === '"') { q = ch; out += ch; }
    else out += ch;
  }
  return out;
}

const SIMPLE_PARAM = /\$\{?[A-Za-z_]\w*\}?/g;
const CONTROL_WORD = /(?:^|[\s;&|])(?:for|while|until|select|if|then|elif|else|fi|case|esac|do|done|function|coproc|time)\b/;
const EXIT_NONZERO = /\|\|\s*exit(?:\s+(?:[1-9]|[1-9]\d|1\d\d|2[0-4]\d|25[0-5]))?\s*$/;
const ITERATION_VAR = /^\$\{?([A-Za-z_]\w*)\}?$/;
const INLINE_CODE = /^(?:node|bun|deno|python[0-9.]*|ruby|perl|php)\b.*(?:^|\s)(?:-e|--eval|--print|-p)(?:\s|=|$)/;
const ANY_ARGS = new Set(['tsc', 'eslint', 'swc', 'babel', 'jest', 'mocha', 'phpunit', 'rspec', 'php', 'pytest']);
const RUN_SCRIPT = '(?:(?:[A-Za-z0-9._-]+:)*(?:test|build|lint|check|typecheck|type-check|verify|spec)(?:[:_-][A-Za-z0-9._-]+)*)';
const ANY_ARG_RE = /^(?:-\S+\s+)*\S/;
const YARN_LIKE = new RegExp(`^(?:(?:-\\S+)\\s+)*(?:test|(?:run\\s+)?${RUN_SCRIPT})(?:\\s|$)`);
const PNPM_LIKE = new RegExp(`^(?:(?:-\\S+)\\s+)*(?:test|t|(?:run\\s+)?${RUN_SCRIPT})(?:\\s|$)`);
const PYTEST_M = /^(?:(?:-\S+)\s+)*-m\s+pytest(?:\s|$)/;
const PYTEST_RUN = /^(?:(?:-\S+)\s+)*(?:run\s+)?pytest(?:\s|$)/;
const NPX_LIKE = /^(?:(?:-\S+)\s+)*(?:tsc|eslint|biome|swc|babel|jest|vitest|mocha|playwright|cypress|tsx|ts-node)(?:\s|$)/;
const BARE_TEST = /^(?:(?:-\S+)\s+)*test(?:\s|$)/;
const RUNS_TESTS = {
  node: /^(?:-\S+\s+)*--test(?:\s|$)/,
  npm: new RegExp(`^(?:(?:-\\S+)\\s+)*(?:test|t|run(?:-script)?\\s+${RUN_SCRIPT})(?:\\s|$)`),
  pnpm: PNPM_LIKE, yarn: YARN_LIKE, bun: YARN_LIKE,
  deno: BARE_TEST, go: BARE_TEST, dotnet: BARE_TEST, swift: BARE_TEST, xcodebuild: BARE_TEST,
  cargo: /^(?:(?:-\S+)\s+)*(?:test|nextest)(?:\s|$)/,
  make: /^(?:(?:-\S+|\S+=\S*)\s+)*(?:test|check|lint)(?:\s|$)/,
  pytest: ANY_ARG_RE, tsc: ANY_ARG_RE, eslint: ANY_ARG_RE, swc: ANY_ARG_RE, babel: ANY_ARG_RE,
  jest: ANY_ARG_RE, mocha: ANY_ARG_RE, phpunit: ANY_ARG_RE, rspec: ANY_ARG_RE, php: ANY_ARG_RE,
  python: PYTEST_M, python3: PYTEST_M, uv: PYTEST_RUN, poetry: PYTEST_RUN,
  mvn: /^(?:(?:-\S+)\s+)*(?:test|verify)(?:\s|$)/,
  gradle: /^(?:(?:-\S+)\s+)*(?:test|check)(?:\s|$)/,
  biome: /^(?:(?:-\S+)\s+)*(?:check|ci)(?:\s|$)/,
  vitest: /^(?:(?:-\S+)\s+)*(?:run)?(?:\s|$)/,
  playwright: BARE_TEST, cypress: /^(?:(?:-\S+)\s+)*run(?:\s|$)/,
  npx: NPX_LIKE, bunx: NPX_LIKE,
};

export const isManualVerify = (text) => /^\s*`?\s*(?:!|manual|手工|自然语言)/i.test(String(text || ''));

export function unprovableVerifyReason(text, loopList = null, rootCommand = text) {
  if (/\n/.test(text.trim())) return 'a newline starts another command, so the row\'s status is not the first command\'s status; put the checks in one `&&` chain or in a `test*` script';
  const masked = maskQuotes(text);
  const shell = maskShell(text).replace(SIMPLE_PARAM, (m) => 'x'.repeat(m.length));
  if (/(?:^|[\s=])(?:[\w.-]*\/)*(?:bash|sh|dash|zsh|ksh|fish)(?:-[\d.]*)?\s+-[a-z]*c\s/.test(masked)) return 'a `bash -c`/`sh -c` body runs in a new shell, so the gate cannot prove its exit status';
  if (/(?:^|[\s;&|(){}])(?:eval|source|command\s+eval|builtin\s+eval)(?:\s|$)|(?:^|[\s;|&])\.\s+\S/.test(masked)) return '`eval`/`source` re-interpret their argument as shell code, so a quoted body is not an argument; run the check in its own `test*` script';
  if (/[`\\]|\$\(/.test(shell)) return 'a command substitution or an escaped character means a leg of this row is not the command the shell actually runs; run the check in its own `test*` script';

  const loopSpans = [...masked.matchAll(/for\s+[A-Za-z_]\w*\s+in\s+[^;]+;\s*do[\s\S]*?\bdone\b/gi)];
  const inLoop = (i) => loopSpans.some((m) => i >= m.index && i < m.index + m[0].length);
  const cuts = [];
  for (let i = masked.indexOf('&&'); i !== -1; i = masked.indexOf('&&', i + 2)) if (!inLoop(i)) cuts.push(i);
  if (cuts.length) {
    let last = 0;
    for (const cut of [...cuts, text.length]) {
      const r = unprovableVerifyReason(text.slice(last, cut).trim(), loopList, rootCommand);
      if (r) return r;
      last = cut + 2;
    }
    return null;
  }

  const loop = /^for\s+([A-Za-z_]\w*)\s+in\s+([^;]+);\s*do\s+([\s\S]+?);?\s*done$/i.exec(text);
  if (loop) {
    const list = loop[2].trim();
    if (/[$`'"();&|<>\\]/.test(maskShell(list))) return 'a loop list with a substitution, quote or redirection is expanded by the shell and can leave the loop with zero iterations and status 0';
    const bodyReason = unprovableVerifyReason(loop[3], list.split(/\s+/), rootCommand);
    return bodyReason || (EXIT_NONZERO.test(maskQuotes(loop[3]).trim()) ? null : 'a `for` loop without a trailing `|| exit <1-255>` continues after a failed iteration and can finish with status 0');
  }

  let [headMasked, head, headShell] = [masked.trim(), text.trim(), shell.trim()];
  if (/\|\|/.test(headMasked)) {
    const tail = EXIT_NONZERO.exec(headMasked);
    if (!tail || /\|\|/.test(headMasked.slice(0, tail.index))) return '`||` hides which leg is the check unless it is a single trailing `|| exit <1-255>`';
    const cutAt = headMasked.length - tail[0].length;
    [headMasked, headShell, head] = [headMasked.slice(0, cutAt), headShell.slice(0, cutAt), head.slice(0, cutAt)];
  }
  if (/[;|&!`\\]|[(){}]|\$\(/.test(headShell) || CONTROL_WORD.test(headMasked)) {
    return 'only one command or commands joined by `&&` can have a provable exit status; `;`, `|`, `!`, a loop, a condition, a subshell or a nested shell can exit 0 after a leg failed';
  }
  const legs = verifyLegs(head.replace(/'[^']*'|"[^"]*"/g, (s) => s.replace(/\|/g, ' ')));
  const wordsOf = (leg) => leg.command.replace(/^\s*(?:[A-Za-z_]\w*=\S*\s+)+/, '').trim().replace(/^(?:[\w.-]*\/)+([\w.-]+)/, '$1').split(/\s+/).filter((w) => w && !/^[A-Za-z_]\w*=/.test(w));
  const testInvocation = (leg) => {
    const words = wordsOf(leg);
    const prog = words[0] ?? '';
    if (INLINE_CODE.test(leg.command)) return false;
    if (loopList && /^\$/.test((words.at(-1) ?? '').replace(/^['"]|['"]$/g, ''))) return true;
    if (Object.hasOwn(RUNS_TESTS, prog)) {
      if (ANY_ARGS.has(prog)) return words.length > 1;
      if ((prog === 'node' || prog === 'bun' || prog === 'deno') && words.length === 2 && verifyTestPath(words[1].replace(/^['"]|['"]$/g, ''))) return true;
      const args = [];
      for (let i = 1; i < words.length; i += 1) {
        if (/^(?:--prefix|-C|--dir|--cwd|--project|-p|-c|--config|--reporter|--filter)$/.test(words[i])) { i += 1; continue; }
        args.push(words[i]);
      }
      return RUNS_TESTS[prog].test(args.join(' '));
    }
    return testScript(leg.command);
  };
  const entryOk = (leg) => {
    if (testInvocation(leg)) return true;
    const words = wordsOf(leg);
    if (!/^(?:[\w.-]*\/)*(?:bash|sh)$/.test(words[0] ?? '') || words.length !== 2 || !words[1] || words[1].startsWith('-')) return false;
    const p = words[1].replace(/^['"]|['"]$/g, '');
    return testScript(`bash ${p}`) || verifyTestPath(p);
  };
  const provesLeg = (leg) => acceptanceLegProves(leg) || testInvocation(leg)
    || (Boolean(loopList) && Boolean(ITERATION_VAR.exec((leg.command.split(/\s+/).reverse().find((t) => !t.startsWith('-')) ?? '').replace(/['"]/g, '')))
      && loopList.some((item) => { const p = item.replace(/^['"]|['"]$/g, ''); return verifyTestPath(p) || testScript(`bash ${p}`) || legPaths(p).some(verifyTestPath); }));
  return legs.length > 0 && legs.every((leg) => entryOk(leg) && provesLeg(leg))
    ? null
    : `${JSON.stringify(rootCommand)} proves nothing — run a real entry point or test command whose exit status can fail`;
}

export function proveVerifyCommand(raw) {
  const command = String(raw || '').replace(/^`+|`+$/g, '').trim();
  if (!command) return { ok: false, command: '', reason: 'Verify command is empty' };
  if (isManualVerify(command)) return { ok: false, command, reason: 'manual/placeholder Verify command cannot be proven; supply an executable test or check command' };
  const reason = unprovableVerifyReason(command);
  return reason ? { ok: false, command, reason } : { ok: true, command, reason: null };
}

function readOpenspecYamlScalar(repoRoot, key) {
  if (!repoRoot) return null;
  let raw;
  try { raw = fs.readFileSync(path.join(repoRoot, 'openspec', 'config.yaml'), 'utf8'); } catch { return null; }
  const m = raw.match(new RegExp(`^\\s*${key}\\s*:\\s*(?:"([^"\\n]*)"|'([^'\\n]*)'|([^#\\n]*?))\\s*(?:#.*)?$`, 'm'));
  const val = m ? String(m[1] ?? m[2] ?? m[3] ?? '').trim() : '';
  return !val || /^(?:null|~|false|off|none)$/i.test(val) ? null : val;
}

export function readRepoStaticCheck(repoRoot) {
  const cmd = readOpenspecYamlScalar(repoRoot, 'static_check');
  if (!cmd) return null;
  const proved = proveVerifyCommand(cmd);
  return { command: proved.command || cmd, valid: proved.ok, reason: proved.reason };
}

export function readRepoAutoFixCmd(repoRoot) {
  const cmd = readOpenspecYamlScalar(repoRoot, 'auto_fix_cmd');
  return cmd && !/[\n;`|]|\$\(|(?:bash|sh)\s+-c|\beval\b/.test(cmd) ? { command: cmd } : null;
}

export function resolveTaskStaticCheck(taskVerify, { repoRoot = null, explicitCmd = undefined } = {}) {
  const cfg = explicitCmd !== undefined
    ? (() => { const p = proveVerifyCommand(explicitCmd); return p.command ? { command: p.command, valid: p.ok, reason: p.reason } : null; })()
    : readRepoStaticCheck(repoRoot);
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  return cfg && !norm(taskVerify).includes(norm(cfg.command)) ? cfg : null;
}
