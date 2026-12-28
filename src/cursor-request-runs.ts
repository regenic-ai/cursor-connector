import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const MAP_FILE = join(homedir(), ".regenic", "cursor-request-runs.json");

export interface CursorRequestBinding {
  runIds: string[];
  queued: boolean;
  /** The latest bound run ended for a client tool; the same request still needs the follow-up. */
  awaitingFollowUp: boolean;
  /** Text of the latest send accepted for this request. */
  text?: string;
}

type AgentBindings = Record<string, CursorRequestBinding>;
type MapFile = Record<string, AgentBindings>;

let mapOverride: MapFile | undefined;
let fileOverride: string | undefined;

export function setCursorRequestRunsForTests(map?: MapFile): void {
  mapOverride = map;
}

export function setCursorRequestRunsPathForTests(path?: string): void {
  fileOverride = path;
}

export function markCursorRequestQueued(agentId: string, requestId: string, text?: string): void {
  const agent = agentId.trim();
  const request = requestId.trim();
  if (!agent || !request) return;
  const map = readMap();
  const current = map[agent]?.[request];
  const nextText = current?.awaitingFollowUp
    ? current.text
    : (text?.trim() || current?.text);
  map[agent] = {
    ...(map[agent] ?? {}),
    [request]: {
      runIds: current?.runIds ?? [],
      queued: true,
      awaitingFollowUp: current?.awaitingFollowUp === true,
      ...(nextText ? { text: nextText } : {}),
    },
  };
  writeMap(map);
}

export function bindCursorRequestRun(
  agentId: string,
  requestId: string,
  runId: string,
  text?: string,
): void {
  const agent = agentId.trim();
  const request = requestId.trim();
  const run = runId.trim();
  if (!agent || !request || !run) return;
  const map = readMap();
  const current = map[agent]?.[request];
  const runIds = current?.runIds.includes(run)
    ? current.runIds
    : [...(current?.runIds ?? []), run];
  const nextText = text?.trim() || current?.text;
  map[agent] = {
    ...(map[agent] ?? {}),
    [request]: {
      runIds,
      queued: false,
      awaitingFollowUp: false,
      ...(nextText ? { text: nextText } : {}),
    },
  };
  writeMap(map);
}

export function markCursorRequestAwaitingFollowUp(agentId: string, requestId: string): void {
  const agent = agentId.trim();
  const request = requestId.trim();
  if (!agent || !request) return;
  const map = readMap();
  const current = map[agent]?.[request];
  map[agent] = {
    ...(map[agent] ?? {}),
    [request]: {
      runIds: current?.runIds ?? [],
      queued: current?.queued === true,
      awaitingFollowUp: true,
      ...(current?.text ? { text: current.text } : {}),
    },
  };
  writeMap(map);
}

/** A send that never bound a run must not stay accepted under the same request id. */
export function abandonCursorRequestSend(agentId: string, requestId: string): void {
  const agent = agentId.trim();
  const request = requestId.trim();
  if (!agent || !request) return;
  const map = readMap();
  const current = map[agent]?.[request];
  if (!current) return;
  if (current.runIds.length === 0) {
    const rest = { ...(map[agent] ?? {}) };
    delete rest[request];
    if (Object.keys(rest).length === 0) delete map[agent];
    else map[agent] = rest;
    writeMap(map);
    return;
  }
  map[agent] = {
    ...(map[agent] ?? {}),
    [request]: {
      runIds: current.runIds,
      queued: false,
      awaitingFollowUp: current.awaitingFollowUp,
      ...(current.text ? { text: current.text } : {}),
    },
  };
  writeMap(map);
}

export function readCursorRequestBinding(
  agentId: string,
  requestId: string,
): CursorRequestBinding | undefined {
  const binding = readMap()[agentId.trim()]?.[requestId.trim()];
  if (!binding) return undefined;
  return {
    runIds: [...binding.runIds],
    queued: binding.queued,
    awaitingFollowUp: binding.awaitingFollowUp,
    ...(binding.text ? { text: binding.text } : {}),
  };
}

export function latestCursorRequestRunId(agentId: string, requestId: string): string | undefined {
  const runIds = readCursorRequestBinding(agentId, requestId)?.runIds ?? [];
  return runIds[runIds.length - 1];
}

export function cursorRequestAwaitingFollowUp(
  agentId: string,
): { requestId: string; text?: string } | undefined {
  const requests = readMap()[agentId.trim()];
  if (!requests) return undefined;
  for (const [requestId, binding] of Object.entries(requests)) {
    if (binding.awaitingFollowUp) {
      return { requestId, ...(binding.text ? { text: binding.text } : {}) };
    }
  }
  return undefined;
}

function mapFile(): string {
  return fileOverride ?? MAP_FILE;
}

function readMap(): MapFile {
  if (mapOverride) {
    return structuredClone(mapOverride);
  }
  try {
    const parsed = JSON.parse(readFileSync(mapFile(), "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    return Object.fromEntries(
      Object.entries(parsed).flatMap(([agentId, value]) => {
        if (!agentId.trim() || !value || typeof value !== "object" || Array.isArray(value)) {
          return [];
        }
        const requests = Object.fromEntries(
          Object.entries(value as Record<string, unknown>).flatMap(([requestId, binding]) => {
            if (!requestId.trim() || !binding || typeof binding !== "object" || Array.isArray(binding)) {
              return [];
            }
            const row = binding as {
              runIds?: unknown;
              queued?: unknown;
              awaitingFollowUp?: unknown;
              text?: unknown;
            };
            const runIds = Array.isArray(row.runIds)
              ? row.runIds.flatMap((item) => typeof item === "string" && item.trim() ? [item.trim()] : [])
              : [];
            const text = typeof row.text === "string" && row.text.trim() ? row.text.trim() : undefined;
            return [[requestId.trim(), {
              runIds,
              queued: row.queued === true,
              awaitingFollowUp: row.awaitingFollowUp === true,
              ...(text ? { text } : {}),
            } satisfies CursorRequestBinding]];
          }),
        );
        return Object.keys(requests).length > 0 ? [[agentId.trim(), requests]] : [];
      }),
    );
  } catch {
    return {};
  }
}

function writeMap(map: MapFile): void {
  if (mapOverride) {
    for (const key of Object.keys(mapOverride)) {
      delete mapOverride[key];
    }
    Object.assign(mapOverride, map);
    return;
  }
  const file = mapFile();
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify(map, null, 2)}\n`, { mode: 0o600 });
}
