# Proposal: Harness Scorecard, Proof-of-Work & Architecture Principles

## Why
After ADR-0021 landed the native scheduling plane, convergent review loop, and hard telemetry isolation, two operational gaps remain before burn-in tuning:
1. There is no lightweight CLI view to inspect real 8-dimension north-star metrics (with dirty fixture rows cleaned and missing signals honestly marked `UNVERIFIED`).
2. Human final reviewers lack a single <60s Proof-of-Work packet assembled from real Git, OpenSpec, verify receipts, risk-scan, and review ledger artifacts.
3. The 4-layer industry benchmark synthesis, D1–D8 thresholds, 8 enduring architectural principles, and Wave 1/2/3 roadmap are not yet consolidated into a single authoritative reference doc.

## What Changes
- **Docs:** Add `docs/architecture/harness-principles-and-north-star.md`, update `docs/ARCHITECTURE.md` (add ADR-0021 + principles entry, refresh date) and `docs/adr/README.md` reference.
- **Scorecard CLI:** Add `skills/paseo-pipeline/lib/scorecard.mjs` and wire `scorecard` into `skills/paseo-pipeline/pipeline-run.mjs` (`USAGE` + `DIRECT`). Reuses `hook-core.mjs` fixture detection, `git.mjs`, and `review-record.mjs`.
- **Proof-of-Work CLI:** Add `skills/paseo-pipeline/lib/proof-of-work.mjs` and wire `proof-of-work` into `skills/paseo-pipeline/pipeline-run.mjs`. Reuses `git.mjs`, `openspec.mjs`, `review-record.mjs`, and `risk-scan.mjs`.
- **SKILL.md:** Document `scorecard` and `proof-of-work` concisely in the Tools table.
- **Tests:** Add `skills/paseo-pipeline/test/scorecard-and-pow.test.mjs` covering `SCEN-HSP-01..05` with strict telemetry isolation.

## Non-Goals
- Do not modify `~/.paseo/`, `~/.claude/`, running Paseo plugins, or daemon state.
- Do not add new hooks, schemas, or duplicated parsers.
- Do not fabricate metrics or `tokenCostPerChange` values before Wave 1 instrumentation exists.
- Do not merge to `main` or push.
