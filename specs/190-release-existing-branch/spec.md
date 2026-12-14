# Feature Specification: Safe GitFlow release with an existing release branch

**Feature Branch**: `feature/190-release-existing-branch` | **Issue**: #190

## User Scenarios & Testing

### User Story 1 - Refuse an ambiguous trunk (P1)
In a GitFlow repository whose `origin/HEAD` points to `develop`, `publish-release` must not use `develop` as the
release trunk unless the operator set `git.trunkBranch`.

**Acceptance**:
1. Given gitflow, `origin/HEAD` = `develop`, and only `origin/master` besides it, the trunk is `master` and the
   source is printed as a GitFlow convention.
2. Given the same, with both or neither of `master` and `main` on origin, the command exits 1 before any state change
   and names `automata config set git-trunk-branch <branch>`.
3. Given `git.trunkBranch` = `develop`, the explicit value is used.

### User Story 2 - Existing release branch is never overwritten (P1)
**Acceptance**:
1. Given `release/<version>` exists locally or on origin and no `--resume`, the command exits 1 before any
   state-changing command (also with `--dry-run`). The message names where the branch exists, the open PR if found,
   says nothing was changed, and says how to continue.
2. No plan that contains `checkout -b release/<version>` is printed for an existing branch.

### User Story 3 - Finish a prepared release (P2)
**Acceptance**:
1. Given an existing branch and `--resume`, the plan skips `checkout -b`, merges the existing branch into the trunk
   (`origin/release/<version>` when there is no local copy), tags, merges back into `develop`, deletes the local
   branch only when it exists, and pushes. `--dry-run` prints each step.
2. `--resume` is refused when the branch does not exist, when local and remote tips differ, or when the open PR
   targets a branch other than the resolved trunk.
3. The changelog gate reads `CHANGELOG.md` from the release branch, because the roll lives there.
4. After a real resume push, the command checks that `origin` has the trunk tip and the tag, and prints the PR state.

## Requirements
- **FR-001** Trunk guard for gitflow (US1). **FR-002** Release-branch inspection (local, remote, open PR) before any
  plan. **FR-003** `--resume` flag and plan. **FR-004** Dry-run prints the trunk with its source. **FR-005** Docs and
  changelog. The trunk flow is unchanged.

## Assumptions
- [AUTO] Resume is opt-in: chose a `--resume` flag because the issue allows "refuse with instructions", and a flag
  keeps the default safe.
- [AUTO] The PR lookup uses `gh`; when `gh` is missing or fails, the PR is unknown. It never blocks, because the
  branch check already refuses.
- [AUTO] The remote release branch is left in place; the PR is closed by GitHub when the trunk push contains its
  commits.
- [AUTO] Post-push verification applies to the resume path only, to keep the existing flows byte-identical.
