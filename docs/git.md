# automata git

Git workflow commands. Most commands in this group require the [`gh` CLI](https://cli.github.com/) to be installed and authenticated. `publish-release` only requires `git`.

---

## `automata git get-pr-info`

Show the pull request associated with the current branch.

```bash
automata git get-pr-info           # human-readable output
automata git get-pr-info --json    # JSON output
automata git get-pr-info --wait-finish-checks  # wait for checks, then print the normal output
```

### Options

| Flag | Description |
|---|---|
| `--json` | Print the full PR object as JSON (includes `checks` array) |
| `--wait-finish-checks` | Poll until all checks are finished, then print the same output as a normal `get-pr-info` run |

### Human-readable output

```
PR:               #42
Title:            Fix authentication bug
State:            OPEN
URL:              https://github.com/org/repo/pull/42
Sonar:            https://sonarcloud.io/summary/new_code?id=my_project&pullRequest=42
Sonar New Issues: 3
Checks Running:   false
Check Errors:     test: 3 tests failed in src/foo.test.ts; lint: no details available
Checks:
  ✓ build
  ✗ lint
  ✗ test
  ● deploy (pending)
FailedChecks:
  ✗ lint
    Details: (no details available)
  ✗ test
    Details: 3 tests failed in src/foo.test.ts
Sonar Failures:
  Quality Gate: ERROR
  Gate Violations:
    - new_security_hotspots_reviewed | actual 0 | LT 100
  Issues:
    - Refactor this conditional structure to avoid duplicated code.
      Location: src/commands/git.ts:42
      Classification: MAJOR / CODE_SMELL
      Rule: typescript:S1871
      Explanation: Duplicated branches make code harder to maintain.
  Security Hotspots:
    - Make sure the regex used here cannot lead to denial of service.
      Location: src/git/gitService.ts:235
      Status: TO_REVIEW
      Classification: MEDIUM / dos
      Rule: typescript:S5852 (Using slow regular expressions is security-sensitive)
      Risk: Backtracking regexes can degrade into denial of service.
      Review: Check whether the input is user-controlled and unbounded.
      Fix: Use a linear-time pattern or avoid regex for this parsing path.
```

The `Sonar:` and `Sonar New Issues:` lines only appear when a SonarCloud check is detected on the PR (identified by `sonarcloud.io` in the check URL). The `Sonar:` line is normalized to the current PR's SonarCloud page when automata can determine the Sonar project key, even if GitHub only exposes a generic SonarCloud URL in the check metadata. A PR with no Sonar issues prints `Sonar New Issues: 0`. `Sonar New Issues` shows `unavailable` only when automata could not determine the count; in that case a `Sonar Note:` line explains whether the project is private, the public API is unavailable, or the Sonar URL did not contain a usable project key.

When the Sonar check is failing and the SonarCloud project is public, an additional `Sonar Failures:` section is printed with structured quality-gate details, issue details, and security-hotspot details when Sonar exposes them. If the SonarCloud public API returns `401`, the section explains that the project is private and advises opening the Sonar URL in an authenticated browser.

### Azure DevOps mode

With `remoteType: "azdo"` the command reads the same fields from the `azdo` CLI (0.20.0+) and renders them exactly
like GitHub mode, including `--json` and the exit codes.

- **Current branch** (what `get-pr-info` always queries, and any caller passing the checked-out branch): `azdo pr status --json`, which reports policy and
  status checks.
- **Another branch** (callers that pass a different branch to `getPrInfo`, such as `execute-prompt`): `azdo pr list --branch <branch> --status all --json` finds the newest PR (any state), and
  `azdo pipeline get-runs --pr <id> --json` supplies its build runs, shown as `Build <run name>`. `azdo pr status`
  has no branch option and `pr list` carries no checks, so policy and status checks are not shown for this case.
- A check whose URL is on SonarCloud gets the same `Sonar:` / `Sonar New Issues:` / `Sonar Failures:` enrichment.

| azdo state | `status` | `conclusion` | Symbol |
|---|---|---|---|
| `succeeded` | `COMPLETED` | `SUCCESS` | ✓ |
| `failed`, `rejected`, `error` | `COMPLETED` | `FAILURE` | ✗ |
| `notApplicable`, `notSet` | `COMPLETED` | `SKIPPED` | ○ |
| `queued` | `QUEUED` | `null` | ● (pending) |
| `running` | `IN_PROGRESS` | `null` | ● (pending) |
| `pending`, any other state | `PENDING` | `null` | ● (pending) |

Pipeline runs map as: not completed → `pending`; `succeeded` → `succeeded`; `failed` → `failed`; `canceled` →
`error`; any other result → `pending`.

### Machine-readable summary fields

These fields appear on every invocation and are easy to grep or parse:

| Field | Values | Meaning |
|---|---|---|
| `Checks Running:` | `true` / `false` | `true` if any check is still `QUEUED` or `IN_PROGRESS` |
| `Check Errors:` | `none` or a semicolon-separated list | One entry per failed check in the format `<name>: <detail>`. Detail is `no details available` when GitHub provides no description. |

### Check status symbols

| Symbol | Meaning | GitHub conclusion values |
|---|---|---|
| `✓` | Passed | `SUCCESS` |
| `✗` | Failed | `FAILURE`, `TIMED_OUT`, `ACTION_REQUIRED`, `CANCELLED` |
| `●` | Pending / running | `QUEUED`, `IN_PROGRESS` (conclusion not yet set) |
| `○` | Skipped / neutral | `SKIPPED`, `NEUTRAL` |

When one or more checks fail, a trailing `FailedChecks:` section is printed after the checks list. That section contains the detailed failure text for each failed check. Sonar failures also include the Sonar URL there.

### JSON output shape

```json
{
  "number": 42,
  "title": "Fix authentication bug",
  "state": "OPEN",
  "url": "https://github.com/org/repo/pull/42",
  "checks": [
    {
      "name": "build",
      "status": "COMPLETED",
      "conclusion": "SUCCESS",
      "description": "",
      "detailsUrl": "https://github.com/..."
    },
    {
      "name": "test",
      "status": "COMPLETED",
      "conclusion": "FAILURE",
      "description": "3 tests failed in src/foo.test.ts",
      "detailsUrl": "https://github.com/..."
    }
  ],
  "sonarcloudUrl": "https://sonarcloud.io/summary/new_code?id=my_project&pullRequest=42",
  "sonarNewIssues": 3,
  "sonarFailures": {
    "status": "available",
    "qualityGateStatus": "ERROR",
    "gateViolations": [
      {
        "metricKey": "new_security_hotspots_reviewed",
        "status": "ERROR",
        "comparator": "LT",
        "actualValue": "0",
        "errorThreshold": "100"
      }
    ],
    "issues": [
      {
        "key": "issue-1",
        "rule": "typescript:S1871",
        "severity": "MAJOR",
        "type": "CODE_SMELL",
        "message": "Refactor this conditional structure to avoid duplicated code.",
        "path": "src/commands/git.ts",
        "line": 42,
        "explanation": "Duplicated branches make code harder to maintain."
      }
    ],
    "securityHotspots": [
      {
        "key": "hotspot-1",
        "rule": "typescript:S5852",
        "ruleName": "Using slow regular expressions is security-sensitive",
        "status": "TO_REVIEW",
        "message": "Make sure the regex used here cannot lead to denial of service.",
        "path": "src/git/gitService.ts",
        "line": 235,
        "securityCategory": "dos",
        "vulnerabilityProbability": "MEDIUM",
        "riskDescription": "Backtracking regexes can degrade into denial of service.",
        "vulnerabilityDescription": "Check whether the input is user-controlled and unbounded.",
        "fixRecommendations": "Use a linear-time pattern or avoid regex for this parsing path."
      }
    ]
  }
}
```

`checks` is always present; it is an empty array when no checks are configured on the PR. `sonarcloudUrl`, `sonarNewIssues`, and `sonarNewIssuesNote` are only present when a SonarCloud check is detected. `sonarNewIssues` is `0` when Sonar reports no new issues and `null` only when automata could not determine the count; `sonarNewIssuesNote` explains that unavailable case. `sonarFailures` is only present when a SonarCloud check is failing and the command was able to determine either structured failure details or a private-project note. `securityHotspots` is additive and may be empty even when other Sonar failure details are present. In the private-project case, `sonarFailures.status` is `private` and `privateMessage` explains that authenticated browser access is required.

### Exit codes

| Code | Meaning |
|---|---|
| `0` | Success (including when no PR exists — a message is printed) |
| `1` | Error (gh failure, not a git repo, etc.) |

---

## `automata git get-pr-comments`

List open (unresolved) review thread comments on the pull request for the current branch. Works with both GitHub and Azure DevOps remotes.

```bash
automata git get-pr-comments           # human-readable output
automata git get-pr-comments --json    # JSON array output
```

### Options

| Flag | Description |
|---|---|
| `--json` | Print unresolved threads as a JSON array |

### Human-readable output

One block per unresolved review thread (separated by blank lines):

```
[alice] on src/commands/git.ts:42
This variable name is unclear — please rename to something descriptive.

[bob] on src/config/configStore.ts:(file)
Missing licence header at the top of this file.
```

When there are no unresolved comments:

```
No open comments.
```

### JSON output shape (`--json`)

```json
[
  {
    "author": "alice",
    "body": "This variable name is unclear — please rename to something descriptive.",
    "path": "src/commands/git.ts",
    "line": 42,
    "createdAt": "2026-03-30T10:00:00Z"
  },
  {
    "author": "bob",
    "body": "Missing licence header at the top of this file.",
    "path": "src/config/configStore.ts",
    "line": null,
    "createdAt": "2026-03-30T11:30:00Z"
  }
]
```

`line` is `null` for file-level comments (not anchored to a specific line). Returns `[]` when there are no unresolved threads.

### Azure DevOps mode

With `remoteType: "azdo"` the command finds the open PR of the current branch with
`azdo pr list --branch <branch> --status active --json`, then reads its threads with
`azdo pr comments --pr-number <id> --exclude-resolved --code-related-only --exclude-system --json` and prints them in
the same shape as above.

- A thread is **unresolved** when its status is `active` or `pending`; `fixed`, `wontFix`, `closed` and `byDesign`
  threads are skipped.
- **General threads** (not anchored to a file) are left out, because GitHub review threads are always file-anchored.
  Azure DevOps system comments (branch updates, votes, build events) are left out too.
- One entry per thread: its first non-system comment, as in GitHub mode. `path` is the file path azdo reports
  (with a leading `/`); `line` is the right-hand line, or the left-hand one, or `null`.
- `author` is the Azure DevOps **display name** (azdo-cli 0.20.0 exposes no unique login), or `Unknown` when it is
  missing. It is for display only and must not be used for authorization.

### Exit codes

| Code | Meaning |
|---|---|
| `0` | Success (including when there are no open comments) |
| `1` | Error: no PR found, or `gh` / `azdo` not installed/authenticated |

---

## `automata git request-copilot-review`

Ask Copilot to review a pull request. The conductor makes the same request for its
[Copilot review rounds](conductor.md#copilot-review-rounds).

```bash
automata git request-copilot-review        # the pull request of the current branch
automata git request-copilot-review 42     # pull request 42 (42 or #42)
```

It runs `gh pr edit <n> --add-reviewer @copilot`. Run it again to ask for another review. GitHub only; it does not
work on GitHub Enterprise Server, and it needs a Copilot licence.

### Exit codes

| Code | Meaning |
|---|---|
| `0` | The review was requested |
| `1` | No pull request, the pull request is not open, the request failed, or the remote is Azure DevOps |

---

## `automata git finish-feature`

Clean up a merged feature branch in one step: checkout `develop`, pull the latest, and delete the local branch.

```bash
automata git finish-feature
```

### Preconditions (all must pass before any changes are made)

| Check | Failure message |
|---|---|
| Not on `develop` | `finish-feature cannot be run from the develop branch` |
| Clean working tree | `You have uncommitted changes...` |
| PR exists for the branch | `No pull request found for branch: <branch>` |
| PR state is `MERGED` | Open → `still open`; Closed without merge → `closed without merging` |
| Remote tracking branch is gone | `Remote tracking branch 'origin/<branch>' still exists` |

If any precondition fails the command prints a descriptive error to stderr and exits with code `1`. No git operations are performed.

### What it does

1. `git fetch --prune` — syncs remote refs
2. `git checkout develop && git pull --ff-only` — moves to develop and updates it. The strategy is named on the command line so the result does not depend on the machine's `pull.rebase` / `pull.ff` configuration; where neither is set, a bare `git pull` on a diverged branch fails with `Need to specify how to reconcile divergent branches`. A `develop` that has diverged fails here rather than being merged or rebased — reconcile it yourself and re-run.
3. `git branch -d <branch>` — removes the local feature branch

### Exit codes

| Code | Meaning |
|---|---|
| `0` | Branch cleaned up successfully |
| `1` | Precondition failed or git error |

---

## `automata git publish-release`

Execute the release sequence, GitFlow or trunk-based, and push the results to `origin`. Does **not** require the `gh`
CLI — only `git` is needed.

```bash
automata git publish-release            # auto-detect version from the trunk tag
automata git publish-release 2.0.0      # explicit version
automata git publish-release --dry-run  # preview commands without executing
automata git publish-release 2.0.0 --resume  # finish a release whose release/2.0.0 branch already exists
```

### The trunk branch is detected, not assumed

The branch a release is published to is resolved from `origin` on every run, in this order:

| Order | Source | Notes |
|---|---|---|
| 1 | `git.trunkBranch` in `.automata/config.json` | Skips detection entirely. Unset by default — see [docs/config.md](config.md#git). |
| 2 | `git symbolic-ref refs/remotes/origin/HEAD` | Free and local, but a clone made with `--single-branch` never writes it. |
| 3 | `git ls-remote --symref origin HEAD` | What the remote itself advertises. Works in every clone shape. |
| 4 | `origin/main`, then `origin/master` | Probed with `git ls-remote --heads`, for a remote that advertises no HEAD. |

The resolved name is printed before anything else happens, with the source it came from:

```
Trunk branch: main (from origin/HEAD)
```

If none of the four answers, the command exits `1` listing every candidate it tried, before touching the repository.

In the `gitflow` flow, `develop` is the integration branch, so it is **never** used as the release trunk by
detection. If `origin/HEAD` (or the remote HEAD) points to `develop`, the command uses the one of `main` / `master`
that exists on `origin` and prints `(gitflow convention: ...)` as the source. If neither or both exist, it exits `1`
before any change and asks for `automata config set git-trunk-branch <branch>`. A configured `git.trunkBranch` is
always used as it is.

### The release flow is detected, not assumed

There are two release procedures:

- **`gitflow`**: run from `develop`. It creates `release/<version>`, merges it into the trunk and back into `develop`,
  and tags the trunk merge.
- **`trunk`**: for repositories that only have `main` or `master`. It runs from the trunk, creates an empty release
  commit, tags it, and pushes the trunk and the tag together.

The flow is resolved on every run, straight after the trunk branch:

| Order | Source | Result |
|---|---|---|
| 1 | `git.releaseFlow` in `.automata/config.json` | That flow; `origin` is not asked. Unset by default. See [docs/config.md](config.md#git). |
| 2 | `git ls-remote --exit-code origin refs/heads/develop` | `gitflow` if `origin` has a `develop` branch, `trunk` if it does not. |

The resolved flow is printed next to the trunk:

```
Trunk branch: main (from origin/HEAD)
Release flow: trunk (detected: origin/develop does not exist)
```

The probe asks the remote directly, so it gets the same answer in a `--single-branch` clone. If the probe fails for any
reason other than "no such branch" (an unreachable remote, for example), the command exits `1` with git's error rather
than guessing a flow. A `git.releaseFlow` value other than `gitflow` or `trunk` is also refused.

### It fetches first, including in --dry-run

Before the version is inferred, the command runs:

```
git fetch --tags origin +refs/heads/<trunk>:refs/remotes/origin/<trunk>
```

The refspec is explicit so that a `--single-branch` clone — one that has only `develop` locally — gets
`refs/remotes/origin/<trunk>` as well as the tags. The version is then read from `origin/<trunk>`, so **no local trunk
branch is needed** and none is created until a real publish reaches the checkout step.

The fetch runs in `--dry-run` too: it writes nothing but refs under `refs/remotes/` and `refs/tags/`, and it is what
makes the version a dry run prints the same one a real run would use. A fetch that fails stops the command.

### Before you run it

The command does not touch `CHANGELOG.md`, but it **checks it**. Roll the `Unreleased` section into the new version
heading and commit that first — on `develop` for gitflow, on the trunk for the trunk flow. `publish-release` requires a
clean working tree, so it has to happen before, not after. In the trunk flow the roll commit does not need to be
pushed; it goes out in the same push as the release. The exact three steps are in [docs/maintenance.md](maintenance.md#what-a-release-does-to-it).

### The changelog precondition

`CHANGELOG.md` must already carry a heading for the version being released, in exactly the Keep a Changelog shape:

```markdown
## [1.3.0] - 2026-09-21
```

The match is line-exact. An undated `## [1.3.0]`, a differently formatted date, a heading at another level, a mention
inside a bullet or a `[1.3.0]: https://…` link-reference footer all count as *missing* — the structural test in
`tests/unit/changelog.test.ts` rejects those too, so accepting them here would let the release through into a red
build.

The check is read-only and runs in `--dry-run` as well, before any commit, branch, merge or tag is created, so a refusal
leaves the repository exactly as it was.

**A repository with no `CHANGELOG.md` is not subject to it.** An absent or unreadable file passes, so `automata` stays
usable against projects that keep no changelog.

The precondition exists because a release was once tagged with its entry still sitting under `## [Unreleased]`. The
structural test then failed on *every* branch — git tags are repository-wide — and because CI's `build` job gates
`publish`, the release itself never reached npm. By the time anything noticed, the tag was already pushed. This check
moves the detection to before the tag exists.

### Arguments

| Argument | Description |
|---|---|
| `[version]` | Optional. Release version in `X.Y.Z` semver format. When omitted, the latest semver tag on `origin/<trunk>` is detected and the minor segment is incremented (e.g. `1.2.0 → 1.3.0`). |

### Options

| Flag | Description |
|---|---|
| `--dry-run` | Print each git command that would be executed without running them |
| `--resume` | Finish a gitflow release whose `release/<version>` branch already exists |

### Release sequence — gitflow

The command executes these git operations in order:

1. `git checkout -b release/<version>` — create release branch from `develop`
2. `git checkout <trunk>` — switch to the trunk. When the branch does not exist locally this is
   `git checkout -b <trunk> origin/<trunk>` instead, which creates it. `--track` is deliberately not used: git refuses
   to set an upstream from a ref a `--single-branch` clone's refspec does not cover, and the push below names its refs
   explicitly anyway.
3. `git merge --no-ff release/<version>` — merge release into the trunk
4. `git tag <version>` — tag the release on the trunk
5. `git checkout develop` — switch back to develop
6. `git merge --no-ff release/<version>` — merge release back into develop
7. `git branch -d release/<version>` — delete the local release branch
8. `git push origin develop <trunk> <version>` — push all refs

### When `release/<version>` already exists

In the gitflow flow the command looks for `release/<version>` locally and on `origin`, and for an open pull request
from it (through `gh`; when `gh` fails the pull request is just not named). This happens before any state-changing
command, in `--dry-run` too.

- **Without `--resume`** the command exits `1`, says where the branch exists, names the open pull request, and changes
  nothing. It never runs `git checkout -b release/<version>` over an existing branch and never deletes it.
- **With `--resume`** the prepared release is finished. Step 1 is skipped. The existing branch is merged into the
  trunk (`origin/release/<version>` when there is no local copy), tagged, merged back into `develop`, and pushed. The
  local branch is deleted only when it exists. The remote branch is kept, and GitHub closes the pull request when the
  trunk push contains its commits. `CHANGELOG.md` is read from the release branch.
- `--resume` is refused when the branch does not exist, when the local and remote branch point at different commits,
  when the open pull request targets a branch other than the resolved trunk, when the pull-request state cannot be
  read (for example `gh` is missing or not authenticated), and in the trunk flow.
- After the push, the command checks with `git ls-remote` that `origin` has the trunk at the release commit and the
  tag. It then polls GitHub for a few seconds until the release pull request is `MERGED`. When a check fails, or the
  pull request is still open, the command exits `1` and does not print the success message.

To finish a release that has a pull request: run from `develop` with a clean tree, preview with
`automata git publish-release <version> --resume --dry-run`, then run it without `--dry-run`.

### Release sequence — trunk

1. `git commit --allow-empty -m "chore(release): <version>"`: an empty commit made for the release.
2. `git tag <version>`: tags that commit.
3. `git push --atomic origin <trunk> <version>`: pushes the trunk and the tag in one push. Any local commits that are
   ahead of `origin`, such as the changelog roll, go with them.

There is no release branch and no merge, `develop` is never touched, and `package.json` is not modified.

**Why an empty commit, and why one atomic push.** The trunk flow expects CI to publish from the push to the trunk
branch when a version tag is on `HEAD`, which is how this repository's `.github/workflows/ci.yml` works. That only
happens if:

- **the trunk ref moves in the push.** Otherwise no push event fires. The empty commit guarantees the move even when
  everything else was already pushed, the same way the `--no-ff` merge does in gitflow.
- **the tag arrives in the same push.** A commit pushed before its tag makes the CI checkout find no version tag on
  `HEAD`, and a tag pushed on its own does not trigger a branch-push workflow at all. `--atomic` also means that either
  both refs land or neither does.

A GitHub release, if you want one, comes from CI, not from this command.

**If the push is rejected**, for example because someone pushed to the trunk in the meantime, `origin` is unchanged,
but the local release commit and tag remain. Undo them, bring the trunk up to date and re-run:

```bash
git tag -d <version>
git reset --soft HEAD~1
git pull --rebase
```

`--rebase` replays any local commits the trunk was ahead with (an unpushed changelog roll, say) onto what reached
`origin` in the meantime; with nothing local left it is a plain fast-forward. If the rebase stops on a conflict,
resolve it and `git rebase --continue` before re-running `publish-release`.

### Preconditions (all must pass before any changes are made)

| Check | Failure message |
|---|---|
| Trunk branch resolves | `Could not determine the trunk branch of 'origin'` |
| Release flow resolves (valid `git.releaseFlow`, or the `origin/develop` probe answers) | `Invalid git.releaseFlow ...` / `Could not check whether origin has a 'develop' branch ...` |
| Current branch is `develop` (gitflow) or `<trunk>` (trunk) | `publish-release must be run from the '<branch>' branch` |
| Clean working tree | `You have uncommitted changes...` |
| `git fetch` from `origin` succeeds | `Failed to fetch <trunk> and tags from origin` |
| Version matches `X.Y.Z` (if provided) | `Version '...' is not valid semver. Use X.Y.Z format` |
| Semver tag found on the trunk (if auto-detecting) | `No semver tag found on origin/<trunk>` |
| Tag does not already exist | `Tag '...' already exists` |
| `CHANGELOG.md` has a section for the version (skipped when the file is absent) | `CHANGELOG.md has no section for ...` |
| A local trunk branch is not behind the remote (being ahead is fine) | `Local branch '<trunk>' is N commit(s) behind origin/<trunk>` |

Every precondition is read-only and runs in `--dry-run` as well. A local trunk that is behind is **refused, never
fast-forwarded** — it may carry work this command knows nothing about; update it with
`git merge --ff-only origin/<trunk>` or delete it and re-run.

If any precondition fails the command prints a descriptive error to stderr and exits with code `1`. Nothing is
committed, branched, merged, tagged or pushed.

### Exit codes

| Code | Meaning |
|---|---|
| `0` | Release published successfully (or dry-run completed) |
| `1` | Precondition failed or git error during release sequence |

---

## `automata git clean-branches`

Delete the stale branches of a repository in two phases. It prints the whole plan first, asks once, and then deletes.
The local phase needs only `git`. The remote phase needs the [`gh` CLI](https://cli.github.com/).

```bash
automata git clean-branches --dry-run     # print the plan, change nothing
automata git clean-branches               # print the plan, ask, delete
automata git clean-branches --yes         # no question
automata git clean-branches --local-only  # local phase only
```

### Options

| Flag | Description |
|---|---|
| `--dry-run` | Print the plan and change nothing |
| `--yes` | Do not ask for confirmation. Without `--yes` and without a terminal, nothing is deleted and the exit code is `1` |
| `--local-only` | Run the local phase only. It does not call `gh` |
| `--remote-only` | Run the remote phase only. It cannot be combined with `--local-only` |

### What it does

1. `git fetch --prune origin`, then `git ls-remote --heads origin`. If `origin` cannot be listed, nothing is deleted.
2. **Local phase.** A local branch that has no branch of the same name on `origin` is deleted with `git branch -D`.
   If the branch has commits that no `origin` branch has, the plan line carries a warning. The branch is still deleted.
3. **Remote phase.** For each branch on `origin`, `gh pr list --head <branch> --state all` is read. The branch is
   deleted with `git push origin --delete <branch>` only when it has **no open pull request and at least one closed or
   merged pull request**. A branch that never had a pull request is kept. Pull requests from forks are ignored.

These branches are never deleted, in both phases: the current branch, the trunk branch (`git.trunkBranch` or the
detected trunk, see [`publish-release`](#automata-git-publish-release)), `develop`, `master` and `main`.

The remote phase can leave a local branch behind (its remote branch is now gone). The next run removes it.

### Output

One line per branch: the action, the scope, the branch and the reason.

```
Plan:
  delete       local  feature/old (no origin branch) [warning: 2 unpushed commit(s) will be lost]
  keep         local  develop (protected branch)
  delete       remote feature/done (closed pull request #41)
  keep         remote feature/wip (open pull request #44)
  keep         remote feature/idea (no pull request)
```

With `--dry-run` the word `delete` reads `would delete`.

### Azure DevOps mode

With `remoteType` set to `azdo` the remote phase is refused (see [azdo-gap.md](azdo-gap.md)). Use `--local-only`.

### Exit codes

| Code | Meaning |
|---|---|
| `0` | The run is complete, a dry run, or you answered no |
| `1` | A deletion failed, a pull request lookup failed (the branch is kept), `origin` could not be reached or listed, no terminal and no `--yes`, or the options conflict |

A failure on one branch does not stop the other branches.

---

## `automata git rebase-prs`

Bring every open pull request up to date with its base branch. Intended for cron, like `do-work`. Needs `git` and the
[`gh` CLI](https://cli.github.com/).

```bash
automata git rebase-prs                 # rebase every pull request that is behind its base
automata git rebase-prs --dry-run       # report what would be rebased; push nothing
automata git rebase-prs --pr 42         # one pull request
automata git rebase-prs --max-prs 5     # at most five pull requests that need a rebase
automata git rebase-prs --no-fetch      # do not run git fetch origin first
```

### Options

| Option | Meaning |
|---|---|
| `--dry-run` | Report what would happen. No worktree, no push, no label, no comment, no lock. |
| `--no-fetch` | Skip `git fetch origin`. The refs already in this clone are used. |
| `--pr <number>` | Handle only this open pull request. |
| `--max-prs <number>` | Stop after this many pull requests that needed a rebase. Skipped and up-to-date pull requests do not count. `0` (the default) means no limit. |

### What it does

For each open pull request, in number order:

1. **Skip** it, with a reason, when it is
   - `fork`: the head is in another repository. Automata cannot push there.
   - `draft`: unless `git.rebasePrs.includeDrafts` is `true`.
   - `not-owned`: the author is neither [`agentUser`](config.md#automata-config-set-agent-user-value) nor the login `gh` is authenticated as (compared without regard to case). Automata force-pushes only the branches it owns.
   - `protected`: the head branch is the `doWork.baseBranch`, a `doWork.protectedBranches` entry, the trunk of `origin`, or the base of any listed pull request, for example a `main` to `develop` back-merge. Automata never rewrites these branches.
   - `ref-missing`: `origin/<head>` or `origin/<base>` is not in this clone.
   - `up-to-date`: `origin/<head>` already contains `origin/<base>`.
2. **Rebase** the head in a detached `git worktree` under the system temporary directory, onto `origin/<base>` of that
   pull request. The strategy is the one `do-work` uses (`--no-reapply-cherry-picks`). This checkout is never touched.
3. **Push** a clean result with `git push --force-with-lease=refs/heads/<head>:<old sha> origin HEAD:refs/heads/<head>`.
   If someone pushed to the branch after the fetch, the push is refused and the pull request is `failed`.
4. On a **conflict**, run the executor (`doWork.executor`, `doWork.models`, `doWork.effort`) inside the worktree with the
   conflict prompt and the list of conflicted files. The model edits files only: Claude runs with `Read`, `Edit`, `Write`, `Glob` and `Grep` (no shell, no web tools, no GitHub token in its
   environment), and Codex runs in the `workspace-write` sandbox (writes stay in the worktree, no network). Automata runs `git add` and
   `git rebase --continue`. A later commit can conflict again; every resolution is one attempt.
5. Run `git.rebasePrs.testCommand` in the worktree when it is set.

### When a pull request is blocked

A pull request is **blocked** when the model leaves a conflict marker (`<<<<<<<` or `>>>>>>>`; the length that the `conflict-marker-size` attribute of the file sets, read before the model runs), the executor fails, the
test command exits non-zero, `git.rebasePrs.maxAttempts` resolutions are spent, or git stops with no conflicted file.
Automata then runs `git rebase --abort`, pushes nothing, adds the label `rebase-blocked` and posts one comment that names
the reason. A pull request that already has the label gets no second comment. A later successful rebase removes the
label. The comment is posted before the label, so a failed comment is retried on the next run. Secrets in the test
output are masked before the comment is posted.

One pull request that blocks or fails does not stop the others.

### The run lock

The command takes the `do-work` run lock for its run, so a `do-work` tick cannot start while it works. When `do-work`
(or another `rebase-prs`) holds the lock, the command prints that and exits 0 without work. A lock that looks alive but
is older than `doWork.lockStaleMinutes` exits 1, as `do-work` does. A value of `doWork.lockStaleMinutes` that is not a
positive integer stops the command with exit 1. On `SIGINT` or `SIGTERM` the command starts no further pull request,
stops the executor and the test command, aborts the rebase, removes the worktree, then releases the lock and exits 130.
If a child process cannot be confirmed gone, the lock stays and a temporary worktree can remain; `git worktree prune`
removes its record.

Before it pushes, the command reads the pull request again. A pull request that is now closed, a draft (unless
included), not owned or retargeted is skipped (`changed`). The rebase runs with `rebase.updateRefs` off, so no other
local branch moves. All `gh` calls are scoped to the repository of `origin`, whatever `GH_REPO` says.

### Configuration

Keys under `git.rebasePrs` in `.automata/config.json`. See [config.md](config.md#gitrebaseprs).

### Output

One line per pull request:

```
#12 feature/a: rebased and pushed (1 conflict resolution(s))
#13 feature/b: skipped (up-to-date)
#14 feature/c: blocked, The model left conflict markers in a file.
```

### Exit codes

| Code | Meaning |
|---|---|
| `0` | Every pull request was rebased, skipped or (in `--dry-run`) reported; or the run lock was held. |
| `1` | A pull request was blocked or failed, `git fetch` failed, `gh` failed, or the owner could not be determined. |
