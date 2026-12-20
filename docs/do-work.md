# automata do-work

Run one tick of the autonomous loop over the repository in the current directory.

A tick finds the open issues whose newest message from an **authorized account** the agent has not answered — on the issue or on its pull request — and answers them, one model run each. A second pass then does the same for the open pull requests that close **no** issue of this repository, so a dependency bump can be rebased, diagnosed or reported on without an issue existing for it. It is designed to be run from cron in a disposable VM or container.

For the process itself — the trust model, how an issue travels from a description to a merged pull request, how to set the harness up and operate it — read the [wiki](wiki/Home.md). This page is the command reference.

> **`do-work` runs the executor with permission prompts bypassed.** An unattended run cannot answer a prompt. Run it only in an isolated, disposable environment. See [wiki/Operations.md](wiki/Operations.md).

```bash
automata do-work                    # one tick
automata do-work --dry-run          # show the work plan, change nothing
automata do-work --issue 42         # restrict the tick to one issue
automata do-work --pr 61            # restrict the tick to one orphan pull request
automata do-work --json             # machine-readable plan and outcomes
automata do-work --check            # read-only health report: is the loop working?
```

---

## Options

| Option | Description |
|---|---|
| `--with <executor>` | Executor to use: `claude` or `codex`. Default: `doWork.executor`, else `claude`. |
| `--model <string>` | Model identifier passed to the executor, overriding the configured default for it. Default: `doWork.models.<executor>`, else the executor's own default. |
| `--effort <level>` | Reasoning effort passed to the executor, overriding the configured default for it. Default: `doWork.effort.<executor>`, else the executor's own default. |
| `--issue <number>` | Process only this issue, and skip the orphan-pull-request pass. Detection rules still apply; a warning is printed if the issue does not match the discovery filter. |
| `--pr <number>` | Process only this pull request, and skip the issue pass. It must be an open pull request that closes no issue of this repository, otherwise the tick exits 1. A warning is printed if it does not match the discovery filter. Given together with `--issue`, both passes run, each restricted to what was named. |
| `--limit <n>` | Maximum **issues** to fetch (default: `10`). A note is printed when the result was truncated. It does not bound the orphan pass, whose candidates come out of the pull-request query that is always read in full. |
| `--max-runs <n>` | Maximum **model runs** this tick — an item skipped for a dirty tree, a failed marker, or because it stopped being actionable does not consume a slot. Remaining items are reported as `deferred`. The issue items and the orphan pull-request items share this one budget, and the issues are offered it first. Default: `doWork.maxRunsPerTick`. |
| `--dry-run` | Print the pre-flight plan and the work plan, then a summary and the exact command that would be launched for each item, and stop. Nothing is rescued, pruned, pulled, assigned, posted, edited, deleted, checked out or invoked. The one thing it writes is a prompt file under the system temporary directory — see [Inspecting a tick without running it](#inspecting-a-tick-without-running-it). |
| `--check` | Print a read-only health report for the loop and exit — see [Checking the loop's health](#checking-the-loops-health). Exits `0` when it found no problem, `1` when it did. Cannot be combined with `--dry-run`. |
| `--no-fetch` | With `--check`: make **no network call at all** — no `git fetch` and no `gh` query. Ahead/behind is reported from the last fetch, and the selection section does not run. |
| `--verbose` | Show the work behind the report: every `git` and `gh` invocation with its duration and exit code, the discovery query as sent, and every candidate considered before the discovery filter narrowed it. Applies to `--check` and to a [blocked-exit dump](#when-a-tick-does-nothing). |
| `--json` | Emit the plan and per-item outcomes as JSON on stdout; human-readable progress goes to stderr. With `--check`, emits the whole report as one JSON document. |
| `--silent` | Suppress step-by-step Claude output. Affects printing only — the executor is always spawned the same way, so the command `--dry-run` shows is what runs. Ignored by Codex. |

The directive in the newest triggering message takes precedence over the command-line options, which take precedence over the `doWork` configuration section, which takes precedence over the built-in defaults. Only the executor and the model can be named in a message; the reasoning effort follows whichever executor ends up running — see [Steering one turn from a message](#steering-one-turn-from-a-message).

### Executor, model and effort defaults

`do-work` always invokes the executor with **permission prompts bypassed** — an unattended run cannot answer a prompt, so there is no option to change this. It defaults to **Claude**, and Codex is selected with `--with codex` or `doWork.executor`.

Model defaults are held **per executor**, because a Claude model identifier is not a valid Codex model and vice versa:

```json
{ "doWork": { "executor": "claude", "models": { "claude": "claude-opus-4-6", "codex": "o3" } } }
```

Resolution for one run is: `model:` in the triggering message if present, else `--model` if given, else the default for the executor actually being used, else nothing (the executor picks its own). So `--with codex` on the configuration above sends `o3`, never the Claude identifier.

**Reasoning effort** is held per executor for the same reason, under `doWork.effort`, and resolves the same way — `--effort` if given, else `doWork.effort.<executor in use>`, else nothing:

```json
{
  "doWork": {
    "executor": "claude",
    "models": { "claude": "claude-opus-5", "codex": "gpt-5.1-codex-terra" },
    "effort": { "claude": "high", "codex": "medium" }
  }
}
```

The two executors express the level differently, and `do-work` handles the difference for you:

| Executor | What is spawned |
|---|---|
| `claude` | `--effort <level>` |
| `codex` | `-c model_reasoning_effort="<level>"` — codex has no effort flag, so the level goes through its config-override option. `-c` parses its argument as TOML, so the level is emitted as a TOML basic string: a quote or backslash in the value is escaped rather than ending the string early |

automata does not validate the level. The valid set is executor- *and* model-specific — `claude` takes `low`, `medium`, `high`, `xhigh` or `max`; `codex` takes `minimal`, `low`, `medium` or `high`, plus `xhigh` on max-class models — and it moves between executor releases, so an allow-list here would reject a level your installed executor accepts. The value is forwarded unchanged apart from surrounding whitespace, which is trimmed off both `--effort` and `doWork.effort.<executor>` — an untrimmed `" high "` is an unknown level, and neither executor reports one (see below). Only an empty level is refused, since it would emit a flag with no operand.

**Neither executor errors on an unknown level**, so a typo is quiet rather than fatal: `claude` prints `Warning: Unknown --effort value '<x>' — ignoring it and using the default effort.` and carries on, and `codex` forwards the value to the API and shows it as `reasoning effort: <x>` in its session header. Check that header, or Claude's warning, if a level does not seem to be taking effect.

A `tool:` directive that switches executor re-picks **both** the model and the effort for the executor it switched to, dropping `--model` and `--effort` along with them — see [Steering one turn from a message](#steering-one-turn-from-a-message).

---

## Steering one turn from a message

An authorized account can pick the executor and the model for the turn its message triggers, by writing a directive anywhere in the message body:

| Directive | Effect |
|---|---|
| `tool:claude` / `tool:codex` | Run this turn with that executor. |
| `model:<id>` | Pass that model identifier to the executor. |
| `effort:<level>` | Pass that reasoning effort level to the executor. |

```text
This one needs a second opinion — tool:codex model:gpt-5-codex effort:high

Please rework the retry logic so it backs off exponentially.
```

- Only the **newest** authorized message the turn is answering is read — the issue comment, the pull request comment or review, the unresolved review-thread comment, or the issue description on a first turn. A directive in an older message is ignored.
- Therefore a directive **never persists**. Every tick re-reads whichever message is newest then, and a message without a directive resolves to the ordinary defaults.
- Matching is case-insensitive and works anywhere in the body. If a key appears more than once, the **last** occurrence wins.
- A key must not be preceded by a word character, a hyphen or a colon, so `mytool:codex` and `no-tool:codex` are not directives.
- `tool:` **without** `model:` uses `doWork.models.<the executor you asked for>`. A `--model` passed for the executor that was going to run is dropped when the directive switches executor, for the same reason the defaults are held per executor: a Claude identifier is not a valid Codex model.
- `effort:` wins over `--effort` and `doWork.effort.<executor>`, and the summary and `--json` report `effortSource` as `message`. Without `effort:`, the **reasoning effort** follows the executor the same way as the model: a `tool:` switch drops `--effort` and falls to `doWork.effort.<the executor you asked for>`, else nothing. An `effort:` in the same message as a switching `tool:` still wins. The two executors accept different level names, so carrying `high` from a Claude default onto `codex` would be as wrong as carrying the model.
- A `model:` or `effort:` value is **not validated** — automata cannot hold either executor's model catalogue. If the executor rejects it, that surfaces as an ordinary run failure.
- The directive is **not stripped** from the conversation handed to the executor.
- `automata implement-next` does not read directives; this is a `do-work` behaviour only.

### An unrecognised `tool:` value refuses the run

`tool:codexx` does not fall back to the default. Falling back would produce a Claude answer that the maintainer reads as a Codex answer, so the item is refused instead: no executor is invoked, the item is reported as `failed` (so the tick exits 2), and the `working…` marker is replaced with

> automata do-work: the newest message asks for `tool:codexx`, which is not an executor automata knows (valid values are `claude` and `codex`). No run was started. Reply here with a corrected directive, or none at all, to have another attempt made.

The refusal happens *after* the marker is posted, which is what advances the answer boundary — otherwise the mistyped message would stay new and be re-refused on every later tick. It does not consume a slot from the run cap, and the other items in the same tick are unaffected.

---

## Required configuration

`do-work` refuses the tick (exit 1) unless all of these are set:

| Key | Set with | Purpose |
|---|---|---|
| `remoteType` | `automata config set type gh` | Must be `gh`. Azure DevOps is unsupported — see [docs/azdo-gap.md](azdo-gap.md). |
| `issueDiscoveryTechnique` | `automata config set issue-discovery-technique label` | How to find candidate issues. |
| `issueDiscoveryValue` | `automata config set issue-discovery-value automated` | The label name, assignee, or title fragment. The same technique and value select the orphan pull requests, read off the pull request instead of the issue. |
| `allowedUsers` | `automata config set allowed-users alice,bob` | The only accounts whose messages can trigger a turn or reach a prompt. |
| `agentUser` | `automata config set agent-user automata-bot` | The login the agent posts as. Defines the answer boundary. |

`do-work` also refuses (exit 1) whenever `gh` is authenticated as an account that is **not** `agentUser`. Everything the agent posts is attributed to whoever `gh` is authenticated as, and both mismatches are fatal for the same underlying reason — the answer boundary stops working:

- **The login is in `allowedUsers`** — the agent's own marker reads as a new instruction, so every tick answers the previous tick's marker forever.
- **The login is neither the agent nor authorized** — the marker and the model's reply are filtered out of the conversation entirely, so the boundary never advances and the same human message starts a run on every tick.

A login that cannot be determined is accepted with a warning, because a GitHub App installation token legitimately has no user. Authenticate `gh` as the agent account in the harness environment.

The guard applies to real ticks only. `--dry-run` posts nothing, so there is no identity to protect and the plan can always be inspected from a workstation.

Everything under `doWork` is optional and has a working default — see [docs/config.md](config.md#dowork).

---

## How it works

One tick, in order:

1. **Validate** the configuration, resolve all three turn prompts, and check that `gh` is not authenticated as an account that may instruct the agent. Any problem exits 1 before anything happens.
2. **Take the run lock** (`.automata/automata.lock`). If another automata instance holds it, print a message and exit 0 without touching GitHub.
3. **Run the repository-hygiene pre-flight** — rescue uncommitted changes, check out and fast-forward the base branch, prune dead local branches. See [the pre-flight](#the-repository-hygiene-pre-flight) below. It runs on every tick, including one with nothing to do.
4. **Discover** candidate issues with one `gh issue list`, then resolve every open pull request's closing references with a paginated GraphQL query. Every page is read, and if the map cannot be read completely the tick **fails** rather than continuing: callers treat absence from it as proof that an issue has no pull request, so a partial map is a wrong answer, not a degraded one. Review threads are paginated for the same reason — feedback past thread 100 would otherwise be invisible to both detection and the prompt.

   The same query yields the **orphan** candidates — the open pull requests that close no issue of this repository — together with their labels and assignees, so the second pass costs no additional API call.
5. **Decide** a turn per issue, then a turn per matching orphan pull request (see below), and print the work plan with the issues first. `--dry-run` stops here.
6. **Process** each work item sequentially:
   1. re-read the issue **and its pull-request link** and re-decide the turn. The plan was built before any model ran, and an earlier item can take a long time; a message arriving in the meantime has to be answered rather than buried behind the marker about to be posted, and a pull request opened in the meantime has to switch the turn to `pr-work` rather than starting a competing implementation. An item that stopped being actionable is skipped here, and the summary reports the turn that actually ran;
   2. check out the branch the turn needs (base branch for a discuss turn, the pull request's head branch for a build turn) and bring it up to date with the remote, fast-forward only;
   3. assign the issue to the agent if it has no assignee at all, and on a build turn do the same for the pull request (see [Assignment](#assignment)) — a `pr-orphan` turn claims neither, since there is no issue and the discovery filter may itself read the pull request's assignees;
   4. post a `working…` marker comment — on the pull request for a `pr-work` or `pr-orphan` turn, on the issue for a discussion turn. On a build turn triggered by *issue* messages, also leave a permanent note on the issue pointing at the pull request — the two surfaces keep separate boundaries, so answering on the pull request would otherwise leave that issue comment new forever. The marker is posted first and withdrawn if the note cannot follow it, so either both land or neither does;
   5. invoke the executor;
   6. reconcile the marker — delete it if the agent posted an answer, update it in place to say what happened if it did not, and say the answer could not be verified if the surface could not be re-read;
   7. after a discuss turn only, and only if the turn actually moved off the base branch, make sure the new pull request closes the issue, and claim it for the agent if nobody is assigned to it.
7. **Summarise** and exit.

---

## Prompt budget

The prompt holds the configured frame, the new messages, the full conversation of the issue and of the pull request, and the unresolved review threads. A long discussion can make it larger than a model accepts.

Before it starts the executor, `do-work` estimates the size of the prompt (4 bytes count as 1 token) and compares it with `doWork.maxPromptTokens` (default `100000`; see [config.md](config.md)). If the prompt is larger, `do-work` leaves out the oldest conversation messages first, from the issue and the pull request together, until it fits. Each conversation then starts with a marker such as `[12 older message(s) from 2026-01-02T… to 2026-02-10T… omitted to fit the prompt budget]`, and the progress output says how many messages were omitted.

These parts are never left out: the frame, the repository, issue and pull-request identifiers, the messages that are new since the last agent message, and the unresolved review threads. Because the new messages stay in the prompt, the trigger is answered and the marker logic is unchanged.

If these required parts are alone larger than the budget, no run starts. The marker comment says so and names `doWork.maxPromptTokens`; `--dry-run` shows the same refusal. Raise the setting or shorten the prompt, and then post a new comment, because the refusal moves the answer boundary past the message that was not answered.

The prompt goes to the executor on standard input, so the size of one command-line argument no longer limits it. The budget protects the context window of the model.

---

## The repository-hygiene pre-flight

Every tick starts by putting the checkout into a known state, once, inside the run lock and before anything is read from GitHub. Three steps, always in this order.

### 1. Rescue uncommitted changes

If the working tree has uncommitted changes — modified, staged, deleted or untracked, ignoring only automata's own `.automata/automata.lock` and `.automata/automata-heartbeat.json` — they are committed and pushed instead of being left to make every work item skip with `dirty-tree`.

- The checkout is **on a branch automata owns** — any branch other than the base branch whose open pull request, if it has one, was opened by `agentUser` → the changes are committed onto that branch and pushed. A draft pull request is opened only if that branch does not already have an open one.
- The checkout is **on the base branch, on a detached HEAD, or on a branch automata does not own** → the changes are staged, a `rescue/<source>-<YYYYMMDDTHHMMSSZ>` branch is then created at HEAD, and the staged changes are committed onto it, pushed and given a draft pull request. `do-work` never commits to or pushes the base branch.

The ownership question exists because of the [orphan pass](#the-orphan-pull-request-pass): a tick can end with the checkout sitting on a dependency bump's branch, and a stray edit found there on the next tick must not be pushed into a third party's pull request under the agent's name. A lookup that fails answers "not owned" — a needless rescue branch is noise, a commit pushed into someone else's pull request is not something the next tick can undo.

The commit message is `chore(automata): rescue uncommitted work from <source>`. The run lock is excluded from the commit, so a tick does not commit the lock file naming its own pid.

The exclusion is dropped when the repository already ignores the lock. Naming an ignored path in a pathspec makes `git add` exit non-zero — *after* staging everything correctly — so a checkout that lists `.automata/automata.lock` in its `.gitignore` would otherwise see every rescue fail at the staging step and every item skip with `dirty-tree`. A bare `git add -A` never stages an ignored path, so dropping the exclusion changes nothing but the exit status. An exclusion for a path the repository *tracks* is always kept, even when a `.gitignore` pattern also matches it, so the lock is never committed.

Staging happens before the `rescue/…` branch is created, so a staging failure leaves no empty branch behind. A branch the rescue *did* create is exempt from step 3's pruning for the rest of that tick — otherwise a rescue that failed before its commit would leave an empty branch that the prune step, correctly applying its own rules, would then delete, and the log would name a recovery branch that no longer exists. The next tick prunes it under the ordinary rules if it really is abandoned.

Every step is additive, so a failure at any of them leaves the tree exactly as dirty as it was and discards nothing; the tick then continues with the pre-existing per-item `dirty-tree` skip. One exception is worth knowing about: if the *commit* succeeded and only the push failed, the tree is clean, so no later tick will rescue it again — the work sits in this checkout alone until someone pushes it. The pre-flight says so on the line after the failure, naming the branch.

### 2. Check out and fast-forward the base branch

`git checkout <base>` then `git pull --ff-only`, on every tick — a tick with nothing to do still leaves the checkout on the base branch at the remote's tip. A base branch that has diverged fails the pull loudly rather than being merged, rebased or reset.

#### Recovering a base branch that will not fast-forward

```text
  base      FAILED to pull develop: fatal: Not possible to fast-forward, aborting.
```

The local base branch has at least one commit `origin` does not. `do-work` will not resolve that on its own: merging, rebasing or resetting would each be a judgement about somebody's commit, and an unattended tool has no business making it.

Which items this stops depends on the turn, because each turn prepares the branch *it* needs:

| Turn | Branch it prepares | Effect of a base branch that will not fast-forward |
|---|---|---|
| `issue-discuss` | the base branch | Skipped as `pull-failed`, with this pre-flight failure named on the skip line. |
| `pr-work`, `pr-orphan` | the pull request's head branch | Unaffected — they fetch and check out their own head branch, so they still run. |

So a diverged base branch is not a reason to expect the whole tick to stop; if a `pr-work` item was skipped too, look for a cause on *its* head branch instead.

Look at what is actually there:

```sh
git log --oneline origin/develop..develop     # commits only this checkout has
git log --oneline develop..origin/develop     # commits only the remote has
```

Then pick one:

- **The local commits are wanted.** Move them off the base branch and open a pull request — `git switch -c fix/keep-this`, `git push -u origin fix/keep-this`, then `git switch develop && git reset --hard origin/develop`.
- **The local commits are unwanted** — a generated file committed by a tool, say. Drop them: `git reset --hard origin/develop`. Confirm the first command's output is only commits you are willing to lose; this discards them.
- **Both sides have real work.** Reconcile it yourself with a merge or a rebase; `do-work` picks up again on the next tick once `git pull --ff-only` succeeds.

### 3. Prune dead local branches

A local branch is a **candidate** when its name does not exist on `origin` (resolved with one `git ls-remote --heads origin`, not one call per branch). The base branch, the branch currently checked out and every branch in `doWork.protectedBranches` are never candidates.

For each candidate:

| State | Action |
|---|---|
| Has an `OPEN` pull request | Kept. |
| Has a `MERGED` pull request | Deleted (`git branch -D`). The merge is proof the work landed; the commit count is not consulted. |
| Has a pull request closed *without* merging | Deleted. Closing it is a decision that the branch is not wanted, so the commit count is not consulted either. |
| No pull request **and** no commit outside the base branch | Deleted. |
| No pull request **but** commits the base branch does not have | Pushed, given a draft pull request, and **kept**. |
| Its pull requests, or its commit count, could not be read | Kept, and the tick is reported as degraded. |
| Its commits could not be pushed | Kept, and the tick is reported as degraded. |
| Pushed, but the draft pull request could not be opened | Kept. The commits are safe on `origin`, but the tick is reported as degraded so the missing pull request is not silently forgotten. |

**A branch is deleted only on positive evidence that it is finished** — a merged pull request, a pull request closed unmerged, or a confirmed zero unmerged commits from `git rev-list --count <base>..<branch>`.

The pull-request rules come before the commit count because this repository squash-merges: the change is in the base branch while *none* of the branch's own commits are, so reachability is highest for exactly the branches that are safest to delete. `git branch -d` is not used for the same reason — it refuses a squash-merged branch.

A **closed** pull request is treated the same way, on the same reasoning as a merge: somebody looked at this branch and decided it was not going in. Re-pushing it and opening a draft would re-open work that was deliberately dropped. Nothing is discarded by the deletion — GitHub keeps a pull request's head commits at `refs/pull/<number>/head` after the branch is gone, so `git fetch origin refs/pull/<number>/head` still brings them back.

Every uncertainty keeps the branch: an unreachable `origin` means no branch can be shown to have no remote, so the whole step does nothing.

### Pull requests the pre-flight opens

Always a **draft** against the base branch, labelled `rescue` (best-effort — a repository that has not defined the label still gets the pull request), with a body naming the pre-flight as its author. They reference no issue and request no reviewer, which is also why they can never be picked up as an issue's pull request: work detection maps pull requests to issues through closing references, and these deliberately have none.

### Reporting

Progress goes to stderr as each step runs, and the outcome is repeated in the tick summary on stdout:

```text
Pre-flight:
  rescue committed and pushed feature/031-update-all-npm, PR #44 already open
  base   ready
  prune  deleted feature/old-thing
  prune  deleted spike/dead-end (PR #7 was closed unmerged)
  prune  kept fix/wip (open-pr: PR #12 is open)
  prune  rescued wip/scratch (pushed, draft PR #52)
```

When a pre-flight step failed, every item the failure went on to block repeats the cause on its own skip line, so the tick can be diagnosed from the item output alone:

```text
  skipped: dirty-tree — the working tree has uncommitted changes; commit or stash them yourself and re-run [pre-flight: the rescue failed at the commit step (the tree is still dirty and rescue/develop-20260915T191357Z carries none of it): nothing to commit; the base branch pull failed: fatal: Not possible to fast-forward, aborting.]
```

The rescue and the base branch are always reported as two separate causes: they fail for unrelated reasons and want unrelated fixes, and a tick can easily have both. The same text appears in the tick summary's detail for that item and in the operation log. An item skipped after a clean pre-flight carries no such suffix.

The parenthetical says where the rescue actually left things, and it differs by step: a failure at `stage` or `branch` has no branch to name at all, a failure at `commit` names a branch that carries none of the work, and a failure at `push` or `pr` names the branch the work is committed on. The same clause is repeated in the tick summary's `rescue` line, which is the only place the pre-flight shows up when no item was blocked.

Under `--json` the same information is a `preflight` object alongside `plan` and `items`. A failed rescue names the branch it was committing onto there as `rescue.branch`, and repeats it as `rescue.createdBranch` when that branch is one the rescue itself created. Under `--dry-run` every step reports what it *would* do and issues no commit, push, pull, branch creation, branch deletion or pull-request call.

A pre-flight step that failed makes an otherwise-healthy tick **exit 2** — see [exit codes](#exit-codes).

---

## Inspecting a tick without running it

`--dry-run` prints the work plan and then, per item, a summary header and the exact command that would be launched:

```text
────────────────────────────────────────────────────────────────────────
Issue #42 — Add a flag
────────────────────────────────────────────────────────────────────────
  Turn         issue-discuss
  Why          1 new issue message, no open pull request
  Branch       develop (would check out and pull)
  Assign       would assign issue to automata-bot
  Marker       would post on issue #42
  Executor     claude · model claude-opus-4-6
  Permissions  bypassed (do-work always runs unattended)
  Prompt       1443 chars — frame + assembled context

  Command that would be launched:
────────────────────────────────────────────────────────────────────────
/path/to/claude --dangerously-skip-permissions --model claude-opus-4-6 --verbose --output-format stream-json -p < /tmp/automata-prompts-1000/automata-prompt-acme-widget-3f2a9c1b7d4e-issue-42-issue-discuss.txt
────────────────────────────────────────────────────────────────────────
```

The executor receives the prompt on **stdin**, not as a command-line argument. Linux caps one argument at 128 KiB, and the prompt grows with the conversation, so an argument would fail with `E2BIG` on a long thread. Claude gets a bare `-p`, and Codex gets `exec … -` (Codex reads `-` as "take the instructions from stdin"). There is no size limit of automata's own; a prompt that is too long for the model fails through the executor's own error.

The dry run writes the prompt to `<tmpdir>/automata-prompts-<uid>/automata-prompt-<owner>-<repo>-<hash>-<issue|pr>-<number>-<turn>.txt`. The directory is owner-only (`0700`) and the file is `0600`, because the prompt holds private conversations. `<hash>` is a short hash of `owner/repo`, so two repositories never share a file. An existing file or symlink at that path is replaced, never written through and prints the command with `< <that file>`. The argv comes from the same builders the real invocation uses, and the file holds exactly the bytes a real tick writes to the executor's stdin. So the printed command is the executed command, and you can paste it and run it by hand. The name is fixed for each item and turn, so a repeated dry run overwrites the file and does not add another. The file stays in place for you to read; automata does not delete it. Every other effect of `--dry-run` is as listed under `--dry-run` above: it changes nothing in the repository or on GitHub.

`--dry-run --json` returns the same information as data — including `args` (the raw argv, with a bare `-p` or `-`), `command`, the full `prompt` and `promptFile` (the path of the prompt file) — which is the easier form for diffing a prompt change.

`--dry-run` respects the run cap, and reports how many items it did not describe.

When the choice came from a message the `Executor` line says so, and an item a real tick would refuse shows the refusal instead of a command:

```text
  Executor     codex · model gpt-5-codex · effort medium — from the message
```

```text
  Executor     refused — the newest message asks for `tool:codexx`, which is not an executor automata knows (valid values are `claude` and `codex`)
  Command      none; a real tick would post the working marker and then replace it with this refusal
```

Every `--json` entry — in `plan`, `items` and `runs` — carries both `issue` and `pr`, either of which may be `null`: `issue` is `null` on a `pr-orphan` entry, and `pr` is `null` on an `issue-discuss` entry with no pull request.

`--dry-run --json` carries the same information as `executor`, `model`, `effort`, `executorSource`, `modelSource`, `effortSource` and `refusal` on each entry of `runs`; a real tick's `--json` carries the first six on each entry of `items`. `effortSource` is `message` when an `effort:` directive set the level, and it changes to the new executor's `config` when a `tool:` directive switches executor without one.

---

## Checking the loop's health

```bash
automata do-work --check [--no-fetch] [--verbose] [--json] [--issue <n>] [--pr <n>]
```

`do-work` normally runs from a scheduler and discards its own stdout, so when the loop quietly stops
picking work up there is nowhere to look. `--check` is the one command that answers "is it working,
and if not, why": it reads everything automata knows about itself, judges it, and exits `0` when it
found no problem or `1` when it did.

It **changes nothing**. It does not take the run lock, so it is safe to run while a tick is in
flight; it does not record a tick, so reporting on the operation logs does not alter them; and it
makes no GitHub write and starts no executor. See [what it never does](#what---check-never-does).

### The six sections

| Section | Answers | Read from |
|---|---|---|
| `Run lock` | Is a tick running right now, from where, and what is it doing? Is a dead one blocking every future tick? | `.automata/automata.lock`, `.automata/automata-heartbeat.json` |
| `Recent ticks` | Where are the logs, can they be written, is the scheduler still firing, and how did the recent ticks end? | `automata-execution.log` |
| `Last work` | What did the loop last actually do, to which item, and how was each branch synchronised (`sync=`)? | `automata-work.log` |
| `Repository` | Is the checkout in a state that lets a tick work at all? | `git`, read-only |
| `Selection` | Per candidate: picked up, or skipped and why? | live `gh` |
| `Environment` | Are the configuration, `gh` and the executor sound? | config, `gh`, `PATH` |

Every section is printed even when it has nothing to say, and a section that fails to collect
reports the failure instead of aborting the report — a check that dies on the first fault tells you
about one section out of six, and the fault most likely to be present is the one you are chasing.

Both operation logs are filtered to this repository's slug. When the slug cannot be resolved — no
`origin` remote pointing at GitHub — no filter is applied and the two sections say
`not filtered by repository`, because the logs are shared by every checkout that writes to the same
workspace root and another repository's history is not an answer about this one.

### What counts as a problem

| Finding | Problem? |
|---|---|
| A tick is running and holds the lock | **No.** A tick in flight is the normal state of a scheduled loop. |
| The lock is stale (its holder is dead) | Yes — though the next tick reclaims it by itself. |
| The lock is *suspect* — held past `doWork.lockStaleMinutes` by a process whose identity cannot be verified | Yes. See [the run lock](#the-run-lock). |
| No execution log, or none for this repository | Yes: no tick has ever run here — **unless a tick is holding the lock right now**, because the log is written when a tick *ends*, so a first tick still in flight legitimately has no line yet. The fact is still printed; it just is not called a fault. |
| The execution log exists but could not be *read* | Yes, always. A live tick explains an empty log; it explains nothing about a permissions failure. |
| The operation log directory is not writable | Yes: every tick records nothing, so this report can only ever be blank. |
| The lock's holder runs from a different working directory than this check | Yes: the logs live in `dirname(cwd)`, so the two are reading and writing different files and will never agree about what has run. |
| The newest tick exited non-zero | Yes. |
| No tick for much longer than the usual interval | Yes — see [scheduler silence](#scheduler-silence) below. |
| Every recorded tick was turned away by a held lock | Yes: a previous tick is wedged. |
| Recent ticks answered nothing | **No.** An idle loop with no matching work is healthy. |
| The work log is empty | **No.** Same reason. |
| Detached HEAD, uncommitted changes, a missing base branch, a base branch with no upstream, a *diverged* base branch, a failed `git fetch` | Yes. |
| `git status` itself failed, so whether the tree is clean is unknown | Yes — never reported as a clean tree. |
| The base branch has **no tracking configuration**, even though `origin/<base>` exists | Yes: the pre-flight's pull is a bare `git pull --ff-only`, which needs it. The ahead/behind figures are still shown, counted against `origin/<base>`. |
| The base branch's divergence could not be read at all | Yes: an unestablished state is not a healthy one. |
| The checkout is on a branch other than the base | **No.** The pre-flight checks the base branch out itself. |
| The base branch is only behind, or only ahead | **No.** The pre-flight fast-forwards it; local commits are your business. |
| A `gh` call failed | Yes. |
| `gh api user` failed — `gh` is not authenticated here | Yes. |
| `gh` is authenticated but names no account (a GitHub App installation token) | **No.** That token legitimately has no user. |
| The discovery filter matched nothing | **No.** |
| The configuration does not parse or validate | Yes — reported, not fatal. |
| `gh` is authenticated as an account in `allowedUsers`, or as one that is neither the agent nor unverifiable | Yes: that is the self-triggering-loop misconfiguration [`do-work` itself refuses to run under](#required-configuration). |
| The executor's command is not on `PATH` | Yes. Under cron the `PATH` is not your login shell's. A name on `PATH` that is a directory, or a file with no execute bit, counts as not found — `--check` resolves what `spawn` would accept, not what merely exists. |

### Scheduler silence

`--check` does not know your cron interval, and deliberately inspects no cron file, no cron log and
no process table — those are host specifics, and hardcoding one host's makes the check wrong
everywhere else. Instead it derives the cadence from the execution log itself: the **median**
interval between the recorded ticks, flagged when the newest tick is older than **three times** that
median. It withholds the judgement entirely until at least three intervals are on record, so a fresh
installation is never accused of a failure it cannot have had.

The median rather than the mean, so that one past outage in the history cannot inflate the
expectation far enough to mask an outage happening right now.

### Selection runs the real thing

The `Selection` section is not a simulation. It calls the same functions a tick calls — the
candidate query, each issue's surface, the open-pull-request link map, and the same
[detection rules](#detection-rules) — and stops immediately before the first mutation. The skip
reason you read here is the skip reason the next tick will act on.

`--issue <n>` and `--pr <n>` narrow it, which is the direct way to ask "why is *this* one not being
picked up".

### Where it looked

`Recent ticks` always opens with the directory the operation logs resolved to, how that path was
derived, and whether a tick could write there:

```
log directory: /workspaces (the parent of the working directory /workspaces/automata-cli), writable
```

The path is `dirname(cwd)` and is [not configurable](#the-operation-log), so it moves with whoever
launched the process. A tick your scheduler fires from a different directory than the one you are
checking from writes its history somewhere you are not reading — and the only symptom is a live lock
beside an empty log. `Run lock` names the holder's working directory for the same reason, and says
so outright when it differs from yours:

```
a tick is running: pid 851554 on cisharpai, `do-work`, since 2026-09-21T20:47:02Z (4m so far)
  working directory: /srv/checkouts/automata-cli
  logs to /srv/checkouts (this check reads /workspaces)
```

A lock written by an automata older than this feature has no recorded directory; that reads as
`not recorded`, and is not a problem.

### What the live tick is doing

A tick publishes a **heartbeat** while it holds the lock, and `Run lock` renders it under the owner:

```
a tick is running: pid 851554 on cisharpai, `do-work`, since 2026-09-21T20:47:02Z (27m so far)
  working directory: /srv/checkouts/automata-cli
  phase: item — item 3 of 8, #82 (updated 12s ago)
  executor: claude, running for 24m
```

The phases are `pre-flight`, `discovery`, `item` and `summary`. The age of the last update is what
tells a slow tick from a wedged one: a heartbeat that stopped advancing minutes ago is the signal a
raw "held for 27 minutes" cannot give you.

It lives in `.automata/automata-heartbeat.json`, next to the lock rather than inside it — the lock
is the mutual-exclusion primitive, and a diagnostic must not be able to break the thing it is
diagnosing. It is read from the `working directory` the lock records, not from yours, so a tick the
scheduler fires from another checkout still reports its phase.

Each entry carries the lock token it belongs to, so a file left behind by a holder that was killed
reads as absent rather than as the current tick's state — and for the same reason a tick removes only
the heartbeat matching its *own* token on the way out, leaving a replacement holder's alone. Every
read and write is best-effort: a heartbeat that cannot be written changes nothing at all, and a lock
with none reports `phase: not reported (no heartbeat from this holder)`.

### `--verbose`: the work behind the answer

`--verbose` adds two things. After the six sections, a `Commands` block lists every `git` and `gh`
invocation the report made, in order, with its duration and exit code:

```
Commands (14)
  git remote get-url origin — 4ms exit 0
  gh issue list --state open --limit 10 --json number,title,body,url --label automated — 581ms exit 0
  /usr/bin/git rev-list --left-right --count origin/develop...develop — 3ms exit 0
```

An exit code of `-1` means the command never started — typically not on `PATH`. Arguments longer
than 300 characters are cut in the text form; the `--json` form keeps them whole.

And `Selection` gains the query as sent plus the candidate lists *before* the discovery filter
narrowed them, which is the difference between "nothing matched" and "here is what was considered
and what each was dropped for":

```
discovery query: label = automated, limit 10
discovery returned 2 issue(s):
    #82 Check for do-work , improve
    #40 do-work: pass the prompt to Claude/Codex via stdin
2 open orphan pull request(s) considered:
    PR #61 Bump deps — matches the filter
    PR #62 Unrelated — dropped by the discovery filter
```

`--issue <n>` turns the orphan pass off and `--pr <n>` turns the issue pass off, and a pass that did
not run says so rather than reporting an empty result — "0 issue(s)" for a query that was never sent
would send you to debug a filter that was never applied:

```
discovery query: label = automated, limit 10, restricted to #82
orphan pull-request pass: not run — --issue 82 restricts this tick to that issue
```

Both additions apply to a [blocked-exit dump](#when-a-tick-does-nothing) too, filled from the pass
the blocked tick already made — the dump still asks GitHub nothing.

Without `--verbose` nothing is recorded at all: the trace costs one null check per command.

### Every problem names a next command

Each problem is followed by one command that investigates it further:

```
Problems (1)
  · ticks: the operation log directory `/workspaces` is not writable (EACCES: …), so every tick
    records nothing and this report can only ever be blank; make it writable by the account the
    scheduler runs as
      try: ls -ld /workspaces
```

A problem with no single investigating command — a scheduler that has stopped firing is a property
of the host's cron, not of anything automata runs — prints no such line rather than an invented one.
In `--json` its `command` field is `null`.

### Offline

`--no-fetch` makes **no network call at all**: no `git fetch`, and no `gh`. The `Repository` section
then labels its ahead/behind figures `(not refreshed)` — they come from the last successful fetch —
and the `Selection` section reports that it did not run, which is not itself counted as a problem.
Useful when the machine has lost connectivity and that is what you are diagnosing.

### `--check` exit codes

| Code | Meaning |
|---|---|
| `0` | The report was produced and found no problem. The last line reads `RESULT: healthy`. |
| `1` | The report was produced and found at least one problem (`RESULT: <n> problem(s) found`), **or** the invocation was refused — `--check` with `--dry-run` is refused, because they are two different read-only reports and silently preferring one would make the other flag a lie. |

These are `--check`'s own codes; they are not the [tick exit codes](#exit-codes), and in particular
`--check` never exits `2`.

### `--json`

`--check --json` emits one JSON document on stdout:

```jsonc
{
  "generatedAt": "2026-09-18T14:41:26.000Z",
  "repo": "owner/name",
  "offline": false,
  "exitCode": 0,
  "problems": [{ "section": "git", "summary": "…", "command": "git status --porcelain" }],
  "trace": null,
  "blocked": null,
  "sections": {
    "lock":        { "title": "Run lock",     "lines": ["…"], "problems": [], "data": { "status": "free", "staleMinutes": 120 } },
    "ticks":       { "…": "newest, history, lockHeldCount, medianIntervalMs, sinceNewestMs, silent, filtered, logPath" },
    "work":        { "…": "records, filtered" },
    "git":         { "…": "branch, dirtyPaths, statusError, baseLocal, upstream, upstreamTracked, ahead, behind, refreshed, fetchError" },
    "selection":   { "…": "ran, detail, plan" },
    "environment": { "…": "version, remoteType, configValid, configError, ghAvailable, ghLogin, executor, executorOnPath" }
  }
}
```

`trace` is the `--verbose` command list (`{ command, args, durationMs, exitCode }`) and is `null`
when `--verbose` was not given — which is not the same as an empty array, meaning "a trace was asked
for and nothing ran". `blocked` is `null` for `--check`; it is filled in a
[blocked-exit dump](#when-a-tick-does-nothing). Each problem carries a `command`, which may be `null`.

`sections` is keyed by section id rather than being an array, so a consumer can reach one section
without searching. `sections.selection.data.plan` uses exactly the shape `--dry-run --json` puts in
its `plan`, so a script that already parses one parses the other.

### What `--check` never does

Asserted by tests, not merely intended:

- never acquires the run lock, and never creates `.automata/automata.lock`;
- never records a tick — reporting on the operation logs does not alter them;
- never posts, edits or deletes a marker, and never assigns an issue or a pull request;
- never runs the [pre-flight](#the-repository-hygiene-pre-flight): nothing is rescued, committed,
  pushed, pruned, checked out or pulled;
- never launches an executor;
- inspects no cron file, no cron log and no process table;
- offers no repair action — `do-work` already fast-forwards and rescues in its own pre-flight, and a
  diagnostic that can change things is one you cannot run while worried.

The only network effects are the read-only `gh` queries the `Selection` section makes and a single
`git fetch origin +refs/heads/<base>:refs/remotes/origin/<base>`, which updates one remote-tracking
ref and nothing else.

---

## When a tick does nothing

A `do-work` tick can end without having done anything in five different ways, and each of them used
to print one line and stop. They now print that line *and* the whole six-section health report
[`--check`](#checking-the-loops-health) builds, headed by what blocked them:

```
Another automata instance is already running here (pid 851554 on cisharpai, started …). Doing nothing.
blocked: run lock held by pid 851554 on cisharpai
automata do-work --check — alkampfergit/automata-cli — 2026-09-21T21:19:53.610Z

Run lock
  a tick is running: pid 851554 on cisharpai, `do-work`, since 2026-09-21T21:15:53Z (4m so far)
    working directory: /srv/other-checkout
    logs to /srv (this check reads /workspaces)
    phase: item — item 3 of 8, #82 (updated 0s ago)
    executor: claude, running for 2m

Recent ticks
  …
```

### The six triggers

| `reason` | Trigger line | When |
|---|---|---|
| `lock-held` | `run lock held by pid <n> on <host>` | Another tick holds [the run lock](#the-run-lock). |
| `config-invalid` | `configuration is not usable — <detail>` | The configuration does not parse or validate, or `gh` is authenticated as the wrong account. |
| `preflight-failed` | `the pre-flight did not prepare the checkout (<causes>)` | A [pre-flight](#the-repository-hygiene-pre-flight) step failed and no item reached the executor. |
| `claude-auth` | `Claude Code is not signed in (its login expired and could not be refreshed); run \`claude /login\` again` | A Claude run stopped because its login expired. See [Claude login failure](#claude-login-failure). |
| `no-candidates` | `no candidate was picked up (0 of <n>)` | Discovery ran and every candidate had nothing to do. |
| `all-skipped` | `<n> item(s) selected, none reached the executor` | Items were selected and every one of them was skipped, deferred or failed before the model ran. |

They are ordered by cause: `claude-auth` comes first, and a failed pre-flight outranks the two selection outcomes, because when it
is present it is *why* they happened.

A tick that invoked the executor for at least one item is not blocked and dumps nothing. The one exception is
`claude-auth`: the executor ran and stopped at once, so the tick is blocked.

### Claude login failure

When a Claude run exits with a non-zero code and its output shows an authentication failure (for example
`Failed to authenticate: OAuth session expired and could not be refreshed`), `do-work` does the following:

- It treats the tick as blocked with the reason `claude-auth`, and exits 2. The remaining items of the tick are
  skipped, because they would fail the same way.
- It does not start the second redaction pass or the answer recovery pass. Both start Claude and would fail again.
  The comment shows the last lines of the output after pattern redaction only.
- It replaces the pickup comment with a message that tells the user to run `claude /login` again (in the
  devcontainer, if automata runs there). The comment ends with the marker `<!-- automata:claude-auth -->`.
  If the last earlier comment of the agent on the same thread has this marker, no new comment is posted and the
  pickup comment is deleted. A later successful answer removes the condition.
- It records `note=claude-auth` in the operation log, so `--check` lists the problem under `Recent ticks`.

There is no check before each tick. The failure is found from the Claude output. The patterns are in
`CLAUDE_AUTH_PATTERNS` in `src/run/claudeAuth.ts`. Detection does not depend on `doWork.postRunLog`. When it is `false`, only a
bounded tail (8 KB) of the output is kept in memory for the detector. It is not saved and not posted, so the
comment has no output excerpt.

### What it costs

Nothing on the network. The dump is the same report `--check` renders, with two deliberate
differences:

- it never fetches, so `Repository` reports its ahead/behind `(not refreshed)`;
- it never queries GitHub. `Selection` is filled from the decisions the tick *already* took, and for
  `lock-held` and `config-invalid` — which fire before discovery — it says
  `not run: the tick was blocked before discovery`.

That matters because the primary consumer is a loop firing every few minutes: a dump that re-ran
discovery would turn a wedged loop into continuous GitHub API load for output nobody is reading.

### Streams and exit codes

In text mode the dump goes to **stderr**, where `do-work` already sends its per-item progress, so
stdout keeps exactly the contract it had. It **never changes an exit code** — `lock-held` still
exits `0` (or `2` when the lock is suspect), `config-invalid` still exits `1`, and the rest are
unchanged. A failure inside the dump itself prints one warning line and is swallowed.

With `--json` nothing extra reaches stderr; the report rides inside the single object on stdout:

```jsonc
{
  "…": "the usual dryRun / preflight / plan / items / exitCode keys",
  "blocked": {
    "reason": "no-candidates",
    "trigger": "no candidate was picked up (0 of 8)",
    "report": { "…": "exactly the payload --check --json emits" }
  }
}
```

`blocked` is `null` when the tick was not blocked, and when the dump is turned off.

### Turning it off

```bash
automata config set do-work-dump-on-block false
```

Six sections per tick is the right trade for a log you read when something is wrong, and the wrong
one for a cron log you read line by line. `doWork.dumpOnBlock` defaults to `true` and is also
reachable from `automata config` — Do Work → *Report on a Blocked Tick*. With it off you get the
one-line behaviour that existed before, and `blocked` is `null` in the JSON.

---

## Turn kinds

| Turn | When | What the model is told |
|---|---|---|
| `issue-discuss` | The issue has **no** linked open pull request | Do not touch the code — reply on the issue with specification, plan or questions. Unless a new message explicitly asks for implementation, in which case create a branch, implement, and open a pull request whose body contains `Closes #N`. |
| `pr-work` | The issue **has** a linked open pull request | Work on that pull request's head branch, which is already checked out. Address the new messages and unresolved review threads, commit and push, and reply on the pull request. Never merge it, never push to the base branch. |
| `pr-orphan` | An open pull request closes **no** issue of this repository | Same branch handling as `pr-work`, with no issue in the prompt. Find out why the checks are failing, bring the branch up to date, fix what the change needs, and reply with a recommendation. Never merge it, never close it, never push to the base branch. |

The pull-request link is GitHub's own closing reference, so opening a pull request that closes the issue is what moves an issue from discussion into implementation. No intent classification and no extra model call is involved.

Because that link is the state machine, `do-work` repairs it after a discussion turn: if the branch now has a pull request without a closing reference to the issue, one is added. Repair applies **only** to a branch the turn moved onto. If the model merely replied, the tick is still on the base branch — where the "current branch's pull request" would be the base branch's own (a release pull request into `main`, say), and appending a closing reference to that would make an unrelated merge close the issue.

---

## The orphan pull-request pass

An open pull request that declares no closing reference to an issue of this repository — a Dependabot bump, or anything opened without an issue — is invisible to the issue pass, because that pass starts from issues. The orphan pass covers exactly those.

It runs **after** the issue pass and shares its run budget, so a pile of dependency bumps cannot starve the issues.

**Selection** uses the same `issueDiscoveryTechnique` / `issueDiscoveryValue` as the issue pass, read off the pull request: `label` against its labels, `assignee` against its assignees, `title-contains` against its title. There is no separate configuration key, and no change is needed in `.github/dependabot.yml`.

**The trigger is the ordinary one**, and nothing else: a `pr-orphan` turn happens only when the newest message from an account in `allowedUsers` — a conversation comment, a non-empty review body, or a comment in an unresolved review thread — has no later message from `agentUser` on that pull request.

So in particular:

- A freshly opened Dependabot pull request never starts a run on its own. Its author is `dependabot[bot]`, which is not (and should not be) in `allowedUsers`, so its body, its comments and its commits are all invisible. **A human has to ask for something.**
- There is no "first touch" turn, and there is no re-trigger when the head SHA changes. If a force-push makes an earlier verdict stale, comment again — that comment is the trigger.
- Because a human has to comment anyway, the label is not what *starts* the work. It only bounds how many pull-request conversations a tick fetches, so it can be added in the same action as the comment.

**One gap to know about.** "Closes no issue of this repository" is decided on the closing reference, not on the state of what it points at. A pull request whose only closing reference is to an issue that has since been *closed* is therefore not an orphan — and the issue pass will not reach it either, since that pass lists only open issues. Neither pass touches it. `--pr <n>` does not reach it either: the number resolves to the issue pass, which answers "use `--issue <n>` instead", and that in turn skips a closed issue. To get the agent onto such a pull request, reopen the issue or remove the closing reference from the pull-request body.

**Differences from a `pr-work` turn**, all of them consequences of there being no issue:

- Nothing is assigned. The `working…` marker on the pull request is the claim.
- No pickup note is posted anywhere, and no closing reference is added to anything.
- The prompt carries no issue identity and no issue conversation.
- `--json` reports `issue: null` for the item, with the pull request in `pr`.

**Everything else is shared** with a build turn: the head branch is checked out and fast-forwarded, a fork or a protected head is refused, the marker is posted and reconciled the same way, an unrecognised `tool:` directive is refused the same way, and a mid-run authorized message is flagged the same way.

### Synchronizing a diverged head branch

A pull request's head branch is routinely rewritten between two ticks — Dependabot force pushes every rebase, a reviewer squashes, a bot re-applies a fix upstream. On a checkout that has already seen the old tip, `git pull --ff-only` then fails for good, and without a recovery the turn is refused on every later tick.

Every git command in this path names its strategy on the command line. Nothing depends on the machine's `pull.rebase` or `pull.ff` configuration: an unattended loop must do the same thing on every machine it runs on.

`do-work` tries three things in order, stopping at the first that applies:

| # | Strategy | When it applies | What it does |
|---|---|---|---|
| 1 | `fast-forward` | The local branch is behind the remote, or equal to it. | `git pull --ff-only origin <branch>`. |
| 2 | `reset-to-remote` | The local tip was already reachable from the remote-tracking ref as this checkout last saw it, before the fetch — so every commit on it came from the remote and was rewritten there. | `git reset --hard origin/<branch>`. |
| 3 | `rebase` | Every commit the local branch has and the remote does not is **already on the remote as the same patch**, under a different sha, none of them is a merge commit, and no rebase is already in progress in the checkout. | `git rebase --no-reapply-cherry-picks refs/remotes/origin/<branch>`, against the ref already fetched. The duplicates are dropped and the branch lands on the remote tip. |

A branch this checkout has never seen is reported as `tracking-branch`, whether `git checkout` guessed it into existence from the single matching remote-tracking ref or the explicit `git checkout -b <branch> origin/<branch>` fallback created it. Nothing was fast-forwarded in either case — the local branch did not exist a moment earlier.

`--no-reapply-cherry-picks` is named for the same reason `--ff-only` is: with `rebase.reapplyCherryPicks` set in the repository, git replays the commits it was told are already upstream instead of dropping them, and the strategy would then mean something different on that machine. The outcome is checked rather than assumed — after a rebase that reports success, the branch must *be* the remote tip, because every commit that was replayed away was already there. A success that lands anywhere else is reported as `pull-failed` with `did not land on the remote tip`, since the branch is still divergent and calling it synchronized would repeat the same failure on every later tick.

The third strategy is the one that keeps an *equivalent* divergence out of the stuck state. Two tips can hold identical trees and identical patches and still be different commits — the change reached the remote under another sha. `git cherry` is what decides: it compares patch ids, and only a range where every commit is marked as already applied upstream is eligible. Merge commits disqualify the branch outright, because `git cherry` cannot compute a patch id for one and leaves it out of its listing, so unpushed work behind a local merge would otherwise look like nothing at all.

**Nothing else is synchronized automatically.** If even one local commit is not already on the remote — work a turn committed here and never pushed — the item is skipped as `pull-failed` and no ref is moved. The message names how many commits are unpushed and gives the two commands to inspect and resolve them:

```text
  skipped: pull-failed — fatal: Not possible to fast-forward, aborting. — the local feature/042 has diverged from
  origin/feature/042 and 1 of its commits is not on origin/feature/042, so it was not synchronized automatically;
  inspect them with `git log origin/feature/042..feature/042` and `git reset --hard origin/feature/042` yourself
  once they are safe to lose
```

If the rebase itself conflicts, it is aborted — so the branch is back on the exact tip it started from, with no rebase in progress — and the item is skipped as `rebase-conflict`, a reason of its own so it can be told apart from an ordinary divergence in the logs. Aborting matters beyond this one item: a rebase left in progress leaves a conflicted index, which the next tick reads as a dirty working tree and refuses *every* item for. The conflict detail carries git's stdout as well as its stderr, because the `CONFLICT (content): Merge conflict in <file>` lines — the only part naming what failed — are written to stdout.

A rebase that is **already in progress** when the item comes up is never touched. A halted rebase can leave a clean working tree — a paused manual one, an `--exec` that failed — so it gets past the cleanliness gate, and git then refuses the new rebase on account of it. Aborting on that refusal would discard work `do-work` did not start, so the state is checked *before* the rebase begins and the item is skipped instead:

```text
  skipped: pull-failed — a rebase is already in progress in this checkout and automata did not start it, so
  feature/042 was left untouched; finish it with `git rebase --continue` or drop it with `git rebase --abort`
```

That check is what makes the abort below safe: nothing was halted beforehand, so anything halted afterwards belongs to this run. It is specific to a rebase — git reuses the same `rebase-apply` directory for an interrupted `git am`, which is distinguished by the marker file inside it and is never treated as a rebase or aborted.

`rebase-conflict` means a conflict and nothing else. `git rebase` also exits non-zero when it refuses *before* replaying anything — a pre-rebase hook that rejected it, a locked ref, an upstream that cannot be read — and there is then no halted rebase to abort and no conflict to resolve. That case is reported as `pull-failed` with `the rebase never started`, so the two are not confused in the logs:

```text
  skipped: pull-failed — error: cannot lock ref 'refs/heads/feature/042': Unable to create '.git/refs/heads/feature/042.lock': File exists. — the rebase never started, so feature/042 is untouched
```

A dirty working tree is still refused before any of this, so uncommitted changes are never touched. The strategy, or the refusal, is recorded in the [operation log](#the-operation-log).

Two extra skips exist for the moment between the plan and the run — the item is re-decided just before it runs, as issue items already are:

| Skip reason | Meaning |
|---|---|
| `pr-linked` | It gained a closing reference to an issue of this repository (someone added `Closes #N`). The issue pass owns it now, so this tick leaves it alone rather than answering with the wrong prompt. |
| `pr-closed` | It was merged or closed. Its branch has landed or gone. |

### One turn per head branch

GitHub allows several open pull requests from one head branch to different bases, so the two passes — disjoint as *pull requests* — are not disjoint as *branches*. A GitFlow hotfix is the ordinary case: `fix/x -> main` carrying `Closes #42` belongs to the issue pass, `fix/x -> develop` closing nothing is an orphan, and both can have a new message on the same tick.

Running both would put two model sessions on one checkout back to back, the second inheriting whatever the first left there. So at most one build turn per head branch runs per tick: the first in tick order keeps the branch — issues before orphans, so a dependency bump never displaces an issue — and the rest are skipped as `branch-busy`, naming the pull request that took it. They are picked up on the next tick. A discuss turn is unaffected: its branch is the base branch, which it reads and never writes.

### Targeting one pull request

```bash
automata do-work --pr 61              # only this one; no issue pass
automata do-work --pr 61 --dry-run    # show the command it would launch
automata do-work --issue 42 --pr 61   # both passes, each restricted
```

`--pr` is resolved out of the pull-request map the tick already reads in full, so it costs nothing extra and it can be precise about failure:

- the number closes an issue of this repository → exit 1, naming that issue and pointing at `--issue`;
- the number is not an open pull request here → exit 1;
- it is an orphan but does not match the discovery filter → a note on stderr, and it is processed anyway.

Both refusals are raised after the tick has begun, so they release the run lock and write an
`items=0 exit=1` line to [the execution log](#automata-executionlog) rather than exiting silently.

---

## Detection rules

**Work exists on a surface** when the newest message from an account in `allowedUsers` is strictly newer than the newest message from `agentUser` on that same surface.

- Messages from accounts that are neither authorized nor the agent are ignored entirely — they cannot trigger a turn and never appear in a prompt. This excludes bot reviewers such as Copilot and SonarCloud; use `automata execute-prompt sonar` / `fix-comments` for those.
- Logins are matched case-insensitively.
- A timestamp tie is **not** new, so the agent's own marker comment can never retrigger the turn that produced it.
- The issue body never acts as the boundary, so an issue opened by the agent is still processed.
- On a pull request, messages come from the conversation comments, non-empty review bodies, and unresolved review threads. A thread counts only when its **newest** comment is from an authorized human *and* the agent has not posted anywhere on the pull request since. Replying in the thread answers it; so does a conversation comment, because the prompt cannot guarantee the model is able to reply in-thread. Either way an unresolved thread the agent has answered does not retrigger, since resolving is the reviewer's action.
- A review comment's timestamp is taken from when its review was **submitted**, not when it was drafted. GitHub stamps a pending review's comments as they are written, so a reviewer working through a diff for twenty minutes produces comments dated before an answer the agent posted in the meantime — and using the draft time would mark that whole review answered and discard it.
- A merged or closed pull request is treated as no pull request, so the turn becomes a discussion.
- New messages on **both** the issue and its pull request produce exactly one build turn, with both sets of messages in the prompt.
- On an **orphan** pull request the same rules apply, with the pull request as the only surface. It has no issue, so nothing about it can be new on an issue.

The full decision table is in [wiki/Detection-Rules.md](wiki/Detection-Rules.md).

---

## The marker comment

Before each model run `do-work` posts a `working…` comment as the agent. It serves one purpose: it holds the answer boundary while the run is in flight, so a crashed run cannot cause the same message to be answered again on the next tick. If the marker cannot be posted, the item is skipped and the model is not invoked.

After the run, `do-work` re-reads the surface:

| The agent posted an answer | The marker |
|---|---|
| Yes | **Deleted.** The answer is newer and holds the boundary, so the marker is noise. |
| No | **Updated in place** to say the run finished or failed without posting an answer on that surface, to warn that the branch may still have changed, and to ask for a reply. |
| Cannot be determined | **Updated in place** to say the answer could not be verified. Asserting "no answer" would state something `do-work` has not established. |
| The run was refused before it started | **Updated in place** with the reason — an unrecognised `tool:` directive, or a prompt too long to hand to the executor. Nothing was invoked, so nothing changed. |

### Recovering an answer that was only printed

A run can write a complete answer to its output and never call `gh`. When a run **finished** (a failed run is not recovered), the post-run check found no answer, and `doWork.postRunLog` is on, `do-work` makes one recovery pass before giving up:

1. It re-reads the thread; if an answer is there by now, nothing is posted.
2. It asks the executor that ran the turn (same model and effort, no tools, 300 s limit) to write, from the tail of the run transcript and of the original prompt (the whole prompt is capped at 96 KiB, a deliberate cap of the recovery step; the newest content is kept; the transcript is redacted of token-shaped secrets first, and an answer over 90 KiB of UTF-8 is rejected), the GitHub-ready answer itself — not an explanation that nothing was posted.
3. A non-empty answer goes through the token redaction and is posted as a comment on the same issue or pull request the run answered.
4. The thread is read back; only when the answer is visible is the `working…` marker deleted and the item reported as `answered`.

Empty output, an executor failure or timeout, a failed post or an unverifiable read-back leave the run as it was: the marker is updated with the usual notice, plus one sentence naming why recovery did not help. The progress lines the recovery pass writes to stderr start with `recovery:`, so the normal run and the recovery pass are distinguishable.

### Diagnostics when no answer was posted

An updated marker that says only "no answer" leaves you guessing why, so it also carries a short block:

- the turn kind and the issue or pull request;
- the agent's exit code, or the signal that ended it, and how long it ran;
- whether the checkout changed during the run — a new branch, a pull request for it, or new commits on the checked-out branch;
- the **file name** of the full transcript, and nothing else about it;
- the last 20 lines of what the agent said and printed, at most 4 KB, in a collapsed `<details>` block, with token-shaped strings (GitHub and cloud tokens, `Bearer` values, `*_TOKEN=` style assignments, private keys) replaced by `[redacted]`.

The complete output of every run is saved as `.automata/runs/<timestamp>-issue-<n>.log` (`pr-<n>` for a pull-request turn), stdout and stderr both, so you can read it on the machine that ran `do-work`. Its path and contents are never posted, but its file name always is, so you can look for it on the machine that ran the turn; if the file could not be written the comment says so. The transcript is raw and unredacted, so it is created readable by your user only (`0600`, in a `0700` directory), and an existing file is never overwritten. The directory holds its own `.gitignore` (an existing one is left alone), so a transcript never makes the working tree dirty. Files are not pruned; delete old ones when you like.

**Second opinion.** After the pattern redaction, `do-work` asks the executor that ran the turn (`claude -p` or `codex exec`, same model and effort, no permission bypass, 120 s limit) to remove everything in the excerpt that still looks like a secret: bare random strings, connection strings with credentials, e-mail addresses and so on. What the model returns goes through the pattern redaction once more before it is posted. If that call fails, times out, or returns nothing usable, the excerpt is **not posted at all**; the comment says only that it was withheld and why (`Claude Code exited with code 1`, a timeout, a missing binary), never any model output. The call happens only for a run that posted no answer and had output to show, and it sends the already-redacted excerpt (at most 4 KB) to that executor's service, so it adds no new recipient beyond the one that already ran the turn.

Each line is redacted as it is kept, and the excerpt is redacted again *before* it is cut to size, so a cut never leaves half a token behind. A private key is masked from its `BEGIN` line to its `END` line, even when the `BEGIN` line falls outside the last 20. Redaction is still best-effort — a secret in a shape it does not know, such as a bare random string, passes through — which is why only an excerpt is posted and the file name is all that points at the rest. Set `doWork.postRunLog` to `false` (`automata config set do-work-post-run-log false`, or the *Diagnostics for a Silent Run* wizard screen) to get the plain one-sentence comment back and skip saving transcripts.

A third comment appears only when the timing was unlucky: if an authorized account posts while a run is already in flight, that message cannot reach the run, and because the agent's answer is newer the next tick will not see it as new either. A stateless boundary cannot carry it forward, so the agent says so and asks for it to be posted again. The same applies to an issue message buried by the pickup note. Either case reports the item as degraded (exit 2) rather than losing the message in silence.

The marker is deleted only after the answer is confirmed to exist, never on the strength of the executor's exit code — a run can exit non-zero having posted a good reply, and exit zero having posted nothing. Updating keeps the comment's creation time, so a run that produced nothing still holds the boundary and is **not** retried automatically; the updated text is what asks a human to step in.

The update deliberately does not claim that nothing changed: a run can commit and push and merely fail to comment, and a failed run can leave partial work behind. It points at the branch instead.

---

## Assignment

`do-work` claims the surfaces it works on for `agentUser`, **only when nobody is assigned to them yet**:

| Surface | No assignee | Any assignee |
|---|---|---|
| The issue | assigned to `agentUser` before the first model run | left untouched |
| The pull request | assigned to `agentUser` — on a build turn before the run, and on a discuss turn once the pull request the model opened is first seen | left untouched |

"Any assignee" means exactly that: an issue triaged to a human keeps that person and the agent does **not** add itself beside them, and an issue already assigned to the agent is not re-assigned. The assignee column therefore answers one question — is anyone on this? — and nothing else.

The two surfaces are decided independently, so an issue a human owns can still have its pull request claimed, and vice versa.

A **`pr-orphan` turn is the one exception: it claims nothing.** There is no issue to assign, and the orphan pass discovers candidates by the pull request's *own* labels, assignees or title — so with `issueDiscoveryTechnique: assignee`, claiming an unassigned orphan would make it match the filter on every later tick, and the agent would permanently own a pull request the operator never opted in. The `working…` marker on the pull request is the claim there. A build turn is not affected: it reaches its pull request through an issue that matched the filter, not through the pull request's assignees. The work plan and `--dry-run` both say `pull request not claimed (orphan pass)` rather than staying silent: on that one surface, silence would read as "somebody is already on it" when in fact nobody is and nobody ever will be.

Both claims require the agent account to have write access on the repository. If a claim fails, a warning is printed and the turn still runs to completion with its normal outcome and exit code: assignment is signalling and does not affect correctness. The underlying calls (`gh issue edit --add-assignee`, `gh pr edit --add-assignee`) are additive, so a human assigning themselves in the same seconds is never overwritten.

`--dry-run` reports both planned claims per item and performs neither; `--dry-run --json` carries them as `needsAssignment` and `prNeedsAssignment` per plan entry.

The two views differ on purpose. A plan line names only what the tick would *do* — `, will assign the issue and the pull request to the agent` — plus any surface the rule exempts; a surface somebody already owns is left unsaid, because the plan is one line per candidate and the absence of `will assign` is the answer. The per-item `Assign` line of a dry run names **every** surface in whichever state it is in (`issue already assigned · would assign pull request #57 to automata-bot`), since that block has the width for it and an operator auditing one item should not have to read silence.

---

## The run lock

A tick is one or more full model sessions, and cron fires on a fixed interval, so overlap is normal. `do-work` holds `.automata/automata.lock` for the whole tick.

To see who holds it right now, without taking it, run [`do-work --check`](#checking-the-loops-health) — it reads this file and classifies it by the same rules described below. The lock records the holder's **working directory** as well as its pid, host and start time, because the [operation logs](#the-operation-log) live in `dirname(cwd)` and a holder running from elsewhere writes them where you are not looking.

Alongside it, `.automata/automata-heartbeat.json` carries what the holder is currently doing — see [what the live tick is doing](#what-the-live-tick-is-doing). It is a separate file on purpose: the lock is the mutual-exclusion primitive, and a diagnostic must not be able to break the thing it is diagnosing. It is removed when the lock is released, and a leftover is harmless because it carries a token the next holder will not match.

- Another **live** instance holds it → print a message and exit 0. Nothing is assigned, posted or invoked.
- The lock is **stale** → it is reclaimed. Stale means: the holder is on this host and its process is gone; or the holder is on another host and the lock is older than `doWork.lockStaleMinutes` (default 120); or the file is unparseable. On this host **liveness wins over age**: a long-running tick keeps its lock however old it is, because stealing it would put two model sessions in one checkout.
- Reclaiming a stale lock is exclusive: a contender must first win an atomic rename of the stale file out of the way, and only the winner may create the replacement. Renaming one's *own* candidate over the lock would not be enough — `rename` replaces unconditionally, so two contenders could each write and each read their own token back.
- Each acquisition records a unique token, and a holder releases only the lock it created — so a holder whose lock was reclaimed cannot evict its replacement on the way out.
- The lock is released on success, failure and interruption. On `SIGINT`/`SIGTERM` the executor is sent `SIGTERM`, escalated to `SIGKILL` if it does not exit, and **awaited** before the lock is released — escalating is not the same as having escalated successfully, since `SIGKILL` is asynchronous. If exit still cannot be confirmed the lock is deliberately **left in place**: handing it to the next tick while a model may still be running is the failure this exists to prevent.

The file is named for automata rather than for `do-work` so other long-running commands can adopt it later.

**Add `.automata/automata.lock` and `.automata/automata-heartbeat.json` to your repository's ignore rules.** automata excludes the path from its own working-tree cleanliness check, so a tick will not skip its own items over it — but nothing makes `git status` ignore it for you, and an operator (or another tool) will otherwise see a stray untracked file. This repository ignores it in its own `.gitignore`; that does nothing for a repository where automata is installed.

---

## Exit codes

| Code | Meaning |
|---|---|
| `0` | The tick completed and every work item was answered. Also used for "nothing to do", "`--dry-run`", and "another instance is running". |
| `2` | Also used when the run lock is held by a process that looks alive but has outlived `doWork.lockStaleMinutes` and whose identity cannot be verified. No work is attempted, but exiting 0 there would hide a loop that has quietly stopped — see [the lock](#the-run-lock). |
| `1` | A precondition or configuration check failed. Nothing was attempted — with one exception: `--pr <n>` is resolved out of the pull-request map, so refusing a number that is not an orphaned open pull request happens after the [pre-flight](#the-repository-hygiene-pre-flight) has already run. No work item is ever processed on this path, and the run lock is always released. |
| `2` | The tick ran, but at least one item ended in any outcome other than `answered`. |

Exit 2 means degraded, not broken. An item was:

- `skipped` — nothing was attempted: branch preparation failed, the marker could not be posted, the item stopped being actionable (including an orphan pull request that has since been linked to an issue, merged or closed), another pull request in the same tick already owns its head branch (`branch-busy`), or the pull request is unsafe to work on (from a fork, or its head *is* the base branch). A dirty tree reaches this path in two cases: the [pre-flight rescue](#1-rescue-uncommitted-changes) itself failed, or an executor earlier in the *same* tick left changes behind — the pre-flight runs once, before the first item, so it cannot clean up after one. When a pre-flight step is the cause, the skip line names it (see [reporting](#reporting));
- `failed` — the run errored, a read failed before the executor was reached, or the run was refused before it started (an unrecognised `tool:` directive). A marker is updated only if one had already been posted;
- `deferred` — the run cap was reached. The cap counts model runs, so a skipped item does not consume one;
- `answered-no-reply` — the run finished without posting anything, or it answered but an authorized message arrived mid-run and had to be flagged. Either way a human must reply.

A degraded [pre-flight](#the-repository-hygiene-pre-flight) also produces exit 2 on its own — a rescue that could not push, a base branch that would not fast-forward, a branch whose state could not be read, or a branch that was pushed but got no draft pull request. Exit 1 is not used for it: by then the tick has run, so "nothing was attempted" would be false.

A healthy idle loop stays quiet at exit 0, which keeps cron mail meaningful.

---

## The operation log

[`do-work --check`](#checking-the-loops-health) reads both of these files back and summarises them, which is usually easier than reading them by hand.

Every non-dry-run `do-work` invocation appends to two plain-text files in the **parent directory of the working directory** — so a checkout at `~/workspaces/my-repo` writes to `~/workspaces/`:

```text
~/workspaces/
├── automata-execution.log   ← one line per invocation (newest 1000 lines kept)
├── automata-work.log        ← one record per invocation that ran the executor (30 days kept)
└── my-repo/                 ← where you run do-work
```

Several checkouts under one parent share the two files. The repository slug on every line and every record header keeps them apart.

When the parent directory is not writable — `/workspaces` for the container user of a devcontainer, say — both files go to `automata-<uid>/` under the system temp directory (`os.tmpdir()`, usually `/tmp/automata-<uid>/`, a private per-user folder so another user cannot leave it unwritable) instead. `do-work --check` reports the directory actually in use.

Nothing to configure, and nothing to turn on: the location, the 1000-line cap and the 30-day window are all fixed.

### `automata-execution.log`

One line per invocation, including invocations that found nothing to do. Fields are `key=value` and every outcome bucket is present even at zero, so `grep -c 'runs=0'` is a meaningful query.

```text
2026-09-10T06:51:36.412Z do-work repo=acme/widget items=2 answered=1 answered-no-reply=0 skipped=0 failed=0 deferred=1 runs=1 exit=2 dur=42.1s
2026-09-10T06:56:03.008Z do-work repo=acme/widget items=0 answered=0 answered-no-reply=0 skipped=0 failed=0 deferred=0 runs=0 exit=0 dur=1.8s
2026-09-10T07:01:02.771Z do-work repo=acme/widget items=0 answered=0 answered-no-reply=0 skipped=0 failed=0 deferred=0 runs=0 exit=0 dur=0.3s note=lock-held
2026-09-10T07:06:01.334Z do-work repo=acme/widget items=0 answered=0 answered-no-reply=0 skipped=0 failed=0 deferred=0 runs=0 exit=1 dur=0.1s note=config-error
```

| Field | Meaning |
|---|---|
| *(first field)* | UTC ISO-8601 timestamp, written when the tick finished |
| *(second field)* | The command — always `do-work` |
| `repo` | `owner/name`, or `-` when the slug could not be resolved |
| `items` | Reported items, including deferred and skipped ones |
| `answered`, `answered-no-reply`, `skipped`, `failed`, `deferred` | Item count per [outcome](#exit-codes) |
| `runs` | Items for which the executor was actually invoked — what `--max-runs` counts |
| `exit` | The process exit code (see [Exit codes](#exit-codes)) |
| `dur` | Wall-clock duration in seconds |
| `sync` | Present only when at least one item's branch needed more than a fast-forward, or could not be synchronized at all: `strategy:count` pairs, comma-separated — e.g. `sync=rebase:1,pull-failed:2`. See [synchronizing a diverged head branch](#synchronizing-a-diverged-head-branch) |
| `note` | Present only for an invocation that ran no tick: `lock-held`, or `config-error` when the run was rejected before the tick began |

After the append, the file is trimmed to its newest 1000 lines.

A line can read `exit=2` with every outcome bucket at zero: that is a tick whose
[repository-hygiene pre-flight](#the-repository-hygiene-pre-flight) degraded before any item
was processed. The pre-flight's own outcome is not broken out into fields here — use the
tick's stdout, or `--json`, for that detail.

`items=0 exit=1` with **no** `note` is the third shape: the tick began and then aborted —
in practice a [`--pr <n>`](#targeting-one-pull-request) that named no orphaned
open pull request. `note=config-error` is the same exit code refused *before* the tick began,
which is why the two are distinguishable here.

Useful queries:

```sh
tail -f ../automata-execution.log                 # watch the loop
awk '{print $1}' ../automata-execution.log | tail -1   # when it last fired
grep 'exit=2' ../automata-execution.log | tail    # the last degraded ticks
grep 'note=lock-held' ../automata-execution.log   # ticks turned away by the run lock
grep 'note=config-error' ../automata-execution.log # ticks rejected before they began
grep 'sync=' ../automata-execution.log            # ticks where a branch needed more than a fast-forward
```

If the newest timestamp is older than your cron interval, the loop is not firing — that is the question this file exists to answer.

### `automata-work.log`

One record per invocation in which the executor was actually invoked for at least one item, listing exactly those items. A tick where everything was deferred by the run cap, skipped for a dirty tree, or simply not actionable writes nothing here.

```text
=== 2026-09-10T06:51:36.412Z acme/widget ===
#53 issue-discuss answered [claude model=opus-5] sync=fast-forward — posted a reply
#51 pr-work answered [codex effort=high] sync=fast-forward — pushed 2 commits
PR #61 pr-orphan answered [claude model=opus-5] sync=rebase — recommended merge

=== 2026-09-10T07:34:11.902Z acme/widget ===
#57 issue-discuss failed [claude] — the executor exited with status 1

```

A record is a `=== <timestamp> <repo> ===` header, one line per invoked item, and a blank separator line. Each item line carries the subject, the [turn kind](#turn-kinds), the outcome, the resolved executor (with `model=` and `effort=` when they were set), the [synchronization strategy](#synchronizing-a-diverged-head-branch) its branch needed, and a brief detail — newlines collapsed and truncated to 200 characters, so one item is always one line.

Only items that reached the executor appear here, so a branch that was *refused* never does; the `sync=` field on the [execution line](#automata-executionlog) is where a refusal is counted.

The subject is `#<issue>` for an issue turn and `PR #<number>` for a [`pr-orphan`](#turn-kinds) turn, which has no issue — the same label the tick printed on stdout, so `grep '#53' ../automata-work.log` cannot confuse issue 53 with pull request 53.

On append, records whose header timestamp is more than 30 days old are dropped. A rolling 30 days, not the previous calendar month: a calendar boundary would delete four weeks of history in one step on the first.

### When the files cannot be written

The logs are diagnostics, never a deliverable. Before writing, automata checks that the directory is writable; if it is not, **both files are skipped silently** — no error, no warning, no change to stdout or to the exit code. Any failure during the write itself is swallowed the same way. A `do-work` tick behaves identically whether or not the logs can be written.

```sh
chmod a-w .. && automata do-work --limit 1 ; echo "exit=$?" ; chmod u+w ..
```

### Known limits

- `--dry-run` writes to neither file, matching its promise that nothing changes.
- An interrupted tick (`Ctrl-C`, `SIGTERM`) writes no line: the process exits from the signal handler before the tick returns.
- A run rejected for bad configuration **does** write a line, marked `note=config-error`. A loop that stopped working because someone edited `.automata/config.json` is otherwise indistinguishable here from cron having stopped firing.
- Only `do-work` writes these files. `implement-next`, `execute`, `execute-prompt` and the `git` subcommands do not.
- When two checkouts under one parent log at the same moment and one of them crosses the 1000-line boundary, the rewrite can lose a line the other just appended. Accepted for a diagnostic log.

---

## Running under cron

```cron
*/15 * * * * cd /workspace/my-repo && /usr/local/bin/automata do-work --silent >> /var/log/automata.log 2>&1
```

Pick an interval comfortably shorter than how long you are willing to wait for a reply, and do not worry about it being shorter than a tick — the lock handles that. See [wiki/Operations.md](wiki/Operations.md).

You do not have to redirect anywhere to keep a record: [the operation log](#the-operation-log) is maintained regardless, and survives the cron mail you never read.

When the loop seems to have stopped, run [`do-work --check`](#checking-the-loops-health) from the same checkout. It reports whether the scheduler is still firing, entirely from automata's own records — it inspects nothing of cron itself, which is not automata's to manage.

---

## What `do-work` never does

- Merge a pull request.
- Close an issue, or close a pull request.
- Push to the base branch, or commit to it.
- Stash, reset, clean or otherwise discard uncommitted changes — the [pre-flight](#the-repository-hygiene-pre-flight) commits and pushes them instead, and if that fails the item is skipped. It does reset or rebase a pull-request branch that has diverged from its remote, but only when every commit on it demonstrably came from the remote, or is already on the remote as the same patch — see [synchronizing a diverged head branch](#synchronizing-a-diverged-head-branch).
- Delete a local branch whose work it cannot prove is finished — it pushes the branch and opens a draft pull request instead. Evidence is a merged pull request, a pull request closed unmerged, or zero commits outside the base branch; a branch whose state it could not read is kept.
- Merge, rebase or reset the base branch to make a pull succeed.
- Act on a message from an account that is not in `allowedUsers` — including the pull request body and commits of a bot such as Dependabot.
- Assign anything on an orphan pull-request turn.
- Start a turn on an orphan pull request that nobody has asked about.
- Read a `tool:` or `model:` directive from anything but the newest message a turn is answering.
- Retry a failed run on its own.
