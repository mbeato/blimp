import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type PR, ghPrs, parsePrs, prsOf, readRoot, withWork, withWorkNow } from "../src/work";

const NOW = 1_800_000_000_000;
const H = 3600_000;

describe("pull requests", () => {
  const pr = { number: 12, title: "Fix the list", state: "OPEN", url: "https://github.com/o/r/pull/12" };

  test("gh's list is read after the marker, whatever a profile printed before it", () => {
    expect(parsePrs(`Welcome!\nblimp-prs:${JSON.stringify([pr])}\n`)).toEqual([pr]);
    expect(parsePrs(`blimp-prs:${JSON.stringify([pr], null, 2)}\n`)).toEqual([pr]);
    expect(parsePrs("blimp-prs:[]\n")).toEqual([]);
  });

  test("no marker, bad JSON, or entries that aren't pull requests give none", () => {
    expect(parsePrs(JSON.stringify([pr]))).toBeUndefined();
    expect(parsePrs("blimp-prs:not json")).toBeUndefined();
    // A link the Mac opens must be a web link.
    expect(parsePrs(`blimp-prs:${JSON.stringify([{ ...pr, url: "file:///etc/passwd" }, { number: "1" }, pr])}`)).toEqual([pr]);
  });

  describe("an open pull request's checks, review and conflict", () => {
    const one = (p: object) => parsePrs(`blimp-prs:${JSON.stringify([{ ...pr, ...p }])}`)![0];
    const run = (conclusion: string | null, status = "COMPLETED") => ({ __typename: "CheckRun", status, conclusion, name: "test" });
    const ctx = (state: string) => ({ __typename: "StatusContext", state, context: "ci" });

    test("checks: any failed run or status fails; else anything not finished is pending; else they pass", () => {
      expect(one({ statusCheckRollup: [run("SUCCESS"), run("SKIPPED"), ctx("SUCCESS")] }).checks).toBe("pass");
      for (const c of ["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"]) {
        expect(one({ statusCheckRollup: [run("SUCCESS"), run(c)] }).checks).toBe("fail");
      }
      expect(one({ statusCheckRollup: [run("SUCCESS"), ctx("FAILURE")] }).checks).toBe("fail");
      expect(one({ statusCheckRollup: [ctx("ERROR")] }).checks).toBe("fail");
      // A failure wins over a run still going.
      expect(one({ statusCheckRollup: [run(null, "IN_PROGRESS"), run("FAILURE")] }).checks).toBe("fail");
      expect(one({ statusCheckRollup: [run("SUCCESS"), run(null, "IN_PROGRESS")] }).checks).toBe("pending");
      expect(one({ statusCheckRollup: [run(null, "QUEUED")] }).checks).toBe("pending");
      expect(one({ statusCheckRollup: [run("SUCCESS"), ctx("PENDING")] }).checks).toBe("pending");
      expect(one({ statusCheckRollup: [ctx("EXPECTED")] }).checks).toBe("pending");
    });

    test("no checks, or a rollup gh didn't send: no checks field", () => {
      expect(one({ statusCheckRollup: [] })).toEqual(pr);
      expect(one({})).toEqual(pr);
    });

    test("review: approved, changes or required; anything else none", () => {
      expect(one({ reviewDecision: "APPROVED" }).review).toBe("approved");
      expect(one({ reviewDecision: "CHANGES_REQUESTED" }).review).toBe("changes");
      expect(one({ reviewDecision: "REVIEW_REQUIRED" }).review).toBe("required");
      expect(one({ reviewDecision: "" })).toEqual(pr); // what gh sends when the repo asks for no review
    });

    test("a pull request that conflicts with its base says so; one that merges cleanly doesn't", () => {
      expect(one({ mergeable: "CONFLICTING" }).conflict).toBe(true);
      expect(one({ mergeable: "MERGEABLE" })).toEqual(pr);
      expect(one({ mergeable: "UNKNOWN" })).toEqual(pr);
    });

    test("a merged or closed pull request gets none of them", () => {
      const all = { statusCheckRollup: [run("FAILURE")], reviewDecision: "APPROVED", mergeable: "CONFLICTING" };
      expect(one({ ...all, state: "MERGED" })).toEqual({ ...pr, state: "MERGED" });
      expect(one({ ...all, state: "CLOSED" })).toEqual({ ...pr, state: "CLOSED" });
      expect(one(all)).toEqual({ ...pr, checks: "fail", review: "approved", conflict: true });
    });

    test("junk in a field leaves that field out, and the pull request is still listed", () => {
      expect(one({ statusCheckRollup: "FAILURE", reviewDecision: 1, mergeable: ["CONFLICTING"] })).toEqual(pr);
      expect(one({ statusCheckRollup: { state: "FAILURE" } })).toEqual(pr);
      expect(one({ statusCheckRollup: [null, 3, "FAILURE", {}] })).toEqual(pr);
      expect(one({ statusCheckRollup: [null, run("SUCCESS")] }).checks).toBe("pass");
      expect(one({ reviewDecision: { a: 1 }, mergeable: null })).toEqual(pr);
    });
  });

  test("an open pull request whose checks are still running is looked up again after 60 s, not 5 minutes", async () => {
    let n = 0;
    let checks: PR["checks"] = "pending";
    const look = async (): Promise<PR[] | undefined> => (n++, [{ ...pr, checks }]);
    const t = NOW + 20 * H; // a time no other test used
    prsOf("/pending", "a", t, look);
    await Bun.sleep(10);
    expect(prsOf("/pending", "a", t + 59_000, look)).toEqual([{ ...pr, checks: "pending" }]);
    await Bun.sleep(10);
    expect(n).toBe(1);
    checks = "pass";
    prsOf("/pending", "a", t + 60_000, look);
    await Bun.sleep(10);
    expect(n).toBe(2);
    // Now they pass: back to every 5 minutes.
    expect(prsOf("/pending", "a", t + 2 * 60_000, look)).toEqual([{ ...pr, checks: "pass" }]);
    await Bun.sleep(10);
    expect(n).toBe(2);
    prsOf("/pending", "a", t + 60_000 + 5 * 60_000, look);
    await Bun.sleep(10);
    expect(n).toBe(3);
  });

  test("looked up in the background, at most every 5 minutes per checkout and branch, one gh at a time", async () => {
    const asked: string[] = [];
    let running = 0;
    let most = 0;
    const look = async (root: string, branch: string): Promise<PR[] | undefined> => {
      asked.push(`${root} ${branch}`);
      most = Math.max(most, ++running);
      await Bun.sleep(5);
      running--;
      return branch === "fails" ? undefined : [{ ...pr, title: `${root} ${branch} ${asked.length}` }];
    };
    const t = NOW + 10 * H; // a time no other test used
    expect(prsOf("/r", "a", t, look)).toBeUndefined(); // not known yet: never waited for
    expect(prsOf("/r", "b", t, look)).toBeUndefined();
    await Bun.sleep(30);
    expect(most).toBe(1);
    expect(prsOf("/r", "a", t + 1000, look)).toEqual([{ ...pr, title: "/r a 1" }]);
    expect(asked).toEqual(["/r a", "/r b"]);
    prsOf("/r", "a", t + 5 * 60_000, look);
    await Bun.sleep(20);
    expect(prsOf("/r", "a", t + 5 * 60_000 + 1, look)).toEqual([{ ...pr, title: "/r a 3" }]);
    // gh failing (or missing) with nothing known before: none.
    prsOf("/r", "fails", t, look);
    await Bun.sleep(20);
    expect(prsOf("/r", "fails", t + 1, look)).toBeUndefined();
  });

  test("a gh whose output never closes gives none after the time limit, not a lookup that never ends", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "blimp-gh-"));
    const sh = join(tmp, "sh");
    // A child of the shell keeps its output open after the shell is killed.
    writeFileSync(sh, "#!/bin/sh\nsleep 5 &\nexec sleep 5\n");
    chmodSync(sh, 0o755);
    const shell = process.env.SHELL;
    process.env.SHELL = sh;
    try {
      const at = Date.now();
      expect(await ghPrs(tmp, "x", 200)).toBeUndefined();
      expect(Date.now() - at).toBeLessThan(2000);
    } finally {
      process.env.SHELL = shell;
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 8000);
});

describe("a session's checkout", () => {
  const git = (cwd: string, ...args: string[]) => {
    const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  };

  test("the root of the repo or worktree a folder is in, and whether it's a linked worktree", async () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), "blimp-work-")));
    const repo = join(tmp, "repo");
    mkdirSync(join(repo, "src"), { recursive: true });
    git(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "a.txt"), "a");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "a");
    git(repo, "worktree", "add", "-q", join(tmp, "wt"), "-b", "feat");
    expect(await readRoot(join(repo, "src"))).toEqual({ root: repo, worktree: false });
    expect(await readRoot(join(tmp, "wt"))).toEqual({ root: join(tmp, "wt"), worktree: true, main: repo });
    expect(await readRoot(tmp)).toBeUndefined(); // not a repo
    expect(await readRoot(join(tmp, "gone"))).toBeUndefined();
    rmSync(tmp, { recursive: true, force: true });
  });

  test("git before 2.31, which prints an option it doesn't know (--path-format) as a line, still gives the real root", async () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), "blimp-work-")));
    const repo = join(tmp, "repo");
    mkdirSync(join(repo, "src"), { recursive: true });
    git(repo, "init", "-q", "-b", "main");
    const bin = join(tmp, "bin");
    mkdirSync(bin);
    const real = Bun.which("git")!;
    writeFileSync(
      join(bin, "git"),
      `#!/bin/bash\na=(); for x in "$@"; do if [[ $x == --path-format=* ]]; then echo "$x"; else a+=("$x"); fi; done; exec ${real} "\${a[@]}"\n`,
    );
    chmodSync(join(bin, "git"), 0o755);
    expect(await readRoot(join(repo, "src"), join(bin, "git"))).toEqual({ root: repo, worktree: false });
    expect(await readRoot(repo, join(bin, "git"))).toEqual({ root: repo, worktree: false });
    rmSync(tmp, { recursive: true, force: true });
  });
});

describe("withWork", () => {
  test("only sessions with a git folder get work, and only what's known; nothing about the other sessions", () => {
    const rows = [
      { name: "a", transcript: "/t/a", git: { cwd: "/nowhere-a", branch: "feat" } },
      { name: "b", transcript: "/t/b", git: { cwd: "/nowhere-b", branch: "feat" }, parent: "a" },
      { name: "c", transcript: "/t/c" },
      { name: "d" },
    ];
    const out = withWork(rows, NOW);
    expect(out[0]).toEqual({ ...rows[0], work: { branch: "feat" } });
    expect(out[1]).toEqual({ ...rows[1], work: { branch: "feat" } });
    expect(out[2]).toEqual(rows[2]);
    expect(out[3]).toEqual(rows[3]);
    expect(JSON.stringify(out)).not.toContain("clash");
  });

  test("withWorkNow (blimpd sessions --json, run once) waits for the checkouts, so the first list has them, and looks up no PRs", async () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), "blimp-work-")));
    const repo = join(tmp, "now-repo");
    mkdirSync(repo);
    Bun.spawnSync(["git", "init", "-q", "-b", "feat"], { cwd: repo });
    const rows = [
      { name: "a", transcript: "/t/a", git: { cwd: repo, branch: "feat" } },
      { name: "b", transcript: "/t/b", git: { cwd: repo, branch: "feat" } },
    ];
    const out = await withWorkNow(rows, NOW);
    expect(out[0].work).toEqual({ branch: "feat", root: repo });
    expect(out[1].work).toEqual({ branch: "feat", root: repo });
    rmSync(tmp, { recursive: true, force: true });
  });

  test("a session in a linked worktree also says the repo's main folder, so it can be named by its project", async () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), "blimp-work-")));
    const repo = join(tmp, "web");
    const wt = join(tmp, "web-eng-12");
    mkdirSync(repo);
    const git = (cwd: string, ...args: string[]) => Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd });
    git(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "a.txt"), "a");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "a");
    git(repo, "worktree", "add", "-q", wt, "-b", "eng-12");
    const out = await withWorkNow([{ name: "a", git: { cwd: wt, branch: "eng-12" } }, { name: "b", git: { cwd: repo, branch: "main" } }], NOW);
    expect(out[0].work).toEqual({ branch: "eng-12", root: wt, worktree: true, main: repo });
    expect(out[1].work).toEqual({ branch: "main", root: repo });
    rmSync(tmp, { recursive: true, force: true });
  });
});
