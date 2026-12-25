const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const {
  cursorClientToolInstruction,
  cursorScheduleInstruction,
  listCursorContextTools,
} = require("../dist/cursor-context");

describe("cursor context tools", () => {
  it("lists tools with the run token and detects client and schedule tools", async () => {
    const tools = await listCursorContextTools(
      { url: "http://127.0.0.1:9/mcp", run_token: "tok-1" },
      async (_url, init) => {
        assert.equal(init.headers.authorization, "Bearer tok-1");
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
    assert.match(cursorClientToolInstruction({ tools }), /send_message/);
    assert.match(cursorScheduleInstruction({ tools }), /regenic-context/);
  });

  it("does not invent tools when the list call fails", async () => {
    const tools = await listCursorContextTools(
      { url: "http://127.0.0.1:9/mcp", run_token: "tok-1" },
      async () => {
        throw new Error("offline");
      },
    );
    assert.deepEqual(tools, { names: [], schedule: false, client: false });
    assert.equal(cursorClientToolInstruction({ tools }), "");
    assert.match(cursorScheduleInstruction({ tools }), /unavailable/);
  });
});
