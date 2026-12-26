const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const {
  cursorClientToolInstruction,
  cursorContextMcpServers,
  cursorScheduleInstruction,
  isCursorClientToolName,
  listCursorContextTools,
} = require("../dist/cursor-context");

describe("cursor context tools", () => {
  it("lists tools with the agent key and detects client and schedule tools", async () => {
    const tools = await listCursorContextTools(
      { url: "http://127.0.0.1:9/mcp", agent_key: "agent-key-1" },
      async (_url, init) => {
        assert.equal(init.headers.authorization, "Bearer agent-key-1");
        return {
          ok: true,
          async json() {
            return {
              result: {
                tools: [{ name: "send_message" }, { name: "create_schedule" }, { name: "list_schedules" }],
              },
            };
          },
        };
      },
    );
    assert.equal(tools.client, true);
    assert.equal(tools.schedule, true);
    assert.match(cursorClientToolInstruction({ tools, run_id: "run-1" }), /send_message/);
    assert.match(cursorScheduleInstruction({ tools, run_id: "run-1" }), /run_id "run-1"/);
    assert.equal(
      cursorContextMcpServers({ url: "http://127.0.0.1:9/mcp", agent_key: "agent-key-1" })["regenic-context"].headers.Authorization,
      "Bearer agent-key-1",
    );
  });

  it("does not invent tools when the list call fails", async () => {
    const tools = await listCursorContextTools(
      { url: "http://127.0.0.1:9/mcp", agent_key: "agent-key-1" },
      async () => {
        throw new Error("offline");
      },
    );
    assert.deepEqual(tools, { names: [], schedule: false, client: false });
    assert.equal(cursorClientToolInstruction({ tools }), "");
    assert.match(cursorScheduleInstruction({ tools }), /unavailable/);
  });

  it("recognizes bare and MCP-prefixed client tool names", () => {
    assert.equal(isCursorClientToolName("ask_user"), true);
    assert.equal(isCursorClientToolName("mcp_regenic-context_send_message"), true);
    assert.equal(isCursorClientToolName("glob"), false);
  });
});
