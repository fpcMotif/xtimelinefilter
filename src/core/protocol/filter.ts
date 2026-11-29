import {
  isFilterCommand,
  isFilterState,
  MAX_FILTER_LANGUAGES,
  MAX_FILTER_LANGUAGE_LENGTH,
  type FilterCommand,
} from "@/core/filter-domain";
import type { FilterCommandResult, FilterState } from "@/core/filter-types";
import { isRecord } from "@/core/is-record";

export type FilterRequest =
  | { type: "lasso:filter"; operation: "read"; defaultLanguages: string[] }
  | {
      type: "lasso:filter";
      operation: "command";
      defaultLanguages: string[];
      command: FilterCommand;
    };
export type FilterResponse =
  | { ok: true; state: FilterState }
  | ({ ok: true } & FilterCommandResult)
  | { ok: false; error: string };

const isDefaults = (value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.length <= MAX_FILTER_LANGUAGES &&
  value.every(
    (language) => typeof language === "string" && language.length <= MAX_FILTER_LANGUAGE_LENGTH,
  );

export function isFilterRequest(msg: unknown): msg is FilterRequest {
  if (!isRecord(msg) || msg.type !== "lasso:filter" || !isDefaults(msg.defaultLanguages)) {
    return false;
  }
  if (msg.operation === "read") {
    return Object.keys(msg).every(
      (key) => key === "type" || key === "operation" || key === "defaultLanguages",
    );
  }
  return (
    msg.operation === "command" &&
    isFilterCommand(msg.command) &&
    Object.keys(msg).every(
      (key) =>
        key === "type" || key === "operation" || key === "defaultLanguages" || key === "command",
    )
  );
}

function accepted(raw: unknown): { state: FilterState; written: unknown } {
  if (!isRecord(raw) || typeof raw.ok !== "boolean") {
    throw new Error("Invalid filter response");
  }
  if (!raw.ok) {
    if (typeof raw.error !== "string") throw new Error("Invalid filter response");
    throw new Error(raw.error);
  }
  if (!isFilterState(raw.state)) throw new Error("Invalid filter response");
  return { state: raw.state, written: raw.written };
}

function response(raw: unknown): FilterState {
  return accepted(raw).state;
}

function commandResponse(raw: unknown): FilterCommandResult {
  const reply = accepted(raw);
  if (typeof reply.written !== "boolean") throw new Error("Invalid filter response");
  return { state: reply.state, written: reply.written };
}

export function requestFilterRead(defaultLanguages: readonly string[]): Promise<FilterState> {
  const request = {
    type: "lasso:filter" as const,
    operation: "read" as const,
    defaultLanguages: [...defaultLanguages],
  };
  if (!isFilterRequest(request)) return Promise.reject(new Error("Invalid filter defaults"));
  return chrome.runtime.sendMessage(request).then(response);
}

export function requestFilterCommand(
  command: FilterCommand,
  defaultLanguages: readonly string[],
): Promise<FilterCommandResult> {
  const request = {
    type: "lasso:filter" as const,
    operation: "command" as const,
    defaultLanguages: [...defaultLanguages],
    command,
  };
  if (!isFilterRequest(request)) return Promise.reject(new Error("Invalid filter command"));
  return chrome.runtime.sendMessage(request).then(commandResponse);
}
