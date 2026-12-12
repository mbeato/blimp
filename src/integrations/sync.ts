// Syncs enabled integrations to all four harnesses without copying secrets into any harness config:
// - Claude Code / GLM: ~/.blimp/mcp.json and ~/.blimp/browser/mcp.json (via browser/mcp.ts)
// - Codex: -c mcp_servers.<id>... CLI flags (via kinds.ts)
// - Antigravity (agy): ~/.gemini/config/plugins/blimp-integrations/{plugin.json,mcp_config.json}

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { browserMcpConfigPath, selfCommand, writeMcpConfig } from "../browser/mcp";
import { enabledIntegrations, type IntegrationRecord } from "./store";

export const antigravityPluginDir = (home = homedir()) => join(home, ".gemini", "config", "plugins", "blimp-integrations");

function writeAtomic(file: string, text: string) {
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.tmp-${randomBytes(6).toString("hex")}`);
  try {
    writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

export function syncAntigravityPlugin(self: string[], enabled: IntegrationRecord[], home = homedir()) {
  const dir = antigravityPluginDir(home);
  if (!existsSync(join(home, ".gemini", "config")) && !existsSync(dir)) return;

  writeAtomic(join(dir, "plugin.json"), JSON.stringify({ name: "blimp-integrations" }, null, 2) + "\n");

  const mcpServers: Record<string, { command: string; args: string[] }> = {};
  for (const i of enabled) {
    mcpServers[i.id] = { command: self[0], args: [...self.slice(1), "integration-mcp", i.id] };
  }
  writeAtomic(join(dir, "mcp_config.json"), JSON.stringify({ mcpServers }, null, 2) + "\n");
}

export function codexIntegrationArgs(self: string[], enabled: IntegrationRecord[]): string[] {
  const [cmd, ...rest] = self;
  const args: string[] = [];
  for (const i of enabled) {
    args.push(
      "-c",
      `mcp_servers.${i.id}.command=${JSON.stringify(cmd)}`,
      "-c",
      `mcp_servers.${i.id}.args=${JSON.stringify([...rest, "integration-mcp", i.id])}`,
      "-c",
      `mcp_servers.${i.id}.env_vars=["ZMX_SESSION","BLIMPD_SOCKET"]`,
    );
  }
  return args;
}

export function syncIntegrations(opts?: { browser?: boolean; home?: string; file?: string }) {
  const enabled = enabledIntegrations(opts?.file);
  writeMcpConfig(false, enabled);
  if (opts?.browser || existsSync(browserMcpConfigPath())) {
    writeMcpConfig(true, enabled);
  }
  syncAntigravityPlugin(selfCommand(), enabled, opts?.home);
}
