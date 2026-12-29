import type { Api, Model } from "@earendil-works/pi-ai";
import { resolveCliModel } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { BTW_BEFORE_REQUEST_EVENT, FAST_MODE_MODEL_ENV, FAST_MODE_REQUEST_EVENT } from "../lib/events.ts";
import type { BtwBeforeRequest, FastModeRequest } from "../lib/events.ts";
import { loadSettingsSection, updateSettingsSection } from "../lib/settings.ts";
import { registerCodex, supportsCodex } from "./codex.ts";

const FAST_MODE_KEY = "fast-mode";

export default async function (pi: ExtensionAPI) {
  const childModel = process.env[FAST_MODE_MODEL_ENV];
  delete process.env[FAST_MODE_MODEL_ENV];
  const settings = (await loadSettingsSection(FAST_MODE_KEY)) as
    | { enabled?: unknown; activeModels?: unknown }
    | undefined;
  if (settings?.enabled === false) return;
  if (childModel) {
    registerCodex(pi, (model) => supportsCodex(model) && childModel === `${model.provider}/${model.id}`);
    return;
  }

  let activeModels = new Set<string>(Array.isArray(settings?.activeModels) ? settings.activeModels : []);
  const shouldUseFastMode = (model: Model<Api>) =>
    supportsCodex(model) && activeModels.has(`${model.provider}/${model.id}`);
  const ensureCodex = registerCodex(pi, shouldUseFastMode);
  const showStatus = (ctx: ExtensionContext, model: Model<Api> | undefined) => {
    if (!ctx.hasUI) return;
    const active = model && ensureCodex(ctx) && shouldUseFastMode(model);
    ctx.ui.setStatus(FAST_MODE_KEY, active ? ctx.ui.theme.fg("warning", "f") : undefined);
  };

  pi.events.on(BTW_BEFORE_REQUEST_EVENT, (data) => {
    // /btw bypasses turn_start, where we normally pick up a refreshed provider.
    ensureCodex((data as BtwBeforeRequest).ctx);
  });
  pi.events.on(FAST_MODE_REQUEST_EVENT, (data) => {
    const { ctx, model, fast, thinkingLevel, reply } = data as FastModeRequest;
    if (fast === false || !ensureCodex(ctx)) return;
    const isCurrentModel = ctx.model && model === `${ctx.model.provider}/${ctx.model.id}`;
    const target = isCurrentModel ? ctx.model : resolveChildModel(ctx, model, thinkingLevel);
    if (!target || !supportsCodex(target)) return;
    const modelKey = `${target.provider}/${target.id}`;
    if (
      activeModels.has(modelKey) ||
      (fast === true && (isCurrentModel || ctx.modelRegistry.find(target.provider, target.id)))
    ) {
      reply(modelKey);
    }
  });
  pi.on("session_start", (_event, ctx) => showStatus(ctx, ctx.model));
  pi.on("model_select", (event, ctx) => showStatus(ctx, event.model));
  pi.on("session_shutdown", (_event, ctx) => showStatus(ctx, undefined));

  pi.registerCommand("fast", {
    description: "Toggle fast mode for the current model: /fast [on|off|toggle|status]",
    async handler(args, ctx) {
      const action = args.trim().toLowerCase();
      if (!["", "toggle", "on", "off", "status"].includes(action)) {
        ctx.ui.notify("Usage: /fast [on|off|toggle|status]", "error");
        return;
      }
      const model = ctx.model;
      if (!model || !supportsCodex(model)) {
        showStatus(ctx, undefined);
        ctx.ui.notify("Fast mode unavailable for this model", "info");
        return;
      }
      const modelKey = `${model.provider}/${model.id}`;
      const turnOff = action === "off" || ((action === "" || action === "toggle") && activeModels.has(modelKey));
      if (!ensureCodex(ctx)) {
        showStatus(ctx, undefined);
        if (!turnOff) {
          ctx.ui.notify("Fast mode unavailable: cannot control the Codex provider", "info");
          return;
        }
      }
      if (action !== "status") {
        try {
          const saved = await updateSettingsSection(FAST_MODE_KEY, (section) => {
            const next = new Set<string>(Array.isArray(section.activeModels) ? section.activeModels : []);
            if (turnOff) next.delete(modelKey);
            else next.add(modelKey);
            return { activeModels: [...next] };
          });
          activeModels = new Set(saved.activeModels);
        } catch (error) {
          ctx.ui.notify(`Could not save fast mode: ${error instanceof Error ? error.message : String(error)}`, "error");
          return;
        }
      }
      showStatus(ctx, ctx.model);
      ctx.ui.notify(`Fast mode ${activeModels.has(modelKey) ? "on" : "off"}`, "info");
    },
  });
}

function resolveChildModel(ctx: ExtensionContext, model: string, thinkingLevel?: string) {
  const models = ctx.modelRegistry.getAll();
  // Adapt the extension registry to the different CLI runtimes in Pi and Pi-Bolt.
  const adapter = {
    getModels: () => models,
    getModelChoices: () => ({ models, model: (choice: Model<Api>) => choice }),
    hasConfiguredAuth(provider: string) {
      const candidate = models.find((entry) => entry.provider === provider);
      return !!candidate && ctx.modelRegistry.hasConfiguredAuth(candidate);
    },
  };
  const modelRuntime: Pick<ModelRuntime, "getModels" | "hasConfiguredAuth"> = adapter;
  return resolveCliModel({
    cliModel: model,
    cliThinking: thinkingLevel as ExtensionContext["thinkingLevel"],
    modelRuntime: modelRuntime as ModelRuntime,
  }).model;
}
