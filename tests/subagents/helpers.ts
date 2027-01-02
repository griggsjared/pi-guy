import assert from "node:assert/strict";
import type { spawn } from "node:child_process";
import { after } from "node:test";
import type { TestContext } from "node:test";
import type { ExtensionAPI, ExtensionContext, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import type { AgentConfig, SubagentSettings } from "../../src/subagents/agents.ts";
import { createJobRegistry } from "../../src/subagents/registry.ts";
import { registerRenderers } from "../../src/subagents/render.ts";
import { createSubagentTool } from "../../src/subagents/tools.ts";
import { captureHandlers } from "../helpers/pi.ts";
import { fakeTheme } from "../helpers/theme.ts";
import { FakeChild, fakeSpawn } from "./fake-child.ts";

export const AGENT: AgentConfig = {
  name: "scout",
  description: "test scout",
  systemPrompt: "You are a scout.",
};

export function spy() {
  const calls: unknown[][] = [];
  const fn = (...args: unknown[]) => {
    calls.push(args);
  };
  return { calls, fn };
}

export function complete(registry: ReturnType<typeof createJobRegistry>, id: number, exitCode = 0) {
  registry.complete(id, {
    agent: `agent-${id}`,
    task: `task-${id}`,
    title: `title-${id}`,
    text: "done",
    exitCode,
    error: exitCode === 0 ? "" : "boom",
  });
}

interface MakeToolOptions {
  spawnFn?: typeof spawn;
  settings?: SubagentSettings;
  activeProfile?: string;
  confirmProfile?: (ctx: ExtensionContext, onPause?: (message: string) => void) => Promise<boolean>;
}

export function makeTool({
  spawnFn,
  settings = { profiles: {}, extensions: [] },
  activeProfile,
  confirmProfile = async () => true,
}: MakeToolOptions = {}) {
  let profile = activeProfile;
  const registry = createJobRegistry();
  // Every launch saves its conversation in a temp folder; remove them once the file's tests finish.
  after(() => registry.releaseResumers());
  const sendMessage = spy();
  const sendUserMessage = spy();
  const appendEntry = spy();
  const { handlers, on } = captureHandlers();
  const pi = {
    sendMessage: sendMessage.fn,
    sendUserMessage: sendUserMessage.fn,
    appendEntry: appendEntry.fn,
    on,
  } as unknown as ExtensionAPI;
  const activeTickers = new Set<ReturnType<typeof setInterval>>();
  const child = new FakeChild();
  const tool = createSubagentTool({
    pi,
    agents: [AGENT],
    settings,
    getActiveProfile: () => profile,
    confirmProfile,
    discover: async () => [AGENT],
    registry,
    activeTickers,
    extensionPaths: [],
    bridgeExtensionPath: "/extensions/child-bridge.ts",
    onUiContext: () => {},
    refresh: () => {},
    spawnFn: spawnFn ?? fakeSpawn(child),
  });
  const ctx = {
    cwd: "/tmp",
    tools: [],
    executeTool: async () => assert.fail("unexpected nested tool call"),
    model: { provider: "p", id: "m" },
    modelRegistry: { find: () => ({ reasoning: true }) },
    thinkingLevel: undefined,
    hasUI: false,
    isIdle: () => true,
  } as unknown as ExtensionToolContext;
  return {
    tool,
    pi,
    registry,
    sendMessage,
    sendUserMessage,
    appendEntry,
    handlers,
    activeTickers,
    child,
    ctx,
    setActiveProfile: (name: string | undefined) => {
      profile = name;
    },
  };
}

export function cleanupChildren(
  t: TestContext,
  children: FakeChild[],
  activeTickers: Set<ReturnType<typeof setInterval>>,
) {
  t.after(() => {
    for (const child of children) child.finish(0);
    for (const ticker of activeTickers) clearInterval(ticker);
  });
}

export function customProfilePicker(
  interact: (component: Component) => void | Promise<void>,
  requestRender = () => {},
) {
  return (
    factory: (
      tui: { requestRender: () => void },
      theme: ReturnType<typeof fakeTheme>,
      keybindings: unknown,
      done: (result: string | undefined) => void,
    ) => Component,
  ) =>
    new Promise<string | undefined>((resolve, reject) => {
      const component = factory({ requestRender }, fakeTheme(), {}, resolve);
      Promise.resolve(interact(component)).catch(reject);
    });
}

type CapturedRenderer = (value: unknown, options: unknown, theme: unknown) => unknown;

export function captureRenderers() {
  const messages = new Map<string, CapturedRenderer>();
  const entries = new Map<string, CapturedRenderer>();
  const pi = {
    registerMessageRenderer: (type: string, renderer: CapturedRenderer) => messages.set(type, renderer),
    registerEntryRenderer: (type: string, renderer: CapturedRenderer) => entries.set(type, renderer),
  } as unknown as ExtensionAPI;
  registerRenderers(pi);
  return { messages, entries };
}

export function renderable(value: unknown): boolean {
  return !!value && typeof (value as { render?: unknown }).render === "function";
}

export function renderAtWidth(value: unknown, width: number): string {
  return (value as { render: (width: number) => string[] }).render(width).join("\n");
}

export function renderText(value: unknown): string {
  return renderAtWidth(value, 120);
}
