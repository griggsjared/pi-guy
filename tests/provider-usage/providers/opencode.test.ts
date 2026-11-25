import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { test } from "node:test";
import type { TestContext } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { fetchOpencodeUsage, normalizeOpencodeGoUsage } from "../../../src/provider-usage/providers/opencode.ts";

const capturedAt = 1_700_000_000_000;

test("normalizes OpenCode Go usage windows, string percentages, and reset timestamps", () => {
  const usage = normalizeOpencodeGoUsage(
    {
      usage: {
        rolling: { percent: 42, resetsAt: "2026-11-24T20:00:00.250Z", status: "ok" },
        weekly: { percent: "12.5", resetsAt: "2026-11-30T20:00:00Z" },
        monthly: { percent: 105, resetsAt: "not-a-timestamp" },
      },
      ignored: "extra-field",
    },
    capturedAt,
  );
  assert.deepEqual(usage, {
    provider: "opencode-go",
    state: "ready",
    capturedAtMs: capturedAt,
    windows: [
      { kind: "rolling", label: "5h", usedPercent: 42, resetAtMs: Date.parse("2026-11-24T20:00:00.250Z") },
      { kind: "weekly", label: "7d", usedPercent: 12.5, resetAtMs: Date.parse("2026-11-30T20:00:00Z") },
      { kind: "monthly", label: "30d", usedPercent: 100 },
    ],
  });
  assert.deepEqual(normalizeOpencodeGoUsage({ rolling: { percent: -5 } }, capturedAt)?.windows, [
    { kind: "rolling", label: "5h", usedPercent: 0 },
  ]);
  for (const invalid of [
    null,
    {},
    { usage: {} },
    { usage: { rolling: { percent: "" } } },
    { usage: { rolling: { percent: "   " } } },
    { usage: { rolling: { percent: "secret" } } },
  ]) {
    assert.equal(normalizeOpencodeGoUsage(invalid, capturedAt), undefined);
  }
});

test("tries keys from Pi auth, environment, account.json, and auth.json in order until one returns usage", async (t) => {
  setOpencodeEnv(t, { OPENCODE_API_KEY: "key-cli", OPENCODE_GO_API_KEY: "key-go" });
  t.mock.method(fs, "readFile", async (filePath: string) => {
    if (filePath.endsWith("/account.json")) {
      return JSON.stringify({
        active: { "opencode-go": "b" },
        accounts: {
          a: { serviceID: "opencode-go", credential: { key: "key-a" } },
          b: { serviceID: "opencode-go", credential: { key: "key-b" } },
          c: { serviceID: "other", credential: { key: "key-c" } },
          d: { serviceID: "other", credential: { key: "key-a" } },
          dup: { serviceID: "opencode-go", credential: { key: "key-b" } },
        },
      });
    }
    if (filePath.endsWith("/auth.json")) {
      return JSON.stringify({ "opencode-go": { key: "key-legacy" } });
    }
    throw new Error("no file");
  });

  const authorizations: string[] = [];
  let url: string | undefined;
  let redirect: RequestRedirect | undefined;
  t.mock.method(globalThis, "fetch", async (target: string | URL | Request, init?: RequestInit) => {
    url = String(target);
    redirect = init?.redirect;
    const auth = (init?.headers as Record<string, string>).Authorization!;
    authorizations.push(auth);
    if (auth === "Bearer key-cli") return new Response(JSON.stringify({ usage: {} }));
    if (auth === "Bearer key-go") return new Response("forbidden", { status: 403 });
    if (auth === "Bearer key-legacy") {
      return new Response(JSON.stringify({ usage: { rolling: { percent: 42 }, weekly: { percent: 31 } } }));
    }
    return new Response("unauthorized", { status: 401 });
  });

  const usage = await fetchOpencodeUsage(makeContext({ apiKey: "key-pi" }), new AbortController().signal);
  assert.equal(url, "https://opencode.ai/inference/go/v1/usage");
  assert.equal(redirect, "error");
  assert.deepEqual(authorizations, [
    "Bearer key-pi",
    "Bearer key-cli",
    "Bearer key-go",
    "Bearer key-b",
    "Bearer key-a",
    "Bearer key-legacy",
  ]);
  assert.deepEqual(
    usage.windows.map((window) => [window.label, window.usedPercent]),
    [
      ["5h", 42],
      ["7d", 31],
    ],
  );
});

test("reports distinct failures for missing keys, unreadable stores, non-official endpoints, and failed responses", async (t) => {
  await t.test("missing keys", async (t) => {
    setOpencodeEnv(t, {});
    t.mock.method(fs, "readFile", async () => {
      throw new Error("no file");
    });
    let fetched = false;
    t.mock.method(globalThis, "fetch", async () => {
      fetched = true;
      return new Response("{}");
    });
    await assert.rejects(
      fetchOpencodeUsage(makeContext(), new AbortController().signal),
      /OpenCode Go API key is unavailable/,
    );
    assert.equal(fetched, false);
  });

  await t.test("unreadable credential store", async (t) => {
    setOpencodeEnv(t, {});
    t.mock.method(fs, "readFile", async (filePath: string) => {
      if (filePath.endsWith("/account.json")) return "{not json";
      throw new Error("no file");
    });
    await assert.rejects(
      fetchOpencodeUsage(makeContext(), new AbortController().signal),
      /account\.json could not be read/,
    );
  });

  await t.test("non-official endpoint", async (t) => {
    setOpencodeEnv(t, { OPENCODE_API_KEY: "secret-key" });
    t.mock.method(fs, "readFile", async () => {
      throw new Error("no file");
    });
    let fetched = false;
    t.mock.method(globalThis, "fetch", async () => {
      fetched = true;
      return new Response("{}");
    });
    await assert.rejects(
      fetchOpencodeUsage(makeContext({ baseUrl: "https://evil.example.com/v1" }), new AbortController().signal),
      /not official/,
    );
    assert.equal(fetched, false);
  });

  for (const [name, response, expected] of [
    ["non-JSON 200 response", () => new Response("<html>challenge</html>", { status: 200 }), /response is invalid/],
    ["empty usage 200 response", () => new Response(JSON.stringify({ usage: {} }), { status: 200 }), /no rate limits/],
    ["forbidden 403 response", () => new Response("no go plan", { status: 403 }), /request failed \(403\)/],
    ["rejected 401 response", () => new Response("bad key", { status: 401 }), /API key was rejected/],
  ] as const) {
    await t.test(name, async (t) => {
      const secret = "opencode-secret-key";
      setOpencodeEnv(t, { OPENCODE_API_KEY: secret });
      t.mock.method(fs, "readFile", async () => {
        throw new Error("no file");
      });
      t.mock.method(globalThis, "fetch", async () => response());
      await assert.rejects(fetchOpencodeUsage(makeContext(), new AbortController().signal), (error: Error) => {
        assert.match(error.message, expected);
        assert.equal(error.message.includes(secret), false);
        return true;
      });
    });
  }
});

function setOpencodeEnv(t: TestContext, values: { OPENCODE_API_KEY?: string; OPENCODE_GO_API_KEY?: string }): void {
  const previousApiKey = process.env.OPENCODE_API_KEY;
  const previousGoKey = process.env.OPENCODE_GO_API_KEY;
  if (values.OPENCODE_API_KEY === undefined) delete process.env.OPENCODE_API_KEY;
  else process.env.OPENCODE_API_KEY = values.OPENCODE_API_KEY;
  if (values.OPENCODE_GO_API_KEY === undefined) delete process.env.OPENCODE_GO_API_KEY;
  else process.env.OPENCODE_GO_API_KEY = values.OPENCODE_GO_API_KEY;
  t.after(() => {
    if (previousApiKey === undefined) delete process.env.OPENCODE_API_KEY;
    else process.env.OPENCODE_API_KEY = previousApiKey;
    if (previousGoKey === undefined) delete process.env.OPENCODE_GO_API_KEY;
    else process.env.OPENCODE_GO_API_KEY = previousGoKey;
  });
}

function makeContext(options?: { apiKey?: string; baseUrl?: string }): ExtensionContext {
  return {
    modelRegistry: {
      getProvider: () => (options?.baseUrl ? { baseUrl: options.baseUrl } : undefined),
      getProviderAuth: async () => (options?.apiKey ? { auth: { apiKey: options.apiKey } } : undefined),
    },
  } as unknown as ExtensionContext;
}
