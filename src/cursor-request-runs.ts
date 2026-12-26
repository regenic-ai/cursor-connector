import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const MAP_FILE = join(homedir(), ".regenic", "cursor-request-runs.json");

export interface CursorRequestBinding {
  runIds: string[];
  queued: boolean;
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

export function markCursorRequestQueued(agentId: string, requestId: string): void {
  const agent = agentId.trim();
  const request = requestId.trim();
  if (!agent || !request) return;
  const map = readMap();
  const current = map[agent]?.[request];
  map[agent] = {
    ...(map[agent] ?? {}),
    [request]: {
      runIds: current?.runIds ?? [],
      queued: true,
    },
  };
  writeMap(map);
}

export function bindCursorRequestRun(agentId: string, requestId: string, runId: string): void {
  const agent = agentId.trim();
  const request = requestId.trim();
  const run = runId.trim();
  if (!agent || !request || !run) return;
  const map = readMap();
  const current = map[agent]?.[request];
  const runIds = current?.runIds.includes(run)
    ? current.runIds
    : [...(current?.runIds ?? []), run];
  map[agent] = {
    ...(map[agent] ?? {}),
    [request]: { runIds, queued: false },
  };
  writeMap(map);
}

export function readCursorRequestBinding(
  agentId: string,
  requestId: string,
): CursorRequestBinding | undefined {
  const binding = readMap()[agentId.trim()]?.[requestId.trim()];
  if (!binding) return undefined;
  return { runIds: [...binding.runIds], queued: binding.queued };
}

export function latestCursorRequestRunId(agentId: string, requestId: string): string | undefined {
  const runIds = readCursorRequestBinding(agentId, requestId)?.runIds ?? [];
  return runIds[runIds.length - 1];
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
            const row = binding as { runIds?: unknown; queued?: unknown };
            const runIds = Array.isArray(row.runIds)
              ? row.runIds.flatMap((item) => typeof item === "string" && item.trim() ? [item.trim()] : [])
              : [];
            return [[requestId.trim(), { runIds, queued: row.queued === true } satisfies CursorRequestBinding]];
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
