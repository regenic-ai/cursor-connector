const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const {
  composeCursorStdin,
  cursorTaskExecutor,
} = require("../dist");
const { setCursorLocalClientForTests } = require("../dist/cursor-local-client");

function ctx(overrides = {}) {
  return {
    org_id: "local-owner",
    env: { CURSOR_API_KEY: "key-1" },
    spawnSysout: async () => ({ source: "cursor", target: "agent-1" }),
    writeStdin: async () => undefined,
    listPrompts: async () => [],
    readTranscript: async () => null,
    ...overrides,
  };
}

describe("cursorTaskExecutor", () => {
  it("declares client tools, local workspace, and unproven output", () => {
    assert.equal(cursorTaskExecutor.catalog().executor_type, "cursor");
    assert.equal(cursorTaskExecutor.catalog().source, "cursor");
    assert.equal(cursorTaskExecutor.catalog().attach, "absentee");
    assert.equal(cursorTaskExecutor.capabilities().client_tools, true);
    assert.equal(cursorTaskExecutor.capabilities().local_workspace, true);
    assert.equal(cursorTaskExecutor.capabilities().mcp, true);
    assert.equal(cursorTaskExecutor.capabilities().wait, true);
    assert.equal(cursorTaskExecutor.capabilities().cancel, true);
    assert.equal(cursorTaskExecutor.capabilities().steer, false);
    assert.equal(cursorTaskExecutor.capabilities().output_proven, false);
    assert.equal(typeof cursorTaskExecutor.cancel, "function");
  });

  it("starts a session through the executor context, not a private HTTP client", async () => {
    const created = [];
    const sent = [];
    const handle = await cursorTaskExecutor.start(
      {
        work_item: { id: "w1", thread_id: "feishu:oc_1" },
        recipe: { id: "r1", executor_type: "cursor", executor_config: {} },
        evidence_text: "please handle the ticket",
      },
      ctx({
        spawnSysout: async () => {
          created.push("cursor:agent-1");
          return { source: "cursor", target: "agent-1" };
        },
        writeStdin: async (thread, text) => {
          sent.push(`${thread.source}:${thread.target}:${text}`);
        },
      }),
    );
    assert.equal(handle.status, "running");
    assert.equal(handle.agent_thread_id, "cursor:agent-1");
    assert.equal(created.length, 1);
    assert.match(sent[0], /please handle the ticket/);
  });

  it("attaches MCP and injects client-tool instructions when the run can self-serve", async () => {
    const spawned = [];
    const sent = [];
    const priorFetch = globalThis.fetch;
    globalThis.fetch = async () => ({
      ok: true,
      async json() {
        return {
          result: {
            tools: [
              { name: "ask_user" },
              { name: "send_message" },
              { name: "create_schedule" },
              { name: "list_schedules" },
            ],
          },
        };
      },
    });
    try {
      await cursorTaskExecutor.start(
        {
          mode: "interactive",
          work_item: {
            id: "w1",
            thread_id: "feishu:oc_1",
            record_class: "utterance",
            thread_facet: "chat",
          },
          recipe: { id: "r1", executor_type: "cursor", executor_config: {} },
          evidence_text: "inline history should not be sent",
          conversation: {
            current_line: "user: 帮我回一下",
            task: { thread_id: "feishu:oc_1", title: "回一下" },
            access: {
              url: "http://127.0.0.1:9/mcp",
              run_id: "run-1",
              run_token: "tok-1",
              agent_key: "agent-key-1",
            },
          },
        },
        ctx({
          writeWorkFiles: async () => ({ cwd: "/tmp/work-context/w1" }),
          sysoutSupportsMcp: async () => true,
          sysoutCreateWithTask: async () => true,
          spawnSysout: async (options) => {
            spawned.push(options);
            return { source: "cursor", target: "agent-1" };
          },
          writeStdin: async (_thread, text) => {
            sent.push(text);
          },
        }),
      );
    } finally {
      globalThis.fetch = priorFetch;
    }
    assert.equal(spawned[0].cwd, "/tmp/work-context/w1");
    assert.equal(spawned[0].mcp_servers["regenic-context"].headers.Authorization, "Bearer agent-key-1");
    assert.match(spawned[0].text, /Client tools \(ask_user, send_message\)/);
    assert.match(spawned[0].text, /Use only the regenic-context tools for recurring work/);
    assert.match(spawned[0].text, /run_id "run-1"/);
    assert.equal(sent.length, 0);
  });

  it("attaches MCP for an assistant run that brings its own context", async () => {
    const spawned = [];
    const priorFetch = globalThis.fetch;
    globalThis.fetch = async () => ({
      ok: true,
      async json() {
        return { result: { tools: [{ name: "send_message" }] } };
      },
    });
    try {
      await cursorTaskExecutor.start(
        {
          mode: "interactive",
          work_item: {
            id: "w1",
            thread_id: "system:app:1",
            record_class: "utterance",
            thread_facet: "chat",
          },
          recipe: { id: "r1", executor_type: "cursor", executor_config: {} },
          evidence_text: "帮我回一下",
          conversation: {
            current_line: "user: 帮我回一下",
            own_context: true,
            task: { thread_id: "system:app:1", title: "回一下" },
            access: {
              url: "http://127.0.0.1:9/mcp",
              run_id: "run-2",
              run_token: "tok-2",
              agent_key: "agent-key-1",
            },
          },
        },
        ctx({
          writeWorkFiles: async () => ({ cwd: "/tmp/unused" }),
          sysoutSupportsMcp: async () => true,
          sysoutCreateWithTask: async () => true,
          spawnSysout: async (options) => {
            spawned.push(options);
            return { source: "cursor", target: "agent-1" };
          },
        }),
      );
    } finally {
      globalThis.fetch = priorFetch;
    }
    assert.equal(spawned[0].mcp_servers["regenic-context"].headers.Authorization, "Bearer agent-key-1");
    assert.match(spawned[0].text, /Client tools \(send_message\)/);
    assert.match(spawned[0].text, /run_id "run-2"/);
  });

  it("keeps the session agent key on continue and names the new run", async () => {
    const sent = [];
    const priorFetch = globalThis.fetch;
    globalThis.fetch = async () => ({
      ok: true,
      async json() {
        return { result: { tools: [{ name: "send_message" }] } };
      },
    });
    try {
      await cursorTaskExecutor.start(
        {
          mode: "interactive",
          continue_thread_id: "cursor:agent-1",
          work_item: {
            id: "w1",
            thread_id: "system:app:1",
            record_class: "utterance",
            thread_facet: "chat",
          },
          recipe: { id: "r1", executor_type: "cursor", executor_config: {} },
          evidence_text: "继续",
          conversation: {
            own_context: true,
            task: { thread_id: "system:app:1" },
            access: {
              url: "http://127.0.0.1:9/mcp",
              run_id: "run-3",
              run_token: "tok-3",
              agent_key: "agent-key-1",
            },
          },
        },
        ctx({
          sysoutSupportsMcp: async () => true,
          writeStdin: async (_thread, text) => {
            sent.push(text);
          },
        }),
      );
    } finally {
      globalThis.fetch = priorFetch;
    }
    assert.match(sent[0], /run_id "run-3"/);
  });

  it("composes the task instruction ahead of the work evidence", () => {
    assert.equal(
      composeCursorStdin({
        prompt: "Reply with a decision.",
        evidence_text: "please handle the ticket",
      }),
      "Reply with a decision.\n\nWORK\nplease handle the ticket",
    );
  });

  it("cancels the bound Cursor session", async () => {
    const cancelled = [];
    setCursorLocalClientForTests({
      async create() {
        throw new Error("unused");
      },
      async send() {
        throw new Error("unused");
      },
      async getAgent() {
        return { id: "agent-1" };
      },
      async getConversation() {
        return { id: "agent-1", messages: [] };
      },
      async cancel(input) {
        cancelled.push(input.agentId);
      },
    });
    try {
      const handle = await cursorTaskExecutor.cancel(
        { id: "run-1", status: "running", agent_thread_id: "cursor:agent-1" },
        ctx({ env: {} }),
      );
      assert.deepEqual(cancelled, ["agent-1"]);
      assert.equal(handle.status, "cancelled");
      assert.equal(handle.result.kind, "error");
    } finally {
      setCursorLocalClientForTests();
    }
  });

  it("reports tool progress and fails a run whose owner process is gone", async () => {
    setCursorLocalClientForTests({
      async create() {
        throw new Error("unused");
      },
      async send() {
        throw new Error("unused");
      },
      async getAgent() {
        return {
          id: "agent-1",
          status: "ACTIVE",
          lastProgressAt: "2026-12-25T09:37:38.000Z",
          currentTool: "search_conversations",
          toolStartedAt: "2026-12-25T09:37:38.000Z",
          ownerAlive: true,
        };
      },
      async getConversation() {
        return { id: "agent-1", messages: [] };
      },
    });
    try {
      const running = await cursorTaskExecutor.status(
        { id: "run-1", status: "running", agent_thread_id: "cursor:agent-1" },
        ctx({
          readTranscript: async () => ({ kind: "system", activity: "working", turn: { state: "open" } }),
        }),
      );
      assert.equal(running.status, "running");
      assert.equal(running.progress.current_tool, "search_conversations");
      assert.equal(running.progress.last_progress_at, "2026-12-25T09:37:38.000Z");
    } finally {
      setCursorLocalClientForTests();
    }

    setCursorLocalClientForTests({
      async create() {
        throw new Error("unused");
      },
      async send() {
        throw new Error("unused");
      },
      async getAgent() {
        return {
          id: "agent-1",
          status: "ERROR",
          error: "执行进程已退出，这一轮没有完成。",
          ownerAlive: false,
        };
      },
      async getConversation() {
        return { id: "agent-1", messages: [] };
      },
    });
    try {
      const failed = await cursorTaskExecutor.status(
        { id: "run-1", status: "running", agent_thread_id: "cursor:agent-1" },
        ctx({
          readTranscript: async () => ({ kind: "system", activity: "working", turn: { state: "open" } }),
        }),
      );
      assert.equal(failed.status, "failed");
      assert.equal(failed.request_closed, true);
      assert.match(failed.result.reason, /执行进程已退出/);
    } finally {
      setCursorLocalClientForTests();
    }
  });

  it("refuses to cancel a run that has no Cursor session", async () => {
    await assert.rejects(
      () => cursorTaskExecutor.cancel({ id: "run-1", status: "running" }, ctx()),
      /without a session/,
    );
  });

  it("writes the first task after opening an empty session", async () => {
    const spawned = [];
    const sent = [];
    await cursorTaskExecutor.start(
      {
        work_item: { id: "w1", thread_id: "feishu:oc_1" },
        recipe: { id: "r1", executor_type: "cursor", executor_config: {} },
        evidence_text: "please handle the ticket",
      },
      ctx({
        sysoutCreateWithTask: async () => false,
        spawnSysout: async (options) => {
          spawned.push(options);
          return { source: "cursor", target: "agent-1" };
        },
        writeStdin: async (_thread, text) => {
          sent.push(text);
        },
      }),
    );
    assert.equal(spawned[0].text, undefined);
    assert.match(sent[0], /please handle the ticket/);
  });

  it("proves only the native run bound to the stored request", async () => {
    setCursorLocalClientForTests({
      async create() {
        throw new Error("unused");
      },
      async send() {
        throw new Error("unused");
      },
      async getAgent() {
        return { id: "agent-1" };
      },
      async getConversation() {
        return { id: "agent-1", messages: [] };
      },
      async readRequestRun(input) {
        if (input.requestId !== "prompt-1") return undefined;
        return { state: "finished", runId: "run-native", result: "明细已列出" };
      },
    });
    try {
      const proven = await cursorTaskExecutor.status(
        {
          id: "run-1",
          status: "running",
          agent_thread_id: "cursor:agent-1",
          checkpoint: { prompt_request_id: "prompt-1" },
        },
        ctx({
          readTranscript: async () => ({
            kind: "assistant",
            text: "上一轮的旧回答",
            turn: { state: "ended", ok: true },
          }),
        }),
      );
      assert.equal(proven.status, "completed");
      assert.equal(proven.output_proven, true);
      assert.equal(proven.result.summary, "明细已列出");

      const sessionOnly = await cursorTaskExecutor.status(
        {
          id: "run-2",
          status: "running",
          agent_thread_id: "cursor:agent-1",
          checkpoint: { prompt_request_id: "prompt-missing" },
        },
        ctx({
          readTranscript: async () => ({
            kind: "assistant",
            text: "上一轮的旧回答",
            turn: { state: "ended", ok: true },
          }),
        }),
      );
      assert.equal(sessionOnly.output_proven, undefined);
      assert.equal(sessionOnly.request_closed, undefined);
    } finally {
      setCursorLocalClientForTests();
    }
  });

  it("closes a failed native run without proving a body", async () => {
    setCursorLocalClientForTests({
      async create() {
        throw new Error("unused");
      },
      async send() {
        throw new Error("unused");
      },
      async getAgent() {
        return { id: "agent-1" };
      },
      async getConversation() {
        return { id: "agent-1", messages: [] };
      },
      async readRequestRun() {
        return { state: "error", runId: "run-fail", error: "provider down" };
      },
    });
    try {
      const handle = await cursorTaskExecutor.status(
        {
          id: "run-fail",
          status: "running",
          agent_thread_id: "cursor:agent-1",
          checkpoint: { prompt_request_id: "prompt-fail" },
        },
        ctx({
          readTranscript: async () => ({
            kind: "assistant",
            text: "provider down",
            turn: { state: "ended", ok: false, reason: "error" },
          }),
        }),
      );
      assert.equal(handle.status, "failed");
      assert.equal(handle.output_proven, undefined);
      assert.equal(handle.request_closed, true);
      assert.equal(handle.result.summary, "provider down");
    } finally {
      setCursorLocalClientForTests();
    }
  });

  it("keeps the stored request on a client-tool follow-up", async () => {
    const sent = [];
    setCursorLocalClientForTests({
      async create() {
        throw new Error("unused");
      },
      async send() {
        throw new Error("unused");
      },
      async getAgent() {
        return { id: "agent-1" };
      },
      async getConversation() {
        return { id: "agent-1", messages: [] };
      },
      async readRequestRun() {
        return { state: "queued" };
      },
    });
    try {
    await cursorTaskExecutor.resume(
      {
        run: {
          id: "run-1",
          status: "waiting_human",
          agent_thread_id: "cursor:agent-1",
          checkpoint: { prompt_request_id: "prompt-1" },
        },
        work_item: { id: "w1" },
        recipe: { id: "r1", executor_type: "cursor", executor_config: {} },
        input: "tool result",
      },
      ctx({
        writeStdin: async (_thread, text, options) => {
          sent.push({ text, options });
        },
      }),
    );
    assert.deepEqual(sent, [{ text: "tool result", options: { idempotency_key: "prompt-1" } }]);
    } finally {
      setCursorLocalClientForTests();
    }
  });

  it("does not prove a request while a client-tool follow-up is still outstanding", async () => {
    setCursorLocalClientForTests({
      async create() {
        throw new Error("unused");
      },
      async send() {
        throw new Error("unused");
      },
      async getAgent() {
        return { id: "agent-1", status: "IDLE" };
      },
      async getConversation() {
        return { id: "agent-1", messages: [] };
      },
      async readRequestRun() {
        return { state: "queued", runId: "run-tool" };
      },
    });
    try {
      const handle = await cursorTaskExecutor.status(
        {
          id: "run-1",
          status: "running",
          agent_thread_id: "cursor:agent-1",
          checkpoint: { prompt_request_id: "prompt-1" },
        },
        ctx({
          readTranscript: async () => ({
            kind: "assistant",
            text: "先问一下用户",
            turn: { state: "ended", ok: true },
          }),
        }),
      );
      assert.equal(handle.output_proven, undefined);
      assert.equal(handle.request_closed, undefined);
    } finally {
      setCursorLocalClientForTests();
    }
  });
});
