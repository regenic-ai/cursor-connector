import { WORK_CONTEXT_MCP_SERVER } from "@regenic/connector-contract";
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
  listCursorPendingSends,
  prependCursorPendingSend,
  removeCursorPendingRequest,
  takeCursorPendingSend,
} from "./cursor-pending-sends";
import {
  abandonCursorRequestSend,
  bindCursorRequestRun,
  cursorRequestAwaitingFollowUp,
  latestCursorRequestRunId,
  markCursorRequestAwaitingFollowUp,
  markCursorRequestQueued,
  readCursorRequestBinding,
} from "./cursor-request-runs";
import { isCursorClientToolName } from "./cursor-context";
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
  /** Absent when the session opens empty and the first task is a later send. */
  text?: string;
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
  /** Kernel request id. Local Cursor generates its own requestId, so this is stored beside the run. */
  idempotencyKey?: string;
}

export type CursorRequestRunState = "queued" | "running" | "finished" | "error" | "cancelled";

export interface CursorRequestRun {
  state: CursorRequestRunState;
  runId?: string;
  result?: string;
  error?: string;
}

export interface CursorLocalCancelInput {
  requestId?: string;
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
  readRequestRun?(input: {
    apiKey: string;
    agentId: string;
    requestId: string;
    cwd?: string;
  }): Promise<CursorRequestRun | undefined>;
}

let injected: CursorLocalClient | undefined;
let sdkModuleOverride: SdkModule | undefined;
const liveAgents = new Map<string, { initialSend?: boolean; agent: Record<string, unknown>; cwd: string; createdAt: string }>();
const liveRuns = new Map<string, LiveRun>();
/** Runs this process stopped locally after the SDK cancel did not return. */
const abandonedRuns = new Map<string, { runId?: string; reason: string }>();
const agentMcpServers = new Map<string, NonNullable<CursorLocalCreateInput["mcpServers"]>>();
const agentLocks = new Map<string, Promise<void>>();
const DEFAULT_CURSOR_CANCEL_MS = 5_000;

export function setCursorLocalClientForTests(client?: CursorLocalClient): void {
  injected = client;
}

export function setCursorSdkModuleForTests(sdk?: SdkModule): void {
  sdkModuleOverride = sdk;
}

export function resetCursorLocalClientStateForTests(): void {
  liveAgents.clear();
  liveRuns.clear();
  abandonedRuns.clear();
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
    const text = input.text?.trim();
    if (!text) {
      // Agent.create reserves a turn consumed by the first send on this exact
      // instance. A busy snapshot here describes our own reservation.
      const cached = liveAgents.get(agentId);
      if (cached?.agent === agent) cached.initialSend = true;
      return { agentId };
    }
    const run = await withCursorAgentLock(agentId, () =>
      sendPrompt(agent, text, input.model, agentId, {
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
      const requestId = input.idempotencyKey?.trim();
      if (requestId) {
        const replay = await replayBoundRequest(input, requestId);
        if (replay) return replay;
        markCursorRequestQueued(input.agentId, requestId, input.text);
      }
      try {
        if (holdForClientToolFollowUp(input)) {
          return enqueueFollowUp(input);
        }
        const live = liveRuns.get(input.agentId);
        if (isBusyStatus(live?.status)) {
          return enqueueFollowUp(input);
        }
        const cwd = resolveCursorAgentCwd(input.agentId, input.cwd);
        const cached = liveAgents.get(input.agentId);
        if (cached?.initialSend) {
          cached.initialSend = false;
          try {
            return await sendBound(input, cwd, requestId);
          } catch (error) {
            if (!isAgentBusy(error)) throw error;
            return enqueueFollowUp(input);
          }
        }
        const info = await inspectAgent(input.agentId, cwd);
        // A RUNNING row with no live pump is the previous turn the SDK never closed.
        // Queueing behind it would leave the next message waiting forever.
        const stuck = abandonedRuns.has(input.agentId)
          || (isBusyStatus(info.status) && info.ownerAlive === false);
        if (isBusyStatus(info.status) && !stuck) {
          return enqueueFollowUp(input);
        }
        if (stuck) {
          await releaseStuckRun(input.agentId, cwd);
        }
        try {
          return await sendBound(input, cwd, requestId);
        } catch (error) {
          if (!isAgentBusy(error)) throw error;
          if (!stuck) return enqueueFollowUp(input);
          await releaseStuckRun(input.agentId, cwd);
          try {
            return await sendBound(input, cwd, requestId);
          } catch (retryError) {
            if (isAgentBusy(retryError)) {
              throw new CursorApiError(
                "Cursor is still busy after reconnect",
                409,
                "send_failed",
              );
            }
            throw retryError;
          }
        }
      } catch (error) {
        if (requestId) abandonCursorRequestSend(input.agentId, requestId);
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
      const abandoned = !live ? abandonedRuns.get(input.agentId) : undefined;
      const orphan = !live && !abandoned && info.status === "ACTIVE" && info.ownerAlive === false;
      const status = abandoned || orphan ? "ERROR" : liveStatus(live) ?? info.status;
      const orphanError = "执行进程已退出，这一轮没有完成。";
      const error = abandoned
        ? abandoned.reason
        : orphan
          ? orphanError
          : live?.errorText || info.error || readCursorAgentError(input.agentId);
      if (orphan) rememberCursorAgentError(input.agentId, orphanError);
      const lastProgressAt = live?.lastProgressAt ?? info.updatedAt;
      return {
        id: input.agentId,
        name: info.name,
        status,
        latestRunId: live?.id ?? info.latestRunId,
        ...(live?.requestId || info.requestId
          ? { requestId: live?.requestId || info.requestId }
          : {}),
        createdAt: info.createdAt ?? cached?.createdAt ?? now,
        // A live poll is not progress. Keep the last real event time.
        updatedAt: lastProgressAt ?? cached?.createdAt ?? now,
        ...(lastProgressAt ? { lastProgressAt } : {}),
        ...(live?.currentTool ? { currentTool: live.currentTool } : {}),
        ...(live?.toolStartedAt ? { toolStartedAt: live.toolStartedAt } : {}),
        ...(orphan || info.ownerAlive === false ? { ownerAlive: false } : live || abandoned ? { ownerAlive: true } : {}),
        ...(status === "ERROR" && error ? { error } : {}),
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
      const persisted = mapCursorSdkMessages(raw, input.agentId);
      if (live?.status === "ACTIVE") {
        // run.conversation() waits until this run ends. Poll must not wait.
        return {
          id: input.agentId,
          messages: stampRequestId(
            mergeConversationMessages(
              persisted,
              liveStreamMessages(live, input.agentId, currentTurnIndex(raw, persisted, live)),
            ),
            live.requestId,
          ),
        };
      }
      return {
        id: input.agentId,
        messages: stampRequestId(
          withLiveAssistant(
            persisted,
            live?.status === "ERROR" ? undefined : live,
          ),
          live?.requestId,
        ),
      };
    });
  },

  async readRequestRun(input) {
    return withCursorAgentLock(input.agentId, async () => {
      const requestId = input.requestId.trim();
      if (!requestId) return undefined;
      const pending = listCursorPendingSends(input.agentId)
        .some((item) => item.idempotencyKey === requestId);
      const binding = readCursorRequestBinding(input.agentId, requestId);
      if (pending || binding?.queued) {
        return { state: "queued" };
      }
      const runId = latestCursorRequestRunId(input.agentId, requestId);
      if (!runId) return undefined;
      const cwd = resolveCursorAgentCwd(input.agentId, input.cwd);
      const native = await readNativeRun(input.agentId, runId, cwd);
      if (native.state === "finished" && await requestPausedForClientTool(
        input.agentId,
        requestId,
        runId,
        cwd,
        binding?.awaitingFollowUp === true,
      )) {
        return { state: "queued", runId };
      }
      return native;
    });
  },

  async cancel(input) {
    return withCursorAgentLock(input.agentId, async () => {
      const live = liveRuns.get(input.agentId);
      const cwd = resolveCursorAgentCwd(input.agentId, input.cwd ?? liveAgents.get(input.agentId)?.cwd);
      const request = input.requestId?.trim();
      if (request && removeCursorPendingRequest(input.agentId, request)) {
        abandonCursorRequestSend(input.agentId, request);
        // A queued follow-up may be behind a different, still running request.
        if (live?.kernelRequestId !== request) return;
      }
      // After a restart the newest run on the thread may belong to another request.
      const target = request ? latestCursorRequestRunId(input.agentId, request) : undefined;
      if (request && (!target || (live && live.id !== target))) {
        throw new CursorApiError("The active run belongs to another request", 409, "send_failed");
      }
      let finished = false;
      try {
        finished = await cancelSdkRun(input.agentId, cwd, live, target);
      } catch (error) {
        abandonRun(input.agentId, live?.id, "cancelled");
        await dropCachedAgent(input.agentId);
        throw error;
      }
      const reason = finished
        ? live?.errorText || "cancelled"
        : "执行器取消没有返回，尚未确认停止。";
      abandonRun(input.agentId, live?.id, reason);
      if (!finished) {
        await dropCachedAgent(input.agentId);
        throw new CursorApiError(reason, 504, "send_failed");
      }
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
  requestId?: string;
  error?: string;
  ownerAlive?: boolean;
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
      requestId: listed?.requestId ?? stringOf(info.requestId),
      error: listed?.error,
      ownerAlive: listed?.ownerAlive,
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
  requestId?: string;
  error?: string;
  ownerAlive?: boolean;
} | undefined> {
  const latest = await latestLocalRun(agentId, cwd);
  if (!latest) return undefined;
  const status = inspectStatus(latest);
  const error = stringOf(asObject(latest.error).message) ?? stringOf(latest.error);
  if (error) rememberCursorAgentError(agentId, error);
  const ownerAlive = status === "ACTIVE" ? runOwnerAlive(latest, agentId) : undefined;
  return {
    status,
    latestRunId: stringOf(latest.id) ?? stringOf(latest.runId),
    requestId: stringOf(latest.requestId),
    ...(error ? { error } : {}),
    ...(ownerAlive === undefined ? {} : { ownerAlive }),
  };
}

/** A RUNNING row whose owner process is gone cannot still be working. */
function runOwnerAlive(run: Record<string, unknown>, agentId: string): boolean | undefined {
  const owner = asObject(run.owner ?? asObject(run.result).owner ?? asObject(run.metadata).localRunOwner);
  const pid = typeof owner.pid === "number" ? owner.pid : Number(owner.pid);
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  // This process is the owner only while the pump is still registered.
  if (pid === process.pid) return liveRuns.has(agentId);
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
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
  const live = liveRuns.get(agentId);
  const run = live?.run;
  const onDidChangeStatus = asObject(run).onDidChangeStatus;
  if (!live || !run) {
    return undefined;
  }
  live.listeners.add(onNotify);
  const stopStatus = typeof onDidChangeStatus === "function"
    ? onDidChangeStatus.call(run, () => onNotify()) as () => void
    : undefined;
  return () => {
    live.listeners.delete(onNotify);
    stopStatus?.();
  };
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
    getRun?: (runId: string, options?: unknown) => Promise<unknown>;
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
      "Local Cursor needs @cursor/sdk. From the repo root run pnpm --filter @regenic-ai/cursor-connector add @cursor/sdk",
      501,
      "send_failed",
    );
  }
}

async function replayBoundRequest(
  input: CursorLocalSendInput,
  requestId: string,
): Promise<{ id: string } | undefined> {
  const text = input.text.trim();
  const pending = listCursorPendingSends(input.agentId)
    .find((item) => item.idempotencyKey === requestId && item.text === text);
  if (pending) return { id: pending.id };
  const binding = readCursorRequestBinding(input.agentId, requestId);
  const runId = latestCursorRequestRunId(input.agentId, requestId);
  if (!runId || binding?.queued) return undefined;
  const cwd = resolveCursorAgentCwd(input.agentId, input.cwd);
  const native = await readNativeRun(input.agentId, runId, cwd);
  const boundText = binding?.text ?? liveRuns.get(input.agentId)?.prompt.trim();
  // The same key with new text is the client-tool follow-up, not a retry.
  if (boundText && boundText === text) return { id: runId };
  if (!boundText && (native?.state === "running" || native?.state === "queued")) {
    return { id: runId };
  }
  return undefined;
}

async function readNativeRun(
  agentId: string,
  runId: string,
  cwd: string,
): Promise<CursorRequestRun> {
  const live = liveRuns.get(agentId);
  if (live?.id === runId) {
    if (live.status === "ACTIVE") {
      return { state: "running", runId };
    }
    if (live.status === "ERROR") {
      const cancelled = live.errorText === "cancelled";
      return {
        state: cancelled ? "cancelled" : "error",
        runId,
        ...(live.assistantText.trim() ? { result: live.assistantText.trim() } : {}),
        error: live.errorText ?? (cancelled ? "cancelled" : "error"),
      };
    }
    return {
      state: "finished",
      runId,
      ...(live.assistantText.trim() ? { result: live.assistantText.trim() } : {}),
    };
  }
  const { Agent } = await loadSdk();
  let run: Record<string, unknown> | undefined;
  if (typeof Agent.getRun === "function") {
    try {
      run = asObject(await Agent.getRun(runId, { runtime: "local", ...(cwd ? { cwd } : {}) }));
    } catch {
      run = undefined;
    }
  }
  if (!run || !(stringOf(run.id) ?? stringOf(run.runId))) {
    run = await listedRun(agentId, runId, cwd);
  }
  if (!run) {
    return { state: "running", runId };
  }
  const status = stringOf(run.status);
  const result = stringOf(run.result);
  const error = stringOf(asObject(run.error).message) ?? stringOf(run.error);
  if (status === "cancelled" || status === "CANCELLED") {
    return { state: "cancelled", runId, error: error ?? "cancelled", ...(result ? { result } : {}) };
  }
  if (status === "error" || status === "ERROR" || status === "expired" || status === "EXPIRED") {
    return { state: "error", runId, error: error ?? status, ...(result ? { result } : {}) };
  }
  if (status === "finished" || status === "FINISHED" || status === "IDLE") {
    return { state: "finished", runId, ...(result ? { result } : {}) };
  }
  return { state: "running", runId, ...(result ? { result } : {}) };
}

async function listedRun(
  agentId: string,
  runId: string,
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
    return items.map((item) => asObject(item)).find((item) =>
      (stringOf(item.id) ?? stringOf(item.runId)) === runId,
    );
  } catch {
    return undefined;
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
    idempotencyKey: input.idempotencyKey,
  });
  if (input.idempotencyKey?.trim()) {
    markCursorRequestQueued(input.agentId, input.idempotencyKey, input.text);
  }
  return { id };
}

async function flushOnePendingUnlocked(
  agentId: string,
  creds: { apiKey: string; cwd?: string; model?: string },
): Promise<void> {
  if (isBusyStatus(liveRuns.get(agentId)?.status)) {
    return;
  }
  const next = takeFlushablePendingSend(agentId);
  if (!next) {
    return;
  }
  try {
    const cwd = next.cwd ?? creds.cwd;
    const model = next.model ?? creds.model;
    const agent = await agentFor(agentId, creds.apiKey, cwd, model);
    const run = await sendPrompt(agent, next.text, model, agentId, {
      apiKey: creds.apiKey,
      cwd,
      idempotencyKey: next.idempotencyKey,
    });
    const runId = idOf(run);
    if (next.idempotencyKey?.trim() && runId) {
      bindCursorRequestRun(agentId, next.idempotencyKey, runId, next.text);
      noteClientToolPause(agentId, next.idempotencyKey, runId);
    }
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
  extras?: { apiKey?: string; cwd?: string; idempotencyKey?: string },
): Promise<unknown> {
  const send = agent.send;
  if (typeof send !== "function") {
    throw new CursorApiError("Local Cursor agent is missing send", 502, "send_failed");
  }
  const state: LiveRun = {
    id: randomUUID(),
    agentId,
    status: "ACTIVE",
    prompt: text,
    assistantText: "",
    thinkingText: "",
    tools: [],
    listeners: new Set(),
    apiKey: extras?.apiKey,
    cwd: extras?.cwd,
    model,
    lastProgressAt: new Date().toISOString(),
    ...(extras?.idempotencyKey?.trim()
      ? { kernelRequestId: extras.idempotencyKey.trim() }
      : {}),
  };
  abandonedRuns.delete(agentId);
  const previous = liveRuns.get(agentId);
  liveRuns.set(agentId, state);
  try {
    const run = await send.call(agent, text, {
      model: cursorModelSelection(model),
      ...sdkMcpServers(mcpServersFor(agentId)),
      ...(extras?.idempotencyKey ? { idempotencyKey: extras.idempotencyKey } : {}),
    });
    state.id = idOf(run) ?? state.id;
    state.requestId = stringOf(asObject(run).requestId);
    state.run = run;
    state.finished = pumpRun(run, state);
    notifyLive(state);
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
  prompt: string;
  assistantText: string;
  thinkingText: string;
  tools: Array<{ id: string; name: string; payload: Record<string, unknown> }>;
  listeners: Set<() => void>;
  requestId?: string;
  errorText?: string;
  run?: unknown;
  finished?: Promise<void>;
  apiKey?: string;
  cwd?: string;
  model?: string;
  lastProgressAt?: string;
  currentTool?: string;
  toolStartedAt?: string;
  kernelRequestId?: string;
  sawClientTool?: boolean;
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
    noteClientToolPause(state.agentId, state.kernelRequestId, state.id);
    notifyLive(state);
    void flushAfterPump(state);
  } catch (error) {
    state.status = "ERROR";
    state.errorText =
      error instanceof Error ? error.message : "Cursor local run failed";
    rememberCursorAgentError(state.agentId, state.errorText);
    notifyLive(state);
  }
}

async function consumeStream(run: unknown, state: LiveRun): Promise<void> {
  const stream = asObject(run).stream;
  if (typeof stream !== "function") {
    return;
  }
  try {
    for await (const event of stream.call(run) as AsyncIterable<unknown>) {
      applyStreamEvent(state, event);
      notifyLive(state);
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
  live?: Pick<LiveRun, "id" | "status" | "assistantText" | "agentId">,
): CursorConversation["messages"] {
  const text = live?.assistantText.trim();
  if (!live || live.status === "ERROR" || !text) {
    return messages;
  }
  if (messages.some((message) => message.type === "assistant_message" && message.text === text)) {
    return messages;
  }
  const last = messages[messages.length - 1];
  if (last?.type === "assistant_message" && text.startsWith(last.text ?? "")) {
    return messages.map((message) =>
      message.id === last.id ? { ...message, text } : message,
    );
  }
  return [
    ...messages,
    {
      id: liveAssistantId(messages, live),
      type: "assistant_message",
      text,
    },
  ];
}

export function mergeConversationMessages(
  persisted: CursorConversation["messages"],
  live: CursorConversation["messages"],
): CursorConversation["messages"] {
  const byId = new Map(persisted.map((message) => [message.id, message]));
  const order = persisted.map((message) => message.id);
  for (const message of live) {
    if (!byId.has(message.id)) {
      order.push(message.id);
    }
    byId.set(message.id, { ...byId.get(message.id), ...message });
  }
  return order.flatMap((id) => {
    const message = byId.get(id);
    return message ? [message] : [];
  });
}

export function cursorAssistantTextFromEvent(event: unknown): string | undefined {
  const object = asObject(event);
  if (stringOf(object.type) !== "assistant") {
    return undefined;
  }
  return messageText(asObject(object.message));
}

function cursorCancelBudgetMs(): number {
  const value = Number(process.env.CURSOR_CANCEL_BUDGET_MS);
  if (Number.isFinite(value) && value >= 50) return Math.floor(value);
  return DEFAULT_CURSOR_CANCEL_MS;
}

/** Cancel the SDK run, but return when the cancel itself is stuck. */
async function cancelSdkRun(
  agentId: string,
  cwd: string,
  live: LiveRun | undefined,
  target?: string,
): Promise<boolean> {
  const handle = live?.run;
  const work = (async () => {
    if (handle && typeof asObject(handle).cancel === "function") {
      await (asObject(handle).cancel as () => Promise<void>).call(handle);
      return;
    }
    const { Agent } = await loadSdk();
    const runId = target ?? live?.id ?? await latestLocalRunId(agentId, cwd);
    if (!runId || typeof Agent.cancelRun !== "function") {
      throw new CursorApiError("Cursor run cannot be cancelled", 501, "send_failed");
    }
    await Agent.cancelRun(runId, {
      runtime: "local",
      ...(cwd ? { cwd } : {}),
    });
  })();
  return finishWithin(work, cursorCancelBudgetMs());
}

function finishWithin(work: Promise<void>, ms: number): Promise<boolean> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(false);
    }, ms);
    work.then(
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(true);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function abandonRun(agentId: string, runId: string | undefined, reason: string): void {
  const live = liveRuns.get(agentId);
  if (live) {
    live.status = "ERROR";
    live.errorText = reason;
    live.currentTool = undefined;
    live.toolStartedAt = undefined;
    notifyLive(live);
  }
  liveRuns.delete(agentId);
  abandonedRuns.set(agentId, { ...(runId ? { runId } : {}), reason });
  rememberCursorAgentError(agentId, reason);
}

/** Drop the cached SDK agent so the next send resumes a new connection. */
async function dropCachedAgent(agentId: string): Promise<void> {
  const cached = liveAgents.get(agentId);
  liveAgents.delete(agentId);
  if (!cached) return;
  try {
    await finishWithin(closeAgent(cached.agent), cursorCancelBudgetMs());
  } catch {
    // The next send resumes even if this close is already stuck.
  }
}

async function sendOnce(
  input: CursorLocalSendInput,
  cwd: string,
): Promise<{ id: string }> {
  const agent = await agentFor(input.agentId, input.apiKey, input.cwd, input.model);
  const run = await sendPrompt(agent, input.text, input.model, input.agentId, {
    apiKey: input.apiKey,
    cwd: input.cwd ?? cwd,
    idempotencyKey: input.idempotencyKey,
  });
  return { id: idOf(run) ?? randomUUID() };
}

async function sendBound(
  input: CursorLocalSendInput,
  cwd: string,
  requestId?: string,
): Promise<{ id: string }> {
  const sent = await sendOnce(input, cwd);
  if (requestId) {
    bindCursorRequestRun(input.agentId, requestId, sent.id, input.text);
    noteClientToolPause(input.agentId, requestId, sent.id);
  }
  return sent;
}

function noteClientToolPause(
  agentId: string,
  requestId: string | undefined,
  runId: string | undefined,
): void {
  const request = requestId?.trim();
  const run = runId?.trim();
  if (!request || !run) return;
  const live = liveRuns.get(agentId);
  if (!live || live.id !== run || live.status !== "IDLE" || !liveUsedClientTool(live)) {
    return;
  }
  markCursorRequestAwaitingFollowUp(agentId, request);
}

async function requestPausedForClientTool(
  agentId: string,
  requestId: string,
  runId: string,
  cwd: string,
  flagged: boolean,
): Promise<boolean> {
  if (flagged) return true;
  const live = liveRuns.get(agentId);
  if (live?.id === runId && live.status === "IDLE" && liveUsedClientTool(live)) {
    markCursorRequestAwaitingFollowUp(agentId, requestId);
    return true;
  }
  const prompt = (live?.id === runId ? live.prompt : undefined)
    ?? readCursorRequestBinding(agentId, requestId)?.text;
  if (prompt && await boundTurnUsedClientTool(agentId, cwd, prompt)) {
    markCursorRequestAwaitingFollowUp(agentId, requestId);
    return true;
  }
  return false;
}

function liveUsedClientTool(live: LiveRun): boolean {
  return live.sawClientTool === true
    || live.tools.some((tool) => clientToolNameOf(tool.name, tool.payload));
}

async function boundTurnUsedClientTool(
  agentId: string,
  cwd: string,
  prompt: string,
): Promise<boolean> {
  const messages = mapCursorSdkMessages(await listAgentMessages(agentId, cwd), agentId);
  const turn = turnMessagesForPrompt(messages, prompt);
  return turn.some((message) => clientToolNameOf(message.text, message.payload));
}

function turnMessagesForPrompt(
  messages: ReturnType<typeof mapCursorSdkMessages>,
  prompt: string,
): ReturnType<typeof mapCursorSdkMessages> {
  const target = prompt.trim();
  if (!target) return [];
  let start = -1;
  for (let index = 0; index < messages.length; index += 1) {
    if (messages[index]?.type === "user_message" && (messages[index]?.text ?? "").trim() === target) {
      start = index;
    }
  }
  if (start < 0) return [];
  let end = messages.length;
  for (let index = start + 1; index < messages.length; index += 1) {
    if (messages[index]?.type === "user_message") {
      end = index;
      break;
    }
  }
  return messages.slice(start, end);
}

function clientToolNameOf(name: string | undefined, payload: unknown): boolean {
  if (isCursorClientToolName(name)) return true;
  const object = asObject(payload);
  const args = asObject(object.args);
  const nested = asObject(object.message ?? object.toolCall ?? object.tool_call);
  const nestedArgs = asObject(nested.args);
  return [
    stringOf(object.toolName),
    stringOf(args.toolName),
    stringOf(object.name),
    stringOf(nested.toolName),
    stringOf(nestedArgs.toolName),
    stringOf(nested.name),
    stringOf(nested.type),
  ].some((candidate) => isCursorClientToolName(candidate));
}

function holdForClientToolFollowUp(input: CursorLocalSendInput): boolean {
  const awaiting = cursorRequestAwaitingFollowUp(input.agentId);
  if (!awaiting) return false;
  return !isClientToolFollowUp(awaiting, input.idempotencyKey, input.text);
}

function takeFlushablePendingSend(agentId: string) {
  const awaiting = cursorRequestAwaitingFollowUp(agentId);
  if (!awaiting) return dequeueCursorPendingSend(agentId);
  return takeCursorPendingSend(agentId, (item) =>
    isClientToolFollowUp(awaiting, item.idempotencyKey, item.text),
  );
}

function isClientToolFollowUp(
  awaiting: { requestId: string; text?: string },
  requestId: string | undefined,
  text: string,
): boolean {
  if (requestId?.trim() !== awaiting.requestId) return false;
  const next = text.trim();
  return Boolean(next) && next !== (awaiting.text ?? "");
}

async function releaseStuckRun(agentId: string, cwd: string): Promise<void> {
  const finished = await cancelSdkRun(agentId, cwd, liveRuns.get(agentId)).catch(() => false);
  abandonRun(
    agentId,
    liveRuns.get(agentId)?.id,
    finished ? "cancelled" : "执行器取消没有返回，尚未确认停止。",
  );
  await dropCachedAgent(agentId);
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
    const shell = shellTurnOf(object, nested);
    if (shell) {
      return [mapShellConversationTurn(object, shell, index)];
    }
    const turn = asObject(
      nested.agentConversationTurn
      ?? nested.turn
      ?? object.turn
      ?? (nested.userMessage || Array.isArray(nested.steps) ? nested : undefined)
      ?? (object.userMessage || Array.isArray(object.steps) ? object : undefined),
    );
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
  const counts = { thinking: 0, assistant: 0, tool: 0, other: 0 };
  for (const step of steps) {
    const mappedStep = mapTurnStep(step, stepIdentity(base, step, counts));
    if (mappedStep) {
      mapped.push(mappedStep);
    }
  }
  return mapped;
}

function stepIdentity(
  base: string,
  step: unknown,
  counts: { thinking: number; assistant: number; tool: number; other: number },
): string {
  const block = asObject(step);
  const type = stringOf(block.type)
    ?? (block.thinkingMessage || block.thinking ? "thinkingMessage" : undefined)
    ?? (block.toolCall || block.tool_call ? "toolCall" : undefined)
    ?? (block.assistantMessage || block.assistant_message ? "assistantMessage" : undefined)
    ?? "unknown";
  if (type === "assistantMessage" || type === "assistant_message" || type === "assistant") {
    const id = cursorMessageId(base, "assistant", String(counts.assistant));
    counts.assistant += 1;
    return id;
  }
  if (type === "thinkingMessage" || type === "thinking") {
    const id = cursorMessageId(base, "thinking", String(counts.thinking));
    counts.thinking += 1;
    return id;
  }
  if (type === "toolCall" || type === "tool_call" || type === "tool") {
    const nested = asObject(block.message ?? block.toolCall ?? block.tool_call);
    const callId = stringOf(nested.call_id) ?? stringOf(nested.callId) ?? stringOf(block.call_id);
    if (callId) {
      return cursorMessageId(base, "tool", callId);
    }
    const id = cursorMessageId(base, "tool", String(counts.tool));
    counts.tool += 1;
    return id;
  }
  const id = cursorMessageId(base, type, String(counts.other));
  counts.other += 1;
  return id;
}

function shellTurnOf(
  object: Record<string, unknown>,
  nested: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const direct = asObject(object.shellConversationTurn ?? nested.shellConversationTurn);
  if (direct.shellCommand || direct.shellOutput || direct.shell_command || direct.shell_output) {
    return direct;
  }
  const types = [stringOf(object.type), stringOf(nested.type)];
  if (!types.includes("shellConversationTurn")) {
    return undefined;
  }
  const turn = asObject(object.turn ?? nested.turn);
  return turn.shellCommand || turn.shellOutput || turn.shell_command || turn.shell_output
    ? turn
    : undefined;
}

function mapShellConversationTurn(
  object: Record<string, unknown>,
  turn: Record<string, unknown>,
  index: number,
): CursorConversation["messages"][number] {
  const command = asObject(turn.shellCommand ?? turn.shell_command);
  const output = asObject(turn.shellOutput ?? turn.shell_output);
  const text = stringOf(command.command) ?? stringOf(output.stdout) ?? "shellConversationTurn";
  return {
    id:
      stringOf(object.uuid)
      ?? stringOf(object.id)
      ?? `local-${index}`,
    type: "shellConversationTurn",
    text,
    payload: object,
  };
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

function stampRequestId(
  messages: CursorConversation["messages"],
  requestId?: string,
): CursorConversation["messages"] {
  if (!requestId) {
    return messages;
  }
  let latest = -1;
  for (let index = 0; index < messages.length; index += 1) {
    if (messages[index]?.type === "user_message") {
      latest = index;
    }
  }
  if (latest < 0) {
    return messages;
  }
  return messages.map((message, index) =>
    index >= latest ? { ...message, request_id: requestId } : message,
  );
}

function liveStreamMessages(
  live: LiveRun,
  agentId: string,
  turnIndex: number,
): CursorConversation["messages"] {
  const base = `${agentId}:${turnIndex}`;
  const mapped: CursorConversation["messages"] = [];
  if (live.prompt.trim()) {
    mapped.push({
      id: cursorMessageId(base, "user"),
      type: "user_message",
      text: live.prompt,
    });
  }
  if (live.thinkingText.trim()) {
    mapped.push({
      id: cursorMessageId(base, "thinking", "0"),
      type: "thinkingMessage",
      text: live.thinkingText.trim(),
      payload: { type: "thinking", text: live.thinkingText },
    });
  }
  live.tools.forEach((tool, index) => {
    mapped.push({
      id: cursorMessageId(base, "tool", String(index)),
      type: "toolCall",
      text: tool.name,
      payload: tool.payload,
    });
  });
  if (live.assistantText.trim()) {
    mapped.push({
      id: cursorMessageId(base, "assistant", "0"),
      type: "assistant_message",
      text: live.assistantText.trim(),
    });
  }
  return mapped;
}

function currentTurnIndex(
  raw: unknown,
  persisted: CursorConversation["messages"],
  live: LiveRun,
): number {
  const items = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as { messages?: unknown[] }).messages)
      ? (raw as { messages: unknown[] }).messages
      : [];
  if (items.length === 0) {
    return 0;
  }
  const lastUser = [...persisted].reverse().find((message) => message.type === "user_message");
  return lastUser?.text === live.prompt ? items.length - 1 : items.length;
}

function liveAssistantId(
  messages: CursorConversation["messages"],
  live: Pick<LiveRun, "id" | "agentId">,
): string {
  const last = messages[messages.length - 1];
  const turn = last?.id.match(/^(.*)\.(?:user|thinking|tool|assistant)(?:\.|$)/)?.[1];
  if (turn) {
    const assistants = messages.filter((message) =>
      message.type === "assistant_message" && message.id.startsWith(`${turn}.assistant.`),
    ).length;
    return cursorMessageId(turn, "assistant", String(assistants));
  }
  return cursorMessageId(live.agentId ?? live.id, "assistant", "0");
}

function applyStreamEvent(state: LiveRun, event: unknown): void {
  const object = asObject(event);
  const type = stringOf(object.type);
  noteProgress(state, object, type);
  const assistant = cursorAssistantTextFromEvent(event);
  if (assistant) {
    state.assistantText = `${state.assistantText}${assistant}`;
    return;
  }
  if (type === "thinking") {
    const text = stringOf(object.text);
    if (text) {
      state.thinkingText = `${state.thinkingText}${text}`;
    }
    return;
  }
  if (type !== "tool_call") {
    return;
  }
  if (clientToolNameOf(stringOf(object.name), object)) {
    state.sawClientTool = true;
  }
  const callId = stringOf(object.call_id) ?? stringOf(object.callId);
  if (!callId) {
    return;
  }
  const entry = {
    id: callId,
    name: toolLabel(object, stringOf(object.name) ?? "tool_call"),
    payload: object,
  };
  const index = state.tools.findIndex((tool) => tool.id === callId);
  if (index >= 0) {
    state.tools[index] = entry;
    return;
  }
  state.tools.push(entry);
}

function noteProgress(state: LiveRun, object: Record<string, unknown>, type: string | undefined): void {
  const now = new Date().toISOString();
  state.lastProgressAt = now;
  if (type !== "tool_call") return;
  const status = stringOf(object.status);
  const args = asObject(object.args);
  const name = stringOf(args.toolName) ?? stringOf(object.name) ?? "tool_call";
  if (status === "completed" || status === "error" || status === "failed") {
    if (!state.currentTool || state.currentTool === name) {
      state.currentTool = undefined;
      state.toolStartedAt = undefined;
    }
    return;
  }
  state.currentTool = name;
  state.toolStartedAt = state.toolStartedAt ?? now;
}

function notifyLive(state: LiveRun): void {
  for (const listener of state.listeners) {
    listener();
  }
}

// Stream events and saved SDK steps describe the same call differently.
// Preserve the native payload while providing a stable tool name to the host.
function toolLabel(block: Record<string, unknown>, fallback: string): string {
  const nested = asObject(block.toolCall ?? block.tool_call ?? block.message ?? block);
  const key = Object.keys(nested).find(name => name.endsWith("ToolCall"));
  const call = key ? asObject(nested[key]) : nested;
  const args = asObject(call.args);
  const type = key ? key.slice(0, -"ToolCall".length) : stringOf(nested.type) ?? fallback;
  if (type === "mcp" || fallback === "mcp") {
    const name = stringOf(args.toolName) ?? stringOf(args.name);
    if (name) {
      const prefix = WORK_CONTEXT_MCP_SERVER + "-";
      return name.startsWith(prefix) ? name.slice(prefix.length) : name;
    }
  }
  return type === "tool_call" || type === "toolCall" ? stringOf(nested.name) ?? fallback : type;
}

function activityText(block: Record<string, unknown>, type: string): string {
  const nested = asObject(block.message ?? block.thinkingMessage ?? block.thinking ?? block.toolCall ?? block.tool_call);
  if (type === "toolCall" || type === "tool_call") return toolLabel(block, type);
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
