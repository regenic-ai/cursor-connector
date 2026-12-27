import {
  handleFromWait,
  parseConversationThread,
  prepareLocalAgentStart,
  waitFromAbsentee,
  type ExecutorContext,
  type ExecutorResumeInput,
  type ExecutorRunHandle,
  type ExecutorStartInput,
  type TaskExecutor,
  type WorkRun,
} from "@regenic/connector-contract";
import { cursorLocaleTables } from "./locales";
import {
  cursorClientToolInstruction,
  cursorContextMcpServers,
  cursorScheduleInstruction,
  cursorScheduleRef,
  listCursorContextTools,
} from "./cursor-context";
import { cursorCanAttachMcp } from "./cursor-agent-driver";
import { cursorLocalClient } from "./cursor-local-client";
import { readCursorApiKey } from "./cursor-credentials";
import { CURSOR_API_KEY_ENV } from "./cursor-api-client";

export function composeCursorStdin(input: {
  prompt?: string;
  evidence_text: string;
}): string {
  const prompt = input.prompt?.trim() ?? "";
  if (!prompt) {
    return input.evidence_text;
  }
  return input.evidence_text.trim()
    ? [prompt, "", "WORK", input.evidence_text].join("\n")
    : prompt;
}

export const cursorTaskExecutor: TaskExecutor = {
  executor_type: "cursor",

  capabilities() {
    return {
      start: true,
      resume: true,
      status: true,
      // Local SDK send starts another turn. Let the common scheduler queue
      // it instead of racing an outstanding client-tool response.
      steer: false,
      continue: true,
      cancel: true,
      mcp: cursorCanAttachMcp(),
      client_tools: cursorCanAttachMcp(),
      local_workspace: true,
      wait: true,
      output_proven: false,
    };
  },

  async contextSelfServe(ctx: ExecutorContext) {
    return (await ctx.sysoutSupportsMcp?.()) === true;
  },

  locales() {
    return cursorLocaleTables;
  },

  catalog() {
    return {
      executor_type: "cursor",
      label: "executor.label",
      description: "executor.description",
      source: "cursor",
      attach: "absentee",
      agent: true,
      fields: [],
    };
  },

  async start(input: ExecutorStartInput, ctx: ExecutorContext) {
    const access = input.conversation?.access;
    const mcpReady = (await ctx.sysoutSupportsMcp?.().catch(() => false)) === true;
    const selfServe = Boolean(access?.agent_key && input.conversation?.task && mcpReady);
    const tools = selfServe && access
      ? await listCursorContextTools(access)
      : { names: [], schedule: false, client: false };
    const prepared = await prepareLocalAgentStart(input, ctx, {
      local: true,
      self_serve: selfServe,
      ...(selfServe && access?.run_id ? { self_serve_fields: { run_id: access.run_id } } : {}),
    });
    const occurrence = input.mode === "unattended";
    const prompt = [
      input.task_instruction,
      selfServe ? cursorScheduleInstruction({
        tools,
        run_id: access?.run_id,
        occurrence,
        timezone: typeof input.recipe.executor_config?.timezone === "string"
          ? input.recipe.executor_config.timezone
          : undefined,
        schedule_ref: cursorScheduleRef(input.recipe.executor_config as Record<string, unknown> | undefined),
      }) : "",
      selfServe ? cursorClientToolInstruction({ tools, run_id: access?.run_id }) : "",
    ].filter(Boolean).join("\n\n");
    const stdin = composeCursorStdin({
      prompt,
      evidence_text: prepared.evidence_text,
    });
    const prior = input.continue_thread_id?.trim();
    if (prior) {
      await ctx.writeStdin(parseConversationThread(prior), stdin);
      return {
        external_run_id: prior,
        agent_thread_id: prior,
        status: "running" as const,
      };
    }
    const withTask = (await ctx.sysoutCreateWithTask?.()) === true;
    const mcp = selfServe && access ? cursorContextMcpServers(access) : undefined;
    const thread = await ctx.spawnSysout({
      ...prepared.spawn,
      ...(mcp ? { mcp_servers: mcp } : {}),
      ...(withTask ? { text: stdin } : {}),
    });
    const sysoutId = `${thread.source}:${thread.target}`;
    if (!withTask) {
      await ctx.writeStdin(thread, stdin);
    }
    return {
      external_run_id: sysoutId,
      agent_thread_id: sysoutId,
      status: "running" as const,
    };
  },

  async resume(input: ExecutorResumeInput, ctx: ExecutorContext) {
    const followUp = input.input?.trim();
    if (followUp) {
      const sysoutId = input.run.agent_thread_id ?? input.run.external_run_id;
      if (!sysoutId) {
        throw new Error("Cursor executor cannot take more input");
      }
      const requestId = promptRequestIdOf(input.run.checkpoint);
      await ctx.writeStdin(
        parseConversationThread(sysoutId),
        followUp,
        requestId ? { idempotency_key: requestId } : undefined,
      );
    }
    if (input.answer) {
      const sysoutId = input.run.agent_thread_id ?? input.run.external_run_id;
      if (!sysoutId || !ctx.answerPrompt) {
        throw new Error("Cursor executor cannot answer this prompt");
      }
      const accepted = await ctx.answerPrompt(
        parseConversationThread(sysoutId),
        input.answer,
      );
      if (!accepted.accepted) {
        throw new Error("Cursor rejected the prompt answer");
      }
    }
    const run = input.answer
      ? { ...input.run, prompts: input.run.prompts?.filter((prompt) => prompt.prompt_id !== input.answer?.prompt_id) }
      : input.run;
    const handle = await this.status(run, ctx);
    return input.answer && handle.prompts === undefined
      ? { ...handle, prompts: run.prompts ?? [] }
      : handle;
  },

  async cancel(run: WorkRun, ctx: ExecutorContext): Promise<ExecutorRunHandle> {
    const sysoutId = run.agent_thread_id ?? run.external_run_id;
    if (!sysoutId) {
      throw new Error("Cursor executor cannot cancel a run without a session");
    }
    const thread = parseConversationThread(sysoutId);
    const cancel = cursorLocalClient().cancel;
    if (!cancel) {
      throw new Error("Cursor executor cannot cancel this session");
    }
    await cancel({
      requestId: promptRequestIdOf(run.checkpoint),
      apiKey: await cursorCancelApiKey(ctx),
      agentId: thread.target,
    });
    return {
      external_run_id: sysoutId,
      agent_thread_id: sysoutId,
      status: "cancelled",
      request_closed: true,
      result: { summary: "cancelled", kind: "error", reason: "cancelled" },
      prompts: [],
      transcript: {
        kind: "system",
        text: "",
        turn: { state: "ended", ok: false, reason: "cancelled" },
      },
    };
  },

  async status(run: WorkRun, ctx: ExecutorContext): Promise<ExecutorRunHandle> {
    const sysoutId = run.agent_thread_id ?? run.external_run_id;
    if (!sysoutId) {
      throw new Error("Cursor executor requires a known execution identity");
    }
    let thread;
    try {
      thread = parseConversationThread(sysoutId);
    } catch {
      return {
        external_run_id: sysoutId,
        agent_thread_id: sysoutId,
        status: "failed",
      };
    }
    const prompts = await ctx.listPrompts(thread);
    const transcript = await ctx.readTranscript(sysoutId);
    const agent = await cursorLocalClient().getAgent({
      apiKey: await cursorCancelApiKey(ctx),
      agentId: thread.target,
    }).catch(() => undefined);
    const progress = agent ? cursorProgress(agent) : undefined;
    const request = promptRequestIdOf(run.checkpoint);
    if (agent?.status === "ERROR" && transcript?.turn?.state !== "ended" && !request) {
      const reason = agent.error?.trim() || "error";
      return withProgress({
        external_run_id: sysoutId,
        agent_thread_id: sysoutId,
        status: "failed",
        request_closed: true,
        result: { summary: reason, kind: "error", reason },
        transcript: {
          kind: "system",
          text: reason,
          turn: { state: "ended", ok: false, reason },
        },
        ...(prompts.length ? { prompts } : {}),
      }, progress);
    }
    const observed = handleFromWait(waitFromAbsentee({ prompts, transcript }), {
      external_run_id: sysoutId,
      sysout_id: sysoutId,
    });
    const handle = prompts.length === 0 ? { ...observed, prompts: undefined } : observed;
    if (!request || handle.status === "waiting_human") {
      return withProgress(handle, progress);
    }
    const close = await readCursorRequestClose(thread.target, request, ctx).catch(() => undefined);
    if (close?.status === "completed" && "summary" in close && close.summary !== "QUIET") {
      return withProgress({
        external_run_id: sysoutId,
        agent_thread_id: sysoutId,
        status: "completed",
        output_proven: true,
        result: { summary: close.summary, kind: "message" },
        prompts: [],
        transcript: { kind: "assistant", text: close.summary },
      }, progress);
    }
    if (close) return withProgress(closedHandle(sysoutId, close), progress);
    if (agent?.status === "ERROR" && transcript?.turn?.state !== "ended") {
      const reason = agent.error?.trim() || "error";
      return withProgress(closedHandle(sysoutId, { status: "failed", reason }), progress);
    }
    return withProgress(handle, progress);
  },
};

type CursorTurnClose =
  | { status: "completed"; summary: string }
  | { status: "completed"; quiet: true }
  | { status: "completed"; empty: true }
  | { status: "failed"; reason: string }
  | { status: "cancelled"; reason: string };

function promptRequestIdOf(checkpoint: WorkRun["checkpoint"]): string | undefined {
  const value = checkpoint?.prompt_request_id;
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

async function readCursorRequestClose(
  agentId: string,
  requestId: string,
  ctx: ExecutorContext,
): Promise<CursorTurnClose | undefined> {
  const read = cursorLocalClient().readRequestRun;
  if (!read) return undefined;
  const native = await read({
    apiKey: await cursorCancelApiKey(ctx),
    agentId,
    requestId,
  });
  if (!native || native.state === "queued" || native.state === "running") {
    return undefined;
  }
  if (native.state === "cancelled") {
    return { status: "cancelled", reason: native.error ?? "cancelled" };
  }
  if (native.state === "error") {
    return { status: "failed", reason: native.error ?? "error" };
  }
  const summary = native.result?.trim() ?? "";
  if (summary === "QUIET") return { status: "completed", quiet: true };
  if (summary) return { status: "completed", summary };
  return { status: "completed", empty: true };
}

function closedHandle(sysoutId: string, close: CursorTurnClose): ExecutorRunHandle {
  const result = closeResult(close);
  return {
    external_run_id: sysoutId,
    agent_thread_id: sysoutId,
    status: close.status,
    request_closed: true,
    result,
    prompts: [],
    transcript: {
      kind: "system",
      text: result.summary || undefined,
      turn: {
        state: "ended",
        ok: close.status === "completed",
        reason: "reason" in close ? close.reason : result.kind,
      },
    },
  };
}

function closeResult(close: CursorTurnClose): NonNullable<ExecutorRunHandle["result"]> {
  if (close.status === "completed" && "quiet" in close) return { summary: "QUIET", kind: "quiet" };
  if (close.status === "completed" && "empty" in close) return { summary: "", kind: "empty" };
  if (close.status === "failed" || close.status === "cancelled") {
    return { summary: close.reason, kind: "error", reason: close.reason };
  }
  return { summary: "summary" in close ? close.summary : "", kind: "message" };
}

function cursorProgress(agent: {
  lastProgressAt?: string;
  updatedAt?: string;
  currentTool?: string;
  toolStartedAt?: string;
  ownerAlive?: boolean;
}) {
  const last = agent.lastProgressAt ?? agent.updatedAt;
  if (!last && !agent.currentTool && agent.ownerAlive !== false) return undefined;
  return {
    ...(last ? { last_progress_at: last } : {}),
    ...(agent.currentTool ? { current_tool: agent.currentTool } : {}),
    ...(agent.toolStartedAt ? { tool_started_at: agent.toolStartedAt } : {}),
    ...(agent.ownerAlive === false ? { owner_alive: false } : {}),
  };
}

function withProgress(
  handle: ExecutorRunHandle,
  progress: ExecutorRunHandle["progress"],
): ExecutorRunHandle {
  return progress ? { ...handle, progress } : handle;
}

async function cursorCancelApiKey(ctx: ExecutorContext): Promise<string> {
  if (ctx.installation_id) {
    const stored = await readCursorApiKey(ctx.installation_id);
    if (stored) return stored;
  }
  return ctx.env[CURSOR_API_KEY_ENV]?.trim() ?? "";
}
