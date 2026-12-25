import { randomUUID } from "node:crypto";
import { CursorApiError, type CursorAgentSummary, type CursorConversation } from "./cursor-api-client";
import {
  rememberCursorAgentCwd,
  resolveCursorAgentCwd,
} from "./cursor-local-cwd";
import { cursorMessageId } from "./cursor-ids";
import {
  dequeueCursorPendingSend,
  enqueueCursorPendingSend,
  prependCursorPendingSend,
} from "./cursor-pending-sends";
import { ensureCursorSdkPlatformBinaries } from "./cursor-sdk-binaries";
import {
  clearCursorAgentError,
  readCursorAgentError,
  readCursorAgentMcp,
  rememberCursorAgentError,
  rememberCursorAgentMcp,
} from "./cursor-agent-state";

export const DEFAULT_CURSOR_MODEL = "composer-2.5";

/**
 * Families currently listed in Cursor settings. `value` is the id
 * `Agent.create({ model: { id } })` accepts; Cursor applies the default effort.
 */
export const CURSOR_MODEL_OPTIONS = [
  { value: "grok-4.7", label: "Grok 4.7" },
  { value: "grok-4.6", label: "Grok 4.6" },
  { value: "composer-2.5", label: "Composer 2.5" },
  { value: "claude-opus-5-5", label: "Claude Opus 5.5" },
  { value: "gemini-4-neon", label: "Gemini 4 Neon" },
  { value: "gpt-6.2-sol", label: "GPT-6.2 Sol" },
  { value: "gpt-5.6-sol", label: "GPT-5.6 Sol" },
  { value: "claude-fable-5-2", label: "Claude Fable 5.2" },
  { value: "gpt-6.3-astra", label: "GPT-6.3 Astra" },
  { value: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
  { value: "muse-wonder-1.0", label: "Muse Wonder" },
] as const;

export interface CursorLocalCreateInput {
  apiKey: string;
  cwd: string;
  text: string;
  model?: string;
  /** HTTP MCP servers for this agent; resupplied when it is resumed. */
  mcpServers?: Record<string, { url: string; headers?: Record<string, string> }>;
}

export interface CursorLocalSendInput {
  apiKey: string;
  agentId: string;
  text: string;
  cwd?: string;
  model?: string;
}

export interface CursorLocalCancelInput {
  apiKey?: string;
  agentId: string;
  cwd?: string;
}

export interface CursorLocalClient {
  create(input: CursorLocalCreateInput): Promise<{ agentId: string; runId?: string }>;
  send(input: CursorLocalSendInput): Promise<{ id: string }>;
  getAgent(input: { apiKey: string; agentId: string; cwd?: string }): Promise<CursorAgentSummary>;
  getConversation(input: {
    apiKey: string;
    agentId: string;
    cwd?: string;
  }): Promise<CursorConversation>;
  flushPending?(input: { apiKey: string; agentId: string; cwd?: string }): Promise<void>;
  cancel?(input: CursorLocalCancelInput): Promise<void>;
}

let injected: CursorLocalClient | undefined;
let sdkModuleOverride: SdkModule | undefined;
const liveAgents = new Map<string, { agent: Record<string, unknown>; cwd: string; createdAt: string }>();
const liveRuns = new Map<string, LiveRun>();
const agentMcpServers = new Map<string, NonNullable<CursorLocalCreateInput["mcpServers"]>>();
const agentLocks = new Map<string, Promise<void>>();

export function setCursorLocalClientForTests(client?: CursorLocalClient): void {
  injected = client;
}

export function setCursorSdkModuleForTests(sdk?: SdkModule): void {
  sdkModuleOverride = sdk;
}

export function resetCursorLocalClientStateForTests(): void {
  liveAgents.clear();
  liveRuns.clear();
  agentMcpServers.clear();
  agentLocks.clear();
}

export function cursorLocalClient(): CursorLocalClient {
  return injected ?? sdkCursorLocalClient;
}

export function isCloudAgentId(agentId: string): boolean {
  return agentId.startsWith("bc-") || agentId.startsWith("bc_");
}

const sdkCursorLocalClient: CursorLocalClient = {
  async create(input) {
    const agent = await retainAgent(
      await openLocalAgent({
        apiKey: input.apiKey,
        cwd: input.cwd,
        model: input.model,
        mcpServers: input.mcpServers,
      }),
      input.cwd,
    );
    const agentId = agentIdOf(agent);
    if (input.mcpServers && Object.keys(input.mcpServers).length) {
      agentMcpServers.set(agentId, input.mcpServers);
      rememberCursorAgentMcp(agentId, input.mcpServers);
    }
    const run = await withCursorAgentLock(agentId, () =>
      sendPrompt(agent, input.text, input.model, agentId, {
        apiKey: input.apiKey,
        cwd: input.cwd,
      }),
    );
    return {
      agentId,
      runId: idOf(run),
    };
  },

  async send(input) {
    return withCursorAgentLock(input.agentId, async () => {
      const live = liveRuns.get(input.agentId);
      if (isBusyStatus(live?.status)) {
        return enqueueFollowUp(input);
      }
      const cwd = resolveCursorAgentCwd(input.agentId, input.cwd);
      const info = await inspectAgent(input.agentId, cwd);
      if (isBusyStatus(info.status)) {
        return enqueueFollowUp(input);
      }
      try {
        const agent = await agentFor(input.agentId, input.apiKey, input.cwd, input.model);
        const run = await sendPrompt(agent, input.text, input.model, input.agentId, {
          apiKey: input.apiKey,
          cwd: input.cwd ?? cwd,
        });
        return { id: idOf(run) ?? randomUUID() };
      } catch (error) {
        if (isAgentBusy(error)) {
          return enqueueFollowUp(input);
        }
        throw error;
      }
    });
  },

  async getAgent(input) {
    return withCursorAgentLock(input.agentId, async () => {
      const live = liveRuns.get(input.agentId);
      const cached = liveAgents.get(input.agentId);
      const cwd = resolveCursorAgentCwd(input.agentId, input.cwd ?? cached?.cwd);
      const info = await inspectAgent(input.agentId, cwd);
      if (info.cwd) {
        rememberCursorAgentCwd(input.agentId, info.cwd);
      }
      const now = new Date().toISOString();
      const status = liveStatus(live) ?? info.status;
      return {
        id: input.agentId,
        name: info.name,
        status,
        latestRunId: live?.id ?? info.latestRunId,
        createdAt: info.createdAt ?? cached?.createdAt ?? now,
        updatedAt: live?.status === "ACTIVE" ? now : info.updatedAt ?? cached?.createdAt ?? now,
        ...(status === "ERROR" && (live?.errorText || info.error || readCursorAgentError(input.agentId))
          ? { error: live?.errorText || info.error || readCursorAgentError(input.agentId) }
          : {}),
      };
    });
  },

  async flushPending(input) {
    return withCursorAgentLock(input.agentId, async () => {
      const live = liveRuns.get(input.agentId);
      const cached = liveAgents.get(input.agentId);
      const cwd = resolveCursorAgentCwd(input.agentId, input.cwd ?? cached?.cwd);
      const info = await inspectAgent(input.agentId, cwd);
      const status = liveStatus(live) ?? info.status;
      if (isBusyStatus(status)) {
        return;
      }
      try {
        await flushOnePendingUnlocked(input.agentId, {
          apiKey: input.apiKey,
          cwd: input.cwd ?? cached?.cwd ?? info.cwd,
        });
      } catch {
        // Next IDLE observation retries; this path must not fail poll.
      }
    });
  },

  async getConversation(input) {
    return withCursorAgentLock(input.agentId, async () => {
      const live = liveRuns.get(input.agentId);
      const cwd = resolveCursorAgentCwd(input.agentId, input.cwd ?? liveAgents.get(input.agentId)?.cwd);
      const raw = await listAgentMessages(input.agentId, cwd);
      return {
        id: input.agentId,
        messages: withLiveAssistant(
          mapCursorSdkMessages(raw, input.agentId),
          live?.status === "ACTIVE" || live?.status === "ERROR" ? undefined : live,
        ),
      };
    });
  },

  async cancel(input) {
    return withCursorAgentLock(input.agentId, async () => {
      const live = liveRuns.get(input.agentId);
      const handle = live?.run;
      if (handle && typeof asObject(handle).cancel === "function") {
        await (asObject(handle).cancel as () => Promise<void>).call(handle);
      } else {
        const { Agent } = await loadSdk();
        const cwd = resolveCursorAgentCwd(input.agentId, input.cwd ?? liveAgents.get(input.agentId)?.cwd);
        const runId = live?.id ?? await latestLocalRunId(input.agentId, cwd);
        if (!runId || typeof Agent.cancelRun !== "function") {
          throw new CursorApiError("Cursor run cannot be cancelled", 501, "send_failed");
        }
        await Agent.cancelRun(runId, {
          runtime: "local",
          ...(cwd ? { cwd } : {}),
        });
      }
      if (live) {
        live.status = "ERROR";
        if (!live.errorText) {
          live.errorText = "cancelled";
        }
      }
      rememberCursorAgentError(input.agentId, live?.errorText ?? "cancelled");
    });
  },
};

export function cursorModelSelection(model?: string): { id: string } {
  return { id: model?.trim() || DEFAULT_CURSOR_MODEL };
}

async function openLocalAgent(input: {
  apiKey: string;
  cwd: string;
  model?: string;
  mcpServers?: CursorLocalCreateInput["mcpServers"];
}): Promise<Record<string, unknown>> {
  const { Agent } = await loadSdk();
  return asObject(
    await Agent.create({
      apiKey: input.apiKey,
      model: cursorModelSelection(input.model),
      local: { cwd: input.cwd },
      ...sdkMcpServers(input.mcpServers),
    }),
  );
}

function sdkMcpServers(servers: CursorLocalCreateInput["mcpServers"]) {
  if (!servers || !Object.keys(servers).length) return {};
  return {
    mcpServers: Object.fromEntries(
      Object.entries(servers).map(([name, server]) => [
        name,
        { type: "http", url: server.url, ...(server.headers ? { headers: server.headers } : {}) },
      ]),
    ),
  };
}

async function resumeLocalAgent(
  agentId: string,
  apiKey: string,
  cwd: string,
  model?: string,
): Promise<Record<string, unknown>> {
  const { Agent } = await loadSdk();
  return asObject(
    await Agent.resume(agentId, {
      apiKey,
      model: cursorModelSelection(model),
      local: { cwd },
      ...sdkMcpServers(mcpServersFor(agentId)),
    }),
  );
}

async function inspectAgent(
  agentId: string,
  cwd: string,
): Promise<{
  name?: string;
  status: string;
  cwd?: string;
  createdAt?: string;
  updatedAt?: string;
  latestRunId?: string;
  error?: string;
}> {
  const listed = await inspectLocalRuns(agentId, cwd);
  const { Agent } = await loadSdk();
  if (typeof Agent.get !== "function") {
    return listed ?? { status: "IDLE" };
  }
  try {
    const info = asObject(await Agent.get(agentId, { cwd }));
    if (stringOf(info.cwd)) {
      rememberCursorAgentCwd(agentId, String(info.cwd));
    }
    return {
      name: stringOf(info.name),
      status: listed?.status ?? inspectStatus(info),
      cwd: stringOf(info.cwd),
      createdAt: stampFromEpoch(info.createdAt) ?? stringOf(info.createdAt),
      updatedAt: stampFromEpoch(info.lastModified) ?? stringOf(info.updatedAt),
      latestRunId:
        listed?.latestRunId
        ?? stringOf(info.latestRunId)
        ?? stringOf(info.latest_run_id)
        ?? stringOf(info.runId),
      error: listed?.error,
    };
  } catch {
    return listed ?? { status: "IDLE" };
  }
}

async function inspectLocalRuns(
  agentId: string,
  cwd: string,
): Promise<{
  status: string;
  latestRunId?: string;
  error?: string;
} | undefined> {
  const latest = await latestLocalRun(agentId, cwd);
  if (!latest) return undefined;
  const status = inspectStatus(latest);
  const error = stringOf(asObject(latest.error).message) ?? stringOf(latest.error);
  if (error) rememberCursorAgentError(agentId, error);
  return {
    status,
    latestRunId: stringOf(latest.id) ?? stringOf(latest.runId),
    ...(error ? { error } : {}),
  };
}

async function latestLocalRunId(agentId: string, cwd: string): Promise<string | undefined> {
  const latest = await latestLocalRun(agentId, cwd);
  return latest ? stringOf(latest.id) ?? stringOf(latest.runId) : undefined;
}

async function latestLocalRun(
  agentId: string,
  cwd: string,
): Promise<Record<string, unknown> | undefined> {
  const { Agent } = await loadSdk();
  if (typeof Agent.listRuns !== "function") return undefined;
  try {
    const listed = await Agent.listRuns(agentId, {
      runtime: "local",
      limit: 50,
      ...(cwd ? { cwd } : {}),
    });
    const items = Array.isArray(listed)
      ? listed
      : Array.isArray(asObject(listed).items)
        ? asObject(listed).items as unknown[]
        : [];
    const runs = items.map((item) => asObject(item));
    return pickLatestRun(runs);
  } catch {
    return undefined;
  }
}

function mcpServersFor(agentId: string): CursorLocalCreateInput["mcpServers"] {
  const live = agentMcpServers.get(agentId);
  if (live) return live;
  const stored = readCursorAgentMcp(agentId);
  if (!stored) return undefined;
  agentMcpServers.set(agentId, stored);
  return stored;
}

export function watchCursorRun(
  agentId: string,
  onNotify: () => void,
): (() => void) | undefined {
  const run = liveRuns.get(agentId)?.run;
  const onDidChangeStatus = asObject(run).onDidChangeStatus;
  if (!run || typeof onDidChangeStatus !== "function") {
    return undefined;
  }
  return onDidChangeStatus.call(run, () => onNotify()) as () => void;
}

async function listAgentMessages(agentId: string, cwd?: string): Promise<unknown> {
  const { Agent } = await loadSdk();
  if (typeof Agent.messages?.list === "function") {
    return Agent.messages.list(agentId, {
      runtime: "local",
      ...(cwd ? { cwd } : {}),
    });
  }
  return [];
}

export type SdkModule = {
  Agent: {
    create(input: unknown): Promise<unknown>;
    resume(id: string, input: unknown): Promise<unknown>;
    get?: (id: string, options?: unknown) => Promise<unknown>;
    listRuns?: (id: string, options?: unknown) => Promise<unknown>;
    cancelRun?: (runId: string, options?: unknown) => Promise<void>;
    messages?: {
      list?: (id: string, options?: unknown) => Promise<unknown>;
    };
  };
  AgentBusyError?: new (...args: unknown[]) => Error;
};

async function loadSdk(): Promise<SdkModule> {
  if (sdkModuleOverride) {
    return sdkModuleOverride;
  }
  ensureCursorSdkPlatformBinaries();
  try {
    return (await import("@cursor/sdk")) as SdkModule;
  } catch {
    throw new CursorApiError(
      "Local Cursor needs @cursor/sdk. From the repo root run pnpm --filter @regenicapi/cursor-connector add @cursor/sdk",
      501,
      "send_failed",
    );
  }
}

function enqueueFollowUp(input: CursorLocalSendInput): { id: string } {
  const id = randomUUID();
  enqueueCursorPendingSend({
    id,
    agentId: input.agentId,
    text: input.text,
    cwd: input.cwd,
    model: input.model,
  });
  return { id };
}

async function flushOnePendingUnlocked(
  agentId: string,
  creds: { apiKey: string; cwd?: string; model?: string },
): Promise<void> {
  if (isBusyStatus(liveRuns.get(agentId)?.status)) {
    return;
  }
  const next = dequeueCursorPendingSend(agentId);
  if (!next) {
    return;
  }
  try {
    const cwd = next.cwd ?? creds.cwd;
    const model = next.model ?? creds.model;
    const agent = await agentFor(agentId, creds.apiKey, cwd, model);
    await sendPrompt(agent, next.text, model, agentId, {
      apiKey: creds.apiKey,
      cwd,
    });
  } catch (error) {
    prependCursorPendingSend(next);
    if (isAgentBusy(error)) {
      return;
    }
    throw error;
  }
}

async function flushAfterPump(state: LiveRun): Promise<void> {
  if (!state.agentId || !state.apiKey || state.status !== "IDLE") {
    return;
  }
  try {
    await withCursorAgentLock(state.agentId, async () => {
      if (liveRuns.get(state.agentId) !== state) {
        return;
      }
      await flushOnePendingUnlocked(state.agentId, {
        apiKey: state.apiKey!,
        cwd: state.cwd,
        model: state.model,
      });
    });
  } catch {
    // Poll will retry; observation must not die with the flush.
  }
}

async function sendPrompt(
  agent: Record<string, unknown>,
  text: string,
  model: string | undefined,
  agentId: string,
  extras?: { apiKey?: string; cwd?: string },
): Promise<unknown> {
  const send = agent.send;
  if (typeof send !== "function") {
    throw new CursorApiError("Local Cursor agent is missing send", 502, "send_failed");
  }
  const state: LiveRun = {
    id: randomUUID(),
    agentId,
    status: "ACTIVE",
    assistantText: "",
    apiKey: extras?.apiKey,
    cwd: extras?.cwd,
    model,
  };
  const previous = liveRuns.get(agentId);
  liveRuns.set(agentId, state);
  try {
    const run = await send.call(agent, text, {
      model: cursorModelSelection(model),
      ...sdkMcpServers(mcpServersFor(agentId)),
    });
    state.id = idOf(run) ?? state.id;
    state.run = run;
    state.finished = pumpRun(run, state);
    clearCursorAgentError(agentId);
    return run;
  } catch (error) {
    if (isAgentBusy(error)) {
      if (previous) liveRuns.set(agentId, previous);
      else liveRuns.delete(agentId);
      throw error;
    }
    state.status = "ERROR";
    state.errorText =
      error instanceof Error ? error.message : "Cursor local run failed";
    rememberCursorAgentError(agentId, state.errorText);
    throw error;
  }
}

function withCursorAgentLock<T>(agentId: string, work: () => Promise<T>): Promise<T> {
  const previous = agentLocks.get(agentId) ?? Promise.resolve();
  const run = previous.then(work, work);
  agentLocks.set(
    agentId,
    run.then(
      () => undefined,
      () => undefined,
    ),
  );
  return run;
}

async function agentFor(
  agentId: string,
  apiKey: string,
  cwd?: string,
  model?: string,
): Promise<Record<string, unknown>> {
  const cached = liveAgents.get(agentId);
  if (cached) {
    return cached.agent;
  }
  const resolved = resolveCursorAgentCwd(agentId, cwd);
  return retainAgent(await resumeLocalAgent(agentId, apiKey, resolved, model), resolved);
}

async function retainAgent(
  agent: Record<string, unknown>,
  cwd: string,
): Promise<Record<string, unknown>> {
  const id = agentIdOf(agent);
  const previous = liveAgents.get(id);
  if (previous && previous.agent !== agent) {
    await closeAgent(previous.agent);
  }
  liveAgents.set(id, {
    agent,
    cwd,
    createdAt:
      previous?.createdAt
      ?? stringOf(agent.createdAt)
      ?? stringOf(agent.created_at)
      ?? new Date().toISOString(),
  });
  rememberCursorAgentCwd(id, cwd);
  return agent;
}

interface LiveRun {
  id: string;
  agentId: string;
  status: "ACTIVE" | "IDLE" | "ERROR";
  assistantText: string;
  errorText?: string;
  run?: unknown;
  finished?: Promise<void>;
  apiKey?: string;
  cwd?: string;
  model?: string;
}

async function pumpRun(run: unknown, state: LiveRun): Promise<void> {
  try {
    // Cookbook drains stream then wait(); start wait in parallel so a stream
    // that only completes after wait() cannot deadlock the poll loop.
    const streamed = consumeStream(run, state);
    const object = asObject(run);
    const wait = object.wait;
    const result = typeof wait === "function" ? await wait.call(run) : undefined;
    await streamed;
    if (result !== undefined) {
      applyRunResult(state, result);
    }
    if (!state.assistantText.trim()) {
      applyConversationFallback(state, await conversationOf(run));
    }
    if (state.status === "ACTIVE") {
      state.status = "IDLE";
    }
    void flushAfterPump(state);
  } catch (error) {
    state.status = "ERROR";
    state.errorText =
      error instanceof Error ? error.message : "Cursor local run failed";
    rememberCursorAgentError(state.agentId, state.errorText);
  }
}

async function consumeStream(run: unknown, state: LiveRun): Promise<void> {
  const stream = asObject(run).stream;
  if (typeof stream !== "function") {
    return;
  }
  try {
    for await (const event of stream.call(run) as AsyncIterable<unknown>) {
      const text = cursorAssistantTextFromEvent(event);
      if (text) {
        state.assistantText = `${state.assistantText}${text}`;
      }
    }
  } catch {
    // wait() below is the terminal result; a dropped stream still needs wait().
  }
}

async function conversationOf(run: unknown): Promise<unknown> {
  const object = asObject(run);
  if (typeof object.supports === "function" && object.supports.call(run, "conversation") === false) {
    return [];
  }
  const conversation = object.conversation;
  if (typeof conversation !== "function") {
    return [];
  }
  try {
    return await conversation.call(run);
  } catch {
    return [];
  }
}

function applyConversationFallback(state: LiveRun, turns: unknown): void {
  const items = Array.isArray(turns) ? turns : [];
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const object = asObject(items[index]);
    const nested = asObject(object.message);
    const type = messageType(object) ?? messageType(nested);
    const text = messageText(object) ?? messageText(nested);
    if (type === "assistant_message" && text) {
      state.assistantText = text;
      return;
    }
  }
}

function applyRunResult(state: LiveRun, result: unknown): void {
  const object = asObject(result);
  const status = stringOf(object.status);
  const finalText = stringOf(object.result);
  if (finalText) {
    state.assistantText = finalText;
  }
  if (status === "error" || status === "cancelled") {
    state.status = "ERROR";
    state.errorText = stringOf(asObject(object.error).message) ?? status;
    rememberCursorAgentError(state.agentId, state.errorText);
    return;
  }
  state.status = "IDLE";
  clearCursorAgentError(state.agentId);
}

export function withLiveAssistant(
  messages: CursorConversation["messages"],
  live?: LiveRun,
): CursorConversation["messages"] {
  const text = live?.assistantText.trim();
  if (!live || live.status === "ACTIVE" || live.status === "ERROR" || !text) {
    return messages;
  }
  if (messages.some((message) => message.type === "assistant_message" && message.text === text)) {
    return messages;
  }
  return [
    ...messages,
    {
      id: cursorMessageId(live.id, "assistant"),
      type: "assistant_message",
      text,
    },
  ];
}

export function cursorAssistantTextFromEvent(event: unknown): string | undefined {
  const object = asObject(event);
  if (stringOf(object.type) !== "assistant") {
    return undefined;
  }
  return messageText(asObject(object.message));
}

async function closeAgent(agent: Record<string, unknown>): Promise<void> {
  const close = agent.close;
  if (typeof close === "function") {
    await close.call(agent);
    return;
  }
  const dispose = agent[Symbol.asyncDispose as unknown as string];
  if (typeof dispose === "function") {
    await dispose.call(agent);
  }
}

export function mapCursorSdkMessages(
  raw: unknown,
  agentId?: string,
): CursorConversation["messages"] {
  const cloned = jsonClone(raw);
  const items = Array.isArray(cloned)
    ? cloned
    : cloned && typeof cloned === "object" && Array.isArray((cloned as { messages?: unknown[] }).messages)
      ? (cloned as { messages: unknown[] }).messages
      : [];
  return items.flatMap((item, index) => {
    const object = asObject(item);
    const owner = stringOf(object.agent_id) ?? stringOf(object.agentId);
    if (agentId && owner && owner !== agentId) {
      return [];
    }
    const nested = asObject(object.message);
    const turn = asObject(nested.agentConversationTurn ?? nested.turn);
    if (turn.userMessage || Array.isArray(turn.steps)) {
      return mapLocalConversationTurn(object, turn, index);
    }
    const text = messageText(object) ?? messageText(nested);
    const type = messageType(object) ?? messageType(nested);
    const id =
      stringOf(object.uuid)
      ?? stringOf(object.id)
      ?? stringOf(nested.id)
      ?? `local-${index}`;
    if (type && text) {
      return [{ id, type, text }];
    }
    const native = stringOf(object.type) ?? stringOf(nested.type) ?? stringOf(object.role);
    if (!native) {
      return [];
    }
    return [{
      id,
      type: native,
      ...(text ? { text } : { text: native }),
      payload: object,
    }];
  });
}

function mapLocalConversationTurn(
  object: Record<string, unknown>,
  turn: Record<string, unknown>,
  index: number,
): CursorConversation["messages"] {
  const base =
    stringOf(object.uuid)
    ?? stringOf(object.id)
    ?? `local-${index}`;
  const mapped: CursorConversation["messages"] = [];
  const user = asObject(turn.userMessage ?? turn.user_message);
  const userText = messageText(user);
  if (userText) {
    mapped.push({
      id: cursorMessageId(base, "user"),
      type: "user_message",
      text: userText,
    });
  }
  const steps = Array.isArray(turn.steps) ? turn.steps : [];
  for (let stepIndex = 0; stepIndex < steps.length; stepIndex += 1) {
    const mappedStep = mapTurnStep(steps[stepIndex], cursorMessageId(base, "step", String(stepIndex)));
    if (mappedStep) {
      mapped.push(mappedStep);
    }
  }
  return mapped;
}

function mapTurnStep(
  step: unknown,
  id: string,
): CursorConversation["messages"][number] | undefined {
  const block = asObject(step);
  const type = stringOf(block.type)
    ?? (block.thinkingMessage || block.thinking ? "thinkingMessage" : undefined)
    ?? (block.toolCall || block.tool_call ? "toolCall" : undefined)
    ?? (block.assistantMessage || block.assistant_message ? "assistantMessage" : undefined);
  if (type === "assistantMessage" || type === "assistant_message" || type === "assistant") {
    const text = messageText(asObject(block.message))
      ?? messageText(block)
      ?? messageText(asObject(block.assistantMessage ?? block.assistant_message));
    if (!text) {
      return { id, type: type ?? "assistantMessage", text: type ?? "assistantMessage", payload: block };
    }
    return { id, type: "assistant_message", text };
  }
  if (!type) {
    return { id, type: "unknown", text: "unknown", payload: block };
  }
  const text = activityText(block, type);
  return { id, type, text, payload: block };
}

function activityText(block: Record<string, unknown>, type: string): string {
  const nested = asObject(block.message ?? block.thinkingMessage ?? block.thinking ?? block.toolCall ?? block.tool_call);
  return messageText(nested)
    ?? messageText(block)
    ?? stringOf(nested.type)
    ?? stringOf(nested.name)
    ?? type;
}

function messageType(object: Record<string, unknown>): string | undefined {
  const type = stringOf(object.type) ?? stringOf(object.role);
  if (type === "user" || type === "user_message") {
    return "user_message";
  }
  if (type === "assistant" || type === "assistant_message") {
    return "assistant_message";
  }
  return undefined;
}

function messageText(object: Record<string, unknown>): string | undefined {
  const direct = stringOf(object.text);
  if (direct) {
    return direct;
  }
  const content = object.content;
  if (typeof content === "string") {
    return content.trim() || undefined;
  }
  if (!Array.isArray(content)) {
    return undefined;
  }
  const parts = content.flatMap((part) => {
    if (typeof part === "string") {
      return [part];
    }
    const block = asObject(part);
    return stringOf(block.text) ? [String(block.text)] : [];
  });
  const joined = parts.join("").trim();
  return joined || undefined;
}

function pickLatestRun(runs: Record<string, unknown>[]): Record<string, unknown> | undefined {
  const active = runs.find((run) => inspectStatus(run) === "ACTIVE");
  if (active) return active;
  return [...runs].sort((left, right) => runStamp(right) - runStamp(left))[0];
}

function runStamp(run: Record<string, unknown>): number {
  const created = run.createdAt;
  if (typeof created === "number" && Number.isFinite(created)) return created;
  const turn = run.turnNumber;
  return typeof turn === "number" && Number.isFinite(turn) ? turn : 0;
}

function inspectStatus(info: Record<string, unknown>): string {
  const status = stringOf(info.status);
  if (status === "running" || status === "RUNNING" || status === "CREATING" || status === "ACTIVE") {
    return "ACTIVE";
  }
  if (status === "error" || status === "ERROR" || status === "cancelled") {
    return "ERROR";
  }
  return "IDLE";
}

function isBusyStatus(status?: string): boolean {
  return status === "ACTIVE" || status === "CREATING";
}

function liveStatus(live?: LiveRun): string | undefined {
  if (!live) {
    return undefined;
  }
  if (live.status === "ACTIVE") {
    return "ACTIVE";
  }
  if (live.status === "ERROR") {
    return "ERROR";
  }
  return undefined;
}

function isAgentBusy(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const name = stringOf((error as { name?: unknown }).name);
  const code = stringOf((error as { code?: unknown }).code);
  const message = error instanceof Error ? error.message : "";
  return (
    name === "AgentBusyError"
    || code === "agent_busy"
    || /agent busy|already has an active run/i.test(message)
  );
}

function stampFromEpoch(value: unknown): string | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  const ms = value < 1e12 ? value * 1000 : value;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function agentIdOf(agent: Record<string, unknown>): string {
  const id = stringOf(agent.agentId) ?? stringOf(agent.agent_id) ?? stringOf(agent.id);
  if (!id) {
    throw new CursorApiError("Local Cursor create did not return an agent id", 502, "send_failed");
  }
  return id;
}

function idOf(value: unknown): string | undefined {
  return stringOf(asObject(value).id) ?? stringOf(asObject(value).runId);
}

function stringOf(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function jsonClone(value: unknown): unknown {
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return value;
  }
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
