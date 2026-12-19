import type { Api, Model } from "@earendil-works/pi-ai";
import { resolveCliModel } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { BTW_BEFORE_REQUEST_EVENT, FAST_MODE_MODEL_ENV, FAST_MODE_REQUEST_EVENT } from "../lib/events.ts";
import type { BtwBeforeRequest, FastModeRequest } from "../lib/events.ts";
import { loadSettingsSection, updateSettingsSection } from "../lib/settings.ts";
import { DEFAULT_CODEX_MODELS, registerCodex, supportsCodex } from "./codex.ts";

const FAST_MODE_KEY = "fast-mode";

export default async function (pi: ExtensionAPI) {
  const childModel = process.env[FAST_MODE_MODEL_ENV];
  delete process.env[FAST_MODE_MODEL_ENV];
  const settings = (await loadSettingsSection(FAST_MODE_KEY)) as
    | { enabled?: unknown; active?: unknown; models?: unknown }
    | undefined;
  if (settings?.enabled === false) return;
  if (childModel) {
    registerCodex(pi, (model) => supportsCodex(model) && childModel === `${model.provider}/${model.id}`);
    return;
  }

  let sessionFast = settings?.active === true;
  const configuredModels = settings?.models === undefined ? DEFAULT_CODEX_MODELS : settings.models;
  const eligible = (model: Model<Api>) =>
    supportsCodex(model) &&
    Array.isArray(configuredModels) &&
    configuredModels.includes(`${model.provider}/${model.id}`);
  const shouldUseFastMode = (model: Model<Api>) => sessionFast && eligible(model);
  const ensureCodex = registerCodex(pi, shouldUseFastMode);
  const activeFor = (ctx: ExtensionContext, model?: Model<Api>) =>
    !!model && ensureCodex(ctx) && shouldUseFastMode(model);
  const showStatus = (ctx: ExtensionContext, model: Model<Api> | undefined) => {
    if (ctx.hasUI) ctx.ui.setStatus(FAST_MODE_KEY, activeFor(ctx, model) ? ctx.ui.theme.fg("warning", "f") : undefined);
  };

  pi.events.on(BTW_BEFORE_REQUEST_EVENT, (data) => {
    // /btw bypasses turn_start, where we normally pick up a refreshed provider.
    ensureCodex((data as BtwBeforeRequest).ctx);
  });
  pi.events.on(FAST_MODE_REQUEST_EVENT, (data) => {
    const { ctx, model, fast, thinkingLevel, reply } = data as FastModeRequest;
    if (!(fast ?? sessionFast) || !ensureCodex(ctx)) return;
    const target =
      ctx.model && model === `${ctx.model.provider}/${ctx.model.id}`
        ? ctx.model
        : resolveChildModel(ctx, model, thinkingLevel);
    if (target && eligible(target)) reply(`${target.provider}/${target.id}`);
  });
  pi.on("session_start", (_event, ctx) => showStatus(ctx, ctx.model));
  pi.on("model_select", (event, ctx) => showStatus(ctx, event.model));
  pi.on("session_shutdown", (_event, ctx) => showStatus(ctx, undefined));

  pi.registerCommand("fast", {
    description: "Toggle fast mode for configured models: /fast [on|off|toggle|status]",
    async handler(args, ctx) {
      const action = args.trim().toLowerCase();
      if (!["", "toggle", "on", "off", "status"].includes(action)) {
        ctx.ui.notify("Usage: /fast [on|off|toggle|status]", "error");
        return;
      }
      if (action !== "status") {
        const next = action === "on" ? true : action === "off" ? false : !sessionFast;
        try {
          await updateSettingsSection(FAST_MODE_KEY, { active: next });
        } catch (error) {
          ctx.ui.notify(`Could not save fast mode: ${error instanceof Error ? error.message : String(error)}`, "error");
          return;
        }
        sessionFast = next;
        showStatus(ctx, ctx.model);
      }
      const status = !sessionFast ? "off" : activeFor(ctx, ctx.model) ? "on" : "on, but unavailable for this model";
      ctx.ui.notify(`Fast mode ${status}`, "info");
    },
  });
}

function resolveChildModel(ctx: ExtensionContext, model: string, thinkingLevel?: string) {
  const models = ctx.modelRegistry.getAll();
  // Pi exposes a registry to extensions, but its CLI resolver takes a runtime.
  const modelRuntime: Pick<ModelRuntime, "getModels" | "hasConfiguredAuth"> = {
    getModels: () => models,
    hasConfiguredAuth(provider: string) {
      const candidate = models.find((entry) => entry.provider === provider);
      return !!candidate && ctx.modelRegistry.hasConfiguredAuth(candidate);
    },
  };
  return resolveCliModel({
    cliModel: model,
    cliThinking: thinkingLevel as ExtensionContext["thinkingLevel"],
    modelRuntime: modelRuntime as ModelRuntime,
  }).model;
}
