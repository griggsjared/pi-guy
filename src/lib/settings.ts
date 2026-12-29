import { lstat, open, readFile, realpath, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

const SETTINGS_FILE = "pi-guy.json";
const LOCK_RETRY_MS = 20;
const LOCK_RETRIES = 50;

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

async function acquireSettingsLock(path: string) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await open(path, "wx", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (attempt === LOCK_RETRIES) throw new Error(`Settings locked: ${path}`);
      await delay(LOCK_RETRY_MS);
    }
  }
}

export async function updateSettingsSection<T extends Record<string, unknown>>(
  key: string,
  update: (section: Record<string, unknown>) => T,
): Promise<T> {
  const file = join(getAgentDir(), SETTINGS_FILE);
  const entry = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  const path = entry?.isSymbolicLink() ? await realpath(file) : file;
  const lockPath = `${path}.lock`;
  const lock = await acquireSettingsLock(lockPath);
  try {
    const contents = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (entry || error.code !== "ENOENT") throw error;
      return "{}";
    });
    const settings: unknown = JSON.parse(contents);
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) throw new Error("Invalid pi-guy.json");
    const section = (settings as Record<string, unknown>)[key];
    if (section !== undefined && (!section || typeof section !== "object" || Array.isArray(section))) {
      throw new Error(`Invalid ${key} section in pi-guy.json`);
    }
    const patch = update((section ?? {}) as Record<string, unknown>);
    const updated = { ...settings, [key]: { ...section, ...patch } };
    await lock.writeFile(JSON.stringify(updated, null, 2) + "\n");
    await lock.close();
    await rename(lockPath, path);
    return patch;
  } catch (error) {
    await lock.close().catch(() => undefined);
    await rm(lockPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Returns false only when the feature's section of pi-guy.json sets enabled to false. */
export async function isFeatureEnabled(key: string, path?: string): Promise<boolean> {
  const section = await loadSettingsSection(key, path);
  return !(section && typeof section === "object" && (section as { enabled?: unknown }).enabled === false);
}
