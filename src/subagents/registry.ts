import { randomUUID } from "node:crypto";
import { EMPTY_USAGE } from "./constants.ts";
import { normalizeTitle } from "./format.ts";
import type {
  CancellationReason,
  JobEvent,
  JobEventInput,
  JobStep,
  JobStepInput,
  SubagentDelivery,
  SubagentQuestion,
  SubagentResult,
  SubagentUsage,
  ToolCallInfo,
} from "./types.ts";

export interface SubagentControl {
  cancel(reason: CancellationReason): void;
  send(message: string, deliverAs: SubagentDelivery, thinkingLevel?: string): Promise<void>;
  reply(questionId: string, answer: string): Promise<void>;
}
/** Restarts a finished job from its saved conversation, and deletes that conversation once the job is gone. */
export interface SubagentResumer {
  resume(message: string, thinkingLevel?: string): void;
  release(): void;
}
export interface PendingQuestion extends SubagentQuestion {
  askedAt: number;
}
export interface Job {
  id: number;
  agent: string;
  task: string;
  title?: string;
  startTime: number;
  status: "running" | "completed" | "failed" | "cancelled";
  endTime?: number;
  text?: string;
  error?: string;
  progress?: string;
  usage: SubagentUsage;
  toolCalls: ToolCallInfo[];
  model?: string;
  thinkingLevel?: string;
  /** Levels the main agent may choose for this job, including the agent's default; absent when effort is fixed. */
  allowedEffort?: string[];
  profile?: string;
  fast?: boolean;
  cancellationReason?: CancellationReason;
  pendingQuestions: PendingQuestion[];
  steps: JobStep[];
}
const PRUNE_AFTER_MS = 30 * 60 * 1000;
const JOB_EVENT_CAPACITY = 100;
const FINISHED_STEP_CAPACITY = 20;
interface JobEventRing {
  events: JobEvent[];
  nextSeq: number;
}
export interface JobRegistry {
  scope: string;
  jobs: Map<number, Job>;
  add(
    agent: string,
    task: string,
    title?: string,
    metadata?: { model?: string; thinkingLevel?: string; allowedEffort?: string[]; profile?: string },
  ): number;
  appendEvent(id: number, event: JobEventInput): boolean;
  recordStep(id: number, input: JobStepInput): boolean;
  readEvents(
    id: number,
    options?: { since?: number; limit?: number },
  ): { events: JobEvent[]; nextCursor: number; droppedBefore?: number } | undefined;
  updateLive(
    id: number,
    live: {
      fast?: boolean;
      text?: string;
      progress?: string;
      usage?: SubagentUsage;
      toolCalls?: ToolCallInfo[];
      model?: string;
      thinkingLevel?: string;
    },
  ): void;
  complete(id: number, result: SubagentResult): void;
  registerResumer(id: number, resumer: SubagentResumer): void;
  resume(id: number, message: string, thinkingLevel?: string): void;
  reopen(id: number): void;
  releaseResumers(): void;
  registerControl(id: number, handle: SubagentControl): void;
  recordQuestion(id: number, question: SubagentQuestion): boolean;
  send(id: number, message: string, deliverAs: SubagentDelivery, thinkingLevel?: string): Promise<void>;
  reply(id: number, questionId: string, answer: string): Promise<void>;
  cancel(id: number, reason?: CancellationReason): boolean;
  cancelAll(reason?: CancellationReason): number;
  markCleared(ids: Iterable<number>): void;
  pendingCompleted(): Job[];
  running(): Job[];
  recent(limit?: number): Job[];
  get(id: number): Job | undefined;
}
export function createJobRegistry(options: { now?: () => number } = {}) {
  const now = options.now ?? Date.now;
  let nextId = 1;
  const scope = randomUUID();
  const jobs = new Map<number, Job>();
  const eventRings = new Map<number, JobEventRing>();
  const clearedIds = new Set<number>();
  const handles = new Map<number, SubagentControl>();
  const replying = new Set<string>();
  const resumers = new Map<number, SubagentResumer>();
  let resumersReleased = false;
  // A resumed child reports totals for its own run only; earlier runs are added back here.
  const earlierRuns = new Map<number, { usage: SubagentUsage; toolCalls: ToolCallInfo[] }>();
  const withEarlierUsage = (id: number, usage: SubagentUsage): SubagentUsage => {
    const earlier = earlierRuns.get(id)?.usage;
    if (!earlier) return usage;
    return {
      turns: earlier.turns + usage.turns,
      input: earlier.input + usage.input,
      output: earlier.output + usage.output,
      cacheRead: earlier.cacheRead + usage.cacheRead,
      cacheWrite: earlier.cacheWrite + usage.cacheWrite,
      cost: earlier.cost + usage.cost,
      contextTokens: usage.contextTokens,
    };
  };
  const withEarlierToolCalls = (id: number, toolCalls: ToolCallInfo[]): ToolCallInfo[] => {
    const earlier = earlierRuns.get(id)?.toolCalls;
    return earlier ? [...earlier, ...toolCalls] : toolCalls;
  };
  const add = (
    agent: string,
    task: string,
    title?: string,
    metadata?: { model?: string; thinkingLevel?: string; allowedEffort?: string[]; profile?: string },
  ): number => {
    const id = nextId++;
    jobs.set(id, {
      id,
      agent,
      task,
      title: normalizeTitle(title),
      startTime: now(),
      status: "running",
      usage: { ...EMPTY_USAGE },
      toolCalls: [],
      model: metadata?.model,
      thinkingLevel: metadata?.thinkingLevel,
      allowedEffort: metadata?.allowedEffort,
      profile: metadata?.profile,
      pendingQuestions: [],
      steps: [],
    });
    eventRings.set(id, { events: [], nextSeq: 1 });
    return id;
  };
  const finishStep = (job: Job, step: JobStep, endedAt: number): void => {
    step.endedAt = endedAt;
    job.steps.splice(job.steps.indexOf(step), 1);
    job.steps.push(step);
    const finished = job.steps.filter((item) => item.endedAt !== undefined);
    const expired = new Set(finished.slice(0, Math.max(0, finished.length - FINISHED_STEP_CAPACITY)));
    job.steps = job.steps.filter((item) => !expired.has(item));
  };
  const recordStep = (id: number, input: JobStepInput): boolean => {
    const job = jobs.get(id);
    if (!job || job.status !== "running" || job.cancellationReason) return false;
    const step = job.steps.find((item) => item.id === input.id);
    if (input.phase === "start") {
      if (step) return false;
      job.steps.push({
        id: input.id,
        kind: input.kind,
        summary: input.summary,
        startedAt: now(),
        ...(input.toolCall ? { toolCall: input.toolCall } : {}),
      });
    } else {
      if (!step || step.endedAt !== undefined) return false;
      finishStep(job, step, now());
    }
    return true;
  };
  const appendEvent = (id: number, event: JobEventInput): boolean => {
    const job = jobs.get(id);
    if (!job || job.status !== "running") return false;
    const ring = eventRings.get(id);
    if (!ring) return false;
    const entry: JobEvent = { kind: event.kind, summary: event.summary, seq: ring.nextSeq++, timestamp: now() };
    if (event.stepId !== undefined) {
      entry.stepId = event.stepId;
      const step = job.steps.find((item) => item.id === event.stepId);
      if (step) {
        entry.startedAt = step.startedAt;
        if (step.endedAt !== undefined) entry.durationMs = Math.max(0, step.endedAt - step.startedAt);
      }
    }
    ring.events.push(entry);
    if (ring.events.length > JOB_EVENT_CAPACITY) ring.events.shift();
    return true;
  };
  const readEvents = (id: number, options: { since?: number; limit?: number } = {}) => {
    const job = jobs.get(id);
    if (!job) return undefined;
    const ring = eventRings.get(id)!;
    const since = options.since;
    const currentSeq = ring.nextSeq - 1;
    if (since !== undefined && since > currentSeq)
      throw new Error(`Event cursor ${since} is ahead of current sequence ${currentSeq} for subagent #${id}.`);
    const limit = options.limit === undefined ? JOB_EVENT_CAPACITY : Math.max(0, Math.floor(options.limit));
    const oldest = ring.events[0]?.seq;
    const source =
      since === undefined
        ? ring.events.slice(Math.max(0, ring.events.length - limit))
        : ring.events.filter((event) => event.seq > since).slice(0, limit);
    const events = source.map((event) => ({ ...event }));
    const result: { events: JobEvent[]; nextCursor: number; droppedBefore?: number } = {
      events,
      nextCursor: events.at(-1)?.seq ?? since ?? 0,
    };
    if (since !== undefined && oldest !== undefined && oldest > 1 && since < oldest) result.droppedBefore = oldest;
    return result;
  };
  const updateLive = (
    id: number,
    live: {
      fast?: boolean;
      text?: string;
      progress?: string;
      usage?: SubagentUsage;
      toolCalls?: ToolCallInfo[];
      model?: string;
      thinkingLevel?: string;
    },
  ): void => {
    const job = jobs.get(id);
    if (!job) return;
    if (live.fast !== undefined) job.fast = live.fast;
    if (live.text !== undefined) job.text = live.text;
    if (live.progress !== undefined) job.progress = live.progress;
    if (live.usage) job.usage = withEarlierUsage(id, live.usage);
    if (live.toolCalls) job.toolCalls = withEarlierToolCalls(id, live.toolCalls);
    if (live.model !== undefined) job.model = live.model;
    if (live.thinkingLevel !== undefined) job.thinkingLevel = live.thinkingLevel;
  };
  const registerControl = (id: number, handle: SubagentControl): void => {
    const job = jobs.get(id);
    if (!job || job.status !== "running") {
      handle.cancel(job?.cancellationReason ?? "manual");
      return;
    }
    if (handles.has(id)) {
      handle.cancel(job.cancellationReason ?? "manual");
      return;
    }
    handles.set(id, handle);
    if (job.cancellationReason) handle.cancel(job.cancellationReason);
  };
  const recordQuestion = (id: number, question: SubagentQuestion): boolean => {
    const job = jobs.get(id);
    if (!job || job.status !== "running" || job.cancellationReason) return false;
    if (job.pendingQuestions.some((pending) => pending.id === question.id)) return false;
    job.pendingQuestions.push({ ...question, askedAt: now() });
    return true;
  };
  const runningControl = (id: number): { job: Job; handle: SubagentControl } => {
    const job = jobs.get(id);
    if (!job) throw new Error(`Unknown subagent job ID: ${id}`);
    if (job.status !== "running") throw new Error(`Subagent #${id} is ${job.status}.`);
    if (job.cancellationReason) throw new Error(`Subagent #${id} is cancelling (${job.cancellationReason}).`);
    const handle = handles.get(id);
    if (!handle) throw new Error(`Subagent #${id} has not started yet.`);
    return { job, handle };
  };
  const send = async (
    id: number,
    message: string,
    deliverAs: SubagentDelivery,
    thinkingLevel?: string,
  ): Promise<void> => {
    const { handle } = runningControl(id);
    await handle.send(message, deliverAs, thinkingLevel);
    updateLive(id, { thinkingLevel });
  };
  const reply = async (id: number, questionId: string, answer: string): Promise<void> => {
    const { job, handle } = runningControl(id);
    if (!job.pendingQuestions.some((question) => question.id === questionId)) {
      throw new Error(`Unknown or answered question ${questionId} for subagent #${id}.`);
    }
    const key = `${id}:${questionId}`;
    if (replying.has(key)) throw new Error(`Question ${questionId} for subagent #${id} is already being answered.`);
    replying.add(key);
    try {
      await handle.reply(questionId, answer);
      job.pendingQuestions = job.pendingQuestions.filter((question) => question.id !== questionId);
    } finally {
      replying.delete(key);
    }
  };
  const cancel = (id: number, reason: CancellationReason = "manual"): boolean => {
    const job = jobs.get(id);
    if (!job || job.status !== "running") return false;
    if (job.cancellationReason) return true;
    job.cancellationReason = reason;
    job.pendingQuestions = [];
    const endedAt = now();
    for (const step of [...job.steps]) if (step.endedAt === undefined) finishStep(job, step, endedAt);
    handles.get(id)?.cancel(reason);
    return true;
  };
  const cancelAll = (reason: CancellationReason = "manual") => {
    let count = 0;
    for (const job of running()) if (cancel(job.id, reason)) count++;
    return count;
  };
  const complete = (id: number, result: SubagentResult): void => {
    const job = jobs.get(id);
    if (!job || job.status !== "running") return;
    handles.delete(id);
    job.pendingQuestions = [];
    job.status =
      result.cancelled || job.cancellationReason ? "cancelled" : result.exitCode === 0 ? "completed" : "failed";
    job.endTime = now();
    for (const step of [...job.steps]) if (step.endedAt === undefined) finishStep(job, step, job.endTime);
    if (job.status === "cancelled" && !job.cancellationReason)
      job.cancellationReason = result.cancellationReason ?? "manual";
    job.text = result.text;
    job.error = result.error;
    job.progress = undefined;
    job.usage = result.usage ? withEarlierUsage(id, result.usage) : job.usage;
    job.toolCalls = result.toolCalls ? withEarlierToolCalls(id, result.toolCalls) : job.toolCalls;
    job.model = result.model ?? job.model;
    job.thinkingLevel = result.thinkingLevel ?? job.thinkingLevel;
    // A cancellation requested through the registry wins any later child
    // result, so reporting remains consistent across races.
    job.cancellationReason = job.cancellationReason ?? result.cancellationReason;
    const cutoff = now() - PRUNE_AFTER_MS;
    for (const [jid, j] of jobs)
      if (j.status !== "running" && clearedIds.has(jid) && (j.endTime ?? 0) < cutoff) {
        jobs.delete(jid);
        eventRings.delete(jid);
        earlierRuns.delete(jid);
        resumers.get(jid)?.release();
        resumers.delete(jid);
      }
  };
  const registerResumer = (id: number, resumer: SubagentResumer): void => {
    // A launch still starting at shutdown registers late; release its conversation right away.
    if (!jobs.has(id) || resumersReleased) {
      resumer.release();
      return;
    }
    resumers.set(id, resumer);
  };
  const resume = (id: number, message: string, thinkingLevel?: string): void => {
    const job = jobs.get(id);
    if (!job) throw new Error(`Unknown subagent job ID: ${id}`);
    if (job.status === "running") throw new Error(`Subagent #${id} is still running; use subagent_send instead.`);
    const resumer = resumers.get(id);
    if (!resumer) throw new Error(`Subagent #${id} has no saved conversation to resume.`);
    resumer.resume(message, thinkingLevel);
  };
  const reopen = (id: number): void => {
    const job = jobs.get(id);
    if (!job || job.status === "running") return;
    earlierRuns.set(id, { usage: job.usage, toolCalls: job.toolCalls });
    clearedIds.delete(id);
    job.status = "running";
    job.startTime = now();
    job.endTime = undefined;
    job.text = undefined;
    job.error = undefined;
    job.progress = undefined;
    job.cancellationReason = undefined;
  };
  const releaseResumers = (): void => {
    resumersReleased = true;
    for (const resumer of resumers.values()) resumer.release();
    resumers.clear();
  };
  const markCleared = (ids: Iterable<number>) => {
    for (const id of ids) clearedIds.add(id);
  };
  const pendingCompleted = () =>
    Array.from(jobs.values())
      .filter((j) => j.status !== "running" && !clearedIds.has(j.id))
      .sort((a, b) => (b.endTime ?? 0) - (a.endTime ?? 0));
  const running = () => Array.from(jobs.values()).filter((j) => j.status === "running");
  const recent = (limit = 5) =>
    Array.from(jobs.values())
      .filter((j) => j.status !== "running")
      .sort((a, b) => (b.endTime ?? 0) - (a.endTime ?? 0))
      .slice(0, limit);
  const get = (id: number) => jobs.get(id);
  return {
    scope,
    jobs,
    add,
    appendEvent,
    recordStep,
    readEvents,
    updateLive,
    complete,
    registerResumer,
    resume,
    reopen,
    releaseResumers,
    registerControl,
    recordQuestion,
    send,
    reply,
    cancel,
    cancelAll,
    markCleared,
    pendingCompleted,
    running,
    recent,
    get,
  };
}
