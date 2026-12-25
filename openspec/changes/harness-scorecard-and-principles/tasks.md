# Tier 2 Tasks

## Design Seams
- **Reused owners:** `skills/paseo-pipeline/lib/hook-core.mjs` (`isTempOrFixturePath`, `readJsonObject`), `lib/git.mjs` (`repoTopLevel`, `gitDirOf`, `commonGitDir`, `defaultBranchOf`, `resolveCommit`, `porcelainRaw`, `runGit`, `parseNameStatusZ`), `lib/openspec.mjs` (`readChangeBinding`, `findOpenSpecChange`, `parseTier2Tasks`, `scanScenarios`, `readProposalAmendments`), `lib/review-record.mjs` (`readReviewLedger`, `findReviewSignoff`), `lib/risk-scan.mjs` (`scanRepo`).
- **Shared interface / seam:** `scorecard.mjs` exports `runScorecard(argv)` and `buildScorecard(opts)`; `proof-of-work.mjs` exports `runProofOfWork(argv)` and `buildProofOfWork(opts)`; `pipeline-run.mjs` wires both in `USAGE` and `DIRECT`.
- **Out of scope:** Modifying `~/.paseo/`, `~/.claude/`, running Paseo plugin/daemon, adding new hooks or schemas, or fabricating uncollected metrics.

## 1. Documentation & Principles

- [x] 1.1 T-01 Write `docs/architecture/harness-principles-and-north-star.md` and update `docs/ARCHITECTURE.md` and `docs/adr/README.md`
  - Depends on: none
  - Write scope: docs/architecture/harness-principles-and-north-star.md, docs/ARCHITECTURE.md, docs/adr/README.md
  - Entry: doc `docs/architecture/harness-principles-and-north-star.md`
  - Verify with: node --test skills/paseo-pipeline/test/scorecard-and-pow.test.mjs
  - Scenarios: SCEN-HSP-05

## 2. Scorecard & Proof-of-Work Commands

- [x] 2.1 T-02 Implement `skills/paseo-pipeline/lib/scorecard.mjs` and wire `scorecard` into `pipeline-run.mjs`
  - Depends on: none
  - Write scope: skills/paseo-pipeline/lib/scorecard.mjs, skills/paseo-pipeline/pipeline-run.mjs, skills/paseo-pipeline/test/scorecard-and-pow.test.mjs
  - Entry: CLI `node skills/paseo-pipeline/pipeline-run.mjs scorecard --days 7`
  - Verify with: node --test skills/paseo-pipeline/test/scorecard-and-pow.test.mjs
  - Scenarios: SCEN-HSP-01, SCEN-HSP-02

- [x] 2.2 T-03 Implement `skills/paseo-pipeline/lib/proof-of-work.mjs`, wire `proof-of-work` into `pipeline-run.mjs`, and update `SKILL.md`
  - Depends on: T-02
  - Write scope: skills/paseo-pipeline/lib/proof-of-work.mjs, skills/paseo-pipeline/pipeline-run.mjs, skills/paseo-pipeline/SKILL.md, skills/paseo-pipeline/test/scorecard-and-pow.test.mjs
  - Entry: CLI `node skills/paseo-pipeline/pipeline-run.mjs proof-of-work main`
  - Verify with: node --test skills/paseo-pipeline/test/scorecard-and-pow.test.mjs
  - Scenarios: SCEN-HSP-03, SCEN-HSP-04, SCEN-HSP-05
