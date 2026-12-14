// Shared test harness for blimpd server integration tests.
// Starts a real blimpd on a temp socket with isolated fake shells/bins and cleans up every zmx session on exit.

import { afterAll, beforeAll } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { parseZmxList, zmxPath } from "../../src/sessions";

export function pathWithout(pathEnv: string | undefined, binDir: string, exclude: string): string {
  return (pathEnv ?? "")
    .split(":")
    .filter(Boolean)
    .map((d, i) => {
      if (!existsSync(join(d, exclude))) return d;
      const shadow = join(binDir, `shadow-${i}`);
      if (!existsSync(shadow)) {
        mkdirSync(shadow, { recursive: true });
        for (const entry of readdirSync(d)) {
          if (entry !== exclude) symlinkSync(join(d, entry), join(shadow, entry));
        }
      }
      return shadow;
    })
    .join(":");
}

export function createServerHarness(prefix = "server") {
  const tmp = mkdtempSync(join(tmpdir(), `blimp-${prefix}-`));
  const sock = join(tmp, "blimpd.sock");
  // CODEX_HOME and ANTIGRAVITY_APP_DATA_DIR too: blimpd must not read the host's real Codex or Antigravity sessions.
  const env: Record<string, string | undefined> = {
    ...process.env,
    BLIMPD_SOCKET: sock,
    CLAUDE_CONFIG_DIR: join(tmp, "claude"),
    CODEX_HOME: join(tmp, "codex"),
    ANTIGRAVITY_APP_DATA_DIR: join(tmp, "antigravity"),
  };
  delete env.ZMX_SESSION; // inside zmx, `zmx attach` would switch sessions instead of creating one
  const tag = `blimptest-${process.pid}`;
  const made: string[] = [];
  let server: ReturnType<typeof Bun.spawn>;
  let token = "";
  // Files tests need a folder inside the real home; it's removed afterwards.
  const homeDir = realpathSync(mkdtempSync(join(homedir(), ".blimptest-")));

  const zmx = (...args: string[]) => Bun.spawnSync([zmxPath(), ...args], { env, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  const zmxNames = () => parseZmxList(zmx("list").stdout.toString()).map((s) => s.name);

  async function until<T>(f: () => T | Promise<T>, what: string, ms = 5000): Promise<T> {
    const end = Date.now() + ms;
    for (;;) {
      const v = await f();
      if (v) return v;
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      await Bun.sleep(25);
    }
  }

  // What a stand-in has read into `file`, once keys typed at it stop coming: a loop that types until the
  // screen shows the change can have one more key on its way (a busy machine, tests running side by side).
  async function settled(file: string): Promise<string> {
    let last = readFileSync(file, "utf8");
    await until(async () => {
      await Bun.sleep(300);
      const now = readFileSync(file, "utf8");
      const same = now === last;
      last = now;
      return same;
    }, `the keys typed into ${file} to stop coming`);
    return last;
  }

  // A zmx session running sh (or cmd). No pipes: the session daemon would inherit them.
  async function shSession(suffix: string, cmd = ["sh"]): Promise<string> {
    const name = `${tag}-${suffix}`;
    made.push(name);
    Bun.spawnSync([zmxPath(), "attach", name, ...cmd], { env, cwd: tmp, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    await until(() => zmxNames().includes(name), `zmx session ${name}`);
    return name;
  }

  const api = (path: string, init: RequestInit = {}, auth = true) =>
    fetch(`http://blimpd${path}`, {
      ...init,
      unix: sock,
      headers: { ...(auth ? { Authorization: `Bearer ${token}` } : {}), ...(init.headers as any) },
    } as any);

  // A WebSocket that records everything it gets.
  function socket(path: string) {
    const ws = new WebSocket(`ws+unix://${sock}:${path}${path.includes("?") ? "&" : "?"}token=${token}`);
    ws.binaryType = "arraybuffer";
    const s = { ws, text: "", messages: [] as any[], closed: undefined as undefined | { code: number; reason: string } };
    ws.onmessage = (e) => {
      if (typeof e.data === "string") s.messages.push(JSON.parse(e.data));
      else s.text += new TextDecoder().decode(e.data);
    };
    ws.onclose = (e) => (s.closed = { code: e.code, reason: e.reason });
    const opened = new Promise<typeof s>((res, rej) => {
      ws.onopen = () => res(s);
      ws.onerror = () => rej(new Error(`websocket ${path} failed`));
    });
    return opened;
  }

  const type = (ws: WebSocket, keys: string) => ws.send(new TextEncoder().encode(keys));
  // A screen's text with its line ends taken out: a long line (macOS has a long temp folder path) wraps on the screen.
  const flat = (text: string) => text.replace(/\r?\n/g, "");
  // A busy session can be listed as unreachable, with no pid or client count: that's not 0 clients.
  const clients = (name: string) => parseZmxList(zmx("list").stdout.toString()).find((s) => s.name === name && s.pid > 0)?.clients;

  // blimpd's commands, as a session runs them, against this test's blimpd.
  const mainTs = join(import.meta.dir, "..", "..", "src", "main.ts");
  async function cli(args: string[], extra: Record<string, string> = {}) {
    const p = Bun.spawn(["bun", mainTs, ...args], { env: { ...env, ...extra }, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { code, out: out.trim(), err: err.trim() };
  }

  // POST /sessions runs `$SHELL -l -i -c 'exec claude "$@"' claude`. This stand-in for the login shell
  // runs such a script with sh (blimpd's lookup too), after $BLIMP_TEST_PROFILE as a login profile
  // when there is one, and is a plain shell that echoes input otherwise. The scripts find the stand-ins for claude and codex
  // below, first on PATH: they print the terminal size they were started with, their arguments and
  // the GLM settings they got, then echo input, so no real Claude starts. Given --worktree <name>, they make
  // <here>/.claude/worktrees/<name> as Claude does, except names that ask them to end at once instead (after a second, as
  // Claude takes to load; quicker, zmx would refuse the start): gone-* with nothing said, refused-* after
  // Claude's own error line.
  const fakeShell = join(tmp, "fake-shell");
  writeFileSync(
    fakeShell,
    `#!/bin/sh
[ "$1" = -l ] && shift
[ "$1" = -i ] && shift
[ -n "$BLIMP_TEST_PROFILE" ] && [ -f "$BLIMP_TEST_PROFILE" ] && . "$BLIMP_TEST_PROFILE"
[ "$1" = -c ] && shift && exec /bin/sh -c "$@"
echo "fake-shell size=$(stty size)"
exec cat
`,
  );
  chmodSync(fakeShell, 0o755);
  const fakeBin = join(tmp, "bin");
  mkdirSync(fakeBin);
  for (const cmd of ["claude", "codex"]) {
    writeFileSync(
      join(fakeBin, cmd),
      `#!/bin/sh
echo "fake-${cmd} size=$(stty size)"
echo "args:[$*]"
echo "url=$ANTHROPIC_BASE_URL zaitoken=\${BLIMP_ZAI_TOKEN-unset} window=\${CLAUDE_CODE_MAX_CONTEXT_TOKENS-unset}"
echo "model=$ANTHROPIC_MODEL fast=$ANTHROPIC_DEFAULT_HAIKU_MODEL apikey=\${ANTHROPIC_API_KEY-unset} custom=$CUSTOM_VAR"
[ -n "$ANTHROPIC_AUTH_TOKEN" ] && [ "$ANTHROPIC_AUTH_TOKEN" = "$(cat "$HOME/.config/zai/key")" ] && echo "token=from-key-file"
wt=; prev=; for a; do [ "$a" = -- ] && break; [ "$prev" = --worktree ] && wt=$a; prev=$a; done
case "$wt" in
  "") ;;
  gone-*) sleep 1; exit 0 ;;
  refused-*) echo "Error creating worktree: Workspace trust not yet accepted for $PWD"; sleep 1; exit 1 ;;
  *) mkdir -p ".claude/worktrees/$wt" ;;
esac
exec cat
`,
    );
    chmodSync(join(fakeBin, cmd), 0o755);
  }

  // A stand-in gh: `gh pr list --head <branch> …` lists one pull request naming the folder it ran in and the branch.
  writeFileSync(
    join(fakeBin, "gh"),
    `#!/bin/sh
[ "$1 $2 $3" = "pr list --head" ] || exit 1
printf '[{"number":7,"title":"in %s for %s","state":"OPEN","url":"https://github.com/o/r/pull/7"}]\\n' "$(basename "$(pwd)")" "$4"
`,
  );
  chmodSync(join(fakeBin, "gh"), 0o755);

  beforeAll(async () => {
    // No naming here: the stand-in claude above isn't one that answers with a name (see "names").
    writeFileSync(join(tmp, "config.json"), JSON.stringify({ names: false }));
    server = Bun.spawn(["bun", mainTs, "serve"], {
      env: { ...env, SHELL: fakeShell, PATH: `${fakeBin}:${env.PATH}` },
      stdout: "pipe",
      stderr: "inherit",
    });
    await until(() => {
      try {
        return statSync(sock).isSocket() && (token = readFileSync(join(tmp, "token"), "utf8").trim());
      } catch {
        return false;
      }
    }, "blimpd to start");
  });

  // More than the default 5 s: this many zmx kills take longer. All at once: one takes about half a
  // second, and one after another the 70-odd sessions ran past the limit and stayed on.
  afterAll(async () => {
    server?.kill();
    // --force: a session flooding its terminal (`yes`) is too busy to answer a plain kill, and stayed on.
    await Promise.all(made.map((name) => Bun.spawn([zmxPath(), "kill", name, "--force"], { env, stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exited));
    rmSync(tmp, { recursive: true, force: true });
    rmSync(homeDir, { recursive: true, force: true });
  }, 30000);

  return {
    tmp,
    sock,
    env,
    tag,
    made,
    homeDir,
    fakeShell,
    fakeBin,
    mainTs,
    zmx,
    zmxNames,
    until,
    settled,
    shSession,
    api,
    socket,
    type,
    flat,
    clients,
    cli,
    getToken: () => token,
  };
}
