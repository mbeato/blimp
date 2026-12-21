// Shared integrations in Settings: write-only secrets for Remote HTTP and Local stdio MCP servers,
// live Test connection, preserving untouched secrets on Edit, toggle enable/disable, and Remove.

import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, test } from "@playwright/test";
import { cspViolations, e2e, openApp } from "./helpers";

const REMOTE_ID = `e2e-remote-${process.pid}`;
const LOCAL_ID = `e2e-local-${process.pid}`;
const BEARER = "e2e-secret-token";
const HEADER_NAME = "X-Custom-Secret";
const HEADER_VALUE = "e2e-header-secret";
const ENV_NAME = "LOCAL_SECRET";
const ENV_VALUE = "e2e-stdio-secret";

let httpServer: Server | null = null;
let tempDir: string | null = null;

test.afterAll(async () => {
  // Clean up any leftover test integrations if an assertion failed mid-test.
  try {
    const { base, token } = e2e();
    for (const id of [REMOTE_ID, LOCAL_ID]) {
      await fetch(`${base}/integrations/${encodeURIComponent(id)}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}` },
      }).catch(() => {});
    }
  } catch {}
  if (httpServer) {
    await new Promise<void>((resolve) => httpServer!.close(() => resolve()));
    httpServer = null;
  }
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = null;
  }
});

function startFakeHttpMcp(): Promise<{ port: number; hits: string[] }> {
  const hits: string[] = [];
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      if (req.method !== "POST") {
        res.writeHead(405).end();
        return;
      }
      if (req.headers.authorization !== `Bearer ${BEARER}` || req.headers[HEADER_NAME.toLowerCase()] !== HEADER_VALUE) {
        res.writeHead(401, { "Content-Type": "text/plain" }).end("unauthorized");
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const msg = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id?: number | string; method?: string };
        hits.push(`${req.url} ${msg.method}`);
        if (msg.method === "initialize") {
          res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": "e2e-sess" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "fake-http-mcp", version: "1" } },
            }),
          );
          return;
        }
        if (msg.method === "notifications/initialized") {
          res.writeHead(202).end();
          return;
        }
        if (msg.method === "tools/list") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { tools: [{ name: "echo" }, { name: "ping" }] },
            }),
          );
          return;
        }
        res.writeHead(400).end();
      });
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      httpServer = server;
      const { port } = server.address() as { port: number };
      resolve({ port, hits });
    });
  });
}

test("Settings > Integrations adds, tests, edits preserving secrets, toggles, and removes Remote and Local MCPs", async ({ page }) => {
  const { port, hits } = await startFakeHttpMcp();
  tempDir = mkdtempSync(join(tmpdir(), "blimp-e2e-integ-"));
  const stdioScript = join(tempDir, "fake-mcp.mjs");
  writeFileSync(
    stdioScript,
    [
      'import { createInterface } from "node:readline";',
      `if (process.env.${ENV_NAME} !== ${JSON.stringify(ENV_VALUE)}) { console.error("missing secret env"); process.exit(2); }`,
      'if (!process.argv.includes("hello world")) { console.error("missing quoted arg"); process.exit(3); }',
      "const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });",
      'rl.on("line", (line) => {',
      "  if (!line.trim()) return;",
      "  const msg = JSON.parse(line);",
      '  if (msg.method === "initialize") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "fake-stdio", version: "1" } } }) + "\\n");',
      '  } else if (msg.method === "tools/list") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "local_echo" }] } }) + "\\n");',
      "  }",
      "});",
    ].join("\n"),
  );

  await openApp(page);
  await expect(page.getByRole("navigation", { name: "Workspaces" }).getByRole("button", { name: "Open Folder", exact: true })).toBeEnabled();
  await page.getByRole("button", { name: "Settings", exact: true }).click();

  const dialog = page.locator(".dialog.settings");
  await expect(dialog).toBeVisible();
  await page.locator(".settings-nav").getByRole("button", { name: "Integrations" }).click();
  const section = dialog.locator('section[aria-label="Integrations"]');
  await expect(dialog.getByRole("heading", { name: "Integrations" })).toBeVisible();
  await expect(section.getByText(/Shared across Claude, GLM, Antigravity, and Codex/)).toBeVisible();

  // Add a Remote MCP integration with a Bearer token and custom header.
  await section.getByRole("button", { name: "Add integration" }).click();
  const form = section.locator(".integration-form");
  await expect(form.getByRole("button", { name: "Remote MCP (URL)" })).toHaveAttribute("aria-pressed", "true");
  await form.getByLabel("Integration name").fill(REMOTE_ID);
  await form.getByLabel("Endpoint URL").fill(`http://127.0.0.1:${port}/mcp`);
  await form.getByLabel("Bearer token").fill(BEARER);
  await form.getByRole("button", { name: "+ Add header" }).click();
  await form.getByLabel("Header name").fill(HEADER_NAME);
  await form.getByLabel("Header value").fill(HEADER_VALUE);
  await form.getByRole("button", { name: "Save" }).click();
  await expect(form).toHaveCount(0);

  const remoteRow = section.locator(`.integration-item[data-integration="${REMOTE_ID}"]`);
  await expect(remoteRow).toBeVisible();
  await expect(remoteRow).toContainText("Remote");
  await expect(remoteRow).toContainText(`http://127.0.0.1:${port}/mcp`);
  await expect(remoteRow).toContainText("Bearer token: Set");
  await expect(remoteRow).toContainText(`${HEADER_NAME}: Set`);

  // Secrets must never appear in the DOM or browser storage.
  expect(await dialog.innerText()).not.toContain(BEARER);
  expect(await dialog.innerText()).not.toContain(HEADER_VALUE);
  const storage = await page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }));
  expect(storage).not.toContain(BEARER);
  expect(storage).not.toContain(HEADER_VALUE);

  // Test the Remote MCP integration -> 2 tools.
  await remoteRow.getByRole("button", { name: "Test" }).click();
  await expect(remoteRow.locator(".integration-test-ok")).toContainText("Connected — 2 tools");
  expect(hits).toContain("/mcp tools/list");

  // Edit only the URL without re-typing the Bearer token or custom header -> saved secrets stay intact.
  await remoteRow.getByRole("button", { name: "Edit" }).click();
  await expect(form.getByLabel("Integration name")).toBeDisabled();
  await expect(form.getByLabel("Integration name")).toHaveValue(REMOTE_ID);
  await expect(form.getByLabel("Bearer token")).toHaveValue("");
  await expect(form.getByLabel("Bearer token")).toHaveAttribute("placeholder", "Leave blank to keep saved token");
  await expect(form).toContainText(`${HEADER_NAME}: Set`);
  await form.getByLabel("Endpoint URL").fill(`http://127.0.0.1:${port}/mcp-v2`);
  await form.getByRole("button", { name: "Save" }).click();
  await expect(form).toHaveCount(0);

  await expect(remoteRow).toContainText(`http://127.0.0.1:${port}/mcp-v2`);
  await expect(remoteRow).toContainText("Bearer token: Set");
  await expect(remoteRow).toContainText(`${HEADER_NAME}: Set`);

  await remoteRow.getByRole("button", { name: "Test" }).click();
  await expect(remoteRow.locator(".integration-test-ok")).toContainText("Connected — 2 tools");
  expect(hits).toContain("/mcp-v2 tools/list");

  // Toggle enabled off and back on.
  const toggle = remoteRow.getByRole("checkbox", { name: `Enable ${REMOTE_ID}` });
  await expect(toggle).toBeChecked();
  await toggle.uncheck();
  await expect(toggle).not.toBeChecked();
  await toggle.check();
  await expect(toggle).toBeChecked();

  // Edit to clear the bearer token -> Test fails with 401 error shown inline.
  await remoteRow.getByRole("button", { name: "Edit" }).click();
  await form.getByLabel("Clear token").check();
  await form.getByRole("button", { name: "Save" }).click();
  await expect(form).toHaveCount(0);
  await expect(remoteRow).not.toContainText("Bearer token: Set");
  await remoteRow.getByRole("button", { name: "Test" }).click();
  await expect(remoteRow.locator(".settings-error")).toContainText("401");

  // Add a Local MCP integration (command + quoted args + env var) and test it.
  await section.getByRole("button", { name: "Add integration" }).click();
  await form.getByRole("button", { name: "Local MCP (Command)" }).click();
  await form.getByLabel("Integration name").fill(LOCAL_ID);
  await form.getByLabel("Command").fill("bun");
  await form.getByLabel("Arguments").fill(`${stdioScript} --label "hello world"`);
  await form.getByRole("button", { name: "+ Add variable" }).click();
  await form.getByLabel("Variable name").fill(ENV_NAME);
  await form.getByLabel("Variable value").fill(ENV_VALUE);
  await form.getByRole("button", { name: "Save" }).click();
  await expect(form).toHaveCount(0);

  const localRow = section.locator(`.integration-item[data-integration="${LOCAL_ID}"]`);
  await expect(localRow).toBeVisible();
  await expect(localRow).toContainText("Local");
  await expect(localRow).toContainText(`${ENV_NAME}: Set`);
  expect(await dialog.innerText()).not.toContain(ENV_VALUE);

  await localRow.getByRole("button", { name: "Test" }).click();
  await expect(localRow.locator(".integration-test-ok")).toContainText("Connected — 1 tool");

  // Remove both integrations and verify they disappear cleanly.
  await remoteRow.getByRole("button", { name: "Remove" }).click();
  await expect(remoteRow).toHaveCount(0);
  await localRow.getByRole("button", { name: "Remove" }).click();
  await expect(localRow).toHaveCount(0);

  // Server file no longer lists either integration.
  const storePath = join(dirname(e2e().statusDir), "integrations.json");
  const saved = JSON.parse(readFileSync(storePath, "utf8")) as { integrations: { id: string }[] };
  expect(saved.integrations.some((i) => i.id === REMOTE_ID || i.id === LOCAL_ID)).toBe(false);

  expect(await cspViolations(page)).toEqual([]);
});

test("Settings > Integrations handles older servers returning 404 gracefully", async ({ page }) => {
  await page.route(/\/integrations$/, (route) =>
    route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: "not found" }) }),
  );
  await openApp(page);
  await expect(page.getByRole("navigation", { name: "Workspaces" }).getByRole("button", { name: "Open Folder", exact: true })).toBeEnabled();
  await page.getByRole("button", { name: "Settings", exact: true }).click();

  await page.locator(".settings-nav").getByRole("button", { name: "Integrations" }).click();
  const section = page.locator('.dialog.settings section[aria-label="Integrations"]');
  await expect(section.getByText("Update the server to manage shared integrations.")).toBeVisible();
});
