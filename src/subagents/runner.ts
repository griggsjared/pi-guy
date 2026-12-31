import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdtemp, readdir, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { FAST_MODE_MODEL_ENV } from "../lib/events.ts";
import type { AgentConfig } from "./agents.ts";
import { ASK_PARENT_TOOL_NAME, CANCELLED_EXIT_CODE } from "./constants.ts";
import { normalizeTitle, toolCallLabel } from "./format.ts";
import { accumulateEvent, createStreamState, extractFinalText, parseJsonLine, parseParentQuestion } from "./jsonl.ts";
import { createTimeline } from "./timeline.ts";
import type {
  CancellationReason,
  JobEventInput,
  JobStepInput,
  SubagentDelivery,
  SubagentInactivity,
  SubagentQuestion,
  SubagentResult,
  SubagentUpdate,
} from "./types.ts";

const DEFAULT_TOOLS = ["read", "grep", "find", "ls", "bash"];
const MAX_CHILD_OUTPUT = 4 * 1024 * 1024; // keep only the tail of child stdout
const MAX_CHILD_ERROR = 1024 * 1024; // keep only the tail of child stderr
const MAX_FALLBACK_SNIPPET_CHARS = 2000; // failed runs report this much raw stdout
const DEFAULT_INACTIVITY_TIMEOUT_MS = 5 * 60_000;
const STREAM_INTERVAL_MS = 2000; // throttle live progress updates to the model
const MODEL_CHECK_ID = "subagent-model-check";
const MODEL_CHECK_TIMEOUT_MS = 30_000;
const SHUTDOWN_GRACE_MS = 10_000;
const DEFAULT_KILL_DELAY_MS = 5_000;
const CHILD_HEAP_OPTION = "--max-old-space-size=8192";
// Shell convention: codes at or above this mean the process died from a signal.
const SIGNAL_EXIT_CODE_BASE = 128;

/**
 * Resolve how to invoke pi from this (extension) process. Children are spawned
 * the same way the current process was started, with a PATH fallback.
 */
function getPiCommand(
  argv: string[] = process.argv,
  execPath: string = process.execPath,
): { cmd: string; args: string[] } {
  const entryScript = argv[1];
  const isBunVirtual = entryScript?.startsWith("/$bunfs/root/");
  const executable = argv[0] || execPath;
  if (entryScript && !isBunVirtual && entryScript !== executable) {
    return { cmd: executable, args: [entryScript] };
  }
  if (!/^(node|bun)(\.exe)?$/.test(executable)) {
    // Compiled single-binary (bun) or direct invocation: run the binary itself.
    return { cmd: executable, args: [] };
  }
  // Bare node/bun with no usable entry script (e.g. bun virtual bundle);
  // fall back to the pi on PATH.
  return { cmd: "pi", args: [] };
}

export function formatModel(model: { provider: string; id: string } | undefined): string | undefined {
  if (!model) return undefined;
  return `${model.provider}/${model.id}`;
}

/** SIGTERM, escalating to SIGKILL if the process ignores it. */
function killProcess(proc: ChildProcess, delayMs = DEFAULT_KILL_DELAY_MS): void {
  try {
    proc.kill("SIGTERM");
  } catch {
    /* already dead */
  }
  setTimeout(() => {
    try {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
    } catch {
      /* already dead */
    }
  }, delayMs);
}

export interface RunSubagentOptions {
  signal?: AbortSignal;
  onUpdate?: (update: SubagentUpdate) => void;
  onEvent?: (event: JobEventInput) => void;
  onStep?: (step: JobStepInput) => void;
  onInactivity?: (inactivity: SubagentInactivity) => void;
  onQuestion?: (question: SubagentQuestion) => void;
  inactivityTimeoutMs?: number;
  thinkingLevel?: string;
  verifyModelAndEffort?: boolean;
  title?: string;
  bridgeExtensionPath?: string;
  extensionPaths?: readonly string[];
  fastModel?: string;
  /**
   * Saves the conversation in `dir`. With `resumeMessage`, continues the saved conversation with it instead of the
   * task; if nothing was saved, sends the task followed by `resumeMessage`.
   */
  session?: { dir: string; resumeMessage?: string };
  spawnFn?: typeof spawn;
  killDelayMs?: number;
  shutdownGraceMs?: number;
}

export interface SubagentRun {
  proc: ChildProcess;
  result: Promise<SubagentResult>;
  cancel(reason: CancellationReason): void;
  send(message: string, deliverAs: SubagentDelivery): Promise<void>;
  reply(questionId: string, answer: string): Promise<void>;
}

/**
 * Spawn a child pi process to run one agent, streaming its JSONL output into
 * live updates and a final result. The child's stdout is parsed incrementally;
 * the capped buffer is only a close-time fallback for text extraction.
 */
export async function runSubagent(
  agent: AgentConfig,
  task: string,
  cwd: string,
  defaultModel: string | undefined,
  options: RunSubagentOptions = {},
): Promise<SubagentRun> {
  const tmpDir = await mkdtemp(join(tmpdir(), "subagents-"));
  const promptFile = join(tmpDir, "agent.md");
  try {
    await writeFile(promptFile, agent.systemPrompt, "utf8");
  } catch (err) {
    await rmdir(tmpDir).catch(() => {});
    throw err;
  }

  const base = getPiCommand();
  const model = agent.model || defaultModel;
  const title = normalizeTitle(options.title);
  const bridgeExtension = options.bridgeExtensionPath;
  const hasBridgeExtension = !!bridgeExtension && isAbsolute(bridgeExtension);
  const tools = [
    ...new Set([...(agent.tools ?? DEFAULT_TOOLS), ...(hasBridgeExtension ? [ASK_PARENT_TOOL_NAME] : [])]),
  ].join(",");
  const extraExtensions = (options.extensionPaths ?? []).filter(isAbsolute);
  const taskPrompt = `${title ? `Title: ${title}\n` : ""}Task: ${task}`;
  let initialPrompt = taskPrompt;
  const resumeMessage = options.session?.resumeMessage;
  if (resumeMessage !== undefined) {
    // Pi writes the session file only once a message exists, so a child that stopped first left nothing to continue.
    const saved = await readdir(options.session!.dir).catch(() => []);
    initialPrompt = saved.some((name) => name.endsWith(".jsonl")) ? resumeMessage : `${taskPrompt}\n\n${resumeMessage}`;
  }
  const args = [
    ...base.args,
    "--mode",
    "rpc",
    ...(options.session
      ? ["--session-dir", options.session.dir, ...(options.session.resumeMessage === undefined ? [] : ["--continue"])]
      : ["--no-session"]),
    "--no-extensions",
    ...(hasBridgeExtension ? ["--extension", bridgeExtension] : []),
    ...extraExtensions.flatMap((path) => ["--extension", path]),
    ...(model ? ["--model", model] : []),
    ...(options.thinkingLevel ? ["--thinking", options.thinkingLevel] : []),
    "--tools",
    tools,
    "--append-system-prompt",
    promptFile,
  ];

  let proc: ChildProcess;
  try {
    // Children are node scripts; deep sessions (high-effort thinking) can
    // exceed node's default 4GB heap. Raise the cap, preserving any existing
    // NODE_OPTIONS.
    const nodeOptions = process.env.NODE_OPTIONS
      ? `${process.env.NODE_OPTIONS} ${CHILD_HEAP_OPTION}`
      : CHILD_HEAP_OPTION;
    const childEnv: NodeJS.ProcessEnv = { ...process.env, NODE_OPTIONS: nodeOptions };
    if (options.fastModel) childEnv[FAST_MODE_MODEL_ENV] = options.fastModel;
    proc = (options.spawnFn ?? spawn)(base.cmd, args, {
      cwd,
      shell: false,
      env: childEnv,
    });
    if (!proc.stdin) {
      killProcess(proc, options.killDelayMs);
      throw new Error("Subagent RPC child has no stdin pipe");
    }
  } catch (err) {
    await unlink(promptFile).catch(() => {});
    await rmdir(tmpDir).catch(() => {});
    throw err;
  }

  const stdin = proc.stdin!;
  // Write callbacks report each failure; without a listener, a write to a closed pipe (EPIPE) would crash pi.
  stdin.on("error", () => {});
  let cancelJob: (reason: CancellationReason) => void = () => {};
  let sendMessage: (message: string, deliverAs: SubagentDelivery) => Promise<void> = async () => {
    throw new Error("Subagent transport is not ready");
  };
  let replyToQuestion: (questionId: string, answer: string) => Promise<void> = async () => {
    throw new Error("Subagent transport is not ready");
  };
  const result = new Promise<SubagentResult>((resolve) => {
    interface PendingCommand {
      command: "prompt";
      continuation: boolean;
      resolve: () => void;
      reject: (error: Error) => void;
    }

    let stdout = "";
    let stderr = "";
    let pending = "";
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    let lastStreamAt = 0;
    const state = createStreamState(model ?? "");
    const commands = new Map<string, PendingCommand>();
    const questions = new Map<string, SubagentQuestion>();
    const answeringQuestions = new Set<string>();
    let nextCommandId = 1;
    let settled = false;
    let settling = false;
    let accepting = true;
    let inputEnded = false;
    let cancelled = false;
    let cancellationReason: CancellationReason | undefined;
    let transportError: string | undefined;
    let completionWatchdogFired = false;
    let shutdownTimer: ReturnType<typeof setTimeout> | undefined;
    let modelCheckTimer: ReturnType<typeof setTimeout> | undefined;
    const inactivityTimeoutMs =
      options.inactivityTimeoutMs ?? agent.inactivityTimeoutMs ?? DEFAULT_INACTIVITY_TIMEOUT_MS;
    let inactivityTimer: ReturnType<typeof setTimeout> | undefined;
    let inactivityGeneration = 0;
    let lastActivityAt = Date.now();
    let inactivityDeadline = lastActivityAt + inactivityTimeoutMs;
    let inactivityNotified = false;
    const clearInactivity = () => {
      inactivityGeneration += 1;
      if (inactivityTimer) clearTimeout(inactivityTimer);
      inactivityTimer = undefined;
    };
    const monitorInactivity = () => {
      clearInactivity();
      if (
        inactivityTimeoutMs <= 0 ||
        settled ||
        cancelled ||
        !accepting ||
        inputEnded ||
        proc.exitCode !== null ||
        proc.signalCode !== null ||
        questions.size > 0 ||
        inactivityNotified
      )
        return;
      const generation = inactivityGeneration;
      inactivityTimer = setTimeout(
        () => {
          if (
            generation !== inactivityGeneration ||
            settled ||
            cancelled ||
            !accepting ||
            inputEnded ||
            proc.exitCode !== null ||
            proc.signalCode !== null ||
            questions.size > 0 ||
            inactivityNotified
          )
            return;
          const detectedAt = Date.now();
          if (detectedAt < inactivityDeadline) {
            monitorInactivity();
            return;
          }
          inactivityNotified = true;
          try {
            options.onInactivity?.({ lastActivityAt, detectedAt, inactivityTimeoutMs });
          } catch (err) {
            console.error("subagents: inactivity callback failed", err);
          }
        },
        Math.max(0, inactivityDeadline - Date.now()),
      );
    };
    const recordActivity = () => {
      lastActivityAt = Date.now();
      inactivityDeadline = lastActivityAt + inactivityTimeoutMs;
      inactivityNotified = false;
      monitorInactivity();
    };
    const cleanup = () => {
      rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    };
    const startShutdownWatchdog = () => {
      if (shutdownTimer || settled) return;
      shutdownTimer = setTimeout(() => {
        completionWatchdogFired = true;
        killProcess(proc, options.killDelayMs);
      }, options.shutdownGraceMs ?? SHUTDOWN_GRACE_MS);
    };
    const rejectCommands = (error: Error) => {
      for (const command of commands.values()) command.reject(error);
      commands.clear();
    };
    const clearModelCheck = () => {
      clearTimeout(modelCheckTimer);
      modelCheckTimer = undefined;
    };
    const endInput = () => {
      if (inputEnded) return;
      inputEnded = true;
      accepting = false;
      clearModelCheck();
      clearInactivity();
      try {
        stdin.end();
      } catch {
        /* child already closed */
      }
      startShutdownWatchdog();
    };
    const finishSettling = () => {
      if (!settling || commands.size > 0 || questions.size > 0) return;
      endInput();
    };
    const writePayload = (payload: Record<string, unknown>): Promise<void> => {
      if (!accepting || settled || cancelled) {
        return Promise.reject(new Error("Subagent is no longer accepting messages"));
      }
      return new Promise<void>((resolveWrite, rejectWrite) => {
        try {
          stdin.write(`${JSON.stringify(payload)}\n`, (error) => {
            if (error) rejectWrite(error);
            else resolveWrite();
          });
        } catch (err) {
          rejectWrite(err instanceof Error ? err : new Error(String(err)));
        }
      });
    };
    const sendCommand = (
      message: string,
      continuation: boolean,
      streamingBehavior?: SubagentDelivery,
    ): Promise<void> => {
      if (!accepting || settled || cancelled) {
        return Promise.reject(new Error("Subagent is no longer accepting messages"));
      }
      const id = `subagent-${nextCommandId++}`;
      return new Promise<void>((resolveCommand, rejectCommand) => {
        commands.set(id, { command: "prompt", continuation, resolve: resolveCommand, reject: rejectCommand });
        try {
          stdin.write(
            `${JSON.stringify({ id, type: "prompt", message, ...(streamingBehavior ? { streamingBehavior } : {}) })}\n`,
            (error) => {
              if (!error || !commands.delete(id)) return;
              rejectCommand(error);
              finishSettling();
            },
          );
        } catch (err) {
          commands.delete(id);
          rejectCommand(err instanceof Error ? err : new Error(String(err)));
          finishSettling();
        }
      });
    };

    let lastEmitKey = "";
    // Caller callbacks must never escape into the stream pipeline: an exception
    // here would propagate out of the data/close handler and kill the process.
    const safeUpdate = (update: SubagentUpdate) => {
      try {
        options.onUpdate?.(update);
      } catch (err) {
        console.error("subagents: update callback failed", err);
      }
    };
    const safeQuestion = (question: SubagentQuestion) => {
      try {
        options.onQuestion?.(question);
      } catch (err) {
        console.error("subagents: question callback failed", err);
      }
    };
    const timeline = createTimeline({ onEvent: options.onEvent, onStep: options.onStep });
    const maybeStream = () => {
      const nowMs = Date.now();
      if (nowMs - lastStreamAt < STREAM_INTERVAL_MS) return;
      const last = state.toolCalls[state.toolCalls.length - 1];
      const key = `${state.finalText.length}|${state.streamedText.length}|${state.toolCalls.length}|${last ? toolCallLabel(last.name, last.args) : ""}`;
      if (key === lastEmitKey) return;
      lastEmitKey = key;
      lastStreamAt = nowMs;
      safeUpdate({
        text: state.finalText || state.streamedText || "",
        progress: last ? toolCallLabel(last.name, last.args) : undefined,
        usage: { ...state.usage },
        toolCalls: [...state.toolCalls],
        model: state.model,
        thinkingLevel: options.thinkingLevel,
      });
    };

    const startPrompt = () => {
      sendMessage = (message, deliverAs) => sendCommand(message, true, deliverAs);
      void sendCommand(initialPrompt, false).catch((err) => {
        if (cancelled || settled) return;
        transportError = `Initial RPC prompt failed: ${String(err)}`;
        endInput();
      });
    };
    const failModelCheck = (reason: string) => {
      if (!modelCheckTimer) return;
      transportError = `Cannot verify adaptive model: ${reason}`;
      endInput();
    };
    const handleResponse = (event: Record<string, unknown>): boolean => {
      if (event.type !== "response" || typeof event.id !== "string") return false;
      if (modelCheckTimer && event.id === MODEL_CHECK_ID) {
        const data = event.data as { model?: { provider: string; id: string }; thinkingLevel?: string } | undefined;
        const actual = data?.model?.provider && data.model.id ? formatModel(data.model) : undefined;
        if (event.success !== true || event.command !== "get_state" || !actual || !data?.thinkingLevel) {
          failModelCheck(typeof event.error === "string" ? event.error : "missing child model or thinking level");
        } else if (actual !== model || data.thinkingLevel !== options.thinkingLevel) {
          failModelCheck(`requested ${model}:${options.thinkingLevel}, got ${actual}:${data.thinkingLevel}`);
        } else {
          clearModelCheck();
          startPrompt();
        }
        return true;
      }
      const command = commands.get(event.id);
      if (!command) return true;
      commands.delete(event.id);
      if (event.success === true) {
        command.resolve();
        if (settling && command.continuation) settling = false;
      } else {
        command.reject(new Error(typeof event.error === "string" ? event.error : `${command.command} was rejected`));
      }
      finishSettling();
      return true;
    };
    const handleLine = (line: string) => {
      const event = parseJsonLine(line);
      if ((event && handleResponse(event)) || modelCheckTimer) return;

      if (!settled && accepting) {
        const question = parseParentQuestion(event);
        if (question && !questions.has(question.id)) {
          questions.set(question.id, question);
          clearInactivity();
          safeQuestion(question);
        }
      }

      accumulateEvent(state, event);
      maybeStream();
      if (!event || settled) return;
      switch (event.type) {
        case "turn_start":
          timeline.startAssistant();
          break;
        case "message_start":
        case "message_update": {
          const message = event.message as { role?: unknown } | undefined;
          if (message?.role === "assistant" || (event.type === "message_update" && event.assistantMessageEvent))
            timeline.startAssistant();
          break;
        }
        case "tool_execution_start":
          timeline.toolExecutionStart(event);
          break;
        case "tool_execution_end":
          timeline.toolExecutionEnd(event);
          break;
        case "auto_retry_start":
          timeline.autoRetryStart();
          break;
        case "auto_retry_end":
          timeline.autoRetryEnd();
          break;
        case "message_end":
          timeline.assistantMessageEnd(event.message);
          break;
        case "agent_start":
          timeline.safeEvent({ kind: "state", summary: "started" });
          settling = false;
          break;
        case "agent_settled":
          timeline.safeEvent({ kind: "state", summary: "settled" });
          settling = true;
          finishSettling();
          break;
      }
    };

    const finalize = (code: number | null, signal: NodeJS.Signals | null, processError = false) => {
      if (settled) return;
      // A final unterminated line may contain output, but must never start a prompt on a closed pipe.
      if (modelCheckTimer) {
        transportError = "Child exited before confirming the adaptive model and thinking level";
        clearModelCheck();
      } else if (pending.trim()) handleLine(pending);
      settled = true;
      accepting = false;
      removeAbortListener();
      clearInactivity();
      if (shutdownTimer) clearTimeout(shutdownTimer);
      rejectCommands(new Error("Subagent process closed"));
      questions.clear();
      const text = state.finalText || state.streamedText || state.finalThinking || extractFinalText(stdout);
      cleanup();
      safeUpdate({
        text,
        usage: { ...state.usage },
        toolCalls: [...state.toolCalls],
        model: state.model,
        thinkingLevel: options.thinkingLevel,
      });
      const failedTransport = processError || transportError !== undefined;
      const appendStderr = (message: string) => {
        stderr += `${stderr && !stderr.endsWith("\n") ? "\n" : ""}${message}`;
      };
      if (!text && stdout.length > 0 && !failedTransport) {
        const lines = stdout.split("\n").filter((line) => line.trim().length > 0);
        const rawSnippet =
          stdout.length > MAX_FALLBACK_SNIPPET_CHARS
            ? `...(truncated)\n${stdout.slice(-MAX_FALLBACK_SNIPPET_CHARS)}`
            : lines.join("\n");
        const snippet = rawSnippet
          .split("\n")
          .filter((line) => line.trim().length > 0)
          .map((line) => `  ${line}`)
          .join("\n");
        appendStderr(`[subagents] No text extracted from ${lines.length} JSONL lines. Last lines:\n${snippet}`);
      }
      if (transportError) appendStderr(`[subagents] ${transportError}`);
      if (cancelled) {
        appendStderr(`Cancelled (${cancellationReason ?? "manual"}).`);
      } else if (!completionWatchdogFired && !failedTransport && signal) {
        appendStderr(`[subagents] Killed by ${signal}`);
      } else if (!completionWatchdogFired && !failedTransport && code != null && code >= SIGNAL_EXIT_CODE_BASE) {
        appendStderr(`[subagents] Killed by signal ${code - SIGNAL_EXIT_CODE_BASE}`);
      }
      resolve({
        agent: agent.name,
        task,
        title,
        text,
        exitCode: cancelled
          ? CANCELLED_EXIT_CODE
          : failedTransport
            ? 1
            : completionWatchdogFired
              ? 0
              : signal || (code != null && code >= SIGNAL_EXIT_CODE_BASE)
                ? 1
                : (code ?? 0),
        error: failedTransport ? stderr || "failed to run subagent RPC transport" : stderr,
        cancelled,
        cancellationReason,
        usage: { ...state.usage },
        toolCalls: state.toolCalls,
        model: state.model,
        thinkingLevel: options.thinkingLevel,
      });
    };

    proc.stdout?.on("data", (data) => {
      if (data.length > 0) recordActivity();
      // Only the close-time fallback is capped. Keep get_state (including provider headers) out of diagnostics.
      const text = stdoutDecoder.write(data);
      if (!options.verifyModelAndEffort || (!modelCheckTimer && accepting)) stdout += text;
      if (stdout.length > MAX_CHILD_OUTPUT) {
        // Slice to the last line boundary before the cap so the tail never
        // starts mid-line (a cut JSONL event would fail to parse).
        const excess = stdout.length - MAX_CHILD_OUTPUT;
        const nl = stdout.indexOf("\n", excess);
        stdout = stdout.slice(nl === -1 ? excess : nl + 1);
      }
      pending += text;
      // An unterminated line (e.g. an agent echoing a huge file) can outgrow
      // the stdout cap; keep the tail so memory stays bounded.
      if (pending.length > MAX_CHILD_OUTPUT) {
        const excess = pending.length - MAX_CHILD_OUTPUT;
        const nl = pending.indexOf("\n", excess);
        pending = pending.slice(nl === -1 ? excess : nl + 1);
      }
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) handleLine(line);
    });
    proc.stderr?.on("data", (data) => {
      if (data.length > 0) recordActivity();
      stderr += stderrDecoder.write(data);
      if (stderr.length > MAX_CHILD_ERROR) stderr = stderr.slice(-MAX_CHILD_ERROR);
    });

    cancelJob = (reason) => {
      if (settled || cancelled) return;
      cancelled = true;
      accepting = false;
      clearModelCheck();
      clearInactivity();
      cancellationReason = reason;
      rejectCommands(new Error(`Subagent cancelled (${reason})`));
      questions.clear();
      killProcess(proc, options.killDelayMs);
    };
    replyToQuestion = async (questionId, answer) => {
      if (!questions.has(questionId)) throw new Error(`Unknown or answered subagent question: ${questionId}`);
      if (answeringQuestions.has(questionId))
        throw new Error(`Subagent question is already being answered: ${questionId}`);
      answeringQuestions.add(questionId);
      try {
        await writePayload({ type: "extension_ui_response", id: questionId, value: answer });
        questions.delete(questionId);
        if (questions.size === 0) {
          inactivityDeadline = Date.now() + inactivityTimeoutMs;
          inactivityNotified = false;
          monitorInactivity();
        }
        finishSettling();
      } finally {
        answeringQuestions.delete(questionId);
      }
    };

    const onAbort = () => cancelJob("parent-abort");
    const removeAbortListener = () => options.signal?.removeEventListener("abort", onAbort);

    monitorInactivity();
    if (options.signal) {
      if (options.signal.aborted) cancelJob("parent-abort");
      else options.signal.addEventListener("abort", onAbort, { once: true });
    }

    proc.on("close", (code, signal) => finalize(code, signal));
    proc.on("error", () => finalize(null, null, true));

    if (cancelled) return;
    if (options.verifyModelAndEffort) {
      modelCheckTimer = setTimeout(() => failModelCheck("get_state timed out"), MODEL_CHECK_TIMEOUT_MS);
      void writePayload({ id: MODEL_CHECK_ID, type: "get_state" }).catch((err) => failModelCheck(String(err)));
    } else {
      startPrompt();
    }
  });

  return { proc, result, cancel: cancelJob, send: sendMessage, reply: replyToQuestion };
}

export async function runWithConcurrencyLimit<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results: R[] = new Array(items.length);
  let next = 0;

  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      const item = items[index];
      if (item === undefined) throw new Error("runWithConcurrencyLimit: item index out of bounds");
      results[index] = await fn(item, index);
    }
  });

  await Promise.all(workers);
  return results;
}
