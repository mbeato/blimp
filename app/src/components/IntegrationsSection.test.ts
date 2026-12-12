import { expect, test } from "bun:test";
import { buildIntegrationInput, formatArgs, formatTestSummary, formFromIntegration, parseArgs } from "./IntegrationsSection";

test("parseArgs splits whitespace and preserves quoted and escaped tokens", () => {
  expect(parseArgs("")).toEqual([]);
  expect(parseArgs("   \t\n  ")).toEqual([]);
  expect(parseArgs("-y @modelcontextprotocol/server-memory")).toEqual(["-y", "@modelcontextprotocol/server-memory"]);
  expect(parseArgs(`--root "/tmp/my dir" --tag 'hello world'`)).toEqual(["--root", "/tmp/my dir", "--tag", "hello world"]);
  expect(parseArgs(`--mode="hello world" --single='a b'`)).toEqual(["--mode=hello world", "--single=a b"]);
  expect(parseArgs(String.raw`--escaped\ space "a\"b\\c"`)).toEqual(["--escaped space", 'a"b\\c']);
  expect(parseArgs(`"" ''`)).toEqual(["", ""]);
});

test("formatArgs round-trips args with spaces and quotes through parseArgs", () => {
  const cases = [
    [],
    ["-y", "@scope/pkg"],
    ["--dir", "/tmp/my dir", 'a"b', "c'd", ""],
  ];
  for (const args of cases) {
    expect(parseArgs(formatArgs(args))).toEqual(args);
  }
});

test("formatTestSummary formats singular and plural tool counts", () => {
  expect(formatTestSummary({ ok: true, tools: 0, names: [] })).toBe("Connected — 0 tools");
  expect(formatTestSummary({ ok: true, tools: 1, names: ["only"] })).toBe("Connected — 1 tool");
  expect(formatTestSummary({ ok: true, tools: 2, names: ["echo", "ping"] })).toBe("Connected — 2 tools");
  expect(formatTestSummary({ ok: true, tools: 14, names: ["a", "b"] })).toBe("Connected — 14 tools");
});

test("buildIntegrationInput builds http add payload and omits empty optional secrets", () => {
  const form = formFromIntegration();
  form.id = " zapier ";
  form.url = " https://mcp.zapier.com/mcp ";
  form.headerRows = [{ name: "", value: "" }];

  expect(buildIntegrationInput(form)).toEqual({
    ok: true,
    id: "zapier",
    input: {
      kind: "http",
      url: "https://mcp.zapier.com/mcp",
    },
  });

  form.bearerToken = "tok-123";
  form.headerRows = [{ name: " X-Api-Key ", value: "sec-456" }];
  expect(buildIntegrationInput(form)).toEqual({
    ok: true,
    id: "zapier",
    input: {
      kind: "http",
      url: "https://mcp.zapier.com/mcp",
      bearerToken: "tok-123",
      headers: { "X-Api-Key": "sec-456" },
    },
  });
});

test("buildIntegrationInput preserves untouched secrets on http edit and supports clearing/removing", () => {
  const existing = {
    id: "zapier",
    kind: "http" as const,
    enabled: true,
    url: "https://mcp.example.com/v1",
    hasBearerToken: true,
    headerNames: ["X-Auth", "X-Region"],
    updatedAt: 1,
  };

  // Editing URL without typing a new token omits bearerToken so server preserves it.
  const keepForm = formFromIntegration(existing);
  keepForm.url = "https://mcp.example.com/v2";
  expect(buildIntegrationInput(keepForm)).toEqual({
    ok: true,
    id: "zapier",
    input: {
      kind: "http",
      url: "https://mcp.example.com/v2",
    },
  });

  // Clearing bearer token and removing one header while replacing the other.
  const clearForm = formFromIntegration(existing);
  clearForm.clearBearerToken = true;
  clearForm.removedHeaders = ["X-Auth", "X-Region"];
  clearForm.headerRows = [{ name: "X-Region", value: "eu-west-1" }];
  expect(buildIntegrationInput(clearForm)).toEqual({
    ok: true,
    id: "zapier",
    input: {
      kind: "http",
      url: "https://mcp.example.com/v1",
      clearBearerToken: true,
      headers: { "X-Region": "eu-west-1" },
      removeHeaders: ["X-Auth"],
    },
  });
});

test("buildIntegrationInput builds stdio payload with parsed args, new env, and removeEnv", () => {
  const existing = {
    id: "local-fs",
    kind: "stdio" as const,
    enabled: false,
    command: "bun",
    args: ["server.ts", "--label", "hello world"],
    envNames: ["OLD_KEY", "KEEP_KEY"],
    updatedAt: 2,
  };

  const form = formFromIntegration(existing);
  expect(form.mode).toBe("edit");
  expect(parseArgs(form.argsText)).toEqual(["server.ts", "--label", "hello world"]);

  form.removedEnv = ["OLD_KEY"];
  form.envRows = [{ name: "NEW_KEY", value: "val-1" }];
  expect(buildIntegrationInput(form)).toEqual({
    ok: true,
    id: "local-fs",
    input: {
      kind: "stdio",
      command: "bun",
      args: ["server.ts", "--label", "hello world"],
      env: { NEW_KEY: "val-1" },
      removeEnv: ["OLD_KEY"],
    },
  });
});

test("buildIntegrationInput validates required fields and incomplete key-value rows", () => {
  const emptyId = formFromIntegration();
  emptyId.url = "https://mcp.example.com";
  expect(buildIntegrationInput(emptyId)).toEqual({ ok: false, error: "Integration name is required." });

  const emptyUrl = formFromIntegration();
  emptyUrl.id = "zapier";
  expect(buildIntegrationInput(emptyUrl)).toEqual({ ok: false, error: "Endpoint URL is required." });

  const missingHeaderVal = formFromIntegration();
  missingHeaderVal.id = "zapier";
  missingHeaderVal.url = "https://mcp.example.com";
  missingHeaderVal.headerRows = [{ name: "X-Key", value: "" }];
  expect(buildIntegrationInput(missingHeaderVal)).toEqual({ ok: false, error: 'Enter a value for header "X-Key".' });

  const missingEnvName = formFromIntegration();
  missingEnvName.id = "local";
  missingEnvName.kind = "stdio";
  missingEnvName.command = "npx";
  missingEnvName.envRows = [{ name: "", value: "secret" }];
  expect(buildIntegrationInput(missingEnvName)).toEqual({ ok: false, error: "Enter a name for every environment variable." });
});
