## ADDED Requirements

### Requirement: Ordinary interactive sessions share a worktree without weakening managed admission
The control plane SHALL retire unconditional writer-versus-writer denial only when both sides are ordinary interactive sessions in an unmanaged worktree. Write capability is not proof of a Pipeline assignment. Keep access classification and active records for independent review and managed admission. Apply one policy at creation, interactive reopen and warm turns, across providers. No file locks, prompt parsing, new hooks, commands or global bypass.

#### Scenario: SCEN-HH-11 Ordinary writers can start, resume and continue
- **WHEN** a top-level ordinary writer is active and another ordinary writer in the same primary checkout or unmanaged linked feature worktree is created, reopened or starts a warm turn, including from a subdirectory or another provider
- **THEN** the plugin SHALL allow all three paths without stopping either agent, recording a denial or demoting either writer. Full access, a missing title, a provider/model matching a worker profile, or plugin-generated control metadata alone MUST NOT turn an ordinary writer into a managed worker. Existing top-level records with null role, no parent and no assignment remain ordinary.

#### Scenario: SCEN-HH-12 One best-effort warning per overlapping turn
- **WHEN** an ordinary writer starts a turn alongside one or more other active ordinary writers in that worktree
- **THEN** the plugin SHALL request one nonblocking user notification for the incoming turn identifying the shared worktree and advising isolated worktrees for concurrent edits. Creation and reopen MUST NOT duplicate the warning. Failed notification delivery MUST NOT trigger termination or denial. Ignore self, readers, idle or finished peers and other worktrees; when the peer turn ends, a subsequent solo turn MUST NOT warn.

#### Scenario: SCEN-HH-13 Managed writer conflicts take precedence in either order
- **WHEN** either writer is a Pipeline worker (explicit assignment, worker dispatch or slice identity), or the target is a guarded task or linked slice/task worktree, and another writer is active in the same worktree, including a mixed set of ordinary and managed peers
- **THEN** admission SHALL still reject creation and interactive reopen with `worktree_concurrency_conflict` and stop the conflicting newcomer on a warm turn, retaining exclusion on unconfirmed stop. Check all active peers, not just the first. Existing per-repository slice caps and nested worker restrictions MUST remain enforced.

#### Scenario: SCEN-HH-14 Review isolation remains symmetric
- **WHEN** an ordinary or managed writer encounters an active reviewer in the same worktree, or an independent reviewer encounters an active writer, or a writer targets a detached review snapshot
- **THEN** the plugin SHALL preserve hard exclusion at create, reopen and warm turn, without a soft-warning fallback. Reviewer-only snapshots, review budget, reader and orchestrator behavior MUST remain unchanged.
