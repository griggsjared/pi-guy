import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { boxed } from "../lib/box.ts";
import { drawerRows } from "../lib/drawer.ts";
import { formatDuration } from "../lib/format.ts";
import { MIN_DISPLAY_DURATION_MS } from "./constants.ts";
import { formatUsageStats } from "./format.ts";
import type { Job, JobRegistry } from "./registry.ts";
import type { JobEvent, JobStep } from "./types.ts";

const MAX_TAIL_EVENTS = 100;
const MIN_EVENT_ROWS = 3;
const POLL_INTERVAL_MS = 250;
const MAX_FIRST_LINE_CHARS = 120;
/** Width of the event kind column, shared with the subagent_status renderer. */
export const EVENT_LABEL_WIDTH = 9;
const TERMINAL_SEQUENCE =
  /\x1B\][\s\S]*?(?:\x07|\x1B\\|\x9C)|\x1B[P^_X][\s\S]*?(?:\x1B\\|\x9C)|[\x1B\x9B][[\]()#;?]*(?:\d{1,4}(?:[;:]\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]/g;
const CONTROL_CHARACTER = /[\x00-\x1F\x7F-\x9F]/g;

export function formatLocalTime(timestamp: number): string {
  const date = new Date(timestamp);
  return [date.getHours(), date.getMinutes(), date.getSeconds()].map((part) => String(part).padStart(2, "0")).join(":");
}

export function formatStepTiming(step: JobStep, now: number): string {
  return `${formatLocalTime(step.startedAt)} · ${formatDuration(Math.max(MIN_DISPLAY_DURATION_MS, (step.endedAt ?? now) - step.startedAt))}${step.endedAt === undefined ? " elapsed" : ""}`;
}

export function formatEventTiming(
  event: JobEvent,
  job: Job | undefined,
  now: number,
): { timestamp: string; suffix: string } {
  const step = event.stepId === undefined ? undefined : job?.steps.find((step) => step.id === event.stepId);
  const startedAt = event.startedAt ?? step?.startedAt;
  const active = step?.endedAt === undefined && step !== undefined && job?.status === "running";
  const endedAt = step?.endedAt ?? (job?.status !== "running" ? job?.endTime : undefined);
  const duration =
    event.durationMs ??
    (startedAt !== undefined && step && (active || endedAt !== undefined) ? (endedAt ?? now) - startedAt : undefined);
  return {
    timestamp: formatLocalTime(event.durationMs === undefined ? (startedAt ?? event.timestamp) : event.timestamp),
    suffix:
      duration === undefined
        ? ""
        : ` · ${formatDuration(Math.max(MIN_DISPLAY_DURATION_MS, duration))}${event.durationMs === undefined && active ? " elapsed" : ""}`,
  };
}

function statusColor(status: Job["status"] | "unavailable"): ThemeColor {
  if (status === "completed") return "success";
  if (status === "cancelled") return "warning";
  if (status === "failed" || status === "unavailable") return "error";
  return "accent";
}

export function eventKindLabel(kind: JobEvent["kind"]): string {
  if (kind === "tool-start") return "tool";
  if (kind === "tool-end") return "result";
  return kind;
}

export function eventColor(kind: JobEvent["kind"]): ThemeColor {
  if (kind === "question") return "warning";
  if (kind === "tool-end") return "success";
  if (kind === "tool-start") return "muted";
  if (kind === "state") return "accent";
  return "text";
}

function normalizeLine(text: string): string {
  return text.replace(TERMINAL_SEQUENCE, "").replace(CONTROL_CHARACTER, " ").replace(/\s+/g, " ").trim();
}

function contentText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .filter((part): part is { type?: unknown; text?: unknown } => !!part && typeof part === "object")
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text as string)
    .join("\n");
}

function firstLine(text: string): string {
  const line = normalizeLine(text.split(/\r?\n/, 1)[0] ?? text);
  return line.length > MAX_FIRST_LINE_CHARS ? `${line.slice(0, MAX_FIRST_LINE_CHARS - 1)}…` : line;
}

function compactToolResult(serialized: string, isError: boolean): string {
  let value: unknown;
  try {
    value = JSON.parse(serialized);
  } catch {
    return normalizeLine(serialized);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return normalizeLine(serialized);
  const result = value as Record<string, unknown>;
  const text = contentText(result.content) || (typeof result.text === "string" ? result.text : "");
  if (isError && text) return firstLine(text);
  if (text) {
    const lines = text.trim() ? text.split(/\r?\n/).length : 0;
    if (lines === 0) return "empty result";
    const preview = firstLine(text);
    return `${preview}${preview ? " · " : ""}${lines} line${lines === 1 ? "" : "s"}`;
  }
  return "structured result";
}

export function formatEventSummary(event: Pick<JobEvent, "kind" | "summary">): string {
  const summary = normalizeLine(event.summary);
  if (event.kind !== "tool-end") return summary;
  const match = summary.match(/^(\S+) (success|error): (.+)$/);
  if (!match?.[1] || !match[2] || !match[3]) return summary;
  const detail = compactToolResult(match[3], match[2] === "error");
  return `${match[1]} ${match[2]}: ${detail}`;
}

export class SubagentTail implements Component {
  private events: JobEvent[] = [];
  private cursor = 0;
  private droppedBefore?: number;
  private scrollTop = 0;
  private scrollLimit = 0;
  private viewport = 1;
  private terminalRows = 0;
  private renderedEventSeqs: number[] = [];
  private follow = true;
  private timer: ReturnType<typeof setInterval> | undefined;
  private disposed = false;
  private unavailable = false;
  private lastStatus?: Job["status"];
  private lastProgress?: string;
  private lastCancellationReason?: Job["cancellationReason"];
  private lastStepTiming = "";
  private lastUsage = "";
  private readonly tui: Pick<TUI, "requestRender" | "terminal">;
  private readonly theme: Theme;
  private readonly registry: JobRegistry;
  private readonly jobId: number;
  private readonly done: () => void;

  constructor(
    tui: Pick<TUI, "requestRender" | "terminal">,
    theme: Theme,
    registry: JobRegistry,
    jobId: number,
    done: () => void,
  ) {
    this.tui = tui;
    this.theme = theme;
    this.registry = registry;
    this.jobId = jobId;
    this.done = done;
    this.loadInitial();
    if (!this.unavailable) this.timer = setInterval(() => this.poll(), POLL_INTERVAL_MS);
  }

  private loadInitial(): void {
    try {
      const read = this.registry.readEvents(this.jobId, { since: 0, limit: MAX_TAIL_EVENTS });
      if (!read) {
        this.unavailable = true;
        return;
      }
      this.events = read.events;
      this.cursor = read.nextCursor;
      this.droppedBefore = read.droppedBefore;
      this.scrollToBottom();
    } catch {
      this.unavailable = true;
    }
  }

  private usageLine(job: Job | undefined): string {
    if (!job) return "";
    const usage = formatUsageStats(job.usage, job.model, job.thinkingLevel);
    if (!usage) return "";
    return this.theme.fg("dim", `Usage: ${usage}`) + (job.fast ? this.theme.fg("warning", " f") : "");
  }

  private poll(): void {
    if (this.disposed || this.unavailable) return;
    try {
      const read = this.registry.readEvents(this.jobId, { since: this.cursor, limit: MAX_TAIL_EVENTS });
      if (!read) {
        this.unavailable = true;
        this.stopPolling();
        this.tui.requestRender();
        return;
      }

      let changed = false;
      if (read.droppedBefore !== undefined) {
        this.events = [];
        this.droppedBefore = read.droppedBefore;
        changed = true;
      }
      if (read.events.length > 0) {
        const overflow = Math.max(0, this.events.length + read.events.length - MAX_TAIL_EVENTS);
        this.events.push(...read.events);
        if (overflow > 0) {
          this.events.splice(0, overflow);
        }
        if (this.follow) this.scrollToBottom();
        changed = true;
      }
      this.cursor = read.nextCursor;
      const job = this.registry.get(this.jobId);
      const now = Date.now();
      const stepTiming =
        job?.status === "running"
          ? job.steps
              .filter((step) => step.endedAt === undefined)
              .map((step) => `${step.id}:${formatStepTiming(step, now)}:${step.summary}`)
              .join("\n")
          : "";
      const usage = this.usageLine(job);
      const liveChanged =
        job?.status !== this.lastStatus ||
        job?.progress !== this.lastProgress ||
        job?.cancellationReason !== this.lastCancellationReason ||
        stepTiming !== this.lastStepTiming ||
        usage !== this.lastUsage;
      this.lastStepTiming = stepTiming;
      this.lastUsage = usage;
      this.lastStatus = job?.status;
      this.lastProgress = job?.progress;
      this.lastCancellationReason = job?.cancellationReason;
      if (job && job.status !== "running") {
        this.stopPolling();
        changed = true;
      }
      if (liveChanged) changed = true;
      if (changed) {
        this.tui.requestRender();
      }
    } catch {
      this.unavailable = true;
      this.stopPolling();
      this.tui.requestRender();
    }
  }

  private stopPolling(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private scrollToBottom(): void {
    this.scrollTop = this.scrollLimit;
    this.follow = true;
  }

  private scrollTo(value: number): void {
    this.scrollTop = Math.min(this.scrollLimit, Math.max(0, value));
    this.follow = this.scrollTop === this.scrollLimit;
    this.tui.requestRender();
  }

  private close(): void {
    if (this.disposed) return;
    this.dispose();
    this.done();
  }

  handleInput(data: string): void {
    if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c")) || data === "q" || data === "Q") {
      this.close();
    } else if (matchesKey(data, Key.up)) {
      this.scrollTo(this.scrollTop - 1);
    } else if (matchesKey(data, Key.down)) {
      this.scrollTo(this.scrollTop + 1);
    } else if (matchesKey(data, Key.pageUp)) {
      this.scrollTo(this.scrollTop - this.viewport);
    } else if (matchesKey(data, Key.pageDown)) {
      this.scrollTo(this.scrollTop + this.viewport);
    } else if (matchesKey(data, Key.home)) {
      this.scrollTo(0);
    } else if (matchesKey(data, Key.end)) {
      this.scrollTo(this.scrollLimit);
    }
  }

  render(width: number): string[] {
    const maxWidth = Math.max(1, Math.floor(width));
    const anchorSeq = this.renderedEventSeqs[this.scrollTop];
    const previousTerminalRows = this.terminalRows;
    const job = this.registry.get(this.jobId);
    const now = Date.now();
    const status = job?.status ?? "unavailable";
    const statusLabel = job?.cancellationReason ? `${status} (${job.cancellationReason})` : status;
    const lines: string[] = [
      themeLine(
        this.theme.fg("accent", this.theme.bold(`Subagent #${this.jobId} ${job?.agent ?? "subagent"}`)),
        this.theme.fg(statusColor(status), statusLabel),
      ),
      job
        ? this.theme.fg("dim", `Task: ${normalizeLine(job.task)}`)
        : this.theme.fg("error", "Job is no longer available."),
    ];
    if (job?.title) lines.push(this.theme.fg("dim", `Title: ${normalizeLine(job.title)}`));
    const usage = this.usageLine(job);
    if (usage) lines.push(usage);

    const activeSteps = job?.status === "running" ? job.steps.filter((step) => step.endedAt === undefined) : [];
    if (activeSteps.length > 0) {
      lines.push(this.theme.fg("dim", `Active steps (${activeSteps.length}):`));
      for (const step of activeSteps) {
        lines.push(
          this.theme.fg("dim", `- ${formatStepTiming(step, now)} · ${step.kind}: ${normalizeLine(step.summary)}`),
        );
      }
    } else if (job?.progress) lines.push(this.theme.fg("dim", `Progress: ${normalizeLine(job.progress)}`));
    if (this.droppedBefore !== undefined) {
      lines.push(this.theme.fg("warning", `History dropped before event ${this.droppedBefore}.`));
    }

    this.terminalRows = this.tui.terminal?.rows ?? 24;
    const maxRows = drawerRows(this.terminalRows);
    const borders = maxWidth >= 3 && maxRows >= 2;
    const innerRows = maxRows - (borders ? 1 : 0);
    const hint = innerRows >= 2;
    const bodyRows = innerRows - (hint ? 1 : 0);
    // The header stays in place above the events and gives up rows first when the terminal is short.
    const headerRows = Math.min(lines.length + 1, Math.max(bodyRows >= 2 ? 1 : 0, bodyRows - MIN_EVENT_ROWS));
    this.viewport = bodyRows - headerRows;
    this.scrollLimit = Math.max(0, this.events.length - this.viewport);
    if (!this.follow) {
      if (anchorSeq !== undefined) {
        const index = this.events.findIndex((event) => event.seq >= anchorSeq);
        this.scrollTop = index < 0 ? this.events.length : index;
      }
      // Only a taller terminal resumes following; a shrinking header also enlarges the event area.
      if (this.terminalRows > previousTerminalRows && this.scrollTop >= this.scrollLimit) this.follow = true;
    }
    this.scrollTop = this.follow ? this.scrollLimit : Math.min(this.scrollLimit, Math.max(0, this.scrollTop));
    this.renderedEventSeqs = this.events.map((event) => event.seq);
    const shown = this.events.slice(this.scrollTop, this.scrollTop + this.viewport);
    lines.push(
      this.theme.fg(
        "dim",
        `Events ${shown.length > 0 ? this.scrollTop + 1 : 0}-${this.scrollTop + shown.length}/${this.events.length} · cursor ${this.cursor}${this.follow ? " · following" : " · paused"}`,
      ),
    );
    const visible = lines.slice(0, headerRows);
    if (this.events.length === 0) visible.push(this.theme.fg("dim", "No semantic events yet."));
    for (const event of shown) {
      const summary = formatEventSummary(event) || "(empty)";
      const label = eventKindLabel(event.kind).padEnd(EVENT_LABEL_WIDTH);
      const timing = formatEventTiming(event, job, now);
      visible.push(
        `${this.theme.fg("dim", `[${event.seq}] ${timing.timestamp}`)} ${this.theme.fg(eventColor(event.kind), label)} ${this.theme.fg("muted", summary + timing.suffix)}`,
      );
    }
    if (hint) visible.push(this.theme.fg("dim", "↑↓/PgUp/PgDn scroll · Home/End jump · Esc/q close"));
    if (borders) return boxed(visible, maxWidth, this.theme);
    return visible.map((line) => truncateToWidth(line, maxWidth, "", true));
  }

  invalidate(): void {}

  dispose(): void {
    this.disposed = true;
    this.stopPolling();
  }
}

function themeLine(left: string, right: string): string {
  return `${left} · ${right}`;
}
