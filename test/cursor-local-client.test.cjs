const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { mapCursorSdkMessages } = require("../dist/cursor-local-client");

describe("mapCursorSdkMessages", () => {
  it("preserves tool names when saved SDK steps replace streaming events", () => {
    const items = mapCursorSdkMessages([{ type: "user", agent_id: "agent-one", uuid: "agent-one:1",
      message: { agentConversationTurn: { userMessage: { text: "go" }, steps: [
        { toolCall: { readToolCall: { args: { path: "example" } } } },
        { toolCall: { mcpToolCall: { args: { name: "regenic-context-ask_user" } } } },
      ] } },
    }]);
    assert.deepEqual(items.filter(item => item.type === "toolCall").map(item => item.text), ["read", "ask_user"]);
  });
  it("reads SDK Agent.messages.list envelopes, not Cloud Agent user_message rows", () => {
    const mapped = mapCursorSdkMessages([
      {
        type: "user",
        uuid: "u1",
        agent_id: "agent-local-1",
        message: {
          role: "user",
          content: [{ type: "text", text: "Fix the login bug" }],
        },
      },
      {
        type: "assistant",
        uuid: "a1",
        agent_id: "agent-local-1",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Looking at auth.ts" }],
        },
      },
    ]);
    assert.deepEqual(mapped, [
      { id: "u1", type: "user_message", text: "Fix the login bug" },
      { id: "a1", type: "assistant_message", text: "Looking at auth.ts" },
    ]);
  });

  it("unpacks local agentConversationTurn steps so pull can see the assistant reply", () => {
    const mapped = mapCursorSdkMessages([
      {
        type: "user",
        uuid: "agent-90c1d4ef-ad4c-4e48-a6bb-bb9ad3baca92:0",
        agent_id: "agent-90c1d4ef-ad4c-4e48-a6bb-bb9ad3baca92",
        message: {
          agentConversationTurn: {
            userMessage: { text: "hi" },
            steps: [
              { thinkingMessage: { text: "The user sent a greeting." } },
              {
                assistantMessage: {
                  text: "你好！有什么我可以帮你的吗？",
                },
              },
            ],
          },
        },
      },
    ]);
    assert.deepEqual(
      mapped.map((item) => ({ id: item.id, type: item.type, text: item.text })),
      [
        {
          id: "agent-90c1d4ef-ad4c-4e48-a6bb-bb9ad3baca92.0.user",
          type: "user_message",
          text: "hi",
        },
        {
          id: "agent-90c1d4ef-ad4c-4e48-a6bb-bb9ad3baca92.0.thinking.0",
          type: "thinkingMessage",
          text: "The user sent a greeting.",
        },
        {
          id: "agent-90c1d4ef-ad4c-4e48-a6bb-bb9ad3baca92.0.assistant.0",
          type: "assistant_message",
          text: "你好！有什么我可以帮你的吗？",
        },
      ],
    );
  });

  it("keeps thinking, tool calls, and each assistant message in a turn", () => {
    const mapped = mapCursorSdkMessages([
      {
        type: "user",
        uuid: "agent-55d724f2-4685-4cc3-891b-1d860f01941d:0",
        agent_id: "agent-55d724f2-4685-4cc3-891b-1d860f01941d",
        message: {
          agentConversationTurn: {
            userMessage: { text: "帮我看下本机Regenic代码在哪里" },
            steps: [
              { type: "thinking", text: "I should inspect the workspace." },
              {
                type: "assistantMessage",
                message: { text: "我先确认本机工作区与仓库路径，再快速扫一下项目结构。" },
              },
              { type: "toolCall", message: { type: "glob", args: { pattern: "*" } } },
              {
                type: "assistantMessage",
                message: { text: "本机 Regenic 代码在这里：`/Users/bioby/Projects`" },
              },
            ],
          },
        },
      },
    ]);
    assert.deepEqual(
      mapped.map((item) => ({ id: item.id, type: item.type, text: item.text })),
      [
        { id: "agent-55d724f2-4685-4cc3-891b-1d860f01941d.0.user", type: "user_message", text: "帮我看下本机Regenic代码在哪里" },
        { id: "agent-55d724f2-4685-4cc3-891b-1d860f01941d.0.thinking.0", type: "thinking", text: "I should inspect the workspace." },
        { id: "agent-55d724f2-4685-4cc3-891b-1d860f01941d.0.assistant.0", type: "assistant_message", text: "我先确认本机工作区与仓库路径，再快速扫一下项目结构。" },
        { id: "agent-55d724f2-4685-4cc3-891b-1d860f01941d.0.tool.0", type: "toolCall", text: "glob" },
        { id: "agent-55d724f2-4685-4cc3-891b-1d860f01941d.0.assistant.1", type: "assistant_message", text: "本机 Regenic 代码在这里：`/Users/bioby/Projects`" },
      ],
    );
  });

  it("keeps a shell conversation turn as native activity", () => {
    const mapped = mapCursorSdkMessages([
      {
        type: "assistant",
        uuid: "agent-shell:0",
        agent_id: "agent-shell",
        message: {
          type: "shellConversationTurn",
          turn: {
            shellCommand: { command: "ls" },
            shellOutput: { stdout: "README.md\n", stderr: "", exitCode: 0 },
          },
        },
      },
    ]);
    assert.equal(mapped[0].id, "agent-shell:0");
    assert.equal(mapped[0].type, "shellConversationTurn");
    assert.equal(mapped[0].text, "ls");
    assert.equal(mapped[0].payload.message.turn.shellCommand.command, "ls");
  });

  it("drops messages that belong to another local agent", () => {
    const mapped = mapCursorSdkMessages(
      [
        {
          type: "user",
          uuid: "keep",
          agent_id: "agent-aaaa",
          message: { role: "user", content: [{ type: "text", text: "mine" }] },
        },
        {
          type: "user",
          uuid: "other",
          agent_id: "agent-bbbb",
          message: { role: "user", content: [{ type: "text", text: "theirs" }] },
        },
      ],
      "agent-aaaa",
    );
    assert.deepEqual(mapped, [{ id: "keep", type: "user_message", text: "mine" }]);
  });

  it("still reads Cloud Agent conversation nodes", () => {
    const mapped = mapCursorSdkMessages([
      { id: "msg-1", type: "user_message", text: "Add a README" },
    ]);
    assert.deepEqual(mapped, [
      { id: "msg-1", type: "user_message", text: "Add a README" },
    ]);
  });

  it("keeps assistant text from a live run when the store has not persisted yet", () => {
    const { withLiveAssistant, cursorModelSelection } = require("../dist/cursor-local-client");
    const merged = withLiveAssistant(
      [{ id: "u1", type: "user_message", text: "hello" }],
      { id: "run-1", status: "IDLE", assistantText: "Looking now." },
    );
    assert.equal(merged[1].type, "assistant_message");
    assert.equal(merged[1].text, "Looking now.");
    assert.deepEqual(cursorModelSelection("  gpt-5  "), { id: "gpt-5" });
    assert.equal(cursorModelSelection().id, "composer-2.5");
    const streaming = withLiveAssistant(
      [{ id: "u1", type: "user_message", text: "hello" }],
      { id: "run-1", status: "ACTIVE", assistantText: "Looking now." },
    );
    assert.equal(streaming[1].type, "assistant_message");
    assert.equal(streaming[1].text, "Looking now.");
    const failed = withLiveAssistant(
      [{ id: "u1", type: "user_message", text: "hello" }],
      { id: "run-1", status: "ERROR", assistantText: "quota exceeded", errorText: "quota exceeded" },
    );
    assert.equal(failed.length, 1);
  });
});

describe("cursor local client session state", () => {
  const { afterEach } = require("node:test");
  const {
    cursorLocalClient,
    resetCursorLocalClientStateForTests,
    setCursorSdkModuleForTests,
    watchCursorRun,
  } = require("../dist/cursor-local-client");
  const { setCursorAgentCwdMapForTests } = require("../dist/cursor-local-cwd");
  const { setCursorAgentStateForTests } = require("../dist/cursor-agent-state");
  const { cursorAgentDriver } = require("../dist/cursor-agent-driver");
  const AGENT_ID = "agent-00000000-0000-4000-8000-000000000077";
  setCursorAgentStateForTests({});
  const MCP = {
    "regenic-context": {
      url: "http://127.0.0.1:9/mcp",
      headers: { Authorization: "Bearer agent-key-1" },
    },
  };

  let releaseWait = () => undefined;
  let releaseConversation = () => undefined;

  afterEach(() => {
    releaseWait();
    releaseWait = () => undefined;
    releaseConversation();
    releaseConversation = () => undefined;
    setCursorSdkModuleForTests();
    resetCursorLocalClientStateForTests();
    setCursorAgentCwdMapForTests();
    setCursorAgentStateForTests({});
  });

  function fakeSdk(options = {}) {
    const created = [];
    const resumed = [];
    const cancelled = [];
    const listeners = [];
    let waitGate = Promise.resolve();
    if (options.hangWait) {
      waitGate = new Promise((resolve) => {
        releaseWait = resolve;
      });
    }
    const run = {
      id: "run-live",
      requestId: options.requestId,
      status: options.runStatus ?? "running",
      error: options.runError,
      async wait() {
        await waitGate;
        return { id: "run-live", status: options.waitStatus ?? "finished" };
      },
      async *stream() {
        if (typeof options.streamImpl === "function") {
          yield* options.streamImpl();
        }
      },
      async conversation() {
        if (options.hangConversation) {
          await new Promise((resolve) => {
            releaseConversation = resolve;
          });
        }
        return options.conversation ?? [];
      },
      async cancel() {
        cancelled.push("live");
        if (options.hangCancel) {
          await new Promise(() => {});
        }
      },
      onDidChangeStatus(listener) {
        listeners.push(listener);
        return () => {
          const index = listeners.indexOf(listener);
          if (index >= 0) listeners.splice(index, 1);
        };
      },
    };
    const agent = {
      agentId: AGENT_ID,
      async send() {
        return run;
      },
    };
    return {
      created,
      resumed,
      cancelled,
      listeners,
      Agent: {
        async create(input) {
          created.push(input);
          return agent;
        },
        async resume(id, input) {
          resumed.push({ id, input });
          return agent;
        },
        async get() {
          throw new Error("Agent.get is cloud-only");
        },
        async listRuns() {
          return {
            items: options.runs ?? [{
              id: "run-stored",
              status: options.listedStatus ?? "finished",
              createdAt: 2,
              ...(options.requestId ? { requestId: options.requestId } : {}),
              ...(options.listedError ? { error: { message: options.listedError } } : {}),
            }],
          };
        },
        async cancelRun(runId) {
          cancelled.push(runId);
        },
        messages: {
          async list() {
            return options.messages ?? [];
          },
        },
      },
    };
  }

  it("persists session MCP and restores it when the agent is resumed", async () => {
    const sdk = fakeSdk();
    setCursorSdkModuleForTests(sdk);
    setCursorAgentCwdMapForTests({ [AGENT_ID]: "/tmp/ws" });
    setCursorAgentStateForTests({});
    await cursorLocalClient().create({
      apiKey: "key-1",
      cwd: "/tmp/ws",
      text: "start",
      mcpServers: MCP,
    });
    resetCursorLocalClientStateForTests();
    await cursorLocalClient().send({
      apiKey: "key-1",
      agentId: AGENT_ID,
      text: "continue",
      cwd: "/tmp/ws",
    });
    assert.equal(
      sdk.resumed[0].input.mcpServers["regenic-context"].headers.Authorization,
      "Bearer agent-key-1",
    );
  });

  it("cancels a live run without an API key and cancels after restart through listRuns", async () => {
    const live = fakeSdk();
    setCursorSdkModuleForTests(live);
    setCursorAgentCwdMapForTests({ [AGENT_ID]: "/tmp/ws" });
    setCursorAgentStateForTests({});
    await cursorLocalClient().create({
      apiKey: "key-1",
      cwd: "/tmp/ws",
      text: "start",
    });
    await cursorLocalClient().cancel({ agentId: AGENT_ID });
    assert.deepEqual(live.cancelled, ["live"]);

    resetCursorLocalClientStateForTests();
    const restarted = fakeSdk({ listedStatus: "running" });
    setCursorSdkModuleForTests(restarted);
    setCursorAgentCwdMapForTests({ [AGENT_ID]: "/tmp/ws" });
    await cursorLocalClient().cancel({ agentId: AGENT_ID, cwd: "/tmp/ws" });
    assert.deepEqual(restarted.cancelled, ["run-stored"]);
  });

  it("keeps the native failure detail after the live handle is gone", async () => {
    const sdk = fakeSdk({
      waitStatus: "error",
      listedStatus: "error",
      listedError: "quota exceeded",
    });
    setCursorSdkModuleForTests(sdk);
    setCursorAgentCwdMapForTests({ [AGENT_ID]: "/tmp/ws" });
    setCursorAgentStateForTests({});
    await cursorLocalClient().create({
      apiKey: "key-1",
      cwd: "/tmp/ws",
      text: "start",
    });
    await new Promise((resolve) => setImmediate(resolve));
    resetCursorLocalClientStateForTests();
    const agent = await cursorLocalClient().getAgent({
      apiKey: "key-1",
      agentId: AGENT_ID,
      cwd: "/tmp/ws",
    });
    assert.equal(agent.status, "ERROR");
    assert.equal(agent.error, "quota exceeded");
  });

  it("waits on the live run and falls back to polling when none is live", async () => {
    const sdk = fakeSdk();
    setCursorSdkModuleForTests(sdk);
    setCursorAgentCwdMapForTests({ [AGENT_ID]: "/tmp/ws" });
    setCursorAgentStateForTests({});
    assert.equal(
      cursorAgentDriver.waitThread(
        { id: "cursor-1" },
        { source: "cursor", target: AGENT_ID },
        {},
        {},
        () => undefined,
      ),
      undefined,
    );
    await cursorLocalClient().create({
      apiKey: "key-1",
      cwd: "/tmp/ws",
      text: "start",
    });
    const seen = [];
    const stop = watchCursorRun(AGENT_ID, () => seen.push("changed"));
    assert.equal(typeof stop, "function");
    sdk.listeners[0]("finished");
    assert.deepEqual(seen, ["changed"]);
    stop();
  });

  it("ingests in-flight assistant, thinking, and tools from the live stream", async () => {
    const sdk = fakeSdk({
      hangWait: true,
      hangConversation: true,
      requestId: "req-live",
      streamImpl: async function* streamImpl() {
        yield { type: "thinking", text: "Need the workspace." };
        yield {
          type: "tool_call",
          call_id: "call-1",
          name: "glob",
          status: "running",
          args: { pattern: "*" },
        };
        yield {
          type: "assistant",
          message: { role: "assistant", content: [{ type: "text", text: "Looking now." }] },
        };
      },
    });
    setCursorSdkModuleForTests(sdk);
    setCursorAgentCwdMapForTests({ [AGENT_ID]: "/tmp/ws" });
    setCursorAgentStateForTests({});
    await cursorLocalClient().create({
      apiKey: "key-1",
      cwd: "/tmp/ws",
      text: "start",
    });
    await new Promise((resolve) => setImmediate(resolve));
    const conversation = await Promise.race([
      cursorLocalClient().getConversation({
        apiKey: "key-1",
        agentId: AGENT_ID,
        cwd: "/tmp/ws",
      }),
      new Promise((_, reject) => {
        setTimeout(() => reject(new Error("poll waited on run.conversation()")), 500);
      }),
    ]);
    assert.deepEqual(
      conversation.messages.map((item) => ({
        id: item.id,
        type: item.type,
        text: item.text,
        request_id: item.request_id,
      })),
      [
        { id: `${AGENT_ID}.0.user`, type: "user_message", text: "start", request_id: "req-live" },
        { id: `${AGENT_ID}.0.thinking.0`, type: "thinkingMessage", text: "Need the workspace.", request_id: "req-live" },
        { id: `${AGENT_ID}.0.tool.0`, type: "toolCall", text: "glob", request_id: "req-live" },
        { id: `${AGENT_ID}.0.assistant.0`, type: "assistant_message", text: "Looking now.", request_id: "req-live" },
      ],
    );
  });

  it("reports the last stream event as progress and marks a dead owner as failed", async () => {
    const sdk = fakeSdk({
      hangWait: true,
      streamImpl: async function* stream() {
        yield {
          type: "tool_call",
          call_id: "call-1",
          name: "mcp",
          status: "running",
          args: { toolName: "search_conversations" },
        };
      },
    });
    setCursorSdkModuleForTests(sdk);
    setCursorAgentCwdMapForTests({ [AGENT_ID]: "/tmp/ws" });
    setCursorAgentStateForTests({});
    await cursorLocalClient().create({
      apiKey: "key-1",
      cwd: "/tmp/ws",
      text: "start",
    });
    await new Promise((resolve) => setImmediate(resolve));
    const live = await cursorLocalClient().getAgent({
      apiKey: "key-1",
      agentId: AGENT_ID,
      cwd: "/tmp/ws",
    });
    assert.equal(live.status, "ACTIVE");
    assert.equal(live.currentTool, "search_conversations");
    assert.equal(live.updatedAt, live.lastProgressAt);
    assert.notEqual(live.updatedAt, undefined);

    resetCursorLocalClientStateForTests();
    const restarted = fakeSdk({
      listedStatus: "running",
      runs: [{
        id: "run-stored",
        status: "running",
        createdAt: 2,
        owner: { pid: 99999999 },
      }],
    });
    setCursorSdkModuleForTests(restarted);
    setCursorAgentCwdMapForTests({ [AGENT_ID]: "/tmp/ws" });
    const orphan = await cursorLocalClient().getAgent({
      apiKey: "key-1",
      agentId: AGENT_ID,
      cwd: "/tmp/ws",
    });
    assert.equal(orphan.status, "ERROR");
    assert.equal(orphan.ownerAlive, false);
    assert.match(orphan.error, /执行进程已退出/);
  });

  it("stops a run when cancel does not return and reconnects on the next send", async () => {
    const previous = process.env.CURSOR_CANCEL_BUDGET_MS;
    process.env.CURSOR_CANCEL_BUDGET_MS = "80";
    const sdk = fakeSdk({ hangWait: true, hangCancel: true });
    setCursorSdkModuleForTests(sdk);
    setCursorAgentCwdMapForTests({ [AGENT_ID]: "/tmp/ws" });
    setCursorAgentStateForTests({});
    try {
      await cursorLocalClient().create({
        apiKey: "key-1",
        cwd: "/tmp/ws",
        text: "start",
      });
      const started = Date.now();
      await assert.rejects(cursorLocalClient().cancel({ agentId: AGENT_ID }), /尚未确认停止/);
      assert.ok(Date.now() - started < 1500);
      const stopped = await cursorLocalClient().getAgent({
        apiKey: "key-1",
        agentId: AGENT_ID,
        cwd: "/tmp/ws",
      });
      assert.equal(stopped.status, "ERROR");
      assert.match(stopped.error, /取消没有返回/);
      await cursorLocalClient().send({
        apiKey: "key-1",
        agentId: AGENT_ID,
        text: "continue",
        cwd: "/tmp/ws",
      });
      assert.equal(sdk.resumed.length, 1);
      const resumed = await cursorLocalClient().getAgent({
        apiKey: "key-1",
        agentId: AGENT_ID,
        cwd: "/tmp/ws",
      });
      assert.equal(resumed.status, "ACTIVE");
    } finally {
      if (previous === undefined) delete process.env.CURSOR_CANCEL_BUDGET_MS;
      else process.env.CURSOR_CANCEL_BUDGET_MS = previous;
    }
  });
});
