import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const STATE_FILE = join(homedir(), ".regenic", "cursor-agent-state.json");

export interface CursorPersistedMcp {
  url: string;
  headers?: Record<string, string>;
}

interface AgentState {
  mcp?: Record<string, CursorPersistedMcp>;
  error?: string;
}

type StateFile = Record<string, AgentState>;

let fileOverride: string | undefined;
let stateOverride: StateFile | undefined;

export function setCursorAgentStatePathForTests(path?: string): void {
  fileOverride = path;
}

export function setCursorAgentStateForTests(state?: StateFile): void {
  stateOverride = state;
}

export function rememberCursorAgentMcp(
  agentId: string,
  mcp: Record<string, CursorPersistedMcp>,
): void {
  const id = agentId.trim();
  if (!id || !Object.keys(mcp).length) return;
  const state = readState();
  state[id] = { ...state[id], mcp };
  writeState(state);
}

export function readCursorAgentMcp(
  agentId: string,
): Record<string, CursorPersistedMcp> | undefined {
  return readState()[agentId.trim()]?.mcp;
}

export function rememberCursorAgentError(agentId: string, error: string): void {
  const id = agentId.trim();
  const text = error.trim();
  if (!id || !text) return;
  const state = readState();
  state[id] = { ...state[id], error: text };
  writeState(state);
}

export function readCursorAgentError(agentId: string): string | undefined {
  return readState()[agentId.trim()]?.error;
}

export function clearCursorAgentError(agentId: string): void {
  const id = agentId.trim();
  if (!id) return;
  const state = readState();
  const current = state[id];
  if (!current?.error) return;
  const { error: _error, ...rest } = current;
  if (rest.mcp) state[id] = rest;
  else delete state[id];
  writeState(state);
}

function stateFile(): string {
  return fileOverride ?? STATE_FILE;
}

function readState(): StateFile {
  if (stateOverride) return structuredClone(stateOverride);
  try {
    const parsed = JSON.parse(readFileSync(stateFile(), "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as StateFile;
  } catch {
    return {};
  }
}

function writeState(state: StateFile): void {
  if (stateOverride) {
    stateOverride = structuredClone(state);
    return;
  }
  const path = stateFile();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(state)}\n`, { mode: 0o600 });
}
