# Changelog

All notable changes to `automata-cli`, newest first. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project follows
[semantic versioning](https://semver.org/spec/v2.0.0.html).

The version headings come from the git tags on `master`, not from `package.json` — that field stays at `0.1.0` and is
rewritten by CI at publish time. Entries for `0.2.0` through `0.6.0` were reconstructed from git history after the fact;
see [docs/maintenance.md](docs/maintenance.md#changelog) for how to keep this file current from here on.

## [Unreleased]

## [0.17.0] - 2026-12-14

### Fixed

- Update `ws` to 8.23.2 to address production dependency security advisories. The full and production npm audits report
  no vulnerabilities.

### Changed

- Refresh `cross-spawn`, `minimatch`, ESLint, SonarJS, and TypeScript-ESLint dependencies.

## [0.16.0] - 2026-12-14

### Added

- `automata git publish-release --resume` finishes a gitflow release whose `release/<version>` branch already exists,
  without creating or deleting the branch. It then checks that `origin` has the trunk and the tag and that the release pull request is merged,
  and refuses to resume when the pull-request state cannot be read.

### Changed

- `publish-release` refuses, before any change, when `release/<version>` already exists and `--resume` is not given.
- In the gitflow flow, `publish-release` no longer uses `develop` as the release trunk because `origin/HEAD` points
  to it. It uses the single `main` or `master` on `origin`, or refuses and asks for `git.trunkBranch`.

## [0.15.0] - 2026-11-07

### Added

- CI publishes a build of a pull request to npm under the tag `pr-<number>` when someone starts the CI workflow by
  hand on the branch of the pull request (`gh workflow run ci.yml --ref <branch>`), for example
  `npm install -g automata-cli@pr-184`. A pull request event does not publish. A push to a branch with an open
  pull request to `master` or `develop` does not publish either, so one commit does not go out twice.
- `automata git clean-branches` deletes the local branches that have no `origin` branch and the `origin` branches
  whose pull requests are all closed or merged. It prints the plan and asks first; `--yes`, `--dry-run`,
  `--local-only` and `--remote-only` change that. The current branch, the trunk, `develop`, `master` and `main` are
  never deleted. See `docs/git.md` (#183)

### Fixed

- `conductor` no longer writes a reply that a person already answered on the same item. A message of an allowed
  user on the issue or on its pull request, written after the agent's message or the Copilot thread, now counts as
  the answer on every conversation of the item. Copilot does not count as that person.
  An issue description does not count as an answer, and an answer to an older agent message does not silence a
  Copilot thread that arrived after it.
- `conductor` retries a rebase or CI-fix request that stopped on `NEEDS-HUMAN:` once a person removes the
  `conductor-blocked` label. Before, the stop note counted as a request already made for that head commit, so only
  a new push re-armed the check. A stop note no longer counts toward `conductor.maxRepliesPerItem`.

## [0.14.0] - 2026-11-05

### Added

- `do-work` keeps its prompt within a token budget. When the estimated size is above `doWork.maxPromptTokens`
  (default `100000`, set with `config set do-work-max-prompt-tokens`), the oldest conversation messages are left
  out and a marker says how many. The frame, the new messages and the review threads are kept; if they alone are
  too large, no run starts and the marker comment says why. See `docs/do-work.md` (#176)

- `automata conductor config [<id>] set|get|unset|list` sets `copilot-review-rounds` (an integer, 0 is off) and
  `copilot-review-type` (`balanced` or `lite`; stored, but not supported yet, so not sent to GitHub), for one item or
  for all. With rounds set, the conductor asks Copilot for a review of each pull request, waits for it, lets the agent
  fix the comments, asks again up to the number of rounds, and holds back `conductor-ready` until the rounds are done.
  See `docs/conductor.md` (#172)
- `automata git request-copilot-review [<pr>]` asks Copilot to review a pull request. See `docs/git.md` (#172)
- `automata git rebase-prs` rebases every open pull request that is behind its base branch, in a temporary worktree,
  and pushes with `--force-with-lease`. The configured executor resolves conflicts. A pull request it cannot rebase
  is left unchanged, gets the label `rebase-blocked` and one comment. Options `--dry-run`, `--no-fetch`, `--pr` and
  `--max-prs`; config keys `git.rebasePrs.{prompt,maxAttempts,testCommand,includeDrafts}` and
  `automata config set git-rebase-prs-*`. See `docs/git.md`. (#128)
- `automata conductor` applies the label `conductor-ready` to a watched pull request (or one linked to a watched
  issue) that is open, not a draft, free of merge conflicts, has no unresolved review thread and has only green
  checks. It removes the label when one of these stops being true. It posts no comment. See `docs/conductor.md`

- The conductor reads the thread of a story child before it starts the child. When the agent spoke last, a model run
  answers as the conductor user (new `conductor.prompts.child`), then the child is labelled; when an allowed account
  spoke last, the child waits; the fixed start comment is posted only for a child with no comment. A model that needs
  a person (`NEEDS-HUMAN:`) posts nothing and its question is printed. See `docs/conductor.md` (#173)

### Changed

- `do-work` passes the prompt to Claude and Codex on stdin instead of as a command-line argument. A long conversation
  no longer fails with `E2BIG`, and the 96 KiB refusal ("the composed prompt is … KiB") is removed. `--dry-run` now
  prints the command with `< <prompt file>`, where the prompt file is written under the system temporary directory
  (one fixed name for each item and turn). `--dry-run --json` gains `promptFile`, and `args` ends in a bare `-p` (or
  `-` for Codex). (#40)

### Fixed

- The conductor prompt tells the model to run `gh` and `git` commands exactly as written. A project rule that
  prefixes commands (for example with `rtk`) no longer makes the run refuse every command (#163).
- The conductor posts its own replies. The model only writes the reply (or `NEEDS-HUMAN: <question>`); the
  conductor posts it with its own `gh` call and adds the marker. A refused `gh` permission can no longer block a
  reply, and a run that prints no answer fails with `the model produced no answer`. `do-work` is not changed (#179).

## [0.13.0] - 2026-10-19

### Added

- The conductor can drive a parent story: it works through open child issues in order, waits for each child to close,
  stops when a child is blocked, and closes the parent when all children are complete. (#153)

### Fixed

- A watched pull request is no longer silenced by its watched issue when that issue is `conductor-blocked` or at the
  reply limit. The pull request is decided on its own, so Copilot review threads on it get a reply. (#161)

## [0.12.0] - 2026-10-18

### Added

- `implement-next` works in Azure DevOps mode (`remoteType: azdo`, azdo-cli 0.22.0 or newer). It finds work items with
  `azdo list-items` (`label` is a tag, `assignee` is Assigned To), assigns the chosen one, posts a `working` comment,
  and after the run edits that comment, links the pull request with `AB#<id>` and, with `--ask-copilot-review`, adds
  `agentUser` as reviewer. The prompt tells the agent to open the pull request with `azdo pr open`. The `automata config`
  wizard shows Azure DevOps wording for the discovery technique. See `docs/implement-next.md`

### Changed

- The conductor watch list moved from `conductor.watch` in `.automata/config.json` to `.automata/conductor-watch.json`,
  which is gitignored, so `conductor add`, `remove` and the tick's pruning no longer make `git status` dirty. If the new
  file does not exist, the old `conductor.watch` entries are copied into it once; `config.json` is not rewritten and the
  old key is ignored after that. See `docs/conductor.md` and `docs/config.md`

### Fixed

- The conductor now counts its rebase and CI-fix markers from the allowed users, the accounts it posts as, and not
  from the agent account. Before, a request was not seen on the next tick and could repeat without reaching the limit.
  Its read-only run may also use `gh run view`, so the model can read the logs of a failed check

### Added

- The conductor can drive a parent story. `conductor add <parent>` reads its sub-issues, or the task list in its body,
  and stores it as a story. At each tick the conductor applies the discovery label (or assignee) to the first open
  child that has no pull request, waits until that child is closed, then starts the next. A child with the
  `conductor-blocked` label stops the story. When all children are closed, the conductor closes the parent. `conductor
  list` and `conductor --check` show the children and their states. The started child and its pull requests get the
  ordinary conductor processing. See `docs/conductor.md`
- The conductor has a CI-fix check that runs even on an item with the `conductor-blocked` label: when a watched pull
  request has a failed check and no check is pending, the conductor asks the agent to fix the build. The instructions
  are configurable with `conductor.prompts.ciFix` (`automata config set conductor-prompt ciFix`, and a wizard screen),
  and `conductor.ciFix.enabled` switches the check off. It waits for the rebase check on a conflicting pull request,
  runs once per head commit, and has its own limit, `conductor.maxRepliesPerItem`. See
  [docs/conductor.md](docs/conductor.md#ci-fix-check)
- The conductor has a rebase check that runs even on an item with the `conductor-blocked` label: when GitHub reports
  a merge conflict on a watched pull request, the conductor asks the agent to rebase. The request is configurable
  with `conductor.prompts.rebase` (`automata config set conductor-prompt rebase`, and a wizard screen). It runs once
  per head commit and has its own limit, `conductor.maxRepliesPerItem`. See
  [docs/conductor.md](docs/conductor.md#rebase-check)
- `automata conductor --verbose` traces every `git` and `gh` call, shows the steps of the model run and lists the tool
  calls that the run was denied, so a `denied by permissions` block shows which command was refused
- `do-work` finds a Claude Code login failure (for example `Failed to authenticate: OAuth session expired and could
  not be refreshed`) and blocks the tick with the reason `claude-auth`. It tells the user to run `claude /login`
  again, does not start the Claude-based redaction pass, posts the comment once, and shows the problem in
  `--check`. The detection also works when `doWork.postRunLog` is `false`; the output is then not posted. See
  [docs/do-work.md](docs/do-work.md#claude-login-failure)
- `automata conductor --automatic [--interval <seconds>]` runs the tick in a loop in the foreground (default 60 s)
  and exits 0 when no open item is watched. The conductor also answers open Copilot review threads: it tells the
  agent to fix each comment and resolve its thread, unless the agent is working. See
  [docs/conductor.md](docs/conductor.md#automatic-mode)

### Fixed

- The conductor no longer asks for a reply while a `do-work` run is in flight: the `automata do-work: working…` marker
  is not counted as an agent message that waits for an answer, and the item is skipped with the new reason
  `agent-working`. See `docs/conductor.md`
- The conductor now creates the `conductor-blocked` label when `gh` reports it only as `'conductor-blocked' not found`,
  instead of failing the tick without recording why it stopped

## [0.11.0] - 2026-10-07

### Added

- `automata conductor` stops on its own so it is safe to run unattended: `conductor.maxRepliesPerItem` (default 5)
  caps the replies per watched item, a model that prints `NEEDS-HUMAN: <reason>` makes the tick label the item
  `conductor-blocked` and stay silent, and closed or merged items are left alone. `--check` and `--dry-run` show
  both rules. A pull request linked to a watched issue gets no separate reply. See
  [docs/conductor.md](docs/conductor.md#loop-safety)
- In Azure DevOps mode, `git get-pr-comments` (and `--json`) and `execute-prompt fix-comments` list the unresolved
  (`active` or `pending`) file-anchored review threads of the PR, in the same output shape and with the same exit
  codes as GitHub mode. General threads and system comments are left out; the author is a display name. See
  [docs/git.md](docs/git.md#azure-devops-mode-1).
- In Azure DevOps mode, `git get-pr-info` (and `--json`) lists the PR's checks with the same symbols and exit codes
  as GitHub mode, fails when Azure DevOps cannot retrieve the checks, and runs the SonarCloud enrichment for a
  SonarCloud check. The state mapping is in [docs/git.md](docs/git.md#azure-devops-mode).
- The default `do-work` build and orphan prompts tell the agent to resolve the review threads it fixed, so Copilot
  threads no longer stay open after a fix.
- `automata conductor`, the skeleton of the conductor role (epic #114): it loads the `do-work` configuration, exits 1
  unless `gh` is authenticated as a user listed in `allowedUsers` who is not `agentUser`, and takes its own run lock
  (`.automata/conductor.lock`) so it runs next to `do-work`. See `docs/conductor.md`
- When a `do-work` agent run finishes without posting an answer, `do-work` now asks the same executor to write the
  answer from the run transcript, posts it on the issue or pull request, and verifies it before deleting the marker;
  any failure keeps the existing notice and adds why recovery did not help. See `docs/do-work.md`
- `automata conductor add|remove|list` manage a watch list stored as `conductor.watch` in `.automata/config.json`;
  `add` applies the discovery label (or assigns the `issueDiscoveryValue` login) and follows an issue's linked PR, and each tick drops
  closed issues and closed/merged PRs from the list, logging each removal. See `docs/conductor.md`

- `conductor.prompts.issue` and `conductor.prompts.pr` configure the instructions for the conductor on a watched issue
  and a watched pull request (inline text or a `.md` file in `.automata/`, built-in defaults), set with
  `automata config set conductor-prompt <issue|pr> <value>` or the wizard's `Prompts` menu. The thread assembly that
  uses them (issue, pull requests, review threads, CI status) feeds each conductor tick. See `docs/conductor.md`
- `automata conductor` now answers each watched item whose newest message is the agent's: it runs Claude
  read-only and the model posts the reply as a comment with `gh ... --body-file -`. A run that posted nothing is
  detected and makes the tick exit 1. New keys `conductor.executor`, `conductor.models` and `conductor.effort`, set with
  `automata config set conductor-executor|conductor-model|conductor-effort`. No approve and no merge. The Claude run reads
  only inside the working directory and cannot aim `gh` at another repository. `conductor.executor` `codex` is refused. See
  `docs/conductor.md`
- `automata conductor --check` prints a read-only report of what a tick would do — the configuration, the run lock,
  the watch list with the entries a tick would drop, and the reply decision per conversation — and exits 1 on a
  problem. `automata conductor --dry-run` runs the model for the reply a tick would post for each watched item and prints it instead of
  posting it (the `codex` executor is refused); it takes no lock and changes no watch list. The two options cannot be combined. See `docs/conductor.md`

### Changed

- The default `do-work` issue-discuss prompt now tells the model to post its reply with `gh issue comment` / `gh pr comment`
  `--body-file`, and states that printing to stdout is not a posted reply. See `docs/wiki/Prompts.md`
- In Azure DevOps mode, `git get-pr-info` and `git finish-feature` check that `azdo` is installed, at least 0.20.0 and
  authenticated before calling it, and fail with a clear message otherwise; they also reject an `origin` that is a
  GitHub URL. See `docs/azdo-gap.md`

## [0.10.0] - 2026-09-30

### Added

- When a `do-work` agent run posts no answer, the comment now carries the turn, exit code or signal, duration, whether
  a branch, pull request or commit appeared, and a redacted 4 KB excerpt of the agent's last output in a `<details>`
  block, filtered a second time by the executor that ran the turn (`claude -p` / `codex exec`) to drop anything that
  still looks secret; if that call fails the excerpt is withheld and only the error is posted. The full transcript is saved to `.automata/runs/` and only its file name is posted. `doWork.postRunLog`
  (default `true`, also `automata config set do-work-post-run-log` and the wizard) turns it off. See [docs/do-work.md](docs/do-work.md#diagnostics-when-no-answer-was-posted).

### Fixed

- `do-work` writes its operation logs to `automata-<uid>/` under the system temp directory when the parent of the working
  directory is not writable (e.g. `/workspaces` in a devcontainer), so `do-work --check` no longer exits 1 for it

### Changed

- Every "not supported" message for Azure DevOps (`get-pr-comments`, `fix-comments`, `check-issue`, `implement-next`,
  `do-work`) now reads `<command> is not supported for Azure DevOps.` and links [docs/azdo-gap.md](docs/azdo-gap.md).

## [0.9.0] - 2026-09-27

### Added

- `automata do-work` renders the full six-section health report — the one `--check` builds — whenever a tick exits
  having done nothing, headed by what blocked it. The five triggers are a held run lock, an unusable configuration,
  a pre-flight that did not prepare the checkout, no candidate picked up, and items selected but none reaching the
  executor. The text form goes to stderr; `--json` carries it under a `blocked` key on the object already written to
  stdout. It makes no GitHub call and no fetch, and never changes an exit code. See
  [docs/do-work.md](docs/do-work.md#when-a-tick-does-nothing).
- `doWork.dumpOnBlock` (default `true`) turns that report off, via
  `automata config set do-work-dump-on-block <true|false>` or the wizard's new *Do Work → Report on a Blocked Tick*
  screen.
- `do-work --verbose` shows the work behind a report: a `Commands` block listing every `git` and `gh` invocation with
  its duration and exit code (`-1` for one that never started), plus the discovery query as sent and every candidate
  considered before the discovery filter narrowed it — with a pass that `--issue` or `--pr` turned off reported as not
  run rather than as an empty result. It applies to `--check` and to a blocked-exit dump, which fills it from the pass
  the blocked tick already made rather than querying GitHub again, and adds a top-level `trace` array to the JSON
  payload.
- A tick now publishes a heartbeat while it holds the run lock — phase, item *n* of *m* with its subject, and the
  executor with the time its run started. `--check` renders it under `Run lock`, so a slow tick and a wedged one are
  finally distinguishable. It lives in `.automata/automata-heartbeat.json`, beside the lock rather than inside it, and
  is bound to the lock's token so a file left by a dead holder reads as absent. Add the path to your repository's
  ignore rules, as for `.automata/automata.lock`.
- The run lock records the holder's working directory, and `Run lock` prints it. When it differs from the checking
  process's, the report states both derived operation-log directories and raises it as a problem — the logs live in
  `dirname(cwd)`, so a tick launched from elsewhere writes its history where nobody is looking.
- `Recent ticks` now always states the operation-log directory, that it is the parent of the current working
  directory, and whether it is writable; a directory a tick cannot write to is a problem.
- Every problem in the report can name one command that investigates it further, printed as `try: <command>` under it
  and emitted as a `command` field in `--json`. A problem with no single investigating command carries `null`.
- `automata git publish-release` supports trunk-based repositories that only have `main` or `master`. The trunk flow
  runs from the trunk branch. It creates an empty `chore(release): <version>` commit, tags it, and pushes the trunk
  and the tag together with `git push --atomic`, so a CI that publishes from the trunk push sees the tag on `HEAD`.
  The flow is detected (gitflow when `origin` has a `develop` branch, trunk otherwise) and printed as
  `Release flow: …`. Pin it with the new `git.releaseFlow` key, through
  `automata config set git-release-flow <gitflow|trunk>` or the wizard's `Git` screen. See
  [docs/git.md](docs/git.md#the-release-flow-is-detected-not-assumed).

### Fixed

- `do-work --check` no longer reports a problem when the run lock is held and no tick has ever been recorded. The
  execution log is written when a tick *ends*, so a first tick still in flight legitimately has no line yet — the
  report stated the two facts side by side and called the second a fault. An execution log that could not be *read*
  stays a problem, because a live tick explains an empty file and nothing about a permissions failure.

## [0.8.1] - 2026-09-21

### Added

- `automata git publish-release` refuses to release a version `CHANGELOG.md` does not document. It looks for a
  `## [X.Y.Z] - YYYY-MM-DD` heading matching the version and stops before any branch, merge or tag is created if
  there is none — in `--dry-run` too. A repository with no `CHANGELOG.md` is not subject to the check. See
  [docs/git.md](docs/git.md#the-changelog-precondition).

### Fixed

- The `0.8.0` release is recorded below. It was tagged with its entry still under `Unreleased`, which failed the
  changelog structure test on every branch and, because CI's build gates the publish job, kept the release itself off
  npm. `0.8.0` is therefore a tag with no npm release, and `0.8.1` is the version that carries its contents there: an
  upgrade from `0.7.0` gets everything listed under both headings.

## [0.8.0] - 2026-09-18

### Fixed

- The executor's command is resolved against `PATH` the way `spawn` resolves it: only a regular file with an
  execute bit counts. A directory sharing the name, or a mode-644 file left behind by a half-finished install,
  is now skipped instead of being launched and failing with `EISDIR` / `EACCES`.
- `automata git publish-release` no longer assumes the release branch is a local `master`. It resolves the trunk name
  from `origin` (an explicit `git.trunkBranch` setting, then `origin/HEAD`, then the remote's advertised HEAD, then a
  probe of `main`/`master`), fetches tags before inferring a version, and reads that version from `origin/<trunk>` — so
  a clone that only checked out `develop`, and a repository whose trunk is called `main`, both work.
- `do-work` recovers from a pull-request branch that has diverged from its remote because the same change reached the
  remote under a different sha. When every local-only commit is already on the remote as an equivalent patch, the
  branch is rebased onto the remote instead of being skipped as `pull-failed` on every tick forever. A branch holding
  a commit that is genuinely unpushed, or a merge commit, is still refused and left untouched.
- The `pull-failed` skip message now says how many commits are unpushed and gives the `git log origin/<b>..<b>`
  command to inspect them.
- A fast-forward that fails on a head branch holding nothing the remote does not — a stale `index.lock`, an
  unwritable ref, a hook that rejected the pull — is no longer reported as a divergence. The skip message names
  git's own error as the cause and no longer offers a `git reset --hard` for commits that do not exist.
- A rebase that was already in progress in the checkout is never aborted by `do-work`. The state is checked before
  the automatic rebase starts, and the item is skipped as `pull-failed` instead, so a paused manual rebase with a
  clean tree is left exactly as it was. An interrupted `git am`, which git keeps in the same `rebase-apply`
  directory, is likewise no longer mistaken for a rebase.
- The automatic rebase names `--no-reapply-cherry-picks`, so a repository with `rebase.reapplyCherryPicks` set no
  longer replays the commits that were established as already upstream. The branch is checked against the remote tip
  afterwards, and a rebase that reported success without landing there is reported as `pull-failed` rather than
  logged as synchronized.
- A `pull-failed` whose divergence could not be read at all — `git cherry` failed on a broken ref or an unreadable
  object — no longer claims the branch has diverged nor offers `git reset --hard` as the remedy. It says what could
  not be established and leaves the branch untouched.
- A pull-request branch this checkout has never seen is reported as `tracking-branch` in the operation log even when
  `git checkout` guessed it into existence from the remote-tracking ref, instead of being logged as a fast-forward of
  a branch that did not exist.

### Added

- `do-work --check`: a read-only health report for the autonomous loop — run lock, tick history, last work records,
  repository state, per-candidate GitHub selection and environment — exiting `0` when it found no problem and `1` when
  it did. `--no-fetch` makes it run without any network call, and `--json` emits the whole report as one document.
  See [docs/do-work.md](docs/do-work.md#checking-the-loops-health).
- `git.trunkBranch` in `.automata/config.json` pins the branch `publish-release` releases to, settable with
  `automata config set git-trunk-branch <name>` or the wizard's new `Git` screen. Unset by default.
- `publish-release` now refuses to run when a local trunk branch is behind `origin/<trunk>`, rather than silently
  fast-forwarding it, and prints which branch it resolved and where the name came from.
- A new `rebase-conflict` skip reason for a pull-request branch whose automatic rebase conflicted. The rebase is
  aborted first, so the branch is back on the tip it started from and the next tick does not see a conflicted index as
  a dirty working tree. It means a conflict and nothing else: a `git rebase` that git refused before replaying
  anything — a pre-rebase hook, a locked ref — is reported as `pull-failed` with `the rebase never started`, since
  there is no conflict to resolve and nothing to abort. The conflict detail carries git's stdout as well as its
  stderr, so the `CONFLICT (content): Merge conflict in <file>` lines reach the operator.
- The operation log keeps the synchronization strategy on an item that failed *after* its branch was moved, so a
  reset or a rebase is never lost from the log because a later GitHub call threw.
- The operation log records how each branch was synchronized: a `sync=` field per item in `automata-work.log`, and a
  `sync=<strategy>:<count>` summary in `automata-execution.log` whenever an item needed more than a fast-forward or
  could not be synchronized at all.

### Changed

- Every pull `automata` performs now names its strategy on the command line, so nothing depends on the machine's
  `pull.rebase` / `pull.ff` git configuration. In particular `git finish-feature` now runs `git pull --ff-only`
  instead of a bare `git pull`, which on a machine with no strategy configured failed with
  `Need to specify how to reconcile divergent branches`.
- Development dependencies refreshed: `@types/node` 26.6.1, `prettier` 3.9.7, `vitest` 5.0.1. `npm audit` reports no
  vulnerabilities.

## [0.7.0] - 2026-09-16

### Added

- `do-work` claims an issue and its pull request only when they are unassigned, so a human already working on an item
  is never taken over.

### Fixed

- `do-work` pre-flight rescue no longer gives up when a stale run lock is ignored, and now reports what each pre-flight
  step actually did instead of failing silently.
- The rescue branch is named consistently in the output, the operation log and the docs.
- The `do-work` plan line now says explicitly that an orphan pull request is not claimed.

### Changed

- Dependabot is restricted to security updates only. There is deliberately no `.github/dependabot.yml`: version
  updates re-proposed the majors this project holds back on purpose.

## [0.6.0] - 2026-09-10

### Added

- `do-work` gained a pre-flight repository hygiene pass — rescue an abandoned branch, pull, prune merged branches —
  before it picks up work.
- `do-work` writes an operation log, so a tick's decisions can be reconstructed afterwards.
- `do-work` handles orphaned pull requests: open PRs that close no issue in the repository are picked up as their own
  turn kind.
- `--effort` on every AI-invoking command, plus a `doWork.effort` config key.
- The executor and the model can be chosen from the triggering message, so a comment can ask for Codex or a specific
  model.

### Changed

- **Node.js 22.12 or newer is required.** Earlier releases documented Node 18+/20+; the dependency refresh moved the
  floor, set by `commander@15` and `ink@7`. See [docs/maintenance.md](docs/maintenance.md#supported-nodejs-versions).
- All direct dependencies were refreshed and the plugin and devcontainer setup was updated.

### Fixed

- The Codex TOML override is escaped correctly, configured effort is trimmed, and the test stubs were hardened.

### Security

- All 9 outstanding dependency advisories were cleared, and the SonarCloud security findings and code smells — including
  the duplicated `curl` TLS flags — were resolved.
- The supported-versions section of the security policy was revised.

## [0.5.0] - 2026-09-09

### Added

- `do-work`, the autonomous orchestrator: one tick finds the open issues whose newest authorized message has not been
  answered and answers them.
- `execute-prompt check-issue`, which reports whether an issue has new messages to respond to.

### Changed

- Spec Kit was updated, and the Claude skills under `.claude/skills/` are now exposed to Codex through symlinks so both
  agents see the same set.

## [0.4.0] - 2026-04-08

### Added

- `implement-next` selects across multiple issues, with `--take-first` and `--limit`.
- `execute` replaced the `test` command group and gained `--with`, `--silent` and `--model`.

### Changed

- The AI options (`--with`, `--model`, `--silent`, `--push`) are unified across every AI-invoking command.
- `execute-prompt` parameters were normalized so all prompts take the same shape.
- An issue and the pull request that implements it are linked and tracked together.

### Fixed

- Review feedback on the AI options and on the PR-linking feature was addressed.
- The test phase was sped up.

## [0.3.0] - 2026-04-01

### Added

- A `test` command group that invokes Claude Code.
- `--codex` on `implement-next`, and a `test codex` command, so Codex can be used as the executor.
- SonarCloud integration, an expanded config wizard and the `execute-prompt` command.
- `get-pr-info` reports actionable SonarCloud failure detail: gate violations, issues, and security hotspots with
  location, rule and remediation.
- A security policy (`SECURITY.md`).

### Changed

- Prompt configuration is stored as `.md` file references under `.automata/` instead of inline strings, so prompts can
  be edited as ordinary files.
- The checkout action in CI was bumped to v6.

### Fixed

- The test suite no longer deletes a real `.automata` configuration.
- Several `implement-next` bugs.

## [0.2.2] - 2026-03-31

### Security

- Published artifacts carry build provenance attestation.

## [0.2.1] - 2026-03-31

### Changed

- A clearer readme for the npm package page.

## [0.2.0] - 2026-03-31

### Added

- `config` — an ink-based configuration wizard, plus `config set type`.
- `git get-pr-info` and `git finish-feature`.
- `git get-pr-comments`, listing the open GitHub review comments.
- `git publish-release`, the full GitFlow release sequence.
- `get-ready`, which discovers a GitHub issue and hands it to Claude Code.
- `get-pr-info` lists each check with its pass/fail status and the failure detail.
- Azure DevOps remotes are recognised, with the gaps documented in [docs/azdo-gap.md](docs/azdo-gap.md).

### Fixed

- Version calculation when the repository has no tags yet.

## [0.1.0] - 2026-03-29

### Added

- Initial project setup.
- Basic CLI structure with commander.js.
