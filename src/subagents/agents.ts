import { readFile, readdir } from "node:fs/promises";
import { join, parse } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { loadSettingsSection } from "../lib/settings.ts";

export const SESSION_PROFILE_NAME = "session";
/** A profile choice that blocks new subagent launches; it is not an entry in settings.profiles. */
export const OFF_PROFILE_NAME = "off";

const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

export interface AgentSettings {
  model?: string;
  thinkingLevel?: string;
  fast?: boolean;
  inactivityTimeoutMs?: number;
}

export interface SubagentProfile {
  /** Levels the main agent may choose instead of an agent's default; absent when effort is fixed. */
  adaptiveEffort?: string[];
  defaults: AgentSettings;
  agents: Record<string, AgentSettings>;
}

export interface SubagentSettings {
  profiles: Record<string, SubagentProfile>;
  extensions: string[];
}

export interface AgentConfig {
  name: string;
  description: string;
  model?: string;
  thinkingLevel?: string;
  fast?: boolean;
  tools?: string[];
  systemPrompt: string;
  inactivityTimeoutMs?: number;
}

const EMPTY_PROFILE: SubagentProfile = { defaults: {}, agents: {} };
const EMPTY_SETTINGS: SubagentSettings = { profiles: { [SESSION_PROFILE_NAME]: EMPTY_PROFILE }, extensions: [] };
const PACKAGE_SPEC = /^npm:(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
const MAX_INACTIVITY_TIMEOUT_MS = 2_147_483_647; // largest delay setTimeout honors

function validModel(value: unknown): value is string {
  return typeof value === "string" && /^[^\s\x00-\x1F\x7F]+$/.test(value);
}

function validThinkingLevel(value: unknown): value is string {
  return typeof value === "string" && THINKING_LEVELS.has(value);
}

function validInactivityTimeout(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_INACTIVITY_TIMEOUT_MS;
}

function parseAgentSettings(value: unknown): AgentSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const settings = value as Record<string, unknown>;
  return {
    ...(validModel(settings.model) ? { model: settings.model } : {}),
    ...(validThinkingLevel(settings.thinkingLevel) ? { thinkingLevel: settings.thinkingLevel } : {}),
    ...(typeof settings.fast === "boolean" ? { fast: settings.fast } : {}),
    ...(validInactivityTimeout(settings.inactivityTimeoutMs)
      ? { inactivityTimeoutMs: settings.inactivityTimeoutMs }
      : {}),
  };
}

function isValidProfileName(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(value);
}

function parsePackageSpecs(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((item): item is string => typeof item === "string" && PACKAGE_SPEC.test(item)))];
}

/**
 * Children run with --no-extensions, so packages that register providers must
 * be re-added by path. Entry points differ per package, so read each manifest
 * rather than assuming a layout.
 */
export async function resolveExtensionPaths(
  specs: readonly string[],
  packageDir = process.env.PI_PACKAGE_DIR || join(getAgentDir(), "npm"),
): Promise<string[]> {
  const paths: string[] = [];
  for (const spec of specs) {
    const root = join(packageDir, "node_modules", spec.slice("npm:".length));
    try {
      const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as {
        pi?: { extensions?: unknown };
      };
      const entries = manifest.pi?.extensions;
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        if (typeof entry === "string") paths.push(join(root, entry));
      }
    } catch {
      /* package not installed */
    }
  }
  return paths;
}

function parseProfile(profileName: string, value: unknown): SubagentProfile | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const config = value as Record<string, unknown>;
  if (config.enabled === false) return undefined;
  const profile: SubagentProfile = { defaults: parseAgentSettings(config.defaults), agents: {} };
  const effort = config.adaptiveEffort;
  if (effort === true) {
    profile.adaptiveEffort = [...THINKING_LEVELS].filter((level) => level !== "max");
  } else if (effort !== undefined && effort !== false) {
    if (!Array.isArray(effort) || effort.length === 0 || !effort.every(validThinkingLevel)) {
      throw new Error(
        `Invalid adaptiveEffort in profile "${profileName}": use true, false, or a list of ${[...THINKING_LEVELS].join(", ")}.`,
      );
    }
    profile.adaptiveEffort = [...new Set(effort)];
  }
  if (config.agents && typeof config.agents === "object" && !Array.isArray(config.agents)) {
    for (const [name, settings] of Object.entries(config.agents)) {
      const parsed = parseAgentSettings(settings);
      if (Object.keys(parsed).length > 0) profile.agents[name] = parsed;
    }
  }
  return profile;
}

export function parseSubagentSettings(value: unknown): SubagentSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) return EMPTY_SETTINGS;
  const config = value as Record<string, unknown>;
  const extensions = parsePackageSpecs(config.extensions);
  const profiles: Record<string, SubagentProfile> = {};

  if (config.profiles && typeof config.profiles === "object" && !Array.isArray(config.profiles)) {
    for (const [name, profile] of Object.entries(config.profiles)) {
      if (name === SESSION_PROFILE_NAME && Object.keys(profile ?? {}).join() !== "adaptiveEffort") {
        throw new Error(
          `Invalid subagent configuration: profile name "${SESSION_PROFILE_NAME}" is reserved for the built-in session profile, which accepts only adaptiveEffort.`,
        );
      }
      if (name === OFF_PROFILE_NAME) {
        throw new Error(
          `Invalid subagent configuration: profile name "${OFF_PROFILE_NAME}" is reserved for turning subagents off.`,
        );
      }
      if (!isValidProfileName(name)) continue;
      const parsed = parseProfile(name, profile);
      if (parsed) profiles[name] = parsed;
    }
  }

  return { profiles: { [SESSION_PROFILE_NAME]: EMPTY_PROFILE, ...profiles }, extensions };
}

export async function loadSubagentSettings(path?: string): Promise<SubagentSettings> {
  return parseSubagentSettings(await loadSettingsSection("subagents", path));
}

export function getSubagentProfile(settings: SubagentSettings, profileName?: string): SubagentProfile {
  if (profileName !== undefined)
    return Object.hasOwn(settings.profiles, profileName) ? settings.profiles[profileName]! : EMPTY_PROFILE;
  const names = Object.keys(settings.profiles);
  return names.length === 1 ? settings.profiles[names[0]!]! : EMPTY_PROFILE;
}

export function resolveAgentSettings(
  agent: AgentConfig,
  settings: SubagentSettings,
  profileName?: string,
): AgentConfig {
  if (
    profileName === SESSION_PROFILE_NAME ||
    (profileName === undefined &&
      Object.keys(settings.profiles).length === 1 &&
      Object.hasOwn(settings.profiles, SESSION_PROFILE_NAME))
  ) {
    return { ...agent, model: undefined, fast: undefined };
  }
  const profile = getSubagentProfile(settings, profileName);
  const local = profile.agents[agent.name] ?? {};
  return {
    ...agent,
    model: local.model ?? agent.model ?? profile.defaults.model,
    thinkingLevel: local.thinkingLevel ?? agent.thinkingLevel ?? profile.defaults.thinkingLevel,
    fast: local.fast ?? profile.defaults.fast ?? false,
    inactivityTimeoutMs: local.inactivityTimeoutMs ?? agent.inactivityTimeoutMs ?? profile.defaults.inactivityTimeoutMs,
  };
}

/** The effort field of a tool schema; empty when every profile uses fixed effort. */
export function effortParams(settings: SubagentSettings, purpose: string) {
  const allowed = Object.entries(settings.profiles).flatMap(([name, { adaptiveEffort }]) =>
    adaptiveEffort ? [`${name}: ${adaptiveEffort.join(", ")}`] : [],
  );
  const params = {
    thinkingLevel: Type.Optional(
      Type.String({
        description: `${purpose} Allowed by profile: ${allowed.join("; ")}. Other profiles use fixed effort. Levels the agent's model does not support are not available.`,
      }),
    ),
  };
  return allowed.length > 0 ? params : ({} as typeof params);
}

/** Returns the requested effort if the job allows it. Otherwise returns a warning, and the job keeps its current effort. */
export function chooseEffort(
  job: { agent: string; profile?: string; model?: string; thinkingLevel?: string; allowedEffort?: string[] },
  requested: string | undefined,
): { newEffort?: string; warning?: string } {
  if (requested === undefined || requested === job.thinkingLevel) return {};
  if (job.allowedEffort?.includes(requested)) return { newEffort: requested };
  const profileLabel = job.profile ? `profile "${job.profile}"` : "this session";
  const reason = job.allowedEffort
    ? `${profileLabel} with model ${job.model ?? "unknown"} does not allow effort "${requested}" (allowed: ${job.allowedEffort.join(", ")})`
    : `${profileLabel} uses fixed effort`;
  return {
    warning: `Warning: ${reason}, so ${job.agent} runs at ${job.thinkingLevel ?? "the model's default effort"}.`,
  };
}

export function parseFrontmatter(text: string): { meta: Record<string, string>; body: string } {
  const match = text.match(/^---\s*\n([\s\S]*?)\n---\s*\n?([\s\S]*)$/);
  if (!match) return { meta: {}, body: text.trim() };

  const metaBlock = match[1] ?? "";
  const bodyBlock = match[2] ?? "";
  const meta: Record<string, string> = {};
  for (const line of metaBlock.split("\n")) {
    const idx = line.indexOf(":");
    if (idx > 0) {
      meta[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
    }
  }
  return { meta, body: bodyBlock.trim() };
}

async function loadAgentFile(path: string): Promise<AgentConfig | undefined> {
  try {
    const text = await readFile(path, "utf8");
    const { meta, body } = parseFrontmatter(text);
    const name = meta.name || parse(path).name;
    if (!name) return undefined;

    const inactivityTimeout = /^\d+$/.test(meta.inactivityTimeoutMs ?? "")
      ? Number(meta.inactivityTimeoutMs)
      : undefined;

    return {
      name,
      description: meta.description || "",
      model: meta.model,
      thinkingLevel: validThinkingLevel(meta.thinkingLevel) ? meta.thinkingLevel : undefined,
      tools: meta.tools
        ?.split(",")
        .map((s) => s.trim())
        .filter(Boolean),
      systemPrompt: body,
      inactivityTimeoutMs: validInactivityTimeout(inactivityTimeout) ? inactivityTimeout : undefined,
    };
  } catch {
    return undefined;
  }
}

export async function discoverAgents(agentsDir: string): Promise<AgentConfig[]> {
  const agents: AgentConfig[] = [];

  try {
    const files = (await readdir(agentsDir)).sort();
    for (const file of files) {
      if (!file.endsWith(".md")) continue;
      const agent = await loadAgentFile(join(agentsDir, file));
      if (agent) agents.push(agent);
    }
  } catch {
    // agents directory may not exist yet
  }

  return agents;
}
