import fs from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { normalizeUsagePercent } from "../../lib/usage-status.ts";
import type { UsageStatus, UsageWindow } from "../../lib/usage-status.ts";
import { asObject, cancelResponseBody, readResponseTextLimited } from "../http.ts";
import { resolveProviderAuth } from "./auth.ts";

export const OPENCODE_PROVIDER = "opencode-go";
export const OPENCODE_CACHE_TTL_MS = 60_000;

const OPENCODE_USAGE_URL = "https://opencode.ai/inference/go/v1/usage";
const OPENCODE_STORE_DIR = ".local/share/opencode";
const OPENCODE_ACCOUNT_FILE = "account.json";
const OPENCODE_AUTH_FILE = "auth.json";
const OPENCODE_ENV_KEYS = ["OPENCODE_API_KEY", "OPENCODE_GO_API_KEY"] as const;
const MAX_RESPONSE_BYTES = 64 * 1024;

export function normalizeOpencodeGoUsage(payload: unknown, capturedAt = Date.now()): UsageStatus | undefined {
  const object = asObject(payload);
  const usage = asObject(object?.usage) ?? object;
  const windows: UsageWindow[] = [];
  for (const [key, kind, label] of [
    ["rolling", "rolling", "5h"],
    ["weekly", "weekly", "7d"],
    ["monthly", "monthly", "30d"],
  ] as const) {
    const window = asObject(usage?.[key]);
    const rawPercent = window?.percent;
    const usedPercent = normalizeUsagePercent(
      typeof rawPercent === "string" && rawPercent.trim() !== "" ? Number(rawPercent) : rawPercent,
    );
    if (usedPercent === undefined) continue;
    const resetAtMs = typeof window?.resetsAt === "string" ? Date.parse(window.resetsAt) : NaN;
    windows.push({
      kind,
      label,
      usedPercent,
      ...(Number.isFinite(resetAtMs) && resetAtMs > 0 ? { resetAtMs } : {}),
    });
  }
  return windows.length
    ? { provider: OPENCODE_PROVIDER, state: "ready", windows, capturedAtMs: capturedAt }
    : undefined;
}

function isOfficialBaseUrl(value: string | undefined): boolean {
  if (!value) return true;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname === "opencode.ai" && url.port === "";
  } catch {
    return false;
  }
}

async function readStoredJson(
  path: string,
  file: string,
  signal: AbortSignal,
): Promise<Record<string, unknown> | undefined> {
  let raw: string;
  try {
    raw = await fs.readFile(path, { encoding: "utf8", signal });
  } catch (error) {
    if (signal.aborted) throw signal.reason ?? error;
    return undefined;
  }
  try {
    const parsed = asObject(JSON.parse(raw));
    if (parsed) return parsed;
  } catch {
    // Handled below so invalid JSON and non-object roots share one error.
  }
  throw new Error(`${file} could not be read`);
}

async function opencodeApiKeys(ctx: ExtensionContext, signal: AbortSignal): Promise<string[]> {
  const provider = ctx.modelRegistry.getProvider(OPENCODE_PROVIDER);
  if (!isOfficialBaseUrl(provider?.baseUrl)) throw new Error("OpenCode Go provider endpoint is not official");
  const resolved = await resolveProviderAuth(ctx, OPENCODE_PROVIDER, signal);
  if (resolved && !isOfficialBaseUrl(resolved.auth.baseUrl))
    throw new Error("OpenCode Go provider endpoint is not official");

  const keys: string[] = [];
  const addKey = (key: unknown): void => {
    if (typeof key === "string" && key.length > 0 && !keys.includes(key)) keys.push(key);
  };
  addKey(resolved?.auth.apiKey);
  for (const name of OPENCODE_ENV_KEYS) addKey(process.env[name]);

  const store = join(homedir(), OPENCODE_STORE_DIR);
  const account = await readStoredJson(join(store, OPENCODE_ACCOUNT_FILE), OPENCODE_ACCOUNT_FILE, signal);
  if (account) {
    const accounts = asObject(account.accounts) ?? {};
    const active = asObject(account.active)?.[OPENCODE_PROVIDER];
    const ids = [
      ...(typeof active === "string" ? [active] : []),
      ...Object.keys(accounts)
        .filter((id) => asObject(accounts[id])?.serviceID === OPENCODE_PROVIDER)
        .sort(),
    ];
    for (const id of ids) {
      addKey(asObject(asObject(accounts[id])?.credential)?.key);
    }
  }
  const auth = await readStoredJson(join(store, OPENCODE_AUTH_FILE), OPENCODE_AUTH_FILE, signal);
  addKey(asObject(auth?.[OPENCODE_PROVIDER])?.key);
  return keys;
}

export async function fetchOpencodeUsage(ctx: ExtensionContext, signal: AbortSignal): Promise<UsageStatus> {
  const keys = await opencodeApiKeys(ctx, signal);
  if (keys.length === 0) throw new Error("OpenCode Go API key is unavailable");

  let sawResponse = false;
  let sawForbidden = false;
  let sawEmptyUsage = false;
  for (const key of keys) {
    const response = await fetch(OPENCODE_USAGE_URL, {
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${key}`,
      },
      redirect: "error",
      signal,
    });
    if (response.status === 401) {
      await cancelResponseBody(response);
      continue;
    }
    if (response.status === 403) {
      await cancelResponseBody(response);
      sawForbidden = true;
      continue;
    }
    if (!response.ok) {
      await cancelResponseBody(response);
      throw new Error(`OpenCode Go usage request failed (${response.status})`);
    }
    sawResponse = true;
    const body = await readResponseTextLimited(response, MAX_RESPONSE_BYTES, "OpenCode Go");
    let payload: unknown;
    try {
      payload = JSON.parse(body);
    } catch {
      continue;
    }
    if (!asObject(payload)) continue;
    const usage = normalizeOpencodeGoUsage(payload);
    if (usage) return usage;
    sawEmptyUsage = true;
  }
  if (sawEmptyUsage) throw new Error("OpenCode Go usage response has no rate limits");
  if (sawResponse) throw new Error("OpenCode Go usage response is invalid");
  if (sawForbidden) throw new Error("OpenCode Go usage request failed (403)");
  throw new Error("OpenCode Go API key was rejected");
}
