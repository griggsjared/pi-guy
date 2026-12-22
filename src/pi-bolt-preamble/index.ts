import type { BeforeAgentStartEvent, ExtensionAPI } from "@earendil-works/pi-coding-agent";

const PI_DEFAULT_PREAMBLE =
  "You are a coding assistant running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code.";

export default function (pi: ExtensionAPI) {
  let promptOptions: BeforeAgentStartEvent["systemPromptOptions"] | undefined;

  // Kept by reference, so a custom prompt set by a later handler is seen too.
  pi.on("before_agent_start", (event) => {
    promptOptions = event.systemPromptOptions;
  });

  // Edits each request rather than forcing a whole prompt from before_agent_start, which would drop section updates.
  pi.on("context_with_system", (event) => {
    // Any preamble other than the user's own is the build's default, however it is worded.
    if (!promptOptions) return;
    const { customPrompt } = promptOptions;
    return {
      messages: event.messages.map((message) => {
        if (message.role !== "system") return message;
        const preamble = message.sections?.preamble;
        if (preamble === undefined || preamble === customPrompt) return message;
        return { ...message, sections: { ...message.sections, preamble: PI_DEFAULT_PREAMBLE } };
      }),
    };
  });
}
