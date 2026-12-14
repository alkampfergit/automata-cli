/**
 * Pure helpers for the two release procedures `publish-release` knows.
 *
 * The step lists live here as data so both flows are testable without running
 * `git`, and so a dry run prints exactly the list a real run executes. The
 * runner, and every probe that decides which flow applies, stay in
 * `gitService.ts`, which owns the `spawnSync` wrapper.
 */

/** `gitflow` releases from `develop` through `release/<version>`; `trunk` tags the trunk directly. */
export type ReleaseFlow = "gitflow" | "trunk";

export const RELEASE_FLOWS: readonly ReleaseFlow[] = ["gitflow", "trunk"];

/** The config key an operator sets to skip detection. */
export const RELEASE_FLOW_CONFIG_KEY = "git.releaseFlow";

/** How the flow was arrived at, reported to the operator. */
export type ReleaseFlowSource = "config" | "develop-present" | "develop-absent";

export function isReleaseFlow(value: unknown): value is ReleaseFlow {
  return typeof value === "string" && (RELEASE_FLOWS as readonly string[]).includes(value);
}

/** Human-readable provenance, printed next to the resolved flow. */
export function describeReleaseFlowSource(source: ReleaseFlowSource): string {
  switch (source) {
    case "config":
      return `configured as ${RELEASE_FLOW_CONFIG_KEY}`;
    case "develop-present":
      return "detected: origin/develop exists";
    case "develop-absent":
      return "detected: origin/develop does not exist";
  }
}

export function invalidReleaseFlowMessage(value: unknown): string {
  return (
    `Invalid ${RELEASE_FLOW_CONFIG_KEY} ${JSON.stringify(value)} in .automata/config.json; ` +
    `expected one of: ${RELEASE_FLOWS.join(", ")}.\n` +
    "Fix it with: automata config set git-release-flow <gitflow|trunk>"
  );
}

export interface ReleaseStep {
  args: string[];
  desc: string;
}

/**
 * The git commands a release runs, in order.
 *
 * The trunk flow always makes an empty release commit: the branch-push CI only
 * fires when the trunk ref moves, which GitFlow gets for free from its
 * `merge --no-ff`. The push is `--atomic` so the tag can never reach origin
 * without the branch it points into — CI reads the tag on HEAD of that push.
 *
 * `trunkIsLocal` only matters to gitflow, which has to check the trunk out. The
 * `-b <trunk> origin/<trunk>` form deliberately omits `--track`: in a clone made
 * with `--single-branch`, git refuses to set an upstream from a ref its
 * configured refspec does not cover.
 */
export function planRelease(
  flow: ReleaseFlow,
  version: string,
  trunk: string,
  trunkIsLocal: boolean,
  resume: ResumePlan | null = null,
): ReleaseStep[] {
  if (flow === "trunk") {
    const message = `chore(release): ${version}`;
    return [
      { args: ["commit", "--allow-empty", "-m", message], desc: `git commit --allow-empty -m "${message}"` },
      { args: ["tag", version], desc: `git tag ${version}` },
      {
        args: ["push", "--atomic", "origin", trunk, version],
        desc: `git push --atomic origin ${trunk} ${version}`,
      },
    ];
  }

  const releaseBranch = `release/${version}`;
  const checkoutTrunk = trunkIsLocal
    ? { args: ["checkout", trunk], desc: `git checkout ${trunk}` }
    : {
        args: ["checkout", "-b", trunk, `origin/${trunk}`],
        desc: `git checkout -b ${trunk} origin/${trunk}`,
      };

  // A resumed release already has its branch: never create it, and merge from
  // whichever copy exists. The local branch is deleted only when there is one.
  const mergeRef = resume?.mergeRef ?? releaseBranch;
  const create: ReleaseStep[] =
    resume === null
      ? [{ args: ["checkout", "-b", releaseBranch], desc: `git checkout -b ${releaseBranch}` }]
      : [];
  const deleteLocal: ReleaseStep[] =
    resume === null || resume.deleteLocal
      ? [{ args: ["branch", "-d", releaseBranch], desc: `git branch -d ${releaseBranch}` }]
      : [];

  return [
    ...create,
    checkoutTrunk,
    { args: ["merge", "--no-ff", mergeRef], desc: `git merge --no-ff ${mergeRef}` },
    { args: ["tag", version], desc: `git tag ${version}` },
    { args: ["checkout", "develop"], desc: `git checkout develop` },
    { args: ["merge", "--no-ff", mergeRef], desc: `git merge --no-ff ${mergeRef}` },
    ...deleteLocal,
    {
      args: ["push", "origin", "develop", trunk, version],
      desc: `git push origin develop ${trunk} ${version}`,
    },
  ];
}

/** Set when an already-prepared release branch is finished instead of created. */
export interface ResumePlan {
  /** The ref to merge: `release/<version>`, or `origin/release/<version>` with no local copy. */
  mergeRef: string;
  deleteLocal: boolean;
  /** The open release pull request, which must read as merged once the push is done; `null` if there is none. */
  prNumber: number | null;
}

export interface ReleasePr {
  number: number;
  base: string;
}

/** What exists for `release/<version>`. `pr` is the open pull request, `null` if none or unknown. */
export interface ReleaseBranchState {
  local: boolean;
  remote: boolean;
  /** Both copies exist and point at different commits. */
  diverged: boolean;
  pr: ReleasePr | null;
  /** The pull-request lookup failed or returned bad data, so `pr: null` does not mean "none". */
  prUnknown?: boolean;
}

export type ReleaseBranchDecision =
  | { ok: true; resume: ResumePlan | null }
  | { ok: false; message: string };

/**
 * Decide what an existing `release/<version>` means for this run.
 *
 * It refuses by default so a plan never collides with the branch or quietly
 * merges work nobody asked to finish; `--resume` is the explicit way through.
 * Every refusal happens before a state-changing command and says the branch and
 * its pull request were left alone.
 */
export function decideReleaseBranch(
  version: string,
  trunk: string,
  state: ReleaseBranchState,
  resume: boolean,
): ReleaseBranchDecision {
  const branch = `release/${version}`;
  const exists = state.local || state.remote;
  if (!exists) {
    if (resume) {
      return {
        ok: false,
        message:
          `Nothing to resume: ${branch} exists neither locally nor on origin. ` +
          "Run publish-release again without --resume to create it.",
      };
    }
    return { ok: true, resume: null };
  }

  const where = [state.local ? "locally" : null, state.remote ? "on origin" : null]
    .filter((part) => part !== null)
    .join(" and ");
  const pr = state.pr === null ? "" : ` Open pull request #${String(state.pr.number)} targets '${state.pr.base}'.`;

  if (!resume) {
    return {
      ok: false,
      message:
        `${branch} already exists ${where}.${pr} Nothing was changed.\n` +
        `To finish that release, run: automata git publish-release ${version} --resume ` +
        "(add --dry-run to preview). Do not delete the branch: it holds the prepared release.",
    };
  }
  if (state.diverged) {
    return {
      ok: false,
      message:
        `${branch} differs between the local branch and origin. Nothing was changed.\n` +
        `Reconcile them first (git checkout ${branch} && git pull --ff-only, or push your commits), then re-run.`,
    };
  }
  if (state.prUnknown === true) {
    return {
      ok: false,
      message:
        `Could not read the pull-request state of ${branch} (is gh installed and authenticated?). ` +
        "Nothing was changed.\nFix that and re-run: the target of the release pull request must be checked before it is finished.",
    };
  }
  if (state.pr !== null && state.pr.base !== trunk) {
    return {
      ok: false,
      message:
        `Open pull request #${String(state.pr.number)} for ${branch} targets '${state.pr.base}', ` +
        `but the resolved trunk is '${trunk}'. Nothing was changed.\n` +
        `Set the trunk explicitly with: automata config set git-trunk-branch ${state.pr.base}`,
    };
  }
  return {
    ok: true,
    resume: {
      mergeRef: state.local ? branch : `origin/${branch}`,
      deleteLocal: state.local,
      prNumber: state.pr === null ? null : state.pr.number,
    },
  };
}

export type GitflowTrunkDecision =
  | { ok: true; branch: string; source: "config" | "origin-head" | "ls-remote" | "probe" | "gitflow-convention" }
  | { ok: false; message: string };

/**
 * `develop` is the integration branch in gitflow, so it cannot also be the
 * release trunk. When detection says it is (typically `origin/HEAD`), fall back
 * to the one of `main`/`master` that origin has; with none or both, refuse. An
 * explicit `git.trunkBranch` is the operator's decision and is kept as it is.
 */
export function pickGitflowTrunk(
  detected: { branch: string; source: "config" | "origin-head" | "ls-remote" | "probe" },
  candidatesOnOrigin: readonly string[],
): GitflowTrunkDecision {
  if (detected.source === "config" || detected.branch !== "develop") {
    return { ok: true, branch: detected.branch, source: detected.source };
  }
  if (candidatesOnOrigin.length === 1) {
    return { ok: true, branch: candidatesOnOrigin[0], source: "gitflow-convention" };
  }
  const found = candidatesOnOrigin.length === 0 ? "none of main or master exists" : "both main and master exist";
  return {
    ok: false,
    message:
      `The release trunk is ambiguous: origin/HEAD points to 'develop', which is the integration branch of the ` +
      `gitflow release flow, and ${found} on origin. Nothing was changed.\n` +
      "Set it explicitly with: automata config set git-trunk-branch <branch>",
  };
}
