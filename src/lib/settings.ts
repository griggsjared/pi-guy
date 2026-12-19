import { randomUUID } from "node:crypto";
import { lstat, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

const SETTINGS_FILE = "pi-guy.json";

/** Returns one feature's section of pi-guy.json without validating it, or undefined when the file is missing, is not a JSON object, or lacks the key. */
export async function loadSettingsSection(key: string, path = join(getAgentDir(), SETTINGS_FILE)): Promise<unknown> {
  let settings: unknown;
  try {
    settings = JSON.parse(await readFile(path, "utf8"));
  } catch {
    return undefined;
  }
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) return undefined;
  return Object.hasOwn(settings, key) ? (settings as Record<string, unknown>)[key] : undefined;
}

export async function updateSettingsSection(key: string, patch: Record<string, unknown>): Promise<void> {
  const file = join(getAgentDir(), SETTINGS_FILE);
  const entry = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  const path = entry?.isSymbolicLink() ? await realpath(file) : file;
  const settings: unknown = entry ? JSON.parse(await readFile(path, "utf8")) : {};
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) throw new Error("Invalid pi-guy.json");
  const section = (settings as Record<string, unknown>)[key];
  if (section !== undefined && (!section || typeof section !== "object" || Array.isArray(section))) {
    throw new Error(`Invalid ${key} section in pi-guy.json`);
  }
  const updated = { ...settings, [key]: { ...section, ...patch } };
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(updated, null, 2) + "\n", { mode: 0o600 });
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Returns false only when the feature's section of pi-guy.json sets enabled to false. */
export async function isFeatureEnabled(key: string, path?: string): Promise<boolean> {
  const section = await loadSettingsSection(key, path);
  return !(section && typeof section === "object" && (section as { enabled?: unknown }).enabled === false);
}
