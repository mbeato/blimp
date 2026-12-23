import { describe, expect, test } from "bun:test";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseXResponse, readX, readXaiKey, removeXaiKey, runXaiKey, saveXaiKey, XAI_MODEL, XAI_RESPONSES, xaiFile } from "../src/feed/x";
import { fakeGet } from "./feed-fake";

const dir = mkdtempSync(join(tmpdir(), "blimp-feed-x-"));
const now = Date.parse("2026-12-23T15:00:00Z");

describe("xai key management", () => {
  test("saves key at 0600, reads it back, removes it, and falls back to XAI_API_KEY", () => {
    const sub = mkdtempSync(join(dir, "k-"));
    const prev = process.env.XAI_API_KEY;
    delete process.env.XAI_API_KEY;
    try {
      expect(readXaiKey(xaiFile(sub))).toBeUndefined();
      expect(runXaiKey(["short"], sub)).toBe(1);
      expect(runXaiKey(["xai-test-key-1234567890"], sub)).toBe(0);
      expect(statSync(xaiFile(sub)).mode & 0o777).toBe(0o600);
      expect(readXaiKey(xaiFile(sub))).toBe("xai-test-key-1234567890");
      expect(runXaiKey(["--remove"], sub)).toBe(0);
      expect(readXaiKey(xaiFile(sub))).toBeUndefined();

      process.env.XAI_API_KEY = "xai-env-key-9876543210";
      expect(readXaiKey(xaiFile(sub))).toBe("xai-env-key-9876543210");
      saveXaiKey("xai-file-key-1111111111", xaiFile(sub));
      expect(readXaiKey(xaiFile(sub))).toBe("xai-file-key-1111111111");
      removeXaiKey(xaiFile(sub));
    } finally {
      if (prev === undefined) delete process.env.XAI_API_KEY;
      else process.env.XAI_API_KEY = prev;
    }
  });
});

describe("parseXResponse", () => {
  test("parses JSON from output_text or nested output blocks, normalizes twitter.com to x.com, dedupes, and drops invalid URLs", () => {
    const items = [
      { url: "https://twitter.com/karpathy/status/12345?s=20", author: "@karpathy", title: "New agent insight", summary: "Detailed breakdown of coding agents." },
      { url: "https://x.com/Karpathy/status/12345", author: "@Karpathy", title: "Duplicate case", summary: "Should be skipped by status id." },
      { url: "https://x.com/openai/status/67890", author: "openai", title: "Model launch", summary: "Ships faster reasoning." },
      { url: "https://x.com/openai", author: "@openai", title: "Profile only", summary: "Not a status." },
      { url: "https://evil.example/openai/status/999", author: "@x", title: "Wrong host", summary: "Reject." },
    ];
    const fromTop = parseXResponse({ output_text: "```json\n" + JSON.stringify(items) + "\n```" });
    expect(fromTop).toEqual([
      {
        kind: "x",
        source: "X",
        rank: 1,
        url: "https://x.com/karpathy/status/12345",
        title: "New agent insight",
        text: "@karpathy: Detailed breakdown of coding agents.",
      },
      {
        kind: "x",
        source: "X",
        rank: 2,
        url: "https://x.com/openai/status/67890",
        title: "Model launch",
        text: "@openai: Ships faster reasoning.",
      },
    ]);

    const fromNested = parseXResponse({
      output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify([items[2]]) }] }],
    });
    expect(fromNested).toHaveLength(1);
    expect(fromNested[0].url).toBe("https://x.com/openai/status/67890");
    expect(parseXResponse({ output_text: "[]" })).toEqual([]);
    expect(() => parseXResponse({})).toThrow("invalid X search response");
    expect(() => parseXResponse({ output_text: "not json" })).toThrow("invalid X search response");
  });
});

describe("readX", () => {
  test("calls Grok Responses API with x_search tool, date range, max_turns, and 45s timeout", async () => {
    let seenUrl = "";
    let seenInit: any;
    const get = async (url: string, init?: any) => {
      seenUrl = url;
      seenInit = init;
      return {
        status: 200,
        type: "application/json",
        text: JSON.stringify({
          output_text: JSON.stringify([
            { url: "https://x.com/anthropicai/status/555", author: "@AnthropicAI", title: "Claude update", summary: "New tool use improvements." },
          ]),
        }),
      };
    };
    const found = await readX(get, "xai-secret-key-123456", now);
    expect(seenUrl).toBe(XAI_RESPONSES);
    expect(seenInit.method).toBe("POST");
    expect(seenInit.headers.Authorization).toBe("Bearer xai-secret-key-123456");
    expect(seenInit.timeoutMs).toBe(45_000);
    const body = JSON.parse(seenInit.body);
    expect(body.model).toBe(XAI_MODEL);
    expect(body.max_turns).toBe(2);
    expect(body.tools).toEqual([{ type: "x_search", from_date: "2026-12-21", to_date: "2026-12-24" }]);
    expect(found).toEqual([
      {
        kind: "x",
        source: "X",
        rank: 1,
        url: "https://x.com/anthropicai/status/555",
        title: "Claude update",
        text: "@AnthropicAI: New tool use improvements.",
      },
    ]);
  });

  test("maps auth and rate-limit errors to clean FeedErrors", async () => {
    await expect(readX(fakeGet({ [XAI_RESPONSES]: 401 }).get, "xai-bad-key-123456", now)).rejects.toThrow("key rejected");
    await expect(readX(fakeGet({ [XAI_RESPONSES]: 429 }).get, "xai-bad-key-123456", now)).rejects.toThrow("rate limited");
  });
});
