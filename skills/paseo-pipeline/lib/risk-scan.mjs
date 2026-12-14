// Deterministic diff scanner for Tier 1/2/3 delivery gates.
import fs from 'node:fs';
import path from 'node:path';
import { runGit, repoTopLevel, resolveCommit, parseNameStatusZ } from './git.mjs';
import { DEFAULT_LIMIT, EXEMPT, UNCOUNTED, FIXTURE_DIR, isTestPath, scopeKey } from './paths.mjs';
import { loadHarnessConfig, matchHarnessRiskPaths } from './harness-config.mjs';

export const RISK_CLASSES = ['auth', 'concurrency', 'persistence', 'money', 'external-write'];
export { parseNameStatusZ };
export const isTestFile = isTestPath;

const HARD_PATH_RULES = [
  { riskClass: 'auth', pattern: /(?:^|\/)(?:auth|authn|authz|session|oauth|jwt|rbac|acl|permission|permissions|security|crypto|credential|credentials|token|tokens)(?:[\/._-]|$)/i, reason: 'path touches auth/security surface' },
  { riskClass: 'concurrency', pattern: /(?:^|\/)(?:lock|locks|mutex|semaphore|lease|leases|queue|queues|worker|workers|idempoten\w*|concurrent\w*|scheduler)(?:[\/._-]|$)/i, reason: 'path touches concurrency/idempotency surface' },
  { riskClass: 'persistence', pattern: /(?:^|\/)(?:migrations?|schema|prisma|drizzle)(?:[\/._-]|$)|\.(?:sql|prisma)$/i, reason: 'path touches schema/migration surface' },
  { riskClass: 'money', pattern: /(?:^|\/)(?:money|billing|tax|taxes|settlement|refund|refunds|ledger|payout|payouts|reconcil\w*)(?:[\/._-]|$)/i, reason: 'path touches core billing/settlement surface' },
  { riskClass: 'external-write', pattern: /(?:^|\/)(?:webhook|webhooks|mailer|smtp|sms|kingdee|external|gateway|notifier)(?:[\/._-]|$)/i, reason: 'path touches external-write integration surface' },
];

const LIGHT_PATH_RULES = [
  { riskClass: 'persistence', pattern: /(?:^|\/)(?:db|database|sqlite|postgres|mysql|redis|repositories)(?:[\/._-]|$)/i, reason: 'path-only persistence layer touch without write/DDL hunk' },
  { riskClass: 'money', pattern: /(?:^|\/)(?:pay|payment|payments|invoice|invoices|balance|pricing|price|fee|fees)(?:[\/._-]|$)/i, reason: 'path-only money/invoice domain touch without arithmetic/settlement hunk' },
];

const HUNK_RULES = [
  { riskClass: 'auth', pattern: /\b(?:jwt|oauth|rbac|acl|bearer|sessionId|checkPermission|hasPermission|authorize|authenticate|bcrypt|argon2|pbkdf2|hmac|timingSafeEqual|setCookie|httpOnly|sameSite|verifySignature|isAdmin)\b/i, reason: 'diff touches auth/security primitive' },
  { riskClass: 'concurrency', pattern: /\b(?:idempotency|idempotent|mutex|semaphore|acquireLock|releaseLock|for\s+update|isolationLevel|BEGIN\s+TRANSACTION|Promise\.race|Atomics\.|dedup\w*|leaseId|optimisticLock)\b/i, reason: 'diff touches concurrency/idempotency primitive' },
  { riskClass: 'persistence', pattern: /\b(?:CREATE\s+TABLE|ALTER\s+TABLE|DROP\s+TABLE|ADD\s+COLUMN|DROP\s+COLUMN|CREATE\s+(?:UNIQUE\s+)?INDEX|PRAGMA\s+|INSERT\s+INTO|DELETE\s+FROM|UPDATE\s+\w+\s+SET)\b/i, reason: 'diff touches database schema or persistence mutation' },
  { riskClass: 'money', pattern: /\b(?:currency|cents|amountCents|taxAmount|taxRate|netAmount|grossAmount|invoiceAmount|settlement|refund|payout|ledger|debit|credit|roundHalf)\b/i, reason: 'diff touches monetary calculation or settlement semantics' },
  { riskClass: 'external-write', pattern: /(?:fetch\s*\([^)]*method\s*:\s*['"](?:POST|PUT|PATCH|DELETE)['"]|\baxios\.(?:post|put|patch|delete)\b|\.sendMail\b|\b(?:dispatchExternal|pushToRemote)\b)/i, reason: 'diff performs external write or mutating HTTP call' },
];

const TEST_REMOVED_ASSERTION = /\b(?:assert|expect|should|rejects|throws|doesNotThrow|deepEqual|strictEqual|equal|match|toBe|toEqual|toThrow|toMatch)\b|\.(?:skip|todo|only)\b/;
const TEST_SKIP_ADDED = /\b(?:test|it|describe)\.(?:skip|todo|only)\b|@?(?:pytest\.mark\.(?:skip|xfail)|unittest\.skip)\b/;
const STRONG_ASSERTION = /\b(?:assert\.(?:equal|strictEqual|deepEqual|deepStrictEqual|match|throws|rejects|notEqual|doesNotMatch)|expect\s*\([^)]*\)\.(?:toBe|toEqual|toStrictEqual|toThrow|toMatch|toHaveBeenCalled|rejects)|should\.)/;
const WEAK_ASSERTION = /\b(?:assert(?:\.ok)?\s*\(|toBeTruthy|toBeDefined|not\.toThrow|doesNotThrow)\b/;
const DOC_OR_PROMPT_PATH = /(?:^|\/)(?:SKILL\.md|README\.md|CLAUDE\.md|task-routing\.md|(?:docs|templates)\/.*\.md)$/i;
const DOC_CAVEAT_TERM = /\b(?:never|must\s+not|shall\s+not|forbidden|prohibited|read-only|unverified|not\s+(?:independence|sandbox|self|verified|enforced)|do\s+not\s+(?:push|deploy|merge|skip|bypass|modify|edit|run))\b/gi;
const UI_ONLY_PATH = /(?:^|\/)(?:components|pages|views|styles)\/.*\.(?:tsx|jsx|css|scss|less)$/i;
const PASSIVE_DOMAIN_PATH = /(?:^|\/)(?:types?|dtos?|interfaces?|constants?|labels?|i18n|locales)\/.*\.(?:ts|tsx|js|mjs|d\.ts)$|\.(?:d\.ts|dto\.ts|types\.ts)$|(?:^|\/)(?:web|frontend|client|ui)\/src\/(?:hooks|utils|formatters)\/.*\.(?:ts|tsx|js|mjs)$/i;
const UI_PATH_RULE_SKIP = new Set(['money', 'persistence', 'external-write']);
const COMMENT_ONLY_LINE = /^\s*(?:\/\/|\/\*|\*(?:\/|\s|$)|#(?!!))/;
const NON_BEHAVIORAL_LINE = /^\s*(?:\/\/|\/\*|\*(?:\/|\s|$)|#(?!!)|import\s+(?:type\s+)?[\w*{]|import\s*['"]|export\s+(?:type|interface)\b|type\s+\w+\s*=|interface\s+\w+\s*[{<]|console\.(?:log|debug|info)\s*\(|logger\.(?:debug|info|trace)\s*\(|(?:readonly\s+)?[A-Za-z_]\w*\??\s*:\s*(?:string|number|boolean|unknown|any|void|never|null|undefined|Record<|Array<)[^=;{}]*;|\}$)/;
const SIMPLE_LOG_ARG = `(?:(?:'[^'\\\\;()]*'|"[^"\\\\;()]*"|\`[^\`\\\\;()$]*\`|[A-Za-z_][A-Za-z0-9_.]*|\\d+(?:\\.\\d+)?|true|false|null|undefined))`;
const SIMPLE_LOG_CALL = new RegExp(`^\\s*(?:console\\.(?:log|debug|info|warn)|logger\\.(?:debug|info|trace|warn))\\s*\\(\\s*(?:${SIMPLE_LOG_ARG}(?:\\s*,\\s*${SIMPLE_LOG_ARG})*)?\\s*\\)\\s*;?\\s*$`);
const PRESENTATION_PROP_LINE = /^\s*(?:label|title|message|placeholder|description|hint|tooltip|caption|className|aria-[a-z-]+)\s*[:=]\s*(?:'[^'\\;]*'|"[^"\\;]*"|`[^`\\;$]*`)\s*[,;]?\s*$/i;
const STRICT_NON_BEHAVIORAL_WHOLE_LINE = /^\s*(?:\/\/.*|\/\*.*\*\/|\*(?:\/|\s.*)?|#(?!!).*|import\s+(?:type\s+)?[\w*{},\s]+\s+from\s+['"][^'"]+['"]\s*;?|import\s+['"][^'"]+['"]\s*;?|export\s+(?:type|interface)\s+[A-Za-z_]\w*[^;]*;?|(?:readonly\s+)?[A-Za-z_]\w*\??\s*:\s*(?:string|number|boolean|unknown|any|void|never|null|undefined|Record<[^=;{}]*>|Array<[^=;{}]*>)\s*;|\}\s*;?)\s*$/;
const MONOLITH_PATH_DOWNGRADE_CLASSES = new Set(['money', 'persistence']);

function allChangedLinesNonBehavioral(changedLines) {
  const nonEmpty = changedLines.filter((l) => l.trim().length > 0);
  return nonEmpty.length > 0 && nonEmpty.every((l) => NON_BEHAVIORAL_LINE.test(l));
}

function isSmallPresentationOnlyDiff(changedLines) {
  const nonEmpty = changedLines.filter((l) => l.trim().length > 0);
  return nonEmpty.length > 0 && nonEmpty.length <= 20
    && nonEmpty.every((l) => STRICT_NON_BEHAVIORAL_WHOLE_LINE.test(l) || SIMPLE_LOG_CALL.test(l) || PRESENTATION_PROP_LINE.test(l));
}

const normalizeAssertionLine = (line) => line.replace(/;+\s*$/, '').replace(/['"`]/g, "'")
  .replace(/\s+/g, ' ').replace(/\s*([(),[\]{}:;=])\s*/g, '$1').trim();

export function parseUnifiedDiff(diffText) {
  const byFile = new Map();
  let current = null;
  let fromPath = null;
  let inHunk = false;
  const ensure = (rel) => byFile.get(rel) || byFile.set(rel, { added: [], removed: [] }).get(rel);
  for (const line of String(diffText || '').split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      current = null;
      fromPath = null;
      inHunk = false;
    }
    else if (line.startsWith('--- ')) {
      const src = line.slice(4).trim();
      fromPath = src === '/dev/null' ? null : (src.startsWith('a/') ? src.slice(2) : src);
      if (fromPath && !current) current = ensure(fromPath);
    } else if (line.startsWith('+++ ')) {
      const target = line.slice(4).trim();
      const rel = target === '/dev/null' ? fromPath : (target.startsWith('b/') ? target.slice(2) : target);
      current = rel ? ensure(rel) : null;
      inHunk = false;
    } else if (line.startsWith('@@ ')) inHunk = true;
    else if (inHunk && current) {
      if (line.startsWith('+')) current.added.push(line.slice(1));
      else if (line.startsWith('-')) current.removed.push(line.slice(1));
    }
  }
  return byFile;
}

export function scanChanges({ entries = [], diffText = '', untrackedContents = new Map(), harnessConfig = null } = {}) {
  const hunks = parseUnifiedDiff(diffText);
  const hits = [];
  const advisoryHits = [];
  const testMutations = [];
  const caveatRemovals = [];
  const sourceFiles = [];
  const untrackedFiles = new Set();
  const seenHits = new Set();
  const seenHardFileClass = new Set();
  const seenAdvisories = new Set();

  const record = (list, seen, obj, key) => {
    if (seen.has(key)) return;
    seen.add(key);
    list.push(obj);
  };
  const recordHit = (riskClass, file, reason, untracked = false) => {
    seenHardFileClass.add(`${riskClass}:${file}`);
    record(hits, seenHits, { class: riskClass, file, reason, untracked: Boolean(untracked) }, `${riskClass}:${file}:${reason}`);
  };
  const recordAdvisory = (riskClass, file, reason, untracked = false) => record(
    advisoryHits, seenAdvisories, { class: riskClass, file, reason, untracked: Boolean(untracked) }, `${riskClass}:${file}:${reason}`,
  );

  for (const entry of entries) {
    const file = String(entry.file || '').replace(/\\/g, '/');
    if (!file) continue;
    const isUntracked = entry.status === '?';
    if (isUntracked) untrackedFiles.add(file);
    if (!EXEMPT(file)) sourceFiles.push(file);

    const fileHunk = hunks.get(file);
    if (isTestFile(file)) {
      if (entry.status === 'D' || entry.status === 'R') {
        testMutations.push({ file, reason: `existing test file ${entry.status === 'D' ? 'deleted' : 'renamed'}` });
      } else if (entry.status !== 'A' && !isUntracked && fileHunk) {
        const addedAssertions = fileHunk.added.filter((l) => !COMMENT_ONLY_LINE.test(l) && TEST_REMOVED_ASSERTION.test(l));
        const removedAssertions = fileHunk.removed.filter((l) => !COMMENT_ONLY_LINE.test(l) && TEST_REMOVED_ASSERTION.test(l));
        const addedNorm = new Set(addedAssertions.map(normalizeAssertionLine));
        const removedNorm = new Set(removedAssertions.map(normalizeAssertionLine));
        const unmatchedRemoved = removedAssertions.filter((l) => !addedNorm.has(normalizeAssertionLine(l)));
        const unmatchedAdded = addedAssertions.filter((l) => !removedNorm.has(normalizeAssertionLine(l)));
        if (unmatchedRemoved.length > 0) {
          const isStrong = (l) => STRONG_ASSERTION.test(l) && !WEAK_ASSERTION.test(l);
          if (unmatchedAdded.length < unmatchedRemoved.length) {
            testMutations.push({ file, reason: 'existing test assertion modified or removed' });
          } else if (unmatchedRemoved.filter(isStrong).length > unmatchedAdded.filter(isStrong).length) {
            testMutations.push({ file, reason: 'existing test assertion weakened' });
          } else {
            recordAdvisory('test-update', file, 'existing test assertion updated 1-for-1 without weakening');
          }
        } else if (FIXTURE_DIR.test(file) && fileHunk.removed.length > 0) {
          testMutations.push({ file, reason: 'existing snapshot/golden fixture modified' });
        }
        if (fileHunk.added.some((l) => !COMMENT_ONLY_LINE.test(l) && TEST_SKIP_ADDED.test(l))) {
          testMutations.push({ file, reason: 'test skipped or isolated via .skip/.todo/.only' });
        }
      }
      continue;
    }

    if (DOC_OR_PROMPT_PATH.test(file) && entry.status !== 'A' && !isUntracked && fileHunk?.removed.length) {
      const countTerms = (lines) => lines.reduce((m, l) => {
        for (const x of l.matchAll(DOC_CAVEAT_TERM)) {
          const tok = x[0].toLowerCase().replace(/\s+/g, ' ');
          m.set(tok, (m.get(tok) || 0) + 1);
        }
        return m;
      }, new Map());
      const removedTerms = countTerms(fileHunk.removed);
      const addedTerms = countTerms(fileHunk.added);
      const dropped = [...removedTerms].filter(([term, c]) => c > (addedTerms.get(term) || 0)).map(([t]) => t).sort();
      if (dropped.length) caveatRemovals.push({ file, terms: dropped, reason: `safety/prohibition qualifier removed (${dropped.join(', ')})` });
    }
    if (UNCOUNTED(file) || /^(?:openspec|\.superpowers)(?:\/|$)/.test(file)) continue;

    const changedLines = fileHunk ? [...fileHunk.added, ...fileHunk.removed]
      : (untrackedContents.has(file) ? String(untrackedContents.get(file)).split(/\r?\n/) : []);
    let hasHunkRuleMatch = false;
    for (const line of changedLines) {
      if (COMMENT_ONLY_LINE.test(line)) continue;
      for (const rule of HUNK_RULES) {
        if (rule.pattern.test(line)) {
          hasHunkRuleMatch = true;
          recordHit(rule.riskClass, file, rule.reason, isUntracked);
        }
      }
    }

    const nonBehavioralOnly = entry.status === 'M' && !isUntracked && Boolean(fileHunk) && !hasHunkRuleMatch && allChangedLinesNonBehavioral(changedLines);
    const presentationOnly = !nonBehavioralOnly && entry.status === 'M' && !isUntracked && Boolean(fileHunk) && !hasHunkRuleMatch && isSmallPresentationOnlyDiff(changedLines);
    const skipDomainPathOnly = UI_ONLY_PATH.test(file) || PASSIVE_DOMAIN_PATH.test(file);
    for (const rule of HARD_PATH_RULES) {
      if ((skipDomainPathOnly && UI_PATH_RULE_SKIP.has(rule.riskClass)) || !rule.pattern.test(file)) continue;
      if (nonBehavioralOnly) recordAdvisory(rule.riskClass, file, `${rule.reason} (non-behavioral diff only)`, isUntracked);
      else if (presentationOnly && MONOLITH_PATH_DOWNGRADE_CLASSES.has(rule.riskClass)) recordAdvisory(rule.riskClass, file, `${rule.reason} (small presentation/logging-only diff)`, isUntracked);
      else recordHit(rule.riskClass, file, rule.reason, isUntracked);
    }
    if (harnessConfig) {
      for (const hRule of matchHarnessRiskPaths(harnessConfig, file)) {
        if (nonBehavioralOnly) recordAdvisory(hRule.riskClass, file, `${hRule.reason} (non-behavioral diff only)`, isUntracked);
        else recordHit(hRule.riskClass, file, hRule.reason, isUntracked);
      }
    }
    if (!skipDomainPathOnly) {
      for (const rule of LIGHT_PATH_RULES) {
        if (!seenHardFileClass.has(`${rule.riskClass}:${file}`) && rule.pattern.test(file)) recordAdvisory(rule.riskClass, file, rule.reason, isUntracked);
      }
    }
  }

  const uniqueSources = [...new Set(sourceFiles)].sort();
  const scopes = [...new Set(uniqueSources.map(scopeKey))].sort();
  const classes = [...new Set(hits.map((h) => h.class))].sort();
  const advisoryClasses = [...new Set(advisoryHits.map((h) => h.class))].sort();
  const reviewRequired = classes.length > 0 || testMutations.length > 0 || caveatRemovals.length > 0;
  return {
    reviewRequired,
    tierRequired: uniqueSources.length > DEFAULT_LIMIT || scopes.length >= 2 ? 2 : 1,
    classes, hits, advisoryClasses, advisoryHits, testMutations, caveatRemovals,
    sourceFiles: uniqueSources, scopes,
    untrackedFiles: [...untrackedFiles].sort(),
    untrackedOnlyRisk: hits.length > 0 && hits.every((h) => h.untracked) && !testMutations.length && !caveatRemovals.length,
  };
}

function normalizeScanFilter(files) {
  if (!Array.isArray(files) || !files.length) return null;
  const norm = files.flatMap((i) => String(i || '').split(','))
    .map((p) => p.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')).filter(Boolean);
  return norm.length ? new Set(norm) : null;
}

export function scanRepo({ cwd = process.cwd(), base, head = null, workingTree = false, files = null, trackedOnly = false } = {}) {
  if (!base) throw new Error('base ref or SHA is required');
  const root = repoTopLevel(cwd);
  if (!root) throw new Error(`not a git repository: ${cwd}`);
  const baseSha = resolveCommit(root, base);
  if (!baseSha) throw new Error(`invalid base commit: ${base}`);
  const useWorkingTree = workingTree || !head;
  const headSha = head ? resolveCommit(root, head) : null;
  if (head && !headSha) throw new Error(`invalid head commit: ${head}`);

  const fileFilter = normalizeScanFilter(files);
  const matchesFilter = (e) => !fileFilter
    || fileFilter.has(String(e.file || '').replace(/\\/g, '/'))
    || (e.from && fileFilter.has(String(e.from).replace(/\\/g, '/')));

  const mbRes = runGit(root, ['merge-base', baseSha, headSha || 'HEAD']);
  const mergeBaseSha = mbRes.status === 0 && mbRes.stdout.trim() ? mbRes.stdout.trim() : baseSha;
  const rangeArgs = useWorkingTree ? [mergeBaseSha] : [mergeBaseSha, headSha];

  const nameStatus = runGit(root, ['diff', '--name-status', '-z', ...rangeArgs]);
  if (nameStatus.status !== 0) throw new Error(`git diff --name-status failed: ${nameStatus.stderr}`);
  const entries = parseNameStatusZ(nameStatus.stdout).filter(matchesFilter);

  const diffOut = runGit(root, ['diff', '-U0', '--no-color', ...rangeArgs], { maxBuffer: 32 * 1024 * 1024 });
  if (diffOut.status !== 0) throw new Error(`git diff failed: ${diffOut.stderr}`);

  const untrackedContents = new Map();
  if (useWorkingTree && !trackedOnly) {
    const untracked = runGit(root, ['ls-files', '--others', '--exclude-standard', '-z']);
    if (untracked.status === 0) {
      for (const file of untracked.stdout.split('\0').filter(Boolean)) {
        const normFile = file.replace(/\\/g, '/');
        if (fileFilter && !fileFilter.has(normFile)) continue;
        entries.push({ status: '?', file: normFile });
        if (!UNCOUNTED(normFile) && !/^(?:openspec|\.superpowers)\//.test(normFile)) {
          try {
            const full = path.join(root, normFile);
            if (fs.statSync(full).size <= 512 * 1024) untrackedContents.set(normFile, fs.readFileSync(full, 'utf8'));
          } catch {}
        }
      }
    }
  }

  return {
    repo: root, base: baseSha, mergeBase: mergeBaseSha, head: headSha,
    workingTree: useWorkingTree, trackedOnly: Boolean(trackedOnly),
    ...(fileFilter ? { filteredFiles: [...fileFilter].sort() } : {}),
    ...scanChanges({ entries, diffText: diffOut.stdout, untrackedContents, harnessConfig: loadHarnessConfig(root) }),
  };
}
