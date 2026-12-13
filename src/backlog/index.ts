import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

const BACKLOG_DIR = "backlog";
const BACKLOG_FILENAME = "BACKLOG.md";
const NOTES_DIR_NAMES = [".notes", "_notes"] as const;
const SECTION_KEY = "backlog";
const ITEM_PREFIX = "- ";
const ACTIONS = ["add", "list", "edit", "done", "folders"] as const;

const BacklogParams = Type.Object({
  // The published StringEnum's type isn't TypeBox's; Type.Unsafe keeps params.action typed as the union.
  action: Type.Unsafe<(typeof ACTIONS)[number]>(
    StringEnum(ACTIONS, {
      description:
        "add saves one item; list shows the items; edit replaces an item's text by number; done removes an item by number; folders lists every folder that has a backlog.",
    }),
  ),
  text: Type.Optional(Type.String({ description: "One line: what and where. Required for add and edit." })),
  id: Type.Optional(Type.Integer({ description: "Item number from list. Required for edit and done." })),
  folder: Type.Optional(
    Type.String({
      description: "Absolute path of another working folder whose backlog to use. Defaults to the current folder.",
    }),
  ),
});

// Matches Pi's session folder naming, so each working folder, not each repo, gets its own list.
function legacyBacklogPath(cwd: string): string {
  const safePath = resolve(cwd)
    .replace(/^[/\\]/, "")
    .replace(/[/\\:]/g, "-");
  return join(getAgentDir(), BACKLOG_DIR, `--${safePath}--.md`);
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP" || code === "EACCES") return false;
    throw error;
  }
}

// A folder's own notes folder, when it has one: .notes/ wins over the legacy _notes/.
async function notesPath(cwd: string): Promise<string | undefined> {
  for (const name of NOTES_DIR_NAMES) {
    const path = join(resolve(cwd), name);
    if (await isDirectory(path)) return path;
  }
  return undefined;
}

interface ResolvedBacklog {
  folder: string;
  primaryPath: string;
  primaryContent: string | undefined;
  primaryCount: number;
  mergedItems: string[];
  exists: boolean;
  clearPaths: string[];
  // A file this write would overwrite or clear exists but could not be read, so
  // persisting would lose its items sight unseen; reads simply skip it.
  writeBlocked: boolean;
}

async function readOptional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
}

async function readSource(path: string): Promise<{ content: string | undefined; blocked: boolean }> {
  try {
    return { content: await readOptional(path), blocked: false };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { content: undefined, blocked: code === "EACCES" || code === "EPERM" };
  }
}

async function ensureIndex(folder: string): Promise<void> {
  try {
    const index = legacyBacklogPath(folder);
    await mkdir(dirname(index), { recursive: true });
    await writeFile(index, header(folder), { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return;
    // Best effort only: a notes BACKLOG.md stays readable without its index entry.
  }
}

async function ensureNotesIndex(folder: string): Promise<void> {
  const resolved = resolve(folder);
  for (const name of NOTES_DIR_NAMES) {
    try {
      if ((await readOptional(join(resolved, name, BACKLOG_FILENAME))) !== undefined) {
        await ensureIndex(resolved);
        return;
      }
    } catch {
      // Exists but unreadable; the exclusive create in ensureIndex cannot clobber it.
      await ensureIndex(resolved);
      return;
    }
  }
}

// Reads merge every source in memory without writing to the project; only writes
// persist the merge to the primary file and then clear the other sources.
async function resolveBacklog(cwd: string): Promise<ResolvedBacklog> {
  const folder = resolve(cwd);
  const legacy = legacyBacklogPath(folder);
  const notes = await notesPath(folder);
  if (!notes) {
    const content = await readBacklog(legacy);
    const mergedItems = items(content);
    return {
      folder,
      primaryPath: legacy,
      primaryContent: content,
      primaryCount: mergedItems.length,
      mergedItems,
      exists: content !== undefined,
      clearPaths: [],
      writeBlocked: false,
    };
  }
  const primaryPath = join(notes, BACKLOG_FILENAME);
  const otherName = NOTES_DIR_NAMES.find((name) => name !== basename(notes))!;
  const otherPath = join(folder, otherName, BACKLOG_FILENAME);
  const primary = await readSource(primaryPath);
  const other = await readSource(otherPath);
  const legacyRead = await readSource(legacy);
  const primaryContent = primary.content;
  const otherContent = other.content;
  const legacyContent = legacyRead.content;
  const mergedItems = items(primaryContent);
  const seen = new Set(mergedItems.map((line) => normalize(line.slice(ITEM_PREFIX.length))));
  for (const source of [otherContent, legacyContent]) {
    for (const line of items(source)) {
      const key = normalize(line.slice(ITEM_PREFIX.length));
      if (seen.has(key)) continue;
      seen.add(key);
      mergedItems.push(line);
    }
  }
  if (primaryContent !== undefined || otherContent !== undefined || primary.blocked || other.blocked)
    await ensureIndex(folder);
  return {
    folder,
    primaryPath,
    primaryContent,
    primaryCount: items(primaryContent).length,
    mergedItems,
    exists:
      primaryContent !== undefined ||
      otherContent !== undefined ||
      legacyContent !== undefined ||
      primary.blocked ||
      other.blocked ||
      legacyRead.blocked,
    clearPaths: [...(otherContent !== undefined ? [otherPath] : []), legacy],
    writeBlocked: primary.blocked || legacyRead.blocked,
  };
}

function mergedContent(resolved: ResolvedBacklog): string {
  const extra = resolved.mergedItems.slice(resolved.primaryCount);
  if (extra.length === 0) return resolved.primaryContent ?? header(resolved.folder);
  const base = resolved.primaryContent?.trim() ? resolved.primaryContent : header(resolved.folder);
  return `${base}${base.endsWith("\n") ? "" : "\n"}${extra.join("\n")}\n`;
}

async function persistBacklog(resolved: ResolvedBacklog, content: string): Promise<void> {
  if (resolved.writeBlocked)
    throw new Error(`A backlog file for ${resolved.folder} could not be read, so nothing was changed.`);
  await writeBacklog(resolved.primaryPath, content);
  for (const path of resolved.clearPaths) {
    try {
      await writeBacklog(path, header(resolved.folder));
    } catch {
      // Best effort: reads dedupe anything left behind, and the next write retries.
    }
  }
}

async function readBacklog(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function writeBacklog(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, content);
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

function items(content: string | undefined): string[] {
  return (content ?? "").split("\n").filter((line) => line.startsWith(ITEM_PREFIX));
}

// The encoded file name cannot be turned back into a path, so line 1 keeps the real one.
function header(cwd: string): string {
  return `# ${resolve(cwd)}\n`;
}

function normalize(text: string): string {
  return text
    .replace(/^\d{4}-\d{2}-\d{2}\s+/, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/\.$/, "")
    .trim();
}

async function addItem(cwd: string, text: string): Promise<{ added: boolean; id: number }> {
  const resolved = await resolveBacklog(cwd);
  const current = resolved.mergedItems;
  const key = normalize(text);
  const existing = current.findIndex((line) => normalize(line.slice(ITEM_PREFIX.length)) === key);
  if (existing !== -1) return { added: false, id: existing + 1 };
  const date = new Date().toISOString().slice(0, 10);
  const merged = mergedContent(resolved);
  const base = merged.trim() ? merged : header(resolved.folder);
  const line = `${ITEM_PREFIX}${date} ${text.replace(/\s+/g, " ").trim()}\n`;
  await persistBacklog(resolved, `${base}${base.endsWith("\n") ? "" : "\n"}${line}`);
  return { added: true, id: current.length + 1 };
}

function formatList(folder: string, lines: string[]): string {
  if (lines.length === 0) return `The backlog for ${folder} is empty.`;
  return lines.map((line, index) => `${index + 1}. ${line.slice(ITEM_PREFIX.length)}`).join("\n");
}

interface BacklogFile {
  // Undefined when the user deleted line 1, so the real folder is unknown.
  folder: string | undefined;
  path: string;
  count: number;
  resolved?: ResolvedBacklog;
}

async function listFolders(): Promise<BacklogFile[]> {
  const dir = join(getAgentDir(), BACKLOG_DIR);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const folders: BacklogFile[] = [];
  for (const name of names.filter((name) => name.endsWith(".md")).sort()) {
    const legacy = join(dir, name);
    // One unreadable entry must not abort the whole listing.
    let content: string;
    try {
      content = (await readBacklog(legacy)) ?? "";
    } catch {
      continue;
    }
    const first = content.split("\n", 1)[0]!;
    const candidate = first.startsWith("# ") ? first.slice(2).trim() : undefined;
    const folder = candidate !== undefined && isAbsolute(candidate) ? candidate : undefined;
    if (folder === undefined) {
      folders.push({ folder, path: legacy, count: items(content).length });
      continue;
    }
    let resolved: ResolvedBacklog;
    try {
      resolved = await resolveBacklog(folder);
    } catch {
      folders.push({ folder, path: legacy, count: items(content).length });
      continue;
    }
    folders.push({ folder, path: resolved.primaryPath, count: resolved.mergedItems.length, resolved });
  }
  return folders;
}

function folderLabel({ folder, path, count }: BacklogFile): string {
  return `${folder ?? `${basename(path)} (no folder line)`} (${count})`;
}

async function editBacklog(
  ctx: ExtensionCommandContext,
  title: string,
  content: string,
  save: (content: string) => Promise<void>,
): Promise<void> {
  const edited = await ctx.ui.editor(`Backlog: ${title}`, content);
  if (edited === undefined || edited === content) return;
  await save(edited.endsWith("\n") ? edited : `${edited}\n`);
}

export default function (pi: ExtensionAPI) {
  pi.registerTool<typeof BacklogParams, undefined>({
    name: "backlog",
    label: "Backlog",
    description:
      "Keep a running backlog for the current working folder: problems, ideas, and follow-ups outside the current task. Add, edit, or remove items only after the user agrees. Each folder has its own list; pass folder to use another folder's list, and use folders to find them. If the folder has a .notes/ or _notes/ folder, its list is BACKLOG.md inside that notes folder (items from the other notes folder and the agent folder merge there on the next write); otherwise the list lives in Pi's agent folder and nothing is written to the project. Follow the notes skill for the notes schema if available; this tool owns only BACKLOG.md, which is never archived.",
    promptSnippet: "Record user-approved out-of-scope problems and follow-ups for later",
    promptGuidelines: [
      "When you notice a problem outside the current task that the user would want handled later, ask in your reply whether to add it to the backlog, quoting the one-line item. Call backlog add only after the user agrees. Skip style nits and anything you will fix now.",
      "Call backlog list before planning work that may touch known issues. When you finish an item, ask whether to remove it, and call backlog done only after the user agrees.",
      "Use backlog edit to reword or update an item when the user asks or agrees; it keeps the item's date.",
      "Pass folder to add, edit, or remove items in another folder's backlog only when the user asks for that folder.",
      "Backlog actions never create, rename, or reorganise the notes folder itself; folder migration and the .plans/, .specs/, and .archive/ schema belong to the notes skill.",
    ],
    parameters: BacklogParams,
    renderCall(args, theme, _context) {
      const detail =
        args.action === "add"
          ? (args.text ?? "")
          : args.action === "edit"
            ? `#${args.id ?? "?"} ${args.text ?? ""}`
            : args.action === "done"
              ? `#${args.id ?? "?"}`
              : "";
      const where = args.action !== "folders" && args.folder ? ` in ${args.folder}` : "";
      return new Text(
        theme.fg("toolTitle", theme.bold(`backlog ${args.action ?? ""}`)) +
          (detail || where ? ` ${theme.fg("muted", `${detail}${where}`.trim())}` : ""),
        0,
        0,
      );
    },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const result = (text: string) => ({ content: [{ type: "text" as const, text }], details: undefined });

      if (params.action === "folders") {
        await ensureNotesIndex(ctx.cwd);
        const folders = await listFolders();
        if (folders.length === 0) return result("No folder has a backlog yet.");
        return result(folders.map(folderLabel).join("\n"));
      }

      const folder = params.folder ?? ctx.cwd;
      if (!isAbsolute(folder)) throw new Error("folder must be an absolute path.");

      if (params.action === "add") {
        const text = params.text?.trim();
        if (!text) throw new Error("backlog add needs text.");
        const { added, id } = await addItem(folder, text);
        return result(added ? `Added #${id}.` : `Already on the backlog as #${id}.`);
      }

      if (params.action === "edit" || params.action === "done") {
        if (params.id === undefined) throw new Error(`backlog ${params.action} needs an id from backlog list.`);
        const text = params.text?.replace(/\s+/g, " ").trim();
        if (params.action === "edit" && !text) throw new Error("backlog edit needs text.");
        const resolved = await resolveBacklog(folder);
        const content = mergedContent(resolved);
        const target = resolved.mergedItems[params.id - 1];
        if (target === undefined)
          throw new Error(`No backlog item #${params.id}. Call backlog list for current numbers.`);
        const lines = content.split("\n");
        let index = -1;
        let seen = 0;
        for (let i = 0; i < lines.length; i++) {
          if (!lines[i]!.startsWith(ITEM_PREFIX)) continue;
          seen++;
          if (seen === params.id) {
            index = i;
            break;
          }
        }
        if (params.action === "done") {
          lines.splice(index, 1);
          await persistBacklog(resolved, lines.join("\n"));
          return result(`Removed #${params.id}: ${target.slice(ITEM_PREFIX.length)}`);
        }
        const date = /^- (\d{4}-\d{2}-\d{2}) /.exec(target)?.[1];
        lines[index] = `${ITEM_PREFIX}${date ? `${date} ` : ""}${text}`;
        await persistBacklog(resolved, lines.join("\n"));
        return result(`Updated #${params.id}: ${lines[index]!.slice(ITEM_PREFIX.length)}`);
      }

      const resolved = await resolveBacklog(folder);
      if (!resolved.exists && params.folder !== undefined) throw new Error(`${folder} has no backlog.`);
      return result(formatList(resolve(folder), resolved.mergedItems));
    },
  });

  pi.on("before_agent_start", async (event, ctx) => {
    const count = (await resolveBacklog(ctx.cwd)).mergedItems.length;
    if (count === 0) return;
    event.systemPromptOptions.sections[SECTION_KEY] =
      `This folder has ${count} backlog item${count === 1 ? "" : "s"}; call backlog list to see them.`;
  });

  pi.registerCommand("backlog", {
    description: "Edit this folder's backlog, add an item, or open another folder's list",
    handler: async (args, ctx) => {
      const input = args.trim();
      try {
        if (input === "add" || input.startsWith("add ")) {
          const text = input.slice("add".length).trim();
          if (!text) {
            ctx.ui.notify("Usage: /backlog add <text>", "error");
            return;
          }
          const { added, id } = await addItem(ctx.cwd, text);
          ctx.ui.notify(added ? `Added backlog item #${id}` : `Already on the backlog as #${id}`, "info");
          return;
        }
        if (!ctx.hasUI) {
          ctx.ui.notify("backlog requires interactive mode", "error");
          return;
        }
        if (input === "all") {
          await ensureNotesIndex(ctx.cwd);
          const folders = await listFolders();
          if (folders.length === 0) {
            ctx.ui.notify("No folder has a backlog yet", "info");
            return;
          }
          const labels = folders.map(folderLabel);
          const choice = await ctx.ui.select("Backlogs", labels);
          if (choice === undefined) return;
          const picked = folders[labels.indexOf(choice)]!;
          const resolved = picked.resolved;
          if (resolved) {
            await editBacklog(ctx, picked.folder ?? basename(picked.path), mergedContent(resolved), (content) =>
              persistBacklog(resolved, content),
            );
          } else {
            const content = (await readBacklog(picked.path)) ?? "";
            await editBacklog(ctx, picked.folder ?? basename(picked.path), content, (edited) =>
              writeBacklog(picked.path, edited),
            );
          }
          return;
        }
        const folder = input ? resolve(ctx.cwd, input) : ctx.cwd;
        const resolved = await resolveBacklog(folder);
        await editBacklog(ctx, folder, resolved.exists ? mergedContent(resolved) : header(folder), (content) =>
          persistBacklog(resolved, content),
        );
      } catch (error) {
        ctx.ui.notify(`backlog failed: ${error instanceof Error ? error.message : String(error)}`, "error");
      }
    },
  });
}
