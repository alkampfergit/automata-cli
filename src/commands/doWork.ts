import { Command } from "commander";
import { WORKING_MARKER } from "../github/workingMarker.js";
import { azdoUnsupportedMessage, isExplicitGitHub } from "../remote/backend.js";
import {
  readConfig,
  DEFAULT_DO_WORK,
  DEFAULT_DO_WORK_ISSUE_DISCUSS_PROMPT,
  DEFAULT_DO_WORK_PR_WORK_PROMPT,
  DEFAULT_DO_WORK_PR_ORPHAN_PROMPT,
  type AutomataConfig,
  type DoWorkEffort,
  type DoWorkModels,
  type Executor,
  type TurnKind,
} from "../config/configStore.js";
import { addClosesRefToPr, getCurrentBranchPr, type GitHubIssue } from "../config/githubService.js";
import {
  assignIssueToAgent,
  assignPrToAgent,
  deleteMarker,
  getIssueSurface,
  getOpenPrLinkMap,
  getPrSurface,
  getAuthenticatedIdentity,
  getAuthenticatedLogin,
  getRepoSlug,
  listCandidateIssues,
  postMarker,
  updateMarker,
  type GhIdentity,
  type MarkerRef,
  type IssueSurface,
  type OpenPrLinkMap,
  type OrphanPr,
} from "../github/ghWorkService.js";
import { identityProblemFor } from "../github/identity.js";
import type { RawMessage, Participants } from "../github/conversation.js";
import {
  claimStates,
  decideOrphanPrWork,
  decideWork,
  selectLinkedPr,
  skipDuplicateHeadBranches,
  type Decision,
  type IssueState,
  type WorkItem,
} from "../github/workDetection.js";
import { composePromptWithinBudget } from "../github/workPrompt.js";
import {
  describeExecution,
  describeInvalidTool,
  parseRunDirective,
  resolveExecution,
  triggeringMessage,
  type ResolvedExecution,
  type ResolveExecutionResult,
} from "../github/runDirective.js";
import {
  analyseAnswer,
  messagesBetween,
  promptWatermark,
  type AnswerAnalysis,
} from "../github/markerReconciliation.js";
import { prepareBaseBranch, preparePrBranch } from "../git/workspaceService.js";
import {
  describePreflightFailures,
  describeRescueRemains,
  runRepoHygiene,
  type HygieneReport,
  type PruneOutcome,
} from "../git/repoHygiene.js";
import { getCurrentBranch, revParse } from "../git/gitService.js";
import {
  RunTranscript,
  type ExcerptOutcome,
  renderRunDiagnostics,
  transcriptLabel,
  type RunSideEffects,
  type RunSink,
} from "../run/runTranscript.js";
import { scrubExcerpt } from "../run/secondOpinion.js";
import {
  CLAUDE_AUTH_MARKER,
  CLAUDE_AUTH_REASON,
  CLAUDE_AUTH_REMEDY,
  ClaudeAuthTail,
  detectClaudeAuthFailure,
  renderClaudeAuthComment,
} from "../run/claudeAuth.js";
import { readTranscriptTail, recoverAnswer, type RecoveryResult } from "../run/answerRecovery.js";
import {
  acquireRunLock,
  inspectRunLock,
  RUN_LOCK_RELATIVE_PATH,
  type LockHandle,
} from "../run/runLock.js";
import {
  inspectLogDirectory,
  readExecutionTicks,
  readWorkRecords,
  recordTick,
  type TickLogItem,
} from "../run/operationLog.js";
import { startCommandTrace, stopCommandTrace, takeCommandTrace } from "../run/commandTrace.js";
import type { HeartbeatItem, HeartbeatUpdate } from "../run/heartbeat.js";
import { inspectRepoStatus } from "../git/repoStatus.js";
import {
  assembleReport,
  gitSection,
  lockSection,
  renderText,
  sectionTitle,
  tickSection,
  toJson,
  workSection,
  TICK_HISTORY,
  WORK_HISTORY,
  type BlockedHeader,
  type CheckReport,
  type CheckSection,
  type LockContext,
} from "../run/checkReport.js";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { version } from "../version.js";
import { runClaude, buildClaudeArgs } from "../claude/claudeService.js";
import { runCodex, buildCodexArgs } from "../codex/codexService.js";
import { terminateTrackedChildren } from "../cli/childRegistry.js";
import { shellQuote, normalizeEffortOption, resolveCommand } from "../cli/spawnUtils.js";

type Outcome = "answered" | "answered-no-reply" | "skipped" | "failed" | "deferred";

/**
 * The marker of the item currently running, so an interrupted tick can explain
 * itself. Without this, `SIGTERM` exits with a `working…` comment still in place
 * holding the boundary, and the message behind it is never answered — with
 * nothing on GitHub saying why.
 */
let inFlightMarker: { marker: MarkerRef; item: WorkItem } | null = null;

/**
 * How the item currently running got its branch synchronised, so a throw after
 * the branch was already moved still reaches the operation log. `runTick`
 * catches an exception from `processItem` and builds its own report, which
 * cannot see the one being assembled inside — and a reset or a rebase that
 * happened is exactly what an operator reading the log afterwards needs.
 */
let inFlightSync: string | null = null;

/**
 * The run lock this tick holds, so any depth of the call stack can publish a
 * heartbeat without the handle being threaded through six signatures.
 *
 * Module state rather than a parameter for the same reason `inFlightMarker` and
 * `inFlightSync` are: the writers sit inside `processItem`, which already has
 * six early returns, and a handle passed down would have to be optional at every
 * one of them. Null outside a held lock — a dry run publishes nothing.
 */
let lockHandle: LockHandle | null = null;

/**
 * The item the tick is on, so the executor's own heartbeat keeps naming it.
 * Cleared between items, because a stale ordinal is worse than none.
 */
let heartbeatItem: HeartbeatItem | null = null;

/** Publish a heartbeat if a lock is held. Best-effort at every level below this. */
function beat(update: HeartbeatUpdate): void {
  lockHandle?.heartbeat(update);
}

interface DoWorkOptions {
  with?: string;
  model?: string;
  effort?: string;
  issue?: string;
  pr?: string;
  limit: string;
  maxRuns?: string;
  dryRun?: boolean;
  json?: boolean;
  silent?: boolean;
  check?: boolean;
  /** Commander's `--no-fetch` counterpart: true unless the flag was given. */
  fetch?: boolean;
  /** Record every `git`/`gh` call and show the work behind the report. */
  verbose?: boolean;
}

interface Settings {
  baseBranch: string;
  protectedBranches: string[];
  /**
   * The inputs to the per-item executor/model resolution, not the answer: the
   * newest message on each item can override both, so the effective values are
   * resolved per work item rather than once per tick.
   */
  withOption: Executor | undefined;
  modelOption: string | undefined;
  configExecutor: Executor | undefined;
  configModels: DoWorkModels | undefined;
  effortOption: string | undefined;
  configEfforts: DoWorkEffort | undefined;
  maxRuns: number;
  lockStaleMinutes: number;
  /** Estimated token budget of one prompt; older conversation messages are dropped above it. */
  maxPromptTokens: number;
  /** Render the health report when the tick exits having done nothing. */
  dumpOnBlock: boolean;
  /** Append diagnostics and save a transcript when a run posts no answer. */
  postRunLog: boolean;
  limit: number;
  participants: Participants;
  prompts: Record<TurnKind, string>;
  technique: NonNullable<AutomataConfig["issueDiscoveryTechnique"]>;
  discoveryValue: string;
  onlyIssue: number | undefined;
  onlyPr: number | undefined;
}

interface ItemReport {
  /** Null for a `pr-orphan` item: there is no issue. */
  issue: number | null;
  /** The pull request the item is about, or null for a discussion turn. */
  pr: number | null;
  title: string;
  turn: TurnKind | null;
  outcome: Outcome;
  detail: string;
  /** True only when the executor was actually invoked — what the run cap counts. */
  ranExecutor?: boolean;
  /** Present once the item got far enough for the executor and model to be resolved. */
  execution?: ResolvedExecution;
  /**
   * How the item's branch was synchronised, or why it was not. Operation log
   * only — the `--json` item shape is deliberately unchanged.
   */
  sync?: string;
  /** True when the run stopped because Claude Code is not signed in. */
  claudeAuth?: boolean;
}

/**
 * How an item or a skip is named in the plan, the progress lines, the summary
 * and the work log.
 *
 * A `pr-orphan` item has no issue, and a bare `#61` would be indistinguishable
 * from issue 61 in a log an operator reads out of cron mail. The work log takes
 * the label from here rather than formatting its own, so a line in
 * `automata-work.log` names an item exactly as the tick's stdout did.
 */
function subjectLabel(issue: number | null, pr: number | null): string {
  if (issue !== null) return `#${String(issue)}`;
  // Every decision carries one or the other; the last branch keeps this total.
  return pr === null ? "#?" : `PR #${String(pr)}`;
}

function itemLabel(item: WorkItem): string {
  return subjectLabel(item.issue?.number ?? null, item.pr?.number ?? null);
}

/** The same label for a finished item, whose numbers are already flattened. */
function reportLabel(report: ItemReport): string {
  return subjectLabel(report.issue, report.pr);
}

/** The item's own title: the issue's, or the pull request's when there is none. */
function itemTitle(item: WorkItem): string {
  return item.issue?.title ?? item.pr?.title ?? "";
}

/** stdout carries the plan and the summary; stderr carries progress and warnings. */
function out(message: string): void {
  process.stdout.write(message);
}

function progress(message: string): void {
  process.stderr.write(message);
}

/**
 * The current invocation, for the benefit of `fail()`.
 *
 * Null for a dry run and until the action starts, so nothing is logged for an
 * invocation that is not meant to leave a trace.
 */
let loggableInvocation: { startedAt: number } | null = null;

function fail(message: string): never {
  process.stderr.write(`Error: ${message}\n`);
  // Every `fail()` is a pre-flight misconfiguration that exits before the tick
  // begins. Without a line here a loop that stopped working because someone
  // edited `.automata/config.json` looks exactly like cron having stopped
  // firing — the one confusion the execution log exists to remove.
  if (loggableInvocation !== null) {
    const { startedAt } = loggableInvocation;
    loggableInvocation = null;
    logTick([], 1, startedAt, "config-error");
  }
  process.exit(1);
}

/**
 * A configuration or invocation fault found while resolving settings.
 *
 * Thrown rather than exited so that `--check` can *report* a bad configuration
 * instead of dying on it — which is most of the point of the diagnostic, since
 * a single mistyped key is enough to stop the loop on every tick. `do-work`
 * itself keeps its behaviour to the letter: `resolveSettings` catches this and
 * routes it straight back into `fail()`, with the same message and the same
 * `config-error` log line.
 */
class SettingsError extends Error {}

function failSettings(message: string): never {
  throw new SettingsError(message);
}

/**
 * Parse the whole token, not a prefix of it.
 *
 * `Number.parseInt` accepts "42junk" and "3.5", which for `--issue` means
 * silently targeting a different issue than the operator typed.
 */
function parsePositiveInt(value: string, label: string): number {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) {
    failSettings(`${label} must be a positive integer (got "${value}").`);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    failSettings(`${label} must be a positive integer within the safe range (got "${value}").`);
  }
  return parsed;
}

export type SettingsResult = { ok: true; settings: Settings } | { ok: false; error: string };

/**
 * Resolve settings without exiting.
 *
 * `verifyIdentity` is the one behaviour that differs between callers: a tick
 * must refuse to run under the wrong `gh` account, while `--dry-run` posts
 * nothing and `--check` reports the same condition as a finding instead of
 * dying of it.
 */
function resolveSettingsResult(options: DoWorkOptions, verifyIdentity: boolean): SettingsResult {
  try {
    return { ok: true, settings: buildSettings(options, verifyIdentity) };
  } catch (err) {
    if (err instanceof SettingsError) return { ok: false, error: err.message };
    throw err;
  }
}

/**
 * The configuration every turn needs before any GitHub call is worth making.
 *
 * Each miss names the `automata config set` that fixes it: on an unattended
 * loop the message in the log is the only thing the operator gets.
 */
function requireParticipants(config: AutomataConfig): {
  allowedUsers: string[];
  agentUser: string;
  technique: NonNullable<AutomataConfig["issueDiscoveryTechnique"]>;
  discoveryValue: string;
} {
  if (!isExplicitGitHub(config)) {
    failSettings(
      azdoUnsupportedMessage(
        "do-work",
        "It needs the GitHub issue conversation APIs; set the remote with `automata config set type gh`.",
      ),
    );
  }
  if (!config.issueDiscoveryTechnique) {
    failSettings(
      "No issue discovery technique configured. Run `automata config set issue-discovery-technique <value>`.",
    );
  }
  if (!config.issueDiscoveryValue) {
    failSettings(
      "No issue discovery value configured. Run `automata config set issue-discovery-value <value>`.",
    );
  }

  const allowedUsers = (config.allowedUsers ?? []).filter((user) => user.trim().length > 0);
  if (allowedUsers.length === 0) {
    failSettings(
      "No allowed users configured. Run `automata config set allowed-users <user1,user2>`.",
    );
  }

  const agentUser = (config.agentUser ?? "").trim();
  if (agentUser.length === 0) {
    failSettings("No agent user configured. Run `automata config set agent-user <login>`.");
  }

  return {
    allowedUsers,
    agentUser,
    technique: config.issueDiscoveryTechnique,
    discoveryValue: config.issueDiscoveryValue,
  };
}

/** `--with`, validated against the two executors automata knows how to drive. */
function resolveWithOption(value: string | undefined): Executor | undefined {
  if (value === undefined) return undefined;
  const requested = value.toLowerCase();
  if (requested !== "claude" && requested !== "codex") {
    failSettings(`--with must be 'claude' or 'codex', got '${value}'.`);
  }
  return requested;
}

/** `--effort`, rejected as a settings fault rather than as an exit. */
function resolveEffort(value: string | undefined): string | undefined {
  const result = normalizeEffortOption(value);
  if (!result.ok) failSettings(result.error);
  return result.value;
}

function buildSettings(options: DoWorkOptions, verifyIdentity: boolean): Settings {
  let config: AutomataConfig;
  try {
    config = readConfig();
  } catch (err) {
    // A configured prompt that cannot be resolved is fatal rather than falling
    // back to the built-in default: on an unattended loop a silent fallback
    // would change agent behaviour invisibly.
    failSettings((err as Error).message);
  }

  const { allowedUsers, agentUser, technique, discoveryValue } = requireParticipants(config);
  validateDoWorkConfig((config as { doWork?: unknown }).doWork);
  const doWork = config.doWork ?? {};
  const withOption = resolveWithOption(options.with);

  if (verifyIdentity) {
    const problem = describeIdentityProblem(agentUser, allowedUsers);
    if (problem !== null) failSettings(problem);
  }

  return {
    baseBranch: doWork.baseBranch ?? DEFAULT_DO_WORK.baseBranch,
    protectedBranches: doWork.protectedBranches ?? DEFAULT_DO_WORK.protectedBranches,
    withOption,
    modelOption: options.model,
    configExecutor: doWork.executor,
    configModels: doWork.models,
    // Rejected here rather than per item: an empty `--effort` is an operator
    // mistake on this invocation, not a property of any one work item. The
    // configured per-executor defaults are trimmed inside `resolveExecution`,
    // which is where the executor in use is finally known. Routed through
    // `failSettings` rather than `resolveEffortOption`, whose rejection exits the
    // process — which would take `--check` down before it printed a section.
    effortOption: resolveEffort(options.effort),
    configEfforts: doWork.effort,
    maxRuns:
      options.maxRuns !== undefined
        ? parsePositiveInt(options.maxRuns, "--max-runs")
        : (doWork.maxRunsPerTick ?? DEFAULT_DO_WORK.maxRunsPerTick),
    lockStaleMinutes: doWork.lockStaleMinutes ?? DEFAULT_DO_WORK.lockStaleMinutes,
    maxPromptTokens: doWork.maxPromptTokens ?? DEFAULT_DO_WORK.maxPromptTokens,
    dumpOnBlock: doWork.dumpOnBlock ?? DEFAULT_DO_WORK.dumpOnBlock,
    postRunLog: doWork.postRunLog ?? DEFAULT_DO_WORK.postRunLog,
    limit: parsePositiveInt(options.limit, "--limit"),
    participants: { allowedUsers, agentUser },
    prompts: {
      "issue-discuss": doWork.prompts?.issueDiscuss ?? DEFAULT_DO_WORK_ISSUE_DISCUSS_PROMPT,
      "pr-work": doWork.prompts?.prWork ?? DEFAULT_DO_WORK_PR_WORK_PROMPT,
      "pr-orphan": doWork.prompts?.prOrphan ?? DEFAULT_DO_WORK_PR_ORPHAN_PROMPT,
    },
    technique,
    discoveryValue,
    onlyIssue: options.issue === undefined ? undefined : parsePositiveInt(options.issue, "--issue"),
    onlyPr: options.pr === undefined ? undefined : parsePositiveInt(options.pr, "--pr"),
  };
}

/**
 * The reason this `gh` identity must not run a tick, or null when it may.
 *
 * Returns rather than exits so that `--check` can report the misconfiguration
 * while `do-work` still refuses to run under it — one description of the fault,
 * two deliveries.
 *
 * Refuse to run as an account that is allowed to instruct the agent.
 *
 * Everything the agent posts — the marker especially — is attributed to whoever
 * `gh` is authenticated as. If that account is in `allowedUsers`, the marker
 * itself reads as a new instruction, so every tick would answer the marker left
 * by the previous tick: an unbounded self-triggering loop, and the one
 * misconfiguration the marker design cannot defend against.
 *
 * Any *known* mismatch is fatal, not just an authorized one: a marker posted
 * under an account that is neither the agent nor authorized is filtered out of
 * the conversation entirely, so the boundary never advances and the same message
 * starts a run on every tick. Only an *unverifiable* login proceeds, with a
 * warning — a GitHub App installation token legitimately has no user.
 */
function describeIdentityProblem(agentUser: string, allowedUsers: string[]): string | null {
  const login = getAuthenticatedLogin();
  if (login === null) {
    progress(
      "Warning: could not determine which account `gh` is authenticated as; " +
        `assuming it is the agent (${agentUser}).\n`,
    );
    return null;
  }
  return identityProblemFor(login, agentUser, allowedUsers);
}

interface PlannedRun {
  prompt: string;
  bin: string;
  args: string[];
  /** Holds the exact bytes the real run writes to the executor's stdin. */
  promptFile: string;
  /** The argv and the stdin redirect rendered as a shell-pasteable command line. */
  command: string;
}

/**
 * The executor and model for one work item.
 *
 * Per item, not per tick: the newest authorized message the turn answers may
 * carry `tool:` / `model:`, and a tick answers several issues with their own
 * newest messages. `Settings` therefore holds the inputs and this holds the
 * answer, so no item can leak its choice into the next one.
 */
function resolveItemExecution(
  item: WorkItem,
  settings: Settings,
): ReturnType<typeof resolveExecution> {
  const trigger = triggeringMessage(item);
  return resolveExecution({
    directive:
      trigger === null
        ? { tool: undefined, model: undefined, effort: undefined }
        : parseRunDirective(trigger.body),
    withOption: settings.withOption,
    modelOption: settings.modelOption,
    configExecutor: settings.configExecutor,
    configModels: settings.configModels,
    effortOption: settings.effortOption,
    configEfforts: settings.configEfforts,
    defaultExecutor: DEFAULT_DO_WORK.executor,
  });
}

/**
 * Drop the `ok` discriminant, leaving just the resolved values. Written once so
 * the real run and the dry run cannot disagree; the declared return type makes
 * a field added to `ResolvedExecution` and forgotten here a compile error.
 */
function toExecution(resolved: Extract<ResolveExecutionResult, { ok: true }>): ResolvedExecution {
  return {
    executor: resolved.executor,
    executorSource: resolved.executorSource,
    model: resolved.model,
    modelSource: resolved.modelSource,
    effort: resolved.effort,
    effortSource: resolved.effortSource,
  };
}

function describePromptOverBudget(detail: string): string {
  return `the prompt is over budget: ${detail}`;
}

/**
 * What would be executed for a work item, built with the same argv builders the
 * real invocation uses so `--dry-run` cannot drift from what actually happens.
 */
function planRun(item: WorkItem, settings: Settings, execution: ResolvedExecution): PlannedRun | { refusal: string } {
  const repo = getRepoSlug();
  const composed = composePromptWithinBudget(
    {
      item,
      repo,
      agentUser: settings.participants.agentUser,
      baseBranch: settings.baseBranch,
      frame: settings.prompts[item.turn],
    },
    settings.maxPromptTokens,
  );
  if (!composed.ok) return { refusal: describePromptOverBudget(composed.detail) };
  const prompt = composed.prompt;

  // The resolved path, not the bare name: this is literally what gets spawned.
  const bin = resolveCommand(execution.executor === "codex" ? "codex" : "claude");
  // `verbose: true` unconditionally, because `runClaude` always streams so the
  // child stays cancellable; `--silent` suppresses printing, not the flags.
  const args =
    execution.executor === "codex"
      ? buildCodexArgs(prompt, { yolo: true, model: execution.model, effort: execution.effort, promptOn: "stdin" })
      : buildClaudeArgs(prompt, {
          yolo: true,
          verbose: true,
          model: execution.model,
          effort: execution.effort,
          promptOn: "stdin",
        });

  // The one thing a dry run writes: the prompt, where the printed `<` redirect reads it.
  const promptFile = writePromptFile(item, repo, prompt);
  const command = `${[bin, ...args].map(shellQuote).join(" ")} < ${shellQuote(promptFile)}`;
  return { prompt, bin, args, promptFile, command };
}

/**
 * Write a dry run's prompt into a private directory under the temporary
 * directory. The name is fixed per repository, subject and turn, so repeated
 * dry runs overwrite one file instead of piling up.
 *
 * The prompt holds private issue conversations, so the directory is owner-only
 * (`0700`) and the file is `0600`. An existing file is removed first and
 * recreated with `wx`, so a planted symlink is never followed. The repository
 * part of the name carries a hash of `owner/repo`, because joining the two with
 * a hyphen alone maps `a/b-c` and `a-b/c` to the same name.
 */
function writePromptFile(item: WorkItem, repo: { owner: string; repo: string }, prompt: string): string {
  const subject = item.issue !== null ? `issue-${String(item.issue.number)}` : `pr-${String(item.pr?.number ?? 0)}`;
  const identity = createHash("sha256").update(`${repo.owner}/${repo.repo}`).digest("hex").slice(0, 12);
  const label = `${repo.owner}-${repo.repo}`.replaceAll(/[^A-Za-z0-9._-]/g, "-");
  const name = `automata-prompt-${label}-${identity}-${subject}-${item.turn}.txt`.replaceAll(/[^A-Za-z0-9._-]/g, "-");
  const file = join(privatePromptDir(), name);
  rmSync(file, { force: true });
  writeFileSync(file, prompt, { encoding: "utf8", flag: "wx", mode: 0o600 });
  return file;
}

/** The owner-only directory for dry-run prompt files; refuses one that is not ours or not private. */
function privatePromptDir(): string {
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  const dir = join(tmpdir(), uid === undefined ? "automata-prompts" : `automata-prompts-${String(uid)}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  const foreign = uid !== undefined && stat.uid !== uid;
  const open = process.platform !== "win32" && (stat.mode & 0o077) !== 0;
  if (!stat.isDirectory() || foreign || open) {
    throw new Error(`Refusing to write the dry-run prompt: ${dir} is not a private directory owned by you.`);
  }
  return dir;
}

/**
 * What the tick would do to the assignee lists, per surface: the `Assign` line
 * of a dry run's per-item block.
 *
 * Every surface the item has is named, in whichever state it is in: "already
 * assigned" for a surface nobody would touch is the answer an operator auditing
 * an unattended tick needs, and silence there would read as "the claim was
 * forgotten". The plan line is terser — see `describePlanClaim`.
 */
function describeAssignment(item: WorkItem, agentUser: string): string {
  return claimStates(item)
    .map((claim) => {
      // The issue needs no number here: it is the block's own heading.
      const label = claim.surface === "issue" ? "issue" : `pull request #${String(claim.number)}`;
      switch (claim.state) {
        case "would-claim":
          return `would assign ${label} to ${agentUser}`;
        case "already-assigned":
          return `${label} already assigned`;
        case "rule-exempt":
          // Never claimed, by design — see the `prNeedsAssignment` note on the
          // orphan item in `workDetection.ts`.
          return `${label} not claimed (orphan pass)`;
      }
    })
    .join(" · ");
}

/**
 * The claim suffix of a plan line.
 *
 * "Already assigned" stays unsaid: the plan is one line per candidate, and a
 * state the tick does not act on does not earn the width — the absence of
 * "will assign" is the answer. An **exemption** is said out loud, because it is
 * a rule rather than a state: an operator auditing an unattended tick would
 * otherwise read the silence on an orphan pull request as "somebody is already
 * on it", when in fact nobody is and nobody ever will be.
 */
function describePlanClaim(item: WorkItem): string {
  const claims = claimStates(item);
  const would = claims
    .filter((claim) => claim.state === "would-claim")
    .map((claim) => `the ${claim.surface}`);
  const exempt = claims
    .filter((claim) => claim.state === "rule-exempt")
    .map((claim) => claim.surface);
  const parts: string[] = [];
  if (would.length > 0) parts.push(`will assign ${would.join(" and ")} to the agent`);
  if (exempt.length > 0) parts.push(`${exempt.join(" and ")} not claimed (orphan pass)`);
  return parts.length === 0 ? "" : `, ${parts.join(", ")}`;
}

/** The per-item summary header printed above the command on a dry run. */
function describePlannedRun(
  item: WorkItem,
  settings: Settings,
  run: PlannedRun,
  execution: ResolvedExecution,
): string {
  const rule = "─".repeat(72);
  const branchAction = item.turn === "issue-discuss" ? " and pull" : " and fast-forward";
  const assignment = describeAssignment(item, settings.participants.agentUser);
  const markerTarget = markerSurfaceLabel(item);
  const lines = [
    rule,
    describeSubject(item),
    rule,
    `  Turn         ${item.turn}`,
    `  Why          ${item.reason}`,
    `  Branch       ${item.branch} (would check out${branchAction})`,
    `  Assign       ${assignment}`,
    `  Marker       would post on ${markerTarget}`,
    `  Executor     ${describeExecution(execution)}`,
    "  Permissions  bypassed (do-work always runs unattended)",
    `  Prompt       ${String(run.prompt.length)} chars — frame + assembled context`,
    "",
    "  Command that would be launched (the prompt is read from the file on stdin):",
    rule,
    run.command,
    rule,
    "",
  ];
  return lines.join("\n") + "\n";
}

/** The heading of an item's dry-run block: the issue, or the pull request when there is none. */
function describeSubject(item: WorkItem): string {
  return item.issue !== null
    ? `Issue #${String(item.issue.number)} — ${item.issue.title}`
    : `Pull request #${String(item.pr?.number ?? 0)} — ${itemTitle(item)}`;
}

/** The dry-run header for an item a real tick would refuse without invoking anything. */
function describeRefusedRun(item: WorkItem, refusal: string): string {
  const rule = "─".repeat(72);
  return (
    [
      rule,
      describeSubject(item),
      rule,
      `  Turn         ${item.turn}`,
      `  Why          ${item.reason}`,
      `  Executor     refused — ${refusal}`,
      "  Command      none; a real tick would post the working marker and then replace it with this refusal",
      "",
    ].join("\n") + "\n"
  );
}

/**
 * Check the hand-edited parts of `.automata/config.json`.
 *
 * The types say these fields are well formed; the file on disk makes no such
 * promise. An unrecognised executor used to fall through to Claude, and a
 * negative run cap used to read as unlimited — both silent, on an unattended
 * loop, which is the worst place for a silent misreading.
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A field that must be a non-empty string if present at all. */
function validateOptionalString(
  container: Record<string, unknown>,
  key: string,
  path: string,
): void {
  const value = container[key];
  if (value === undefined || value === null) return;
  if (typeof value !== "string" || value.trim().length === 0) {
    failSettings(`${path} must be a non-empty string.`);
  }
}

function validateOptionalInt(
  container: Record<string, unknown>,
  key: string,
  path: string,
  min: number,
  hint: string,
): void {
  const value = container[key];
  if (value === undefined || value === null) return;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) {
    failSettings(`${path} must be ${hint}, got ${JSON.stringify(value)}.`);
  }
}

function validateDoWorkConfig(section: unknown): void {
  // Read as untrusted JSON, not as the declared type: the file is hand-edited,
  // so `{"prompts": "custom.md"}` would otherwise be silently accepted (falling
  // back to the built-in prompts) and a numeric `baseBranch` would throw from
  // `.trim()` instead of producing the actionable error this promises.
  if (section === undefined || section === null) return;
  if (!isPlainObject(section)) {
    failSettings(`doWork must be an object, got ${JSON.stringify(section)}.`);
  }

  const executor = section["executor"];
  if (executor !== undefined && executor !== "claude" && executor !== "codex") {
    failSettings(`doWork.executor must be 'claude' or 'codex', got ${JSON.stringify(executor)}.`);
  }

  validateOptionalString(section, "baseBranch", "doWork.baseBranch");
  validateOptionalInt(
    section,
    "maxRunsPerTick",
    "doWork.maxRunsPerTick",
    0,
    "a non-negative integer (0 = unlimited)",
  );
  validateOptionalInt(
    section,
    "lockStaleMinutes",
    "doWork.lockStaleMinutes",
    1,
    "a positive integer",
  );
  validateOptionalInt(section, "maxPromptTokens", "doWork.maxPromptTokens", 1, "a positive integer");
  validateOptionalBoolean(section, "dumpOnBlock", "doWork.dumpOnBlock");
  validateOptionalBoolean(section, "postRunLog", "doWork.postRunLog");

  validateProtectedBranches(section["protectedBranches"]);
  validateSettingContainer(section["models"], "models", ["claude", "codex"]);
  validateSettingContainer(section["effort"], "effort", ["claude", "codex"]);
  validateSettingContainer(section["prompts"], "prompts", ["issueDiscuss", "prWork", "prOrphan"]);
}

/** A field that must be a boolean if present at all. */
function validateOptionalBoolean(
  container: Record<string, unknown>,
  key: string,
  path: string,
): void {
  const value = container[key];
  if (value === undefined || value === null) return;
  if (typeof value !== "boolean") {
    failSettings(`${path} must be true or false, got ${JSON.stringify(value)}.`);
  }
}

function validateProtectedBranches(value: unknown): void {
  if (value === undefined || value === null) return;
  const isNonEmptyString = (b: unknown): boolean => typeof b === "string" && b.trim().length > 0;
  if (!Array.isArray(value) || !value.every(isNonEmptyString)) {
    failSettings("doWork.protectedBranches must be an array of non-empty strings.");
  }
}

function validateSettingContainer(value: unknown, container: string, keys: string[]): void {
  if (value === undefined || value === null) return;
  if (!isPlainObject(value)) {
    failSettings(`doWork.${container} must be an object, got ${JSON.stringify(value)}.`);
  }
  for (const key of keys) {
    validateOptionalString(value, key, `doWork.${container}.${key}`);
  }
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) {
      failSettings(
        `doWork.${container}.${key} is not a recognised setting; expected one of: ${keys.join(", ")}.`,
      );
    }
  }
}

/**
 * Does the issue pass run at all?
 *
 * `--pr N` on its own means "this pull request", so listing issues as well would
 * contradict the option. Given both `--issue` and `--pr`, both passes run, each
 * restricted to what was named.
 */
function issuePassEnabled(settings: Settings): boolean {
  return settings.onlyPr === undefined || settings.onlyIssue !== undefined;
}

/** The mirror of the above: `--issue N` on its own means "this issue". */
function orphanPassEnabled(settings: Settings): boolean {
  return settings.onlyIssue === undefined || settings.onlyPr !== undefined;
}

function discoverIssues(settings: Settings): GitHubIssue[] {
  if (!issuePassEnabled(settings)) return [];
  const candidates = listCandidateIssues(
    settings.technique,
    settings.discoveryValue,
    settings.limit,
  );

  if (settings.onlyIssue === undefined) {
    if (candidates.length === settings.limit) {
      progress(
        `Note: fetched the maximum of ${String(settings.limit)} issues — there may be more. Use --limit to raise it.\n`,
      );
    }
    return candidates;
  }

  const match = candidates.find((issue) => issue.number === settings.onlyIssue);
  if (match) return [match];

  // Absence from the candidate page is not proof of anything: a matching issue
  // beyond --limit would be reported as non-matching. Ask about this issue.
  const surface = getIssueSurface(settings.onlyIssue);
  if (!issueMatchesFilter(surface, settings)) {
    progress(
      `Note: issue #${String(settings.onlyIssue)} does not match the configured discovery filter ` +
        `(${settings.technique} = ${settings.discoveryValue}); processing it anyway because --issue was given.\n`,
    );
  }
  return [surface.issue];
}

/** The three fields the discovery filter can read, off an issue or off a pull request. */
interface DiscoverySubject {
  labels: string[];
  assignees: string[];
  title: string;
}

/**
 * Does this issue or pull request satisfy the configured discovery filter?
 *
 * One function for both passes deliberately: the orphan pass uses the same
 * `issueDiscoveryTechnique` / `issueDiscoveryValue` as the issue pass — there is
 * no second configuration key — so the two must not be able to interpret the
 * same setting differently.
 */
function matchesDiscoveryFilter(subject: DiscoverySubject, settings: Settings): boolean {
  const value = settings.discoveryValue.toLowerCase();
  switch (settings.technique) {
    case "label":
      return subject.labels.some((label) => label.toLowerCase() === value);
    case "assignee":
      return subject.assignees.some((assignee) => assignee.toLowerCase() === value);
    case "title-contains":
      return subject.title.toLowerCase().includes(value);
  }
}

function issueMatchesFilter(surface: IssueSurface, settings: Settings): boolean {
  return matchesDiscoveryFilter(
    { labels: surface.labels, assignees: surface.assignees, title: surface.issue.title },
    settings,
  );
}

function prMatchesFilter(candidate: OrphanPr, settings: Settings): boolean {
  return matchesDiscoveryFilter(
    { labels: candidate.labels, assignees: candidate.assignees, title: candidate.pr.title },
    settings,
  );
}

/**
 * The issues of this repository a given pull request closes, read out of the
 * link map rather than from a fresh query.
 *
 * Written once because two callers ask it for opposite reasons: `--pr` needs it
 * to explain that a number belongs to the issue pass, and the pre-run refresh
 * needs it to notice that an item gained a closing reference mid-tick.
 */
function issuesClosedBy(linkMap: OpenPrLinkMap, prNumber: number): number[] {
  return [...linkMap.byIssue.entries()]
    .filter(([, prs]) => prs.some((pr) => pr.number === prNumber))
    .map(([issueNumber]) => issueNumber);
}

/**
 * The open pull requests of this repository that close no issue of it and match
 * the discovery filter.
 *
 * Costs no API call of its own: the candidates come out of the link map the tick
 * already pages through exhaustively. That exhaustiveness is also what makes
 * `--pr` answerable from the map alone — a number missing from it is not an open
 * pull request here, and one present but not orphaned belongs to the issue pass.
 */
function discoverOrphanPrs(settings: Settings, linkMap: OpenPrLinkMap): OrphanPr[] {
  if (!orphanPassEnabled(settings)) return [];

  if (settings.onlyPr === undefined) {
    return linkMap.orphans.filter((candidate) => prMatchesFilter(candidate, settings));
  }

  const target = settings.onlyPr;
  const match = linkMap.orphans.find((candidate) => candidate.pr.number === target);
  if (match === undefined) {
    // Thrown, not `fail()`ed: this runs inside the run lock and after the
    // pre-flight, so `process.exit` here would skip the `finally` that releases
    // the lock and leave every tick on another host idle until it goes stale.
    // The caller turns this into the same `Error: …` on stderr and exit 1.
    const closes = issuesClosedBy(linkMap, target);
    if (closes.length > 0) {
      throw new Error(
        `Pull request #${String(target)} closes issue #${String(closes[0])} of this repository, so it is not ` +
          `orphaned and the issue pass owns it. Use \`--issue ${String(closes[0])}\` instead.`,
      );
    }
    throw new Error(
      `#${String(target)} is not an open pull request of this repository. ` +
        "The orphan pass only ever works on open pull requests; use `--issue` for an issue.",
    );
  }

  if (!prMatchesFilter(match, settings)) {
    progress(
      `Note: pull request #${String(target)} does not match the configured discovery filter ` +
        `(${settings.technique} = ${settings.discoveryValue}); processing it anyway because --pr was given.\n`,
    );
  }
  return [match];
}

function buildIssueState(issue: GitHubIssue, linkMap: OpenPrLinkMap): IssueState {
  const issueSurface = getIssueSurface(issue.number);
  const linkedPrs = linkMap.byIssue.get(issue.number) ?? [];
  const selected = selectLinkedPr(linkedPrs);
  return {
    issueSurface,
    linkedPrs,
    prSurface: selected === null ? null : getPrSurface(selected.number),
  };
}

function describePlan(decisions: Decision[]): string {
  const lines = decisions.map((decision) => {
    if (decision.kind === "skip") {
      return `  ${subjectLabel(decision.issue?.number ?? null, decision.pr?.number ?? null)} nothing to do — ${decision.detail}`;
    }
    const item = decision.item;
    return `  ${itemLabel(item)} ${item.turn} on ${item.branch} — ${item.reason}${describePlanClaim(item)}`;
  });
  return lines.length === 0
    ? "  (nothing matched the discovery filter)\n"
    : lines.join("\n") + "\n";
}

/**
 * Add the agent as an assignee, so the claim is visible in the issue list.
 *
 * Only when the issue has *no* assignee. An issue somebody already owns keeps
 * its owner untouched: the assignee column then means "is anyone on this?" and
 * nothing else, which is what makes it readable at a glance.
 *
 * Advisory: a repository where the agent lacks write access must still be able
 * to run the loop, so a failure warns rather than stopping the turn.
 */
function claimIssue(item: WorkItem, settings: Settings): void {
  if (!item.needsAssignment || item.issue === null) return;
  try {
    assignIssueToAgent(item.issue.number, settings.participants.agentUser);
    progress(
      `  assigned issue #${String(item.issue.number)} to ${settings.participants.agentUser}.\n`,
    );
  } catch (err) {
    progress(
      `  warning: could not assign issue #${String(item.issue.number)}: ${(err as Error).message}\n`,
    );
  }
}

/**
 * The same claim on the pull request, so the pull request list reads like the
 * issue list. Same empty-list-only rule, same advisory failure.
 */
function claimPr(prNumber: number, agentUser: string): void {
  try {
    assignPrToAgent(prNumber, agentUser);
    progress(`  assigned pull request #${String(prNumber)} to ${agentUser}.\n`);
  } catch (err) {
    progress(
      `  warning: could not assign pull request #${String(prNumber)}: ${(err as Error).message}\n`,
    );
  }
}

/**
 * Note on the issue that the work is happening on its pull request.
 *
 * The surfaces keep independent boundaries, so a build turn triggered by issue
 * messages must advance the issue's too — otherwise that comment starts another
 * build turn on every tick. Returns false when the note could not be posted, in
 * which case the caller must not proceed; the marker is withdrawn first so
 * neither boundary moves.
 */
function notePickupOnIssue(item: WorkItem, marker: MarkerRef): MarkerRef | null | false {
  // `pr-orphan` is excluded by the turn check: it has no issue to note on.
  if (item.turn !== "pr-work" || item.pr === null || item.issue === null) return null;
  if (!item.issueAnalysis.hasNewMessage) return null;
  try {
    return postMarker(
      "issue",
      item.issue.number,
      `automata do-work: picked this up on pull request #${String(item.pr.number)} — ${item.pr.url}`,
    );
  } catch (err) {
    progress(
      `  skipped: could not note the pickup on issue #${String(item.issue.number)} — ${(err as Error).message}\n`,
    );
    try {
      deleteMarker(marker);
    } catch (deleteErr) {
      progress(
        `  warning: could not withdraw the working marker: ${(deleteErr as Error).message}\n`,
      );
    }
    return false;
  }
}

/**
 * Report issue messages the pickup note buried.
 *
 * The note becomes the issue's newest agent message, so anything authorized that
 * arrived between reading the issue and posting the note is behind the boundary
 * and will never be new again — the same window the prompt watermark closes on
 * the answering surface, one surface over. Reconciliation only re-reads the pull
 * request, so without this those messages vanish unremarked.
 */
function reportIssueMessagesBuriedByNote(
  item: WorkItem,
  note: MarkerRef,
  participants: Participants,
): number {
  if (item.issue === null) return 0;
  const watermark = promptWatermark([item.issueAnalysis.messages]);
  let buried: RawMessage[];
  try {
    const messages = getIssueSurface(item.issue.number).messages;
    buried = messagesBetween(messages, participants, watermark, note.createdAt);
  } catch (err) {
    progress(
      `  warning: could not re-read issue #${String(item.issue.number)}: ${(err as Error).message}\n`,
    );
    return 0;
  }
  if (buried.length === 0) return 0;

  const authors = [...new Set(buried.map((message) => message.author))].join(", ");
  try {
    postMarker(
      "issue",
      item.issue.number,
      `automata do-work: ${authors} posted here while this issue was being picked up, so ` +
        `${buried.length === 1 ? "that message was" : "those messages were"} not included in the run. ` +
        "Please post again to have them acted on.",
    );
  } catch (err) {
    progress(
      `  warning: could not report the buried issue message(s): ${(err as Error).message}\n`,
    );
  }
  return buried.length;
}

/**
 * Re-decide one item against the current state of GitHub.
 *
 * Returns a skip when the issue has since been closed or answered, which is the
 * right outcome: the plan said there was work, and there no longer is.
 */
function refreshItem(item: WorkItem, settings: Settings): Decision {
  // The link map is re-fetched, not reused: if a pull request was opened for
  // this issue while an earlier item ran, the stale map would still say there is
  // none and we would run a discussion turn on the base branch — starting a
  // competing implementation against the branch that already exists.
  const linkMap = getOpenPrLinkMap();
  const policy = {
    baseBranch: settings.baseBranch,
    defaultBranch: linkMap.defaultBranch,
    protectedBranches: settings.protectedBranches,
  };

  if (item.issue === null) return refreshOrphanItem(item, linkMap, settings, policy);

  return decideWork(buildIssueState(item.issue, linkMap), settings.participants, policy);
}

/**
 * Re-decide an orphan pull-request item against the current state of GitHub.
 *
 * The same re-fetched link map answers one more question here: did the pull
 * request gain a closing reference while an earlier item ran? If it did, the
 * issue pass owns it now — running it with the orphan prompt would answer with
 * the wrong instructions — so it is skipped and the next tick picks it up on the
 * correct path.
 */
function refreshOrphanItem(
  item: WorkItem,
  linkMap: OpenPrLinkMap,
  settings: Settings,
  policy: { baseBranch: string; defaultBranch: string | null; protectedBranches: string[] },
): Decision {
  const number = item.pr?.number ?? 0;
  const stillOrphan = linkMap.orphans.some((candidate) => candidate.pr.number === number);
  if (!stillOrphan) {
    const linkedTo = issuesClosedBy(linkMap, number).map(
      (issueNumber) => `#${String(issueNumber)}`,
    );
    return {
      kind: "skip",
      issue: null,
      pr: item.pr,
      reason: linkedTo.length > 0 ? "pr-linked" : "pr-closed",
      detail:
        linkedTo.length > 0
          ? `pull request #${String(number)} now closes ${linkedTo.join(", ")}, so it is no longer orphaned`
          : `pull request #${String(number)} is no longer an open pull request of this repository`,
    };
  }
  return decideOrphanPrWork({ prSurface: getPrSurface(number) }, settings.participants, policy);
}

/** Re-read the surface the turn answered, flattened for the answer analysis. */
function readAnsweringSurface(item: WorkItem): RawMessage[] {
  const pr = item.pr;
  if (pr !== null && item.turn !== "issue-discuss") {
    const surface = getPrSurface(pr.number);
    return [...surface.messages, ...surface.threads.flatMap((thread) => thread.comments)];
  }
  // A discussion turn always has an issue; the guard keeps the function total.
  return item.issue === null ? [] : getIssueSurface(item.issue.number).messages;
}

/**
 * Which surface the turn answers. Both build turns answer on the pull request;
 * only a discussion turn answers on the issue.
 */
function markerSurfaceTarget(item: WorkItem): { surface: "issue" | "pr"; number: number } {
  return item.pr !== null && item.turn !== "issue-discuss"
    ? { surface: "pr", number: item.pr.number }
    : { surface: "issue", number: item.issue?.number ?? 0 };
}

/** The same target as prose, for marker text that points somewhere real. */
function markerSurfaceLabel(item: WorkItem): string {
  const target = markerSurfaceTarget(item);
  return target.surface === "pr"
    ? `pull request #${String(target.number)}`
    : `issue #${String(target.number)}`;
}

/**
 * Tell the humans about authorized messages the run overtook without seeing.
 *
 * A stateless boundary cannot carry them forward — the agent's answer is newer,
 * so the next tick will not see them as new. Nothing can recover them; the only
 * honest option is to say so and ask for a repost.
 */
function reportOvertakenMessages(item: WorkItem, analysis: AnswerAnalysis): void {
  if (analysis.missed.length === 0) return;
  const authors = [...new Set(analysis.toReport.map((message) => message.author))].join(", ");
  const count = analysis.toReport.length;
  const target = markerSurfaceTarget(item);
  try {
    postMarker(
      target.surface,
      target.number,
      `automata do-work: ${authors} posted here while this run was already in progress, so ` +
        `${count === 1 ? "that message was" : "those messages were"} not included in it. ` +
        "Please post again to have them acted on.",
    );
  } catch (err) {
    progress(`  warning: could not report the overtaken message(s): ${(err as Error).message}\n`);
  }
}

/**
 * Decide what becomes of the "working" marker now the run is over.
 *
 * The marker holds the boundary while the run is in flight. Once the model has
 * posted its own answer, that answer is newer and holds the boundary, so the
 * marker is noise and is removed. When nothing was posted, the marker is the
 * only thing that can tell the humans what happened, so it is updated in place —
 * which keeps its creation time, and therefore the boundary, so a failing run is
 * not retried automatically on every later tick.
 */
/**
 * Why a turn ended without a usable answer.
 *
 * `answered-no-reply` has three causes and they are not interchangeable: only
 * "the model posted nothing" may later be overridden by the discovery of a new
 * pull request. Overriding a flagged mid-run message, or an unverified read,
 * would silence a real degradation.
 */
type ReconcileReason = "answered" | "no-answer" | "flagged" | "unverified";

interface Reconciled {
  outcome: Outcome;
  detail: string;
  reason: ReconcileReason;
  /** True when the run stopped because Claude Code is not signed in. */
  claudeAuth?: boolean;
}

async function reconcileMarker(
  item: WorkItem,
  marker: MarkerRef,
  participants: Participants,
  watermark: string | null,
  run: {
    runError: Error | null;
    diagnostics: (() => Promise<string>) | null;
    recovery: (() => Promise<RecoveryResult>) | null;
    claudeAuth: string | null;
  },
): Promise<Reconciled> {
  const { runError, diagnostics, recovery, claudeAuth } = run;
  let analysis: AnswerAnalysis;
  try {
    analysis = analyseAnswer(readAnsweringSurface(item), participants, marker, watermark);
  } catch (err) {
    progress(
      `  warning: could not re-read ${markerSurfaceLabel(item)} to check for an answer: ${(err as Error).message}\n`,
    );
    return reportUnverified(item, marker);
  }

  let recoveryNote: string | null = null;
  let recovered = false;
  // Only a run that finished: a failed run's output is not an answer to publish.
  const canRecover = runError === null && recovery !== null && claudeAuth === null;
  if (analysis.answeredAt === null && canRecover) {
    const attempt = await attemptRecovery(item, marker, participants, watermark, recovery);
    if ("analysis" in attempt) {
      analysis = attempt.analysis;
      recovered = attempt.posted;
    } else {
      recoveryNote = attempt.reason;
    }
  }

  if (analysis.answeredAt !== null) {
    return reportAnswered(item, marker, analysis, runError, recovered);
  }

  if (claudeAuth !== null) return reportClaudeAuth(item, marker, participants, claudeAuth);
  return reportNoAnswer(item, marker, runError, diagnostics, recoveryNote);
}

/** The thread holds an answer: drop the marker and say how it got there. */
function reportAnswered(
  item: WorkItem,
  marker: MarkerRef,
  analysis: AnswerAnalysis,
  runError: Error | null,
  recovered: boolean,
): Reconciled {
  reportOvertakenMessages(item, analysis);
  try {
    deleteMarker(marker);
  } catch (err) {
    progress(`  warning: could not delete the marker comment: ${(err as Error).message}\n`);
  }
  if (analysis.missed.length > 0) {
    return {
      outcome: "answered-no-reply",
      detail: `answered (${String(analysis.toReport.length)} message(s) arrived mid-run and were flagged)`,
      reason: "flagged",
    };
  }
  if (recovered) {
    return {
      outcome: "answered",
      detail: "answered (recovered from the run transcript)",
      reason: "answered",
    };
  }
  return runError === null
    ? { outcome: "answered", detail: "answered", reason: "answered" }
    : {
        outcome: "answered",
        detail: `answered, but the run reported: ${runError.message}`,
        reason: "answered",
      };
}

/** True when the last earlier comment of the agent on the surface carries the login-failure marker. */
function hasClaudeAuthComment(
  item: WorkItem,
  marker: MarkerRef,
  participants: Participants,
): boolean {
  try {
    const before = new Date(marker.createdAt).getTime();
    const agent = participants.agentUser.toLowerCase();
    const last = readAnsweringSurface(item).findLast(
      (message) =>
        message.author.toLowerCase() === agent && new Date(message.createdAt).getTime() < before,
    );
    return last?.body.includes(CLAUDE_AUTH_MARKER) === true;
  } catch {
    // The surface could not be read: post the comment rather than stay silent.
    return false;
  }
}

/**
 * The run stopped because Claude Code is not signed in. The comment says so and
 * names the fix, and carries a marker: when an earlier comment of the agent on
 * the same surface already carries it, nothing new is posted. No second
 * redaction pass runs — it would start Claude again and fail the same way.
 */
function reportClaudeAuth(
  item: WorkItem,
  marker: MarkerRef,
  participants: Participants,
  excerpt: string,
): Reconciled {
  const surface = markerSurfaceLabel(item);
  const result: Reconciled = {
    outcome: "failed",
    detail: `${CLAUDE_AUTH_REASON}. ${CLAUDE_AUTH_REMEDY}`,
    reason: "no-answer",
    claudeAuth: true,
  };
  const alreadyTold = hasClaudeAuthComment(item, marker, participants);
  try {
    if (alreadyTold) deleteMarker(marker);
    else updateMarker(marker, renderClaudeAuthComment(surface, excerpt));
  } catch (err) {
    warnMarkerNotUpdated(surface, err, "that Claude Code is not signed in");
  }
  return result;
}

type RecoveryAttempt = { analysis: AnswerAnalysis; posted: boolean } | { reason: string };

/**
 * The run finished and posted nothing. Ask the model to write the answer its
 * transcript implies, post it, and read the thread back to confirm.
 *
 * The thread is re-read before posting, so an answer that appeared in the
 * meantime is never duplicated. Every failure is a reason string for the
 * fallback notice; nothing here throws.
 */
async function attemptRecovery(
  item: WorkItem,
  marker: MarkerRef,
  participants: Participants,
  watermark: string | null,
  recovery: () => Promise<RecoveryResult>,
): Promise<RecoveryAttempt> {
  const surface = markerSurfaceLabel(item);
  progress(
    `  recovery: the run posted no answer on ${surface}; asking the model to write it from the transcript.\n`,
  );
  const reread = (): AnswerAnalysis =>
    analyseAnswer(readAnsweringSurface(item), participants, marker, watermark);
  const fail = (reason: string): { reason: string } => {
    progress(`  recovery: failed — ${reason}\n`);
    return { reason };
  };

  let result: RecoveryResult;
  try {
    result = await recovery();
  } catch (err) {
    return fail(`the recovery pass threw: ${(err as Error).message}`);
  }
  if (!result.ok) return fail(result.reason);

  try {
    const current = reread();
    if (current.answeredAt !== null) {
      progress(`  recovery: an answer appeared on ${surface} in the meantime; nothing posted.\n`);
      return { analysis: current, posted: false };
    }
  } catch (err) {
    return fail(`could not re-read ${surface} before posting: ${(err as Error).message}`);
  }

  const target = markerSurfaceTarget(item);
  try {
    postMarker(target.surface, target.number, result.answer);
  } catch (err) {
    return fail(`could not post the recovered answer: ${(err as Error).message}`);
  }

  try {
    const verified = reread();
    if (verified.answeredAt === null)
      return fail(`the recovered answer is not visible on ${surface} after posting`);
    progress(`  recovery: posted the answer recovered from the run transcript on ${surface}.\n`);
    return { analysis: verified, posted: true };
  } catch (err) {
    return fail(
      `could not re-read ${surface} to verify the recovered answer: ${(err as Error).message}`,
    );
  }
}

/** The surface could not be re-read, so nothing about the answer is established. */
function reportUnverified(item: WorkItem, marker: MarkerRef): Reconciled {
  const surface = markerSurfaceLabel(item);
  try {
    updateMarker(
      marker,
      `automata do-work: the agent run finished, but automata could not read ${surface} afterwards ` +
        "to confirm whether an answer was posted. Check this thread and the branch before assuming either. " +
        "Reply here to have another attempt made.",
    );
  } catch (err) {
    progress(`  warning: could not update the marker comment: ${(err as Error).message}\n`);
  }
  return {
    outcome: "answered-no-reply",
    detail: "could not verify whether an answer was posted",
    reason: "unverified",
  };
}

/** Tell the operator that the marker comment could not be updated, so the humans were not told `what`. */
function warnMarkerNotUpdated(surface: string, err: unknown, what: string): void {
  progress(
    `  warning: could not update the marker comment on ${surface}: ${(err as Error).message}\n` +
      `  the humans have not been told ${what}.\n`,
  );
}

/**
 * The run produced no answer. Deliberately does not claim nothing changed: a run
 * can commit and push and still fail to comment, and a failed run can leave
 * partial work behind.
 */
async function reportNoAnswer(
  item: WorkItem,
  marker: MarkerRef,
  runError: Error | null,
  diagnostics: (() => Promise<string>) | null,
  recoveryNote: string | null = null,
): Promise<Reconciled> {
  const surface = markerSurfaceLabel(item);
  const sideEffects =
    item.turn === "issue-discuss"
      ? "It may still have created a branch or opened a pull request — check before assuming otherwise."
      : `It may still have changed the branch \`${item.branch}\` — check it before assuming otherwise.`;
  const explanation =
    runError === null
      ? `automata do-work: the agent run finished without posting an answer on ${surface}. ` +
        `${sideEffects} Reply on ${surface} to have another attempt made.`
      : `automata do-work: the agent run failed before posting an answer (${runError.message}). ` +
        `${sideEffects} Reply on ${surface} to have another attempt made.`;
  const recovery =
    recoveryNote === null
      ? ""
      : ` A second pass tried to recover the answer from the run transcript and could not: ${recoveryNote}.`;
  try {
    updateMarker(marker, explanation + recovery + ((await diagnostics?.()) ?? ""));
  } catch (err) {
    warnMarkerNotUpdated(surface, err, "that this run produced no answer");
  }
  return runError === null
    ? {
        outcome: "answered-no-reply",
        detail: "run finished but posted no answer",
        reason: "no-answer",
      }
    : { outcome: "failed", detail: `run failed: ${runError.message}`, reason: "no-answer" };
}

async function invokeExecutor(
  prompt: string,
  execution: ResolvedExecution,
  silent: boolean,
  sink?: RunSink,
): Promise<void> {
  // A model run is the longest thing a tick does and the one an operator most
  // often wants a clock on: "held for 40 minutes" says nothing on its own, while
  // "claude, running for 38m" says the tick is working and not wedged.
  beat({
    phase: "item",
    item: heartbeatItem,
    executor: { command: execution.executor, startedAt: new Date().toISOString() },
  });
  // Both runners spawn asynchronously, register the child for cancellation, and
  // throw instead of exiting, so a failed run reconciles its marker and the tick
  // continues with the next item.
  if (execution.executor === "codex") {
    await runCodex(prompt, { model: execution.model, effort: execution.effort, sink });
    return;
  }
  await runClaude(prompt, {
    model: execution.model,
    effort: execution.effort,
    printSteps: !silent,
    sink,
  });
}

/**
 * After a discuss turn the model may have opened a pull request; the link is the
 * state machine, so make sure it exists.
 *
 * Only ever for a branch the turn moved onto. A discussion turn starts on the
 * base branch, and if the model merely replied we are still there — where
 * `getCurrentBranchPr()` would return the base branch's *own* pull request (a
 * release PR into `main`, say) and appending `Closes #<issue>` to it would make
 * an unrelated merge close this issue.
 */
function repairIssueLink(item: WorkItem, baseBranch: string, agentUser: string): boolean {
  const issue = item.issue;
  if (issue === null) return false;
  try {
    const branch = getCurrentBranch();
    if (branch === baseBranch) {
      progress(
        `  issue #${String(issue.number)} is still in discussion (no branch was created).\n`,
      );
      return false;
    }

    const pr = getCurrentBranchPr();
    if (!pr) {
      progress(`  issue #${String(issue.number)} is still in discussion (no pull request).\n`);
      return false;
    }
    // Claimed here rather than in the plan: a discuss turn has no pull request
    // when the decision is made, so this is the first point at which the one the
    // model just opened is visible. Before the `Closes #N` check on purpose, so a
    // second discuss turn on an already-linked pull request still claims it.
    if (pr.assignees.length === 0) {
      claimPr(pr.number, agentUser);
    }
    // Word boundary: `includes("Closes #42")` also matches `Closes #420`.
    const closesRef = new RegExp(
      String.raw`\bcloses\s+#` + String(issue.number) + String.raw`\b`,
      "i",
    );
    if (closesRef.test(pr.body)) {
      progress(
        `  pull request #${String(pr.number)} already closes issue #${String(issue.number)}.\n`,
      );
      return true;
    }
    addClosesRefToPr(pr.number, issue.number);
    progress(`  linked pull request #${String(pr.number)} to issue #${String(issue.number)}.\n`);
    return true;
  } catch (err) {
    progress(
      `  warning: could not link a pull request to issue #${String(issue.number)}: ${(err as Error).message}\n`,
    );
    return false;
  }
}

/**
 * Give up on an item after the `working…` marker is posted but before anything
 * is invoked, replacing the marker with an explanation.
 *
 * Both callers refuse *after* the marker on purpose: the marker edit is what
 * advances the answer boundary, so refusing before it would leave the offending
 * message new forever and re-refuse it on every later tick instead of
 * explaining itself once. Neither sets `ranExecutor` — nothing ran, so the item
 * must not spend a slot from the run cap.
 */
function refuseBeforeRun(
  base: Pick<ItemReport, "issue" | "pr" | "title" | "turn">,
  marker: MarkerRef,
  detail: string,
  markerText: string,
): ItemReport {
  progress(`  failed: ${detail}\n`);
  inFlightMarker = null;
  try {
    updateMarker(marker, markerText);
  } catch (err) {
    progress(`  warning: could not update the marker comment: ${(err as Error).message}\n`);
  }
  return { ...base, outcome: "failed", detail };
}

/**
 * Why the tick's pre-flight could not put the repository right, as a suffix for
 * the per-item skip that is its consequence — empty when the pre-flight worked.
 *
 * A dirty tree and a base branch that will not fast-forward are what an item
 * *observes*; the pre-flight already knows *why*, and without this the operator
 * reads a run of `skipped: dirty-tree` lines that name neither cause.
 */
function preflightSuffix(causes: string[]): string {
  return causes.length === 0 ? "" : ` [pre-flight: ${causes.join("; ")}]`;
}

async function processItem(
  planned: WorkItem,
  settings: Settings,
  silent: boolean,
  preflightCauses: string[],
): Promise<ItemReport> {
  progress(`\n${itemLabel(planned)} ${planned.turn}: ${planned.reason}\n`);
  inFlightSync = null;

  // The tick's plan was built before any model ran, and an earlier item can take
  // a long time. Re-read this issue now, so a message that arrived in the
  // meantime is answered rather than being buried behind the marker we are about
  // to post — which would make it older than the boundary and never new again.
  const refreshed = refreshItem(planned, settings);
  if (refreshed.kind === "skip") {
    progress(`  skipped: ${refreshed.detail}\n`);
    return {
      issue: planned.issue?.number ?? null,
      pr: planned.pr?.number ?? null,
      title: itemTitle(planned),
      turn: planned.turn,
      outcome: "skipped",
      detail: `no longer actionable: ${refreshed.detail}`,
    };
  }
  const item = refreshed.item;
  if (item.turn !== planned.turn) {
    progress(`  turn changed to ${item.turn} since the plan was built; using the current state.\n`);
  }

  // Reported from the refreshed item: the summary must say which turn actually
  // ran, not the one the stale plan predicted.
  const base: Pick<ItemReport, "issue" | "pr" | "title" | "turn" | "sync"> = {
    issue: item.issue?.number ?? null,
    pr: item.pr?.number ?? null,
    title: itemTitle(item),
    turn: item.turn,
  };

  const prepared =
    item.turn === "issue-discuss" ? prepareBaseBranch(item.branch) : preparePrBranch(item.branch);
  if (!prepared.ok) {
    const why = preflightSuffix(preflightCauses);
    progress(`  skipped: ${prepared.reason} — ${prepared.detail}${why}\n`);
    return {
      ...base,
      outcome: "skipped",
      detail: `${prepared.reason}: ${prepared.detail}${why}`,
      sync: prepared.reason,
    };
  }
  // Carried on `base`, so every later return — answered, failed or skipped for
  // another reason — records how the branch got here.
  base.sync = prepared.strategy;
  inFlightSync = prepared.strategy;
  // Only the recoveries are announced. A fast-forward is what happens on nearly
  // every item, and a line per item saying so would bury the ones that matter.
  if (prepared.strategy !== "fast-forward" && prepared.strategy !== "tracking-branch") {
    progress(
      `  ${prepared.branch} had diverged from origin; synchronized by ${prepared.strategy}.\n`,
    );
  }

  claimIssue(item, settings);
  if (item.turn === "pr-work" && item.pr !== null && item.prNeedsAssignment) {
    claimPr(item.pr.number, settings.participants.agentUser);
  }

  let marker: MarkerRef;
  const markerTarget = markerSurfaceTarget(item);
  try {
    marker = postMarker(markerTarget.surface, markerTarget.number, WORKING_MARKER);
  } catch (err) {
    // Without the marker there is no boundary, so a run now would be answered
    // again on every later tick. Skipping leaves the message for the next tick.
    progress(`  skipped: could not post the working marker — ${(err as Error).message}\n`);
    return { ...base, outcome: "skipped", detail: `marker failed: ${(err as Error).message}` };
  }
  inFlightMarker = { marker, item };

  // Ordered *after* the marker deliberately: the note is permanent, so posting
  // it and then failing to post the marker would advance the issue boundary past
  // a message that never got answered.
  const note = notePickupOnIssue(item, marker);
  if (note === false) {
    inFlightMarker = null;
    return { ...base, outcome: "skipped", detail: "issue pickup note failed" };
  }
  let buriedByNote = 0;
  if (note !== null) {
    progress(
      `  noted on issue #${String(item.issue?.number ?? 0)} that the work is on pull request #${String(item.pr?.number ?? 0)}.\n`,
    );
    buriedByNote = reportIssueMessagesBuriedByNote(item, note, settings.participants);
  }

  // Measured from the messages the prompt actually carries, not from the marker:
  // the marker is posted several API calls later (link-map pagination, branch
  // fetch and checkout, assignment), so measuring against it would declare a
  // message seen when the prompt never contained it.
  // Every message the prompt carried, including the authorized review-thread
  // comments. Those live in `actionableThreads`, not in `prAnalysis` — only the
  // agent's thread comments are folded in there — so leaving them out made the
  // trigger of a thread-driven turn look like a message that arrived mid-run,
  // and every such turn posted a spurious "please post again" comment.
  const watermark = promptWatermark([
    item.issueAnalysis.messages,
    item.prAnalysis?.messages ?? [],
    item.actionableThreads.flatMap((thread) => thread.comments),
  ]);

  const composed = composePromptWithinBudget(
    {
      item,
      repo: getRepoSlug(),
      agentUser: settings.participants.agentUser,
      baseBranch: settings.baseBranch,
      frame: settings.prompts[item.turn],
    },
    settings.maxPromptTokens,
  );
  if (!composed.ok) {
    const detail = describePromptOverBudget(composed.detail);
    return refuseBeforeRun(
      base,
      marker,
      detail,
      `automata do-work: ${detail}. No run was started. ` +
        "Raise doWork.maxPromptTokens, or shorten the prompt, and then post a new comment here to have another attempt made.",
    );
  }
  const prompt = composed.prompt;
  if (composed.omittedMessages > 0) {
    progress(`  prompt trimmed: ${String(composed.omittedMessages)} older message(s) omitted (budget ${String(settings.maxPromptTokens)} tokens)\n`);
  }

  // Resolved here, because a pre-flight refusal needs the marker to already exist.
  const resolved = resolveItemExecution(item, settings);
  if (!resolved.ok) {
    const detail = describeInvalidTool(resolved.invalidTool);
    return refuseBeforeRun(
      base,
      marker,
      detail,
      `automata do-work: ${detail}. No run was started. ` +
        "Reply here with a corrected directive, or none at all, to have another attempt made.",
    );
  }
  const execution = toExecution(resolved);

  const { runError, diagnostics, recovery, claudeAuth } = await runRecorded(
    item,
    prompt,
    execution,
    settings,
    silent,
  );
  const ranExecutor = true;

  // Kept registered until reconciliation (which may run a recovery pass) ends,
  // so an interrupt during recovery still releases the marker.
  let reconciled: Awaited<ReturnType<typeof reconcileMarker>>;
  try {
    reconciled = await reconcileMarker(item, marker, settings.participants, watermark, {
      runError,
      diagnostics,
      recovery,
      claudeAuth,
    });
  } finally {
    inFlightMarker = null;
  }
  progress(`  ${reconciled.detail}\n`);

  const outcome = adjustOutcome(reconciled, item, settings, buriedByNote);

  return {
    ...base,
    outcome: outcome.outcome,
    detail: outcome.detail,
    ranExecutor,
    execution,
    claudeAuth: outcome.claudeAuth,
  };
}

/**
 * Run the executor, recording its transcript when `doWork.postRunLog` is on.
 * `diagnostics` is built lazily: only a run that posted nothing needs the git
 * and gh calls behind it.
 */
async function runRecorded(
  item: WorkItem,
  prompt: string,
  execution: ResolvedExecution,
  settings: Settings,
  silent: boolean,
): Promise<{
  runError: Error | null;
  diagnostics: (() => Promise<string>) | null;
  recovery: (() => Promise<RecoveryResult>) | null;
  /** The redacted output of a run that stopped on a Claude login failure, else null. */
  claudeAuth: string | null;
}> {
  const transcript = settings.postRunLog ? new RunTranscript(transcriptLabel(item)) : null;
  const before = transcript === null ? null : snapshotCheckout();

  // Without a transcript, a bounded in-memory tail still lets the login failure be found.
  const authTail =
    transcript === null && execution.executor === "claude" ? new ClaudeAuthTail() : null;

  let runError: Error | null = null;
  try {
    await invokeExecutor(prompt, execution, silent, transcript ?? authTail ?? undefined);
  } catch (err) {
    runError = err as Error;
  }
  if (transcript === null) {
    // The tail is only tested, never posted: the user turned the run log off.
    const claudeAuth =
      runError !== null && authTail !== null && detectClaudeAuthFailure(authTail.tail) ? "" : null;
    return { runError, diagnostics: null, recovery: null, claudeAuth };
  }
  // Only the pattern redaction of the transcript: a model pass would start Claude again.
  const tail = transcript.excerpt();
  const claudeAuth =
    runError !== null && execution.executor === "claude" && detectClaudeAuthFailure(tail)
      ? tail
      : null;
  return {
    runError,
    claudeAuth,
    recovery: async () => {
      const text =
        (transcript.saved ? readTranscriptTail(transcript.path) : null) ?? transcript.excerpt();
      if (text.trim() === "") return { ok: false, reason: "the run transcript is empty" };
      return recoverAnswer(execution, {
        subject: markerSurfaceLabel(item),
        transcript: text,
        conversation: prompt,
      });
    },
    diagnostics: async () => {
      const excerpt = transcript.excerpt();
      const scrubbed = excerpt === "" ? null : await scrubExcerpt(execution, excerpt);
      let shown: ExcerptOutcome = { kind: "text", text: "" };
      if (scrubbed?.ok === true) shown = { kind: "text", text: scrubbed.text };
      else if (scrubbed?.ok === false) shown = { kind: "withheld", reason: scrubbed.reason };
      return renderRunDiagnostics({
        turn: item.turn,
        subject: markerSurfaceLabel(item),
        transcript,
        effects: describeRunEffects(before, settings.baseBranch),
        excerpt: shown,
      });
    },
  };
}

interface CheckoutSnapshot {
  branch: string | null;
  head: string | null;
}

function snapshotCheckout(): CheckoutSnapshot | null {
  try {
    return { branch: getCurrentBranch(), head: revParse("HEAD") };
  } catch {
    return null;
  }
}

/** What the run left behind, or null when the checkout cannot be read. */
function describeRunEffects(
  before: CheckoutSnapshot | null,
  baseBranch: string,
): RunSideEffects | null {
  const after = snapshotCheckout();
  if (before === null || after === null) return null;
  let pr: RunSideEffects["pr"] = null;
  if (after.branch !== null && after.branch !== before.branch && after.branch !== baseBranch) {
    try {
      const found = getCurrentBranchPr();
      pr = found === null ? null : { number: found.number, url: found.url };
    } catch {
      pr = null;
    }
  }
  return {
    branchBefore: before.branch,
    branchAfter: after.branch,
    headBefore: before.head,
    headAfter: after.head,
    pr,
  };
}

function adjustOutcome(
  reconciled: Reconciled,
  item: WorkItem,
  settings: Settings,
  buriedByNote: number,
): Reconciled {
  let outcome = reconciled;
  if (buriedByNote > 0 && outcome.outcome === "answered") {
    outcome = {
      outcome: "answered-no-reply",
      detail: `${outcome.detail} (${String(buriedByNote)} issue message(s) were buried by the pickup note and flagged)`,
      reason: "flagged",
    };
  }

  if (item.turn !== "issue-discuss") return outcome;

  const linked = repairIssueLink(item, settings.baseBranch, settings.participants.agentUser);
  // A discuss turn that implemented and opened a pull request has plainly not
  // stalled, even if the model never commented on the issue. Reporting it as
  // "produced no answer" would raise a false alarm; the pull request is the
  // answer, and its `Closes #N` is the durable record.
  // Only a genuine silence is overridden. A flagged mid-run message or an
  // unverified read are real degradations and must keep their exit 2.
  if (linked && outcome.reason === "no-answer") {
    progress("  a pull request was opened, so the turn is counted as answered.\n");
    return {
      outcome: "answered",
      detail: "opened a pull request (no issue comment)",
      reason: "answered",
    };
  }

  return outcome;
}

function summarize(reports: ItemReport[]): void {
  out("\nTick summary:\n");
  if (reports.length === 0) {
    out("  nothing to do\n");
    return;
  }
  for (const report of reports) {
    // Named unconditionally rather than only when a directive was used: an
    // absent field would be ambiguous between "no directive" and "an older
    // automata" when read back out of a cron log.
    const ran = report.execution === undefined ? "" : ` · ${describeExecution(report.execution)}`;
    out(
      `  ${reportLabel(report)} ${report.turn ?? "-"} ${report.outcome} — ${report.detail}${ran}\n`,
    );
  }
}

/** An item report as data, with the effective executor and model flattened. */
function toItemJson(report: ItemReport): Record<string, unknown> {
  return {
    issue: report.issue,
    pr: report.pr,
    title: report.title,
    turn: report.turn,
    outcome: report.outcome,
    detail: report.detail,
    ranExecutor: report.ranExecutor ?? false,
    executor: report.execution?.executor ?? null,
    model: report.execution?.model ?? null,
    effort: report.execution?.effort ?? null,
    executorSource: report.execution?.executorSource ?? null,
    modelSource: report.execution?.modelSource ?? null,
    effortSource: report.execution?.effortSource ?? null,
  };
}

export const doWorkCommand = new Command("do-work")
  .description(
    "Run one tick of the autonomous loop: answer the issues whose newest authorized message the agent has not answered, " +
      "then the open pull requests that close no issue of this repository and have one",
  )
  .option(
    "--with <executor>",
    "Executor to use: claude or codex (default: from config, else claude)",
  )
  .option(
    "--model <string>",
    "Model identifier to pass to the executor, overriding the configured default for it",
  )
  .option(
    "--effort <level>",
    "Reasoning effort to pass to the executor, overriding the configured default for it",
  )
  .option("--issue <number>", "Restrict the tick to a single issue")
  .option(
    "--pr <number>",
    "Restrict the orphan-pull-request pass to a single pull request (one that closes no issue of this repository)",
  )
  .option("--limit <n>", "Maximum number of issues to fetch", "10")
  .option("--max-runs <n>", "Maximum number of model runs this tick")
  .option(
    "--dry-run",
    "Print the work plan, plus a summary and the exact command that would be launched for each item, and exit without changing anything",
  )
  .option(
    "--check",
    "Print a read-only health report for the loop — run lock, tick history, last work, repository state, " +
      "per-candidate selection and environment — and exit 0 when it found no problem, 1 when it did",
  )
  .option(
    "--no-fetch",
    "With --check: make no network call at all — no `git fetch` and no `gh` query. Ahead/behind is reported " +
      "from the last fetch and the selection section does not run",
  )
  .option(
    "--verbose",
    "Show the work behind the report: every `git` and `gh` invocation with its duration and exit code, the " +
      "discovery query as sent, and every candidate considered. Applies to --check and to a blocked-exit dump",
  )
  .option("--json", "Emit the work plan and outcomes as JSON on stdout")
  .option("--silent", "Suppress step-by-step Claude output; show only the final summary")
  .action(async (options: DoWorkOptions) => {
    // The whole tick returns its exit code rather than exiting from inside, so
    // there is exactly one place the process can leave from and every path
    // below stays a plain early return.
    const exitCode = await runDoWork(options);
    if (exitCode !== 0) process.exit(exitCode);
  });

/**
 * One `do-work` invocation, in whichever mode the options select.
 *
 * The trace sink is process-wide (see `commandTrace.ts`), so its lifetime has to
 * be the invocation's and not the report's: only a blocked dump and `--check`
 * consume it, and a tick that answers an item, or has `dumpOnBlock` off, or
 * throws, would otherwise leave it armed for the *next* invocation to inherit —
 * which in a long-lived process, and in the tests that call `parseAsync` more
 * than once, prints a `Commands` block for a command that never asked for one.
 */
async function runDoWork(options: DoWorkOptions): Promise<number> {
  try {
    return await runDoWorkTraced(options);
  } finally {
    // Already null on the paths that consumed the trace; this is for the rest.
    stopCommandTrace();
  }
}

async function runDoWorkTraced(options: DoWorkOptions): Promise<number> {
  const startedAt = Date.now();

  if (options.check === true) {
    // Before `loggableInvocation` is armed and before the lock: the check
    // writes nothing, including to the very logs it reports on.
    if (options.dryRun === true) {
      process.stderr.write(
        "Error: --check and --dry-run are two different read-only reports; run one or the other.\n",
      );
      return 1;
    }
    return runCheck(options);
  }

  // Armed before the first collector so a blocked dump's trace covers the
  // tick's own commands, not only the report's.
  if (options.verbose === true) startCommandTrace();

  // Before the settings are resolved, which exits through `fail()` on any bad
  // configuration: arming this first is what lets that path be logged.
  if (options.dryRun !== true) loggableInvocation = { startedAt };

  // Resolved without exiting, so an unusable configuration can dump the report
  // before `fail()` takes the process down. A dry run posts nothing, so the
  // identity that would post is irrelevant to it.
  const resolved = resolveSettingsResult(options, options.dryRun !== true);
  if (!resolved.ok) {
    const payload = dumpBlocked(options, {
      reason: "config-invalid",
      trigger: `configuration is not usable — ${resolved.error}`,
      selection: null,
      resolved,
    });
    if (payload !== null) out(JSON.stringify({ blocked: payload, exitCode: 1 }, null, 2) + "\n");
    fail(resolved.error);
  }
  const settings = resolved.settings;

  // A dry run changes nothing, so it neither needs the lock nor should be
  // blocked by one — being unable to inspect the plan while a tick is running
  // would defeat the primary diagnostic. It also avoids creating the lock file
  // in a repository that has not ignored it.
  if (options.dryRun === true) {
    const { exitCode } = await runTick(settings, options);
    return exitCode;
  }

  // From here the ordinary paths below do the logging; `fail()` must not.
  loggableInvocation = null;

  const lock = acquireRunLock("do-work", settings.lockStaleMinutes);
  if (!lock.ok) {
    const exitCode = reportLockHeld(lock, settings, options, resolved);
    // A loop wedged behind a stale lock does nothing on every tick, and
    // without a line that is indistinguishable from cron having stopped
    // firing — which is the failure the execution log exists to expose.
    logTick([], exitCode, startedAt, "lock-held");
    return exitCode;
  }

  const { exitCode, reports } = await runTickUnderLock(lock.handle, settings, options);

  // After the lock is released: a log write must never extend the window in
  // which the next cron tick is turned away.
  logTick(
    reports,
    exitCode,
    startedAt,
    reports.some((report) => report.claudeAuth === true) ? "claude-auth" : undefined,
  );

  return exitCode;
}

/**
 * The tick itself, with the run lock held and the signal handlers installed.
 *
 * Both are torn down here whatever the tick does, so no caller can return a
 * result while the lock it ran under is still held.
 */
async function runTickUnderLock(
  handle: LockHandle,
  settings: Settings,
  options: DoWorkOptions,
): Promise<TickResult> {
  // From here any depth of the tick may publish a heartbeat.
  lockHandle = handle;
  const onSignal = interruptHandler(handle);
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    return await runTick(settings, options);
  } catch (err) {
    process.stderr.write(`Error: ${(err as Error).message}\n`);
    return { exitCode: 1, reports: [] };
  } finally {
    // Before the release, which clears the sidecar: a heartbeat published
    // after that point would outlive the lock it names.
    lockHandle = null;
    heartbeatItem = null;
    handle.release();
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
}

/**
 * Stop the executor before releasing the lock.
 *
 * Exiting the parent while a streaming child keeps running would leave a model
 * editing and pushing while the next cron tick picks up the freed lock.
 */
function interruptHandler(handle: LockHandle): () => void {
  let shuttingDown = false;
  return (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    progress("\nInterrupted: stopping the executor before releasing the run lock…\n");
    explainInterruptedMarker();
    void terminateTrackedChildren().then((allExited) => {
      if (allExited) {
        handle.release();
      } else {
        // Releasing now would hand the lock to the next tick while a model may
        // still be running. Leaving it held is the safer failure: it is
        // reclaimable through the staleness window once this process is gone.
        progress(
          "Warning: could not confirm the executor exited; leaving the run lock in place. " +
            "Check for a stray executor process before the next tick.\n",
        );
      }
      process.exit(130);
    });
  };
}

/* ========================================================================= *
 * `--check`: the read-only health report.
 *
 * Everything below reads. Between them these functions must never call
 * `acquireRunLock`, `recordTick`, `runRepoHygiene`, any GitHub write or any
 * executor — the contract in `specs/036-do-work-check/contracts/check-report.md`
 * lists the forbidden calls and `tests/unit/doWorkCheck.cmd.test.ts` asserts
 * them, because "read-only" is a property nobody can see in a diff once the
 * function is long enough.
 * ========================================================================= */

/** The slug, or null when it cannot be resolved — itself worth reporting. */
function resolveRepoSlug(): string | null {
  try {
    const slug = getRepoSlug();
    return `${slug.owner}/${slug.repo}`;
  } catch {
    return null;
  }
}

/**
 * The real selection path, stopped at the first mutation.
 *
 * These are the same calls `runTick` makes, in the same order, up to and
 * including `skipDuplicateHeadBranches` — everything before `processItem`, which
 * is where the first write happens. Reusing them rather than simulating them is
 * the whole value of the section: the skip reason the operator reads here is the
 * skip reason the next tick will act on.
 *
 * `verbose` also keeps the two candidate lists the filters narrowed, which is
 * the difference between "nothing matched" and "here is what was considered and
 * what each was dropped for".
 */
interface SelectionEvidence {
  decisions: Decision[];
  /** The issues discovery returned, before any decision was taken. Null unless verbose. */
  issues: GitHubIssue[] | null;
  /** Every open orphan pull request considered, with whether the filter kept it. */
  orphans: { number: number; title: string; matched: boolean }[] | null;
  /**
   * Whether each pass ran at all. `--issue N` turns the orphan pass off and
   * `--pr N` turns the issue pass off, and both then return an empty list
   * without querying anything — so without these two flags a disabled pass and a
   * pass that genuinely found nothing render identically, and the report claims
   * work it never did.
   */
  issuePass: boolean;
  orphanPass: boolean;
}

/**
 * The evidence, from the discovery both `--check` and a live tick already have
 * in hand. Shared so the two can never describe the same selection differently.
 */
function buildSelectionEvidence(
  settings: Settings,
  issues: GitHubIssue[],
  linkMap: OpenPrLinkMap,
  decisions: Decision[],
  verbose: boolean,
): SelectionEvidence {
  const issuePass = issuePassEnabled(settings);
  const orphanPass = orphanPassEnabled(settings);
  return {
    decisions,
    issuePass,
    orphanPass,
    issues: verbose && issuePass ? issues : null,
    // Read off the link map rather than off `discoverOrphanPrs`, which returns
    // only the survivors — the whole point here is to show what was dropped.
    orphans:
      verbose && orphanPass
        ? linkMap.orphans.map((candidate) => ({
            number: candidate.pr.number,
            title: candidate.pr.title,
            matched: prMatchesFilter(candidate, settings),
          }))
        : null,
  };
}

/** One decision per issue, then one per orphan pull request: the two passes share one run cap. */
function decideAll(
  settings: Settings,
  issues: GitHubIssue[],
  linkMap: ReturnType<typeof getOpenPrLinkMap>,
  policy: Parameters<typeof decideWork>[2],
): Decision[] {
  return skipDuplicateHeadBranches([
    ...issues.map((issue) =>
      decideWork(buildIssueState(issue, linkMap), settings.participants, policy),
    ),
    ...discoverOrphanPrs(settings, linkMap).map((candidate) =>
      decideOrphanPrWork(
        { prSurface: getPrSurface(candidate.pr.number) },
        settings.participants,
        policy,
      ),
    ),
  ]);
}

function collectSelection(settings: Settings, verbose: boolean): SelectionEvidence {
  const issues = discoverIssues(settings);
  const linkMap = getOpenPrLinkMap();
  const policy = {
    baseBranch: settings.baseBranch,
    defaultBranch: linkMap.defaultBranch,
    protectedBranches: settings.protectedBranches,
  };
  const decisions = decideAll(settings, issues, linkMap, policy);
  return buildSelectionEvidence(settings, issues, linkMap, decisions, verbose);
}

function makeSelectionSection(
  lines: string[],
  problems: { summary: string; command: string | null }[],
  data: Record<string, unknown>,
): CheckSection {
  return {
    id: "selection",
    title: sectionTitle("selection"),
    lines,
    problems: problems.map((problem) => ({ section: "selection" as const, ...problem })),
    data,
  };
}

/**
 * The candidate lists `--verbose` adds above the per-candidate plan.
 *
 * One half per pass, because each half has the same shape: either the pass was
 * turned off by the other pass's flag and says so, or it names what it asked for
 * and lists what came back. Printing "discovery returned 0 issue(s)" under
 * `--pr 61` would be a false statement about a query that was never sent, and
 * the operator's next move — working out why the filter matches nothing — would
 * be chasing a query that does not exist.
 */
function describeSelectionEvidence(
  settings: Settings,
  evidence: SelectionEvidence,
  lines: string[],
): void {
  lines.push(
    ...describeIssueEvidence(settings, evidence),
    ...describeOrphanEvidence(settings, evidence),
  );
}

/**
 * `count` items follow, or none do.
 *
 * The colon only when something follows it: a heading over nothing reads as a
 * list that failed to render rather than as an empty one.
 */
function heading(text: string, count: number): string {
  return `${text}${count === 0 ? "" : ":"}`;
}

function describeIssueEvidence(settings: Settings, evidence: SelectionEvidence): string[] {
  if (!evidence.issuePass) {
    return [
      `issue discovery: not run — --pr ${String(settings.onlyPr)} restricts this tick to that pull request`,
    ];
  }

  const restriction =
    settings.onlyIssue === undefined ? "" : `, restricted to #${String(settings.onlyIssue)}`;
  const lines = [
    `discovery query: ${settings.technique} = ${settings.discoveryValue}, limit ${String(settings.limit)}${restriction}`,
  ];
  if (evidence.issues === null) return lines;

  lines.push(
    heading(
      `discovery returned ${String(evidence.issues.length)} issue(s)`,
      evidence.issues.length,
    ),
  );
  for (const issue of evidence.issues) {
    lines.push(`    #${String(issue.number)} ${issue.title}`);
  }
  return lines;
}

function describeOrphanEvidence(settings: Settings, evidence: SelectionEvidence): string[] {
  if (!evidence.orphanPass) {
    return [
      `orphan pull-request pass: not run — --issue ${String(settings.onlyIssue)} restricts this tick to that issue`,
    ];
  }
  if (evidence.orphans === null) return [];

  const restriction =
    settings.onlyPr === undefined ? "" : ` (only PR #${String(settings.onlyPr)} would be taken up)`;
  const lines = [
    heading(
      `${String(evidence.orphans.length)} open orphan pull request(s) considered${restriction}`,
      evidence.orphans.length,
    ),
  ];
  for (const orphan of evidence.orphans) {
    const verdict = orphan.matched ? "matches the filter" : "dropped by the discovery filter";
    lines.push(`    PR #${String(orphan.number)} ${orphan.title} — ${verdict}`);
  }
  return lines;
}

/** The plan lines, shared by the live check and by a blocked dump. */
function describeSelectionDecisions(decisions: Decision[]): string[] {
  const work = decisions.filter((decision) => decision.kind === "work").length;
  return [
    `${String(work)} of ${String(decisions.length)} candidate(s) would be picked up`,
    ...describePlan(decisions).trimEnd().split("\n"),
  ];
}

/**
 * The selection, computed live.
 *
 * Only ever reached from `--check`. A blocked dump uses
 * `selectionSectionFromDecisions` instead, because re-running discovery on every
 * tick of a wedged loop would page the GitHub API continuously for output nobody
 * is reading.
 */
function selectionSection(
  settings: Settings | null,
  offline: boolean,
  verbose: boolean,
): CheckSection {
  if (offline) {
    return makeSelectionSection(
      ["not run: --no-fetch makes no network call, and the selection needs live GitHub data"],
      [],
      { ran: false, detail: "offline", plan: [] },
    );
  }
  if (settings === null) {
    return makeSelectionSection(
      ["not run: the configuration could not be resolved — see Environment below"],
      [],
      { ran: false, detail: "configuration invalid", plan: [] },
    );
  }

  let evidence: SelectionEvidence;
  try {
    evidence = collectSelection(settings, verbose);
  } catch (err) {
    const detail = (err as Error).message;
    return makeSelectionSection(
      [`could not be computed: ${detail}`],
      [
        {
          summary: `the GitHub selection could not be computed: ${detail}`,
          command: `gh issue list --limit ${String(settings.limit)}`,
        },
      ],
      { ran: false, detail, plan: [] },
    );
  }

  const lines: string[] = [];
  if (verbose) describeSelectionEvidence(settings, evidence, lines);
  lines.push(...describeSelectionDecisions(evidence.decisions));
  return makeSelectionSection(lines, [], selectionData(evidence));
}

/** The JSON body of the section, identical for the live check and a dump. */
function selectionData(evidence: SelectionEvidence): Record<string, unknown> {
  return {
    ran: true,
    detail: null,
    plan: evidence.decisions.map(toPlanJson),
    issues: evidence.issues,
    orphans: evidence.orphans,
    issuePass: evidence.issuePass,
    orphanPass: evidence.orphanPass,
  };
}

/**
 * The selection a blocked tick already computed, or a statement that it never
 * got that far.
 *
 * Null evidence is the honest answer for a tick refused at the run lock or at
 * the configuration: discovery had not run, and inventing a live query here is
 * the one thing the blocked dump must not do. When the tick *did* reach
 * discovery it hands over everything it saw, so a `--verbose` dump shows the
 * query and the candidate lists exactly as `--check --verbose` would — without
 * re-running a single call to do it.
 */
function selectionSectionFromEvidence(
  settings: Settings | null,
  evidence: SelectionEvidence | null,
  verbose: boolean,
): CheckSection {
  if (evidence === null) {
    return makeSelectionSection(["not run: the tick was blocked before discovery"], [], {
      ran: false,
      detail: "blocked before discovery",
      plan: [],
    });
  }
  const lines: string[] = [];
  if (verbose && settings !== null) describeSelectionEvidence(settings, evidence, lines);
  lines.push(...describeSelectionDecisions(evidence.decisions));
  return makeSelectionSection(lines, [], selectionData(evidence));
}

/**
 * The preconditions that make `do-work` exit before it attempts anything.
 *
 * Each is reported rather than fatal — a report that dies on the first fault
 * tells the operator about one of six sections, and the fault most likely to be
 * present is exactly the one being diagnosed.
 */
/**
 * The tick's own default executor, resolved the same way: `--with`, then the
 * configured executor, then claude. A directive on an individual message can
 * still override it per item, which is why the line says "default".
 */
function describeExecutor(
  settings: Settings,
  lines: string[],
  problems: EnvProblem[],
): { executor: Executor; command: string; onPath: boolean } {
  const executor: Executor = settings.withOption ?? settings.configExecutor ?? "claude";
  const command = executor === "codex" ? "codex" : "claude";
  const resolvedPath = resolveCommand(command);
  const onPath = resolvedPath !== command;
  lines.push(`default executor: ${executor} (${onPath ? resolvedPath : "not found on PATH"})`);
  if (!onPath) {
    problems.push({
      summary:
        `the \`${command}\` command is not on PATH, so every run this tick would fail. Under cron the ` +
        "PATH is not your login shell's — set it in the crontab or use an absolute path",
      command: `command -v ${command}`,
    });
  }
  return { executor, command, onPath };
}

/**
 * Who `gh` says it is, and whether that identity can drive the loop. Skipped
 * entirely under `--no-fetch`, which promises no network call at all.
 */
function describeGitHubIdentity(
  checkIdentity: boolean,
  settings: Settings,
  lines: string[],
  problems: EnvProblem[],
  reason: string,
): { ghAvailable: boolean | null; ghLogin: string | null; identityProblem: string | null } {
  if (!checkIdentity) {
    lines.push(`\`gh\` authentication not checked: ${reason}`);
    return { ghAvailable: null, ghLogin: null, identityProblem: null };
  }
  let identity: GhIdentity;
  try {
    // One query, whose status is kept. `getAuthenticatedLogin` answers null for
    // an app installation token *and* for a `gh` that is not authenticated at
    // all; only the second stops the loop, and only the first is acceptable.
    identity = getAuthenticatedIdentity();
  } catch (err) {
    const detail = (err as Error).message;
    lines.push(`\`gh\` could not be queried: ${detail}`);
    problems.push({
      summary: `\`gh\` could not be queried (${detail}); install it and run \`gh auth login\``,
      command: "gh auth status",
    });
    return { ghAvailable: false, ghLogin: null, identityProblem: null };
  }

  if (identity.kind === "unavailable") {
    lines.push(`\`gh\` could not name an account: ${identity.detail}`);
    problems.push({
      summary:
        `\`gh api user\` failed (${identity.detail}), so \`gh\` is not authenticated here and every GitHub ` +
        "call a tick makes would fail; run `gh auth login`, or set `GH_TOKEN` in the scheduler's environment",
      command: "gh auth status",
    });
    return { ghAvailable: false, ghLogin: null, identityProblem: null };
  }

  const ghLogin = identity.kind === "login" ? identity.login : null;
  lines.push(
    ghLogin === null
      ? "`gh` is available but its account could not be determined (an app installation token has none)"
      : `\`gh\` is authenticated as ${ghLogin}`,
  );
  const identityProblem = identityProblemFor(
    ghLogin,
    settings.participants.agentUser,
    settings.participants.allowedUsers,
  );
  if (identityProblem !== null) {
    problems.push({ summary: identityProblem, command: "automata config get" });
  }
  return { ghAvailable: true, ghLogin, identityProblem };
}

/**
 * The configured backend, read straight from the file rather than from
 * `Settings` — the settings only exist when the configuration was usable, and
 * `remoteType` is one of the things an operator needs to see when it was not.
 */
function readRemoteType(): string | null {
  try {
    return readConfig().remoteType ?? null;
  } catch {
    return null;
  }
}

/** A problem before it knows its section, mirroring `checkReport.ts`'s `Finding`. */
interface EnvProblem {
  summary: string;
  command: string | null;
}

function environmentSection(
  checkIdentity: boolean,
  identitySkipReason: string,
  resolved: SettingsResult,
  repo: string | null,
): CheckSection {
  const lines: string[] = [`automata ${version}`];
  const problems: EnvProblem[] = [];
  const remoteType = readRemoteType();
  const data: Record<string, unknown> = {
    version,
    repo,
    remoteType,
    configValid: resolved.ok,
    configError: resolved.ok ? null : resolved.error,
  };

  if (repo === null) {
    lines.push("repository slug could not be resolved from `origin`");
    problems.push({
      summary:
        "the repository slug could not be resolved; `gh` needs an `origin` remote pointing at GitHub to read " +
        "issues, and the operation logs cannot attribute their lines without it",
      command: "git remote -v",
    });
  } else {
    lines.push(`repository ${repo}`);
  }

  if (!resolved.ok) {
    lines.push(`configuration is not usable: ${resolved.error}`);
    problems.push({
      summary: `the configuration is not usable: ${resolved.error}`,
      command: "automata config get",
    });
    return {
      id: "environment",
      title: sectionTitle("environment"),
      lines,
      problems: problems.map((problem) => ({ section: "environment" as const, ...problem })),
      // `ghAvailable` is null rather than false: nothing was asked of `gh`,
      // which is not the same as having asked and been refused.
      data: { ...data, ghAvailable: null, ghLogin: null, identityProblem: null },
    };
  }

  const settings = resolved.settings;
  const runCap = settings.maxRuns === 0 ? "unlimited" : String(settings.maxRuns);
  lines.push(
    "configuration parses and validates",
    `discovery: ${settings.technique} = ${settings.discoveryValue}`,
    `base branch: ${settings.baseBranch}`,
    `run cap: ${runCap}; lock stale after ${String(settings.lockStaleMinutes)} minutes`,
  );

  const { executor, command, onPath } = describeExecutor(settings, lines, problems);
  const { ghAvailable, ghLogin, identityProblem } = describeGitHubIdentity(
    checkIdentity,
    settings,
    lines,
    problems,
    identitySkipReason,
  );

  return {
    id: "environment",
    title: sectionTitle("environment"),
    lines,
    problems: problems.map((problem) => ({ section: "environment" as const, ...problem })),
    data: {
      ...data,
      discovery: { technique: settings.technique, value: settings.discoveryValue },
      baseBranch: settings.baseBranch,
      maxRuns: settings.maxRuns,
      lockStaleMinutes: settings.lockStaleMinutes,
      executor,
      executorCommand: command,
      executorOnPath: onPath,
      ghAvailable,
      ghLogin,
      identityProblem,
    },
  };
}

/**
 * Assemble the six sections into a report.
 *
 * Split out of `runCheck` because a blocked tick renders the same thing and must
 * supply two of the inputs differently: it hands over the selection it already
 * computed rather than querying for one, and it never fetches. Having one
 * assembler is what makes "a blocked dump and `--check` show the same report" a
 * property of the code rather than a convention two call sites are expected to
 * keep.
 *
 * Never exits, so a section that throws cannot take the other five with it.
 */
interface CheckReportInput {
  now: Date;
  repo: string | null;
  resolved: SettingsResult;
  /** Ready-made: the live query for `--check`, the tick's own decisions for a dump. */
  selection: CheckSection;
  /** Whether `inspectRepoStatus` may refresh the remote-tracking ref. */
  fetch: boolean;
  /** Whether `gh` may be asked who it is. False for every blocked dump. */
  checkIdentity: boolean;
  /** Why identity was not checked, for the line that says so. */
  identitySkipReason: string;
  /** True when no network call was made at all. */
  offline: boolean;
  blocked: BlockedHeader | null;
}

function buildCheckReport(input: CheckReportInput): CheckReport {
  const settings = input.resolved.ok ? input.resolved.settings : null;
  const staleMinutes = settings?.lockStaleMinutes ?? DEFAULT_DO_WORK.lockStaleMinutes;
  const baseBranch = settings?.baseBranch ?? DEFAULT_DO_WORK.baseBranch;

  // Read once and shared: `Recent ticks` decides whether "no tick recorded" is a
  // fault from whether a tick is in flight, and two inspections could disagree.
  const lockStatus = inspectRunLock(staleMinutes);
  const logDirectory = inspectLogDirectory();
  const lockContext: LockContext = {
    cwd: logDirectory.cwd,
    logDirectory: logDirectory.dir,
    parentOf: dirname,
  };

  return assembleReport({
    generatedAt: input.now,
    repo: input.repo,
    offline: input.offline,
    blocked: input.blocked,
    sections: [
      lockSection(lockStatus, staleMinutes, lockContext, input.now),
      tickSection(
        readExecutionTicks({ repo: input.repo, limit: TICK_HISTORY }),
        input.now,
        logDirectory,
        lockStatus,
      ),
      workSection(readWorkRecords({ repo: input.repo, limit: WORK_HISTORY }), input.now),
      gitSection(inspectRepoStatus({ baseBranch, fetch: input.fetch })),
      input.selection,
      environmentSection(input.checkIdentity, input.identitySkipReason, input.resolved, input.repo),
    ],
    // Taken last, so the trace covers every command the collectors above made.
    trace: takeCommandTrace(),
  });
}

/** Print the report. Returns the exit code; the caller decides what to do with it. */
function runCheck(options: DoWorkOptions): number {
  const verbose = options.verbose === true;
  // Armed before the first collector, so `resolveRepoSlug` and the selection are
  // in the trace too — they are `git` and `gh` calls like any other.
  if (verbose) startCommandTrace();

  const now = new Date();
  const offline = options.fetch === false;
  const repo = resolveRepoSlug();

  // `verifyIdentity: false` — the check reports that misconfiguration in the
  // environment section instead of exiting on it.
  const resolved = resolveSettingsResult(options, false);
  const settings = resolved.ok ? resolved.settings : null;

  const report = buildCheckReport({
    now,
    repo,
    resolved,
    selection: selectionSection(settings, offline, verbose),
    fetch: !offline,
    checkIdentity: !offline,
    identitySkipReason: "--no-fetch",
    offline,
    blocked: null,
  });

  out(options.json === true ? JSON.stringify(toJson(report), null, 2) + "\n" : renderText(report));
  return report.exitCode;
}

/* ========================================================================= *
 * The blocked dump.
 *
 * Five exits leave a tick having done nothing, and each of them used to print
 * one line. They now render the report above, headed by what blocked them —
 * which is the same output an operator would have got by running `--check`
 * afterwards, except that it describes the moment the tick actually stopped.
 *
 * Constrained harder than `--check` is: no fetch, no `gh` call, and the
 * selection comes from decisions the tick already took. The primary consumer is
 * a cron loop firing every few minutes, and a dump that re-queried GitHub would
 * turn a wedged loop into continuous API load for output nobody reads.
 * ========================================================================= */

type BlockedReason =
  | "lock-held"
  | "config-invalid"
  | "preflight-failed"
  | "claude-auth"
  | "no-candidates"
  | "all-skipped";

interface BlockedContext {
  reason: BlockedReason;
  /** One sentence in the operator's words, with the identifying facts in it. */
  trigger: string;
  /**
   * What the tick selected and what it saw on the way, or null when it was
   * blocked before discovery. Carried whole rather than as bare decisions so a
   * `--verbose` dump can show the discovery query and the candidate lists from
   * the tick's own pass — the dump is forbidden from asking GitHub again.
   */
  selection: SelectionEvidence | null;
  resolved: SettingsResult;
}

/**
 * Is the dump on?
 *
 * Read from the settings when they resolved, and straight off the file when they
 * did not — `config-invalid` is a blocked reason, so the one case where the
 * setting is hardest to read is also one of the cases it governs. Any failure
 * falls back to the default, because a diagnostic must not be silenced by the
 * fault it is describing.
 */
function dumpOnBlockEnabled(resolved: SettingsResult): boolean {
  if (resolved.ok) return resolved.settings.dumpOnBlock;
  try {
    return readConfig().doWork?.dumpOnBlock ?? DEFAULT_DO_WORK.dumpOnBlock;
  } catch {
    return DEFAULT_DO_WORK.dumpOnBlock;
  }
}

function buildBlockedReport(context: BlockedContext, verbose: boolean): CheckReport {
  return buildCheckReport({
    now: new Date(),
    repo: resolveRepoSlug(),
    resolved: context.resolved,
    selection: selectionSectionFromEvidence(
      context.resolved.ok ? context.resolved.settings : null,
      context.selection,
      verbose,
    ),
    fetch: false,
    checkIdentity: false,
    identitySkipReason: "the tick is exiting and the dump makes no network call",
    offline: true,
    blocked: { reason: context.reason, trigger: context.trigger },
  });
}

/**
 * Render the dump, or nothing.
 *
 * Returns the JSON payload for `--json` and writes the text form to stderr
 * otherwise — `do-work` already sends progress to stderr and the summary to
 * stdout, so this is the only stream that changes no existing contract.
 *
 * Swallows everything. The dump describes a tick that is already finishing; a
 * throw from inside it must not become the tick's outcome, and must not change
 * the exit code the caller already decided on.
 */
function dumpBlocked(
  options: DoWorkOptions,
  context: BlockedContext,
): Record<string, unknown> | null {
  if (!dumpOnBlockEnabled(context.resolved)) return null;
  try {
    const report = buildBlockedReport(context, options.verbose === true);
    if (options.json === true) {
      return { reason: context.reason, trigger: context.trigger, report: toJson(report) };
    }
    progress(renderText(report));
    return null;
  } catch (err) {
    progress(`Warning: could not render the blocked-exit report: ${(err as Error).message}\n`);
    return null;
  }
}

/**
 * What blocked this tick, or null when nothing did.
 *
 * Ordered by cause: a failed pre-flight outranks the two selection outcomes
 * because when it is present it is why they happened, and reporting the symptom
 * above the cause is what made issue #73's `pull-failed` loop invisible.
 */
function classifyBlocked(
  hygiene: HygieneReport,
  decisions: Decision[],
  items: WorkItem[],
  reports: ItemReport[],
): { reason: BlockedReason; trigger: string } | null {
  if (reports.some((report) => report.claudeAuth === true)) {
    return { reason: "claude-auth", trigger: `${CLAUDE_AUTH_REASON}; run \`claude /login\` again` };
  }
  const ran = reports.some((report) => report.ranExecutor === true);
  if (ran) return null;

  if (hygiene.degraded) {
    return {
      reason: "preflight-failed",
      trigger: `the pre-flight did not prepare the checkout (${describePreflightFailures(hygiene).join("; ")})`,
    };
  }
  if (items.length === 0) {
    return {
      reason: "no-candidates",
      trigger: `no candidate was picked up (0 of ${String(decisions.length)})`,
    };
  }
  return {
    reason: "all-skipped",
    trigger: `${String(items.length)} item(s) selected, none reached the executor`,
  };
}

/** An item report as the operation log wants it, mirroring `toItemJson`. */
function toTickLogItem(report: ItemReport): TickLogItem {
  return {
    subject: reportLabel(report),
    turn: report.turn,
    outcome: report.outcome,
    detail: report.detail,
    ranExecutor: report.ranExecutor ?? false,
    executor: report.execution?.executor,
    model: report.execution?.model,
    effort: report.execution?.effort,
    sync: report.sync,
  };
}

/**
 * Append this invocation to the operation log. Best-effort throughout:
 * `recordTick` swallows every filesystem failure, and the slug lookup shells
 * out to `git remote get-url origin`, so a broken remote logs `repo=-` rather
 * than taking the tick down after it has already succeeded.
 */
function logTick(reports: ItemReport[], exitCode: number, startedAt: number, note?: string): void {
  let repo: string | null;
  try {
    const slug = getRepoSlug();
    repo = `${slug.owner}/${slug.repo}`;
  } catch {
    repo = null;
  }
  recordTick({
    command: "do-work",
    repo,
    timestamp: new Date(),
    durationMs: Date.now() - startedAt,
    exitCode,
    note,
    items: reports.map(toTickLogItem),
  });
}

// Not a failure: cron firing while a tick is still running is normal. Returns
// the exit code the caller should use.
function reportLockHeld(
  lock: Extract<ReturnType<typeof acquireRunLock>, { ok: false }>,
  settings: Settings,
  options: DoWorkOptions,
  resolved: SettingsResult,
): number {
  const held = lock.heldBy;
  const sentence =
    `Another automata instance is already running here (pid ${String(held.pid)} on ` +
    `${held.host}, started ${held.startedAt}, command ${held.command}). Doing nothing.\n`;
  // A lock that looks alive but has outlived the staleness window may be a
  // pid-reuse orphan, in which case every future tick would also do nothing.
  // Exiting 0 there hides a dead loop behind a healthy status.
  const suspectSentence = lock.suspect
    ? `Warning: that lock has been held longer than ${String(settings.lockStaleMinutes)} minutes. ` +
      "If no tick is really running, its process id was probably reused; remove " +
      `${RUN_LOCK_RELATIVE_PATH} once you have confirmed that.\n`
    : "";
  const exitCode = lock.suspect ? 2 : 0;

  // This tick never reached discovery, so it has no decisions to show; the
  // *holder* may be mid-selection, and its state is in the heartbeat the lock
  // section renders.
  const context: BlockedContext = {
    reason: "lock-held",
    trigger: `run lock held by pid ${String(held.pid)} on ${held.host}`,
    selection: null,
    resolved,
  };

  if (options.json === true) {
    // stdout must stay parseable for a caller that asked for JSON.
    progress(sentence + suspectSentence);
    out(
      JSON.stringify(
        {
          lockHeld: true,
          suspect: lock.suspect,
          heldBy: held,
          blocked: dumpBlocked(options, context),
          plan: [],
          items: [],
          exitCode,
        },
        null,
        2,
      ) + "\n",
    );
    return exitCode;
  }

  // The one-line message first: it is what a reader of a cron log scans for, and
  // the report below is the detail behind it.
  out(sentence);
  if (suspectSentence) progress(suspectSentence);
  dumpBlocked(options, context);

  return exitCode;
}

// Leave an explanation rather than a bare "working…" that silently holds the
// boundary for good.
function explainInterruptedMarker(): void {
  const pending = inFlightMarker;
  if (pending === null) return;
  try {
    updateMarker(
      pending.marker,
      "automata do-work: this run was interrupted before it finished, so no answer was produced. " +
        `The branch \`${pending.item.branch}\` may have been changed. Reply here to have another attempt made.`,
    );
  } catch (err) {
    progress(`Warning: could not update the in-flight marker: ${(err as Error).message}\n`);
  }
}

interface TickResult {
  exitCode: number;
  /** Empty for a dry run; the action needs these to write the operation log. */
  reports: ItemReport[];
}

async function runTick(settings: Settings, options: DoWorkOptions): Promise<TickResult> {
  // Before anything is read from GitHub: put the repository into a known state.
  // Uncommitted work is committed and pushed rather than left to make every item
  // skip on `dirty-tree`, the base branch is fast-forwarded whether or not there
  // turns out to be work, and dead local branches go. It runs inside the run
  // lock (the caller took it) because every step writes to this one checkout.
  beat({ phase: "pre-flight" });
  const hygiene = runRepoHygiene({
    baseBranch: settings.baseBranch,
    protectedBranches: settings.protectedBranches,
    dryRun: options.dryRun === true,
    agentUser: settings.participants.agentUser,
    log: progress,
  });

  beat({ phase: "discovery" });
  const issues = discoverIssues(settings);
  const linkMap = getOpenPrLinkMap();
  const policy = {
    baseBranch: settings.baseBranch,
    defaultBranch: linkMap.defaultBranch,
    protectedBranches: settings.protectedBranches,
  };

  // Issues first, then the orphan pull requests, and the ordering is load
  // bearing: the two passes share one run cap, so a pile of dependency-bump
  // pull requests must not be able to starve the issues.
  const decisions = decideAll(settings, issues, linkMap, policy);
  const items = decisions.flatMap((decision) => (decision.kind === "work" ? [decision.item] : []));

  const planText = `Work plan (${String(items.length)} of ${String(decisions.length)} candidates need an answer):\n${describePlan(decisions)}`;
  if (options.json) {
    progress(planText);
  } else {
    out(planText);
  }

  if (options.dryRun) {
    reportDryRun(items, decisions, settings, options, hygiene);
    return { exitCode: 0, reports: [] };
  }

  const { reports, deferred } = await processItems(items, settings, options, hygiene);

  heartbeatItem = null;
  beat({ phase: "summary" });

  reports.push(...reportDeferred(deferred, settings));

  // "answered-no-reply" counts as degraded: the run produced nothing, a human has
  // to reply before anything more happens, and an unattended loop must surface
  // that rather than report a healthy tick.
  // A pre-flight step that failed degrades the tick too: the work it was meant
  // to protect is still uncommitted, or the base branch is not where the tick
  // assumed. Exit 1 is not available for it — that is documented as "nothing was
  // attempted", which by this point is false.
  const degraded = hygiene.degraded || reports.some((report) => report.outcome !== "answered");
  const exitCode = degraded ? 2 : 0;

  // Classified from what the tick actually did, not from the exit code: a tick
  // that answered nothing exits 0 when there was nothing to answer, which reads
  // as success and is exactly the case an operator cannot tell from a fault.
  const blockedBy = classifyBlocked(hygiene, decisions, items, reports);
  // From the pass this tick already made — the dump must not ask GitHub again,
  // and a wedged loop on a five-minute cron would otherwise page the API
  // forever for output nobody reads.
  const context: BlockedContext | null =
    blockedBy === null
      ? null
      : {
          ...blockedBy,
          selection: buildSelectionEvidence(
            settings,
            issues,
            linkMap,
            decisions,
            options.verbose === true,
          ),
          resolved: { ok: true, settings },
        };

  reportTickOutcome({ options, hygiene, decisions, reports, context, exitCode });

  return { exitCode, reports };
}

/** What `processItems` ran, and what it could not get to under the run cap. */
interface ProcessedItems {
  reports: ItemReport[];
  deferred: WorkItem[];
}

/**
 * Run the planned items in order, up to the run cap.
 *
 * The cap counts *model runs*, not planned items: an item that turns out not to
 * be actionable, or that is skipped for a dirty tree or a failed marker, must
 * not consume a slot — otherwise a tick configured for one run can perform none
 * while actionable work waits.
 */
async function processItems(
  items: WorkItem[],
  settings: Settings,
  options: DoWorkOptions,
  hygiene: HygieneReport,
): Promise<ProcessedItems> {
  const reports: ItemReport[] = [];
  const deferred: WorkItem[] = [];
  const preflightCauses = describePreflightFailures(hygiene);
  // Items run one after the other, never together: each is a model run that owns the
  // working tree. A recursive step states that order without an `await` in a loop.
  const step = async (index: number, runsUsed: number): Promise<void> => {
    const item = items[index];
    if (item === undefined) return;
    if (settings.maxRuns > 0 && runsUsed >= settings.maxRuns) {
      deferred.push(item);
      return step(index + 1, runsUsed);
    }
    // Kept on module state as well as published, so the executor's own heartbeat
    // can keep naming the item without `processItem` taking a parameter it would
    // have to thread past six early returns.
    heartbeatItem = { index: index + 1, total: items.length, subject: itemLabel(item).trim() };
    beat({ phase: "item", item: heartbeatItem });
    const report = await reportForItem(item, settings, options, preflightCauses);
    reports.push(report);
    if (report.claudeAuth === true) {
      reports.push(...items.slice(index + 1).map((rest) => skipForClaudeAuth(rest)));
      return;
    }
    // The cap counts model runs. An item that failed before reaching the
    // executor — a refresh read error, say — did not spend one.
    return step(index + 1, report.ranExecutor === true ? runsUsed + 1 : runsUsed);
  };
  await step(0, 0);

  return { reports, deferred };
}

/** An item the tick did not start because an earlier run showed Claude Code is not signed in. */
function skipForClaudeAuth(item: WorkItem): ItemReport {
  return {
    issue: item.issue?.number ?? null,
    pr: item.pr?.number ?? null,
    title: itemTitle(item),
    turn: item.turn,
    outcome: "skipped",
    detail: `${CLAUDE_AUTH_REASON}; run \`claude /login\` again`,
  };
}

/**
 * One item's outcome, including the failure of the attempt itself.
 *
 * An error from one item — a failed refresh read, say — is that item's outcome,
 * not the tick's. Letting it escape would exit 1, which is documented as
 * "nothing was attempted", while discarding the summary for items that had
 * already run.
 */
async function reportForItem(
  item: WorkItem,
  settings: Settings,
  options: DoWorkOptions,
  preflightCauses: string[],
): Promise<ItemReport> {
  try {
    return await processItem(item, settings, options.silent === true, preflightCauses);
  } catch (err) {
    progress(`  failed: ${(err as Error).message}\n`);
    return {
      issue: item.issue?.number ?? null,
      pr: item.pr?.number ?? null,
      title: itemTitle(item),
      turn: item.turn,
      outcome: "failed",
      detail: (err as Error).message,
      sync: inFlightSync ?? undefined,
    };
  }
}

/** The items the run cap pushed past, announced and recorded as deferred. */
function reportDeferred(deferred: WorkItem[], settings: Settings): ItemReport[] {
  return deferred.map((item) => {
    progress(`\n${itemLabel(item)} deferred: --max-runs / maxRunsPerTick reached.\n`);
    return {
      issue: item.issue?.number ?? null,
      pr: item.pr?.number ?? null,
      title: itemTitle(item),
      turn: item.turn,
      outcome: "deferred",
      detail: `run cap of ${String(settings.maxRuns)} reached`,
    };
  });
}

interface TickOutcome {
  options: DoWorkOptions;
  hygiene: HygieneReport;
  decisions: Decision[];
  reports: ItemReport[];
  context: BlockedContext | null;
  exitCode: number;
}

/** The tick's own report: one JSON object on stdout, or the text summary. */
function reportTickOutcome({
  options,
  hygiene,
  decisions,
  reports,
  context,
  exitCode,
}: TickOutcome): void {
  if (options.json) {
    out(
      JSON.stringify(
        {
          dryRun: false,
          preflight: toHygieneJson(hygiene),
          plan: decisions.map(toPlanJson),
          items: reports.map(toItemJson),
          blocked: context === null ? null : dumpBlocked(options, context),
          exitCode,
        },
        null,
        2,
      ) + "\n",
    );
    return;
  }
  summarizeHygiene(hygiene);
  summarize(reports);
  if (context !== null) dumpBlocked(options, context);
}

/**
 * One item of a dry run: either the command that would be launched, or the
 * refusal that would replace it.
 */
type DryRunEntry =
  | { kind: "run"; item: WorkItem; execution: ResolvedExecution; run: PlannedRun }
  | { kind: "refused"; item: WorkItem; refusal: string };

function toRunJson(entry: DryRunEntry): Record<string, unknown> {
  if (entry.kind === "refused") {
    return {
      issue: entry.item.issue?.number ?? null,
      pr: entry.item.pr?.number ?? null,
      turn: entry.item.turn,
      executor: null,
      model: null,
      effort: null,
      executorSource: null,
      modelSource: null,
      effortSource: null,
      refusal: entry.refusal,
      bin: null,
      args: null,
      command: null,
      prompt: null,
      promptFile: null,
    };
  }
  return {
    issue: entry.item.issue?.number ?? null,
    pr: entry.item.pr?.number ?? null,
    turn: entry.item.turn,
    executor: entry.execution.executor,
    model: entry.execution.model ?? null,
    effort: entry.execution.effort ?? null,
    executorSource: entry.execution.executorSource,
    modelSource: entry.execution.modelSource,
    effortSource: entry.execution.effortSource,
    refusal: null,
    bin: entry.run.bin,
    args: entry.run.args,
    command: entry.run.command,
    prompt: entry.run.prompt,
    promptFile: entry.run.promptFile,
  };
}

/** Print (or emit) what a real tick would do, without doing any of it. */
function reportDryRun(
  items: WorkItem[],
  decisions: Decision[],
  settings: Settings,
  options: DoWorkOptions,
  hygiene: HygieneReport,
): void {
  // A refusal runs no executor, so a real tick spends no run slot on it. Only runnable
  // plans count toward the cap, and planning stops once the cap is reached.
  const planned: DryRunEntry[] = [];
  let runnable = 0;
  let described = 0;
  for (const item of items) {
    if (settings.maxRuns > 0 && runnable >= settings.maxRuns) break;
    described++;
    // An unrecognised `tool:` is described as the refusal a real tick would
    // perform, rather than as a command: a dry run must show the typo, not a
    // plausible command line that would never be launched.
    const resolved = resolveItemExecution(item, settings);
    if (!resolved.ok) {
      planned.push({ kind: "refused", item, refusal: describeInvalidTool(resolved.invalidTool) });
      continue;
    }
    const execution = toExecution(resolved);
    const run = planRun(item, settings, execution);
    if ("refusal" in run) {
      planned.push({ kind: "refused", item, refusal: run.refusal });
    } else {
      planned.push({ kind: "run", item, execution, run });
      runnable++;
    }
  }

  if (options.json) {
    out(
      JSON.stringify(
        {
          dryRun: true,
          preflight: toHygieneJson(hygiene),
          plan: decisions.map(toPlanJson),
          runs: planned.map(toRunJson),
        },
        null,
        2,
      ) + "\n",
    );
    return;
  }

  summarizeHygiene(hygiene);
  for (const entry of planned) {
    out(
      "\n" +
        (entry.kind === "refused"
          ? describeRefusedRun(entry.item, entry.refusal)
          : describePlannedRun(entry.item, settings, entry.run, entry.execution)),
    );
  }
  const deferred = items.length - described;
  if (deferred > 0) {
    out(`\n(${String(deferred)} further item(s) deferred by the run cap.)\n`);
  }
  out(
    "\nDry run: nothing was rescued, pruned, pulled, assigned, posted, checked out or executed.\n",
  );
}

/** One stdout line per pre-flight step, so the summary is self-contained. */
function summarizeHygiene(hygiene: HygieneReport): void {
  out("\nPre-flight:\n");
  out(`  rescue ${describeRescue(hygiene.rescue)}\n`);
  out(
    hygiene.base.ok
      ? "  base   ready\n"
      : `  base   ${hygiene.base.step} failed — ${hygiene.base.detail}\n`,
  );
  if (hygiene.prunes.length === 0) {
    out("  prune  no candidates\n");
  } else {
    for (const outcome of hygiene.prunes) {
      out(`  prune  ${describePrune(outcome)}\n`);
    }
  }
}

function describeRescue(rescue: HygieneReport["rescue"]): string {
  switch (rescue.kind) {
    case "clean":
      return "nothing to rescue";
    case "rescued":
      return rescue.prCreated
        ? `committed and pushed ${rescue.branch}, opened draft PR #${String(rescue.pr)}`
        : `committed and pushed ${rescue.branch}, PR #${String(rescue.pr)} already open`;
    case "would-rescue":
      return `would rescue onto ${rescue.branch}`;
    case "failed":
      return `${rescue.step} failed — ${rescue.detail}; ${describeRescueRemains(rescue)}; nothing was discarded`;
  }
}

function describePrune(outcome: PruneOutcome): string {
  switch (outcome.kind) {
    case "deleted":
      return `deleted ${outcome.branch}`;
    case "would-delete":
      return `would delete ${outcome.branch}`;
    case "kept":
      return `kept ${outcome.branch} (${outcome.reason}: ${outcome.detail})`;
    case "rescued":
      return outcome.pr === null
        ? `rescued ${outcome.branch} (pushed; no PR opened)`
        : `rescued ${outcome.branch} (pushed, draft PR #${String(outcome.pr)})`;
    case "would-rescue":
      return `would rescue ${outcome.branch} (${String(outcome.unmergedCommits)} unmerged commit(s))`;
  }
}

function toHygieneJson(hygiene: HygieneReport): Record<string, unknown> {
  return {
    rescue: hygiene.rescue,
    base: hygiene.base,
    prunes: hygiene.prunes,
    degraded: hygiene.degraded,
  };
}

function toPlanJson(decision: Decision): Record<string, unknown> {
  if (decision.kind === "skip") {
    return {
      issue: decision.issue?.number ?? null,
      pr: decision.pr?.number ?? null,
      title: decision.issue?.title ?? decision.pr?.title ?? "",
      turn: null,
      skipReason: decision.reason,
      reason: decision.detail,
    };
  }
  const item = decision.item;
  return {
    issue: item.issue?.number ?? null,
    pr: item.pr?.number ?? null,
    title: itemTitle(item),
    turn: item.turn,
    branch: item.branch,
    needsAssignment: item.needsAssignment,
    prNeedsAssignment: item.prNeedsAssignment,
    reason: item.reason,
  };
}
