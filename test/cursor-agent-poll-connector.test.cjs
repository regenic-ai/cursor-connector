const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { SURFACE_MEDIA_TYPE, conversationId } = require("@regenic/connector-contract");
const { verifyPollConnectorConformance } = require("@regenic/connector-test-utils");
const {
  CursorAgentPollConnector,
  classifyCursorMessage,
} = require("../dist/cursor-agent-poll-connector");

function agent(overrides = {}) {
  return {
    id: "bc-1",
    name: "Add README",
    status: "IDLE",
    createdAt: "2026-08-21T00:00:00.000Z",
    updatedAt: "2026-08-21T00:05:00.000Z",
    latestRunId: "run-1",
    ...overrides,
  };
}

function messages() {
  return [
    { id: "msg-1", type: "user_message", text: "Add a README" },
    { id: "msg-2", type: "assistant_message", text: "Added README.md" },
  ];
}

function createConnector(client) {
  return new CursorAgentPollConnector(client, {
    connector_id: "cursor-agent",
    org_id: "local-owner",
    agent_id: "bc-1",
    agent_name: "Add README",
    now: () => "2026-08-21T00:06:00.000Z",
  });
}

function surface(record) {
  const part = record.content.find(
    (item) => item.role === "metadata" && item.media_type === SURFACE_MEDIA_TYPE,
  );
  return JSON.parse(part.text);
}

describe("CursorAgentPollConnector", () => {
  it("maps Cloud Agent conversation turns like a session journal", async () => {
    const connector = createConnector({
      async getAgent() {
        return agent();
      },
      async getConversation() {
        return { id: "bc-1", messages: messages() };
      },
    });

    const result = await connector.poll(null);
    assert.equal(result.next_cursor, "msg-2");
    assert.equal(result.batch.records[0].external_id, "bc-1:msg-1");
    assert.equal(result.batch.records[0].actor.id, "user");
    assert.deepEqual(result.batch.records[0].direction_tags, ["outbound"]);
    assert.equal(surface(result.batch.records[0]).kind, "user");
    assert.equal(result.batch.records[1].external_id, "bc-1:msg-2");
    assert.equal(surface(result.batch.records[1]).kind, "assistant");
    assert.equal(surface(result.batch.records[1]).actor_label, "Cursor");
    assert.equal(result.batch.records[2].type, "thread_status");
    assert.equal(surface(result.batch.records[2]).turn.state, "ended");
  });

  it("resumes after the last message id and marks an active run as working", async () => {
    const connector = createConnector({
      async getAgent() {
        return agent({ status: "ACTIVE", latestRunId: "run-2" });
      },
      async getConversation() {
        return {
          id: "bc-1",
          messages: [
            ...messages(),
            { id: "msg-3", type: "user_message", text: "Also add tests" },
          ],
        };
      },
    });

    const result = await connector.poll({ value: "msg-2" });
    assert.equal(result.batch.records[0].external_id, "bc-1:msg-3");
    const working = result.batch.records.find((record) => record.type === "thread_status");
    assert.equal(working?.external_id, "bc-1:working.run-2");
    assert.equal(working?.occurred_at, "2026-08-21T00:05:00.000Z");
    assert.equal(surface(working).activity, "working");
    assert.equal(surface(working).turn.synthetic, true);
    assert.equal(working.content.find((part) => part.role === "body")?.text, "Still working.");
    assert.equal(
      result.batch.records.find((record) => record.operation === "revise")?.external_id,
      "bc-1:msg-2",
    );
    assert.equal(result.next_cursor, "msg-3");
  });

  it("emits ended for an idle agent before scheduling a pending flush", async () => {
    const flushes = [];
    const connector = createConnector({
      async getAgent() {
        return agent({ status: "IDLE", latestRunId: "run-1" });
      },
      async getConversation() {
        return { id: "bc-1", messages: messages() };
      },
      async flushPending(agentId) {
        flushes.push(agentId);
      },
    });
    const result = await connector.poll(null);
    const status = result.batch.records.find((record) => record.type === "thread_status");
    assert.equal(surface(status).turn.state, "ended");
    assert.deepEqual(flushes, []);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(flushes, ["bc-1"]);
  });

  it("does not flush while the observed agent is still active", async () => {
    const flushes = [];
    const connector = createConnector({
      async getAgent() {
        return agent({ status: "ACTIVE", latestRunId: "run-2" });
      },
      async getConversation() {
        return { id: "bc-1", messages: messages() };
      },
      async flushPending(agentId) {
        flushes.push(agentId);
      },
    });
    await connector.poll(null);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(flushes, []);
  });

  it("is stable for the shared poll conformance check", async () => {
    const connector = createConnector({
      async getAgent() {
        return agent();
      },
      async getConversation() {
        return { id: "bc-1", messages: messages() };
      },
    });
    const report = await verifyPollConnectorConformance({
      connector,
      cursor: null,
      connector_id: "cursor-agent",
      source: "cursor",
    });
    assert.equal(report.record_count, 3);
    assert.equal(report.next_cursor, "msg-2");
  });

  it("keeps empty chat nodes out of messages and preserves unknown types as activity", () => {
    const { classifyCursorRecord } = require("../dist/cursor-agent-poll-connector");
    assert.equal(
      classifyCursorMessage({ id: "x", type: "user_message", text: "  " }),
      undefined,
    );
    assert.equal(
      classifyCursorMessage({ id: "x", type: "tool_call", text: "read" }),
      undefined,
    );
    const activity = classifyCursorRecord({ id: "x", type: "tool_call", text: "read" });
    assert.equal(activity.record_type, "activity");
    assert.equal(activity.purpose, "tool");
    assert.equal(activity.native_type, "tool_call");
    assert.equal(activity.text, "read");
  });

  it("keeps markdown line breaks so Inbox can render headings and tables", () => {
    const markdown = [
      "## 先看结论",
      "",
      "| 法律 | 何时生效 |",
      "| ---- | ---- |",
      "| 《国防动员法》修订 | 2026年10月1日 |",
      "",
      "- 职工医保参保仍是法定义务",
    ].join("\n");
    const mapped = classifyCursorMessage({
      id: "a1",
      type: "assistant_message",
      text: `${markdown}\n\n\n`,
    });
    assert.equal(mapped?.text, markdown);
  });

  it("revises the last assistant on a later poll so flattened markdown can heal", async () => {
    const markdown = "## 先看结论\n\n| 法律 | 何时生效 |\n| ---- | ---- |\n| 国防动员法 | 2026年10月1日 |";
    const connector = createConnector({
      async getAgent() {
        return agent();
      },
      async getConversation() {
        return {
          id: "bc-1",
          messages: [
            { id: "msg-1", type: "user_message", text: "分析一下" },
            { id: "msg-2", type: "assistant_message", text: markdown },
          ],
        };
      },
    });
    const result = await connector.poll({ value: "msg-2" });
    const revised = result.batch.records.find((record) => record.operation === "revise");
    assert.equal(revised?.external_id, "bc-1:msg-2");
    const body = revised?.content.find((part) => part.role === "body")?.text;
    assert.equal(body, markdown);
  });

  it("stamps turns at poll time in conversation order, not agent createdAt", async () => {
    const connector = createConnector({
      async getAgent() {
        return agent();
      },
      async getConversation() {
        return { id: "bc-1", messages: messages() };
      },
    });
    const result = await connector.poll(null);
    assert.equal(result.batch.records[0].occurred_at, "2026-08-21T00:06:00.000Z");
    assert.equal(result.batch.records[1].occurred_at, "2026-08-21T00:06:00.001Z");
  });

  it("stamps a later page at poll time using the full conversation index", async () => {
    const connector = createConnector({
      async getAgent() {
        return agent();
      },
      async getConversation() {
        return {
          id: "bc-1",
          messages: [
            ...messages(),
            { id: "msg-3", type: "user_message", text: "Also add tests" },
            { id: "msg-4", type: "assistant_message", text: "Added tests" },
          ],
        };
      },
    });
    const result = await connector.poll({ value: "msg-2" });
    assert.equal(result.batch.records[0].external_id, "bc-1:msg-3");
    assert.equal(result.batch.records[0].occurred_at, "2026-08-21T00:06:00.002Z");
    assert.equal(result.batch.records[1].external_id, "bc-1:msg-4");
    assert.equal(result.batch.records[1].occurred_at, "2026-08-21T00:06:00.003Z");
  });

  it("keeps each assistant message with its own identity", async () => {
    const connector = createConnector({
      async getAgent() {
        return agent();
      },
      async getConversation() {
        return {
          id: "bc-1",
          messages: [
            { id: "msg-1", type: "user_message", text: "Where is the code?" },
            {
              id: "msg-2",
              type: "assistant_message",
              text: "I will look at the roadmap first.",
            },
            {
              id: "msg-3",
              type: "assistant_message",
              text: "The code is in the workspace.",
            },
          ],
        };
      },
    });
    const result = await connector.poll(null);
    const types = result.batch.records.map((record) => [
      record.operation,
      record.external_id,
    ]);
    assert.deepEqual(types, [
      ["create", "bc-1:msg-1"],
      ["create", "bc-1:msg-2"],
      ["create", "bc-1:msg-3"],
      ["create", "bc-1:ended.run-1"],
    ]);
    assert.equal(result.next_cursor, "msg-3");
    assert.equal(result.batch.records[1].occurred_at, "2026-08-21T00:06:00.001Z");
    const replay = await connector.poll({ value: "msg-3" });
    assert.equal(replay.batch.records[0].operation, "revise");
    assert.equal(replay.batch.records[0].external_id, "bc-1:msg-3");
    assert.equal(replay.batch.records[0].occurred_at, "2026-08-21T00:06:00.002Z");
  });

  it("ingests the in-flight assistant while the turn stays open", async () => {
    const connector = createConnector({
      async getAgent() {
        return agent({ status: "ACTIVE", latestRunId: "run-2" });
      },
      async getConversation() {
        return {
          id: "bc-1",
          messages: [
            ...messages(),
            { id: "msg-3", type: "user_message", text: "Also add tests" },
            {
              id: "msg-4",
              type: "assistant_message",
              text: "I am looking at the tests now.",
            },
          ],
        };
      },
    });
    const result = await connector.poll({ value: "msg-2" });
    assert.equal(result.batch.records[0].external_id, "bc-1:msg-3");
    assert.equal(result.batch.records[1].external_id, "bc-1:msg-4");
    assert.equal(
      result.batch.records.find((record) => record.type === "thread_status")?.external_id,
      "bc-1:working.run-2",
    );
    assert.equal(result.next_cursor, "msg-4");
  });

  it("records tool activity and the native failure detail", async () => {
    const connector = createConnector({
      async getAgent() {
        return agent({ status: "ERROR", error: "quota exceeded" });
      },
      async getConversation() {
        return {
          id: "bc-1",
          messages: [
            { id: "msg-1", type: "user_message", text: "Add a README" },
            { id: "msg-2", type: "tool_call", text: "glob", payload: { type: "glob" } },
          ],
        };
      },
    });
    const result = await connector.poll(null);
    assert.equal(result.batch.records[1].type, "activity");
    assert.equal(surface(result.batch.records[1]).purpose, "tool");
    assert.equal(surface(result.batch.records[1]).native_type, "tool_call");
    const ended = result.batch.records.find((record) => record.type === "thread_status");
    assert.equal(surface(ended).turn.ok, false);
    assert.equal(surface(ended).turn.reason, "quota exceeded");
  });

  it("revises activity when the same tool step later carries a result", async () => {
    let payload = { type: "glob", args: { pattern: "*" } };
    const connector = createConnector({
      async getAgent() {
        return agent({ status: "ACTIVE", latestRunId: "run-2" });
      },
      async getConversation() {
        return {
          id: "bc-1",
          messages: [
            { id: "msg-1", type: "user_message", text: "Find files" },
            { id: "msg-2", type: "toolCall", text: "glob", payload },
          ],
        };
      },
    });
    const first = await connector.poll(null);
    assert.equal(first.batch.records[1].type, "activity");
    payload = { type: "glob", result: ["README.md"] };
    const second = await connector.poll({ value: "msg-2" });
    const revised = second.batch.records.find((record) => record.external_id === "bc-1:msg-2");
    assert.equal(revised.operation, "revise");
    assert.equal(revised.type, "activity");
  });

  it("keeps the source request id on the latest turn", async () => {
    const connector = createConnector({
      async getAgent() {
        return agent({ requestId: "req-9" });
      },
      async getConversation() {
        return { id: "bc-1", messages: messages() };
      },
    });
    const result = await connector.poll(null);
    assert.equal(surface(result.batch.records[0]).request_id, "req-9");
    assert.equal(surface(result.batch.records[1]).request_id, "req-9");
    assert.equal(
      surface(result.batch.records.find((record) => record.type === "thread_status")).request_id,
      "req-9",
    );
  });

  it("keeps an oversized activity payload as an attachment", async () => {
    const payload = { type: "glob", blob: "x".repeat(9000) };
    const connector = createConnector({
      async getAgent() {
        return agent();
      },
      async getConversation() {
        return {
          id: "bc-1",
          messages: [
            { id: "msg-1", type: "user_message", text: "Find files" },
            { id: "msg-2", type: "toolCall", text: "glob", payload },
          ],
        };
      },
    });
    const result = await connector.poll(null);
    const activity = result.batch.records[1];
    assert.equal(activity.type, "activity");
    assert.equal(activity.attrs.payload.retained, false);
    assert.equal(activity.attrs.payload.reason, "truncated");
    assert.equal(activity.attrs.payload.content_part, "source.json");
    const attachment = activity.content.find((part) => part.role === "attachment");
    assert.equal(attachment.source_filename, "source.json");
    assert.match(Buffer.from(attachment.bytes).toString("utf8"), /"blob":"x{20}/);
  });

  it("keeps local SDK turn ids on the same inbox conversation as the agent", async () => {
    const agentId = "agent-90c1d4ef-ad4c-4e48-a6bb-bb9ad3baca92";
    const connector = new CursorAgentPollConnector(
      {
        async getAgent() {
          return {
            id: agentId,
            name: "hi",
            status: "IDLE",
            createdAt: "2026-08-21T00:00:00.000Z",
            updatedAt: "2026-08-21T00:05:00.000Z",
            latestRunId: "run-1",
          };
        },
        async getConversation() {
          return {
            id: agentId,
            messages: [
              {
                id: `${agentId}:0:user`,
                type: "user_message",
                text: "hi",
              },
              {
                id: `${agentId}:0:assistant:1`,
                type: "assistant_message",
                text: "你好",
              },
            ],
          };
        },
      },
      {
        connector_id: "cursor-agent",
        org_id: "local-owner",
        agent_id: agentId,
        now: () => "2026-08-21T00:06:00.000Z",
      },
    );
    const result = await connector.poll(null);
    const thread = `cursor:${agentId}`;
    assert.equal(conversationId("cursor", result.batch.records[0].external_id), thread);
    assert.equal(conversationId("cursor", result.batch.records[1].external_id), thread);
    assert.equal(conversationId("cursor", result.batch.records[2].external_id), thread);
  });
});
