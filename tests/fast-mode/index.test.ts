import assert from "node:assert/strict";
import { readFile, readlink, rename, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import {
  fauxAssistantMessage,
  InMemoryCredentialStore,
  InMemoryModelsStore,
  normalizeContext,
} from "@earendil-works/pi-ai";
import type { AssistantMessageEventStream, Provider, StreamOptions } from "@earendil-works/pi-ai";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import { createEventBus, ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import fastMode from "../../src/fast-mode/index.ts";
import { tempDir } from "../helpers/fs.ts";
import { captureCommands, captureHandlers } from "../helpers/pi.ts";
import { taggedTheme } from "../helpers/theme.ts";

const model = getBuiltinModel("openai-codex", "gpt-6.2-astra");
const astraModelName = "openai-codex/gpt-6.2-astra";
const solModelName = "openai-codex/gpt-6.2-sol";
const context = normalizeContext({ messages: [] });

interface CodexRequest {
  service_tier?: string;
  max_output_tokens?: number;
  reasoning?: { effort: string };
  tool_choice?: string;
  text: { verbosity: string };
}

async function captureRequest(send: (options: StreamOptions) => AssistantMessageEventStream) {
  const claims = btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test" } }));
  let request: CodexRequest | undefined;
  const result = await send({
    apiKey: `test.${claims}.test`,
    transport: "sse",
    maxRetries: 0,
    onPayload(body) {
      request = body as CodexRequest;
      throw new Error("Stop before transport");
    },
  }).result();
  assert.ok(request, result.errorMessage);
  return request;
}

async function setUp(t: TestContext, section: Record<string, unknown> = {}, childModel?: string) {
  const dir = await tempDir(t, "pi-fast-mode-");
  const previous = process.env.PI_CODING_AGENT_DIR;
  const previousModel = process.env.PI_GUY_FAST_MODEL;
  process.env.PI_CODING_AGENT_DIR = dir;
  if (childModel) process.env.PI_GUY_FAST_MODEL = childModel;
  else delete process.env.PI_GUY_FAST_MODEL;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    if (previousModel === undefined) delete process.env.PI_GUY_FAST_MODEL;
    else process.env.PI_GUY_FAST_MODEL = previousModel;
  });
  const path = join(dir, "pi-guy.json");
  const settings = { "fast-mode": section, btw: { enabled: false } };
  await writeFile(path, JSON.stringify(settings));
  const { commands, registerCommand } = captureCommands();
  const { handlers, on } = captureHandlers();
  const events = createEventBus();
  t.mock.method(globalThis, "fetch", () => assert.fail("Unexpected network request"));
  const modelsPath = join(dir, "models.json");
  const modelsStore = new InMemoryModelsStore();
  const override = { baseUrl: "https://old-proxy.invalid", apiKey: "test-key", headers: { "X-Proxy": "old" } };
  await writeFile(modelsPath, JSON.stringify({ providers: { [model.provider]: override } }));
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath,
    modelsStore,
    refreshOnCreate: false,
  });
  const modelRegistry = new ModelRegistry(runtime);
  const pi = {
    events,
    on,
    registerCommand,
    registerProvider: (provider: Provider) => modelRegistry.registerProvider(provider),
    unregisterProvider: (name: string) => modelRegistry.unregisterProvider(name),
  } as unknown as ExtensionAPI;
  const statuses = new Map<string, string | undefined>();
  const notices: string[] = [];
  const ctx = {
    model,
    modelRegistry,
    hasUI: true,
    ui: {
      theme: taggedTheme(),
      setStatus: (key: string, value?: string) => statuses.set(key, value),
      notify: (message: string, type: string) => notices.push(`${type}: ${message}`),
    },
  };
  const run = (args: string) => commands.get("fast")!.handler(args, ctx as never);
  const select = (next: typeof model) => {
    ctx.model = next;
    return handlers.get("model_select")![0]!({ model: next }, ctx);
  };
  const startTurn = () => {
    for (const handler of handlers.get("turn_start") ?? []) handler({}, ctx);
  };
  const shutdown = () => {
    for (const handler of handlers.get("session_shutdown") ?? []) handler({ reason: "reload" }, ctx);
  };
  await fastMode(pi);
  for (const handler of handlers.get("session_start") ?? []) handler({}, ctx);
  const getCodex = () => modelRegistry.getProvider(model.provider)!;
  return {
    path,
    settings,
    statuses,
    notices,
    run,
    select,
    startTurn,
    shutdown,
    ctx,
    events,
    getCodex,
    modelsPath,
    modelsStore,
  };
}

test("fast mode follows the live Codex catalog and drops removed endpoint overrides", async (t) => {
  const discovered = { ...model, id: "test-discovered" };
  const { ctx, startTurn, getCodex, modelsPath, modelsStore } = await setUp(t, {
    activeModels: ["openai-codex/test-discovered"],
  });
  await modelsStore.write(model.provider, { models: [discovered], lastModified: Number.MAX_SAFE_INTEGER });
  const refresh = () => ctx.modelRegistry.refresh({ providers: [model.provider], allowNetwork: false });
  await refresh();
  startTurn();
  const proxied = ctx.modelRegistry.find(model.provider, discovered.id)!;
  assert.equal(proxied.baseUrl, "https://old-proxy.invalid");
  const before = await ctx.modelRegistry.getApiKeyAndHeaders(proxied);
  assert.ok(before.ok);
  assert.equal(before.headers?.["X-Proxy"], "old");
  const retained = getCodex().streamSimple;
  await unlink(modelsPath);
  await refresh();
  const stale = await captureRequest((options) => retained(proxied, context, options));
  assert.equal(stale.service_tier, undefined);
  startTurn();
  const live = ctx.modelRegistry.find(model.provider, discovered.id)!;
  assert.equal(live.baseUrl, model.baseUrl);
  const after = await ctx.modelRegistry.getApiKeyAndHeaders(live);
  assert.ok(after.ok);
  assert.equal(after.headers?.["X-Proxy"], undefined);
  const request = await captureRequest((options) => getCodex().streamSimple(live, context, options));
  assert.equal(request.service_tier, "priority");
});

test("a direct /btw request still uses priority after a provider refresh without a new turn", async (t) => {
  const { ctx, events } = await setUp(t, { activeModels: [astraModelName] });
  await ctx.modelRegistry.refresh({ providers: [model.provider], allowNetwork: false });
  events.emit("btw:before-request", { ctx });
  const request = await captureRequest((options) => ctx.modelRegistry.streamSimple(model, context, options));
  assert.equal(request.service_tier, "priority");
});

test("only eligible simple requests use priority and preserve reasoning, tool choice and the output limit", async (t) => {
  const { getCodex, run } = await setUp(t, { activeModels: [astraModelName] });
  const codex = getCodex();
  const request = (target = model) =>
    captureRequest((options) =>
      codex.streamSimple(target, context, { ...options, reasoning: "high", toolChoice: "none" }),
    );
  const priority = await request();
  assert.equal(priority.service_tier, "priority");
  assert.equal(priority.reasoning?.effort, "high");
  assert.equal(priority.tool_choice, "none");
  assert.equal(priority.max_output_tokens, model.maxTokens);
  assert.equal((await request({ ...model, id: "other" })).service_tier, undefined);
  await run("off");
  assert.equal((await request()).service_tier, undefined);
});

test("priority preserves Pi's remaining output budget and a smaller caller limit", async (t) => {
  const { getCodex, run } = await setUp(t);
  const codex = getCodex();
  const previous = fauxAssistantMessage("Earlier reply", { timestamp: 1 });
  previous.usage.totalTokens = model.contextWindow - 12_000;
  const transcript = normalizeContext({
    messages: [previous, { role: "user", content: "a".repeat(7_000), timestamp: 2 }],
  });
  const request = (maxTokens?: number) =>
    captureRequest((options) => codex.streamSimple(model, transcript, { ...options, maxTokens }));
  const standard = await request();
  await run("on");
  const priority = await request();
  assert.equal(priority.service_tier, "priority");
  assert.equal(priority.max_output_tokens, standard.max_output_tokens);
  assert.equal((await request(512)).max_output_tokens, 512);
});

test("native Codex requests preserve explicit tiers and provider options", async (t) => {
  const { getCodex, run } = await setUp(t);
  const codex = getCodex();
  const request = (serviceTier?: "default") =>
    captureRequest((options) =>
      codex.stream(model, context, { ...options, reasoningEffort: "low", textVerbosity: "high", serviceTier }),
    );
  const standard = await request();
  assert.equal(standard.service_tier, undefined);
  assert.equal(standard.reasoning?.effort, "low");
  assert.equal(standard.text.verbosity, "high");
  await run("on");
  const priority = await request();
  assert.equal(priority.service_tier, "priority");
  assert.deepEqual(priority.reasoning, standard.reasoning);
  assert.deepEqual(priority.text, standard.text);
  assert.equal((await request("default")).service_tier, "default");
});

test("reload restores the original provider and deactivates retained streams", async (t) => {
  const { getCodex, shutdown, statuses } = await setUp(t, { activeModels: [astraModelName] });
  const retained = getCodex().streamSimple;
  shutdown();
  assert.equal(statuses.get("fast-mode"), undefined);
  const request = await captureRequest((options) => retained(model, context, options));
  assert.equal(request.service_tier, undefined);
});

test("another extension can delegate to the prior stream without requesting priority or losing its handler", async (t) => {
  const { getCodex, shutdown, run, statuses, notices, path } = await setUp(t, { activeModels: [astraModelName] });
  const codex = getCodex();
  const retained = codex.streamSimple;
  const replacement: Provider["streamSimple"] = (...args) => retained(...args);
  codex.streamSimple = replacement;
  const request = await captureRequest((options) => codex.streamSimple(model, context, options));
  assert.equal(request.service_tier, undefined);
  await run("status");
  assert.equal(statuses.get("fast-mode"), undefined);
  assert.match(notices.at(-1)!, /unavailable.*Codex provider/);
  await run("off");
  assert.deepEqual(JSON.parse(await readFile(path, "utf8"))["fast-mode"].activeModels, []);
  shutdown();
  assert.equal(codex.streamSimple, replacement);
});

test("a child uses the parent's exact launch decision independently of the session model list", async (t) => {
  const target = { ...model, id: "gpt-6.3-astra" };
  const { getCodex } = await setUp(t, { activeModels: [astraModelName] }, "openai-codex/gpt-6.3-astra");
  const codex = getCodex();
  const priority = await captureRequest((options) => codex.streamSimple(target, context, options));
  const standard = await captureRequest((options) => codex.streamSimple(model, context, options));
  assert.equal(priority.service_tier, "priority");
  assert.equal(standard.service_tier, undefined);
});

test("disabling the feature blocks a child launch even with an explicit priority model", async (t) => {
  const { getCodex } = await setUp(t, { enabled: false }, astraModelName);
  const request = await captureRequest((options) => getCodex().streamSimple(model, context, options));
  assert.equal(request.service_tier, undefined);
});

test("an active Codex model can be selected by its full ID before the catalog lists it", async (t) => {
  const target = "openai-codex/test-unlisted";
  const { events, ctx } = await setUp(t, { activeModels: [target] });
  const reply = t.mock.fn();
  events.emit("fast-mode:request", { ctx, model: target, reply });
  assert.deepEqual(reply.mock.calls[0]?.arguments, [target]);
});

test("explicit subagent fast mode accepts available Codex models outside the session list", async (t) => {
  const { events, run, ctx, select } = await setUp(t);
  await ctx.modelRegistry.refresh({ providers: [model.provider], allowNetwork: false });
  const requested = (fast?: boolean, target = astraModelName) => {
    let result: string | undefined;
    events.emit("fast-mode:request", {
      ctx,
      model: target,
      fast,
      reply: (value: string) => {
        result = value;
      },
    });
    return result;
  };
  assert.equal(requested(), undefined);
  assert.equal(requested(true, model.id), astraModelName);
  assert.equal(requested(true, astraModelName + ":high"), astraModelName);
  assert.equal(requested(true, solModelName), solModelName);
  const unlisted = "openai-codex/test-unlisted";
  assert.equal(requested(true, unlisted), undefined);
  await select({ ...model, id: "test-unlisted" });
  assert.equal(requested(true, unlisted), unlisted);
  await select(model);
  await run("on");
  assert.equal(requested(), astraModelName);
  assert.equal(requested(undefined, solModelName), undefined);
  assert.equal(requested(false), undefined);
});

test("saving through a settings symlink updates its target and refuses a dangling link", async (t) => {
  const legacy = { active: false, models: [astraModelName] };
  const { path, run, notices, statuses } = await setUp(t, legacy);
  assert.equal(statuses.get("fast-mode"), undefined);
  const target = path + ".target";
  await rename(path, target);
  await symlink(target, path);
  await run("on");
  assert.equal(await readlink(path), target);
  assert.deepEqual(JSON.parse(await readFile(target, "utf8"))["fast-mode"], {
    ...legacy,
    activeModels: [astraModelName],
  });
  await unlink(target);
  await run("off");
  assert.match(notices.at(-1)!, /^error:/);
  assert.equal(await readlink(path), target);
});

test("toggling fast mode affects only the selected model and preserves other settings", async (t) => {
  const { path, settings, statuses, notices, run, select } = await setUp(t, {
    enabled: true,
    activeModels: [solModelName],
  });
  assert.equal(statuses.get("fast-mode"), undefined);
  await run("");
  assert.equal(statuses.get("fast-mode"), "[warning]f[/warning]");
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), {
    ...settings,
    "fast-mode": { ...settings["fast-mode"], activeModels: [solModelName, astraModelName] },
  });
  await select({ ...model, provider: "other" });
  await run("on");
  assert.equal(notices.at(-1), "info: Fast mode unavailable for this model");
  assert.equal(statuses.get("fast-mode"), undefined);
  await select(model);
  assert.equal(statuses.get("fast-mode"), "[warning]f[/warning]");
  await run("status");
  assert.equal(notices.at(-1), "info: Fast mode on");
  await run("off");
  assert.equal(statuses.get("fast-mode"), undefined);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), settings);
  await select({ ...model, id: "gpt-6.2-sol" });
  assert.equal(statuses.get("fast-mode"), "[warning]f[/warning]");
});

test("a toggle follows the displayed mode and keeps models enabled by another session", async (t) => {
  const { path, run, statuses } = await setUp(t);
  const saved = { "fast-mode": { activeModels: [astraModelName, solModelName] } };
  await writeFile(path, JSON.stringify(saved));
  await run("toggle");
  assert.equal(statuses.get("fast-mode"), "[warning]f[/warning]");
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), saved);
});

test("a failed toggle leaves invalid settings and the active mode unchanged", async (t) => {
  const { path, statuses, notices, run } = await setUp(t);
  await writeFile(path, "{");
  await run("on");
  assert.match(notices.at(-1)!, /^error:/);
  assert.equal(await readFile(path, "utf8"), "{");
  await run("status");
  assert.equal(notices.at(-1), "info: Fast mode off");
  assert.equal(statuses.get("fast-mode"), undefined);
});
