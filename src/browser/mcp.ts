// The MCP servers sessions get, in two config files: <socket dir>/mcp.json has blimp's own, `blimpd visuals-mcp`
// (the show tool, visuals/mcp.ts); <socket dir>/browser/mcp.json has that and the browser's, `blimpd browser-mcp`:
// Google's Chrome DevTools MCP connected to the gate. Every session gets the first, and the second instead when the
// browser is ready (a Chrome, npx and the gate up), so a server without them never names an MCP that can't start.
// browser-mcp works out the rest where it runs: the session from ZMX_SESSION (zmx sets it in every session), the
// gate's port from the port file, and the gate's key.
//
// The key: a web page in the server's Chrome runs as you, so the gate's uid check lets it in; it
// can't read the key file. The key goes in the MCP's argument list (the MCP takes no other way),
// which other users could see in ps, but they can't pass the uid check.

import { randomBytes } from "node:crypto";
import { accessSync, chmodSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { enabledIntegrations, type IntegrationRecord } from "../integrations/store";
import { blimpDir, parseZmxList, realDir, zmxListAsync } from "../sessions";
import { runBrowserProxy } from "./proxy";

export const MCP_VERSION = "1.16.0";
export const MCP_PACKAGE = `chrome-devtools-mcp@${MCP_VERSION}`;

export const browserDir = () => join(blimpDir(), "browser");
export const mcpConfigPath = () => join(blimpDir(), "mcp.json");
export const browserMcpConfigPath = () => join(browserDir(), "mcp.json");
export const portFile = () => join(browserDir(), "port");
const keyFile = () => join(browserDir(), "key");

// The gate's key: made once (32 random bytes as hex), readable only by you.
export function gateKey(): string {
  let key = "";
  try {
    key = readFileSync(keyFile(), "utf8").trim();
  } catch {}
  if (!/^[0-9a-f]{64}$/.test(key)) writeFileSync(keyFile(), (key = randomBytes(32).toString("hex")) + "\n", { mode: 0o600 });
  chmodSync(keyFile(), 0o600);
  return key;
}

// This blimpd, as a command: the built binary, or bun and the script while developing.
export const selfCommand = (): string[] => (Bun.main.startsWith("/$bunfs/") ? [process.execPath] : [process.execPath, Bun.main]);

export function mcpConfig(self: string[], browser: boolean, integrations: IntegrationRecord[] = enabledIntegrations()): string {
  const server = (sub: string, ...extra: string[]) => ({ command: self[0], args: [...self.slice(1), sub, ...extra] });
  const extra: Record<string, { command: string; args: string[] }> = {};
  for (const i of integrations) extra[i.id] = server("integration-mcp", i.id);
  return (
    JSON.stringify(
      {
        mcpServers: {
          blimp: server("visuals-mcp"),
          ...(browser && { "blimp-browser": server("browser-mcp") }),
          ...extra,
        },
      },
      null,
      2,
    ) + "\n"
  );
}

// Written when blimpd starts (blimp's only) and again once the gate is up (blimp's and the browser's).
export const writeMcpConfig = (browser: boolean, integrations: IntegrationRecord[] = enabledIntegrations()) => {
  const file = browser ? browserMcpConfigPath() : mcpConfigPath();
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.tmp-${randomBytes(6).toString("hex")}`);
  try {
    writeFileSync(tmp, mcpConfig(selfCommand(), browser, integrations), { mode: 0o600, flag: "wx" });
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
};

// Flags passed to chrome-devtools-mcp@1.16.0: connected to the gate for this session, with no
// telemetry, no noisy performance/memory/comment tools, background new pages, vision click_at, and
// bounded JPEG screenshots.
export function mcpServerArgs(port: number, session: string, key: string): string[] {
  return [
    "--wsEndpoint",
    `ws://127.0.0.1:${port}/s/${encodeURIComponent(session)}?key=${key}`,
    "--no-usage-statistics",
    "--no-performance-crux",
    "--no-category-performance",
    "--no-category-memory",
    "--no-devtools-comments",
    "--backgroundNewPages",
    "--experimentalVision",
    "--screenshotFormat",
    "jpeg",
    "--screenshotQuality",
    "75",
    "--screenshotMaxWidth",
    "1440",
    "--screenshotMaxHeight",
    "1080",
  ];
}

// What npx runs: the MCP, at the gate, as this session.
export const mcpArgs = (port: number, session: string, key: string) => [
  "-y",
  MCP_PACKAGE,
  ...mcpServerArgs(port, session, key),
];

function isExecutableFile(p: string): boolean {
  try {
    if (!statSync(p).isFile()) return false;
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findInstalledMcpBin(nodeModulesDir: string): string | null {
  try {
    const pkgPath = join(nodeModulesDir, "chrome-devtools-mcp", "package.json");
    if (!existsSync(pkgPath)) return null;
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    if (pkg?.name !== "chrome-devtools-mcp" || pkg?.version !== MCP_VERSION) return null;
    const binPath = join(nodeModulesDir, ".bin", "chrome-devtools-mcp");
    return isExecutableFile(binPath) ? binPath : null;
  } catch {
    return null;
  }
}

// Resolves a pre-installed chrome-devtools-mcp binary when available to skip `npx -y` cold starts.
export function resolveMcpCommand(
  port: number,
  session: string,
  key: string,
  opts?: { home?: string; browserDir?: string; binOverride?: string },
): string[] {
  const serverArgs = mcpServerArgs(port, session, key);
  const override = opts?.binOverride ?? process.env.BLIMP_BROWSER_MCP_BIN;
  if (override && isExecutableFile(override)) {
    return [override, ...serverArgs];
  }

  const localBin = findInstalledMcpBin(join(opts?.browserDir ?? browserDir(), "mcp-bin", "node_modules"));
  if (localBin) return [localBin, ...serverArgs];

  const npxRoot = join(opts?.home ?? homedir(), ".npm", "_npx");
  try {
    for (const entry of readdirSync(npxRoot).sort()) {
      const bin = findInstalledMcpBin(join(npxRoot, entry, "node_modules"));
      if (bin) return [bin, ...serverArgs];
    }
  } catch {}

  return ["npx", "-y", MCP_PACKAGE, ...serverArgs];
}

function bestEffortCwd(): string | undefined {
  try {
    return realDir(process.cwd());
  } catch {
    return undefined;
  }
}

async function resolveSessionFolder(session: string): Promise<string | undefined> {
  try {
    const z = parseZmxList(await zmxListAsync()).find((s) => s.name === session);
    if (z?.dir) return realDir(z.dir);
  } catch {}
  return bestEffortCwd();
}

// `blimpd browser-mcp`: speaks MCP on stdin and stdout through the agent-first proxy.
export async function runBrowserMcp(): Promise<number> {
  const session = process.env.ZMX_SESSION;
  if (!session) {
    console.error("blimpd browser-mcp: this runs inside a blimp session (ZMX_SESSION isn't set)");
    return 1;
  }
  let port = 0;
  try {
    port = Number(readFileSync(portFile(), "utf8").trim());
  } catch {}
  if (!port) {
    console.error("blimpd browser-mcp: blimpd isn't serving the browser (no port file)");
    return 1;
  }

  const cmd = resolveMcpCommand(port, session, gateKey());
  let p: ReturnType<typeof Bun.spawn<"pipe", "pipe", "inherit">>;
  try {
    p = Bun.spawn(cmd, { stdio: ["pipe", "pipe", "inherit"] });
  } catch (e) {
    console.error(`blimpd browser-mcp: failed to start "${cmd[0]}": ${(e as Error).message}`);
    return 1;
  }

  let childExited = false;
  void p.exited.finally(() => {
    childExited = true;
  });

  const ac = new AbortController();
  let killing: Promise<void> | undefined;
  const terminateChild = (sig: NodeJS.Signals = "SIGTERM") => {
    killing ??= (async () => {
      ac.abort();
      try {
        p.kill(sig);
      } catch {}
      const exited = await Promise.race([p.exited.then(() => true).catch(() => true), Bun.sleep(500).then(() => false)]);
      if (!exited) {
        try {
          p.kill("SIGKILL");
        } catch {}
      }
    })();
    return killing;
  };

  const sigs = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
  const listeners = sigs.map((sig) => {
    const fn = () => {
      void terminateChild(sig);
    };
    process.on(sig, fn);
    return [sig, fn] as const;
  });

  try {
    await runBrowserProxy({
      upstreamStdin: p.stdin,
      upstreamStdout: p.stdout,
      upstreamExited: p.exited,
      folder: await resolveSessionFolder(session),
      tabsFile: join(browserDir(), "tabs.json"),
      tempDir: join(browserDir(), "snapshots"),
      signal: ac.signal,
    });
    const exitedCleanly = await Promise.race([p.exited.then(() => true).catch(() => true), Bun.sleep(1000).then(() => false)]);
    if (!exitedCleanly) {
      await terminateChild("SIGTERM");
    }
    return await p.exited;
  } finally {
    if (!childExited) {
      await terminateChild("SIGTERM");
    }
    for (const [sig, fn] of listeners) process.off(sig, fn);
  }
}
