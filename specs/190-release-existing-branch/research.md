# Research: Feature 190

## Autonomous Decisions

### Decision 1: Trunk guard
**Decision**: In gitflow, an `origin-head`/`ls-remote`/`probe` trunk named `develop` is replaced by the single one of
`main`/`master` that exists on origin; zero or two refuses. A configured value is always kept.
**Rationale**: `develop` is the integration branch in gitflow, so it cannot also be the release trunk.
**Alternatives considered**: Always refuse (more friction); trust `origin/HEAD` (the bug).

### Decision 2: Opt-in `--resume`
**Decision**: An existing release branch is refused unless `--resume` is given.
**Rationale**: No surprise state change; the refusal text is the documentation.
**Alternatives considered**: Resume automatically (silent merge of an unreviewed branch); always refuse (no path).

### Decision 3: Pure decision functions
**Decision**: `decideReleaseBranch`, `pickGitflowTrunk` and the extended `planRelease` live in `releaseFlow.ts`.
**Rationale**: Matches feature 039; testable without git.
**Alternatives considered**: Logic in the command (hard to test).

### Decision 4: Verify refs after push
**Decision**: `git ls-remote origin refs/heads/<trunk> refs/tags/<version>` compared to local `rev-parse`.
**Rationale**: "Verify remote refs before reporting completion".
**Alternatives considered**: Trust push exit code.
