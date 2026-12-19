import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AgentSettings } from "./agents.ts";

export type ResolveFastModel = (ctx: ExtensionContext, settings: AgentSettings) => string | undefined;
export type CancellationReason = "manual" | "parent-abort" | "timeout" | "session-shutdown";
export type SubagentDelivery = "steer" | "followUp";
export type JobEventKind = "assistant" | "tool-start" | "tool-end" | "question" | "state";
export interface JobEvent {
  seq: number;
  timestamp: number;
  kind: JobEventKind;
  summary: string;
  stepId?: string;
  startedAt?: number;
  durationMs?: number;
}
export type JobEventInput = Pick<JobEvent, "kind" | "summary" | "stepId">;
export type JobStepKind = "assistant" | "tool" | "retry";
export interface JobStep {
  id: string;
  kind: JobStepKind;
  summary: string;
  startedAt: number;
  endedAt?: number;
  toolCall?: ToolCallInfo;
}
export type JobStepInput =
  | { phase: "start"; id: string; kind: JobStepKind; summary: string; toolCall?: ToolCallInfo }
  | { phase: "end"; id: string };
export interface SubagentInactivity {
  lastActivityAt: number;
  detectedAt: number;
  inactivityTimeoutMs: number;
}
export interface SubagentQuestion {
  id: string;
  question: string;
  context?: string;
}

export interface SubagentUsage {
  turns: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  contextTokens: number;
}
export interface ToolCallInfo {
  name: string;
  args: Record<string, unknown>;
}
export interface SubagentResult {
  agent: string;
  task: string;
  title?: string;
  text: string;
  exitCode: number;
  error: string;
  usage?: SubagentUsage;
  toolCalls?: ToolCallInfo[];
  model?: string;
  thinkingLevel?: string;
  profile?: string;
  cancelled?: boolean;
  cancellationReason?: CancellationReason;
}
export interface SubagentUpdate {
  text: string;
  progress?: string;
  usage: SubagentUsage;
  toolCalls: ToolCallInfo[];
  model?: string;
  thinkingLevel?: string;
}
export interface SubagentToolTarget {
  agent: string;
  task: string;
  title?: string;
  jobId?: number;
}
export interface SubagentToolDetails {
  agent?: string;
  task?: string;
  title?: string;
  targets?: SubagentToolTarget[];
  status: "launched" | "running" | "completed" | "failed" | "cancelled";
  count?: number;
  skipped?: number;
  jobIds?: number[];
  jobScope?: string;
  profile?: string;
  cancellationReason?: CancellationReason;
}
export interface SubagentMessageDetails {
  jobId?: number;
  agent: string;
  task: string;
  title?: string;
  status: "completed" | "failed" | "cancelled";
  duration: string;
  icon: string;
  usage?: SubagentUsage;
  toolCalls?: ToolCallInfo[];
  model?: string;
  thinkingLevel?: string;
  profile?: string;
  fast?: boolean;
  cancellationReason?: CancellationReason;
}
export interface SubagentQuestionMessageDetails {
  jobId: number;
  agent: string;
  questionId: string;
  question: string;
  context?: string;
}
