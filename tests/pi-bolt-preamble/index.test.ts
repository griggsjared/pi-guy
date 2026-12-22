import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import piBoltPreamble from "../../src/pi-bolt-preamble/index.ts";
import { captureHandlers } from "../helpers/pi.ts";

test("replaces the default opening with stock Pi's and leaves a custom prompt alone", async () => {
  const { handlers, on } = captureHandlers();
  piBoltPreamble({ on } as unknown as ExtensionAPI);
  const system = (preamble: string) => ({ role: "system", content: "", sections: { preamble, cwd: "/work" } });
  const user = { role: "user", content: "Some other build's default." };

  await handlers.get("before_agent_start")![0]!({ systemPromptOptions: { customPrompt: "My own prompt." } }, {});
  const result = await handlers.get("context_with_system")![0]!(
    { messages: [system("Some other build's default."), user, system("My own prompt.")] },
    {},
  );

  assert.deepEqual(result.messages, [
    system(
      "You are a coding assistant running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code.",
    ),
    user,
    system("My own prompt."),
  ]);
});
