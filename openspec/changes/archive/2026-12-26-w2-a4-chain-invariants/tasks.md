# Tier 2 Tasks

## Design Seams
- **Reused owners:** `plugin/server/policy.json`, `plugin/server/config.ts`, `lib/hook-core.mjs`, `plugin/server/scheduler.ts`, `plugin/server/guards.ts`, `plugin/server/tools.ts`, `hooks/tool-guard-hook.mjs`, `hooks/pre-merge-commit-gate.mjs`, `tier2-verify.mjs`.
- **Shared interface / seam:** `resolveReadOnlyModeForProvider(providerOrPair, preferredMode?)` backed by `policy.json#readOnlyModeByProvider` (mirrored identically in `config.ts` and `lib/hook-core.mjs`); `partitionPushSegments` + `buildCandidateShasForCommit` inside `pre-merge-commit-gate.mjs`; `proofOfWorkCommand` field on `tier2-verify.mjs` closure `PASS` report.
- **Out of scope:** Plugin reload, daemon restart, merging to `main`, `git push`, changes to `~/.claude/` or `~/.paseo/`, or modifying `tier2-verify.mjs#nextActions`.

## 1. Provider-Aware Read-Only Mode SSOT & Batch Failure Fail-Closed

- [x] 1.1 T-01 Add `readOnlyModeByProvider` SSOT and `resolveReadOnlyModeForProvider` across policy/config/hook-core/scheduler/guards/tool-guard-hook/tools, update `SCEN-P0-04`, and fail-closed batch `wave_dispatch` total failure.
  - Wave: 0 (freeze shared SSOT & contract)
  - Depends on: none
  - Write scope: skills/paseo-pipeline/plugin/server/policy.json, skills/paseo-pipeline/lib/hook-core.mjs, skills/paseo-pipeline/plugin/server/config.ts, skills/paseo-pipeline/plugin/server/scheduler.ts, skills/paseo-pipeline/plugin/server/guards.ts, skills/paseo-pipeline/hooks/tool-guard-hook.mjs, skills/paseo-pipeline/plugin/server/tools.ts, skills/paseo-pipeline/test/harness-p0-safety.acceptance.test.mjs
  - Scope-reason: Single atomic SSOT change wiring one helper into its 3 production call sites plus its 1 existing acceptance test and batch failure return.
  - Entry: `npm --prefix skills/paseo-pipeline/plugin run typecheck`
  - Verify with: npm --prefix skills/paseo-pipeline/plugin run typecheck && node --test skills/paseo-pipeline/test/harness-p0-safety.acceptance.test.mjs
  - Scenarios: SCEN-W2A4-01, SCEN-W2A4-02

## 2. Segmented Multi-Change `pre-push` Gate

- [x] 2.1 T-02 Extract `buildCandidateShasForCommit` and `partitionPushSegments` in `pre-merge-commit-gate.mjs` and evaluate every contiguous push segment independently with zero smuggling escape.
  - Wave: 1
  - Depends on: T-01
  - Write scope: skills/paseo-pipeline/hooks/pre-merge-commit-gate.mjs
  - Entry: `node skills/paseo-pipeline/hooks/pre-merge-commit-gate.mjs --hook=pre-push`
  - Verify with: node --test skills/paseo-pipeline/test/chain-invariants.test.mjs
  - Scenarios: SCEN-W2A4-03

## 3. Closure `PASS` `proofOfWorkCommand` Surfacing

- [x] 3.1 T-03 Emit `proofOfWorkCommand` in `tier2-verify.mjs` JSON report and `NEXT:` stdout line when `verdict === 'PASS' && !workingTreeMode && closureRequested`, preserving `nextActions`.
  - Wave: 1
  - Depends on: T-01
  - Write scope: skills/paseo-pipeline/tier2-verify.mjs
  - Entry: `node skills/paseo-pipeline/pipeline-run.mjs tier2-verify main --auto-verify --closure`
  - Verify with: node --test skills/paseo-pipeline/test/chain-invariants.test.mjs
  - Scenarios: SCEN-W2A4-04

## 4. Executable Chain Invariants Suite & Architecture Documentation

- [x] 4.1 T-04 Add `skills/paseo-pipeline/test/chain-invariants.test.mjs` (`SCEN-W2A4-01..06`, `INV-01..10`), add `docs/architecture/execution-chain-and-invariants.md`, and align `SKILL.md`, `plugin/OVERVIEW.md`, and `docs/ARCHITECTURE.md`.
  - Wave: 2
  - Depends on: T-02, T-03
  - Write scope: skills/paseo-pipeline/test/chain-invariants.test.mjs, docs/architecture/execution-chain-and-invariants.md, skills/paseo-pipeline/SKILL.md, skills/paseo-pipeline/plugin/OVERVIEW.md, docs/ARCHITECTURE.md
  - Entry: `bash skills/paseo-pipeline/test/run-all.sh`
  - Verify with: node --test skills/paseo-pipeline/test/chain-invariants.test.mjs
  - Scenarios: SCEN-W2A4-01, SCEN-W2A4-02, SCEN-W2A4-03, SCEN-W2A4-04, SCEN-W2A4-05, SCEN-W2A4-06
