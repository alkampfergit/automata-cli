import { describe, it, expect } from "vitest";
import { decideReleaseBranch, pickGitflowTrunk } from "../../src/git/releaseFlow.js";
import {
  RELEASE_FLOWS,
  describeReleaseFlowSource,
  invalidReleaseFlowMessage,
  isReleaseFlow,
  planRelease,
} from "../../src/git/releaseFlow.js";

describe("isReleaseFlow", () => {
  it("accepts exactly the two flows", () => {
    expect(RELEASE_FLOWS).toEqual(["gitflow", "trunk"]);
    expect(isReleaseFlow("gitflow")).toBe(true);
    expect(isReleaseFlow("trunk")).toBe(true);
  });

  it.each([["GitFlow"], ["trunk-based"], [""], [undefined], [1]])("rejects %j", (value) => {
    expect(isReleaseFlow(value)).toBe(false);
  });
});

describe("describeReleaseFlowSource", () => {
  it("names the config key, or what detection saw", () => {
    expect(describeReleaseFlowSource("config")).toBe("configured as git.releaseFlow");
    expect(describeReleaseFlowSource("develop-present")).toBe("detected: origin/develop exists");
    expect(describeReleaseFlowSource("develop-absent")).toBe("detected: origin/develop does not exist");
  });
});

describe("invalidReleaseFlowMessage", () => {
  it("names the bad value, the accepted ones and the setter", () => {
    const message = invalidReleaseFlowMessage("trunk-based");
    expect(message).toContain('"trunk-based"');
    expect(message).toContain("git.releaseFlow");
    expect(message).toContain("gitflow, trunk");
    expect(message).toContain("automata config set git-release-flow");
  });
});

describe("planRelease", () => {
  const descs = (steps: { desc: string }[]) => steps.map((s) => s.desc);

  it("gitflow: the unchanged sequence, checking out an existing local trunk", () => {
    expect(descs(planRelease("gitflow", "1.3.0", "master", true))).toEqual([
      "git checkout -b release/1.3.0",
      "git checkout master",
      "git merge --no-ff release/1.3.0",
      "git tag 1.3.0",
      "git checkout develop",
      "git merge --no-ff release/1.3.0",
      "git branch -d release/1.3.0",
      "git push origin develop master 1.3.0",
    ]);
  });

  it("gitflow: creates the local trunk from origin, without --track", () => {
    const steps = planRelease("gitflow", "1.3.0", "main", false);
    expect(steps[1]).toEqual({
      args: ["checkout", "-b", "main", "origin/main"],
      desc: "git checkout -b main origin/main",
    });
  });

  it("trunk: an empty release commit, a tag and one atomic push — nothing else", () => {
    const steps = planRelease("trunk", "1.3.0", "main", true);
    expect(steps).toEqual([
      {
        args: ["commit", "--allow-empty", "-m", "chore(release): 1.3.0"],
        desc: 'git commit --allow-empty -m "chore(release): 1.3.0"',
      },
      { args: ["tag", "1.3.0"], desc: "git tag 1.3.0" },
      { args: ["push", "--atomic", "origin", "main", "1.3.0"], desc: "git push --atomic origin main 1.3.0" },
    ]);
    const flat = steps.flatMap((s) => s.args);
    expect(flat).not.toContain("develop");
    expect(flat).not.toContain("merge");
    expect(flat.some((arg) => arg.startsWith("release/"))).toBe(false);
  });

  it("trunk: the plan does not depend on whether the trunk is local", () => {
    expect(planRelease("trunk", "2.0.0", "master", false)).toEqual(planRelease("trunk", "2.0.0", "master", true));
  });
});

describe("planRelease: resume", () => {
  it("never creates the branch and merges the remote copy when there is no local one", () => {
    const d = planRelease("gitflow", "1.3.0", "master", true, {
      mergeRef: "origin/release/1.3.0",
      deleteLocal: false,
    }).map((s) => s.desc);
    expect(d).toEqual([
      "git checkout master",
      "git merge --no-ff origin/release/1.3.0",
      "git tag 1.3.0",
      "git checkout develop",
      "git merge --no-ff origin/release/1.3.0",
      "git push origin develop master 1.3.0",
    ]);
  });

  it("deletes the local branch only when one exists", () => {
    const d = planRelease("gitflow", "1.3.0", "master", true, { mergeRef: "release/1.3.0", deleteLocal: true, prNumber: null });
    expect(d.map((s) => s.desc)).toContain("git branch -d release/1.3.0");
    expect(d.map((s) => s.desc)).not.toContain("git checkout -b release/1.3.0");
  });
});

describe("pickGitflowTrunk", () => {
  it("keeps a configured develop and any non-develop trunk", () => {
    expect(pickGitflowTrunk({ branch: "develop", source: "config" }, [])).toMatchObject({ ok: true, branch: "develop" });
    expect(pickGitflowTrunk({ branch: "main", source: "origin-head" }, [])).toMatchObject({ ok: true, branch: "main" });
  });

  it("replaces a detected develop with the single conventional trunk", () => {
    expect(pickGitflowTrunk({ branch: "develop", source: "origin-head" }, ["master"])).toEqual({
      ok: true,
      branch: "master",
      source: "gitflow-convention",
    });
  });

  it("refuses when none or both conventional trunks exist", () => {
    for (const present of [[], ["main", "master"]]) {
      const r = pickGitflowTrunk({ branch: "develop", source: "ls-remote" }, present);
      expect(r.ok).toBe(false);
    }
  });
});

describe("decideReleaseBranch", () => {
  const none = { local: false, remote: false, diverged: false, pr: null };

  it("plans a fresh release when nothing exists", () => {
    expect(decideReleaseBranch("1.3.0", "master", none, false)).toEqual({ ok: true, resume: null });
  });

  it("refuses an existing branch without resume and keeps the branch", () => {
    const r = decideReleaseBranch("1.3.0", "master", { ...none, remote: true, pr: { number: 115, base: "master" } }, false);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.message).toContain("#115");
      expect(r.message).toContain("--resume");
      expect(r.message).toContain("Do not delete");
    }
  });

  it("resumes from the local branch, or the remote one when there is no local copy", () => {
    expect(decideReleaseBranch("1.3.0", "master", { ...none, local: true, remote: true }, true)).toEqual({
      ok: true,
      resume: { mergeRef: "release/1.3.0", deleteLocal: true, prNumber: null },
    });
    expect(decideReleaseBranch("1.3.0", "master", { ...none, remote: true }, true)).toEqual({
      ok: true,
      resume: { mergeRef: "origin/release/1.3.0", deleteLocal: false, prNumber: null },
    });
  });

  it("refuses resume when the pull-request state is unknown, but not the default refusal", () => {
    const r = decideReleaseBranch("1.3.0", "master", { ...none, remote: true, prUnknown: true }, true);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain("pull-request state");
    expect(decideReleaseBranch("1.3.0", "master", { ...none, remote: true, prUnknown: true }, false).ok).toBe(false);
  });

  it("carries the open pull request number into the resume plan", () => {
    expect(
      decideReleaseBranch("1.3.0", "master", { ...none, remote: true, pr: { number: 115, base: "master" } }, true),
    ).toEqual({ ok: true, resume: { mergeRef: "origin/release/1.3.0", deleteLocal: false, prNumber: 115 } });
  });

  it("refuses resume with no branch, diverged copies or a PR aimed elsewhere", () => {
    expect(decideReleaseBranch("1.3.0", "master", none, true).ok).toBe(false);
    expect(decideReleaseBranch("1.3.0", "master", { ...none, local: true, remote: true, diverged: true }, true).ok).toBe(false);
    expect(
      decideReleaseBranch("1.3.0", "master", { ...none, remote: true, pr: { number: 1, base: "develop" } }, true).ok,
    ).toBe(false);
  });
});
