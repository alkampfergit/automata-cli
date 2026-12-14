# PR Report: Safe GitFlow release with an existing release branch

**Branch**: `feature/190-release-existing-branch`
**Date**: 2026-12-14
**Spec**: specs/190-release-existing-branch/spec.md

## Summary

`publish-release` no longer plans `git checkout -b release/<version>` over an existing branch, and no longer treats
`develop` as the gitflow release trunk just because `origin/HEAD` points to it. A new `--resume` flag finishes a
release that was already prepared on a release branch with an open pull request. Closes #190.

## What's New

- **Trunk guard**: in gitflow a detected `develop` trunk is replaced by the single `main`/`master` on origin, or refused.
- **Release-branch inspection**: local, remote and open PR are checked before any state change; an existing branch is refused without `--resume`.
- **`--resume`**: skips branch creation, merges the existing branch, keeps the remote branch, verifies origin refs after the push.
- **Docs**: `docs/git.md` and `CHANGELOG.md`.

## Testing

- **Unit**: `releaseFlow.test.ts` covers the pure decisions and the resume plan.
- **Command**: `git.commands.test.ts` covers trunk guard, refusal with local/remote branch, resume dry run, PR base mismatch, trunk flow.

## Notes

- `sonar:local` still reports three findings in code this change does not touch (`ANSI` control regex, two paginated `await` loops in `gitService.ts`).
- Post-push verification is on the resume path only.
