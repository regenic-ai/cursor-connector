import {
  WORK_CONTEXT_MCP_SERVER,
  type WorkContextAccess,
  type WorkMcpServer,
} from "@regenic/connector-contract";

export interface CursorDiscoveredTools {
  names: string[];
  schedule: boolean;
  client: boolean;
}

const CLIENT_TOOL_NAMES = new Set([
  "ask_user",
  "send_message",
  "start_task",
  "remember",
  "stay_quiet",
]);

/** Cursor may report the bare tool name or an MCP-prefixed one. */
export function isCursorClientToolName(name: string | undefined): boolean {
  const trimmed = name?.trim();
  if (!trimmed) return false;
  if (CLIENT_TOOL_NAMES.has(trimmed)) return true;
  for (const tool of CLIENT_TOOL_NAMES) {
    if (
      trimmed.endsWith(`_${tool}`)
      || trimmed.endsWith(`.${tool}`)
      || trimmed.endsWith(`/${tool}`)
      || trimmed.endsWith(`:${tool}`)
    ) {
      return true;
    }
  }
  return false;
}

const SCHEDULE_WRITE_TOOLS = new Set([
  "create_schedule",
  "update_schedule",
  "pause_schedule",
  "resume_schedule",
  "run_schedule",
  "retarget_schedule",
]);

/** Session MCP uses the agent key, which outlives one run. */
export function cursorContextMcpServers(
  access: Pick<WorkContextAccess, "url" | "agent_key">,
): Record<string, WorkMcpServer> | undefined {
  if (!access.agent_key) return undefined;
  return {
    [WORK_CONTEXT_MCP_SERVER]: {
      url: access.url,
      headers: { Authorization: `Bearer ${access.agent_key}` },
    },
  };
}

/** Live tools/list for the current MCP transport. */
export async function listCursorContextTools(
  access: Pick<WorkContextAccess, "url" | "agent_key">,
  fetcher: typeof fetch = fetch,
): Promise<CursorDiscoveredTools> {
  if (!access.agent_key) return { names: [], schedule: false, client: false };
  try {
    const response = await fetcher(access.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${access.agent_key}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    if (!response.ok) return { names: [], schedule: false, client: false };
    const body = await response.json() as { result?: { tools?: Array<{ name?: unknown }> } };
    const names = (body.result?.tools ?? [])
      .map((tool) => typeof tool.name === "string" ? tool.name : "")
      .filter(Boolean);
    return {
      names,
      schedule: names.includes("create_schedule") && names.includes("list_schedules"),
      client: names.some((name) => CLIENT_TOOL_NAMES.has(name)),
    };
  } catch {
    return { names: [], schedule: false, client: false };
  }
}

export function cursorClientToolInstruction(input: {
  tools: CursorDiscoveredTools;
  run_id?: string;
}): string {
  if (!input.tools.client) return "";
  const names = input.tools.names.filter((name) => CLIENT_TOOL_NAMES.has(name));
  return [
    `Client tools (${names.join(", ")}) return {"status":"waiting"} at once.`,
    "End the turn after calling one. The result arrives in the next message; continue from it.",
    !input.tools.schedule && input.run_id
      ? `Pass run_id "${input.run_id}" on every regenic-context call.`
      : "",
  ].filter(Boolean).join(" ");
}

export function cursorScheduleInstruction(input: {
  tools: CursorDiscoveredTools;
  run_id?: string;
  occurrence?: boolean;
  timezone?: string;
  now?: string;
  schedule_ref?: string;
}): string {
  if (!input.tools.schedule) {
    return "Regenic scheduling tools are unavailable. Do not claim that a schedule was created.";
  }
  const zone = input.timezone?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const now = input.now?.trim() || new Date().toISOString();
  const names = input.occurrence
    ? input.tools.names.filter((name) => !SCHEDULE_WRITE_TOOLS.has(name))
    : input.tools.names;
  const runId = input.run_id ? `Pass run_id "${input.run_id}" on every regenic-context call.` : "";
  if (input.occurrence) {
    return [
      "This is a scheduled occurrence. Perform the saved instruction once.",
      "Do not create, update, pause or resume schedules.",
      `Current time: ${now}.`,
      `Current time zone: ${zone}.`,
      input.schedule_ref ? `Selected schedule: ${input.schedule_ref}.` : "",
      `Available tools: ${names.join(", ")}.`,
      runId,
    ].filter(Boolean).join(" ");
  }
  return [
    "Use only the regenic-context tools for recurring work.",
    "Ask for a missing time or an ambiguous target.",
    "For a similar or paused schedule, call the matching Core tool and wait for its receipt. Do not use ask_user to confirm a schedule write.",
    "To send future reports to this conversation, call retarget_schedule. Do not pass a destination.",
    "Report only the state in the Core receipt.",
    "After a timeout, query the same operation. Do not create the schedule again.",
    `Current time: ${now}.`,
    `Current time zone: ${zone}.`,
    input.schedule_ref ? `Selected schedule: ${input.schedule_ref}. Use this ref unless the user names another task.` : "",
    `Available tools: ${names.join(", ")}.`,
    runId,
  ].filter(Boolean).join(" ");
}

export function cursorScheduleRef(config: Record<string, unknown> | undefined): string | undefined {
  const origin = config?.schedule_origin;
  if (origin && typeof origin === "object" && !Array.isArray(origin)) {
    const ref = (origin as { schedule_ref?: unknown }).schedule_ref;
    if (typeof ref === "string" && ref.trim()) return ref.trim();
  }
  return typeof config?.selected_schedule_id === "string" && config.selected_schedule_id.trim()
    ? config.selected_schedule_id.trim()
    : undefined;
}
