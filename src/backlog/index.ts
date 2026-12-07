import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

const BACKLOG_DIR = "backlog";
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
function backlogPath(cwd: string): string {
  const safePath = resolve(cwd)
    .replace(/^[/\\]/, "")
    .replace(/[/\\:]/g, "-");
  return join(getAgentDir(), BACKLOG_DIR, `--${safePath}--.md`);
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
  await writeFile(path, content);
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
  const path = backlogPath(cwd);
  const content = await readBacklog(path);
  const current = items(content);
  const key = normalize(text);
  const existing = current.findIndex((line) => normalize(line.slice(ITEM_PREFIX.length)) === key);
  if (existing !== -1) return { added: false, id: existing + 1 };
  const date = new Date().toISOString().slice(0, 10);
  const base = content?.trim() ? content : header(cwd);
  const line = `${ITEM_PREFIX}${date} ${text.replace(/\s+/g, " ").trim()}\n`;
  await writeBacklog(path, `${base}${base.endsWith("\n") ? "" : "\n"}${line}`);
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
    const path = join(dir, name);
    const content = (await readBacklog(path)) ?? "";
    const first = content.split("\n", 1)[0]!;
    folders.push({ folder: first.startsWith("# ") ? first.slice(2) : undefined, path, count: items(content).length });
  }
  return folders;
}

function folderLabel({ folder, path, count }: BacklogFile): string {
  return `${folder ?? `${basename(path)} (no folder line)`} (${count})`;
}

async function editBacklog(ctx: ExtensionCommandContext, path: string, title: string, empty: string): Promise<void> {
  const content = (await readBacklog(path)) ?? empty;
  const edited = await ctx.ui.editor(`Backlog: ${title}`, content);
  if (edited === undefined || edited === content) return;
  await writeBacklog(path, edited.endsWith("\n") ? edited : `${edited}\n`);
}

export default function (pi: ExtensionAPI) {
  pi.registerTool<typeof BacklogParams, undefined>({
    name: "backlog",
    label: "Backlog",
    description:
      "Keep a running backlog for the current working folder: problems, ideas, and follow-ups outside the current task. Add, edit, or remove items only after the user agrees. Each folder has its own list; pass folder to use another folder's list, and use folders to find them.",
    promptSnippet: "Record user-approved out-of-scope problems and follow-ups for later",
    promptGuidelines: [
      "When you notice a problem outside the current task that the user would want handled later, ask in your reply whether to add it to the backlog, quoting the one-line item. Call backlog add only after the user agrees. Skip style nits and anything you will fix now.",
      "Call backlog list before planning work that may touch known issues. When you finish an item, ask whether to remove it, and call backlog done only after the user agrees.",
      "Use backlog edit to reword or update an item when the user asks or agrees; it keeps the item's date.",
      "Pass folder to add, edit, or remove items in another folder's backlog only when the user asks for that folder.",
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
        const path = backlogPath(folder);
        const content = (await readBacklog(path)) ?? "";
        const target = items(content)[params.id - 1];
        if (target === undefined)
          throw new Error(`No backlog item #${params.id}. Call backlog list for current numbers.`);
        const lines = content.split("\n");
        const index = lines.indexOf(target);
        if (params.action === "done") {
          lines.splice(index, 1);
          await writeBacklog(path, lines.join("\n"));
          return result(`Removed #${params.id}: ${target.slice(ITEM_PREFIX.length)}`);
        }
        const date = /^- (\d{4}-\d{2}-\d{2}) /.exec(target)?.[1];
        lines[index] = `${ITEM_PREFIX}${date ? `${date} ` : ""}${text}`;
        await writeBacklog(path, lines.join("\n"));
        return result(`Updated #${params.id}: ${lines[index]!.slice(ITEM_PREFIX.length)}`);
      }

      const content = await readBacklog(backlogPath(folder));
      if (content === undefined && params.folder !== undefined) throw new Error(`${folder} has no backlog.`);
      return result(formatList(resolve(folder), items(content)));
    },
  });

  pi.on("before_agent_start", async (event, ctx) => {
    const count = items(await readBacklog(backlogPath(ctx.cwd))).length;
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
          const folders = await listFolders();
          if (folders.length === 0) {
            ctx.ui.notify("No folder has a backlog yet", "info");
            return;
          }
          const labels = folders.map(folderLabel);
          const choice = await ctx.ui.select("Backlogs", labels);
          if (choice === undefined) return;
          const picked = folders[labels.indexOf(choice)]!;
          await editBacklog(ctx, picked.path, picked.folder ?? basename(picked.path), "");
          return;
        }
        const folder = input ? resolve(ctx.cwd, input) : ctx.cwd;
        await editBacklog(ctx, backlogPath(folder), folder, header(folder));
      } catch (error) {
        ctx.ui.notify(`backlog failed: ${error instanceof Error ? error.message : String(error)}`, "error");
      }
    },
  });
}
