# Implementation Plan: Feature 190

**Spec**: [spec.md](./spec.md) | TypeScript 5.x, commander.js, `git`/`gh` via `spawnSync`.

## Structure
- `src/git/trunkDetection.ts`: new `gitflow-convention` source and its description.
- `src/git/releaseFlow.ts`: `pickGitflowTrunk`, `decideReleaseBranch`, `planRelease(..., resume?)`.
- `src/git/gitService.ts`: `resolveGitflowTrunk`, `inspectReleaseBranch`, `readChangelogFromRef`,
  `verifyReleasePublished`, `publishRelease(..., resume?)`.
- `src/commands/git.ts`: `--resume`, guard, inspection, gate source, post-push report.
- `docs/git.md`, `CHANGELOG.md`; tests in `tests/unit/`.
