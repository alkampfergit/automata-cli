# Planning Decisions: Safe GitFlow release with an existing release branch

**Branch**: `feature/190-release-existing-branch` | **Date**: 2026-12-14
**Spec**: specs/190-release-existing-branch/spec.md | **Plan**: specs/190-release-existing-branch/plan.md | **Research**: specs/190-release-existing-branch/research.md

## Planning Decisions

- **Trunk guard**: replace a detected `develop` with the single `main`/`master`, else refuse; config always wins. Rationale: `develop` is the integration branch. Alternatives: always refuse; trust `origin/HEAD`.
- **Opt-in `--resume`**: existing branch refused unless asked. Rationale: no surprise merge. Alternatives: auto-resume; always refuse.
- **Pure decision functions** in `releaseFlow.ts`. Rationale: testable without git. Alternative: logic in the command.
- **Verify refs after push** with `ls-remote`. Rationale: do not trust the exit code alone. Alternative: none.
