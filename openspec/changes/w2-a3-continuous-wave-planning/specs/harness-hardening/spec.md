## ADDED Requirements

### Requirement: Busy-Wait Timer Bypass Hardening in Bash Guard
The CLI bash guard SHALL block pure Node (`setTimeout` / `Atomics.wait`) and Python (`time.sleep`) busy-wait timer scripts with delays `>= 15s` (`15000ms`), while continuing to allow short waits (`< 15s`) and scripts with real I/O or tool logic.

#### Scenario: SCEN-W2A3-01 Busy-wait guard blocks pure Node and Python timer waits >=15s while allowing real scripts
- **WHEN** `isBusyWaitPolling` inspects standalone Node `-e`/`--eval` scripts calling `setTimeout(..., delay >= 15000)` (numeric, underscore, or simple product, with noop or `console.log`/`process.stdout.write`/`process.exit` callbacks and no I/O/tool logic), standalone `Atomics.wait(..., >= 15000)`, or standalone `python`/`python3 -c` scripts containing only `import time`, `time.sleep(>= 15)`, and optional `print(...)` (`skills/paseo-pipeline/lib/bash-guard.mjs:466`)
- **THEN** `isBusyWaitPolling` returns `true` for those pure timer waits
- **AND** short delays (`< 15s` / `< 15000ms`) and real test/I/O scripts containing `fs.`, `fetch`, `http`, `https`, `spawn`, `exec`, `require(`, `import(`, `sqlite`, `git`, or arbitrary callbacks such as `run()` MUST return `false`
