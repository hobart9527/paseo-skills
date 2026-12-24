# Baseline Facts

## Verified Code Facts

- `skills/paseo-pipeline/lib/openspec.mjs:57` `writeChangeBinding` writes `mode: "none"`, `pendingSpec: true`, or a different change over an existing OpenSpec binding without transition checks; `clearChangeBinding` (`:281`) deletes unconditionally.
- `skills/paseo-pipeline/pipeline-run.mjs:80` `bind-change --clear` and `--none` (`:83`) bypass `pendingSpec` locks; `:125` allows `PIPELINE_ALLOW_ADOPT_EXISTING=1` environment variable to override `SPEC_PENDING_NO_ADOPT`.
- `skills/paseo-pipeline/plugin/server/watchdog.ts:544` Auto-continue directive recommends `bind-change <name> --adopt-existing --reason ...` or `--none` when a bound-less worktree lacks a `tier2-verify` receipt.
- `skills/paseo-pipeline/lib/openspec.mjs:937` `checkSpecClosure` skips `evidence.json` when `strictTdd` is true (`:957` skips `missingUiAcceptance` too), adds `evidence.json` IDs directly to `traced` at `:950` based on non-empty `command`, and accepts a self-written `waiver` >=10 chars at `:941`.
- `skills/paseo-pipeline/lib/openspec.mjs:489` `hasEmptyVerifiedCodeFacts` returns `false` (pass) when `baseline-facts.md` is missing or lacks `## Verified Code Facts`, and never verifies cited `path:line` facts against the base tree.
- `skills/paseo-pipeline/lib/openspec.mjs:584` and `:588` emit `ADVISORY_MISSING_DESIGN_SEAMS` and `ADVISORY_MISSING_UI_ACCEPTANCE` as non-blocking advisories.
- `skills/paseo-pipeline/tier2-verify.mjs:313` only computes `specClosure` when `closureRequested`; `:327` then sets `closureOk` true and `:381` persists a receipt without recording `closureRequested`, and `:342` cache-hit accepts `saved.closureOk === true` without checking whether closure ran. Consumers `lib/merge-ops.mjs:161` (`shaOk`) and `plugin/server/tools.ts:1083` (`pre-review-verify`) only check `closureOk !== false`; `tools.ts:1065-1072` `pre-review-closure` only checks `untracedScenarios` and ignores `closure.ok === false` from `missingUiAcceptance`.
- `skills/paseo-pipeline/lib/risk-scan.mjs:169-180` sets `reviewRequired` only from domain/scale triggers, so `mode: "none"` Lite branches with >5 behavioral files or cross-scope stay unreviewed when under the scale threshold or flagged only as scale-only.

## Affected Existing Tests

- `skills/paseo-pipeline/test/sdd-contract-enforcement.test.mjs` — SCEN-SCE-03 and SCEN-SCE-04 currently assert advisory/non-blocking Design Seams and `evidence.json` `waiver`/`command`-only PASS; must be updated to the hardened contract oracles.
- `skills/paseo-pipeline/test/openspec-sdd-ladder.test.mjs`, `skills/paseo-pipeline/test/adr-0019-golden-path.test.mjs`, `skills/paseo-pipeline/test/sdd-separation-of-powers.test.mjs`, `skills/paseo-pipeline/test/intent-scoped-golden-path.test.mjs` — contract fixtures must provide real baseline `path:line` facts, Design Seams on multi-task changes, and `closureRequested: true` on simulated closure receipts.
