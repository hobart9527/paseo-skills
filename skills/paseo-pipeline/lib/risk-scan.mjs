// Deterministic diff scanner for Tier 1/2/3 delivery gates.
import fs from 'node:fs';
import path from 'node:path';
import { runGit, repoTopLevel, resolveCommit, parseNameStatusZ, gitDirOf, listWorktreesMaybe } from './git.mjs';
import { DEFAULT_LIMIT, EXEMPT, UNCOUNTED, FIXTURE_DIR, isTestPath, scopeKey } from './paths.mjs';
import { normalizeRelPath, SHARED_POLICY, readJsonObject } from './hook-core.mjs';
import { loadHarnessConfig, matchHarnessRiskPaths } from './harness-config.mjs';

export const RISK_CLASSES = ['auth', 'concurrency', 'persistence', 'money', 'external-write'];
const NON_BEHAVIORAL_ASSET_RE = /\.(?:css|scss|sass|less|styl|svg|png|jpe?g|webp|gif|ico|woff2?|ttf|eot|otf)$/i;
export { parseNameStatusZ };
export const isTestFile = isTestPath;

const HARD_PATH_RULES = [
  ['auth', /(?:^|\/)(?:auth|authn|authz|session|oauth|jwt|rbac|acl|permission|permissions|security|crypto|credential|credentials|token|tokens)(?:[\/._-]|$)/i, 'path touches auth/security surface'],
  ['concurrency', /(?:^|\/)(?:lock|locks|mutex|semaphore|lease|leases|queue|queues|worker|workers|idempoten\w*|concurrent\w*|scheduler)(?:[\/._-]|$)/i, 'path touches concurrency/idempotency surface'],
  ['persistence', /(?:^|\/)(?:migrations?|schema|prisma|drizzle)(?:[\/._-]|$)|\.(?:sql|prisma)$/i, 'path touches schema/migration surface'],
  ['money', /(?:^|\/)(?:money|billing|tax|taxes|settlement|refund|refunds|ledger|payout|payouts|reconcil\w*)(?:[\/._-]|$)/i, 'path touches core billing/settlement surface'],
  ['external-write', /(?:^|\/)(?:webhook|webhooks|mailer|smtp|sms|kingdee|external|gateway|notifier)(?:[\/._-]|$)/i, 'path touches external-write integration surface'],
];
const LIGHT_PATH_RULES = [
  ['persistence', /(?:^|\/)(?:db|database|sqlite|postgres|mysql|redis|repositories)(?:[\/._-]|$)/i, 'path-only persistence layer touch without write/DDL hunk'],
  ['money', /(?:^|\/)(?:pay|payment|payments|invoice|invoices|balance|pricing|price|fee|fees)(?:[\/._-]|$)/i, 'path-only money/invoice domain touch without arithmetic/settlement hunk'],
];
const HUNK_RULES = [
  ['auth', /\b(?:jwt|oauth|rbac|acl|bearer|sessionId|checkPermission|hasPermission|authorize|authenticate|bcrypt|argon2|pbkdf2|hmac|timingSafeEqual|setCookie|httpOnly|sameSite|verifySignature|isAdmin)\b/i, 'diff touches auth/security primitive'],
  ['concurrency', /\b(?:idempotency|idempotent|mutex|semaphore|acquireLock|releaseLock|for\s+update|isolationLevel|BEGIN\s+TRANSACTION|Promise\.race|Atomics\.|dedup\w*|leaseId|optimisticLock)\b/i, 'diff touches concurrency/idempotency primitive'],
  ['persistence', /\b(?:CREATE\s+TABLE|ALTER\s+TABLE|DROP\s+TABLE|ADD\s+COLUMN|DROP\s+COLUMN|CREATE\s+(?:UNIQUE\s+)?INDEX|PRAGMA\s+|INSERT\s+INTO|DELETE\s+FROM|UPDATE\s+\w+\s+SET)\b/i, 'diff touches database schema or persistence mutation'],
  ['money', /\b(?:currency|cents|amountCents|taxAmount|taxRate|netAmount|grossAmount|invoiceAmount|settlement|refund|payout|ledger|debit|credit|roundHalf)\b/i, 'diff touches monetary calculation or settlement semantics'],
  ['external-write', /(?:fetch\s*\([^)]*method\s*:\s*['"](?:POST|PUT|PATCH|DELETE)['"]|\baxios\.(?:post|put|patch|delete)\b|\.sendMail\b|\b(?:dispatchExternal|pushToRemote)\b)/i, 'diff performs external write or mutating HTTP call'],
];

const TEST_REMOVED_ASSERTION = /\b(?:assert|expect|should|rejects|throws|doesNotThrow|deepEqual|strictEqual|equal|match|toBe|toEqual|toThrow|toMatch)\b|\.(?:skip|todo|only)\b/;
const TEST_SKIP_ADDED = /\b(?:test|it|describe)\.(?:skip|todo|only)\b|@?(?:pytest\.mark\.(?:skip|xfail)|unittest\.skip)\b/;
const STRONG_ASSERTION = /\b(?:assert\.(?:equal|strictEqual|deepEqual|deepStrictEqual|match|throws|rejects|notEqual|doesNotMatch)|expect\s*\([^)]*\)\.(?:toBe|toEqual|toStrictEqual|toThrow|toMatch|toHaveBeenCalled|rejects)|should\.)/;
const WEAK_ASSERTION = /\b(?:assert(?:\.ok)?\s*\(|toBeTruthy|toBeDefined|not\.toThrow|doesNotThrow)\b/;
const DOC_OR_PROMPT_PATH = /(?:^|\/)(?:SKILL\.md|README\.md|CLAUDE\.md|task-routing\.md|(?:docs|templates)\/.*\.md)$/i;
const OPENSPEC_SCHEMA_PATH = /(?:^|\/)openspec-schema[^/]*\/.*\.ya?ml$/i;
const IMPORT_TYPE_LINE = /^\s*import\s+type\b/;
const DOC_CAVEAT_TERM = /\b(?:never|must\s+not|shall\s+not|forbidden|prohibited|read-only|unverified|not\s+(?:independence|sandbox|self|verified|enforced)|do\s+not\s+(?:push|deploy|merge|skip|bypass|modify|edit|run))\b/gi;
const UI_ONLY_PATH = /(?:^|\/)(?:components|pages|views|styles)\/.*\.(?:tsx|jsx|css|scss|less)$/i;
const PASSIVE_DOMAIN_PATH = /(?:^|\/)(?:types?|dtos?|interfaces?|constants?|labels?|i18n|locales)\/.*\.(?:ts|tsx|js|mjs|d\.ts)$|\.(?:d\.ts|dto\.ts|types\.ts)$|(?:^|\/)(?:web|frontend|client|ui)\/src\/(?:hooks|utils|formatters)\/.*\.(?:ts|tsx|js|mjs)$/i;
const PASSIVE_HOOK_PATH = /(?:^|\/)hooks\/use[A-Z][^/]*\.(?:ts|tsx|js|jsx|mjs)$/;
const UI_PATH_RULE_SKIP = new Set(['money', 'persistence', 'external-write']);
const MONOLITH_DOWNGRADE_CLASSES = new Set(['money', 'persistence']);
const COMMENT_ONLY_LINE = /^\s*(?:\/\/|\/\*|\*(?:\/|\s|$)|#(?!!))/;
const SIMPLE_LOG_ARG = `(?:(?:'[^'\\\\;()]*'|"[^"\\\\;()]*"|\`[^\`\\\\;()$]*\`|[A-Za-z_][A-Za-z0-9_.]*|\\d+(?:\\.\\d+)?|true|false|null|undefined))`;
const SIMPLE_LOG_CALL = new RegExp(`^\\s*(?:console\\.(?:log|debug|info|warn)|logger\\.(?:debug|info|trace|warn))\\s*\\(\\s*(?:${SIMPLE_LOG_ARG}(?:\\s*,\\s*${SIMPLE_LOG_ARG})*)?\\s*\\)\\s*;?\\s*$`);
const PRESENTATION_PROP_LINE = /^\s*(?:label|title|message|placeholder|description|hint|tooltip|caption|className|aria-[a-z-]+)\s*[:=]\s*(?:'[^'\\;]*'|"[^"\\;]*"|`[^`\\;$]*`)\s*[,;]?\s*$/i;
const STRICT_NON_BEHAVIORAL = /^\s*(?:\/\/.*|\/\*.*\*\/|\*(?:\/|\s.*)?|#(?!!).*|import\s+(?:type\s+)?[\w*{},\s]+\s+from\s+['"][^'"]+['"]\s*;?|import\s+['"][^'"]+['"]\s*;?|export\s+(?:type|interface)\s+[A-Za-z_]\w*[^;]*;?|(?:readonly\s+)?[A-Za-z_]\w*\??\s*:\s*(?:string|number|boolean|unknown|any|void|never|null|undefined|Record<[^=;{}]*>|Array<[^=;{}]*>)\s*;|\}\s*;?)\s*$/;

const normalizeAssertionLine = (l) => l.replace(/;+\s*$/, '').replace(/['"`]/g, "'").replace(/\s+/g, ' ').replace(/\s*([(),[\]{}:;=])\s*/g, '$1').trim();

export function parseUnifiedDiff(diffText) {
  const byFile = new Map();
  let [current, fromPath, inHunk] = [null, null, false];
  const ensure = (rel) => byFile.get(rel) || byFile.set(rel, { added: [], removed: [] }).get(rel);
  for (const line of String(diffText || '').split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) { current = fromPath = null; inHunk = false; }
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
  const [hits, advisoryHits, testMutations, caveatRemovals, sourceFiles] = [[], [], [], [], []];
  const [untrackedFiles, seenHits, seenHardFileClass, seenAdvisories, passiveOnlyFiles] = [new Set(), new Set(), new Set(), new Set(), new Set()];
  const addUnique = (list, seen, obj, key) => { if (!seen.has(key)) { seen.add(key); list.push(obj); } };
  const recordHit = (cls, file, reason, untracked = false) => {
    seenHardFileClass.add(`${cls}:${file}`);
    addUnique(hits, seenHits, { class: cls, file, reason, untracked: Boolean(untracked) }, `${cls}:${file}:${reason}`);
  };
  const recordAdvisory = (cls, file, reason, untracked = false) => addUnique(advisoryHits, seenAdvisories, { class: cls, file, reason, untracked: Boolean(untracked) }, `${cls}:${file}:${reason}`);

  for (const entry of entries) {
    const file = String(entry.file || '').replace(/\\/g, '/');
    if (!file) continue;
    const isUntracked = entry.status === '?';
    if (isUntracked) untrackedFiles.add(file);
    if (!EXEMPT(file)) sourceFiles.push(file);

    const fileHunk = hunks.get(file);
    if (isTestFile(file)) {
      if (entry.status === 'D' || entry.status === 'R') testMutations.push({ file, reason: `existing test file ${entry.status === 'D' ? 'deleted' : 'renamed'}` });
      else if ((entry.status === 'A' || isUntracked) && fileHunk?.added?.some((l) => !COMMENT_ONLY_LINE.test(l) && TEST_SKIP_ADDED.test(l))) {
        testMutations.push({ file, reason: 'new test file contains .skip/.todo/.only' });
      } else if (entry.status !== 'A' && !isUntracked && fileHunk) {
        const addedA = fileHunk.added.filter((l) => !COMMENT_ONLY_LINE.test(l) && TEST_REMOVED_ASSERTION.test(l));
        const removedA = fileHunk.removed.filter((l) => !COMMENT_ONLY_LINE.test(l) && TEST_REMOVED_ASSERTION.test(l));
        const [addedNorm, removedNorm] = [new Set(addedA.map(normalizeAssertionLine)), new Set(removedA.map(normalizeAssertionLine))];
        const unmatchedRem = removedA.filter((l) => !addedNorm.has(normalizeAssertionLine(l)));
        const unmatchedAdd = addedA.filter((l) => !removedNorm.has(normalizeAssertionLine(l)));
        if (unmatchedRem.length) {
          const isStrong = (l) => STRONG_ASSERTION.test(l) && !WEAK_ASSERTION.test(l);
          if (unmatchedAdd.length < unmatchedRem.length) testMutations.push({ file, reason: 'existing test assertion modified or removed' });
          else if (unmatchedRem.filter(isStrong).length > unmatchedAdd.filter(isStrong).length) testMutations.push({ file, reason: 'existing test assertion weakened' });
          else recordAdvisory('test-update', file, 'existing test assertion updated 1-for-1 without weakening');
        } else if (FIXTURE_DIR.test(file) && fileHunk.removed.length) testMutations.push({ file, reason: 'existing snapshot/golden fixture modified' });
        if (fileHunk.added.some((l) => !COMMENT_ONLY_LINE.test(l) && TEST_SKIP_ADDED.test(l))) testMutations.push({ file, reason: 'test skipped or isolated via .skip/.todo/.only' });
      }
      continue;
    }

    if (DOC_OR_PROMPT_PATH.test(file) && entry.status !== 'A' && !isUntracked && fileHunk?.removed.length) {
      const countTerms = (lines) => lines.reduce((m, l) => {
        for (const x of l.matchAll(DOC_CAVEAT_TERM)) { const tok = x[0].toLowerCase().replace(/\s+/g, ' '); m.set(tok, (m.get(tok) || 0) + 1); }
        return m;
      }, new Map());
      const [remT, addT] = [countTerms(fileHunk.removed), countTerms(fileHunk.added)];
      const dropped = [...remT].filter(([t, c]) => c > (addT.get(t) || 0)).map(([t]) => t).sort();
      if (dropped.length) caveatRemovals.push({ file, terms: dropped, reason: `safety/prohibition qualifier removed (${dropped.join(', ')})` });
    }
    if (UNCOUNTED(file) || /^(?:openspec|\.superpowers)(?:\/|$)/.test(file) || OPENSPEC_SCHEMA_PATH.test(file)) continue;

    const changedLines = fileHunk ? [...fileHunk.added, ...fileHunk.removed] : (untrackedContents.has(file) ? String(untrackedContents.get(file)).split(/\r?\n/) : []);
    let hasHunkRuleMatch = false;
    for (const line of changedLines) {
      if (COMMENT_ONLY_LINE.test(line) || IMPORT_TYPE_LINE.test(line)) continue;
      for (const [cls, pattern, reason] of HUNK_RULES) if (pattern.test(line)) { hasHunkRuleMatch = true; recordHit(cls, file, reason, isUntracked); }
    }

    const nonEmpty = changedLines.filter((l) => l.trim().length > 0);
    const modNoHunk = entry.status === 'M' && !isUntracked && Boolean(fileHunk) && !hasHunkRuleMatch && nonEmpty.length > 0;
    const nonBehavioralOnly = modNoHunk && nonEmpty.every((l) => STRICT_NON_BEHAVIORAL.test(l));
    const presentationOnly = !nonBehavioralOnly && modNoHunk && nonEmpty.length <= 20 && nonEmpty.every((l) => STRICT_NON_BEHAVIORAL.test(l) || SIMPLE_LOG_CALL.test(l) || PRESENTATION_PROP_LINE.test(l));
    const skipDomainPathOnly = UI_ONLY_PATH.test(file) || PASSIVE_DOMAIN_PATH.test(file);
    if ((PASSIVE_DOMAIN_PATH.test(file) || PASSIVE_HOOK_PATH.test(file)) && !hasHunkRuleMatch) passiveOnlyFiles.add(file);

    for (const [cls, pattern, reason] of HARD_PATH_RULES) {
      if ((skipDomainPathOnly && UI_PATH_RULE_SKIP.has(cls)) || !pattern.test(file)) continue;
      if (nonBehavioralOnly) recordAdvisory(cls, file, `${reason} (non-behavioral diff only)`, isUntracked);
      else if (presentationOnly && MONOLITH_DOWNGRADE_CLASSES.has(cls)) recordAdvisory(cls, file, `${reason} (small presentation/logging-only diff)`, isUntracked);
      else recordHit(cls, file, reason, isUntracked);
    }
    if (harnessConfig) {
      for (const h of matchHarnessRiskPaths(harnessConfig, file)) {
        if (nonBehavioralOnly) recordAdvisory(h.riskClass, file, `${h.reason} (non-behavioral diff only)`, isUntracked);
        else recordHit(h.riskClass, file, h.reason, isUntracked);
      }
    }
    if (!skipDomainPathOnly) {
      for (const [cls, pattern, reason] of LIGHT_PATH_RULES) if (!seenHardFileClass.has(`${cls}:${file}`) && pattern.test(file)) recordAdvisory(cls, file, reason, isUntracked);
    }
  }

  const uniqueSources = [...new Set(sourceFiles)].sort();
  const scopes = [...new Set(uniqueSources.map(scopeKey))].sort();
  const behavioralSources = uniqueSources.filter((f) => !NON_BEHAVIORAL_ASSET_RE.test(f));
  const behavioralSourceSet = new Set(behavioralSources);
  const advisoryBehavioralFiles = new Set(advisoryHits.map((h) => h.file).filter((f) => behavioralSourceSet.has(f)));
  const behavioralScopes = [...new Set(behavioralSources.filter((f) => !passiveOnlyFiles.has(f)).map(scopeKey))].sort();
  const classes = [...new Set(hits.map((h) => h.class))].sort();
  const advisoryClasses = [...new Set(advisoryHits.map((h) => h.class))].sort();

  const reviewTriggers = [...classes];
  if (testMutations.length > 0) reviewTriggers.push('oracle');
  if (caveatRemovals.length > 0) reviewTriggers.push('caveat-removal');
  const minSources = Number(SHARED_POLICY.reviewSourceThreshold) || 0;
  const minCrossScope = Number(SHARED_POLICY.reviewCrossScopeMin) || 0;
  const minLightRiskSources = Number(SHARED_POLICY.reviewLightRiskSourceMin) || 0;
  if (minSources > 0 && behavioralSources.length >= minSources) reviewTriggers.push('blast-radius');
  if (minCrossScope > 0 && behavioralScopes.length >= minCrossScope) reviewTriggers.push('cross-scope');
  if (minLightRiskSources > 0 && advisoryBehavioralFiles.size >= minLightRiskSources) reviewTriggers.push('risk-light-cluster');

  return {
    reviewRequired: reviewTriggers.length > 0,
    reviewTriggers,
    tierRequired: uniqueSources.length > DEFAULT_LIMIT || scopes.length >= 2 ? 2 : 1,
    classes, hits, advisoryClasses, advisoryHits, testMutations, caveatRemovals,
    sourceFiles: uniqueSources, behavioralSources, scopes, behavioralScopes, untrackedFiles: [...untrackedFiles].sort(),
    untrackedOnlyRisk: hits.length > 0 && hits.every((h) => h.untracked) && !testMutations.length && !caveatRemovals.length,
  };
}

export function scanRepo({ cwd = process.cwd(), base, head = null, workingTree = false, files = null, trackedOnly = false, binding } = {}) {
  if (!base) throw new Error('base ref or SHA is required');
  const root = repoTopLevel(cwd);
  if (!root) throw new Error(`not a git repository: ${cwd}`);
  const baseSha = resolveCommit(root, base);
  if (!baseSha) throw new Error(`invalid base commit: ${base}`);
  const useWorkingTree = workingTree || !head;
  const headSha = head ? resolveCommit(root, head) : null;
  if (head && !headSha) throw new Error(`invalid head commit: ${head}`);

  const normFilter = Array.isArray(files) && files.length ? new Set(files.flatMap((i) => String(i || '').split(',')).map(normalizeRelPath).filter(Boolean)) : null;
  const fileFilter = normFilter?.size ? normFilter : null;
  const matchesFilter = (e) => !fileFilter || fileFilter.has(String(e.file || '').replace(/\\/g, '/')) || (e.from && fileFilter.has(String(e.from).replace(/\\/g, '/')));

  const mbRes = runGit(root, ['merge-base', baseSha, headSha || 'HEAD']);
  const mergeBaseSha = mbRes.status === 0 && mbRes.stdout.trim() ? mbRes.stdout.trim() : baseSha;
  const rangeArgs = useWorkingTree ? [mergeBaseSha] : [mergeBaseSha, headSha];

  const nameStatus = runGit(root, ['diff', '--no-renames', '--name-status', '-z', ...rangeArgs]);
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
          try { const full = path.join(root, normFile); if (fs.statSync(full).size <= 512 * 1024) untrackedContents.set(normFile, fs.readFileSync(full, 'utf8')); } catch {}
        }
      }
    }
  }

  const scanned = scanChanges({ entries, diffText: diffOut.stdout, untrackedContents, harnessConfig: loadHarnessConfig(root) });
  let effectiveBinding = binding;
  if (effectiveBinding === undefined) {
    const gd = gitDirOf(root);
    effectiveBinding = gd ? readJsonObject(path.join(gd, 'paseo-change-binding.json')) : null;
    // Cross-checkout callers (e.g. native push run on primary checkout scanning a branch SHA) must read the binding of the worktree owning headSha.
    if (headSha) {
      for (const w of listWorktreesMaybe(root)) {
        if (w.prunable || !w.path) continue;
        const wHead = runGit(w.path, ['rev-parse', 'HEAD']);
        if (wHead.status !== 0 || wHead.stdout.trim() !== headSha) continue;
        const wgd = gitDirOf(w.path);
        const wb = wgd ? readJsonObject(path.join(wgd, 'paseo-change-binding.json')) : null;
        if (wb) { effectiveBinding = wb; break; }
      }
    }
  }
  if (effectiveBinding?.mode === 'none' && (scanned.behavioralSources.length >= (Number(SHARED_POLICY.reviewSourceThreshold) || 6) || scanned.behavioralScopes.length >= 2) && !scanned.reviewTriggers.includes('lite-oversize')) {
    scanned.reviewTriggers.push('lite-oversize');
    scanned.reviewRequired = true;
  }
  return {
    repo: root, base: baseSha, mergeBase: mergeBaseSha, head: headSha,
    workingTree: useWorkingTree, trackedOnly: Boolean(trackedOnly),
    ...(fileFilter ? { filteredFiles: [...fileFilter].sort() } : {}),
    ...scanned,
  };
}
