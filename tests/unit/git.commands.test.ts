import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// ── Mock spawnSync to simulate git/gh CLI responses ───────────────────────────

const mockSpawnSync = vi.fn();

// ── Mock configStore so azdo dispatch tests can set remoteType ────────────────

const mockReadConfig = vi.fn(() => ({}));
const mockReadRawConfig = vi.fn((): Record<string, unknown> => ({}));

vi.mock("../../src/config/configStore.js", () => ({
  readConfig: () => mockReadConfig(),
  readRawConfig: () => mockReadRawConfig(),
  writeConfig: vi.fn(),
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawnSync: (...args: unknown[]) => mockSpawnSync(...args),
  };
});

// ── Mock the azdo readiness check so the ordered spawnSync mocks below stay about the command under test ──

const mockAssertAzdoReady = vi.fn();

vi.mock("../../src/remote/azdoPrerequisites.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/remote/azdoPrerequisites.js")>();
  return { ...actual, assertAzdoReady: () => mockAssertAzdoReady() };
});

// ── Mock the changelog read so publish-release does not see the real file ─────

// Defaults to null -- the documented "this repository keeps no changelog" path.
// Without it every precondition test below would have to put a `1.3.0` section
// in the repository's own CHANGELOG.md to get past the gate.
const mockReadChangelog = vi.fn((): string | null => null);

vi.mock("../../src/git/changelogGate.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/git/changelogGate.js")>();
  return {
    ...actual,
    readChangelog: () => mockReadChangelog(),
  };
});

// ── Helpers ───────────────────────────────────────────────────────────────────

function ok(stdout: string) {
  return { stdout, stderr: "", status: 0 };
}

function fail(stderr: string, status = 1) {
  return { stdout: "", stderr, status };
}

function fetchOk(data: unknown) {
  return {
    ok: true,
    status: 200,
    json: async () => data,
  };
}

function fetchError(status: number) {
  return {
    ok: false,
    status,
    json: async () => ({}),
  };
}

// Extra mocks needed when getPrInfo finds failed checks:
// 1. git remote get-url origin (parseOwnerRepo)
// 2. gh api …/check-runs (fetchCheckRunOutputs) — empty = no enrichment
function noEnrichment() {
  return [ok("https://github.com/org/repo.git\n"), ok("")] as const;
}

const MERGED_PR = {
  number: 42,
  title: "Add feature X",
  state: "MERGED",
  url: "https://github.com/org/repo/pull/42",
  headRefOid: "abc123def456",
  statusCheckRollup: null,
};
const OPEN_PR = { ...MERGED_PR, state: "OPEN" };
const CLOSED_PR = { ...MERGED_PR, state: "CLOSED" };

// ── Shared setup ──────────────────────────────────────────────────────────────

function captureStreams() {
  let stdout = "";
  let stderr = "";
  let exitCode: number | undefined;

  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    stdout += String(chunk);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr += String(chunk);
    return true;
  });
  // Throw on exit so action handler execution stops at the exit call
  vi.spyOn(process, "exit").mockImplementation(((code: number) => {
    exitCode = code;
    throw new Error(`process.exit(${code})`);
  }) as never);

  return {
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
    get exitCode() {
      return exitCode;
    },
  };
}

// ── get-pr-info ───────────────────────────────────────────────────────────────

describe("git get-pr-info command", () => {
  let out: ReturnType<typeof captureStreams>;

  beforeEach(() => {
    mockSpawnSync.mockReset();
    out = captureStreams();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("displays PR info in human-readable format", async () => {
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n")) // getCurrentBranch
      .mockReturnValueOnce(ok(JSON.stringify(MERGED_PR))); // getPrInfo

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "get-pr-info"]);

    expect(out.stdout).toContain("#42");
    expect(out.stdout).toContain("Add feature X");
    expect(out.stdout).toContain("MERGED");
    expect(out.stdout).toContain("https://github.com/org/repo/pull/42");
    expect(out.exitCode).toBeUndefined();
  });

  it("outputs valid JSON with --json flag including checks array", async () => {
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n"))
      .mockReturnValueOnce(ok(JSON.stringify(MERGED_PR)));

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "get-pr-info", "--json"]);

    const parsed = JSON.parse(out.stdout) as Record<string, unknown>;
    expect(parsed.number).toBe(42);
    expect(parsed.state).toBe("MERGED");
    expect(Array.isArray(parsed.checks)).toBe(true);
    expect(out.exitCode).toBeUndefined();
  });

  it("exits 0 with 'no PR found' message when gh finds no pull request", async () => {
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n"))
      .mockReturnValueOnce(fail("no pull requests found"));

    const { gitCommand } = await import("../../src/commands/git.js");
    await expect(gitCommand.parseAsync(["node", "git", "get-pr-info"])).rejects.toThrow("process.exit(0)");

    expect(out.stdout).toContain("No pull request found");
    expect(out.exitCode).toBe(0);
  });

  it("exits 1 with error when not inside a git repository", async () => {
    mockSpawnSync.mockReturnValueOnce(fail("fatal: not a git repository", 128));

    const { gitCommand } = await import("../../src/commands/git.js");
    await expect(gitCommand.parseAsync(["node", "git", "get-pr-info"])).rejects.toThrow("process.exit(1)");

    expect(out.stderr).toContain("Failed to determine current branch");
    expect(out.exitCode).toBe(1);
  });

  it("exits 1 when gh is not authenticated", async () => {
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n"))
      .mockReturnValueOnce(fail("To authenticate, please run: gh auth login"));

    const { gitCommand } = await import("../../src/commands/git.js");
    await expect(gitCommand.parseAsync(["node", "git", "get-pr-info"])).rejects.toThrow("process.exit(1)");

    expect(out.stderr).toContain("Error:");
    expect(out.exitCode).toBe(1);
  });
});

// ── get-pr-info: check summary lines ─────────────────────────────────────────

describe("git get-pr-info check summary lines", () => {
  let out: ReturnType<typeof captureStreams>;

  beforeEach(() => {
    mockSpawnSync.mockReset();
    out = captureStreams();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("shows 'Checks Running: false' and 'Check Errors: none' when all checks pass", async () => {
    const pr = {
      ...MERGED_PR,
      statusCheckRollup: [
        { name: "build", status: "COMPLETED", conclusion: "SUCCESS", description: "", detailsUrl: "" },
      ],
    };
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n"))
      .mockReturnValueOnce(ok(JSON.stringify(pr)));

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "get-pr-info"]);

    expect(out.stdout).toContain("Checks Running: false");
    expect(out.stdout).toContain("Check Errors:   none");
  });

  it("shows 'Checks Running: true' when any check is pending", async () => {
    const pr = {
      ...MERGED_PR,
      statusCheckRollup: [
        { name: "deploy", status: "IN_PROGRESS", conclusion: null, description: "", detailsUrl: "" },
      ],
    };
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n"))
      .mockReturnValueOnce(ok(JSON.stringify(pr)));

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "get-pr-info"]);

    expect(out.stdout).toContain("Checks Running: true");
  });

  it("shows 'Check Errors' with name and description for each failed check", async () => {
    const pr = {
      ...MERGED_PR,
      statusCheckRollup: [
        { name: "test", status: "COMPLETED", conclusion: "FAILURE", description: "3 tests failed", detailsUrl: "" },
        { name: "lint", status: "COMPLETED", conclusion: "FAILURE", description: "", detailsUrl: "" },
      ],
    };
    const [remote, api] = noEnrichment();
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n"))
      .mockReturnValueOnce(ok(JSON.stringify(pr)))
      .mockReturnValueOnce(remote)
      .mockReturnValueOnce(api);

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "get-pr-info"]);

    expect(out.stdout).toContain("Check Errors:   test: 3 tests failed; lint: no details available");
  });

  it("shows 'Checks Running: false' and 'Check Errors: none' when no checks", async () => {
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n"))
      .mockReturnValueOnce(ok(JSON.stringify({ ...MERGED_PR, statusCheckRollup: [] })));

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "get-pr-info"]);

    expect(out.stdout).toContain("Checks Running: false");
    expect(out.stdout).toContain("Check Errors:   none");
  });
});

// ── get-pr-info: checks rendering ────────────────────────────────────────────

describe("git get-pr-info checks rendering", () => {
  let out: ReturnType<typeof captureStreams>;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockSpawnSync.mockReset();
    out = captureStreams();
    fetchMock = vi.fn().mockRejectedValue(new Error("network"));
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
    vi.unstubAllGlobals();
  });

  it("shows 'Checks: none' when statusCheckRollup is empty", async () => {
    const pr = { ...MERGED_PR, statusCheckRollup: [] };
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n"))
      .mockReturnValueOnce(ok(JSON.stringify(pr)));

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "get-pr-info"]);

    expect(out.stdout).toContain("Checks: none");
  });

  it("shows ✓ for a passing check", async () => {
    const pr = {
      ...MERGED_PR,
      statusCheckRollup: [
        { name: "build", status: "COMPLETED", conclusion: "SUCCESS", description: "", detailsUrl: "" },
      ],
    };
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n"))
      .mockReturnValueOnce(ok(JSON.stringify(pr)));

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "get-pr-info"]);

    expect(out.stdout).toContain("✓ build");
    expect(out.stdout).not.toContain("Details:");
  });

  it("shows ✗ for a failed check and defers details to FailedChecks", async () => {
    const pr = {
      ...MERGED_PR,
      statusCheckRollup: [
        { name: "test", status: "COMPLETED", conclusion: "FAILURE", description: "3 tests failed", detailsUrl: "" },
      ],
    };
    const [remote, api] = noEnrichment();
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n"))
      .mockReturnValueOnce(ok(JSON.stringify(pr)))
      .mockReturnValueOnce(remote)
      .mockReturnValueOnce(api);

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "get-pr-info"]);

    expect(out.stdout).toContain("✗ test");
    expect(out.stdout).toContain("FailedChecks:");
    expect(out.stdout).toContain("Details: 3 tests failed");
  });

  it("shows '(no details available)' in FailedChecks when failed check has no description and no detailsUrl", async () => {
    const pr = {
      ...MERGED_PR,
      statusCheckRollup: [
        { name: "lint", status: "COMPLETED", conclusion: "FAILURE", description: "", detailsUrl: "" },
      ],
    };
    const [remote, api] = noEnrichment();
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n"))
      .mockReturnValueOnce(ok(JSON.stringify(pr)))
      .mockReturnValueOnce(remote)
      .mockReturnValueOnce(api);

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "get-pr-info"]);

    expect(out.stdout).toContain("✗ lint");
    expect(out.stdout).toContain("FailedChecks:");
    expect(out.stdout).toContain("(no details available)");
  });

  it("shows URL line in FailedChecks when failed check has no description but has a detailsUrl", async () => {
    const pr = {
      ...MERGED_PR,
      statusCheckRollup: [
        { name: "SonarCloud Code Analysis", status: "COMPLETED", conclusion: "FAILURE", description: "", detailsUrl: "https://sonarcloud.io" },
      ],
    };
    const [remote, api] = noEnrichment();
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n"))
      .mockReturnValueOnce(ok(JSON.stringify(pr)))
      .mockReturnValueOnce(remote)
      .mockReturnValueOnce(api);

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "get-pr-info"]);

    expect(out.stdout).toContain("✗ SonarCloud Code Analysis");
    expect(out.stdout).toContain("FailedChecks:");
    expect(out.stdout).toContain("URL:     https://sonarcloud.io");
  });

  it("shows ● for an in-progress check", async () => {
    const pr = {
      ...MERGED_PR,
      statusCheckRollup: [
        { name: "deploy", status: "IN_PROGRESS", conclusion: null, description: "", detailsUrl: "" },
      ],
    };
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n"))
      .mockReturnValueOnce(ok(JSON.stringify(pr)));

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "get-pr-info"]);

    expect(out.stdout).toContain("● deploy (pending)");
    expect(out.stdout).not.toContain("FailedChecks:");
  });

  it("JSON output contains checks array with correct fields", async () => {
    const pr = {
      ...MERGED_PR,
      statusCheckRollup: [
        { name: "build", status: "COMPLETED", conclusion: "SUCCESS", description: "", detailsUrl: "https://example.com" },
        { name: "test", status: "COMPLETED", conclusion: "FAILURE", description: "fail msg", detailsUrl: "https://example.com/2" },
      ],
    };
    const [remote, api] = noEnrichment();
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n"))
      .mockReturnValueOnce(ok(JSON.stringify(pr)))
      .mockReturnValueOnce(remote)
      .mockReturnValueOnce(api);

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "get-pr-info", "--json"]);

    const parsed = JSON.parse(out.stdout) as { checks: Array<{ name: string; conclusion: string; description: string }> };
    expect(parsed.checks).toHaveLength(2);
    expect(parsed.checks[0].name).toBe("build");
    expect(parsed.checks[0].conclusion).toBe("SUCCESS");
    expect(parsed.checks[1].name).toBe("test");
    expect(parsed.checks[1].description).toBe("fail msg");
  });

  it("enriches failed check title and URL from gh api check-runs output", async () => {
    const pr = {
      ...MERGED_PR,
      statusCheckRollup: [
        { name: "SonarCloud Code Analysis", status: "COMPLETED", conclusion: "FAILURE", description: "", detailsUrl: "https://sonarcloud.io" },
      ],
    };
    const enrichedLine = JSON.stringify({
      name: "SonarCloud Code Analysis",
      html_url: "https://github.com/org/repo/runs/99",
      details_url: "https://sonarcloud.io",
      output: {
        title: "Quality Gate failed",
        summary: "Some text [See analysis details](https://sonarcloud.io/dashboard?id=org_repo&pullRequest=5)\n",
      },
    });
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n"))
      .mockReturnValueOnce(ok(JSON.stringify(pr)))
      .mockReturnValueOnce(ok("https://github.com/org/repo.git\n"))
      .mockReturnValueOnce(ok(enrichedLine));

    fetchMock
      .mockResolvedValueOnce(fetchOk({ paging: { total: 7 } }))
      .mockResolvedValueOnce(fetchOk({
        projectStatus: {
          status: "ERROR",
          conditions: [],
        },
      }))
      .mockResolvedValueOnce(fetchOk({
        paging: { pageIndex: 1, pageSize: 100, total: 0 },
        issues: [],
        components: [],
        rules: [],
      }))
      .mockResolvedValueOnce(fetchOk({
        paging: { pageIndex: 1, pageSize: 100, total: 0 },
        hotspots: [],
        components: [],
      }));

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "get-pr-info"]);

    expect(out.stdout).toContain("✗ SonarCloud Code Analysis");
    expect(out.stdout).toContain("FailedChecks:");
    expect(out.stdout).toContain("Details: Quality Gate failed");
    expect(out.stdout).toContain("URL:     https://sonarcloud.io/dashboard?id=org_repo&pullRequest=5");
  });
});

// ── get-pr-info: --wait-finish-checks ─────────────────────────────────────────

describe("git get-pr-info --wait-finish-checks", () => {
  let out: ReturnType<typeof captureStreams>;

  beforeEach(() => {
    mockSpawnSync.mockReset();
    mockReadConfig.mockReset();
    mockReadRawConfig.mockReset();
    mockReadRawConfig.mockReturnValue({});
    out = captureStreams();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
    vi.useRealTimers();
  });

  it("renders normal get-pr-info output when all checks succeed immediately", async () => {
    const pr = {
      ...MERGED_PR,
      statusCheckRollup: [
        { name: "build", status: "COMPLETED", conclusion: "SUCCESS", description: "", detailsUrl: "" },
      ],
    };
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n"))
      .mockReturnValueOnce(ok(JSON.stringify(pr)));

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "get-pr-info", "--wait-finish-checks"]);

    expect(out.stdout).toContain("PR:    #42");
    expect(out.stdout).toContain("Checks Running: false");
    expect(out.stdout).toContain("✓ build");
    expect(out.exitCode).toBeUndefined();
  });

  it("renders normal get-pr-info output with FailedChecks when checks fail", async () => {
    const pr = {
      ...MERGED_PR,
      statusCheckRollup: [
        { name: "build", status: "COMPLETED", conclusion: "SUCCESS", description: "", detailsUrl: "" },
        { name: "sonar", status: "COMPLETED", conclusion: "FAILURE", description: "Quality Gate failed", detailsUrl: "https://sonarcloud.io/dashboard" },
      ],
    };
    const [remote, api] = noEnrichment();
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n"))
      .mockReturnValueOnce(ok(JSON.stringify(pr)))
      .mockReturnValueOnce(remote)
      .mockReturnValueOnce(api);

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "get-pr-info", "--wait-finish-checks"]);

    expect(out.stdout).toContain("✓ build");
    expect(out.stdout).toContain("✗ sonar");
    expect(out.stdout).toContain("FailedChecks:");
    expect(out.stdout).toContain("Quality Gate failed");
    expect(out.stdout).toContain("URL:     https://sonarcloud.io/dashboard");
    expect(out.exitCode).toBeUndefined();
  });

  it("polls until running checks complete then renders the normal output", async () => {
    const runningPr = {
      ...MERGED_PR,
      statusCheckRollup: [
        { name: "build", status: "IN_PROGRESS", conclusion: null, description: "", detailsUrl: "" },
      ],
    };
    const donePr = {
      ...MERGED_PR,
      statusCheckRollup: [
        { name: "build", status: "COMPLETED", conclusion: "SUCCESS", description: "", detailsUrl: "" },
      ],
    };
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n")) // getCurrentBranch
      .mockReturnValueOnce(ok(JSON.stringify(runningPr))) // first poll → still running
      .mockReturnValueOnce(ok(JSON.stringify(donePr)));  // second poll → done

    const { gitCommand } = await import("../../src/commands/git.js");
    const parsePromise = gitCommand.parseAsync(["node", "git", "get-pr-info", "--wait-finish-checks"]);
    // Attach handler before advancing timers to avoid unhandled rejection warning
    parsePromise.catch(() => {});

    await vi.advanceTimersByTimeAsync(10_000);
    await parsePromise;

    expect(out.stdout).toContain("Waiting for 1 check(s) to complete...");
    expect(out.stdout).toContain("PR:    #42");
    expect(out.stdout).toContain("✓ build");
    expect(out.exitCode).toBeUndefined();
  });

  it("outputs the normal PR json with --json flag after waiting", async () => {
    const pr = {
      ...MERGED_PR,
      statusCheckRollup: [
        { name: "build", status: "COMPLETED", conclusion: "SUCCESS", description: "", detailsUrl: "" },
      ],
    };
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n"))
      .mockReturnValueOnce(ok(JSON.stringify(pr)));

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "get-pr-info", "--wait-finish-checks", "--json"]);

    const parsed = JSON.parse(out.stdout) as { number: number; checks: Array<{ name: string }> };
    expect(parsed.number).toBe(42);
    expect(parsed.checks[0]?.name).toBe("build");
    expect(out.exitCode).toBeUndefined();
  });

  it("keeps the normal PR json shape with --json when checks fail", async () => {
    const pr = {
      ...MERGED_PR,
      statusCheckRollup: [
        { name: "build", status: "COMPLETED", conclusion: "SUCCESS", description: "", detailsUrl: "" },
        { name: "sonar", status: "COMPLETED", conclusion: "FAILURE", description: "Quality Gate failed", detailsUrl: "https://sonarcloud.io/dashboard" },
      ],
    };
    const [remote, api] = noEnrichment();
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n"))
      .mockReturnValueOnce(ok(JSON.stringify(pr)))
      .mockReturnValueOnce(remote)
      .mockReturnValueOnce(api);

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "get-pr-info", "--wait-finish-checks", "--json"]);

    const parsed = JSON.parse(out.stdout) as { number: number; checks: Array<{ name: string; conclusion: string }> };
    expect(parsed.number).toBe(42);
    expect(parsed.checks).toHaveLength(2);
    expect(parsed.checks[1]).toMatchObject({ name: "sonar", conclusion: "FAILURE" });
    expect(out.exitCode).toBeUndefined();
  });

  it("matches normal no-PR behavior when no PR exists", async () => {
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n"))
      .mockReturnValueOnce(fail("no pull requests found"));

    const { gitCommand } = await import("../../src/commands/git.js");
    await expect(gitCommand.parseAsync(["node", "git", "get-pr-info", "--wait-finish-checks"])).rejects.toThrow("process.exit(0)");

    expect(out.stdout).toContain("No pull request found");
    expect(out.exitCode).toBe(0);
  });
});

// ── finish-feature ────────────────────────────────────────────────────────────
//
// Sequence of spawnSync calls in the happy path:
//   1. git rev-parse --abbrev-ref HEAD       → getCurrentBranch
//   2. git status --porcelain                → hasUncommittedChanges
//   3. gh pr view <branch> --json ...        → getPrInfo
//   4. git ls-remote --exit-code --heads ... → isUpstreamGone
//   5. git fetch --prune                     → fetchPrune
//   6. git checkout develop                  → checkoutAndPull (checkout)
//   7. git pull                              → checkoutAndPull (pull)
//   8. git branch -d <branch>               → deleteLocalBranch

describe("git finish-feature command", () => {
  let out: ReturnType<typeof captureStreams>;

  beforeEach(() => {
    mockSpawnSync.mockReset();
    out = captureStreams();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("happy path: checks out develop, pulls, deletes merged branch", async () => {
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n")) // getCurrentBranch
      .mockReturnValueOnce(ok("")) // hasUncommittedChanges → clean
      .mockReturnValueOnce(ok(JSON.stringify(MERGED_PR))) // getPrInfo → MERGED
      .mockReturnValueOnce({ stdout: "", stderr: "", status: 2 }) // isUpstreamGone → gone
      .mockReturnValueOnce(ok("")) // fetchPrune
      .mockReturnValueOnce(ok("Switched to branch 'develop'\n")) // checkout
      .mockReturnValueOnce(ok("Already up to date.\n")) // pull
      .mockReturnValueOnce(ok("Deleted branch feature/my-branch.\n")); // deleteLocalBranch

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "finish-feature"]);

    expect(out.stdout).toContain("Fetching and pruning remote refs");
    expect(out.stdout).toContain("Checking out develop");
    expect(out.stdout).toContain("Deleting local branch: feature/my-branch");
    expect(out.stdout).toContain("Done");
    expect(out.exitCode).toBeUndefined();
  });

  it("exits 1 when run from the develop branch", async () => {
    mockSpawnSync.mockReturnValueOnce(ok("develop\n")); // getCurrentBranch → develop

    const { gitCommand } = await import("../../src/commands/git.js");
    await expect(gitCommand.parseAsync(["node", "git", "finish-feature"])).rejects.toThrow("process.exit(1)");

    expect(out.stderr).toContain("cannot be run from the develop branch");
    expect(out.exitCode).toBe(1);
  });

  it("exits 1 when there are uncommitted changes", async () => {
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n")) // getCurrentBranch
      .mockReturnValueOnce(ok(" M src/index.ts\n")); // hasUncommittedChanges → dirty

    const { gitCommand } = await import("../../src/commands/git.js");
    await expect(gitCommand.parseAsync(["node", "git", "finish-feature"])).rejects.toThrow("process.exit(1)");

    expect(out.stderr).toContain("uncommitted changes");
    expect(out.exitCode).toBe(1);
  });

  it("exits 1 when no pull request exists for the branch", async () => {
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n"))
      .mockReturnValueOnce(ok("")) // clean
      .mockReturnValueOnce(fail("no pull requests found")); // getPrInfo → null

    const { gitCommand } = await import("../../src/commands/git.js");
    await expect(gitCommand.parseAsync(["node", "git", "finish-feature"])).rejects.toThrow("process.exit(1)");

    expect(out.stderr).toContain("No pull request found");
    expect(out.exitCode).toBe(1);
  });

  it("exits 1 when the pull request is still open", async () => {
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n"))
      .mockReturnValueOnce(ok(""))
      .mockReturnValueOnce(ok(JSON.stringify(OPEN_PR))); // getPrInfo → OPEN

    const { gitCommand } = await import("../../src/commands/git.js");
    await expect(gitCommand.parseAsync(["node", "git", "finish-feature"])).rejects.toThrow("process.exit(1)");

    expect(out.stderr).toContain("still open");
    expect(out.stderr).toContain("#42");
    expect(out.exitCode).toBe(1);
  });

  it("exits 1 when the pull request was closed without merging", async () => {
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n"))
      .mockReturnValueOnce(ok(""))
      .mockReturnValueOnce(ok(JSON.stringify(CLOSED_PR))); // getPrInfo → CLOSED

    const { gitCommand } = await import("../../src/commands/git.js");
    await expect(gitCommand.parseAsync(["node", "git", "finish-feature"])).rejects.toThrow("process.exit(1)");

    expect(out.stderr).toContain("closed without merging");
    expect(out.exitCode).toBe(1);
  });

  it("exits 1 when the remote branch still exists", async () => {
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n"))
      .mockReturnValueOnce(ok(""))
      .mockReturnValueOnce(ok(JSON.stringify(MERGED_PR)))
      .mockReturnValueOnce(ok("abc123\trefs/heads/feature/my-branch\n")); // isUpstreamGone → false (still there)

    const { gitCommand } = await import("../../src/commands/git.js");
    await expect(gitCommand.parseAsync(["node", "git", "finish-feature"])).rejects.toThrow("process.exit(1)");

    expect(out.stderr).toContain("origin/feature/my-branch");
    expect(out.stderr).toContain("still exists");
    expect(out.exitCode).toBe(1);
  });

  it("exits 1 when checkout develop fails", async () => {
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n"))
      .mockReturnValueOnce(ok(""))
      .mockReturnValueOnce(ok(JSON.stringify(MERGED_PR)))
      .mockReturnValueOnce({ stdout: "", stderr: "", status: 2 }) // upstream gone
      .mockReturnValueOnce(ok("")) // fetchPrune
      .mockReturnValueOnce(fail("error: pathspec 'develop' did not match any file(s)")); // checkout fails

    const { gitCommand } = await import("../../src/commands/git.js");
    await expect(gitCommand.parseAsync(["node", "git", "finish-feature"])).rejects.toThrow("process.exit(1)");

    expect(out.stderr).toContain("Failed to checkout develop");
    expect(out.exitCode).toBe(1);
  });

  it("exits 1 when git pull fails after checkout", async () => {
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n"))
      .mockReturnValueOnce(ok(""))
      .mockReturnValueOnce(ok(JSON.stringify(MERGED_PR)))
      .mockReturnValueOnce({ stdout: "", stderr: "", status: 2 }) // upstream gone
      .mockReturnValueOnce(ok("")) // fetchPrune
      .mockReturnValueOnce(ok("Switched to branch 'develop'\n")) // checkout ok
      .mockReturnValueOnce(fail("error: could not read Username", 128)); // pull fails

    const { gitCommand } = await import("../../src/commands/git.js");
    await expect(gitCommand.parseAsync(["node", "git", "finish-feature"])).rejects.toThrow("process.exit(1)");

    expect(out.stderr).toContain("Failed to pull develop");
    expect(out.exitCode).toBe(1);
  });

  it("exits 1 when branch deletion fails", async () => {
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n"))
      .mockReturnValueOnce(ok(""))
      .mockReturnValueOnce(ok(JSON.stringify(MERGED_PR)))
      .mockReturnValueOnce({ stdout: "", stderr: "", status: 2 }) // upstream gone
      .mockReturnValueOnce(ok("")) // fetchPrune
      .mockReturnValueOnce(ok("Switched to branch 'develop'\n")) // checkout
      .mockReturnValueOnce(ok("Already up to date.\n")) // pull
      .mockReturnValueOnce(fail("error: branch not fully merged")); // delete fails

    const { gitCommand } = await import("../../src/commands/git.js");
    await expect(gitCommand.parseAsync(["node", "git", "finish-feature"])).rejects.toThrow("process.exit(1)");

    expect(out.stderr).toContain("Failed to delete branch feature/my-branch");
    expect(out.exitCode).toBe(1);
  });
});

// ── get-pr-comments ───────────────────────────────────────────────────────────
//
// Sequence of spawnSync calls:
//   1. git rev-parse --abbrev-ref HEAD   → getCurrentBranch
//   2. gh pr view <branch> --json number → getPrComments (PR number lookup)
//   3. git remote get-url origin         → parseOwnerRepo
//   4. gh api graphql ...                → getPrComments (review threads)

function gqlResponse(threads: Array<{ isResolved: boolean; author: string; body: string; path: string; line: number | null }>) {
  return ok(
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              nodes: threads.map((t) => ({
                isResolved: t.isResolved,
                isOutdated: false,
                comments: {
                  nodes: [{ author: { login: t.author }, body: t.body, path: t.path, line: t.line, createdAt: "2026-03-30T10:00:00Z" }],
                },
              })),
            },
          },
        },
      },
    }),
  );
}

describe("git get-pr-comments command", () => {
  let out: ReturnType<typeof captureStreams>;

  beforeEach(() => {
    mockSpawnSync.mockReset();
    mockReadConfig.mockReset();
    mockReadRawConfig.mockReset();
    mockReadRawConfig.mockReturnValue({});
    out = captureStreams();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("displays unresolved threads in human-readable format", async () => {
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n"))           // getCurrentBranch
      .mockReturnValueOnce(ok(JSON.stringify({ number: 42 })))  // gh pr view --json number
      .mockReturnValueOnce(ok("https://github.com/org/repo.git\n")) // parseOwnerRepo
      .mockReturnValueOnce(gqlResponse([
        { isResolved: false, author: "alice", body: "Fix this please", path: "src/foo.ts", line: 10 },
        { isResolved: true,  author: "bob",   body: "Already done",    path: "src/bar.ts", line: 5 },
      ]));

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "get-pr-comments"]);

    expect(out.stdout).toContain("[alice] on src/foo.ts:10");
    expect(out.stdout).toContain("Fix this please");
    expect(out.stdout).not.toContain("bob");
    expect(out.stdout).not.toContain("Already done");
    expect(out.exitCode).toBeUndefined();
  });

  it("shows '(file)' when line is null", async () => {
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n"))
      .mockReturnValueOnce(ok(JSON.stringify({ number: 42 })))
      .mockReturnValueOnce(ok("https://github.com/org/repo.git\n"))
      .mockReturnValueOnce(gqlResponse([
        { isResolved: false, author: "carol", body: "Add a license header", path: "src/index.ts", line: null },
      ]));

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "get-pr-comments"]);

    expect(out.stdout).toContain("[carol] on src/index.ts:(file)");
    expect(out.stdout).toContain("Add a license header");
    expect(out.exitCode).toBeUndefined();
  });

  it("prints 'No open comments.' when all threads are resolved", async () => {
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n"))
      .mockReturnValueOnce(ok(JSON.stringify({ number: 42 })))
      .mockReturnValueOnce(ok("https://github.com/org/repo.git\n"))
      .mockReturnValueOnce(gqlResponse([
        { isResolved: true, author: "alice", body: "Done", path: "src/foo.ts", line: 1 },
      ]));

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "get-pr-comments"]);

    expect(out.stdout).toBe("No open comments.\n");
    expect(out.exitCode).toBeUndefined();
  });

  it("outputs valid JSON array with --json flag", async () => {
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n"))
      .mockReturnValueOnce(ok(JSON.stringify({ number: 42 })))
      .mockReturnValueOnce(ok("https://github.com/org/repo.git\n"))
      .mockReturnValueOnce(gqlResponse([
        { isResolved: false, author: "alice", body: "Fix this", path: "src/foo.ts", line: 10 },
      ]));

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "get-pr-comments", "--json"]);

    const parsed = JSON.parse(out.stdout) as Array<{ author: string; body: string; path: string; line: number }>;
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].author).toBe("alice");
    expect(parsed[0].body).toBe("Fix this");
    expect(parsed[0].path).toBe("src/foo.ts");
    expect(parsed[0].line).toBe(10);
    expect(out.exitCode).toBeUndefined();
  });

  it("outputs [] with --json when no unresolved threads", async () => {
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n"))
      .mockReturnValueOnce(ok(JSON.stringify({ number: 42 })))
      .mockReturnValueOnce(ok("https://github.com/org/repo.git\n"))
      .mockReturnValueOnce(gqlResponse([]));

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "get-pr-comments", "--json"]);

    expect(out.stdout.trim()).toBe("[]");
    expect(out.exitCode).toBeUndefined();
  });

  it("exits 1 with error when no PR found for branch", async () => {
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n"))
      .mockReturnValueOnce(fail("no pull requests found"));

    const { gitCommand } = await import("../../src/commands/git.js");
    await expect(gitCommand.parseAsync(["node", "git", "get-pr-comments"])).rejects.toThrow("process.exit(1)");

    expect(out.stderr).toContain("No pull request found for branch: feature/my-branch");
    expect(out.exitCode).toBe(1);
  });

  it("exits 1 with error when not inside a git repository", async () => {
    mockSpawnSync.mockReturnValueOnce(fail("fatal: not a git repository", 128));

    const { gitCommand } = await import("../../src/commands/git.js");
    await expect(gitCommand.parseAsync(["node", "git", "get-pr-comments"])).rejects.toThrow("process.exit(1)");

    expect(out.stderr).toContain("Failed to determine current branch");
    expect(out.exitCode).toBe(1);
  });

  it("lists the unresolved Azure DevOps threads when remoteType is azdo", async () => {
    mockReadConfig.mockReturnValue({ remoteType: "azdo" });
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n"))
      .mockReturnValueOnce(ok("https://dev.azure.com/o/p/_git/r\n"));
    vi.doMock("../../src/config/azdoService.js", () => ({
      getPrComments: () => [
        { author: "Alice Rossi", body: "Rename this.", path: "/src/a.ts", line: 12, createdAt: "2026-09-30T10:00:00Z" },
      ],
    }));

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "get-pr-comments"]);

    vi.doUnmock("../../src/config/azdoService.js");

    expect(out.stdout).toContain("[Alice Rossi] on /src/a.ts:12");
    expect(out.stdout).toContain("Rename this.");
  });

  it("strips ANSI escape sequences from comment bodies before output", async () => {
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n"))
      .mockReturnValueOnce(ok(JSON.stringify({ number: 42 })))
      .mockReturnValueOnce(ok("https://github.com/org/repo.git\n"))
      .mockReturnValueOnce(gqlResponse([
        { isResolved: false, author: "attacker", body: "\x1b[31mRed text\x1b[0m normal", path: "src/foo.ts", line: 1 },
      ]));

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "get-pr-comments"]);

    expect(out.stdout).toContain("Red text normal");
    expect(out.stdout).not.toContain("\x1b[");
    expect(out.exitCode).toBeUndefined();
  });
});

// ── azdo dispatch ─────────────────────────────────────────────────────────────

describe("git get-pr-info: azdo dispatch", () => {
  let out: ReturnType<typeof captureStreams>;

  beforeEach(() => {
    mockSpawnSync.mockReset();
    mockReadConfig.mockReset();
    mockReadRawConfig.mockReset();
    mockReadRawConfig.mockReturnValue({});
    mockAssertAzdoReady.mockReset();
    out = captureStreams();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("calls azdo pr status when remoteType is azdo", async () => {
    mockReadConfig.mockReturnValue({ remoteType: "azdo" });
    const azdoPrOutput = {
      pullRequests: [
        { id: 7, title: "AzDO PR", status: "active", url: "https://dev.azure.com/o/p/_git/r/pullrequest/7" },
      ],
    };
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n")) // getCurrentBranch
      .mockReturnValueOnce(ok("https://dev.azure.com/o/p/_git/r\n")) // git remote get-url origin
      .mockReturnValueOnce(ok("feature/my-branch\n")) // getCurrentBranch: the argument is the checked-out branch
      .mockReturnValueOnce(ok(JSON.stringify(azdoPrOutput))); // azdo pr status --json

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "get-pr-info"]);

    expect(out.stdout).toContain("#7");
    expect(out.stdout).toContain("AzDO PR");
    expect(out.stdout).toContain("OPEN");
    const calls = mockSpawnSync.mock.calls as [string, string[]][];
    const azdoCall = calls.find(([cmd]) => cmd === "azdo");
    expect(azdoCall).toBeDefined();
    expect(azdoCall?.[1]).toEqual(["pr", "status", "--json", "--no-update-check"]);
    expect(out.exitCode).toBeUndefined();
  });

  it("enriches an azdo PR with SonarCloud data when a check points at SonarCloud", async () => {
    mockReadConfig.mockReturnValue({ remoteType: "azdo" });
    const sonarUrl = "https://sonarcloud.io/summary/new_code?id=my_project&pullRequest=7";
    const azdoPrOutput = {
      pullRequests: [
        {
          id: 7,
          title: "AzDO PR",
          status: "active",
          url: "https://dev.azure.com/o/p/_git/r/pullrequest/7",
          checks: [{ state: "succeeded", name: "sonarcloud/quality gate", description: "Gate passed", targetUrl: sonarUrl }],
        },
      ],
    };
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n")) // getCurrentBranch
      .mockReturnValueOnce(ok("https://dev.azure.com/o/p/_git/r\n")) // git remote get-url origin
      .mockReturnValueOnce(ok("feature/my-branch\n")) // getCurrentBranch: the argument is the checked-out branch
      .mockReturnValueOnce(ok(JSON.stringify(azdoPrOutput))); // azdo pr status --json
    const fetchMock = vi.fn().mockResolvedValueOnce(fetchOk({ paging: { total: 4 } }));
    vi.stubGlobal("fetch", fetchMock);

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "get-pr-info"]);
    vi.unstubAllGlobals();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(out.stdout).toContain(`Sonar: ${sonarUrl}`);
    expect(out.stdout).toContain("Sonar New Issues: 4");
  });

  it("getPrInfo(branch) looks up another branch with azdo pr list and lists its pipeline runs as checks", async () => {
    mockReadConfig.mockReturnValue({ remoteType: "azdo" });
    const listOutput = {
      pullRequests: [
        { id: 7, title: "Other PR", status: "active", url: "https://dev.azure.com/o/p/_git/r/pullrequest/7" },
      ],
    };
    const runs = [{ id: 900, name: "20260930.2", state: "completed", result: "failed" }];
    mockSpawnSync
      .mockReturnValueOnce(ok("https://dev.azure.com/o/p/_git/r\n")) // git remote get-url origin
      .mockReturnValueOnce(ok("feature/my-branch\n")) // getCurrentBranch
      .mockReturnValueOnce(ok(JSON.stringify(listOutput))) // azdo pr list
      .mockReturnValueOnce(ok(JSON.stringify(runs))); // azdo pipeline get-runs

    const { getPrInfo } = await import("../../src/git/gitService.js");
    const pr = await getPrInfo("feature/other");

    const azdoCalls = (mockSpawnSync.mock.calls as [string, string[]][]).filter(([cmd]) => cmd === "azdo");
    expect(azdoCalls[0]?.[1]).toContain("--branch");
    expect(pr?.checks).toEqual([
      { name: "Build 20260930.2", status: "COMPLETED", conclusion: "FAILURE", description: "", detailsUrl: "" },
    ]);
  });

  it("maps azdo completed status to MERGED for finish-feature", async () => {
    mockReadConfig.mockReturnValue({ remoteType: "azdo" });
    const azdoMergedOutput = {
      pullRequests: [
        { id: 9, title: "Done", status: "completed", url: "https://dev.azure.com/o/p/_git/r/pullrequest/9" },
      ],
    };
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n")) // getCurrentBranch
      .mockReturnValueOnce(ok("")) // hasUncommittedChanges → clean
      .mockReturnValueOnce(ok("git@ssh.dev.azure.com:v3/o/p/r\n")) // git remote get-url origin
      .mockReturnValueOnce(ok("feature/my-branch\n")) // getCurrentBranch: the argument is the checked-out branch
      .mockReturnValueOnce(ok(JSON.stringify(azdoMergedOutput))) // azdo pr status → MERGED
      .mockReturnValueOnce({ stdout: "", stderr: "", status: 2 }) // isUpstreamGone → gone
      .mockReturnValueOnce(ok("")) // fetchPrune
      .mockReturnValueOnce(ok("Switched to branch 'develop'\n")) // checkout
      .mockReturnValueOnce(ok("Already up to date.\n")) // pull
      .mockReturnValueOnce(ok("")); // deleteLocalBranch

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "finish-feature"]);

    expect(out.stdout).toContain("Done");
    expect(out.exitCode).toBeUndefined();
  });

  it("stops before any azdo call when the prerequisites fail", async () => {
    mockReadConfig.mockReturnValue({ remoteType: "azdo" });
    mockAssertAzdoReady.mockImplementation(() => {
      throw new Error("azdo-cli 0.5.0 is too old; 0.20.0 or newer is required.");
    });
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n")) // getCurrentBranch
      .mockReturnValueOnce(ok("https://dev.azure.com/o/p/_git/r\n")); // git remote get-url origin

    const { gitCommand } = await import("../../src/commands/git.js");
    await expect(gitCommand.parseAsync(["node", "git", "get-pr-info"])).rejects.toThrow("process.exit(1)");

    expect(out.stderr).toContain("too old");
    expect(out.exitCode).toBe(1);
    const calls = mockSpawnSync.mock.calls as [string, string[]][];
    expect(calls.some(([cmd]) => cmd === "azdo")).toBe(false);
  });

  it("rejects an azdo remoteType whose origin is a GitHub URL", async () => {
    mockReadConfig.mockReturnValue({ remoteType: "azdo" });
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n")) // getCurrentBranch
      .mockReturnValueOnce(ok("git@github.com:o/r.git\n")); // git remote get-url origin

    const { gitCommand } = await import("../../src/commands/git.js");
    await expect(gitCommand.parseAsync(["node", "git", "get-pr-info"])).rejects.toThrow("process.exit(1)");

    expect(out.stderr).toContain("origin` is a GitHub URL");
    expect(out.exitCode).toBe(1);
  });
});

// ── publish-release CLI preconditions ─────────────────────────────────────────

/**
 * `publish-release` now runs several read-only probes before it mutates
 * anything, so the stub dispatches on argv rather than on call order — a
 * `mockReturnValueOnce` chain breaks the moment a probe is added or reordered.
 */
type GitResult = { stdout: string; stderr: string; status: number };

function classifyGitCall(args: string[]): string {
  const [a0, a1] = args;
  if (a0 === "rev-parse" && a1 === "--abbrev-ref") return "current-branch";
  if (a0 === "rev-parse" && args.at(-1)?.startsWith("refs/heads/release/")) return "local-release";
  if (a0 === "rev-parse" && args.at(-1)?.startsWith("refs/remotes/origin/release/")) return "local-release";
  if (a0 === "show") return "show";
  if (a0 === "rev-parse" && a1 === "--verify") return "local-trunk";
  if (a0 === "status") return "status";
  if (a0 === "symbolic-ref") return "origin-head";
  if (a0 === "ls-remote" && a1 === "--symref") return "symref";
  if (a0 === "ls-remote" && args.at(-1) === "refs/heads/develop") return "develop-probe";
  if (a0 === "ls-remote" && args.at(-1)?.startsWith("refs/heads/release/")) return "release-probe";
  if (a0 === "ls-remote") return "probe";
  if (a0 === "fetch") return "fetch";
  if (a0 === "describe") return "describe";
  if (a0 === "tag" && a1 === "-l") return "tag-list";
  if (a0 === "rev-list") return "behind";
  return "other";
}

/** Happy path: on develop, clean, trunk is master, one 1.2.0 tag, no local trunk. */
function publishDefaults(): Record<string, GitResult> {
  return {
    "current-branch": ok("develop\n"),
    status: ok(""),
    "origin-head": ok("refs/remotes/origin/master\n"),
    symref: ok("ref: refs/heads/master\tHEAD\n"),
    probe: ok("abc\trefs/heads/master\n"),
    "develop-probe": ok("abc\trefs/heads/develop\n"),
    "release-probe": fail("", 2),
    "local-release": fail("", 1),
    show: fail("", 128),
    fetch: ok(""),
    describe: ok("1.2.0\n"),
    "tag-list": ok(""),
    "local-trunk": fail("", 1),
    behind: ok("0\n"),
    other: ok(""),
  };
}

function publishDefaultsForTest(): Record<string, GitResult> {
  return publishDefaults();
}

function stubPublish(overrides: Record<string, GitResult> = {}): void {
  const table = { ...publishDefaults(), ...overrides };
  mockSpawnSync.mockImplementation((_cmd?: string, args?: string[]) =>
    args === undefined ? ok("") : table[classifyGitCall(args)],
  );
}

function executedGitArgs(): string[][] {
  return (mockSpawnSync.mock.calls as [string, string[] | undefined][])
    .map(([, args]) => args)
    .filter((args): args is string[] => args !== undefined);
}

describe("git publish-release command: preconditions", () => {
  let out: ReturnType<typeof captureStreams>;

  beforeEach(() => {
    mockSpawnSync.mockReset();
    mockReadConfig.mockReset();
    mockReadRawConfig.mockReset();
    mockReadRawConfig.mockReturnValue({});
    mockReadConfig.mockReturnValue({});
    mockReadChangelog.mockReset();
    mockReadChangelog.mockReturnValue(null);
    out = captureStreams();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("exits 1 with error when not on develop branch", async () => {
    stubPublish({ "current-branch": ok("feature/some-branch\n") });

    const { gitCommand } = await import("../../src/commands/git.js");
    await expect(
      gitCommand.parseAsync(["node", "git", "publish-release", "1.3.0"]),
    ).rejects.toThrow("process.exit(1)");

    expect(out.stderr).toContain("develop");
    expect(out.exitCode).toBe(1);
  });

  it("exits 1 with error when working tree is dirty", async () => {
    stubPublish({ status: ok("M src/foo.ts\n") });

    const { gitCommand } = await import("../../src/commands/git.js");
    await expect(
      gitCommand.parseAsync(["node", "git", "publish-release", "1.3.0"]),
    ).rejects.toThrow("process.exit(1)");

    expect(out.stderr).toContain("uncommitted changes");
    expect(out.exitCode).toBe(1);
  });

  it("exits 1 with error when version is not valid semver", async () => {
    stubPublish();

    const { gitCommand } = await import("../../src/commands/git.js");
    await expect(
      gitCommand.parseAsync(["node", "git", "publish-release", "not-a-version"]),
    ).rejects.toThrow("process.exit(1)");

    expect(out.stderr).toContain("not valid semver");
    expect(out.exitCode).toBe(1);
  });

  it("exits 1 with error when tag already exists", async () => {
    stubPublish({ "tag-list": ok("1.3.0\n") });

    const { gitCommand } = await import("../../src/commands/git.js");
    await expect(
      gitCommand.parseAsync(["node", "git", "publish-release", "1.3.0"]),
    ).rejects.toThrow("process.exit(1)");

    expect(out.stderr).toContain("already exists");
    expect(out.exitCode).toBe(1);
  });

  it("exits 1 naming the trunk ref when it carries no semver tag", async () => {
    stubPublish({ describe: fail("fatal: No names found", 128) });

    const { gitCommand } = await import("../../src/commands/git.js");
    await expect(
      gitCommand.parseAsync(["node", "git", "publish-release"]),
    ).rejects.toThrow("process.exit(1)");

    expect(out.stderr).toContain("No semver tag found on origin/master");
    expect(out.exitCode).toBe(1);
  });

  it("exits 1 listing every candidate when the trunk cannot be resolved", async () => {
    stubPublish({
      "origin-head": fail("", 1),
      symref: ok(""),
      probe: fail("", 2),
    });

    const { gitCommand } = await import("../../src/commands/git.js");
    await expect(
      gitCommand.parseAsync(["node", "git", "publish-release", "1.3.0"]),
    ).rejects.toThrow("process.exit(1)");

    expect(out.stderr).toContain("Could not determine the trunk branch");
    expect(out.stderr).toContain("origin/main");
    expect(out.stderr).toContain("origin/master");
    expect(out.stderr).toContain("automata config set git-trunk-branch");
    expect(out.exitCode).toBe(1);
    // Nothing was fetched, so the repository is untouched.
    expect(executedGitArgs().map((args) => args[0])).not.toContain("fetch");
  });

  it("exits 1 when the fetch fails, before inferring a version", async () => {
    stubPublish({ fetch: fail("fatal: could not read from remote repository", 128) });

    const { gitCommand } = await import("../../src/commands/git.js");
    await expect(
      gitCommand.parseAsync(["node", "git", "publish-release"]),
    ).rejects.toThrow("process.exit(1)");

    expect(out.stderr).toContain("Failed to fetch master and tags from origin");
    expect(out.stderr).toContain("could not read from remote repository");
    expect(out.exitCode).toBe(1);
    expect(executedGitArgs().map((args) => args[0])).not.toContain("describe");
  });

  it("exits 1 rather than fast-forwarding a local trunk that is behind", async () => {
    stubPublish({ "local-trunk": ok("0f0dba2\n"), behind: ok("2\n") });

    const { gitCommand } = await import("../../src/commands/git.js");
    await expect(
      gitCommand.parseAsync(["node", "git", "publish-release", "1.3.0"]),
    ).rejects.toThrow("process.exit(1)");

    expect(out.stderr).toContain("'master' is 2 commit(s) behind origin/master");
    expect(out.exitCode).toBe(1);
    const verbs = executedGitArgs().map((args) => args[0]);
    expect(verbs).not.toContain("merge");
    expect(verbs).not.toContain("checkout");
    expect(verbs).not.toContain("push");
  });

  it("uses the configured trunk branch and skips detection", async () => {
    mockReadRawConfig.mockReturnValue({ git: { trunkBranch: "trunk" } });
    stubPublish();

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "publish-release", "1.3.0", "--dry-run"]);

    expect(out.stdout).toContain("Trunk branch: trunk (configured as git.trunkBranch)");
    const verbs = executedGitArgs().map((args) => args[0]);
    expect(verbs).not.toContain("symbolic-ref");
    // The only remote queries left are the flow probe and the release-branch probe.
    const lsRemote = executedGitArgs().filter((args) => args[0] === "ls-remote");
    expect(lsRemote).toEqual([
      ["ls-remote", "--exit-code", "origin", "refs/heads/develop"],
      ["ls-remote", "--exit-code", "origin", "refs/heads/release/1.3.0"],
    ]);
    expect(out.stdout).toContain("git push origin develop trunk 1.3.0");
    expect(out.exitCode).toBeUndefined();
  });

  it("infers the version from origin/<trunk> in a develop-only clone, mutating nothing", async () => {
    // origin/HEAD is absent, exactly as in a --single-branch clone; the remote
    // advertises main as its HEAD.
    stubPublish({
      "origin-head": fail("", 1),
      symref: ok("ref: refs/heads/main\tHEAD\n"),
      describe: ok("0.7.0\n"),
    });

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "publish-release", "--dry-run"]);

    expect(out.stdout).toContain("Trunk branch: main (from the remote's advertised HEAD)");
    expect(out.stdout).toContain("Auto-detected version: 0.7.0 → 0.8.0");
    expect(out.stdout).toContain("[dry-run] git checkout -b main origin/main");
    expect(out.stdout).toContain("[dry-run] git push origin develop main 0.8.0");

    const describeArgs = executedGitArgs().find((args) => args[0] === "describe");
    expect(describeArgs?.at(-1)).toBe("origin/main");
    // The fetch runs even in a dry run; nothing else that writes does. Asserted
    // against the exact commands of the transcript above, because `git tag -l`
    // is a read and only `git tag <version>` is a write.
    const executed = executedGitArgs().map((args) => args.join(" "));
    expect(executed.map((c) => c.split(" ")[0])).toContain("fetch");
    for (const mutation of [
      "checkout -b release/0.8.0",
      "checkout -b main origin/main",
      "merge --no-ff release/0.8.0",
      "tag 0.8.0",
      "checkout develop",
      "branch -d release/0.8.0",
      "push origin develop main 0.8.0",
    ]) {
      expect(executed).not.toContain(mutation);
    }
    expect(out.exitCode).toBeUndefined();
  });

  // Tag 0.8.0 was pushed with its entry still under `## [Unreleased]`, which
  // failed `changelog.test.ts` on every branch and, because CI's `build` gates
  // `publish`, meant the release never shipped. The refusal has to land before
  // the tag exists, so these assert on what was executed, not just the exit.
  it("refuses to release a version CHANGELOG.md does not document, before touching any ref", async () => {
    stubPublish();
    mockReadChangelog.mockReturnValue("# Changelog\n\n## [Unreleased]\n\n## [1.2.0] - 2026-09-01\n");

    const { gitCommand } = await import("../../src/commands/git.js");
    await expect(
      gitCommand.parseAsync(["node", "git", "publish-release", "1.3.0"]),
    ).rejects.toThrow("process.exit(1)");

    expect(out.stderr).toContain("## [1.3.0] - YYYY-MM-DD");
    expect(out.exitCode).toBe(1);
    const verbs = executedGitArgs().map((args) => args[0]);
    expect(verbs).not.toContain("checkout");
    expect(verbs).not.toContain("merge");
    expect(verbs).not.toContain("push");
    // `git tag -l` is a read; `git tag <version>` is the write.
    expect(executedGitArgs().filter((args) => args[0] === "tag" && args[1] === "1.3.0")).toEqual([]);
  });

  it("proceeds when CHANGELOG.md documents the version", async () => {
    stubPublish();
    mockReadChangelog.mockReturnValue("# Changelog\n\n## [Unreleased]\n\n## [1.3.0] - 2026-09-21\n");

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "publish-release", "1.3.0", "--dry-run"]);

    expect(out.stdout).toContain("git push origin develop master 1.3.0");
    expect(out.exitCode).toBeUndefined();
  });

  it("refuses under --dry-run too, so the rehearsal is faithful", async () => {
    stubPublish();
    mockReadChangelog.mockReturnValue("# Changelog\n\n## [Unreleased]\n");

    const { gitCommand } = await import("../../src/commands/git.js");
    await expect(
      gitCommand.parseAsync(["node", "git", "publish-release", "1.3.0", "--dry-run"]),
    ).rejects.toThrow("process.exit(1)");

    expect(out.stderr).toContain("CHANGELOG.md has no section for 1.3.0");
    expect(out.exitCode).toBe(1);
  });
});

// ── publish-release: release flow ─────────────────────────────────────────────

describe("git publish-release command: release flow", () => {
  let out: ReturnType<typeof captureStreams>;

  /** A trunk-only repository: origin has no develop, and the operator is on master. */
  function stubTrunkOnly(overrides: Record<string, GitResult> = {}): void {
    stubPublish({
      "develop-probe": fail("", 2),
      "current-branch": ok("master\n"),
      "local-trunk": ok("0f0dba2\n"),
      ...overrides,
    });
  }

  const TRUNK_MUTATIONS = [
    "commit --allow-empty -m chore(release): 1.3.0",
    "tag 1.3.0",
    "push --atomic origin master 1.3.0",
  ];

  beforeEach(() => {
    mockSpawnSync.mockReset();
    mockReadConfig.mockReset();
    mockReadRawConfig.mockReset();
    mockReadRawConfig.mockReturnValue({});
    mockReadConfig.mockReturnValue({});
    mockReadChangelog.mockReset();
    mockReadChangelog.mockReturnValue(null);
    out = captureStreams();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("reports the detected gitflow flow in a repository with origin/develop", async () => {
    stubPublish();

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "publish-release", "1.3.0", "--dry-run"]);

    expect(out.stdout).toContain("Release flow: gitflow (detected: origin/develop exists)");
    expect(out.stdout).toContain("[dry-run] git push origin develop master 1.3.0");
    expect(out.exitCode).toBeUndefined();
  });

  it("detects the trunk flow without origin/develop and dry-runs its three commands, executing none", async () => {
    stubTrunkOnly();

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "publish-release", "--dry-run"]);

    expect(out.stdout).toContain("Release flow: trunk (detected: origin/develop does not exist)");
    expect(out.stdout).toContain("Auto-detected version: 1.2.0 → 1.3.0");
    expect(out.stdout).toContain(
      '[dry-run] git commit --allow-empty -m "chore(release): 1.3.0"\n' +
        "[dry-run] git tag 1.3.0\n" +
        "[dry-run] git push --atomic origin master 1.3.0\n",
    );
    expect(out.stdout).not.toContain("release/");
    const executed = executedGitArgs().map((args) => args.join(" "));
    for (const mutation of TRUNK_MUTATIONS) {
      expect(executed).not.toContain(mutation);
    }
    expect(out.exitCode).toBeUndefined();
  });

  it("commits, tags and pushes branch and tag atomically on a real trunk release", async () => {
    stubTrunkOnly();

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "publish-release", "1.3.0"]);

    const executed = executedGitArgs().map((args) => args.join(" "));
    const mutations = executed.filter((c) => TRUNK_MUTATIONS.includes(c));
    expect(mutations).toEqual(TRUNK_MUTATIONS);
    // The fetch and every precondition land before the first write.
    expect(executed.indexOf(TRUNK_MUTATIONS[0])).toBeGreaterThan(executed.findIndex((c) => c.startsWith("fetch")));
    expect(executed.some((c) => c.startsWith("checkout") || c.startsWith("merge"))).toBe(false);
    expect(out.stdout).toContain("Release 1.3.0 published successfully.");
    expect(out.exitCode).toBeUndefined();
  });

  it("refuses the trunk flow from any branch but the trunk, before writing anything", async () => {
    stubTrunkOnly({ "current-branch": ok("feature/x\n") });

    const { gitCommand } = await import("../../src/commands/git.js");
    await expect(
      gitCommand.parseAsync(["node", "git", "publish-release", "1.3.0"]),
    ).rejects.toThrow("process.exit(1)");

    expect(out.stderr).toContain("must be run from the 'master' branch (currently on 'feature/x')");
    expect(out.exitCode).toBe(1);
    const executed = executedGitArgs().map((args) => args.join(" "));
    for (const mutation of TRUNK_MUTATIONS) {
      expect(executed).not.toContain(mutation);
    }
  });

  it("refuses a trunk that is behind origin, before committing", async () => {
    stubTrunkOnly({ behind: ok("1\n") });

    const { gitCommand } = await import("../../src/commands/git.js");
    await expect(
      gitCommand.parseAsync(["node", "git", "publish-release", "1.3.0"]),
    ).rejects.toThrow("process.exit(1)");

    expect(out.stderr).toContain("'master' is 1 commit(s) behind origin/master");
    expect(executedGitArgs().map((args) => args[0])).not.toContain("commit");
  });

  it("uses a configured flow and does not probe origin/develop", async () => {
    mockReadRawConfig.mockReturnValue({ git: { releaseFlow: "trunk" } });
    // origin/develop exists, which detection would read as gitflow.
    stubPublish({ "current-branch": ok("master\n"), "local-trunk": ok("0f0dba2\n") });

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "publish-release", "1.3.0", "--dry-run"]);

    expect(out.stdout).toContain("Release flow: trunk (configured as git.releaseFlow)");
    expect(executedGitArgs().filter((args) => args[0] === "ls-remote" && args.at(-1) === "develop")).toEqual([]);
    expect(out.exitCode).toBeUndefined();
  });

  it("refuses an invalid configured flow", async () => {
    mockReadRawConfig.mockReturnValue({ git: { releaseFlow: "trunk-based" } });
    stubPublish();

    const { gitCommand } = await import("../../src/commands/git.js");
    await expect(
      gitCommand.parseAsync(["node", "git", "publish-release", "1.3.0"]),
    ).rejects.toThrow("process.exit(1)");

    expect(out.stderr).toContain('Invalid git.releaseFlow "trunk-based"');
    expect(executedGitArgs().map((args) => args[0])).not.toContain("fetch");
  });

  it("refuses when origin/develop cannot be probed, rather than guessing a flow", async () => {
    stubTrunkOnly({ "develop-probe": fail("fatal: could not read from remote repository", 128) });

    const { gitCommand } = await import("../../src/commands/git.js");
    await expect(
      gitCommand.parseAsync(["node", "git", "publish-release", "1.3.0"]),
    ).rejects.toThrow("process.exit(1)");

    expect(out.stderr).toContain("Could not check whether origin has a 'develop' branch");
    expect(out.stderr).toContain("could not read from remote repository");
    expect(executedGitArgs().map((args) => args[0])).not.toContain("fetch");
  });
});

// ── get-pr-info: SonarCloud detection ────────────────────────────────────────

describe("git get-pr-info SonarCloud fields", () => {
  let out: ReturnType<typeof captureStreams>;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockSpawnSync.mockReset();
    mockReadConfig.mockReset();
    mockReadRawConfig.mockReset();
    mockReadRawConfig.mockReturnValue({});
    out = captureStreams();
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
    vi.unstubAllGlobals();
  });

  it("shows sonarcloudUrl and new-issue count when a SonarCloud check is present", async () => {
    const sonarUrl = "https://sonarcloud.io/summary/new_code?id=my_project&pullRequest=42";
    const pr = {
      ...MERGED_PR,
      statusCheckRollup: [
        { name: "SonarCloud Code Analysis", status: "COMPLETED", conclusion: "SUCCESS", description: "", detailsUrl: sonarUrl },
      ],
    };
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n"))
      .mockReturnValueOnce(ok(JSON.stringify(pr)));

    fetchMock.mockResolvedValueOnce(fetchOk({ paging: { total: 3 } }));

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "get-pr-info"]);

    expect(out.stdout).toContain("Sonar:");
    expect(out.stdout).toContain(sonarUrl);
    expect(out.stdout).toContain("Sonar New Issues: 3");
  });

  it("normalizes the Sonar URL to the current PR when GitHub only reports a generic SonarCloud URL", async () => {
    const pr = {
      ...MERGED_PR,
      statusCheckRollup: [
        { name: "SonarCloud Code Analysis", status: "COMPLETED", conclusion: "SUCCESS", description: "", detailsUrl: "https://sonarcloud.io" },
      ],
    };
    const enrichedLine = JSON.stringify({
      name: "SonarCloud Code Analysis",
      html_url: "https://github.com/org/repo/runs/99",
      details_url: "https://sonarcloud.io",
      output: {
        title: "Quality Gate passed",
        summary: "Some text [See analysis details](https://sonarcloud.io/dashboard?id=org_repo)\n",
      },
    });
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n"))
      .mockReturnValueOnce(ok(JSON.stringify(pr)))
      .mockReturnValueOnce(ok("https://github.com/org/repo.git\n"))
      .mockReturnValueOnce(ok(enrichedLine));

    fetchMock.mockResolvedValueOnce(fetchOk({ paging: { total: 3 } }));

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "get-pr-info"]);

    expect(out.stdout).toContain("Sonar: https://sonarcloud.io/summary/new_code?id=org_repo&pullRequest=42");
    expect(out.stdout).toContain("Sonar New Issues: 3");
  });

  it("shows 'unavailable' for new-issue count when SonarCloud API fails", async () => {
    const sonarUrl = "https://sonarcloud.io/summary/new_code?id=my_project&pullRequest=42";
    const pr = {
      ...MERGED_PR,
      statusCheckRollup: [
        { name: "SonarCloud Code Analysis", status: "COMPLETED", conclusion: "SUCCESS", description: "", detailsUrl: sonarUrl },
      ],
    };
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n"))
      .mockReturnValueOnce(ok(JSON.stringify(pr)));

    fetchMock.mockRejectedValueOnce(new Error("Network error"));

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "get-pr-info"]);

    expect(out.stdout).toContain("Sonar:");
    expect(out.stdout).toContain("Sonar New Issues: unavailable");
  });

  it("shows a note when the SonarCloud new-issue count is unavailable because the project is private", async () => {
    const sonarUrl = "https://sonarcloud.io/summary/new_code?id=my_project&pullRequest=42";
    const pr = {
      ...MERGED_PR,
      statusCheckRollup: [
        { name: "SonarCloud Code Analysis", status: "COMPLETED", conclusion: "SUCCESS", description: "", detailsUrl: sonarUrl },
      ],
    };
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n"))
      .mockReturnValueOnce(ok(JSON.stringify(pr)));

    fetchMock.mockResolvedValueOnce(fetchError(401));

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "get-pr-info"]);

    expect(out.stdout).toContain("Sonar New Issues: unavailable");
    expect(out.stdout).toContain("Sonar Note: SonarCloud project is private.");
  });

  it("does not show SonarCloud fields when no SonarCloud check is present", async () => {
    const pr = {
      ...MERGED_PR,
      statusCheckRollup: [
        { name: "build", status: "COMPLETED", conclusion: "SUCCESS", description: "", detailsUrl: "https://ci.example.com" },
      ],
    };
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n"))
      .mockReturnValueOnce(ok(JSON.stringify(pr)));

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "get-pr-info"]);

    expect(out.stdout).not.toContain("Sonar:");
    expect(out.stdout).not.toContain("Sonar New Issues:");
  });

  it("JSON output includes sonarcloudUrl and sonarNewIssues when SonarCloud check is present", async () => {
    const sonarUrl = "https://sonarcloud.io/summary/new_code?id=my_project&pullRequest=42";
    const pr = {
      ...MERGED_PR,
      statusCheckRollup: [
        { name: "SonarCloud Code Analysis", status: "COMPLETED", conclusion: "SUCCESS", description: "", detailsUrl: sonarUrl },
      ],
    };
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n"))
      .mockReturnValueOnce(ok(JSON.stringify(pr)));

    fetchMock.mockResolvedValueOnce(fetchOk({ paging: { total: 5 } }));

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "get-pr-info", "--json"]);

    const parsed = JSON.parse(out.stdout) as { sonarcloudUrl?: string; sonarNewIssues?: number };
    expect(parsed.sonarcloudUrl).toBe(sonarUrl);
    expect(parsed.sonarNewIssues).toBe(5);
  });

  it("JSON output normalizes sonarcloudUrl to the current PR when GitHub reports a generic SonarCloud URL", async () => {
    const pr = {
      ...MERGED_PR,
      statusCheckRollup: [
        { name: "SonarCloud Code Analysis", status: "COMPLETED", conclusion: "SUCCESS", description: "", detailsUrl: "https://sonarcloud.io" },
      ],
    };
    const enrichedLine = JSON.stringify({
      name: "SonarCloud Code Analysis",
      html_url: "https://github.com/org/repo/runs/99",
      details_url: "https://sonarcloud.io",
      output: {
        title: "Quality Gate passed",
        summary: "Some text [See analysis details](https://sonarcloud.io/dashboard?id=org_repo)\n",
      },
    });
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n"))
      .mockReturnValueOnce(ok(JSON.stringify(pr)))
      .mockReturnValueOnce(ok("https://github.com/org/repo.git\n"))
      .mockReturnValueOnce(ok(enrichedLine));

    fetchMock.mockResolvedValueOnce(fetchOk({ paging: { total: 5 } }));

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "get-pr-info", "--json"]);

    const parsed = JSON.parse(out.stdout) as { sonarcloudUrl?: string; sonarNewIssues?: number };
    expect(parsed.sonarcloudUrl).toBe("https://sonarcloud.io/summary/new_code?id=org_repo&pullRequest=42");
    expect(parsed.sonarNewIssues).toBe(5);
  });

  it("JSON output includes sonarNewIssuesNote when the SonarCloud new-issue count is unavailable", async () => {
    const sonarUrl = "https://sonarcloud.io/summary/new_code?id=my_project&pullRequest=42";
    const pr = {
      ...MERGED_PR,
      statusCheckRollup: [
        { name: "SonarCloud Code Analysis", status: "COMPLETED", conclusion: "SUCCESS", description: "", detailsUrl: sonarUrl },
      ],
    };
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n"))
      .mockReturnValueOnce(ok(JSON.stringify(pr)));

    fetchMock.mockResolvedValueOnce(fetchError(401));

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "get-pr-info", "--json"]);

    const parsed = JSON.parse(out.stdout) as {
      sonarNewIssues: number | null;
      sonarNewIssuesNote?: string;
    };
    expect(parsed.sonarNewIssues).toBeNull();
    expect(parsed.sonarNewIssuesNote).toContain("authenticated browser");
  });

  it("shows gate violations and issue details for a failing public SonarCloud check", async () => {
    const sonarUrl = "https://sonarcloud.io/summary/new_code?id=my_project&pullRequest=42";
    const pr = {
      ...MERGED_PR,
      statusCheckRollup: [
        {
          name: "SonarCloud Code Analysis",
          status: "COMPLETED",
          conclusion: "FAILURE",
          description: "Quality Gate failed",
          detailsUrl: sonarUrl,
        },
      ],
    };
    const [remote, api] = noEnrichment();
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n"))
      .mockReturnValueOnce(ok(JSON.stringify(pr)))
      .mockReturnValueOnce(remote)
      .mockReturnValueOnce(api);

    fetchMock
      .mockResolvedValueOnce(fetchOk({
        projectStatus: {
          status: "ERROR",
          conditions: [
            {
              status: "ERROR",
              metricKey: "new_duplicated_lines_density",
              comparator: "GT",
              actualValue: "4.1",
              errorThreshold: "3",
            },
          ],
        },
      }))
      .mockResolvedValueOnce(fetchOk({
        paging: { pageIndex: 1, pageSize: 100, total: 1 },
        issues: [
          {
            key: "issue-1",
            rule: "typescript:S1871",
            severity: "MAJOR",
            type: "CODE_SMELL",
            message: "Refactor this conditional structure to avoid duplicated code.",
            component: "my_project:src/commands/git.ts",
            line: 42,
          },
        ],
        components: [
          {
            key: "my_project:src/commands/git.ts",
            path: "src/commands/git.ts",
          },
        ],
        rules: [
          {
            key: "typescript:S1871",
            name: "Conditional structure should not have exactly the same implementation",
            htmlDesc: "<p>Duplicated branches make code harder to maintain.</p>",
          },
        ],
      }))
      .mockResolvedValueOnce(fetchOk({
        paging: { pageIndex: 1, pageSize: 100, total: 0 },
        hotspots: [],
        components: [],
      }));

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "get-pr-info"]);

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(out.stdout).toContain("Sonar New Issues: 1");
    expect(out.stdout).toContain("Sonar Failures:");
    expect(out.stdout).toContain("Gate Violations:");
    expect(out.stdout).toContain("new_duplicated_lines_density | actual 4.1 | GT 3");
    expect(out.stdout).toContain("Issues:");
    expect(out.stdout).toContain("Location: src/commands/git.ts:42");
    expect(out.stdout).toContain("Explanation: Duplicated branches make code harder to maintain.");
  });

  it("shows quality gate status when SonarCloud returns no issue or hotspot details", async () => {
    const sonarUrl = "https://sonarcloud.io/summary/new_code?id=my_project&pullRequest=42";
    const pr = {
      ...MERGED_PR,
      statusCheckRollup: [
        {
          name: "SonarCloud Code Analysis",
          status: "COMPLETED",
          conclusion: "FAILURE",
          description: "Quality Gate failed",
          detailsUrl: sonarUrl,
        },
      ],
    };
    const [remote, api] = noEnrichment();
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n"))
      .mockReturnValueOnce(ok(JSON.stringify(pr)))
      .mockReturnValueOnce(remote)
      .mockReturnValueOnce(api);

    fetchMock
      .mockResolvedValueOnce(fetchOk({
        projectStatus: {
          status: "ERROR",
          conditions: [],
        },
      }))
      .mockResolvedValueOnce(fetchOk({
        paging: { pageIndex: 1, pageSize: 100, total: 0 },
        issues: [],
        components: [],
        rules: [],
      }))
      .mockResolvedValueOnce(fetchOk({
        paging: { pageIndex: 1, pageSize: 100, total: 0 },
        hotspots: [],
        components: [],
      }));

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "get-pr-info"]);

    expect(out.stdout).toContain("Sonar New Issues: 0");
    expect(out.stdout).toContain("Quality Gate: ERROR");
    expect(out.stdout).not.toContain("failure details are unavailable");
    expect(out.stdout).not.toContain("returned no violation, issue, or hotspot details");
  });

  it("shows a private-project note when SonarCloud returns 401", async () => {
    const sonarUrl = "https://sonarcloud.io/summary/new_code?id=my_project&pullRequest=42";
    const pr = {
      ...MERGED_PR,
      statusCheckRollup: [
        {
          name: "SonarCloud Code Analysis",
          status: "COMPLETED",
          conclusion: "FAILURE",
          description: "Quality Gate failed",
          detailsUrl: sonarUrl,
        },
      ],
    };
    const [remote, api] = noEnrichment();
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n"))
      .mockReturnValueOnce(ok(JSON.stringify(pr)))
      .mockReturnValueOnce(remote)
      .mockReturnValueOnce(api);

    fetchMock
      .mockResolvedValueOnce(fetchError(401))
      .mockResolvedValueOnce(fetchError(401))
      .mockResolvedValueOnce(fetchError(401));

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "get-pr-info"]);

    expect(out.stdout).toContain("Sonar Failures:");
    expect(out.stdout).toContain("SonarCloud project is private.");
    expect(out.stdout).toContain("authenticated browser");
  });

  it("shows security hotspot details for a failing public SonarCloud check", async () => {
    const sonarUrl = "https://sonarcloud.io/summary/new_code?id=my_project&pullRequest=42";
    const pr = {
      ...MERGED_PR,
      statusCheckRollup: [
        {
          name: "SonarCloud Code Analysis",
          status: "COMPLETED",
          conclusion: "FAILURE",
          description: "Quality Gate failed",
          detailsUrl: sonarUrl,
        },
      ],
    };
    const [remote, api] = noEnrichment();
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n"))
      .mockReturnValueOnce(ok(JSON.stringify(pr)))
      .mockReturnValueOnce(remote)
      .mockReturnValueOnce(api);

    fetchMock
      .mockResolvedValueOnce(fetchOk({
        projectStatus: {
          status: "ERROR",
          conditions: [
            {
              status: "ERROR",
              metricKey: "new_security_hotspots_reviewed",
              comparator: "LT",
              actualValue: "0",
              errorThreshold: "100",
            },
          ],
        },
      }))
      .mockResolvedValueOnce(fetchOk({
        paging: { pageIndex: 1, pageSize: 100, total: 0 },
        issues: [],
        components: [],
        rules: [],
      }))
      .mockResolvedValueOnce(fetchOk({
        paging: { pageIndex: 1, pageSize: 100, total: 1 },
        hotspots: [
          {
            key: "hotspot-1",
            ruleKey: "typescript:S5852",
            component: "my_project:src/git/gitService.ts",
            securityCategory: "dos",
            vulnerabilityProbability: "MEDIUM",
            status: "TO_REVIEW",
            line: 235,
            message: "Make sure the regex used here cannot lead to denial of service.",
          },
        ],
        components: [
          {
            key: "my_project:src/git/gitService.ts",
            path: "src/git/gitService.ts",
          },
        ],
      }))
      .mockResolvedValueOnce(fetchOk({
        key: "hotspot-1",
        component: {
          key: "my_project:src/git/gitService.ts",
          path: "src/git/gitService.ts",
        },
        rule: {
          key: "typescript:S5852",
          name: "Using slow regular expressions is security-sensitive",
          securityCategory: "dos",
          vulnerabilityProbability: "MEDIUM",
          riskDescription: "<p>Backtracking regexes can degrade into denial of service.</p>",
          vulnerabilityDescription: "<p>Check whether the input is user-controlled and unbounded.</p>",
          fixRecommendations: "<p>Use a linear-time pattern or avoid regex for this parsing path.</p>",
        },
        status: "TO_REVIEW",
        line: 235,
        message: "Make sure the regex used here cannot lead to denial of service.",
      }));

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "get-pr-info"]);

    expect(out.stdout).toContain("Security Hotspots:");
    expect(out.stdout).toContain("Location: src/git/gitService.ts:235");
    expect(out.stdout).toContain("Status: TO_REVIEW");
    expect(out.stdout).toContain("Classification: MEDIUM / dos");
    expect(out.stdout).toContain("Rule: typescript:S5852 (Using slow regular expressions is security-sensitive)");
    expect(out.stdout).toContain("Fix: Use a linear-time pattern or avoid regex for this parsing path.");
  });

  it("sanitizes SonarCloud issue text before writing to the terminal", async () => {
    const sonarUrl = "https://sonarcloud.io/summary/new_code?id=my_project&pullRequest=42";
    const pr = {
      ...MERGED_PR,
      statusCheckRollup: [
        {
          name: "SonarCloud Code Analysis",
          status: "COMPLETED",
          conclusion: "FAILURE",
          description: "Quality Gate failed",
          detailsUrl: sonarUrl,
        },
      ],
    };
    const [remote, api] = noEnrichment();
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n"))
      .mockReturnValueOnce(ok(JSON.stringify(pr)))
      .mockReturnValueOnce(remote)
      .mockReturnValueOnce(api);

    fetchMock
      .mockResolvedValueOnce(fetchOk({
        projectStatus: {
          status: "ERROR",
          conditions: [],
        },
      }))
      .mockResolvedValueOnce(fetchOk({
        paging: { pageIndex: 1, pageSize: 100, total: 1 },
        issues: [
          {
            key: "issue-escape",
            rule: "typescript:S5852",
            severity: "MAJOR",
            type: "VULNERABILITY",
            message: "Unsafe \u001b[31mtext\u001b[0m\x07",
            component: "my_project:src/git/gitService.ts",
            line: 235,
          },
        ],
        components: [
          {
            key: "my_project:src/git/gitService.ts",
            path: "src/git/gitService.ts",
          },
        ],
        rules: [
          {
            key: "typescript:S5852",
            htmlDesc: "<p>Bad \u001b[2Jidea\x07</p>",
          },
        ],
      }))
      .mockResolvedValueOnce(fetchOk({
        paging: { pageIndex: 1, pageSize: 100, total: 0 },
        hotspots: [],
        components: [],
      }));

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "get-pr-info"]);

    expect(out.stdout).toContain("Unsafe text");
    expect(out.stdout).toContain("Explanation: Bad idea");
    expect(out.stdout).not.toContain("\u001b[31m");
    expect(out.stdout).not.toContain("\u001b[2J");
    expect(out.stdout).not.toContain("\x07");
  });

  it("JSON output includes structured sonarFailures data for failing public SonarCloud checks", async () => {
    const sonarUrl = "https://sonarcloud.io/summary/new_code?id=my_project&pullRequest=42";
    const pr = {
      ...MERGED_PR,
      statusCheckRollup: [
        {
          name: "SonarCloud Code Analysis",
          status: "COMPLETED",
          conclusion: "FAILURE",
          description: "Quality Gate failed",
          detailsUrl: sonarUrl,
        },
      ],
    };
    const [remote, api] = noEnrichment();
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n"))
      .mockReturnValueOnce(ok(JSON.stringify(pr)))
      .mockReturnValueOnce(remote)
      .mockReturnValueOnce(api);

    fetchMock
      .mockResolvedValueOnce(fetchOk({
        projectStatus: {
          status: "ERROR",
          conditions: [
            {
              status: "ERROR",
              metricKey: "new_security_hotspots_reviewed",
              comparator: "LT",
              actualValue: "0",
              errorThreshold: "100",
            },
          ],
        },
      }))
      .mockResolvedValueOnce(fetchOk({
        paging: { pageIndex: 1, pageSize: 100, total: 1 },
        issues: [
          {
            key: "issue-2",
            rule: "typescript:S1128",
            severity: "MINOR",
            type: "CODE_SMELL",
            message: "Remove this unused import.",
            component: "my_project:src/git/gitService.ts",
            textRange: { startLine: 8 },
          },
        ],
        components: [
          {
            key: "my_project:src/git/gitService.ts",
            path: "src/git/gitService.ts",
          },
        ],
        rules: [
          {
            key: "typescript:S1128",
            htmlNote: "<p>Unused imports add noise and should be removed.</p>",
          },
        ],
      }))
      .mockResolvedValueOnce(fetchOk({
        paging: { pageIndex: 1, pageSize: 100, total: 1 },
        hotspots: [
          {
            key: "hotspot-2",
            ruleKey: "typescript:S5852",
            component: "my_project:src/git/gitService.ts",
            securityCategory: "dos",
            vulnerabilityProbability: "MEDIUM",
            status: "TO_REVIEW",
            textRange: { startLine: 235 },
            message: "Make sure the regex used here cannot lead to denial of service.",
          },
        ],
        components: [
          {
            key: "my_project:src/git/gitService.ts",
            path: "src/git/gitService.ts",
          },
        ],
      }))
      .mockResolvedValueOnce(fetchOk({
        key: "hotspot-2",
        component: {
          key: "my_project:src/git/gitService.ts",
          path: "src/git/gitService.ts",
        },
        rule: {
          key: "typescript:S5852",
          name: "Using slow regular expressions is security-sensitive",
          securityCategory: "dos",
          vulnerabilityProbability: "MEDIUM",
          riskDescription: "<p>Backtracking regexes can degrade into denial of service.</p>",
          vulnerabilityDescription: "<p>Check whether the input is user-controlled and unbounded.</p>",
          fixRecommendations: "<p>Use a linear-time pattern or avoid regex for this parsing path.</p>",
        },
        status: "TO_REVIEW",
        textRange: { startLine: 235 },
        message: "Make sure the regex used here cannot lead to denial of service.",
      }));

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "get-pr-info", "--json"]);

    const parsed = JSON.parse(out.stdout) as {
      sonarFailures?: {
        status: string;
        qualityGateStatus?: string;
        gateViolations: Array<{ metricKey: string }>;
        issues: Array<{ path?: string; line?: number | null; explanation?: string }>;
        securityHotspots: Array<{ path?: string; line?: number | null; fixRecommendations?: string; ruleName?: string }>;
      };
    };

    expect(parsed.sonarFailures?.status).toBe("available");
    expect(parsed.sonarFailures?.qualityGateStatus).toBe("ERROR");
    expect(parsed.sonarFailures?.gateViolations[0]?.metricKey).toBe("new_security_hotspots_reviewed");
    expect(parsed.sonarFailures?.issues[0]).toMatchObject({
      path: "src/git/gitService.ts",
      line: 8,
      explanation: "Unused imports add noise and should be removed.",
    });
    expect(parsed.sonarFailures?.securityHotspots[0]).toMatchObject({
      path: "src/git/gitService.ts",
      line: 235,
      ruleName: "Using slow regular expressions is security-sensitive",
      fixRecommendations: "Use a linear-time pattern or avoid regex for this parsing path.",
    });
  });

  it("skips malformed Sonar issues and omits empty rule fields in JSON output", async () => {
    const sonarUrl = "https://sonarcloud.io/summary/new_code?id=my_project&pullRequest=42";
    const pr = {
      ...MERGED_PR,
      statusCheckRollup: [
        {
          name: "SonarCloud Code Analysis",
          status: "COMPLETED",
          conclusion: "FAILURE",
          description: "Quality Gate failed",
          detailsUrl: sonarUrl,
        },
      ],
    };
    const [remote, api] = noEnrichment();
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n"))
      .mockReturnValueOnce(ok(JSON.stringify(pr)))
      .mockReturnValueOnce(remote)
      .mockReturnValueOnce(api);

    fetchMock
      .mockResolvedValueOnce(fetchOk({
        projectStatus: {
          status: "ERROR",
          conditions: [],
        },
      }))
      .mockResolvedValueOnce(fetchOk({
        paging: { pageIndex: 1, pageSize: 100, total: 3 },
        issues: [
          {
            rule: "typescript:S1128",
            message: "Missing key should be ignored.",
            component: "my_project:src/git/gitService.ts",
            line: 7,
          },
          {
            key: "missing-message",
            rule: "typescript:S1128",
            component: "my_project:src/git/gitService.ts",
            line: 8,
          },
          {
            key: "issue-3",
            severity: "MINOR",
            type: "CODE_SMELL",
            message: "Valid issue without a rule.",
            component: "my_project:src/git/gitService.ts",
            textRange: { startLine: 9 },
          },
        ],
        components: [
          {
            key: "my_project:src/git/gitService.ts",
            path: "src/git/gitService.ts",
          },
        ],
        rules: [],
      }))
      .mockResolvedValueOnce(fetchOk({
        paging: { pageIndex: 1, pageSize: 100, total: 0 },
        hotspots: [],
        components: [],
      }));

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "get-pr-info", "--json"]);

    const parsed = JSON.parse(out.stdout) as {
      sonarFailures?: {
        issues: Array<Record<string, unknown>>;
      };
    };

    expect(parsed.sonarFailures?.issues).toHaveLength(1);
    expect(parsed.sonarFailures?.issues[0]).toMatchObject({
      key: "issue-3",
      message: "Valid issue without a rule.",
      path: "src/git/gitService.ts",
      line: 9,
    });
    expect(parsed.sonarFailures?.issues[0]).not.toHaveProperty("rule");
  });

  it("JSON output includes a private-project sonarFailures note when SonarCloud returns 401", async () => {
    const sonarUrl = "https://sonarcloud.io/summary/new_code?id=my_project&pullRequest=42";
    const pr = {
      ...MERGED_PR,
      statusCheckRollup: [
        {
          name: "SonarCloud Code Analysis",
          status: "COMPLETED",
          conclusion: "FAILURE",
          description: "Quality Gate failed",
          detailsUrl: sonarUrl,
        },
      ],
    };
    const [remote, api] = noEnrichment();
    mockSpawnSync
      .mockReturnValueOnce(ok("feature/my-branch\n"))
      .mockReturnValueOnce(ok(JSON.stringify(pr)))
      .mockReturnValueOnce(remote)
      .mockReturnValueOnce(api);

    fetchMock
      .mockResolvedValueOnce(fetchError(401))
      .mockResolvedValueOnce(fetchError(401))
      .mockResolvedValueOnce(fetchError(401));

    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "get-pr-info", "--json"]);

    const parsed = JSON.parse(out.stdout) as {
      sonarFailures?: {
        status: string;
        privateMessage?: string;
      };
    };

    expect(parsed.sonarFailures?.status).toBe("private");
    expect(parsed.sonarFailures?.privateMessage).toContain("authenticated browser");
  });
});

describe("gitService branch primitives", () => {
  beforeEach(() => {
    mockSpawnSync.mockReset();
  });

  afterEach(() => {
    vi.resetModules();
  });

  const cases: [string, (m: Record<string, (b: string) => unknown>) => unknown, string[]][] = [
    ["checkoutBranch", (m) => m.checkoutBranch("feature/042"), ["checkout", "feature/042"]],
    [
      "createTrackingBranch",
      (m) => m.createTrackingBranch("feature/042"),
      ["checkout", "-b", "feature/042", "origin/feature/042"],
    ],
    [
      // Into the tracking ref, not just FETCH_HEAD: a branch created after this
      // checkout was cloned would otherwise leave origin/<branch> absent and
      // createTrackingBranch would fail. Forced, for force-pushed PR branches.
      "fetchBranch",
      (m) => m.fetchBranch("feature/042"),
      ["fetch", "origin", "+refs/heads/feature/042:refs/remotes/origin/feature/042"],
    ],
  ];

  it.each(cases)("%s issues the expected git argv", async (_name, call, expected) => {
    mockSpawnSync.mockReturnValue({ stdout: "", stderr: "", status: 0 });
    const mod = (await import("../../src/git/gitService.js")) as unknown as Record<
      string,
      (b: string) => unknown
    >;
    expect(call(mod)).toEqual({ ok: true, stderr: "" });
    expect(mockSpawnSync).toHaveBeenCalledWith("git", expected, expect.anything());
  });

  it("pullFastForwardOnly targets the current branch when none is named", async () => {
    mockSpawnSync.mockReturnValue({ stdout: "", stderr: "", status: 0 });
    const { pullFastForwardOnly } = await import("../../src/git/gitService.js");
    pullFastForwardOnly();
    expect(mockSpawnSync).toHaveBeenCalledWith("git", ["pull", "--ff-only"], expect.anything());
  });

  it("pullFastForwardOnly targets a named branch on origin", async () => {
    mockSpawnSync.mockReturnValue({ stdout: "", stderr: "", status: 0 });
    const { pullFastForwardOnly } = await import("../../src/git/gitService.js");
    pullFastForwardOnly("feature/042");
    expect(mockSpawnSync).toHaveBeenCalledWith(
      "git",
      ["pull", "--ff-only", "origin", "feature/042"],
      expect.anything(),
    );
  });

  it("reports failure with trimmed stderr", async () => {
    mockSpawnSync.mockReturnValue({ stdout: "", stderr: "  fatal: nope\n", status: 1 });
    const { checkoutBranch } = await import("../../src/git/gitService.js");
    expect(checkoutBranch("nope")).toEqual({ ok: false, stderr: "fatal: nope" });
  });

  it("checkoutAndPull names --ff-only on the command line", async () => {
    // A bare `git pull` here would take its strategy from the machine's
    // `pull.rebase` / `pull.ff`, and on a machine with neither it fails outright
    // with "Need to specify how to reconcile divergent branches". The strategy
    // is part of this command's contract, so it is asserted rather than left to
    // the calling tests, which only observe that a pull happened.
    mockSpawnSync.mockReturnValue(ok(""));
    const { checkoutAndPull } = await import("../../src/git/gitService.js");
    checkoutAndPull("develop");
    expect(mockSpawnSync).toHaveBeenNthCalledWith(
      1,
      "git",
      ["checkout", "develop"],
      expect.anything(),
    );
    expect(mockSpawnSync).toHaveBeenNthCalledWith(2, "git", ["pull", "--ff-only"], expect.anything());
  });

  it("checkoutAndPull reports a pull that could not fast-forward", async () => {
    mockSpawnSync
      .mockReturnValueOnce(ok(""))
      .mockReturnValueOnce(fail("fatal: Not possible to fast-forward, aborting.\n"));
    const { checkoutAndPull } = await import("../../src/git/gitService.js");
    expect(() => {
      checkoutAndPull("develop");
    }).toThrow("Failed to pull develop: fatal: Not possible to fast-forward, aborting.");
  });

  it("rebaseOnto reports stdout as well as stderr", async () => {
    // git writes `CONFLICT (content): …` — the only part naming what failed —
    // to stdout, so a diagnostic built from stderr alone tells the operator a
    // rebase conflicted and nothing else.
    mockSpawnSync.mockReturnValue({
      stdout: "CONFLICT (content): Merge conflict in f.txt\n",
      stderr: "error: could not apply 32d7a0c\n",
      status: 1,
    });
    const { rebaseOnto } = await import("../../src/git/gitService.js");
    expect(rebaseOnto("refs/remotes/origin/feature/042")).toEqual({
      ok: false,
      stderr: "CONFLICT (content): Merge conflict in f.txt\nerror: could not apply 32d7a0c",
    });
    expect(mockSpawnSync).toHaveBeenCalledWith(
      "git",
      ["rebase", "--no-reapply-cherry-picks", "refs/remotes/origin/feature/042"],
      expect.anything(),
    );
  });

  it("rebaseOnto names --no-reapply-cherry-picks so rebase.reapplyCherryPicks cannot change it", async () => {
    // With that key on, the commits the caller established were already
    // upstream get replayed onto a tree that already carries them instead of
    // being dropped. The strategy may not depend on the machine's git config.
    mockSpawnSync.mockReturnValue(ok(""));
    const { rebaseOnto } = await import("../../src/git/gitService.js");
    rebaseOnto("refs/remotes/origin/feature/042");
    const argv = mockSpawnSync.mock.calls[0][1] as string[];
    expect(argv).toContain("--no-reapply-cherry-picks");
    expect(argv.indexOf("--no-reapply-cherry-picks")).toBeLessThan(
      argv.indexOf("refs/remotes/origin/feature/042"),
    );
  });

  it("rebaseOnto keeps a one-sided diagnostic on one line", async () => {
    mockSpawnSync.mockReturnValue(fail("fatal: invalid upstream\n"));
    const { rebaseOnto } = await import("../../src/git/gitService.js");
    expect(rebaseOnto("nope")).toEqual({ ok: false, stderr: "fatal: invalid upstream" });
  });

  it("revParse returns the sha of an existing ref", async () => {
    mockSpawnSync.mockReturnValue({ stdout: "deadbeef\n", stderr: "", status: 0 });
    const { revParse } = await import("../../src/git/gitService.js");
    expect(revParse("refs/heads/feature/042")).toBe("deadbeef");
    expect(mockSpawnSync).toHaveBeenCalledWith(
      "git",
      ["rev-parse", "--verify", "--quiet", "refs/heads/feature/042"],
      expect.anything(),
    );
  });

  it("revParse returns null for a ref that does not exist", async () => {
    mockSpawnSync.mockReturnValue({ stdout: "", stderr: "", status: 1 });
    const { revParse } = await import("../../src/git/gitService.js");
    expect(revParse("refs/remotes/origin/gone")).toBeNull();
  });

  it("revParse returns null when the ref resolves to nothing", async () => {
    // `--quiet` makes git exit 0 with empty output in some plumbing paths; an
    // empty string would otherwise be handed on as if it were a commit.
    mockSpawnSync.mockReturnValue({ stdout: "\n", stderr: "", status: 0 });
    const { revParse } = await import("../../src/git/gitService.js");
    expect(revParse("refs/remotes/origin/gone")).toBeNull();
  });

  it("isAncestorCommit reads the exit status of merge-base", async () => {
    mockSpawnSync.mockReturnValue({ stdout: "", stderr: "", status: 0 });
    const { isAncestorCommit } = await import("../../src/git/gitService.js");
    expect(isAncestorCommit("old", "new")).toBe(true);
    expect(mockSpawnSync).toHaveBeenCalledWith(
      "git",
      ["merge-base", "--is-ancestor", "old", "new"],
      expect.anything(),
    );
    mockSpawnSync.mockReturnValue({ stdout: "", stderr: "", status: 1 });
    expect(isAncestorCommit("unrelated", "new")).toBe(false);
  });

  it("resetHardTo issues the expected git argv", async () => {
    mockSpawnSync.mockReturnValue({ stdout: "", stderr: "", status: 0 });
    const { resetHardTo } = await import("../../src/git/gitService.js");
    expect(resetHardTo("refs/remotes/origin/dependabot/bump")).toEqual({ ok: true, stderr: "" });
    expect(mockSpawnSync).toHaveBeenCalledWith(
      "git",
      ["reset", "--hard", "refs/remotes/origin/dependabot/bump"],
      expect.anything(),
    );
  });
});

describe("git publish-release command: existing release branch and gitflow trunk", () => {
  let out: ReturnType<typeof captureStreams>;
  const MUTATORS = new Set(["checkout", "merge", "tag", "push", "branch", "commit"]);

  beforeEach(() => {
    mockSpawnSync.mockReset();
    mockReadConfig.mockReset();
    mockReadRawConfig.mockReset();
    mockReadRawConfig.mockReturnValue({});
    mockReadConfig.mockReturnValue({});
    mockReadChangelog.mockReset();
    mockReadChangelog.mockReturnValue(null);
    out = captureStreams();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  function mutators(): string[] {
    return executedGitArgs().filter((a) => !(a[0] === "tag" && a[1] === "-l")).map((a) => a[0]).filter((v) => MUTATORS.has(v));
  }

  async function run(...extra: string[]): Promise<void> {
    const { gitCommand } = await import("../../src/commands/git.js");
    await gitCommand.parseAsync(["node", "git", "publish-release", "1.3.0", ...extra]);
  }

  it("uses master when origin/HEAD points to develop and master is the only other trunk", async () => {
    stubPublish({
      "origin-head": ok("refs/remotes/origin/develop\n"),
      probe: fail("", 2),
    });
    // main absent (exit 2), master present.
    mockSpawnSync.mockImplementation((_c?: string, args?: string[]) => {
      if (args === undefined) return ok("");
      const ref = args.at(-1);
      if (args[0] === "ls-remote" && ref === "refs/heads/master") return ok("abc\trefs/heads/master\n");
      if (args[0] === "ls-remote" && ref === "refs/heads/main") return fail("", 2);
      if (args[0] === "symbolic-ref") return ok("refs/remotes/origin/develop\n");
      return { ...publishDefaultsForTest()[classifyGitCall(args)] };
    });

    await run("--dry-run");

    expect(out.stdout).toContain("Trunk branch: master (gitflow convention");
    expect(out.stdout).toContain("git push origin develop master 1.3.0");
    expect(mutators()).toEqual([]);
  });

  it("refuses an ambiguous trunk before any state change", async () => {
    mockSpawnSync.mockImplementation((_c?: string, args?: string[]) => {
      if (args === undefined) return ok("");
      if (args[0] === "symbolic-ref") return ok("refs/remotes/origin/develop\n");
      if (args[0] === "ls-remote" && args.at(-1) === "refs/heads/main") return fail("", 2);
      if (args[0] === "ls-remote" && args.at(-1) === "refs/heads/master") return fail("", 2);
      return { ...publishDefaultsForTest()[classifyGitCall(args)] };
    });

    await expect(run("--dry-run")).rejects.toThrow("process.exit(1)");

    expect(out.stderr).toContain("ambiguous");
    expect(out.stderr).toContain("git-trunk-branch");
    expect(mutators()).toEqual([]);
  });

  it("keeps an explicitly configured develop trunk", async () => {
    mockReadRawConfig.mockReturnValue({ git: { trunkBranch: "develop" } });
    stubPublish();

    await run("--dry-run");

    expect(out.stdout).toContain("Trunk branch: develop (configured as git.trunkBranch)");
  });

  it("refuses an existing release branch on origin without --resume, in --dry-run too", async () => {
    stubPublish({ "release-probe": ok("abc\trefs/heads/release/1.3.0\n") });

    await expect(run("--dry-run")).rejects.toThrow("process.exit(1)");

    expect(out.stderr).toContain("release/1.3.0 already exists on origin");
    expect(out.stderr).toContain("--resume");
    expect(out.stdout).not.toContain("checkout -b release/1.3.0");
    expect(mutators()).toEqual([]);
  });

  it("refuses an existing local release branch without --resume", async () => {
    stubPublish();
    mockSpawnSync.mockImplementation((_c?: string, args?: string[]) => {
      if (args === undefined) return ok("");
      if (args[0] === "rev-parse" && args.at(-1) === "refs/heads/release/1.3.0") return ok("abc\n");
      return { ...publishDefaultsForTest()[classifyGitCall(args)] };
    });

    await expect(run()).rejects.toThrow("process.exit(1)");

    expect(out.stderr).toContain("already exists locally");
    expect(mutators()).toEqual([]);
  });

  it("--resume prints a plan that merges the remote branch and never creates it", async () => {
    mockSpawnSync.mockImplementation((_c?: string, args?: string[]) => {
      if (args === undefined) return ok("");
      if (_c === "gh") return ok("[]");
      if (args[0] === "ls-remote" && args.at(-1) === "refs/heads/release/1.3.0") return ok("abc\trefs/heads/release/1.3.0\n");
      return { ...publishDefaultsForTest()[classifyGitCall(args)] };
    });

    await run("--dry-run", "--resume");

    expect(out.stdout).not.toContain("checkout -b release/1.3.0");
    expect(out.stdout).toContain("git merge --no-ff origin/release/1.3.0");
    expect(out.stdout).not.toContain("git branch -d");
    expect(out.stdout).toContain("git push origin develop master 1.3.0");
    expect(mutators()).toEqual([]);
  });

  it("--resume without a release branch refuses", async () => {
    stubPublish();

    await expect(run("--dry-run", "--resume")).rejects.toThrow("process.exit(1)");

    expect(out.stderr).toContain("Nothing to resume");
  });

  it("--resume refuses when the open PR targets another branch than the trunk", async () => {
    mockSpawnSync.mockImplementation((cmd?: string, args?: string[]) => {
      if (args === undefined) return ok("");
      if (cmd === "gh") return ok('[{"number":115,"baseRefName":"main"}]');
      if (args[0] === "ls-remote" && args.at(-1) === "refs/heads/release/1.3.0") return ok("abc\trefs/heads/release/1.3.0\n");
      return { ...publishDefaultsForTest()[classifyGitCall(args)] };
    });

    await expect(run("--dry-run", "--resume")).rejects.toThrow("process.exit(1)");

    expect(out.stderr).toContain("#115");
    expect(out.stderr).toContain("targets 'main'");
    expect(mutators()).toEqual([]);
  });

  it("--resume refuses when the pull-request state cannot be read", async () => {
    mockSpawnSync.mockImplementation((cmd?: string, args?: string[]) => {
      if (args === undefined) return ok("");
      if (cmd === "gh") return fail("gh: not logged in");
      if (args[0] === "ls-remote" && args.at(-1) === "refs/heads/release/1.3.0") return ok("abc\trefs/heads/release/1.3.0\n");
      return { ...publishDefaultsForTest()[classifyGitCall(args)] };
    });

    await expect(run("--dry-run", "--resume")).rejects.toThrow("process.exit(1)");

    expect(out.stderr).toContain("pull-request state");
    expect(mutators()).toEqual([]);
  });

  it("--resume does not report success while the release pull request is still open", async () => {
    mockSpawnSync.mockImplementation((cmd?: string, args?: string[]) => {
      if (args === undefined) return ok("");
      if (cmd === "gh") {
        return args[1] === "view" ? ok('{"state":"OPEN"}') : ok('[{"number":115,"baseRefName":"master"}]');
      }
      if (args[0] === "ls-remote" && args.at(-1) === "refs/heads/release/1.3.0") return ok("abc\trefs/heads/release/1.3.0\n");
      if (args[0] === "ls-remote" && args.includes("refs/tags/1.3.0")) {
        return ok("aaa\trefs/heads/master\naaa\trefs/tags/1.3.0\n");
      }
      if (args[0] === "rev-parse" && args.at(-1) === "refs/heads/master") return ok("aaa\n");
      return { ...publishDefaultsForTest()[classifyGitCall(args)] };
    });

    await expect(run("--resume")).rejects.toThrow("process.exit(1)");

    expect(out.stderr).toContain("#115");
    expect(out.stdout).not.toContain("published successfully");
  }, 30_000);

  it("--resume is refused in the trunk flow", async () => {
    stubPublish({ "develop-probe": fail("", 2), "current-branch": ok("master\n") });

    await expect(run("--resume")).rejects.toThrow("process.exit(1)");

    expect(out.stderr).toContain("gitflow");
  });
});
