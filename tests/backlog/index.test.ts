import assert from "node:assert/strict";
import { chmod, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import backlog from "../../src/backlog/index.ts";
import { tempDir } from "../helpers/fs.ts";
import { captureCommands, captureHandlers } from "../helpers/pi.ts";

async function setUp(t: TestContext) {
  const agentDir = await tempDir(t, "pi-backlog-");
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  });
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-17T12:00:00Z") });

  let tool: ToolDefinition | undefined;
  const { handlers, on } = captureHandlers();
  const { commands, registerCommand } = captureCommands();
  backlog({
    on,
    registerCommand,
    registerTool: (definition: ToolDefinition) => {
      tool = definition;
    },
  } as unknown as ExtensionAPI);
  assert.ok(tool);

  const call = async (cwd: string, params: Record<string, unknown>) => {
    const result = await tool!.execute("id", params as never, undefined, undefined, { cwd } as never);
    return (result.content[0] as { text: string }).text;
  };
  const section = async (cwd: string) => {
    const event = { systemPromptOptions: { sections: {} as Record<string, string> } };
    for (const handler of handlers.get("before_agent_start")!) await handler(event, { cwd });
    return event.systemPromptOptions.sections.backlog;
  };
  const file = (folder: string) => join(agentDir, "backlog", `--${folder.slice(1).replaceAll("/", "-")}--.md`);
  return { call, section, file, command: commands.get("backlog")! };
}

test("the agent adds items to the current folder's list, duplicates are skipped, and the prompt shows the count", async (t) => {
  const { call, section, file } = await setUp(t);
  const cwd = "/work/starbase";

  assert.equal(await section(cwd), undefined);
  assert.equal(await call(cwd, { action: "list" }), "The backlog for /work/starbase is empty.");
  assert.equal(await call(cwd, { action: "add", text: "web_fetch ignores charset" }), "Added #1.");
  assert.equal(await call(cwd, { action: "add", text: "statusline  clips   names" }), "Added #2.");
  assert.equal(await call(cwd, { action: "add", text: "Web_fetch ignores charset." }), "Already on the backlog as #1.");
  await assert.rejects(call(cwd, { action: "add", text: " " }), /needs text/);

  assert.equal(
    await readFile(file(cwd), "utf8"),
    "# /work/starbase\n- 2026-11-17 web_fetch ignores charset\n- 2026-11-17 statusline clips names\n",
  );
  assert.equal(
    await call(cwd, { action: "list" }),
    "1. 2026-11-17 web_fetch ignores charset\n2. 2026-11-17 statusline clips names",
  );
  assert.equal(await section(cwd), "This folder has 2 backlog items; call backlog list to see them.");
});

test("edit rewords an item keeping its date, done deletes its line, and both reject numbers not on the list", async (t) => {
  const { call, section, file } = await setUp(t);
  const cwd = "/work/starbase";
  await call(cwd, { action: "add", text: "first" });
  await call(cwd, { action: "add", text: "second" });
  t.mock.timers.tick(24 * 60 * 60 * 1000);

  assert.equal(
    await call(cwd, { action: "edit", id: 2, text: "second,  reworded" }),
    "Updated #2: 2026-11-17 second, reworded",
  );
  await assert.rejects(call(cwd, { action: "edit", id: 2, text: " " }), /needs text/);
  await assert.rejects(call(cwd, { action: "edit", id: 3, text: "third" }), /No backlog item #3/);
  assert.equal(await call(cwd, { action: "done", id: 1 }), "Removed #1: 2026-11-17 first");
  assert.equal(await readFile(file(cwd), "utf8"), "# /work/starbase\n- 2026-11-17 second, reworded\n");
  assert.equal(await section(cwd), "This folder has 1 backlog item; call backlog list to see them.");
  await assert.rejects(call(cwd, { action: "done", id: 2 }), /No backlog item #2/);
});

test("each working folder keeps its own list, and the agent can read, change, and find other folders' lists", async (t) => {
  const { call, file } = await setUp(t);
  await call("/work/starbase", { action: "add", text: "starbase item" });
  await call("/work/starbase/web", { action: "add", text: "web item" });

  assert.equal(await call("/work/starbase", { action: "list" }), "1. 2026-11-17 starbase item");
  assert.equal(
    await call("/work/starbase", { action: "list", folder: "/work/starbase/web" }),
    "1. 2026-11-17 web item",
  );
  await assert.rejects(call("/work/starbase", { action: "list", folder: "/work/other" }), /has no backlog/);
  await assert.rejects(call("/work/starbase", { action: "add", folder: "web", text: "x" }), /absolute path/);

  const other = "/work/starbase/web";
  assert.equal(await call("/work/starbase", { action: "add", folder: other, text: "second web item" }), "Added #2.");
  await call("/work/starbase", { action: "edit", folder: other, id: 1, text: "web item, reworded" });
  await call("/work/starbase", { action: "done", folder: other, id: 2 });
  assert.equal(await readFile(file(other), "utf8"), "# /work/starbase/web\n- 2026-11-17 web item, reworded\n");
  await call("/work/starbase", { action: "add", folder: "/work/new", text: "new item" });
  assert.equal(await readFile(file("/work/new"), "utf8"), "# /work/new\n- 2026-11-17 new item\n");
  assert.equal(await call("/work/starbase", { action: "list" }), "1. 2026-11-17 starbase item");

  await writeFile(file("/work/headless"), "- 2026-11-17 orphan\n");
  await writeFile(file("/work/relative"), "# work/relative\n- 2026-11-17 orphan\n");
  await mkdir(file("/work/adir"));
  assert.equal(
    await call("/work", { action: "folders" }),
    "--work-headless--.md (no folder line) (1)\n/work/new (1)\n--work-relative--.md (no folder line) (1)\n/work/starbase (1)\n/work/starbase/web (1)",
  );
});

test("/backlog saves the user's edits, keeps the file on cancel, and opens other folders", async (t) => {
  const { command, file } = await setUp(t);
  const notices: Array<[string, string | undefined]> = [];
  const prompts: Array<[string, string | undefined]> = [];
  const choices: string[][] = [];
  let reply: string | undefined;
  let choice: string | undefined;
  const ctx = (cwd: string) =>
    ({
      cwd,
      hasUI: true,
      ui: {
        notify: (message: string, type?: string) => notices.push([message, type]),
        editor: async (title: string, prefill?: string) => {
          prompts.push([title, prefill]);
          return reply;
        },
        select: async (_title: string, options: string[]) => {
          choices.push(options);
          return choice;
        },
      },
    }) as never;

  await command.handler("add keep this", ctx("/work/starbase"));
  assert.deepEqual(notices, [["Added backlog item #1", "info"]]);
  const original = "# /work/starbase\n- 2026-11-17 keep this\n";

  reply = undefined;
  await command.handler("", ctx("/work/starbase"));
  assert.deepEqual(prompts.at(-1), ["Backlog: /work/starbase", original]);
  assert.equal(await readFile(file("/work/starbase"), "utf8"), original);

  reply = "# /work/starbase\n- 2026-11-17 reworded";
  await command.handler("", ctx("/work/starbase"));
  assert.equal(await readFile(file("/work/starbase"), "utf8"), "# /work/starbase\n- 2026-11-17 reworded\n");

  reply = undefined;
  await command.handler("../other", ctx("/work/starbase"));
  assert.deepEqual(prompts.at(-1), ["Backlog: /work/other", "# /work/other\n"]);

  await writeFile(file("/work/headless"), "- 2026-11-17 orphan\n");
  reply = "- 2026-11-17 orphan, kept\n";
  choice = "--work-headless--.md (no folder line) (1)";
  await command.handler("all", ctx("/elsewhere"));
  assert.deepEqual(choices.at(-1), ["--work-headless--.md (no folder line) (1)", "/work/starbase (1)"]);
  assert.equal(await readFile(file("/work/headless"), "utf8"), "- 2026-11-17 orphan, kept\n");
  reply = undefined;
  choice = "/work/starbase (1)";
  await command.handler("all", ctx("/elsewhere"));
  assert.deepEqual(prompts.at(-1), ["Backlog: /work/starbase", "# /work/starbase\n- 2026-11-17 reworded\n"]);

  reply = "";
  await command.handler("", ctx("/work/starbase"));
  await command.handler("add after clearing", ctx("/work/starbase"));
  assert.equal(await readFile(file("/work/starbase"), "utf8"), "# /work/starbase\n- 2026-11-17 after clearing\n");

  await mkdir(file("/work/dir"));
  await command.handler("/work/dir", ctx("/work"));
  assert.match(notices.at(-1)![0], /^backlog failed:/);
  assert.equal(notices.at(-1)![1], "error");
});

test("a folder with a notes folder keeps its backlog in BACKLOG.md there, with .notes winning over _notes", async (t) => {
  const { call, section, file } = await setUp(t);
  const project = await tempDir(t, "pi-backlog-project-");
  await mkdir(join(project, "_notes"));
  await mkdir(join(project, ".notes"));

  assert.equal(await call(project, { action: "add", text: "in the notes folder" }), "Added #1.");
  assert.equal(
    await readFile(join(project, ".notes", "BACKLOG.md"), "utf8"),
    `# ${project}\n- 2026-11-17 in the notes folder\n`,
  );
  await assert.rejects(readFile(join(project, "_notes", "BACKLOG.md"), "utf8"));
  assert.equal(await readFile(file(project), "utf8"), `# ${project}\n`);
  assert.equal(await section(project), "This folder has 1 backlog item; call backlog list to see them.");
});

test("items in a notes BACKLOG.md and the default file merge on read without touching either file until a write", async (t) => {
  const { call, file } = await setUp(t);
  const project = await tempDir(t, "pi-backlog-project-");
  await mkdir(join(project, ".notes"));
  const notesContent = `# ${project}\n- 2026-11-01 notes item\n`;
  const legacyContent = `# ${project}\n- 2026-11-02 notes item\n- 2026-11-03 legacy item\n`;
  await writeFile(join(project, ".notes", "BACKLOG.md"), notesContent);
  await mkdir(dirname(file(project)), { recursive: true });
  await writeFile(file(project), legacyContent);

  assert.equal(await call(project, { action: "list" }), "1. 2026-11-01 notes item\n2. 2026-11-03 legacy item");
  assert.equal(await call(project, { action: "folders" }), `${project} (2)`);
  assert.equal(await readFile(join(project, ".notes", "BACKLOG.md"), "utf8"), notesContent);
  assert.equal(await readFile(file(project), "utf8"), legacyContent);

  assert.equal(await call(project, { action: "add", text: "new item" }), "Added #3.");
  assert.equal(
    await readFile(join(project, ".notes", "BACKLOG.md"), "utf8"),
    `# ${project}\n- 2026-11-01 notes item\n- 2026-11-03 legacy item\n- 2026-11-17 new item\n`,
  );
  assert.equal(await readFile(file(project), "utf8"), `# ${project}\n`);
});

test("/backlog shows the merged notes backlog and only persists it when the user saves", async (t) => {
  const { command, file } = await setUp(t);
  const project = await tempDir(t, "pi-backlog-project-");
  await mkdir(join(project, ".notes"));
  const notesContent = `# ${project}\n- 2026-11-17 kept\n`;
  const legacyContent = `# ${project}\n- 2026-11-18 legacy item\n`;
  await writeFile(join(project, ".notes", "BACKLOG.md"), notesContent);
  await mkdir(dirname(file(project)), { recursive: true });
  await writeFile(file(project), legacyContent);
  const prompts: Array<[string, string | undefined]> = [];
  let reply: string | undefined;
  const ctx = {
    cwd: project,
    hasUI: true,
    ui: {
      notify: () => {},
      editor: async (title: string, prefill?: string) => {
        prompts.push([title, prefill]);
        return reply;
      },
    },
  } as never;

  await command.handler("", ctx);
  assert.deepEqual(prompts, [[`Backlog: ${project}`, `${notesContent}- 2026-11-18 legacy item\n`]]);
  assert.equal(await readFile(join(project, ".notes", "BACKLOG.md"), "utf8"), notesContent);
  assert.equal(await readFile(file(project), "utf8"), legacyContent);

  reply = `# ${project}\n- 2026-11-17 saved item`;
  await command.handler("", ctx);
  assert.equal(await readFile(join(project, ".notes", "BACKLOG.md"), "utf8"), `${reply}\n`);
  assert.equal(await readFile(file(project), "utf8"), `# ${project}\n`);
});

test("items in _notes/BACKLOG.md survive an empty .notes/ appearing, and the next write lands in .notes/BACKLOG.md", async (t) => {
  const { call } = await setUp(t);
  const project = await tempDir(t, "pi-backlog-project-");
  await mkdir(join(project, "_notes"));
  const old = `# ${project}\n- 2026-11-01 old one\n- 2026-11-02 old two\n`;
  await writeFile(join(project, "_notes", "BACKLOG.md"), old);
  await mkdir(join(project, ".notes"));

  assert.equal(await call(project, { action: "list" }), "1. 2026-11-01 old one\n2. 2026-11-02 old two");
  await assert.rejects(readFile(join(project, ".notes", "BACKLOG.md"), "utf8"));
  assert.equal(await readFile(join(project, "_notes", "BACKLOG.md"), "utf8"), old);

  assert.equal(await call(project, { action: "add", text: "new item" }), "Added #3.");
  const merged = `# ${project}\n- 2026-11-01 old one\n- 2026-11-02 old two\n- 2026-11-17 new item\n`;
  assert.equal(await readFile(join(project, ".notes", "BACKLOG.md"), "utf8"), merged);
  assert.equal(await readFile(join(project, "_notes", "BACKLOG.md"), "utf8"), `# ${project}\n`);
  assert.deepEqual(await readdir(join(project, ".notes")), ["BACKLOG.md"]);

  assert.equal(
    await call(project, { action: "edit", id: 2, text: "old two, reworded" }),
    "Updated #2: 2026-11-02 old two, reworded",
  );
  assert.equal(await call(project, { action: "done", id: 1 }), "Removed #1: 2026-11-01 old one");
  assert.equal(
    await readFile(join(project, ".notes", "BACKLOG.md"), "utf8"),
    `# ${project}\n- 2026-11-02 old two, reworded\n- 2026-11-17 new item\n`,
  );
});

test("a pre-existing notes BACKLOG.md with no agent-folder index appears in folders", async (t) => {
  const { call, file } = await setUp(t);
  const project = await tempDir(t, "pi-backlog-project-");
  await mkdir(join(project, ".notes"));
  await writeFile(join(project, ".notes", "BACKLOG.md"), `# ${project}\n- 2026-11-01 one\n- 2026-11-02 two\n`);

  assert.equal(await call(project, { action: "folders" }), `${project} (2)`);
  assert.equal(await readFile(file(project), "utf8"), `# ${project}\n`);
});

test("a .notes regular file falls through to _notes, and a folder that is a regular file has no backlog", async (t) => {
  const { call } = await setUp(t);
  const project = await tempDir(t, "pi-backlog-project-");
  await writeFile(join(project, ".notes"), "not a folder\n");
  await mkdir(join(project, "_notes"));
  await writeFile(join(project, "_notes", "BACKLOG.md"), `# ${project}\n- 2026-11-01 old item\n`);

  assert.equal(await call(project, { action: "list" }), "1. 2026-11-01 old item");
  assert.equal(await call(project, { action: "add", text: "new item" }), "Added #2.");
  assert.equal(
    await readFile(join(project, "_notes", "BACKLOG.md"), "utf8"),
    `# ${project}\n- 2026-11-01 old item\n- 2026-11-17 new item\n`,
  );
  await assert.rejects(call(project, { action: "list", folder: join(project, ".notes") }), /has no backlog/);
});

test("edit and done apply to items still only in the default file, before any other write", async (t) => {
  const { call, file } = await setUp(t);
  const project = await tempDir(t, "pi-backlog-project-");
  await mkdir(join(project, ".notes"));
  await mkdir(dirname(file(project)), { recursive: true });
  await writeFile(file(project), `# ${project}\n- 2026-11-01 first\n- 2026-11-02 second\n`);

  assert.equal(
    await call(project, { action: "edit", id: 2, text: "second, reworded" }),
    "Updated #2: 2026-11-02 second, reworded",
  );
  assert.equal(
    await readFile(join(project, ".notes", "BACKLOG.md"), "utf8"),
    `# ${project}\n- 2026-11-01 first\n- 2026-11-02 second, reworded\n`,
  );
  assert.equal(await readFile(file(project), "utf8"), `# ${project}\n`);

  assert.equal(await call(project, { action: "done", id: 1 }), "Removed #1: 2026-11-01 first");
  assert.equal(
    await readFile(join(project, ".notes", "BACKLOG.md"), "utf8"),
    `# ${project}\n- 2026-11-02 second, reworded\n`,
  );
});

test("an unreadable legacy file is skipped by list and blocks add without being overwritten", async (t) => {
  if (process.getuid?.() === 0) {
    t.skip("chmod is ineffective as root");
    return;
  }
  const { call, file } = await setUp(t);
  const project = await tempDir(t, "pi-backlog-project-");
  await mkdir(join(project, ".notes"));
  const notesContent = `# ${project}\n- 2026-11-01 notes item\n`;
  const legacyContent = `# ${project}\n- 2026-11-02 legacy item\n`;
  await writeFile(join(project, ".notes", "BACKLOG.md"), notesContent);
  await mkdir(dirname(file(project)), { recursive: true });
  await writeFile(file(project), legacyContent);
  await chmod(file(project), 0o000);

  try {
    assert.equal(await call(project, { action: "list" }), "1. 2026-11-01 notes item");
    await assert.rejects(call(project, { action: "add", text: "new item" }), /could not be read/);
  } finally {
    await chmod(file(project), 0o644);
  }
  assert.equal(await readFile(file(project), "utf8"), legacyContent);
  assert.equal(await readFile(join(project, ".notes", "BACKLOG.md"), "utf8"), notesContent);
});

test("done updates the notes backlog even when the default file cannot be cleared", async (t) => {
  const { call, file } = await setUp(t);
  const project = await tempDir(t, "pi-backlog-project-");
  await mkdir(join(project, ".notes"));
  await writeFile(join(project, ".notes", "BACKLOG.md"), `# ${project}\n- 2026-11-01 one\n- 2026-11-02 two\n`);
  await mkdir(dirname(file(project)), { recursive: true });
  await mkdir(file(project));

  assert.equal(await call(project, { action: "done", id: 1 }), "Removed #1: 2026-11-01 one");
  assert.equal(await readFile(join(project, ".notes", "BACKLOG.md"), "utf8"), `# ${project}\n- 2026-11-02 two\n`);
});

test("edit and done target the numbered duplicate line, not the first identical one", async (t) => {
  const { call, file } = await setUp(t);
  const cwd = "/work/dupes";
  await mkdir(dirname(file(cwd)), { recursive: true });
  await writeFile(file(cwd), `# ${cwd}\n- dup\n- middle\n- dup\n`);

  assert.equal(await call(cwd, { action: "edit", id: 3, text: "dup, reworded" }), "Updated #3: dup, reworded");
  assert.equal(await readFile(file(cwd), "utf8"), `# ${cwd}\n- dup\n- middle\n- dup, reworded\n`);
  assert.equal(await call(cwd, { action: "done", id: 1 }), "Removed #1: dup");
  assert.equal(await readFile(file(cwd), "utf8"), `# ${cwd}\n- middle\n- dup, reworded\n`);
});

test("a primary BACKLOG.md that is a directory is skipped on read and rejects writes without touching other files", async (t) => {
  const { call, file } = await setUp(t);
  const project = await tempDir(t, "pi-backlog-project-");
  await mkdir(join(project, ".notes", "BACKLOG.md"), { recursive: true });
  await mkdir(join(project, "_notes"));
  const otherContent = `# ${project}\n- 2026-11-01 other item\n`;
  const legacyContent = `# ${project}\n- 2026-11-02 legacy item\n`;
  await writeFile(join(project, "_notes", "BACKLOG.md"), otherContent);
  await mkdir(dirname(file(project)), { recursive: true });
  await writeFile(file(project), legacyContent);

  assert.equal(await call(project, { action: "list" }), "1. 2026-11-01 other item\n2. 2026-11-02 legacy item");
  await assert.rejects(call(project, { action: "add", text: "new item" }));
  assert.equal(await readFile(file(project), "utf8"), legacyContent);
  assert.equal(await readFile(join(project, "_notes", "BACKLOG.md"), "utf8"), otherContent);
});

test("a write succeeds and leaves the other notes file untouched when it is unreadable", async (t) => {
  if (process.getuid?.() === 0) {
    t.skip("chmod is ineffective as root");
    return;
  }
  const { call } = await setUp(t);
  const project = await tempDir(t, "pi-backlog-project-");
  await mkdir(join(project, ".notes"));
  await mkdir(join(project, "_notes"));
  const otherContent = `# ${project}\n- 2026-11-01 other item\n`;
  await writeFile(join(project, ".notes", "BACKLOG.md"), `# ${project}\n- 2026-11-01 notes item\n`);
  await writeFile(join(project, "_notes", "BACKLOG.md"), otherContent);
  await chmod(join(project, "_notes", "BACKLOG.md"), 0o000);

  try {
    assert.equal(await call(project, { action: "add", text: "new item" }), "Added #2.");
  } finally {
    await chmod(join(project, "_notes", "BACKLOG.md"), 0o644);
  }
  assert.equal(
    await readFile(join(project, ".notes", "BACKLOG.md"), "utf8"),
    `# ${project}\n- 2026-11-01 notes item\n- 2026-11-17 new item\n`,
  );
  assert.equal(await readFile(join(project, "_notes", "BACKLOG.md"), "utf8"), otherContent);
});
