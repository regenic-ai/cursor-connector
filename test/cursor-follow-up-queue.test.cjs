const assert = require("node:assert/strict");
const { afterEach, describe, it } = require("node:test");
const { cursorLocalClient } = require("../dist/cursor-local-client");
const {
  resetCursorLocalClientStateForTests,
  setCursorLocalClientForTests,
  setCursorSdkModuleForTests,
} = require("../dist/cursor-local-client");
const { setCursorAgentCwdMapForTests } = require("../dist/cursor-local-cwd");
const { setCursorAgentStateForTests } = require("../dist/cursor-agent-state");
const {
  enqueueCursorPendingSend,
  listCursorPendingSends,
  setCursorPendingSendsForTests,
} = require("../dist/cursor-pending-sends");
const { setCursorRequestRunsForTests } = require("../dist/cursor-request-runs");

const AGENT_ID = "agent-00000000-0000-4000-8000-000000000099";
setCursorAgentStateForTests({});

function fakeSdk(options = {}) {
  const sends = [];
  const resumes = [];
  let waitGate = Promise.resolve();
  let releaseWait = () => undefined;
  if (options.hangWait) {
    waitGate = new Promise((resolve) => {
      releaseWait = resolve;
    });
  }
  const agent = {
    agentId: AGENT_ID,
    async send(text, sendOptions) {
      sends.push({ text, options: sendOptions });
      if (typeof options.sendImpl === "function") {
        return options.sendImpl(text, sendOptions);
      }
      return {
        id: `run-${sends.length}`,
        async wait() {
          await waitGate;
        },
        async *stream() {
          if (typeof options.streamImpl === "function") {
            yield* options.streamImpl(text, sends.length);
          }
        },
      };
    },
  };
  return {
    sends,
    resumes,
    releaseWait,
    Agent: {
      async create() {
        return agent;
      },
      async resume(id) {
        resumes.push(id);
        return agent;
      },
      async get() {
        return { status: options.status ?? "IDLE", cwd: "/tmp/ws" };
      },
      ...(options.persistRuns
        ? {
            async listRuns() {
              return {
                items: sends.map((_, index) => ({
                  id: `run-${index + 1}`,
                  status: "finished",
                  createdAt: index + 1,
                })),
              };
            },
          }
        : {}),
      messages: {
        async list() {
          return options.messages ?? [];
        },
      },
    },
  };
}

async function eventually(check, timeoutMs = 1000) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeoutMs) {
    try {
      return await check();
    } catch (error) {
      last = error;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
  }
  throw last;
}

describe("cursor follow-up queue", () => {
  const { beforeEach } = require("node:test");
  beforeEach(() => {
    setCursorAgentStateForTests({});
  });
  afterEach(() => {
    setCursorSdkModuleForTests();
    setCursorLocalClientForTests();
    resetCursorLocalClientStateForTests();
    setCursorPendingSendsForTests();
    setCursorRequestRunsForTests();
    setCursorAgentCwdMapForTests();
    setCursorAgentStateForTests({});
  });

  it("consumes a newly created reservation once and cancels only the queued request", async () => {
    const sdk = fakeSdk({ status: "ACTIVE", hangWait: true });
    setCursorSdkModuleForTests(sdk);
    setCursorPendingSendsForTests({});
    setCursorRequestRunsForTests({});
    setCursorAgentCwdMapForTests({});
    const client = cursorLocalClient();
    const base = { apiKey: "key", cwd: "/tmp/ws" };
    const { agentId } = await client.create(base);
    const send = key => client.send({ ...base, agentId, text: key, idempotencyKey: key });
    await send("initial");
    await send("cancel-me");
    await send("keep");
    assert.deepEqual(sdk.sends.map(s => s.text), ["initial"]);
    assert.equal((await client.readRequestRun({ ...base, agentId, requestId: "initial" })).state, "running");
    await assert.rejects(client.cancel({ agentId, requestId: "unknown" }), /another request/);
    await client.cancel({ agentId, requestId: "cancel-me" });
    assert.deepEqual(listCursorPendingSends(agentId).map(p => p.text), ["keep"]);
    sdk.releaseWait();
    await eventually(() => assert.deepEqual(sdk.sends.map(s => s.text), ["initial", "keep"]));
  });

  it("queues a follow-up when inspect says ACTIVE and does not resume or send", async () => {
    const sdk = fakeSdk({ status: "ACTIVE" });
    setCursorSdkModuleForTests(sdk);
    setCursorPendingSendsForTests({});
    setCursorRequestRunsForTests({});
    setCursorAgentCwdMapForTests({ [AGENT_ID]: "/tmp/ws" });
    const receipt = await cursorLocalClient().send({
      apiKey: "key-1",
      agentId: AGENT_ID,
      text: "follow up later",
      cwd: "/tmp/ws",
      idempotencyKey: "prompt-queue",
    });
    assert.equal(typeof receipt.id, "string");
    assert.equal(receipt.id.length > 0, true);
    assert.deepEqual(sdk.resumes, []);
    assert.deepEqual(sdk.sends, []);
    assert.deepEqual(
      listCursorPendingSends(AGENT_ID).map((item) => ({
        text: item.text,
        idempotencyKey: item.idempotencyKey,
      })),
      [{ text: "follow up later", idempotencyKey: "prompt-queue" }],
    );
  });

  it("queues when the SDK reports busy instead of forcing the live run", async () => {
    const sdk = fakeSdk({
      async sendImpl() {
        const error = new Error("already has an active run");
        error.name = "AgentBusyError";
        throw error;
      },
    });
    setCursorSdkModuleForTests(sdk);
    setCursorPendingSendsForTests({});
    setCursorAgentCwdMapForTests({ [AGENT_ID]: "/tmp/ws" });
    const receipt = await cursorLocalClient().send({
      apiKey: "key-1",
      agentId: AGENT_ID,
      text: "do not force",
      cwd: "/tmp/ws",
    });
    assert.equal(sdk.sends.length, 1);
    assert.equal(sdk.sends[0].options?.local?.force, undefined);
    assert.deepEqual(
      listCursorPendingSends(AGENT_ID).map((item) => item.text),
      ["do not force"],
    );
    assert.equal(receipt.id.length > 0, true);
    const agent = await cursorLocalClient().getAgent({
      apiKey: "key-1",
      agentId: AGENT_ID,
      cwd: "/tmp/ws",
    });
    assert.equal(agent.status, "IDLE");
    assert.equal(agent.error, undefined);
  });

  it("does not flush on getAgent; flushPending starts only one queued follow-up", async () => {
    const sdk = fakeSdk({ hangWait: true });
    setCursorSdkModuleForTests(sdk);
    setCursorPendingSendsForTests({});
    setCursorAgentCwdMapForTests({ [AGENT_ID]: "/tmp/ws" });
    enqueueCursorPendingSend({
      id: "rpc-1",
      agentId: AGENT_ID,
      text: "first queued",
      cwd: "/tmp/ws",
    });
    enqueueCursorPendingSend({
      id: "rpc-2",
      agentId: AGENT_ID,
      text: "second queued",
      cwd: "/tmp/ws",
    });
    const agent = await cursorLocalClient().getAgent({
      apiKey: "key-1",
      agentId: AGENT_ID,
      cwd: "/tmp/ws",
    });
    assert.equal(agent.status, "IDLE");
    assert.deepEqual(sdk.sends, []);
    assert.equal(listCursorPendingSends(AGENT_ID).length, 2);
    await cursorLocalClient().flushPending({
      apiKey: "key-1",
      agentId: AGENT_ID,
      cwd: "/tmp/ws",
    });
    assert.deepEqual(
      sdk.sends.map((item) => item.text),
      ["first queued"],
    );
    assert.deepEqual(
      listCursorPendingSends(AGENT_ID).map((item) => item.text),
      ["second queued"],
    );
    sdk.releaseWait();
  });

  it("flushes one queued follow-up after the live run finishes wait", async () => {
    const sdk = fakeSdk({ hangWait: true });
    setCursorSdkModuleForTests(sdk);
    setCursorPendingSendsForTests({});
    setCursorAgentCwdMapForTests({ [AGENT_ID]: "/tmp/ws" });
    await cursorLocalClient().send({
      apiKey: "key-1",
      agentId: AGENT_ID,
      text: "start long job",
      cwd: "/tmp/ws",
    });
    await cursorLocalClient().send({
      apiKey: "key-1",
      agentId: AGENT_ID,
      text: "hold until idle",
      cwd: "/tmp/ws",
    });
    assert.deepEqual(
      sdk.sends.map((item) => item.text),
      ["start long job"],
    );
    assert.deepEqual(
      listCursorPendingSends(AGENT_ID).map((item) => item.text),
      ["hold until idle"],
    );
    sdk.releaseWait();
    await eventually(() => {
      assert.deepEqual(
        sdk.sends.map((item) => item.text),
        ["start long job", "hold until idle"],
      );
      assert.deepEqual(listCursorPendingSends(AGENT_ID), []);
    });
  });

  it("keeps the kernel request id when a queued follow-up is flushed", async () => {
    const sdk = fakeSdk({ hangWait: true });
    setCursorSdkModuleForTests(sdk);
    setCursorPendingSendsForTests({});
    setCursorRequestRunsForTests({});
    setCursorAgentCwdMapForTests({ [AGENT_ID]: "/tmp/ws" });
    await cursorLocalClient().send({
      apiKey: "key-1",
      agentId: AGENT_ID,
      text: "start long job",
      cwd: "/tmp/ws",
    });
    await cursorLocalClient().send({
      apiKey: "key-1",
      agentId: AGENT_ID,
      text: "hold until idle",
      cwd: "/tmp/ws",
      idempotencyKey: "prompt-flush",
    });
    sdk.releaseWait();
    await eventually(() => {
      assert.equal(sdk.sends.length, 2);
      assert.equal(sdk.sends[1].options?.idempotencyKey, "prompt-flush");
    });
    const proven = await cursorLocalClient().readRequestRun({
      apiKey: "key-1",
      agentId: AGENT_ID,
      requestId: "prompt-flush",
      cwd: "/tmp/ws",
    });
    assert.equal(proven?.runId, "run-2");
  });

  it("retries the same request after a send fails before any run is bound", async () => {
    let attempts = 0;
    const sdk = fakeSdk({
      async sendImpl() {
        attempts += 1;
        if (attempts === 1) {
          throw new Error("network down");
        }
        return {
          id: "run-retry",
          async wait() {},
          async *stream() {},
        };
      },
    });
    setCursorSdkModuleForTests(sdk);
    setCursorPendingSendsForTests({});
    setCursorRequestRunsForTests({});
    setCursorAgentCwdMapForTests({ [AGENT_ID]: "/tmp/ws" });
    await assert.rejects(
      () => cursorLocalClient().send({
        apiKey: "key-1",
        agentId: AGENT_ID,
        text: "first try",
        cwd: "/tmp/ws",
        idempotencyKey: "prompt-retry",
      }),
      /network down/,
    );
    const receipt = await cursorLocalClient().send({
      apiKey: "key-1",
      agentId: AGENT_ID,
      text: "first try",
      cwd: "/tmp/ws",
      idempotencyKey: "prompt-retry",
    });
    assert.equal(receipt.id, "run-retry");
    assert.equal(sdk.sends.length, 2);
    const observed = await cursorLocalClient().readRequestRun({
      apiKey: "key-1",
      agentId: AGENT_ID,
      requestId: "prompt-retry",
      cwd: "/tmp/ws",
    });
    assert.equal(observed?.runId, "run-retry");
  });

  it("keeps the request open after a client tool ends the native run", async () => {
    const sdk = fakeSdk({
      streamImpl: async function* streamImpl(_text, attempt) {
        if (attempt === 1) {
          yield {
            type: "tool_call",
            call_id: "call-ask",
            name: "mcp",
            status: "completed",
            args: { toolName: "ask_user" },
          };
        }
      },
    });
    setCursorSdkModuleForTests(sdk);
    setCursorPendingSendsForTests({});
    setCursorRequestRunsForTests({});
    setCursorAgentCwdMapForTests({ [AGENT_ID]: "/tmp/ws" });
    await cursorLocalClient().send({
      apiKey: "key-1",
      agentId: AGENT_ID,
      text: "need a decision",
      cwd: "/tmp/ws",
      idempotencyKey: "prompt-tool",
    });
    await eventually(async () => {
      const paused = await cursorLocalClient().readRequestRun({
        apiKey: "key-1",
        agentId: AGENT_ID,
        requestId: "prompt-tool",
        cwd: "/tmp/ws",
      });
      assert.equal(paused?.state, "queued");
    });
    await cursorLocalClient().send({
      apiKey: "key-1",
      agentId: AGENT_ID,
      text: "tool result",
      cwd: "/tmp/ws",
      idempotencyKey: "prompt-tool",
    });
    await eventually(async () => {
      const proven = await cursorLocalClient().readRequestRun({
        apiKey: "key-1",
        agentId: AGENT_ID,
        requestId: "prompt-tool",
        cwd: "/tmp/ws",
      });
      assert.equal(proven?.state, "finished");
      assert.equal(proven?.runId, "run-2");
    });
  });

  it("queues a client-tool result while the bound run is still running", async () => {
    const sdk = fakeSdk({ hangWait: true });
    setCursorSdkModuleForTests(sdk);
    setCursorPendingSendsForTests({});
    setCursorRequestRunsForTests({});
    setCursorAgentCwdMapForTests({ [AGENT_ID]: "/tmp/ws" });
    await cursorLocalClient().send({
      apiKey: "key-1",
      agentId: AGENT_ID,
      text: "need a decision",
      cwd: "/tmp/ws",
      idempotencyKey: "prompt-tool",
    });
    const replay = await cursorLocalClient().send({
      apiKey: "key-1",
      agentId: AGENT_ID,
      text: "need a decision",
      cwd: "/tmp/ws",
      idempotencyKey: "prompt-tool",
    });
    assert.equal(replay.id, "run-1");
    assert.equal(sdk.sends.length, 1);
    await cursorLocalClient().send({
      apiKey: "key-1",
      agentId: AGENT_ID,
      text: "tool result",
      cwd: "/tmp/ws",
      idempotencyKey: "prompt-tool",
    });
    assert.equal(sdk.sends.length, 1);
    assert.deepEqual(
      listCursorPendingSends(AGENT_ID).map((item) => item.text),
      ["tool result"],
    );
    sdk.releaseWait();
    await eventually(() => {
      assert.deepEqual(
        sdk.sends.map((item) => item.text),
        ["need a decision", "tool result"],
      );
    });
  });

  it("keeps the request open when the stream missed the client tool", async () => {
    const sdk = fakeSdk({
      messages: [
        {
          type: "user",
          uuid: "turn-1",
          agent_id: AGENT_ID,
          message: {
            agentConversationTurn: {
              userMessage: { text: "need a decision" },
              steps: [
                { type: "toolCall", message: { type: "ask_user", name: "ask_user" } },
              ],
            },
          },
        },
      ],
    });
    setCursorSdkModuleForTests(sdk);
    setCursorPendingSendsForTests({});
    setCursorRequestRunsForTests({});
    setCursorAgentCwdMapForTests({ [AGENT_ID]: "/tmp/ws" });
    await cursorLocalClient().send({
      apiKey: "key-1",
      agentId: AGENT_ID,
      text: "need a decision",
      cwd: "/tmp/ws",
      idempotencyKey: "prompt-missed",
    });
    await eventually(async () => {
      const paused = await cursorLocalClient().readRequestRun({
        apiKey: "key-1",
        agentId: AGENT_ID,
        requestId: "prompt-missed",
        cwd: "/tmp/ws",
      });
      assert.equal(paused?.state, "queued");
    });
  });

  it("records a client tool even when the stream event has no call id", async () => {
    const sdk = fakeSdk({
      streamImpl: async function* streamImpl() {
        yield {
          type: "tool_call",
          name: "mcp",
          status: "completed",
          args: { toolName: "ask_user" },
        };
      },
    });
    setCursorSdkModuleForTests(sdk);
    setCursorPendingSendsForTests({});
    setCursorRequestRunsForTests({});
    setCursorAgentCwdMapForTests({ [AGENT_ID]: "/tmp/ws" });
    await cursorLocalClient().send({
      apiKey: "key-1",
      agentId: AGENT_ID,
      text: "need a decision",
      cwd: "/tmp/ws",
      idempotencyKey: "prompt-nocall",
    });
    await eventually(async () => {
      const paused = await cursorLocalClient().readRequestRun({
        apiKey: "key-1",
        agentId: AGENT_ID,
        requestId: "prompt-nocall",
        cwd: "/tmp/ws",
      });
      assert.equal(paused?.state, "queued");
    });
  });

  it("does not reopen a finished request because a later turn called a client tool", async () => {
    const sdk = fakeSdk({
      persistRuns: true,
      messages: [
        {
          type: "user",
          uuid: "turn-1",
          agent_id: AGENT_ID,
          message: {
            agentConversationTurn: {
              userMessage: { text: "first request" },
              steps: [
                { type: "assistantMessage", message: { text: "done" } },
              ],
            },
          },
        },
        {
          type: "user",
          uuid: "turn-2",
          agent_id: AGENT_ID,
          message: {
            agentConversationTurn: {
              userMessage: { text: "later request" },
              steps: [
                { type: "toolCall", message: { type: "ask_user", name: "ask_user" } },
              ],
            },
          },
        },
      ],
    });
    setCursorSdkModuleForTests(sdk);
    setCursorPendingSendsForTests({});
    setCursorRequestRunsForTests({});
    setCursorAgentCwdMapForTests({ [AGENT_ID]: "/tmp/ws" });
    await cursorLocalClient().send({
      apiKey: "key-1",
      agentId: AGENT_ID,
      text: "first request",
      cwd: "/tmp/ws",
      idempotencyKey: "prompt-first",
    });
    await eventually(async () => {
      const finished = await cursorLocalClient().readRequestRun({
        apiKey: "key-1",
        agentId: AGENT_ID,
        requestId: "prompt-first",
        cwd: "/tmp/ws",
      });
      assert.equal(finished?.state, "finished");
    });
    resetCursorLocalClientStateForTests();
    const observed = await cursorLocalClient().readRequestRun({
      apiKey: "key-1",
      agentId: AGENT_ID,
      requestId: "prompt-first",
      cwd: "/tmp/ws",
    });
    assert.equal(observed?.state, "finished");
    assert.equal(observed?.runId, "run-1");
  });

  it("holds a queued steer until the client-tool result is sent", async () => {
    const sdk = fakeSdk({
      hangWait: true,
      streamImpl: async function* streamImpl(_text, attempt) {
        if (attempt === 1) {
          yield {
            type: "tool_call",
            call_id: "call-ask",
            name: "mcp",
            status: "completed",
            args: { toolName: "ask_user" },
          };
        }
      },
    });
    setCursorSdkModuleForTests(sdk);
    setCursorPendingSendsForTests({});
    setCursorRequestRunsForTests({});
    setCursorAgentCwdMapForTests({ [AGENT_ID]: "/tmp/ws" });
    await cursorLocalClient().send({
      apiKey: "key-1",
      agentId: AGENT_ID,
      text: "need a decision",
      cwd: "/tmp/ws",
      idempotencyKey: "prompt-tool",
    });
    await cursorLocalClient().send({
      apiKey: "key-1",
      agentId: AGENT_ID,
      text: "also check the logs",
      cwd: "/tmp/ws",
      idempotencyKey: "prompt-steer",
    });
    sdk.releaseWait();
    await eventually(async () => {
      const paused = await cursorLocalClient().readRequestRun({
        apiKey: "key-1",
        agentId: AGENT_ID,
        requestId: "prompt-tool",
        cwd: "/tmp/ws",
      });
      assert.equal(paused?.state, "queued");
    });
    await cursorLocalClient().flushPending({
      apiKey: "key-1",
      agentId: AGENT_ID,
      cwd: "/tmp/ws",
    });
    assert.deepEqual(
      sdk.sends.map((item) => item.text),
      ["need a decision"],
    );
    assert.deepEqual(
      listCursorPendingSends(AGENT_ID).map((item) => item.text),
      ["also check the logs"],
    );
    await cursorLocalClient().send({
      apiKey: "key-1",
      agentId: AGENT_ID,
      text: "tool result",
      cwd: "/tmp/ws",
      idempotencyKey: "prompt-tool",
    });
    await eventually(() => {
      assert.deepEqual(
        sdk.sends.map((item) => item.text),
        ["need a decision", "tool result", "also check the logs"],
      );
    });
  });

  it("replays the same request text after the bound run has finished", async () => {
    const sdk = fakeSdk();
    setCursorSdkModuleForTests(sdk);
    setCursorPendingSendsForTests({});
    setCursorRequestRunsForTests({});
    setCursorAgentCwdMapForTests({ [AGENT_ID]: "/tmp/ws" });
    const first = await cursorLocalClient().send({
      apiKey: "key-1",
      agentId: AGENT_ID,
      text: "handle the ticket",
      cwd: "/tmp/ws",
      idempotencyKey: "prompt-same",
    });
    await eventually(async () => {
      const finished = await cursorLocalClient().readRequestRun({
        apiKey: "key-1",
        agentId: AGENT_ID,
        requestId: "prompt-same",
        cwd: "/tmp/ws",
      });
      assert.equal(finished?.state, "finished");
    });
    const retry = await cursorLocalClient().send({
      apiKey: "key-1",
      agentId: AGENT_ID,
      text: "handle the ticket",
      cwd: "/tmp/ws",
      idempotencyKey: "prompt-same",
    });
    assert.equal(retry.id, first.id);
    assert.equal(sdk.sends.length, 1);
  });

  it("does not treat a waiting string in another tool payload as a client-tool pause", async () => {
    const sdk = fakeSdk({
      messages: [
        {
          type: "user",
          uuid: "turn-1",
          agent_id: AGENT_ID,
          message: {
            agentConversationTurn: {
              userMessage: { text: "search the repo" },
              steps: [
                {
                  type: "toolCall",
                  message: {
                    type: "glob",
                    name: "glob",
                    result: { status: "waiting" },
                  },
                },
                { type: "assistantMessage", message: { text: "found it" } },
              ],
            },
          },
        },
      ],
    });
    setCursorSdkModuleForTests(sdk);
    setCursorPendingSendsForTests({});
    setCursorRequestRunsForTests({});
    setCursorAgentCwdMapForTests({ [AGENT_ID]: "/tmp/ws" });
    await cursorLocalClient().send({
      apiKey: "key-1",
      agentId: AGENT_ID,
      text: "search the repo",
      cwd: "/tmp/ws",
      idempotencyKey: "prompt-glob",
    });
    await eventually(async () => {
      const finished = await cursorLocalClient().readRequestRun({
        apiKey: "key-1",
        agentId: AGENT_ID,
        requestId: "prompt-glob",
        cwd: "/tmp/ws",
      });
      assert.equal(finished?.state, "finished");
    });
  });
});
