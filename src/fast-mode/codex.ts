import { clampThinkingLevel, getSystemMessageText } from "@earendil-works/pi-ai";
import type {
  Api,
  Message,
  Model,
  OpenAICodexResponsesOptions,
  Provider,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import { calculateContextTokens } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const PROVIDER = "openai-codex";
const API = "openai-codex-responses";
const CHARS_PER_TOKEN = 3.5;
const IMAGE_CHARS = 4_800;
const CONTEXT_MARGIN_TOKENS = 4_096;
const CONTEXT_MARGIN_RATIO = 0.15;
const MIN_OUTPUT_WITH_RATIO_TOKENS = 32_768;
export const DEFAULT_CODEX_MODELS = [`${PROVIDER}/gpt-6.3-astra`];

export function supportsCodex(model: Model<Api>): boolean {
  return model.provider === PROVIDER && model.api === API;
}

// Pi's extension loader exposes neither the simple stream's token budget nor its input estimator.
function estimateMessageTokens(message: Message): number {
  if (message.role === "system") {
    let tokens = Math.ceil(getSystemMessageText(message).length / CHARS_PER_TOKEN);
    for (const tools of [message.toolsAdded, message.toolsRemoved]) {
      if (tools?.length) tokens += Math.ceil(JSON.stringify(tools).length / CHARS_PER_TOKEN);
    }
    return tokens;
  }
  if (typeof message.content === "string") return Math.ceil(message.content.length / CHARS_PER_TOKEN);
  let chars = 0;
  for (const block of message.content) {
    if (block.type === "text") chars += block.text.length;
    else if (block.type === "image") chars += IMAGE_CHARS;
    else if (block.type === "thinking") chars += block.thinking.length;
    else chars += block.name.length + JSON.stringify(block.arguments).length;
  }
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

function outputTokenLimit(model: Model<Api>, { messages }: TranscriptContext, requested = model.maxTokens): number {
  if (model.contextWindow <= 0) return Math.max(1, requested);
  let input = 0;
  let firstUncounted = 0;
  let latestTimestamp = -Infinity;
  for (const [index, message] of messages.entries()) {
    // A newer prefix (e.g. a compaction summary) invalidates earlier usage totals.
    if (
      message.role === "assistant" &&
      message.timestamp >= latestTimestamp &&
      message.stopReason !== "aborted" &&
      message.stopReason !== "error"
    ) {
      const used = calculateContextTokens(message.usage);
      if (used > 0) {
        input = used;
        firstUncounted = index + 1;
      }
    }
    latestTimestamp = Math.max(latestTimestamp, message.timestamp);
  }
  for (let i = firstUncounted; i < messages.length; i++) input += estimateMessageTokens(messages[i]!);
  const remaining = model.contextWindow - input;
  const margin = Math.max(CONTEXT_MARGIN_TOKENS, Math.ceil(input * CONTEXT_MARGIN_RATIO));
  const room =
    remaining - margin >= MIN_OUTPUT_WITH_RATIO_TOKENS
      ? remaining - margin
      : Math.min(MIN_OUTPUT_WITH_RATIO_TOKENS, remaining - CONTEXT_MARGIN_TOKENS);
  return Math.min(requested, Math.max(1, room));
}

export function registerCodex(pi: ExtensionAPI, shouldUseFastMode: (model: Model<Api>) => boolean) {
  let current: { provider: Provider; ownsStreams: () => boolean; restore: () => void } | undefined;

  // Replacing the provider would discard Pi's live catalog or retain obsolete models.json overrides.
  const ensureCodex = ({ modelRegistry }: ExtensionContext) => {
    const codex = modelRegistry.getProvider(PROVIDER);
    if (current && current.provider === codex) return current.ownsStreams();
    current?.restore();
    current = undefined;
    if (!codex || modelRegistry.getRegisteredProviderIds().includes(PROVIDER)) return false;

    const { stream, streamSimple } = codex;
    const ownsStreams = () => codex.stream === wrapped.stream && codex.streamSimple === wrapped.streamSimple;
    const usePriority = (model: Model<Api>) =>
      modelRegistry.getProvider(PROVIDER) === codex && ownsStreams() && shouldUseFastMode(model);
    const wrapped: Pick<Provider, "stream" | "streamSimple"> = {
      stream(model, context, options) {
        if (!usePriority(model) || (options && "serviceTier" in options && options.serviceTier !== undefined)) {
          return stream(model, context, options);
        }
        return stream<Api>(model, context, { ...options, serviceTier: "priority" });
      },
      streamSimple(model, context, options) {
        if (!usePriority(model) || !options?.apiKey) {
          return streamSimple(model, context, options);
        }
        const effort = options.reasoning ? clampThinkingLevel(model, options.reasoning) : "off";
        // Pi prices priority from native request options, not the outgoing payload.
        const priority: OpenAICodexResponsesOptions = {
          ...options,
          maxTokens: outputTokenLimit(model, context, options.maxTokens),
          reasoningEffort: effort !== "off" ? effort : model.reasoning ? "none" : undefined,
          serviceTier: "priority",
        };
        return stream(model, context, priority);
      },
    };
    Object.assign(codex, wrapped);
    current = {
      provider: codex,
      ownsStreams,
      restore() {
        if (codex.stream === wrapped.stream) codex.stream = stream;
        if (codex.streamSimple === wrapped.streamSimple) codex.streamSimple = streamSimple;
      },
    };
    return true;
  };

  pi.on("session_start", (_event, ctx) => {
    ensureCodex(ctx);
  });
  pi.on("turn_start", (_event, ctx) => {
    ensureCodex(ctx);
  });
  pi.on("session_shutdown", () => {
    current?.restore();
    current = undefined;
  });
  return ensureCodex;
}
