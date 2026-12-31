import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
  Container,
  fuzzyFilter,
  getKeybindings,
  Input,
  Key,
  matchesKey,
  SelectList,
  Text,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import type { Component } from "@earendil-works/pi-tui";
import { drawerRows } from "../lib/drawer.ts";
import { isFeatureEnabled } from "../lib/settings.ts";
import { OFF_PROFILE_NAME, resolveAgentSettings, SESSION_PROFILE_NAME } from "./agents.ts";
import type { AgentConfig, SubagentSettings } from "./agents.ts";
import { PROFILE_ENTRY_TYPE } from "./constants.ts";
import type { ResolveFastModel } from "./types.ts";

const DEFAULT_TERMINAL_ROWS = 24;

export interface ProfileCommandDeps {
  settings: SubagentSettings;
  resolveFastModel?: ResolveFastModel;
  discover: () => Promise<AgentConfig[]>;
  getActiveProfile: () => string | undefined;
  setActiveProfile: (name: string) => void;
  /** True while the session still needs a profile choice before subagents run. */
  needsConfirmation?: () => boolean;
  /** Themed usage text for a provider; undefined when the provider isn't tracked. */
  requestUsage?: (provider: string, theme: Theme) => Promise<string | undefined>;
}

export async function chooseProfile(
  pi: ExtensionAPI,
  profiles: ProfileCommandDeps,
  ctx: ExtensionContext,
): Promise<string | undefined> {
  const names = [
    OFF_PROFILE_NAME,
    ...Object.keys(profiles.settings.profiles).sort(
      (left, right) => Number(right === SESSION_PROFILE_NAME) - Number(left === SESSION_PROFILE_NAME),
    ),
  ];
  const current = profiles.getActiveProfile();
  const agents = await profiles.discover();
  const resolveFastModel =
    profiles.resolveFastModel && (await isFeatureEnabled("fast-mode")) ? profiles.resolveFastModel : undefined;
  const parentModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
  const name = await ctx.ui.custom<string | undefined>((tui, theme, _kb, done) => {
    const container = new Container();
    container.addChild(
      new Text(theme.fg("accent", theme.bold(`Subagent profile (active: ${current ?? "none"})`)), 0, 0),
    );
    const input = new Input();
    container.addChild(input);
    const items = names.map((name) => {
      const label =
        name === SESSION_PROFILE_NAME
          ? `${name} (built-in)`
          : name === OFF_PROFILE_NAME
            ? `${name} (no subagents)`
            : profiles.settings.profiles[name]?.adaptiveModels
              ? `${name} (adaptive)`
              : name;
      return { value: name, label: name === current ? `${label} (active)` : label };
    });
    let previewName: string | undefined;
    let highlightedName: string | undefined;
    let scrollTop = 0;
    let viewportRows = 1;
    let maxScroll = 0;
    // null marks a pending request; each provider is requested once per picker open.
    const usage = new Map<string, string | undefined | null>();
    const providersFor = (profile: string) => {
      if (profile === OFF_PROFILE_NAME) return [];
      const models = profiles.settings.profiles[profile]?.adaptiveModels;
      const ids = models
        ? Object.keys(models)
        : agents.flatMap((agent) => {
            const model = resolveAgentSettings(agent, profiles.settings, profile).model ?? parentModel;
            return model ? [model] : [];
          });
      return [...new Set(ids.map((id) => id.split("/")[0]!))];
    };
    const details: Component = {
      render(width: number) {
        if (!previewName) return [];
        if (previewName === OFF_PROFILE_NAME) {
          return ["", theme.fg("dim", "Subagents are off. New launches are blocked."), ""].map((line) =>
            truncateToWidth(line, width, "…"),
          );
        }
        const models = profiles.settings.profiles[previewName]?.adaptiveModels;
        const gap = width >= 25 ? "  " : " ";
        let rows: string[][];
        let columnWidths: number[];
        if (models) {
          rows = [
            ["Allowed model", "Thinking levels"],
            ...Object.entries(models).map(([model, levels]) => [model, levels.join(", ")]),
          ];
          const available = Math.max(0, width - visibleWidth(gap));
          const reservedThinkingWidth = Math.min(
            Math.max(...rows.map((row) => visibleWidth(row[1]!))),
            Math.floor(available / 2),
          );
          const modelWidth = Math.min(
            Math.max(...rows.map((row) => visibleWidth(row[0]!))),
            available - reservedThinkingWidth,
          );
          columnWidths = [modelWidth, available - modelWidth];
        } else {
          rows = [
            ["Agent", "Model", "Thinking"],
            ...agents.map((agent) => {
              const resolved = resolveAgentSettings(agent, profiles.settings, previewName);
              const model = resolved.model ?? parentModel;
              const thinkingLevel = resolved.thinkingLevel ?? ctx.thinkingLevel;
              const fastModel = resolveFastModel?.(ctx, { model, thinkingLevel, fast: resolved.fast });
              return [
                agent.name,
                model ?? "child default",
                (thinkingLevel ?? "child default") + (fastModel ? " fast" : ""),
              ];
            }),
          ];
          const available = Math.max(0, width - 2 * visibleWidth(gap));
          const thinkingWidth = Math.min(
            Math.max(...rows.map((row) => visibleWidth(row[2]!))),
            available >= 21 ? Math.max(8, Math.floor(available / 3)) : Math.floor(available / 3),
          );
          const agentWidth = Math.min(
            Math.max(...rows.map((row) => visibleWidth(row[0]!))),
            available >= 21 ? Math.max(8, Math.floor((available - thinkingWidth) / 3)) : Math.floor(available / 3),
          );
          columnWidths = [
            agentWidth,
            Math.min(
              Math.max(...rows.map((row) => visibleWidth(row[1]!))),
              Math.max(0, available - agentWidth - thinkingWidth),
            ),
            thinkingWidth,
          ];
        }
        const usageRows = providersFor(previewName).flatMap((provider) => {
          const text = usage.get(provider);
          return text === undefined ? [] : [[provider, text ?? theme.fg("dim", "…")] as const];
        });
        const providerWidth = Math.max(0, ...usageRows.map(([provider]) => visibleWidth(provider)));
        return [
          "",
          theme.fg("accent", theme.bold(`${models ? "Adaptive profile" : "Resolved settings"}: ${previewName}`)),
          ...rows.map((row, index) => {
            const line = row
              .map((cell, column) => {
                const cellWidth = columnWidths[column]!;
                const text = truncateToWidth(cell, cellWidth, "…");
                return text + " ".repeat(Math.max(0, cellWidth - visibleWidth(text)));
              })
              .join(gap)
              .trimEnd();
            return index === 0 ? theme.fg("muted", theme.bold(line)) : theme.fg("dim", line);
          }),
          ...(!models && agents.length === 0 ? [theme.fg("dim", "No agents discovered")] : []),
          ...(usageRows.length === 0
            ? []
            : [
                theme.fg("muted", theme.bold("Provider usage")),
                ...usageRows.map(
                  ([provider, text]) =>
                    theme.fg("dim", provider + " ".repeat(providerWidth - visibleWidth(provider))) + gap + text,
                ),
              ]),
          "",
        ].map((line) => truncateToWidth(line, width, "…"));
      },
      invalidate() {},
    };
    let list: SelectList;
    const refilter = () => {
      const query = input.getValue();
      const filtered = fuzzyFilter(items, query, (item) => item.value);
      list = new SelectList(filtered, Math.min(names.length, 5), {
        selectedPrefix: (text) => theme.fg("accent", text),
        selectedText: (text) => theme.fg("accent", text),
        description: (text) => theme.fg("muted", text),
        scrollInfo: (text) => theme.fg("dim", text),
        noMatch: (text) => theme.fg("warning", text),
      });
      list.onSelectionChange = (item) => {
        previewName = highlightedName = item.value;
        scrollTop = maxScroll = 0;
        if (!profiles.requestUsage) return;
        for (const provider of providersFor(item.value)) {
          if (usage.has(provider)) continue;
          usage.set(provider, null);
          void profiles
            .requestUsage(provider, theme)
            .catch(() => undefined)
            .then((text) => {
              usage.set(provider, text);
              tui.requestRender();
            });
        }
      };
      list.onSelect = (item) => done(item.value);
      list.onCancel = () => done(undefined);
      const index = filtered.findIndex((item) => item.value === (highlightedName ?? current ?? SESSION_PROFILE_NAME));
      list.setSelectedIndex(query ? 0 : index >= 0 ? index : names.indexOf(SESSION_PROFILE_NAME));
      const selected = list.getSelectedItem();
      if (selected) list.onSelectionChange(selected);
      else previewName = undefined;
    };
    refilter();
    container.addChild({
      render: (width: number) =>
        list.getSelectedItem()
          ? list.render(width)
          : [truncateToWidth(theme.fg("warning", "  No matching profiles"), width, "…")],
      invalidate: () => list.invalidate(),
    });
    const controls = "type to search • ↑↓ navigate • enter select • esc cancel";
    const help = new Text(theme.fg("dim", controls), 0, 0);
    return {
      get capturesViewportInput() {
        return maxScroll > 0;
      },
      get focused() {
        return input.focused;
      },
      set focused(value: boolean) {
        input.focused = value;
      },
      render(width: number) {
        const header = container.render(width);
        const preview = details.render(width);
        const footer = help.render(width);
        const maxRows = drawerRows(tui.terminal?.rows ?? DEFAULT_TERMINAL_ROWS);
        if (
          !previewName ||
          !profiles.settings.profiles[previewName]?.adaptiveModels ||
          header.length + preview.length + footer.length <= maxRows
        ) {
          scrollTop = maxScroll = 0;
          return [...header, ...preview, ...footer];
        }

        const [title, ...body] = preview.slice(1, -1);
        const showHint = maxRows > 1;
        const available = maxRows - Number(showHint);
        const lines: string[] = [];
        if (header.length + 1 < available) lines.push(...header);
        else if (available > 2) lines.push(...input.render(width));
        const showTitle = available > 1;
        viewportRows = available - lines.length - Number(showTitle);
        maxScroll = Math.max(0, body.length - viewportRows);
        scrollTop = Math.min(scrollTop, maxScroll);
        const visible = body.slice(scrollTop, scrollTop + viewportRows);
        if (showTitle) {
          const range = `${scrollTop + 1}-${scrollTop + visible.length}/${body.length}`;
          lines.push(maxScroll > 0 ? `${title} ${theme.fg("dim", range)}` : title!);
        }
        lines.push(...visible);
        if (showHint) {
          const paging = maxScroll > 0 ? "PgUp/PgDn preview • " : "";
          lines.push(theme.fg("dim", paging + controls));
        }
        return lines.map((line) => truncateToWidth(line, width, "…"));
      },
      invalidate() {
        container.invalidate();
        help.invalidate();
      },
      handleInput(data: string) {
        const kb = getKeybindings();
        if (
          kb.matches(data, "tui.select.up") ||
          kb.matches(data, "tui.select.down") ||
          kb.matches(data, "tui.select.confirm") ||
          kb.matches(data, "tui.select.cancel")
        ) {
          list.handleInput(data);
        } else if (maxScroll > 0 && (matchesKey(data, Key.pageUp) || matchesKey(data, Key.pageDown))) {
          const step = matchesKey(data, Key.pageUp) ? -viewportRows : viewportRows;
          scrollTop = Math.min(maxScroll, Math.max(0, scrollTop + step));
        } else {
          const query = input.getValue();
          input.handleInput(data);
          if (query !== input.getValue()) refilter();
        }
        tui.requestRender();
      },
    };
  });
  if (!name) return undefined;
  if (name !== OFF_PROFILE_NAME && !Object.hasOwn(profiles.settings.profiles, name)) {
    if (ctx.hasUI) ctx.ui.notify(`Unknown subagent profile "${name}". Available: ${names.join(", ")}`, "error");
    return undefined;
  }
  profiles.setActiveProfile(name);
  pi.appendEntry(PROFILE_ENTRY_TYPE, { name });
  if (ctx.hasUI)
    ctx.ui.notify(
      name === OFF_PROFILE_NAME
        ? "Subagents turned off. New launches are blocked."
        : `Subagent profile switched to ${name}. New jobs will use it.`,
      "info",
    );
  return name;
}

/**
 * Pauses a subagent launch for a profile choice when more than one profile is
 * configured and the session still needs one, such as on its first launch or
 * after the main model changes without a --subagent-profile flag. Returns false
 * when the user cancels.
 */
export async function confirmSubagentProfile(
  pi: ExtensionAPI,
  profiles: ProfileCommandDeps,
  ctx: ExtensionContext,
  onPause?: (message: string) => void,
): Promise<boolean> {
  const names = Object.keys(profiles.settings.profiles);
  if (names.length <= 1 || !profiles.needsConfirmation?.()) return true;
  if (ctx.mode !== "tui" || !ctx.hasUI) return true;
  onPause?.("Paused: waiting for subagent profile selection");
  return (await chooseProfile(pi, profiles, ctx)) !== undefined;
}
