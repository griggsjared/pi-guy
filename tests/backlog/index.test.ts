import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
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
  assert.equal(
    await call("/work", { action: "folders" }),
    "--work-headless--.md (no folder line) (1)\n/work/new (1)\n/work/starbase (1)\n/work/starbase/web (1)",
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
