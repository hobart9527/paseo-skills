## ADDED Requirements

### Requirement: Default Current-Repo Telemetry Scoping and Production LOC Budget
`buildScorecard` SHALL scope telemetry to the current git repository by default when executed inside a git repository, remain global (`repoFilter: null`) outside a git repository or when `allRepos: true` / `--all-repos` is supplied, and display `filteredOtherRepoRows` and `(all-repos)` in Markdown output. Total production LOC in `skills/paseo-pipeline/` (`d7.productionLoc`) MUST remain `<= 13,338` (the `c7f0c63` baseline).

#### Scenario: SCEN-DAG-07 Scorecard default current-repo scoping, --all-repos, and LOC budget
- **WHEN** `buildScorecard` / `pipeline-run.mjs scorecard` runs inside a git repository with multi-repo telemetry (with and without `--all-repos`), outside a git repository, and against `paseo-skills`
- **THEN** inside a git repo without `--all-repos` it filters out other-repo rows and reports `repoFilter` matching the repo root; with `--all-repos` or outside a git repo it sets `repoFilter: null` and renders `(all-repos)` and `filteredOtherRepo=`; and `d7.productionLoc` stays `<= 13,338`
