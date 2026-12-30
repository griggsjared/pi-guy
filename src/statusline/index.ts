import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { TUI, TuiMouseEvent } from "@earendil-works/pi-tui";
import { SUBAGENT_PROFILE_PICKER_EVENT } from "../lib/events.ts";
import type { SubagentProfilePickerRequest } from "../lib/events.ts";
import { formatTokens, roundTokens } from "../lib/format.ts";
import { formatUsage, formatUsageBalance } from "../lib/usage-format.ts";
import { decodeUsageStatus, USAGE_STATUS_KEY } from "../lib/usage-status.ts";
import type { UsageStatus } from "../lib/usage-status.ts";

const MODES_STATUS_KEY = "modes";
const FAST_MODE_STATUS_KEY = "fast-mode";
// Must match PROFILE_ENTRY_TYPE in src/subagents/constants.ts, which sets this status.
const SUBAGENT_PROFILE_STATUS_KEY = "subagent-profile";
const BLACKHOLE_STATUS_KEY = "blackhole";
// Set by pi-cursor-sdk while a Cursor model is active.
const CURSOR_STATUS_KEY = "cursor";
const USAGE_REDRAW_INTERVAL_MS = 60_000;
const BLACKHOLE_FRAME_INTERVAL_MS = 160;
// A solid core is pulled inward until only a small ring is left. While idle, a muted dotted ring stays.
const BLACKHOLE_FRAMES = ["●", "◉", "◎", "○", "◌", "∘"];
const BLACKHOLE_IDLE_FRAME = "◌";
// pi-blackhole spins a braille glyph in front of a worker still running and a ✓ in front of one that finished.
const BLACKHOLE_RUNNING_PATTERN = /[\u2800-\u28FF]/;
const MODEL_SELECT_ACTION = "app.model.select";
const CONTEXT_USAGE_WARNING_TOKENS = 200_000;
const CONTEXT_USAGE_ERROR_TOKENS = 300_000;
const CONTEXT_USAGE_MILLIONS_FROM_TOKENS = 1_000_000;
const CONTEXT_USAGE_THOUSANDS_DECIMALS = 0;
const CONTEXT_USAGE_MILLIONS_DECIMALS = 1;

export function decodeFooterUsageStatus(value: string | undefined): UsageStatus | undefined {
  return value ? decodeUsageStatus(value) : undefined;
}

function isBlackholeRunning(status: string | undefined): boolean {
  return status !== undefined && BLACKHOLE_RUNNING_PATTERN.test(status);
}

// Pi gives extensions no way to open its model picker, so this runs the Ctrl+L handler that Pi's
// editor keeps in its public actionHandlers map. It does nothing while another component has focus,
// such as an open dialog, or if Pi renames the map. getFocusedComponent is on Pi's TUI class but
// not on the TUI interface extensions receive.
function openModelPicker(tui: TUI): void {
  const focused = (tui as { getFocusedComponent?: () => unknown }).getFocusedComponent?.();
  const editor = focused as { actionHandlers?: Map<string, () => void> } | undefined;
  editor?.actionHandlers?.get(MODEL_SELECT_ACTION)?.();
}

interface ClickTarget {
  start: number;
  end: number;
  onClick: () => void;
}

// Closely follows Claude Code's statusline: one main line with terse markers
// such as s: and b:, and provider usage on the right.
export default function (pi: ExtensionAPI) {
  pi.on("session_start", (_event, ctx) => {
    ctx.ui.setFooter((tui, theme, footerData) => {
      let blackholeRunning = false;
      let showBlackholeStatus = false;
      let targets: ClickTarget[] = [];
      const usageRedrawTimer = setInterval(() => tui.invalidate(), USAGE_REDRAW_INTERVAL_MS);
      const blackholeTimer = setInterval(() => {
        if (blackholeRunning) tui.requestRender();
      }, BLACKHOLE_FRAME_INTERVAL_MS);
      return {
        dispose() {
          clearInterval(usageRedrawTimer);
          clearInterval(blackholeTimer);
        },
        invalidate() {},
        handleMouse(event: TuiMouseEvent) {
          if (event.type !== "click" || event.button !== "left" || event.y !== 0) return undefined;
          const target = targets.find((candidate) => event.x >= candidate.start && event.x < candidate.end);
          if (!target) return undefined;
          target.onClick();
          return { handled: true };
        },
        render(width: number): string[] {
          const margin = width >= 3 ? 1 : 0;
          width -= margin * 2;
          targets = [];
          // Extension statuses
          const statuses = footerData.getExtensionStatuses();
          const rawMode = statuses.get(MODES_STATUS_KEY) ?? "";
          const modeStatus = rawMode
            ? theme.fg(
                rawMode === "build" ? "error" : rawMode === "plan" ? "borderAccent" : "accent",
                `[${rawMode[0]}]`,
              )
            : "";

          // Model name
          const model = ctx.model;
          const modelName = model?.name || model?.id || "no-model";
          let line = modeStatus ? `${modeStatus} ` : "";
          const markAppended = (text: string, onClick: () => void) => {
            const end = visibleWidth(line);
            targets.push({ start: margin + end - visibleWidth(text), end: margin + end, onClick });
          };
          line += theme.fg("customMessageLabel", modelName);
          markAppended(modelName, () => openModelPicker(tui));

          // Thinking level / effort
          if (ctx.thinkingLevel && ctx.thinkingLevel !== "off") {
            line += theme.fg("success", ` ${ctx.thinkingLevel}`);
          }

          const fastMode = statuses.get(FAST_MODE_STATUS_KEY);
          if (fastMode) line += ` ${fastMode}`;

          const profile = statuses.get(SUBAGENT_PROFILE_STATUS_KEY);
          if (profile) {
            line += theme.fg("accent", ` s:${profile}`);
            markAppended(`s:${profile}`, () =>
              pi.events.emit(SUBAGENT_PROFILE_PICKER_EVENT, { ctx } satisfies SubagentProfilePickerRequest),
            );
          }

          // Context usage
          const contextUsage = ctx.getContextUsage();
          if (contextUsage && contextUsage.tokens !== null && contextUsage.contextWindow > 0) {
            const decimals = (count: number) =>
              count < CONTEXT_USAGE_MILLIONS_FROM_TOKENS
                ? CONTEXT_USAGE_THOUSANDS_DECIMALS
                : CONTEXT_USAGE_MILLIONS_DECIMALS;
            const usedDecimals = decimals(contextUsage.tokens);
            const used = formatTokens(contextUsage.tokens, usedDecimals);
            const total = formatTokens(contextUsage.contextWindow, decimals(contextUsage.contextWindow));
            // Use the rounded count so the color matches the displayed value.
            const shownTokens = roundTokens(contextUsage.tokens, usedDecimals);
            const color =
              shownTokens >= CONTEXT_USAGE_ERROR_TOKENS
                ? "error"
                : shownTokens >= CONTEXT_USAGE_WARNING_TOKENS
                  ? "warning"
                  : "borderAccent";
            line += ` ${theme.fg(color, `${used}/${total}`)}`;
          }

          // pi-blackhole ring: still while idle, animated while a worker runs
          const blackholeStatus = statuses.get(BLACKHOLE_STATUS_KEY);
          blackholeRunning = isBlackholeRunning(blackholeStatus);
          if (blackholeStatus !== undefined) {
            const frame = blackholeRunning
              ? BLACKHOLE_FRAMES[Math.floor(Date.now() / BLACKHOLE_FRAME_INTERVAL_MS) % BLACKHOLE_FRAMES.length]!
              : BLACKHOLE_IDLE_FRAME;
            line += theme.fg(blackholeRunning ? "accent" : "muted", ` ${frame}`);
            markAppended(frame, () => {
              showBlackholeStatus = !showBlackholeStatus;
            });
          }

          const usage = decodeFooterUsageStatus(statuses.get(USAGE_STATUS_KEY));
          const usageReady = usage?.state === "ready" && usage.provider === model?.provider;
          const providerText = model?.provider ?? "";
          const reserved = providerText ? visibleWidth(providerText) + 3 : 0;

          let right = "";
          if (usageReady && usage.windows.length > 0) {
            const usageWidth = Math.max(0, width - visibleWidth(line) - reserved);
            const text = formatUsage(usage, Date.now(), usageWidth, theme);
            if (text) right = text;
          }
          if (usageReady && usage.balance) {
            const text = formatUsageBalance(usage.balance, theme);
            if (visibleWidth(line) + visibleWidth(right) + (right ? 1 : 0) + visibleWidth(text) + reserved <= width) {
              right += `${right ? " " : ""}${text}`;
            }
          }
          const provider = providerText ? theme.fg("muted", providerText) : "";
          right += `${right && provider ? " " : ""}${provider}`;
          const gap = width - visibleWidth(line) - visibleWidth(right);

          const shownWidth = gap >= 2 ? width : Math.max(0, width - visibleWidth("..."));
          const result = gap >= 2 ? line + " ".repeat(gap) + right : truncateToWidth(line, shownWidth, "...");
          targets = targets.filter((target) => target.end <= margin + shownWidth);

          const rest = Array.from(statuses.entries())
            .filter(
              ([key]) =>
                key !== MODES_STATUS_KEY &&
                key !== FAST_MODE_STATUS_KEY &&
                key !== SUBAGENT_PROFILE_STATUS_KEY &&
                key !== USAGE_STATUS_KEY &&
                key !== CURSOR_STATUS_KEY &&
                (key !== BLACKHOLE_STATUS_KEY || showBlackholeStatus),
            )
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([, text]) => text);
          return [result, ...rest.map((s) => truncateToWidth(s, width, theme.fg("dim", "...")))].map((line) =>
            margin > 0 ? ` ${line} ` : line,
          );
        },
      };
    });
  });
}
