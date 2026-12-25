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
  cursorScheduleInstruction,
  cursorScheduleRef,
  listCursorContextTools,
} from "./cursor-context";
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
      steer: true,
      continue: true,
      cancel: true,
      mcp: true,
      client_tools: true,
      local_workspace: true,
      wait: true,
      output_proven: false,
    };
  },

  async contextSelfServe(ctx: ExecutorContext) {
    return Boolean(ctx.writeWorkFiles) && (await ctx.sysoutSupportsMcp?.()) === true;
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
    const prepared = await prepareLocalAgentStart(input, ctx, { local: true });
    const access = input.conversation?.access;
    const tools = prepared.self_serve && access
      ? await listCursorContextTools(access)
      : { names: [], schedule: false, client: false };
    const occurrence = input.mode === "unattended";
    const prompt = [
      input.task_instruction,
      prepared.self_serve ? cursorScheduleInstruction({
        tools,
        occurrence,
        timezone: typeof input.recipe.executor_config?.timezone === "string"
          ? input.recipe.executor_config.timezone
          : undefined,
        schedule_ref: cursorScheduleRef(input.recipe.executor_config as Record<string, unknown> | undefined),
      }) : "",
      prepared.self_serve ? cursorClientToolInstruction({ tools }) : "",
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
    const thread = await ctx.spawnSysout({
      ...prepared.spawn,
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
      await ctx.writeStdin(parseConversationThread(sysoutId), followUp);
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
    const handle = handleFromWait(waitFromAbsentee({ prompts, transcript }), {
      external_run_id: sysoutId,
      sysout_id: sysoutId,
    });
    return prompts.length === 0 ? { ...handle, prompts: undefined } : handle;
  },
};

async function cursorCancelApiKey(ctx: ExecutorContext): Promise<string> {
  if (ctx.installation_id) {
    const stored = await readCursorApiKey(ctx.installation_id);
    if (stored) return stored;
  }
  const fromEnv = ctx.env[CURSOR_API_KEY_ENV]?.trim();
  if (fromEnv) return fromEnv;
  throw new Error("Cursor API key is missing. Paste it when installing, or set CURSOR_API_KEY.");
}
