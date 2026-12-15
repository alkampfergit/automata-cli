import { Command } from "commander";
import {
  getCurrentBranch,
  getPrInfo,
  getPrComments,
  isUpstreamGone,
  hasUncommittedChanges,
  checkoutAndPull,
  deleteLocalBranch,
  fetchPrune,
  getLatestTagOnTrunk,
  resolveTrunkBranch,
  fetchTrunkAndTags,
  trunkBehindCount,
  tagExists,
  publishRelease,
  checkReleasePreconditions,
  resolveReleaseFlow,
  resolveGitflowTrunk,
  inspectReleaseBranch,
  readChangelogFromRef,
  verifyReleasePublished,
  verifyReleasePrMerged,
  describeReleasePr,
  type PrCheck,
  type PrInfo,
  type SonarFailureSummary,
  type SonarGateViolation,
  type SonarIssue,
  type SonarSecurityHotspot,
} from "../git/gitService.js";
import { describeTrunkSource, unresolvedTrunkMessage, type TrunkSource } from "../git/trunkDetection.js";
import { resolveReleaseVersion } from "../git/releaseVersion.js";
import { describeReleaseFlowSource, decideReleaseBranch, type ReleaseFlow, type ReleaseFlowSource, type ResumePlan } from "../git/releaseFlow.js";
import { cleanBranchesCmd } from "./cleanBranches.js";
import { checkChangelogSection, readChangelog } from "../git/changelogGate.js";
import { describeOutcome, exitCodeFor, rebasePullRequests, type PrOutcome } from "../git/rebasePrs.js";
import { terminateTrackedChildren } from "../cli/childRegistry.js";
import { createRebaseDeps, fetchOrigin, listOpenPrs } from "../git/rebasePrsService.js";
import {
  DEFAULT_DO_WORK,
  DEFAULT_REBASE_PRS_MAX_ATTEMPTS,
  DEFAULT_REBASE_PRS_PROMPT,
  readConfig,
} from "../config/configStore.js";
import { getAuthenticatedLogin, getRepoSlug } from "../github/ghWorkService.js";
import { acquireRunLock, inspectRunLock } from "../run/runLock.js";

const FAIL_CONCLUSIONS = new Set(["FAILURE", "TIMED_OUT", "ACTION_REQUIRED", "CANCELLED"]);
const SKIP_CONCLUSIONS = new Set(["SKIPPED", "NEUTRAL"]);

function checkSymbol(check: PrCheck): string {
  if (check.status !== "COMPLETED") return "●";
  if (check.conclusion === "SUCCESS") return "✓";
  if (check.conclusion !== null && SKIP_CONCLUSIONS.has(check.conclusion)) return "○";
  if (check.conclusion !== null && FAIL_CONCLUSIONS.has(check.conclusion)) return "✗";
  return "●";
}

function formatCheckSummary(checks: PrCheck[]): string {
  const running = checks.some((c) => c.status !== "COMPLETED");
  const failed = checks.filter((c) => c.conclusion !== null && FAIL_CONCLUSIONS.has(c.conclusion));
  const errors =
    failed.length === 0
      ? "none"
      : failed.map((c) => `${c.name}: ${c.description.trim() || c.detailsUrl || "no details available"}`).join("; ");
  return `Checks Running: ${String(running)}\nCheck Errors:   ${errors}\n`;
}

function formatChecks(checks: PrCheck[]): string {
  if (checks.length === 0) return "Checks: none\n";
  const lines: string[] = ["Checks:"];
  for (const check of checks) {
    const sym = checkSymbol(check);
    const pending = check.status !== "COMPLETED" ? " (pending)" : "";
    lines.push(`  ${sym} ${check.name}${pending}`);
  }
  return lines.join("\n") + "\n";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isSonarCheck(check: PrCheck): boolean {
  try {
    const hostname = new URL(check.detailsUrl).hostname;
    return hostname === "sonarcloud.io" || hostname.endsWith(".sonarcloud.io");
  } catch {
    return false;
  }
}

function formatFailedChecks(failed: PrCheck[]): string {
  const lines: string[] = ["FailedChecks:"];
  for (const check of failed) {
    lines.push(`  ✗ ${check.name}`);
    const desc = check.description.trim();
    const url = check.detailsUrl.trim();
    if (desc) lines.push(`    Details: ${desc}`);
    if (url && (isSonarCheck(check) || !desc)) lines.push(`    URL:     ${url}`);
    if (!desc && !url) lines.push(`    Details: (no details available)`);
  }
  return lines.join("\n") + "\n";
}

function formatGateViolation(violation: SonarGateViolation): string {
  const parts = [sanitizeText(violation.metricKey)];
  if (violation.actualValue) parts.push(`actual ${sanitizeText(violation.actualValue)}`);
  if (violation.comparator && violation.errorThreshold) {
    parts.push(`${sanitizeText(violation.comparator)} ${sanitizeText(violation.errorThreshold)}`);
  } else if (violation.errorThreshold) {
    parts.push(`threshold ${sanitizeText(violation.errorThreshold)}`);
  }
  return parts.join(" | ");
}

function formatLocation(path: string | undefined, line: number | null | undefined): string | undefined {
  if (!path) return undefined;
  const safePath = sanitizeText(path);
  if (!line) return safePath;
  return `${safePath}:${String(line)}`;
}

function formatRuleWithName(rule: string, ruleName: string | undefined): string {
  const safeRule = sanitizeText(rule);
  if (!ruleName) return safeRule;
  return `${safeRule} (${sanitizeText(ruleName)})`;
}

function formatSonarIssue(issue: SonarIssue): string[] {
  const lines = [`    - ${sanitizeText(issue.message)}`];
  const location = formatLocation(issue.path, issue.line);
  if (location) lines.push(`      Location: ${location}`);
  if (issue.severity || issue.type) {
    const labels = [issue.severity, issue.type].filter((label): label is string => Boolean(label)).map(sanitizeText).join(" / ");
    lines.push(`      Classification: ${labels}`);
  }
  if (issue.rule) lines.push(`      Rule: ${sanitizeText(issue.rule)}`);
  if (issue.explanation) lines.push(`      Explanation: ${sanitizeText(issue.explanation)}`);
  return lines;
}

function formatSonarHotspot(hotspot: SonarSecurityHotspot): string[] {
  const lines = [`    - ${sanitizeText(hotspot.message)}`];
  const location = formatLocation(hotspot.path, hotspot.line);
  if (location) lines.push(`      Location: ${location}`);
  if (hotspot.status) lines.push(`      Status: ${sanitizeText(hotspot.status)}`);
  if (hotspot.vulnerabilityProbability || hotspot.securityCategory) {
    const labels = [hotspot.vulnerabilityProbability, hotspot.securityCategory]
      .filter((label): label is string => Boolean(label))
      .map(sanitizeText)
      .join(" / ");
    lines.push(`      Classification: ${labels}`);
  }
  if (hotspot.rule) {
    lines.push(`      Rule: ${formatRuleWithName(hotspot.rule, hotspot.ruleName)}`);
  }
  if (hotspot.riskDescription) lines.push(`      Risk: ${sanitizeText(hotspot.riskDescription)}`);
  if (hotspot.vulnerabilityDescription) lines.push(`      Review: ${sanitizeText(hotspot.vulnerabilityDescription)}`);
  if (hotspot.fixRecommendations) lines.push(`      Fix: ${sanitizeText(hotspot.fixRecommendations)}`);
  return lines;
}

function appendGateViolations(lines: string[], gateViolations: SonarGateViolation[]): void {
  if (gateViolations.length === 0) return;
  lines.push("  Gate Violations:");
  for (const violation of gateViolations) {
    lines.push(`    - ${formatGateViolation(violation)}`);
  }
}

function appendSonarIssues(lines: string[], issues: SonarIssue[]): void {
  if (issues.length === 0) return;
  lines.push("  Issues:");
  for (const issue of issues) {
    lines.push(...formatSonarIssue(issue));
  }
}

function appendSecurityHotspots(lines: string[], securityHotspots: SonarSecurityHotspot[]): void {
  if (securityHotspots.length === 0) return;
  lines.push("  Security Hotspots:");
  for (const hotspot of securityHotspots) {
    lines.push(...formatSonarHotspot(hotspot));
  }
}

function hasSonarFailureDetails(sonarFailures: SonarFailureSummary): boolean {
  return (
    Boolean(sonarFailures.qualityGateStatus) ||
    sonarFailures.gateViolations.length > 0 ||
    sonarFailures.issues.length > 0 ||
    sonarFailures.securityHotspots.length > 0
  );
}

function formatSonarFailures(sonarFailures: SonarFailureSummary, sonarcloudUrl: string | undefined): string {
  const lines: string[] = ["Sonar Failures:"];

  if (sonarFailures.status === "private") {
    lines.push(`  Note: ${sanitizeText(sonarFailures.privateMessage ?? "SonarCloud project is private.")}`);
    return lines.join("\n") + "\n";
  }

  if (sonarFailures.status === "unavailable") {
    lines.push(`  Note: ${sanitizeText(sonarFailures.unavailableMessage ?? "SonarCloud failure details are unavailable.")}`);
    if (sonarcloudUrl) lines.push(`  URL:  ${sonarcloudUrl}`);
    return lines.join("\n") + "\n";
  }

  if (sonarFailures.qualityGateStatus) {
    lines.push(`  Quality Gate: ${sanitizeText(sonarFailures.qualityGateStatus)}`);
  }

  appendGateViolations(lines, sonarFailures.gateViolations);
  appendSonarIssues(lines, sonarFailures.issues);
  appendSecurityHotspots(lines, sonarFailures.securityHotspots);

  if (!hasSonarFailureDetails(sonarFailures)) {
    lines.push("  Note: SonarCloud reported a failure but returned no violation, issue, or hotspot details.");
    if (sonarcloudUrl) lines.push(`  URL:  ${sonarcloudUrl}`);
  }

  return lines.join("\n") + "\n";
}

function sonarFailureNote(sonarFailures: SonarFailureSummary | undefined): string | undefined {
  if (!sonarFailures) return undefined;
  if (sonarFailures.status === "private") return sonarFailures.privateMessage;
  if (sonarFailures.status === "unavailable") return sonarFailures.unavailableMessage;
  return undefined;
}

const POLL_INTERVAL_MS = 10_000;

const getPrInfoCmd = new Command("get-pr-info")
  .description("Show pull request info for the current branch")
  .option("--json", "Output as JSON")
  .option("--wait-finish-checks", "Poll until all checks complete, then print the normal get-pr-info output")
  .addHelpText(
    "after",
    `
Check status symbols:
  ✓  Passed        (conclusion: SUCCESS)
  ✗  Failed        (conclusion: FAILURE / TIMED_OUT / ACTION_REQUIRED / CANCELLED)
  ●  Pending       (status: QUEUED or IN_PROGRESS)
  ○  Skipped       (conclusion: SKIPPED or NEUTRAL)

When checks fail, details are printed in a trailing FailedChecks section.
See docs/git.md for full output reference.`,
  )
  .action(async (options: { json?: boolean; waitFinishChecks?: boolean }) => {
    let branch: string;
    try {
      branch = getCurrentBranch();
    } catch (err) {
      process.stderr.write(`Error: ${(err as Error).message}\n`);
      process.exit(1);
    }

    const pr = options.waitFinishChecks ? await pollUntilChecksComplete(branch) : await readPrInfoOrExit(branch);

    if (pr === null) {
      process.stdout.write(`No pull request found for branch: ${branch}\n`);
      process.exit(0);
    }

    if (options.json) {
      process.stdout.write(JSON.stringify(pr, null, 2) + "\n");
    } else {
      printPrStatus(pr);
    }
  });

async function readPrInfoOrExit(branch: string): Promise<PrInfo | null> {
  try {
    return await getPrInfo(branch);
  } catch (err) {
    process.stderr.write(`Error: ${(err as Error).message}\n`);
    process.exit(1);
  }
}

async function pollUntilChecksComplete(branch: string): Promise<PrInfo | null> {
  const pr = await readPrInfoOrExit(branch);
  if (pr === null) return null;
  const running = pr.checks.filter((c) => c.status !== "COMPLETED");
  if (running.length === 0) return pr;
  process.stdout.write(`Waiting for ${running.length} check(s) to complete...\n`);
  await sleep(POLL_INTERVAL_MS);
  return pollUntilChecksComplete(branch);
}

function printSonarStatus(pr: PrInfo): void {
  if (pr.sonarcloudUrl === undefined) return;
  process.stdout.write(`Sonar: ${pr.sonarcloudUrl}\n`);
  const issueStr =
    pr.sonarNewIssues === null || pr.sonarNewIssues === undefined ? "unavailable" : String(pr.sonarNewIssues);
  process.stdout.write(`Sonar New Issues: ${issueStr}\n`);
  const failureNote = sonarFailureNote(pr.sonarFailures);
  if (pr.sonarNewIssuesNote && pr.sonarNewIssuesNote !== failureNote) {
    process.stdout.write(`Sonar Note: ${sanitizeText(pr.sonarNewIssuesNote)}\n`);
  }
}

function printPrStatus(pr: PrInfo): void {
  const failed = pr.checks.filter((c) => c.conclusion !== null && FAIL_CONCLUSIONS.has(c.conclusion));
  process.stdout.write(`PR:    #${pr.number}\nTitle: ${pr.title}\nState: ${pr.state}\nURL:   ${pr.url}\n`);
  printSonarStatus(pr);
  process.stdout.write(formatCheckSummary(pr.checks));
  process.stdout.write(formatChecks(pr.checks));
  if (failed.length > 0) {
    process.stdout.write(formatFailedChecks(failed));
  }
  if (pr.sonarFailures !== undefined) {
    process.stdout.write(formatSonarFailures(pr.sonarFailures, pr.sonarcloudUrl));
  }
}

// Strip ANSI/CSI escape sequences and non-printable control characters from
// untrusted text before writing to the terminal.
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1b(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

function sanitizeText(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, "").replace(CONTROL_CHARS_RE, "");
}

const getPrCommentsCmd = new Command("get-pr-comments")
  .description("List open (unresolved) review comments on the pull request for the current branch")
  .option("--json", "Output as JSON array")
  .action((options: { json?: boolean }) => {
    let branch: string;
    try {
      branch = getCurrentBranch();
    } catch (err) {
      process.stderr.write(`Error: ${(err as Error).message}\n`);
      process.exit(1);
    }

    let comments;
    try {
      comments = getPrComments(branch);
    } catch (err) {
      process.stderr.write(`Error: ${(err as Error).message}\n`);
      process.exit(1);
    }

    if (comments === null) {
      process.stderr.write(`Error: No pull request found for branch: ${branch}\n`);
      process.exit(1);
    }

    if (options.json) {
      process.stdout.write(JSON.stringify(comments, null, 2) + "\n");
      return;
    }

    if (comments.length === 0) {
      process.stdout.write(`No open comments.\n`);
      return;
    }

    const lines: string[] = [];
    for (const c of comments) {
      const loc = c.line !== null ? `${c.path}:${String(c.line)}` : `${c.path}:(file)`;
      const safeBody = sanitizeText(c.body);
      const safeAuthor = sanitizeText(c.author);
      lines.push(`[${safeAuthor}] on ${loc}\n${safeBody}`);
    }
    process.stdout.write(lines.join("\n\n") + "\n");
  });

const finishFeatureCmd = new Command("finish-feature")
  .description("Clean up a merged feature branch: checkout develop, pull, and delete local branch")
  .action(async () => {
    let branch: string;
    try {
      branch = getCurrentBranch();
    } catch (err) {
      process.stderr.write(`Error: ${(err as Error).message}\n`);
      process.exit(1);
    }

    if (branch === "develop") {
      process.stderr.write("Error: finish-feature cannot be run from the develop branch.\n");
      process.exit(1);
    }

    if (hasUncommittedChanges()) {
      process.stderr.write(
        "Error: You have uncommitted changes. Commit or stash them before running finish-feature.\n",
      );
      process.exit(1);
    }

    let pr;
    try {
      pr = await getPrInfo(branch);
    } catch (err) {
      process.stderr.write(`Error: ${(err as Error).message}\n`);
      process.exit(1);
    }

    if (pr === null) {
      process.stderr.write(`Error: No pull request found for branch: ${branch}\n`);
      process.exit(1);
    }

    if (pr.state === "OPEN") {
      process.stderr.write(`Error: Pull request #${pr.number} is still open. Merge it before finishing the feature.\n`);
      process.exit(1);
    }

    if (pr.state === "CLOSED") {
      process.stderr.write(
        `Error: Pull request #${pr.number} was closed without merging. finish-feature only proceeds for merged PRs.\n`,
      );
      process.exit(1);
    }

    if (!isUpstreamGone(branch)) {
      process.stderr.write(
        `Error: Remote tracking branch 'origin/${branch}' still exists. Push or delete it remotely before finishing.\n`,
      );
      process.exit(1);
    }

    try {
      process.stdout.write(`Fetching and pruning remote refs...\n`);
      fetchPrune();
      process.stdout.write(`Checking out develop and pulling latest...\n`);
      checkoutAndPull("develop");
      process.stdout.write(`Deleting local branch: ${branch}\n`);
      deleteLocalBranch(branch);
      process.stdout.write(`Done. Branch '${branch}' has been removed.\n`);
    } catch (err) {
      process.stderr.write(`Error: ${(err as Error).message}\n`);
      process.exit(1);
    }
  });

/**
 * Resolve the trunk branch and the flow before anything else reads or writes a
 * ref: every remaining step needs them, and a repository that cannot answer
 * should fail here, untouched. In gitflow `develop` is never the trunk unless
 * configured. Exits 1 on any refusal.
 */
function resolveTrunkAndFlow(): {
  trunkBranch: string;
  trunkSource: TrunkSource;
  releaseFlow: ReleaseFlow;
  flowSource: ReleaseFlowSource;
} {
  const refuse = (message: string): never => {
    process.stderr.write(`Error: ${message}\n`);
    return process.exit(1);
  };
  const trunk = resolveTrunkBranch();
  if (!trunk.ok) return refuse(unresolvedTrunkMessage(trunk.attempted));
  const flow = resolveReleaseFlow();
  if (!flow.ok) return refuse(flow.message);
  const guarded = flow.flow === "gitflow" ? resolveGitflowTrunk(trunk) : trunk;
  if (!guarded.ok) return refuse(guarded.message);
  return { trunkBranch: guarded.branch, trunkSource: guarded.source, releaseFlow: flow.flow, flowSource: flow.source };
}

/** The roll lives on the release branch when one is being resumed. Exits 1 when it is missing. */
function requireChangelogSection(version: string, resume: ResumePlan | null): void {
  const text = resume === null ? readChangelog() : readChangelogFromRef(resume.mergeRef);
  const changelog = checkChangelogSection(version, text);
  if (!changelog.ok) {
    process.stderr.write(`Error: ${changelog.message}\n`);
    process.exit(1);
  }
}

function reportPublished(version: string, resumed: boolean): void {
  process.stdout.write(`Release ${version} published successfully.\n`);
  const prState = resumed ? describeReleasePr(version) : null;
  if (prState !== null) process.stdout.write(`${prState}\n`);
}

/**
 * An existing release branch is refused unless `--resume`; decided before any
 * state-changing command, in `--dry-run` too. Exits 1 on any refusal.
 */
function planReleaseBranch(
  flow: ReleaseFlow,
  version: string,
  trunk: string,
  resume: boolean,
): ResumePlan | null {
  const refuse = (message: string): never => {
    process.stderr.write(`Error: ${message}\n`);
    return process.exit(1);
  };
  if (flow !== "gitflow") {
    if (resume) refuse("--resume applies to the gitflow release flow only.");
    return null;
  }
  const inspected = inspectReleaseBranch(version);
  if (!inspected.ok) return refuse(inspected.message);
  const decision = decideReleaseBranch(version, trunk, inspected.state, resume);
  return decision.ok ? decision.resume : refuse(decision.message);
}

const publishReleaseCmd = new Command("publish-release")
  .description("Execute the release sequence (GitFlow or trunk-based) and push to origin")
  .argument("[version]", "Release version in X.Y.Z format (auto-detected from the trunk tag if omitted)")
  .option("--dry-run", "Print git commands without executing them")
  .option("--resume", "Finish a release whose release/<version> branch already exists (gitflow)")
  .addHelpText(
    "after",
    `
Release flow: git.releaseFlow in .automata/config.json if set, else detected —
gitflow when origin has a 'develop' branch, trunk when it does not.

GitFlow sequence (run from develop):
  1. git checkout -b release/<version>
  2. git checkout <trunk> && git merge --no-ff release/<version>
  3. git tag <version>
  4. git checkout develop && git merge --no-ff release/<version>
  5. git branch -d release/<version>
  6. git push origin develop <trunk> <version>

If release/<version> already exists (locally or on origin) the command refuses
before changing anything. Add --resume to finish it: step 1 is skipped, the
existing branch is merged, and origin is checked for the trunk and the tag after
the push. In gitflow, 'develop' is never the trunk unless git.trunkBranch says so.

Trunk sequence (run from <trunk>; it may be ahead of origin, not behind):
  1. git commit --allow-empty -m "chore(release): <version>"
  2. git tag <version>
  3. git push --atomic origin <trunk> <version>

<trunk> is resolved from origin — git.trunkBranch in .automata/config.json if
set, else origin/HEAD, the remote's advertised HEAD, or a probe of main/master.
Tags are fetched from origin first, in --dry-run too, so the version a dry run
prints is the one a real run would use.

When [version] is omitted the latest semver tag on origin/<trunk> is detected
and the minor segment is incremented (e.g. 1.2.0 → 1.3.0).

CHANGELOG.md must already carry a '## [<version>] - YYYY-MM-DD' section for the
version being released; the release is refused otherwise, in --dry-run too, and
before any commit, branch, merge or tag is created. A repository with no
CHANGELOG.md is not subject to the check.`,
  )
  .action((version: string | undefined, options: { dryRun?: boolean; resume?: boolean }) => {
    const dryRun = options.dryRun ?? false;

    const { trunkBranch, trunkSource, releaseFlow, flowSource } = resolveTrunkAndFlow();
    const trunkRef = `origin/${trunkBranch}`;

    // Preconditions: on the flow's branch, with a clean working tree.
    const preconditions = checkReleasePreconditions(releaseFlow === "gitflow" ? "develop" : trunkBranch);
    if (!preconditions.ok) {
      process.stderr.write(`Error: ${preconditions.message}\n`);
      process.exit(1);
    }

    process.stdout.write(`Trunk branch: ${trunkBranch} (${describeTrunkSource(trunkSource, trunkBranch)})\n`);
    process.stdout.write(`Release flow: ${releaseFlow} (${describeReleaseFlowSource(flowSource)})\n`);

    // Read-only, so it runs under --dry-run as well: without it the version
    // would be inferred from whatever tags this clone happens to have.
    const fetched = fetchTrunkAndTags(trunkBranch);
    if (!fetched.ok) {
      process.stderr.write(`Error: Failed to fetch ${trunkBranch} and tags from origin.\n${fetched.message}\n`);
      process.exit(1);
    }

    // Resolve version
    const versionResult = resolveReleaseVersion(version, trunkRef, () => getLatestTagOnTrunk(trunkRef));
    if (!versionResult.ok) {
      process.stderr.write(`Error: ${versionResult.message}\n`);
      process.exit(1);
    }
    const resolvedVersion = versionResult.version;
    if (versionResult.notice !== null) {
      process.stdout.write(`${versionResult.notice}\n`);
    }

    // Precondition: tag must not already exist
    if (tagExists(resolvedVersion)) {
      process.stderr.write(`Error: Tag '${resolvedVersion}' already exists.\n`);
      process.exit(1);
    }

    // Precondition: the release must already be written down. Read-only, so it
    // runs under --dry-run too, and placed before the first ref is written: a
    // refusal has to predate the tag, because once the tag is pushed the only
    // remedies left are moving it or burning the version (see issue #80).
    const resumePlan = planReleaseBranch(releaseFlow, resolvedVersion, trunkBranch, options.resume ?? false);

    requireChangelogSection(resolvedVersion, resumePlan);

    // Precondition: a local trunk must not be behind the remote. Refused rather
    // than fast-forwarded, because that branch may carry work this command knows
    // nothing about.
    const behind = trunkBehindCount(trunkBranch);
    if (behind > 0) {
      process.stderr.write(
        `Error: Local branch '${trunkBranch}' is ${String(behind)} commit(s) behind ${trunkRef}. ` +
          `Update it (git checkout ${trunkBranch} && git merge --ff-only ${trunkRef}) or delete it, then re-run.\n`,
      );
      process.exit(1);
    }

    if (dryRun) {
      process.stdout.write(`Dry-run: release ${resolvedVersion}\n`);
    } else {
      process.stdout.write(`Publishing release ${resolvedVersion}...\n`);
    }

    try {
      publishRelease(resolvedVersion, dryRun, trunkBranch, releaseFlow, resumePlan);
      if (!dryRun && resumePlan !== null) {
        verifyReleasePublished(resolvedVersion, trunkBranch);
        if (resumePlan.prNumber !== null) verifyReleasePrMerged(resumePlan.prNumber);
      }
    } catch (err) {
      process.stderr.write(`Error: ${(err as Error).message}\n`);
      process.exit(1);
    }

    if (!dryRun) reportPublished(resolvedVersion, resumePlan !== null);
  });

function parseCount(value: string, label: string): number {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || String(parsed) !== value.trim()) {
    process.stderr.write(`Error: ${label} must be a non-negative integer (got "${value}").\n`);
    process.exit(1);
  }
  return parsed;
}

const rebasePrsCmd = new Command("rebase-prs")
  .description("Rebase every open pull request onto its base branch; the configured model resolves conflicts")
  .option("--dry-run", "Report what would be rebased; push and change nothing")
  .option("--no-fetch", "Do not run git fetch origin first")
  .option("--pr <number>", "Handle only this pull request")
  .option("--max-prs <number>", "Handle at most this many pull requests that need a rebase (0 = no limit)", "0")
  .addHelpText(
    "after",
    `
Each pull request that is behind origin/<base> is rebased in a temporary git worktree, so this
checkout is never touched. A clean rebase is pushed with --force-with-lease. On a conflict the
executor (doWork.executor, doWork.models, doWork.effort) edits the conflicted files; automata runs
git add and git rebase --continue. If the model leaves a conflict marker, the test command fails or
the attempt limit is reached, the branch stays as it was and the pull request gets the label
'rebase-blocked' and one comment.

Skipped: forks, drafts (unless git.rebasePrs.includeDrafts), pull requests whose author is neither
agentUser nor the authenticated gh login, and pull requests that are up to date.
Exits 0 while a do-work run holds the run lock. Exits 1 when a pull request was blocked or failed.`,
  )
  .action(async (options: { dryRun?: boolean; fetch: boolean; pr?: string; maxPrs: string }) => {
    const config = readConfig();
    const dryRun = options.dryRun ?? false;
    const only = options.pr === undefined ? undefined : parseCount(options.pr, "--pr");
    const maxPrs = parseCount(options.maxPrs, "--max-prs");
    const owners = [config.agentUser, getAuthenticatedLogin()].filter((login): login is string => !!login);
    if (owners.length === 0) {
      process.stderr.write("Error: cannot tell which branches automata owns. Set agentUser or authenticate gh as a user.\n");
      process.exit(1);
    }

    // hand-edited JSON is not validated by readConfig; 0 or a negative value would make every foreign lock look stale.
    const staleMinutes = config.doWork?.lockStaleMinutes ?? DEFAULT_DO_WORK.lockStaleMinutes;
    if (!Number.isSafeInteger(staleMinutes) || staleMinutes < 1) {
      process.stderr.write(`Error: doWork.lockStaleMinutes must be a positive integer (got ${String(staleMinutes)}).\n`);
      process.exit(1);
    }

    const release = takeRunLock(dryRun, staleMinutes);
    if (release === null) return;
    const interrupt = { requested: false };
    const onSignal = interruptRebase(interrupt);
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
    try {
      await runRebasePrs(config, { dryRun, only, maxPrs, owners, fetch: options.fetch }, () => interrupt.requested);
      if (interrupt.requested) process.exitCode = 130;
    } catch (err) {
      process.stderr.write(`Error: ${(err as Error).message}\n`);
      process.exitCode = 1;
    } finally {
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
      release();
    }
  });

/**
 * Stop the executor and the test command, then let the run unwind, as `do-work` does: a child that
 * outlives its parent would keep working while the next tick takes the freed lock. The flag stops
 * any further pull request; the interrupted one aborts its rebase and removes its worktree on the
 * way out, and the caller releases the run lock last. When a child cannot be confirmed gone, the
 * lock stays in place and the process exits at once.
 */
function interruptRebase(interrupt: { requested: boolean }): () => void {
  return (): void => {
    if (interrupt.requested) return;
    interrupt.requested = true;
    process.stderr.write("\nInterrupted: stopping the executor before releasing the run lock…\n");
    void terminateTrackedChildren().then((allExited) => {
      if (allExited) return;
      process.stderr.write("Warning: could not confirm the executor exited; leaving the run lock in place.\n");
      process.exit(130);
    });
  };
}

/**
 * Take the `do-work` run lock, or say why not. Returns the release function, or null
 * when the run must end: a held lock is not an error, so the exit code stays 0 unless the holder looks orphaned.
 * A dry run only reads the lock.
 */
function takeRunLock(dryRun: boolean, staleMinutes: number): (() => void) | null {
  if (dryRun) {
    const status = inspectRunLock(staleMinutes);
    if (status.kind !== "held" && status.kind !== "suspect") return () => undefined;
    process.stdout.write(`A do-work run holds the run lock (pid ${String(status.owner.pid)}); nothing was checked.\n`);
    return null;
  }
  const lock = acquireRunLock("rebase-prs", staleMinutes);
  if (lock.ok) return () => lock.handle.release();
  process.stdout.write(`The run lock is held by ${lock.heldBy.command} (pid ${String(lock.heldBy.pid)}); nothing was done.\n`);
  process.exitCode = lock.suspect ? 1 : 0;
  return null;
}

interface RebasePrsRun {
  dryRun: boolean;
  only?: number;
  maxPrs: number;
  owners: string[];
  fetch: boolean;
}

/** The base, the default and the configured protected branches, plus the trunk when origin names one. */
function protectedHeads(doWork: NonNullable<ReturnType<typeof readConfig>["doWork"]>): string[] {
  const trunk = resolveTrunkBranch();
  return [
    doWork.baseBranch ?? DEFAULT_DO_WORK.baseBranch,
    ...(doWork.protectedBranches ?? DEFAULT_DO_WORK.protectedBranches),
    ...(trunk.ok ? [trunk.branch] : []),
  ];
}

async function runRebasePrs(
  config: ReturnType<typeof readConfig>,
  run: RebasePrsRun,
  isCancelled: () => boolean,
): Promise<void> {
  // git uses origin; every gh call must name the same repository, whatever GH_REPO or gh's default says.
  const slug = getRepoSlug();
  process.env.GH_REPO = `${slug.owner}/${slug.repo}`;
  if (run.fetch) {
    const fetched = fetchOrigin();
    if (!fetched.ok) {
      process.stderr.write(`Error: git fetch origin failed.\n${fetched.stderr}\n`);
      process.exitCode = 1;
      return;
    }
  }
  const rebase = config.git?.rebasePrs ?? {};
  const doWork = config.doWork ?? {};
  const executor = doWork.executor ?? DEFAULT_DO_WORK.executor;
  const outcomes: PrOutcome[] = await rebasePullRequests(
    listOpenPrs(run.only),
    {
      dryRun: run.dryRun,
      includeDrafts: rebase.includeDrafts ?? false,
      owners: run.owners,
      protectedBranches: protectedHeads(doWork),
      maxAttempts: rebase.maxAttempts ?? DEFAULT_REBASE_PRS_MAX_ATTEMPTS,
      testCommand: rebase.testCommand,
      prompt: rebase.prompt ?? DEFAULT_REBASE_PRS_PROMPT,
      maxPrs: run.maxPrs,
    },
    createRebaseDeps({ executor, model: doWork.models?.[executor], effort: doWork.effort?.[executor] }, isCancelled),
    (outcome) => process.stdout.write(`${describeOutcome(outcome)}\n`),
  );
  process.stdout.write(`${run.dryRun ? "Dry-run: " : ""}${String(outcomes.length)} pull request(s) examined.\n`);
  process.exitCode = exitCodeFor(outcomes);
}

export const gitCommand = new Command("git")
  .description("Git workflow commands (some require gh CLI)")
  .addCommand(getPrInfoCmd)
  .addCommand(getPrCommentsCmd)
  .addCommand(finishFeatureCmd)
  .addCommand(publishReleaseCmd)
  .addCommand(cleanBranchesCmd)
  .addCommand(rebasePrsCmd);
