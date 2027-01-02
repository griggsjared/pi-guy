import type { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clampThinkingLevel } from "@earendil-works/pi-ai";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Container, Text, truncateToWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { Static } from "typebox";
import { formatDuration } from "../lib/format.ts";
import { isFeatureEnabled } from "../lib/settings.ts";
import { chooseEffort, effortParams, getSubagentProfile, OFF_PROFILE_NAME, resolveAgentSettings } from "./agents.ts";
import type { AgentConfig, SubagentSettings } from "./agents.ts";
import {
  CANCELLED_EXIT_CODE,
  CHECK_IN_ENTRY_TYPE,
  DEFAULT_TERMINAL_COLUMNS,
  ENTRY_TYPE,
  MIN_DISPLAY_DURATION_MS,
  QUESTION_ENTRY_TYPE,
} from "./constants.ts";
import { capOutput, formatResultOutput, normalizeTitle, shortLabel } from "./format.ts";
import type { Job, JobRegistry } from "./registry.ts";
import { renderFallbackResult, TruncatedText } from "./render.ts";
import { formatModel, runSubagent, runWithConcurrencyLimit } from "./runner.ts";
import { formatEventSummary, formatLocalTime, formatStepTiming } from "./tail.ts";
import type {
  ResolveFastModel,
  SubagentInactivity,
  SubagentMessageDetails,
  SubagentQuestion,
  SubagentQuestionMessageDetails,
  SubagentResult,
  SubagentToolDetails,
  SubagentToolTarget,
} from "./types.ts";

const MAX_PARALLEL = 8;
const DEFAULT_CONCURRENCY = 3;
const MAX_QUESTION_SUMMARY_CHARS = 500;
const MAX_RESULT_OUTPUT_CHARS = 20_000;
const MAX_HEADING_TASK_CHARS = 80;
const MAX_CALL_PREVIEW_TASKS = 8;
const BUSY_REFRESH_INTERVAL_MS = 1_000;
const SESSION_DIR_PREFIX = "subagent-session-";

function questionSummary(question: SubagentQuestion): string {
  const flattened = question.question.replace(/\s+/g, " ").trim();
  return flattened.length > MAX_QUESTION_SUMMARY_CHARS
    ? `${flattened.slice(0, MAX_QUESTION_SUMMARY_CHARS - 1)}…`
    : flattened;
}

function subagentParams(settings: SubagentSettings) {
  const TaskItem = Type.Object({
    agent: Type.String({ description: "Agent name to invoke" }),
    task: Type.String({ description: "Task to delegate to the agent" }),
    title: Type.Optional(Type.String({ description: "Short display title for results and history" })),
    ...effortParams(settings, "Effort for this task; overrides the top-level thinkingLevel."),
  });
  return Type.Object({
    agent: Type.Optional(
      Type.String({
        description: "Agent name to invoke (single mode)",
      }),
    ),
    task: Type.Optional(
      Type.String({
        description: "Task to delegate (single mode)",
      }),
    ),
    title: Type.Optional(
      Type.String({
        description: "Short display title for results and history (single mode)",
      }),
    ),
    tasks: Type.Optional(
      Type.Array(TaskItem, {
        description: "Array of tasks to run in parallel",
        minItems: 1,
      }),
    ),
    concurrency: Type.Optional(
      Type.Integer({
        minimum: 1,
        maximum: MAX_PARALLEL,
        default: DEFAULT_CONCURRENCY,
        description: "Maximum number of parallel tasks",
      }),
    ),
    ...effortParams(
      settings,
      "Effort for this launch. Leave it out to use the agent's default, unless the task is clearly easier or harder than usual for that agent.",
    ),
  });
}

type SubagentParamsSchema = ReturnType<typeof subagentParams>;
type SubagentParamsType = Static<SubagentParamsSchema>;
type TaskItemType = NonNullable<SubagentParamsType["tasks"]>[number];
type ResolvedAgent = AgentConfig & { profile?: string; allowedEffort?: string[] };
type LaunchMetadata = Pick<ResolvedAgent, "model" | "thinkingLevel" | "profile">;

type Mode = { single: TaskItemType; tasks?: never } | { single?: never; tasks: TaskItemType[] };

function requestedTargets(params: SubagentParamsType): SubagentToolTarget[] {
  if (params.agent && params.task) {
    return [{ agent: params.agent, task: params.task, ...(params.title ? { title: params.title } : {}) }];
  }
  return (params.tasks ?? []).map((task) => ({
    agent: task.agent,
    task: task.task,
    ...(task.title ? { title: task.title } : {}),
  }));
}

function requestedLabel(targets: SubagentToolTarget[]): string {
  if (targets.length === 0) return "requested subagent task";
  if (targets.length === 1) {
    const target = targets[0]!;
    return `${target.agent} · ${shortLabel(normalizeTitle(target.title), normalizeTitle(target.task), Infinity)}`;
  }
  return targets
    .map(
      (target) =>
        `${target.agent} · ${shortLabel(normalizeTitle(target.title), normalizeTitle(target.task), Infinity)}`,
    )
    .join(", ");
}

// Launch results carry only the display fields the SDK preserved; both
// derivations below tolerate missing or malformed entries so a partial result
// still renders plain text.
function launchTargets(value: unknown): SubagentToolTarget[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const targets = value.filter(
    (target): target is SubagentToolTarget =>
      !!target && typeof target === "object" && typeof (target as SubagentToolTarget).agent === "string",
  );
  return targets.length > 0 ? targets : undefined;
}

function argsTargets(args: SubagentParamsType | undefined): SubagentToolTarget[] | undefined {
  if (!args) return undefined;
  if (typeof args.agent === "string" && typeof args.task === "string") {
    return [{ agent: args.agent, task: args.task, ...(typeof args.title === "string" ? { title: args.title } : {}) }];
  }
  return launchTargets(args.tasks);
}

export function resolveMode(params: SubagentParamsType): Mode {
  const { agent, task, title, tasks } = params;
  const single = agent && task ? { agent, task, title } : undefined;
  if (tasks && tasks.length === 0) {
    throw new Error("tasks[] must contain at least one task");
  }
  if (single && tasks) {
    throw new Error("Provide exactly one mode: either agent+task (single) or tasks[] (parallel).");
  }
  if (single) return { single };
  if (tasks) return { tasks };
  throw new Error("Provide exactly one mode: either agent+task (single) or tasks[] (parallel).");
}

/**
 * The agent's default plus the listed levels its model supports. Pi raises an unsupported level to the next one up, so
 * passing it on could exceed the list, such as xhigh running as max.
 */
function allowedLevels(
  ctx: ExtensionContext,
  listed: string[],
  model: string | undefined,
  defaultLevel: string | undefined,
): string[] {
  const [provider = "", ...id] = model?.split("/") ?? [];
  const found = ctx.modelRegistry.find(provider, id.join("/"));
  const supported = listed.filter((level) => found && clampThinkingLevel(found, level as ModelThinkingLevel) === level);
  return [...new Set([...(defaultLevel ? [defaultLevel] : []), ...supported])];
}

function failedResult(
  agent: string,
  task: string,
  title: string | undefined,
  err: unknown,
  metadata?: LaunchMetadata,
): SubagentResult {
  return {
    agent,
    task,
    title,
    text: "",
    exitCode: 1,
    error: String(err),
    model: metadata?.model,
    thinkingLevel: metadata?.thinkingLevel,
    profile: metadata?.profile,
  };
}

function cancelledResult(
  agent: string,
  task: string,
  title: string | undefined,
  reason: NonNullable<Job["cancellationReason"]>,
  metadata?: LaunchMetadata,
): SubagentResult {
  return {
    agent,
    task,
    title,
    text: "",
    exitCode: CANCELLED_EXIT_CODE,
    error: `Cancelled (${reason}).`,
    cancelled: true,
    cancellationReason: reason,
    model: metadata?.model,
    thinkingLevel: metadata?.thinkingLevel,
    profile: metadata?.profile,
  };
}

function normalizeCancellation(result: SubagentResult, job: Job | undefined): SubagentResult {
  const reason = job?.cancellationReason;
  if (!reason) return result;
  return {
    ...result,
    exitCode: CANCELLED_EXIT_CODE,
    error: `Cancelled (${reason}).`,
    cancelled: true,
    cancellationReason: reason,
  };
}

function startTicker(tickers: Set<ReturnType<typeof setInterval>>, fn: () => void): () => void {
  const id = setInterval(fn, BUSY_REFRESH_INTERVAL_MS);
  tickers.add(id);
  return () => {
    clearInterval(id);
    tickers.delete(id);
  };
}

function buildDescription(agents: AgentConfig[]): string {
  const introduction =
    "Delegate work to specialized subagents. Returns job IDs immediately, not results; each finished job starts your next turn automatically with its result, so end your turn when you have no independent work.";
  return agents.length > 0
    ? `${introduction} Available agents:\n${agents.map((agent) => `- ${agent.name}: ${agent.description || "no description"}`).join("\n")}`
    : `${introduction} Agents are discovered from the agents directory.`;
}

function buildGuidelines(agents: AgentConfig[]): string[] {
  const agentGuidance =
    agents.length > 0
      ? "Use the subagent tool with the agents listed in its description."
      : "Use the subagent tool with an available agent discovered from the agents directory.";
  return [
    agentGuidance,
    "Delegate when the work would fill your context with output you only need a summary of: full test suites and check runs (test-runner), long build or log output (log-scanner), searches across unfamiliar parts of the codebase (scout), and independent side questions. Do quick lookups in known files and single focused test files yourself.",
    "After launching, end your turn unless you have independent work. Each finished job starts your next turn automatically with its result, labelled with its job ID and agent; the user does not need to do anything, and you never need to sleep, poll, or check status to wait.",
    "The child does not see this conversation. Name the files it should read first and state decisions already made, keep the task small enough to finish quickly, and pass a short title.",
    "Split independent work into parallel tasks that touch separate files. Edits that share files or a shared API stay in one worker.",
    "While related jobs are still running, acknowledge each result in one line and report together when the last arrives, unless a result changes the plan.",
    "Do not repeat a running subagent's investigation yourself. If its result is incomplete or wrong, use subagent_resume instead of launching a new one.",
    "Use the reviewer agent only when the user explicitly asks for a review, audit, or independent verification; for a broad review, run parallel reviewers with separate focuses. Use test-runner for normal verification.",
  ];
}

interface CompletionMessage {
  content: string;
  details: SubagentMessageDetails;
}

class CompletionMailbox {
  private readonly pending: CompletionMessage[] = [];
  private readonly pi: ExtensionAPI;

  constructor(pi: ExtensionAPI) {
    this.pi = pi;
  }

  deliver(message: CompletionMessage): void {
    this.pending.push(message);
    try {
      this.pi.appendEntry(ENTRY_TYPE, message);
    } catch (err) {
      console.error("subagents: failed to display result", err);
    }
  }

  flush(isIdle: () => boolean): void {
    if (this.pending.length === 0 || !isIdle()) return;
    const messages = this.pending.splice(0);
    for (const [index, message] of messages.entries()) {
      try {
        const { jobId, agent, status, title, task } = message.details;
        const heading = `Subagent ${jobId === undefined ? "" : `#${jobId} `}${agent} ${status}: ${shortLabel(normalizeTitle(title), normalizeTitle(task), MAX_HEADING_TASK_CHARS)}`;
        this.pi.sendMessage(
          { customType: ENTRY_TYPE, ...message, content: `${heading}\n\n${message.content}`, display: false },
          { triggerTurn: index === messages.length - 1, deliverAs: "steer" },
        );
      } catch (err) {
        console.error("subagents: failed to deliver result to parent", err);
      }
    }
  }
}

interface BatchDeps {
  pi: ExtensionAPI;
  registry: JobRegistry;
  refresh: () => void;
  mailbox: CompletionMailbox;
  isIdle: () => boolean;
}

/** Per-invocation bookkeeping for completion display and cleanup. */
class Batch {
  private readonly jobIds = new Set<number>();
  private hasCompleted = false;
  private pending = 0;
  private readonly deps: BatchDeps;

  constructor(deps: BatchDeps) {
    this.deps = deps;
  }

  addJob(jobId: number): void {
    this.jobIds.add(jobId);
    this.pending += 1;
  }

  recordCompletion(jobId: number): void {
    if (this.deps.registry.jobs.has(jobId)) this.hasCompleted = true;
  }

  deliverResult(jobId: number, result: SubagentResult): void {
    const job = this.deps.registry.jobs.get(jobId);
    result = normalizeCancellation(result, job);
    const capped = capOutput(formatResultOutput(result), MAX_RESULT_OUTPUT_CHARS);
    const duration = job?.endTime
      ? formatDuration(Math.max(MIN_DISPLAY_DURATION_MS, job.endTime - job.startTime))
      : "?";
    const status = result.cancelled ? "cancelled" : result.exitCode === 0 ? "completed" : "failed";
    const icon = status === "completed" ? "✓" : status === "cancelled" ? "⊘" : "✗";
    const details: SubagentMessageDetails = {
      jobId,
      agent: result.agent,
      task: result.task,
      title: result.title,
      status,
      duration,
      icon,
      usage: result.usage,
      toolCalls: result.toolCalls,
      model: result.model,
      thinkingLevel: result.thinkingLevel,
      profile: job?.profile ?? result.profile,
      ...(job?.fast ? { fast: true } : {}),
      cancellationReason: result.cancellationReason,
    };
    this.deps.mailbox.deliver({ content: capped, details });
    this.deps.mailbox.flush(this.deps.isIdle);
  }

  deliverQuestion(jobId: number, question: SubagentQuestion): void {
    const job = this.deps.registry.get(jobId);
    if (!job) return;
    const details: SubagentQuestionMessageDetails = {
      jobId,
      agent: job.agent,
      questionId: question.id,
      question: question.question,
      context: question.context,
    };
    const lines = [
      `Subagent #${jobId} ${job.agent} asks:`,
      question.question,
      ...(question.context ? [`Context: ${question.context}`] : []),
      `Reply with subagent_reply using jobId ${jobId} and questionId "${question.id}". If the decision belongs to the user, call ask_user first and relay the answer.`,
    ];
    try {
      this.deps.pi.sendMessage(
        { customType: QUESTION_ENTRY_TYPE, content: lines.join("\n\n"), display: true, details },
        { deliverAs: "steer", triggerTurn: true },
      );
    } catch (err) {
      console.error("subagents: failed to deliver parent question", err);
    }
  }

  deliverInactivity(jobId: number, notice: SubagentInactivity): void {
    const job = this.deps.registry.get(jobId);
    if (!job || job.status !== "running" || job.cancellationReason || job.pendingQuestions.length > 0) return;
    const active = job.steps.filter((step) => step.endedAt === undefined);
    const latest = active.length === 0 ? this.deps.registry.readEvents(jobId, { limit: 1 })?.events.at(-1) : undefined;
    const lines = [
      `Subagent #${jobId} ${job.agent} inactivity check-in`,
      `Task: ${job.task}`,
      `No activity for ${formatDuration(Math.max(MIN_DISPLAY_DURATION_MS, notice.detectedAt - notice.lastActivityAt))}. Last activity: ${formatLocalTime(notice.lastActivityAt)}.`,
      ...active.map(
        (step) =>
          `Active: ${formatStepTiming(step, notice.detectedAt)} · ${step.kind}: ${formatEventSummary({ kind: "state", summary: step.summary })}`,
      ),
      ...(latest ? [`Last event: ${formatEventSummary(latest)}`] : []),
      `The child is still running; it has not been paused or cancelled and is not waiting for a parent reply. The main agent should inspect it with subagent_status using jobId ${jobId}, then wait, steer with subagent_send, or cancel with subagent_cancel as appropriate.`,
    ];
    try {
      this.deps.pi.sendMessage(
        {
          customType: CHECK_IN_ENTRY_TYPE,
          content: lines.join("\n\n"),
          display: true,
          details: { jobId, agent: job.agent, ...notice },
        },
        { deliverAs: "steer", triggerTurn: true },
      );
    } catch (err) {
      console.error("subagents: failed to deliver inactivity check-in", err);
    }
  }

  sendError(
    agent: string,
    task: string,
    title: string | undefined,
    err: unknown,
    metadata?: LaunchMetadata,
    jobId?: number,
  ): void {
    const details: SubagentMessageDetails = {
      jobId,
      agent,
      task,
      title,
      status: "failed",
      duration: "?",
      icon: "✗",
      model: metadata?.model,
      thinkingLevel: metadata?.thinkingLevel,
      profile: metadata?.profile,
    };
    const target = `${agent} · ${shortLabel(normalizeTitle(title), normalizeTitle(task), Infinity)}`;
    const message = err instanceof Error ? err.message : String(err);
    this.deps.mailbox.deliver({ content: `subagent launch ${target}: ${message}`, details });
    this.deps.mailbox.flush(this.deps.isIdle);
  }

  finishOne(): void {
    this.pending -= 1;
    if (this.pending !== 0) return;
    if (!this.hasCompleted) return;
    this.deps.registry.markCleared(this.jobIds);
    this.deps.refresh();
  }
}

export interface SubagentToolDeps {
  pi: ExtensionAPI;
  /** Agents discovered at load time; used for the prompt guidelines roster. */
  agents: AgentConfig[];
  /** Machine-local settings loaded when the extension initializes. */
  settings: SubagentSettings;
  /** Session-local profile selected for new jobs. */
  getActiveProfile: () => string | undefined;
  /** Resolves once a profile is chosen for this session; false if the user cancels. */
  confirmProfile: (ctx: ExtensionContext, onPause?: (message: string) => void) => Promise<boolean>;
  /** Re-discovered on every execute so agent file edits take effect immediately. */
  discover: () => Promise<AgentConfig[]>;
  registry: JobRegistry;
  activeTickers: Set<ReturnType<typeof setInterval>>;
  onUiContext: (ctx: ExtensionContext) => void;
  refresh: (ctx: ExtensionContext) => void;
  bridgeExtensionPath: string;
  extensionPaths: readonly string[];
  fastMode?: { resolveFastModel: ResolveFastModel; extensionPaths: readonly string[] };
  /** Test seam: replaces the real child-process spawner. */
  spawnFn?: typeof spawn;
}

export function createSubagentTool(deps: SubagentToolDeps): ToolDefinition<SubagentParamsSchema, SubagentToolDetails> {
  const mailbox = new CompletionMailbox(deps.pi);
  deps.pi.on("agent_settled", (_event, ctx) => mailbox.flush(() => ctx.isIdle()));

  return {
    name: "subagent",
    label: "Subagent Launch",
    description: buildDescription(deps.agents),
    parameters: subagentParams(deps.settings),
    exposure: "model-only",
    promptGuidelines: buildGuidelines(deps.agents),
    // The profile gate below opens a modal picker on first use; parallel tool
    // calls would each open one and deadlock the selector.
    executionMode: "sequential",

    async execute(_toolCallId, params, _signal, onUpdate, ctx) {
      const targets = requestedTargets(params);
      const targetSummary = requestedLabel(targets);
      if (
        !(await deps.confirmProfile(ctx, (text) =>
          onUpdate?.({
            content: [{ type: "text", text: `subagent launch ${targetSummary}: ${text}` }],
            details: { status: "running", targets },
          }),
        ))
      ) {
        return {
          content: [{ type: "text", text: `subagent launch ${targetSummary}: cancelled (no profile selected)` }],
          details: { status: "cancelled", targets },
        };
      }
      const profile = deps.getActiveProfile();
      if (profile === OFF_PROFILE_NAME) {
        return {
          content: [
            {
              type: "text",
              text: `subagent launch ${targetSummary}: blocked, the user turned subagents off. Do the work without subagents.`,
            },
          ],
          details: { status: "failed", targets },
        };
      }
      const defaultModel = formatModel(ctx.model);
      const parentThinkingLevel = ctx.thinkingLevel;
      const mode = resolveMode(params);
      const adaptiveEffort = getSubagentProfile(deps.settings, profile).adaptiveEffort;
      const effortWarnings = new Set<string>();
      const agents = await deps.discover();
      const agentByName = new Map(agents.map((a) => [a.name, a]));
      const available = agents.map((a) => a.name).join(", ") || "none";
      const resolveTask = ({ agent, thinkingLevel }: TaskItemType): ResolvedAgent | undefined => {
        const config = agentByName.get(agent);
        if (!config) return undefined;
        const resolved = resolveAgentSettings(config, deps.settings, profile);
        const model = resolved.model ?? defaultModel;
        const defaultLevel = resolved.thinkingLevel ?? parentThinkingLevel;
        const allowedEffort = adaptiveEffort && allowedLevels(ctx, adaptiveEffort, model, defaultLevel);
        const { newEffort, warning } = chooseEffort(
          { agent, profile, model, thinkingLevel: defaultLevel, allowedEffort },
          thinkingLevel ?? params.thinkingLevel,
        );
        if (warning) effortWarnings.add(warning);
        return { ...resolved, model, thinkingLevel: newEffort ?? defaultLevel, allowedEffort, profile };
      };
      const effortLabel = (agent: ResolvedAgent | undefined) =>
        agent?.allowedEffort
          ? ` (effort: ${agent.thinkingLevel ?? "model default"}; allowed: ${agent.allowedEffort.join(", ")})`
          : "";
      const effortNotes = () =>
        [
          ...effortWarnings,
          ...(adaptiveEffort
            ? [
                "To change a job's effort, pass thinkingLevel to subagent_send while it runs or to subagent_resume after it finishes.",
              ]
            : []),
        ]
          .map((note) => `\n${note}`)
          .join("");
      const { registry, activeTickers } = deps;
      deps.onUiContext(ctx);
      const refresh = () => deps.refresh(ctx);
      const batch = new Batch({ pi: deps.pi, registry, refresh, mailbox, isIdle: () => ctx.isIdle() });
      const notifyTerminal = (
        jobId: number,
        agent: string,
        task: string,
        title: string | undefined,
        result: SubagentResult,
      ): void => {
        if (!result.cancelled && result.exitCode === 0) return;
        const label = shortLabel(normalizeTitle(title), normalizeTitle(task), Infinity);
        const reason =
          result.cancelled && result.cancellationReason
            ? `cancelled (${result.cancellationReason})`
            : `failed: ${shortLabel(undefined, normalizeTitle(result.error), Infinity)}`;
        try {
          if (!ctx.hasUI) return;
          ctx.ui.notify(
            truncateToWidth(
              `subagent #${jobId} ${agent} — ${reason} · ${label}`,
              process.stdout.columns ?? DEFAULT_TERMINAL_COLUMNS,
              "…",
            ),
            result.cancelled ? "warning" : "error",
          );
        } catch {
          /* session torn down mid-run */
        }
      };
      const finishJob = (
        jobId: number,
        result: SubagentResult,
        notify = true,
        jobBatch: Batch = batch,
      ): SubagentResult => {
        registry.complete(jobId, result);
        // Cancellation may race the child's final close/update. The registry
        // reason is authoritative for every downstream representation.
        const finished = normalizeCancellation(result, registry.get(jobId));
        jobBatch.recordCompletion(jobId);
        refresh();
        if (notify) notifyTerminal(jobId, finished.agent, finished.task, finished.title, finished);
        return finished;
      };

      // Launch one job: stream updates into the registry, then complete it.
      // Failures are returned as failed results, except spawn-level failures
      // which reject and are recorded here.
      const resumeJob = (agent: ResolvedAgent, task: string, jobId: number, title: string | undefined, dir: string) => {
        return (message: string, thinkingLevel?: string): void => {
          if (deps.getActiveProfile() === OFF_PROFILE_NAME) {
            throw new Error("Resume blocked: the user turned subagents off. Do the work without subagents.");
          }
          const resumed = { ...agent, thinkingLevel: thinkingLevel ?? registry.get(jobId)?.thinkingLevel };
          registry.reopen(jobId);
          registry.updateLive(jobId, { thinkingLevel: resumed.thinkingLevel });
          registry.appendEvent(jobId, { kind: "state", summary: `resumed: ${message}` });
          const resumeBatch = new Batch({ pi: deps.pi, registry, refresh, mailbox, isIdle: () => ctx.isIdle() });
          resumeBatch.addJob(jobId);
          refresh();
          const stopTicker = startTicker(activeTickers, refresh);
          launchOne(resumed, task, jobId, title, resumeBatch, { dir, resumeMessage: message })
            .then((r) => {
              stopTicker();
              resumeBatch.deliverResult(jobId, r);
              resumeBatch.finishOne();
            })
            .catch((err) => {
              stopTicker();
              resumeBatch.sendError(agent.name, task, title, err, resumed, jobId);
              resumeBatch.finishOne();
            });
        };
      };

      const launchOne = async (
        agent: ResolvedAgent,
        task: string,
        jobId: number,
        title?: string,
        jobBatch: Batch = batch,
        session?: { dir: string; resumeMessage: string },
      ): Promise<SubagentResult> => {
        let createdDir: string | undefined;
        try {
          // A cancelled job may have been waiting for a concurrency slot. Do
          // not spawn it just to discover the cancellation after launch.
          const cancellationReason = registry.get(jobId)?.cancellationReason;
          if (cancellationReason) {
            return finishJob(
              jobId,
              cancelledResult(agent.name, task, title, cancellationReason, agent),
              true,
              jobBatch,
            );
          }
          if (!session) createdDir = await mkdtemp(join(tmpdir(), SESSION_DIR_PREFIX));
          const sessionDir = session?.dir ?? createdDir!;
          const target = deps.fastMode?.resolveFastModel(ctx, agent);
          const fastModel = target && (await isFeatureEnabled("fast-mode")) ? target : undefined;
          registry.updateLive(jobId, { fast: !!fastModel });
          const launched = await runSubagent(agent, task, ctx.cwd, defaultModel, {
            fastModel,
            thinkingLevel: agent.thinkingLevel,
            title,
            bridgeExtensionPath: deps.bridgeExtensionPath,
            extensionPaths: fastModel ? deps.fastMode!.extensionPaths : deps.extensionPaths,
            session: { dir: sessionDir, resumeMessage: session?.resumeMessage },
            spawnFn: deps.spawnFn,
            onEvent: (event) => {
              registry.appendEvent(jobId, event);
            },
            onStep: (step) => {
              registry.recordStep(jobId, step);
            },
            onInactivity: (notice) => {
              jobBatch.deliverInactivity(jobId, notice);
            },
            onQuestion: (question) => {
              if (!registry.recordQuestion(jobId, question)) return;
              registry.appendEvent(jobId, { kind: "question", summary: `question: ${questionSummary(question)}` });
              jobBatch.deliverQuestion(jobId, question);
              refresh();
            },
            onUpdate: (update) => {
              registry.updateLive(jobId, {
                text: update.text || undefined,
                progress: update.progress,
                usage: update.usage,
                toolCalls: update.toolCalls,
                model: update.model,
                thinkingLevel: update.thinkingLevel,
              });
              refresh();
            },
          });
          registry.registerControl(jobId, launched);
          if (createdDir) {
            createdDir = undefined;
            registry.registerResumer(jobId, {
              resume: resumeJob(agent, task, jobId, title, sessionDir),
              release: () => void rm(sessionDir, { recursive: true, force: true }).catch(() => {}),
            });
          }
          return finishJob(jobId, { ...(await launched.result), profile: agent.profile }, true, jobBatch);
        } catch (err) {
          // Callers' catch handlers rely on this: finishJob completes the job synchronously, and
          // registry.cancel ignores finished jobs, so a rejection from here is never a cancellation.
          if (createdDir) void rm(createdDir, { recursive: true, force: true }).catch(() => {});
          const cancellationReason = registry.get(jobId)?.cancellationReason;
          if (cancellationReason) {
            return finishJob(
              jobId,
              cancelledResult(agent.name, task, title, cancellationReason, agent),
              true,
              jobBatch,
            );
          }
          finishJob(jobId, failedResult(agent.name, task, title, err, agent), true, jobBatch);
          throw err;
        }
      };

      if (mode.single) {
        const { single } = mode;
        const agent = resolveTask(single);
        if (!agent) {
          throw new Error(`Unknown agent "${single.agent}". Available agents: ${available}`);
        }

        const jobId = registry.add(agent.name, single.task, single.title, agent);
        batch.addJob(jobId);
        refresh();
        const stopTicker = startTicker(activeTickers, refresh);
        launchOne(agent, single.task, jobId, single.title)
          .then((r) => {
            stopTicker();
            batch.deliverResult(jobId, r);
            batch.finishOne();
          })
          .catch((err) => {
            stopTicker();
            batch.sendError(agent.name, single.task, single.title, err, agent, jobId);
            batch.finishOne();
          });

        // Results are delivered later via sendMessage with the custom renderer.
        return {
          content: [
            {
              type: "text",
              text: `Launched **${agent.name}** subagent #${jobId}${effortLabel(agent)}: "${single.title ?? single.task}"${effortNotes()}`,
            },
          ],
          details: {
            agent: agent.name,
            task: single.task,
            title: single.title,
            status: "launched",
            jobIds: [jobId],
            targets: [
              { agent: agent.name, task: single.task, ...(single.title ? { title: single.title } : {}), jobId },
            ],
            jobScope: registry.scope,
            profile,
          },
        };
      }

      const tasks = mode.tasks;
      const resolvedTasks = tasks.map((task) => ({ task, agent: resolveTask(task) }));
      const unknownCount = resolvedTasks.filter(({ agent }) => !agent).length;
      if (unknownCount === tasks.length) {
        throw new Error(`Unknown agent(s): ${[...new Set(tasks.map((t) => t.agent))].join(", ")}`);
      }
      const concurrency = Math.min(Math.max(1, params.concurrency ?? DEFAULT_CONCURRENCY), MAX_PARALLEL);

      const jobIds = resolvedTasks.map(({ task, agent }) => {
        const id = registry.add(task.agent, task.task, task.title, agent ?? { profile });
        batch.addJob(id);
        return id;
      });
      refresh();
      const stopTicker = startTicker(activeTickers, refresh);

      const runWithAgent = async ({ task, agent }: (typeof resolvedTasks)[number], index: number): Promise<void> => {
        const jobId = jobIds[index]!;
        if (!agent) {
          const cancellationReason = registry.get(jobId)?.cancellationReason;
          const result = cancellationReason
            ? cancelledResult(task.agent, task.task, task.title, cancellationReason, { profile })
            : failedResult(
                task.agent,
                task.task,
                task.title,
                `Unknown agent "${task.agent}". Available: ${available}`,
                { profile },
              );
          batch.deliverResult(jobId, finishJob(jobId, result, false));
          batch.finishOne();
          return;
        }
        try {
          const result = await launchOne(agent, task.task, jobId, task.title);
          batch.deliverResult(jobId, result);
          batch.finishOne();
        } catch (err) {
          batch.sendError(task.agent, task.task, task.title, err, agent, jobId);
          batch.finishOne();
        }
      };

      runWithConcurrencyLimit(resolvedTasks, concurrency, runWithAgent)
        .finally(stopTicker)
        .catch((err) => console.error("subagents: batch execution failed", err));

      const skipped = unknownCount > 0 ? `, ${unknownCount} skipped (unknown agent)` : "";
      const launchedLines = resolvedTasks.map(
        ({ task, agent }, index) =>
          `- #${jobIds[index]} ${task.agent}${effortLabel(agent)}: "${task.title ?? task.task}"`,
      );
      return {
        content: [
          {
            type: "text",
            text: `Launched ${tasks.length - unknownCount} subagents in parallel${skipped}:\n${launchedLines.join("\n")}${effortNotes()}`,
          },
        ],
        details: {
          count: tasks.length - unknownCount,
          skipped: unknownCount,
          status: "launched",
          jobIds,
          targets: tasks.map((task, index) => ({
            agent: task.agent,
            task: task.task,
            ...(task.title ? { title: task.title } : {}),
            jobId: jobIds[index],
          })),
          jobScope: registry.scope,
          profile,
        },
      };
    },

    renderCall(args, theme, _context) {
      const box = new Container();
      if (args.tasks && args.tasks.length > 0) {
        box.addChild(
          new TruncatedText(
            theme.fg("toolTitle", theme.bold("subagent launch ")) +
              theme.fg("accent", `parallel (${args.tasks.length} tasks)`) +
              theme.fg("muted", ` [concurrency ${args.concurrency ?? DEFAULT_CONCURRENCY}]`),
            0,
            0,
          ),
        );
        for (const task of args.tasks.slice(0, MAX_CALL_PREVIEW_TASKS)) {
          const title = normalizeTitle(task.title);
          const preview = title ? title : shortLabel(undefined, task.task, Infinity);
          box.addChild(new TruncatedText(theme.fg("accent", task.agent) + theme.fg("dim", ` · ${preview}`), 2, 0));
        }
        if (args.tasks.length > MAX_CALL_PREVIEW_TASKS)
          box.addChild(
            new TruncatedText(theme.fg("muted", `… +${args.tasks.length - MAX_CALL_PREVIEW_TASKS} more`), 2, 0),
          );
        return box;
      }
      const agentName = args.agent || "...";
      const preview = normalizeTitle(args.title) || shortLabel(undefined, args.task, Infinity);
      box.addChild(
        new TruncatedText(theme.fg("toolTitle", theme.bold("subagent launch ")) + theme.fg("accent", agentName), 0, 0),
      );
      box.addChild(new TruncatedText(theme.fg("dim", preview), 2, 0));
      return box;
    },

    renderResult(result, _options, theme, context) {
      const rawSummary = result.content[0]?.type === "text" ? result.content[0].text : "";
      const details = result.details;
      const status = details?.status;
      if (details && (status === "launched" || details.jobIds?.length)) return new Text("", 0, 0);
      const argTargets = argsTargets(context.args);
      const targetInCall = argTargets ? requestedLabel(argTargets) : undefined;
      const detailTargets = launchTargets(details?.targets);
      const targetLabel =
        (detailTargets ? requestedLabel(detailTargets) : undefined) ??
        (typeof details?.agent === "string"
          ? `${details.agent} · ${shortLabel(normalizeTitle(details.title), normalizeTitle(details.task), Infinity)}`
          : (targetInCall ?? requestedLabel([])));
      const showTarget = targetInCall === undefined || targetInCall !== targetLabel;
      if (context.isError || !details || typeof status !== "string") {
        return renderFallbackResult("subagent launch", targetLabel, rawSummary, "(no output)", showTarget, theme);
      }
      const prefix = `subagent launch ${targetLabel}: `;
      const normalizedSummary = normalizeTitle(rawSummary) ?? "(no output)";
      const summary = normalizedSummary.startsWith(prefix) ? normalizedSummary.slice(prefix.length) : normalizedSummary;
      const failed = status === "failed";
      const cancelled = status === "cancelled";
      const running = status === "running";
      const icon = running ? "⊙" : cancelled ? "⊘" : failed ? "✗" : "✓";
      const color = running ? "accent" : cancelled ? "warning" : failed ? "error" : "success";
      const box = new Container();
      if (showTarget) {
        box.addChild(
          new TruncatedText(
            theme.fg("toolTitle", theme.bold("subagent launch ")) + theme.fg("accent", targetLabel),
            0,
            0,
          ),
        );
      }
      box.addChild(new TruncatedText(theme.fg(color, `${icon} ${summary}`), 2, 0));
      return box;
    },
  };
}
