import { createHash } from "node:crypto";
import {
  INGEST_SCHEMA_VERSION,
  channelRecord,
  type ConnectorCursor,
  type ContentPart,
  type IngestBatch,
  type IngestRecord,
  type JsonValue,
  type MessagePurpose,
  type PollResult,
} from "@regenic/connector-contract";
import type {
  CursorAgentSummary,
  CursorConversationMessage,
} from "./cursor-api-client";
import { cursorExternalId } from "./cursor-ids";

export const CURSOR_SOURCE = "cursor";
export const CURSOR_ACTOR_LABEL = "Cursor";

const JOURNAL_MARKER = "poll";

export interface CursorAgentHistoryClient {
  getAgent(agentId: string): Promise<CursorAgentSummary>;
  getConversation(agentId: string): Promise<{
    id: string;
    messages: CursorConversationMessage[];
  }>;
  flushPending?(agentId: string): Promise<void>;
}

export interface CursorAgentPollConnectorOptions {
  connector_id: string;
  org_id: string;
  agent_id: string;
  agent_name?: string;
  now?: () => string;
}

export class CursorAgentPollConnector {
  readonly source = CURSOR_SOURCE;
  private readonly now: () => string;

  constructor(
    private readonly client: CursorAgentHistoryClient,
    private readonly options: CursorAgentPollConnectorOptions,
  ) {
    this.now = options.now ?? (() => new Date().toISOString());
  }

  async poll(cursor: ConnectorCursor | null): Promise<PollResult> {
    const agent = await this.client.getAgent(this.options.agent_id);
    const conversation = await this.client.getConversation(this.options.agent_id);
    const afterId = cursor?.value;
    const journal = cursorConversationJournal(conversation.messages, agent.status);
    const fresh = messagesAfterKeep(journal.classified, journal.keep, afterId);
    const freshIds = new Set(fresh.map((message) => message.id));
    const repairIds = new Set(
      journal.keep
        .filter((message) => journal.repaired.has(message.id))
        .map((message) => message.id),
    );
    const now = this.now();
    const keepIndex = new Map(journal.keep.map((message, index) => [message.id, index]));
    const lastAssistant = lastAssistantMessage(journal.keep);
    const latestTurnIds = latestTurnMessageIds(journal.keep);
    const records = [
      ...fresh.flatMap((message) =>
        this.toMessageRecord(message, agent, keepIndex.get(message.id) ?? 0, now, {
          journal: repairIds.has(message.id),
          request_id: latestTurnIds.has(message.id) ? agent.requestId : undefined,
        }),
      ),
      ...journal.keep
        .filter((message) => repairIds.has(message.id) && !freshIds.has(message.id))
        .flatMap((message) =>
          this.toMessageRecord(message, agent, keepIndex.get(message.id) ?? 0, now, {
            journal: true,
            operation: "revise",
            request_id: latestTurnIds.has(message.id) ? agent.requestId : undefined,
          }),
        ),
      ...(lastAssistant
        && !freshIds.has(lastAssistant.id)
        && !repairIds.has(lastAssistant.id)
        ? this.toMessageRecord(
            lastAssistant,
            agent,
            keepIndex.get(lastAssistant.id) ?? 0,
            now,
            {
              operation: "revise",
              request_id: latestTurnIds.has(lastAssistant.id) ? agent.requestId : undefined,
            },
          )
        : []),
      ...journal.keep
        .filter((message) =>
          !freshIds.has(message.id)
          && classifyCursorRecord(message)?.record_type === "activity")
        .flatMap((message) =>
          this.toMessageRecord(message, agent, keepIndex.get(message.id) ?? 0, now, {
            operation: "revise",
            request_id: latestTurnIds.has(message.id) ? agent.requestId : undefined,
          }),
        ),
      ...journal.drop.map((message) => this.tombstoneRecord(message, agent, now)),
      ...this.statusRecords(agent),
    ];
    const nextCursor = lastMessageId(journal.keep) ?? afterId ?? undefined;
    const result = this.toPollResult(cursor?.value, nextCursor, records);
    if (!isWorkingStatus(agent.status)) {
      this.scheduleFlush();
    }
    return result;
  }

  private scheduleFlush(): void {
    const flush = this.client.flushPending;
    if (!flush) {
      return;
    }
    setImmediate(() => {
      void flush.call(this.client, this.options.agent_id).catch(() => undefined);
    });
  }

  private toMessageRecord(
    message: CursorConversationMessage,
    agent: CursorAgentSummary,
    index: number,
    now: string,
    options?: { journal?: boolean; operation?: "create" | "revise"; request_id?: string },
  ): IngestRecord[] {
    const mapped = classifyCursorRecord(message);
    if (!mapped) {
      return [];
    }
    const record = channelRecord({
      channel: this.source,
      kind: mapped.kind,
      direction: mapped.direction,
      external_id: cursorExternalId(this.options.agent_id, message.id),
      occurred_at: messageTime(now, index),
      actor_id: mapped.actor_id,
      actor_label: mapped.actor_label,
      native_type: mapped.native_type,
      purpose: mapped.purpose,
      attrs: mapped.attrs,
      request_id: options?.request_id ?? message.request_id,
      ...(mapped.content ? { content: mapped.content } : {}),
      scope_id: this.options.agent_id,
      scope_name: agent.name ?? this.options.agent_name,
      type: mapped.record_type,
      text: mapped.text,
    });
    const stamped = options?.journal ? withJournalMarker(record) : record;
    if (options?.operation === "revise") {
      return [{ ...stamped, operation: "revise" }];
    }
    return [stamped];
  }

  private tombstoneRecord(
    message: CursorConversationMessage,
    agent: CursorAgentSummary,
    now: string,
  ): IngestRecord {
    return {
      operation: "tombstone",
      source: this.source,
      external_id: cursorExternalId(this.options.agent_id, message.id),
      occurred_at: now,
      actor: {
        id: "assistant",
        display_name: CURSOR_ACTOR_LABEL,
      },
      scope: {
        id: this.options.agent_id,
        name: agent.name ?? this.options.agent_name,
      },
      type: "message",
    };
  }

  private statusRecords(agent: CursorAgentSummary): IngestRecord[] {
    const runId = agent.latestRunId ?? agent.status ?? "unknown";
    const occurredAt = agent.updatedAt ?? this.now();
    if (agent.status === "ACTIVE" || agent.status === "CREATING") {
      return [
        channelRecord({
          channel: this.source,
          kind: "system",
          direction: "inbound",
          external_id: cursorExternalId(this.options.agent_id, "working", runId),
          occurred_at: occurredAt,
          actor_id: "assistant",
          actor_label: CURSOR_ACTOR_LABEL,
          activity: "working",
          turn: { state: "open", synthetic: true },
          request_id: agent.requestId,
          scope_id: this.options.agent_id,
          scope_name: agent.name ?? this.options.agent_name,
          type: "thread_status",
          text: agent.currentTool
            ? `正在调用 ${agent.currentTool}`
            : "Still working.",
        }),
      ];
    }
    if (!agent.latestRunId || agent.status === "ARCHIVED") {
      return [];
    }
    return [
      channelRecord({
        channel: this.source,
        kind: "system",
        direction: "inbound",
        external_id: cursorExternalId(this.options.agent_id, "ended", runId),
        occurred_at: occurredAt,
        actor_id: "assistant",
        actor_label: CURSOR_ACTOR_LABEL,
        turn: {
          state: "ended",
          ok: agent.status !== "ERROR",
          ...(agent.status === "ERROR"
            ? { reason: agent.error?.trim() || "error" }
            : {}),
        },
        request_id: agent.requestId,
        scope_id: this.options.agent_id,
        scope_name: agent.name ?? this.options.agent_name,
        type: "thread_status",
        text: "",
      }),
    ];
  }

  private toPollResult(
    cursor: string | undefined,
    nextCursor: string | undefined,
    records: IngestRecord[],
  ): PollResult {
    const batch: IngestBatch = {
      schema_version: INGEST_SCHEMA_VERSION,
      connector_id: this.options.connector_id,
      org_id: this.options.org_id,
      delivery_id: this.deliveryId(cursor, nextCursor),
      received_at: this.now(),
      next_cursor: nextCursor,
      records,
    };
    return {
      batch,
      next_cursor: nextCursor,
      // Journal poll is always a seeded live tail; no history lane.
      poll_hint: { live_seeded: true, history_pending: false },
    };
  }

  private deliveryId(cursor: string | undefined, nextCursor: string | undefined): string {
    const pageIdentity = [
      this.options.agent_id,
      cursor ?? "initial",
      nextCursor ?? "complete",
    ].join("\u0000");
    const hash = createHash("sha256").update(pageIdentity).digest("hex");
    return `cursor-history:${this.options.agent_id}:${hash}`;
  }
}

export function classifyCursorMessage(message: CursorConversationMessage): {
  kind: "user" | "assistant";
  direction: "outbound" | "inbound";
  actor_id: string;
  actor_label?: string;
  text: string;
} | undefined {
  const mapped = classifyCursorRecord(message);
  if (!mapped || mapped.record_type !== "message") {
    return undefined;
  }
  if (mapped.kind !== "user" && mapped.kind !== "assistant") {
    return undefined;
  }
  return {
    kind: mapped.kind,
    direction: mapped.direction,
    actor_id: mapped.actor_id,
    actor_label: mapped.actor_label,
    text: mapped.text,
  };
}

export function classifyCursorRecord(message: CursorConversationMessage): {
  record_type: "message" | "activity";
  purpose: MessagePurpose;
  native_type: string;
  kind: "user" | "assistant" | "system";
  direction: "outbound" | "inbound";
  actor_id: string;
  actor_label?: string;
  text: string;
  attrs?: Record<string, JsonValue>;
  content?: ContentPart[];
} | undefined {
  const native = nativeLabel(message.type);
  const text = cursorMessageBody(message.text);
  if (message.type === "user_message" && text) {
    return {
      record_type: "message",
      purpose: "message",
      native_type: native,
      kind: "user",
      direction: "outbound",
      actor_id: "user",
      text,
    };
  }
  if (message.type === "assistant_message" && text) {
    return {
      record_type: "message",
      purpose: "message",
      native_type: native,
      kind: "assistant",
      direction: "inbound",
      actor_id: "assistant",
      actor_label: CURSOR_ACTOR_LABEL,
      text,
    };
  }
  if (!message.type) {
    return undefined;
  }
  const purpose: MessagePurpose = isToolType(message.type) ? "tool" : "unknown";
  return {
    record_type: "activity",
    purpose,
    native_type: native,
    kind: "system",
    direction: "inbound",
    actor_id: "assistant",
    actor_label: CURSOR_ACTOR_LABEL,
    text: text ?? native,
    ...retainedPayload(message.payload ?? { type: message.type, text: message.text }),
  };
}

function cursorMessageBody(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const text = raw
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/, ""))
    .join("\n")
    .replace(/^\n+/, "")
    .replace(/\n+$/, "")
    .replace(/\n{3,}/g, "\n\n");
  return text.trim() ? text : undefined;
}

export function cursorConversationJournal(
  messages: CursorConversationMessage[],
  status?: string,
): {
  classified: CursorConversationMessage[];
  keep: CursorConversationMessage[];
  drop: CursorConversationMessage[];
  repaired: Set<string>;
} {
  void status;
  const classified = messages.filter((message) => classifyCursorRecord(message));
  return { classified, keep: classified, drop: [], repaired: new Set() };
}

function messagesAfterKeep(
  classified: CursorConversationMessage[],
  keep: CursorConversationMessage[],
  afterId: string | undefined,
): CursorConversationMessage[] {
  if (!afterId) {
    return keep;
  }
  const index = classified.findIndex((message) => message.id === afterId);
  if (index < 0) {
    return keep;
  }
  const later = new Set(classified.slice(index + 1).map((message) => message.id));
  return keep.filter((message) => later.has(message.id));
}

function lastAssistantMessage(
  messages: CursorConversationMessage[],
): CursorConversationMessage | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (classifyCursorMessage(messages[index])?.kind === "assistant") {
      return messages[index];
    }
  }
  return undefined;
}

function latestTurnMessageIds(messages: CursorConversationMessage[]): Set<string> {
  let start = 0;
  for (let index = 0; index < messages.length; index += 1) {
    if (classifyCursorMessage(messages[index])?.kind === "user") {
      start = index;
    }
  }
  return new Set(messages.slice(start).map((message) => message.id));
}

function lastMessageId(messages: CursorConversationMessage[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (classifyCursorRecord(messages[index])) {
      return messages[index].id;
    }
  }
  return undefined;
}

function messageTime(now: string, index: number): string {
  const stamp = Date.parse(now);
  if (!Number.isFinite(stamp)) {
    return now;
  }
  return new Date(stamp + index).toISOString();
}

function withJournalMarker(record: IngestRecord): IngestRecord {
  const content = (record.content ?? []).map((part) => {
    if (part.role !== "metadata" || typeof part.text !== "string") {
      return part;
    }
    try {
      return {
        ...part,
        text: JSON.stringify({ ...JSON.parse(part.text), journal: JOURNAL_MARKER }),
      };
    } catch {
      return part;
    }
  });
  return { ...record, content };
}

function isWorkingStatus(status: string | undefined): boolean {
  return status === "ACTIVE" || status === "CREATING";
}

function isToolType(type: string): boolean {
  return type === "toolCall" || type === "tool_call" || type === "tool";
}

function nativeLabel(value: string): string {
  const trimmed = value.trim();
  if (!/^[\x21-\x7e]{1,128}$/.test(trimmed)) {
    return "unknown";
  }
  return trimmed;
}

const SOURCE_PAYLOAD_LIMIT = 8192;
const SOURCE_ATTACHMENT = "source.json";

function retainedPayload(payload: unknown): {
  attrs?: Record<string, JsonValue>;
  content?: ContentPart[];
} {
  if (payload === undefined) {
    return {};
  }
  let encoded: string;
  try {
    encoded = JSON.stringify(payload);
  } catch {
    return { attrs: { payload: { retained: false, reason: "unserializable" } } };
  }
  if (!encoded) {
    return {};
  }
  if (encoded.length <= SOURCE_PAYLOAD_LIMIT) {
    return { attrs: { payload: JSON.parse(encoded) as JsonValue } };
  }
  return {
    attrs: {
      payload: {
        retained: false,
        reason: "truncated",
        bytes: encoded.length,
        preview: encoded.slice(0, 1024),
        content_part: SOURCE_ATTACHMENT,
      },
    },
    content: [{
      role: "attachment",
      media_type: "application/json",
      source_filename: SOURCE_ATTACHMENT,
      bytes: Buffer.from(encoded, "utf8"),
    }],
  };
}
