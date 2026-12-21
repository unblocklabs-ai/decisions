import { isAbsolute } from "node:path";
import { DecisionError } from "./errors.js";

export const DEFAULT_DECISIONS_ENDPOINT = "https://codex.unblocklabs.ai/v1/decisions";
export const DEFAULT_DECISIONS_MODEL = "liquid/d1.3-ultra";
export const LEGACY_SYSTEMONE_ENDPOINT = "https://api.typesafe.ai/v1/systemone";
export const LEGACY_SYSTEMONE_MODEL = "jev-1.13.0";

const CODEX_ORIGIN = "https://codex.unblocklabs.ai";
const LEGACY_ORIGIN = "https://api.typesafe.ai";
const CODEX_LIQUID_ALIASES = ["liquid/d1.3-ultra", "liquid/d1.2-ultra", "liquid/d1.2"] as const;
const DATE_SNAPSHOT_SUFFIX = /^(?:\d{8}|\d{4}-\d{2}-\d{2})$/u;
const JEV_VERSION = /^jev-\d+\.\d+\.\d+$/u;

export type DecisionDialect = "decisions" | "systemone";
export type EscalationApi = "responses" | "chat_completions";

export interface EscalationConfig {
  /** Full HTTPS (or loopback HTTP) URL, e.g. "https://codex.unblocklabs.ai/v1/responses".
   *  When omitted on a DecisionClient whose endpoint ends in "/decisions", derived as "/responses". */
  endpoint?: string;
  /** Wire API format. "auto" uses "responses" when path ends with "/responses" and "chat_completions" otherwise. */
  api?: "auto" | EscalationApi;
  /** Fallback LLM model ID (e.g. "gpt-6-luna" or "gpt-6.1-terra"). */
  model: string;
  /** Optional reasoning effort (e.g. "none" | "low" | "medium" | "high"). */
  reasoningEffort?: string;
  /** Inline bearer token (mutually exclusive with apiKeyFile). Inherits parent key only on matching origin. */
  apiKey?: string;
  /** Absolute path to a raw token or dotenv file (mutually exclusive with apiKey). */
  apiKeyFile?: string;
  /** Per-request timeout in ms (`0` = unlimited). Defaults to 30000. */
  timeoutMs?: number;
  /** Optional max output tokens cap (`0` or omitted = unlimited / provider default). */
  maxOutputTokens?: number;
  /** Optional default system instructions for escalation calls. */
  systemPrompt?: string;
}

export interface ResolvedEscalationConfig {
  endpoint: string;
  api: EscalationApi;
  model: string;
  reasoningEffort?: string;
  apiKey?: string;
  apiKeyFile?: string;
  timeoutMs: number;
  maxOutputTokens?: number;
  systemPrompt?: string;
}

export interface DecisionModelConfig {
  /** Decision endpoint URL (HTTPS, or loopback HTTP for local development/tests). */
  endpoint?: string;
  /** Model alias sent in request body (e.g. "liquid/d1.3-ultra", "liquid/d1.2-ultra", or "jev-1.13.0"). */
  model?: string;
  /** Inline bearer token (mutually exclusive with apiKeyFile). */
  apiKey?: string;
  /** Absolute path to a raw token or dotenv file (mutually exclusive with apiKey). */
  apiKeyFile?: string;
  /** Optional explicit extractions endpoint. Derived from trailing `/decisions` -> `/extractions` when omitted. */
  extractionsEndpoint?: string;
  /** Per-request timeout in ms (1..60000). Defaults to 1500. */
  timeoutMs?: number;
  /** Wire dialect. "auto" uses "systemone" when path ends with "/systemone" and "decisions" otherwise. */
  dialect?: "auto" | DecisionDialect;
  /** Explicit environment variable names allowed for ambient process.env lookup. */
  ambientEnvKeys?: readonly string[];
  /** Explicit environment variable names allowed when parsing a dotenv apiKeyFile. */
  fileEnvKeys?: readonly string[];
  /** Origins whose HTTP 503 + Retry-After responses are confirmed pre-dispatch rejections. */
  preDispatchRetryAfterOrigins?: readonly string[];
  /** Optional LLM escalation fallback when d1 is low-confidence, rejected, or unavailable. */
  escalation?: EscalationConfig;
}

export interface ResolvedDecisionConfig {
  endpoint: string;
  extractionsEndpoint?: string;
  model: string;
  apiKey?: string;
  apiKeyFile?: string;
  timeoutMs: number;
  dialect: DecisionDialect;
  ambientEnvKeys: readonly string[];
  fileEnvKeys: readonly string[];
  preDispatchRetryAfterOrigins: readonly string[];
  escalation?: ResolvedEscalationConfig;
}

export function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "[::1]" || lower === "::1";
}

function originOf(endpoint: string): string | undefined {
  try {
    const url = new URL(endpoint);
    return url.protocol === "https:" ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

function isSystemOnePath(endpoint: string): boolean {
  try {
    return new URL(endpoint).pathname.replace(/\/+$/u, "").endsWith("/systemone");
  } catch {
    return false;
  }
}

export function validateDecisionEndpoint(rawEndpoint: unknown, label = "endpoint"): string {
  if (
    typeof rawEndpoint !== "string" ||
    !rawEndpoint ||
    /\s/u.test(rawEndpoint) ||
    rawEndpoint.includes("?") ||
    rawEndpoint.includes("#")
  ) {
    throw new DecisionError(
      `Decision model ${label} must be an HTTPS (or loopback HTTP) URL without whitespace, query, or fragment`,
      "invalid_config",
    );
  }
  let url: URL;
  try {
    url = new URL(rawEndpoint);
  } catch {
    throw new DecisionError(
      `Decision model ${label} must be an HTTPS (or loopback HTTP) URL`,
      "invalid_config",
    );
  }
  const allowedProtocol = url.protocol === "https:" || (url.protocol === "http:" && isLoopbackHostname(url.hostname));
  if (!allowedProtocol || !url.hostname || url.username || url.password || url.search || url.hash) {
    throw new DecisionError(
      `Decision model ${label} must be an HTTPS (or loopback HTTP) URL without credentials, query, or fragment`,
      "invalid_config",
    );
  }
  return url.href.replace(/\/+$/u, "");
}

export function deriveExtractionsEndpoint(decisionsEndpoint: string): string | undefined {
  try {
    const url = new URL(decisionsEndpoint);
    const trimmedPath = url.pathname.replace(/\/+$/u, "");
    if (!trimmedPath.endsWith("/decisions")) return undefined;
    url.pathname = `${trimmedPath.slice(0, -"/decisions".length)}/extractions`;
    return url.href.replace(/\/+$/u, "");
  } catch {
    return undefined;
  }
}

export function deriveResponsesEndpoint(decisionsEndpoint: string): string | undefined {
  try {
    const url = new URL(decisionsEndpoint);
    const trimmedPath = url.pathname.replace(/\/+$/u, "");
    if (!trimmedPath.endsWith("/decisions")) return undefined;
    url.pathname = `${trimmedPath.slice(0, -"/decisions".length)}/responses`;
    return url.href.replace(/\/+$/u, "");
  } catch {
    return undefined;
  }
}

function isResponsesPath(endpoint: string): boolean {
  try {
    return new URL(endpoint).pathname.replace(/\/+$/u, "").endsWith("/responses");
  } catch {
    return false;
  }
}

export function resolveEscalationConfig(
  input: EscalationConfig,
  parentDecisionsEndpoint?: string,
): ResolvedEscalationConfig {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new DecisionError("Escalation config must be an object", "invalid_config");
  }
  const rawEndpoint = input.endpoint ?? (parentDecisionsEndpoint ? deriveResponsesEndpoint(parentDecisionsEndpoint) : undefined);
  if (!rawEndpoint) {
    throw new DecisionError(
      "Escalation endpoint is required when it cannot be derived from decisions endpoint",
      "invalid_config",
    );
  }
  const endpoint = validateDecisionEndpoint(rawEndpoint, "escalation.endpoint");

  if (typeof input.model !== "string" || !input.model.trim()) {
    throw new DecisionError("Escalation model must be a non-empty string", "invalid_config");
  }
  const model = input.model.trim();

  if (input.reasoningEffort !== undefined && (typeof input.reasoningEffort !== "string" || !input.reasoningEffort.trim())) {
    throw new DecisionError("Escalation reasoningEffort must be a non-empty string", "invalid_config");
  }
  const reasoningEffort = input.reasoningEffort?.trim();

  for (const field of ["apiKey", "apiKeyFile"] as const) {
    const value = input[field];
    if (value !== undefined && (typeof value !== "string" || !value.trim())) {
      throw new DecisionError(`Escalation ${field} must be a non-empty string`, "invalid_config");
    }
  }
  const apiKey = input.apiKey?.trim();
  const apiKeyFile = input.apiKeyFile?.trim();
  if (apiKey && /\s/u.test(apiKey)) {
    throw new DecisionError("Escalation apiKey must not contain whitespace", "invalid_config");
  }
  if (apiKey && apiKeyFile) {
    throw new DecisionError("Escalation accepts apiKey or apiKeyFile, not both", "invalid_config");
  }
  if (apiKeyFile && !isAbsolute(apiKeyFile)) {
    throw new DecisionError("Escalation apiKeyFile must be an absolute path", "invalid_config");
  }

  const timeoutMs = input.timeoutMs ?? 30_000;
  if (typeof timeoutMs !== "number" || !Number.isInteger(timeoutMs) || timeoutMs < 0) {
    throw new DecisionError("Escalation timeoutMs must be a non-negative integer (0 = unlimited)", "invalid_config");
  }

  let maxOutputTokens: number | undefined;
  if (input.maxOutputTokens !== undefined) {
    if (typeof input.maxOutputTokens !== "number" || !Number.isInteger(input.maxOutputTokens) || input.maxOutputTokens < 0) {
      throw new DecisionError("Escalation maxOutputTokens must be a non-negative integer (0 = unlimited)", "invalid_config");
    }
    if (input.maxOutputTokens > 0) maxOutputTokens = input.maxOutputTokens;
  }

  if (input.systemPrompt !== undefined && (typeof input.systemPrompt !== "string" || !input.systemPrompt.trim())) {
    throw new DecisionError("Escalation systemPrompt must be a non-empty string", "invalid_config");
  }
  const systemPrompt = input.systemPrompt?.trim();

  const api: EscalationApi = input.api === undefined || input.api === "auto"
    ? (isResponsesPath(endpoint) ? "responses" : "chat_completions")
    : input.api;

  return {
    endpoint,
    api,
    model,
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(apiKey ? { apiKey } : {}),
    ...(apiKeyFile ? { apiKeyFile } : {}),
    timeoutMs,
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(systemPrompt ? { systemPrompt } : {}),
  };
}

export function defaultDecisionModel(endpoint = DEFAULT_DECISIONS_ENDPOINT): string {
  return originOf(endpoint) === LEGACY_ORIGIN ? LEGACY_SYSTEMONE_MODEL : DEFAULT_DECISIONS_MODEL;
}

export function defaultAmbientEnvKeys(endpoint = DEFAULT_DECISIONS_ENDPOINT): readonly string[] {
  const origin = originOf(endpoint);
  if (origin === CODEX_ORIGIN) return ["CODEX_LB_API_KEY"];
  if (origin === LEGACY_ORIGIN) return ["TYPESAFE_API_KEY"];
  return [];
}

export function defaultFileEnvKeys(endpoint = DEFAULT_DECISIONS_ENDPOINT): readonly string[] {
  const origin = originOf(endpoint);
  if (origin === CODEX_ORIGIN) return ["CODEX_LB_API_KEY"];
  if (origin === LEGACY_ORIGIN) return ["TYPESAFE_API_KEY"];
  return isSystemOnePath(endpoint) ? ["TYPESAFE_API_KEY"] : ["CODEX_LB_API_KEY", "DECISION_MODEL_API_KEY"];
}

/**
 * Accept the exact requested model, a provider-dated snapshot (e.g. `liquid/d1.3-ultra-20261130`),
 * or `jev-latest` -> `jev-X.Y.Z`. Rejects unrelated variants such as `liquid/d1.3-ultra-mini`.
 */
export function matchesDecisionModel(returned: unknown, requested = DEFAULT_DECISIONS_MODEL): returned is string {
  if (typeof returned !== "string" || !returned) return false;
  if (returned === requested) return true;
  if (requested === "jev-latest") return JEV_VERSION.test(returned);
  if (returned.startsWith(`${requested}-`)) {
    return DATE_SNAPSHOT_SUFFIX.test(returned.slice(requested.length + 1));
  }
  return false;
}

/**
 * Namespace caches/cohorts by canonical endpoint when a non-canonical route is used,
 * preserving clean model keys on the canonical default and legacy routes.
 */
export function decisionModelScope(model = DEFAULT_DECISIONS_MODEL, endpoint?: string): string {
  if (!endpoint) return model;
  const canonical = endpoint.replace(/\/+$/u, "");
  if (canonical === DEFAULT_DECISIONS_ENDPOINT && (CODEX_LIQUID_ALIASES as readonly string[]).includes(model)) {
    return model;
  }
  if (canonical === LEGACY_SYSTEMONE_ENDPOINT && model.startsWith("jev-")) return model;
  return `${model}@${canonical}`;
}

/** Conservative token estimate (ceil(chars / 3)) for pre-flight state budgeting. */
export function estimateStateTokens(value: unknown): number {
  const text = typeof value === "string" ? value : JSON.stringify(value) ?? "";
  return Math.ceil(text.length / 3);
}

export function resolveDecisionConfig(input: DecisionModelConfig = {}): ResolvedDecisionConfig {
  const endpoint = validateDecisionEndpoint(input.endpoint ?? DEFAULT_DECISIONS_ENDPOINT, "endpoint");
  const extractionsEndpoint = input.extractionsEndpoint !== undefined
    ? validateDecisionEndpoint(input.extractionsEndpoint, "extractionsEndpoint")
    : deriveExtractionsEndpoint(endpoint);

  if (input.model !== undefined && (typeof input.model !== "string" || !input.model.trim())) {
    throw new DecisionError("Decision model must be a non-empty string", "invalid_config");
  }
  const model = input.model !== undefined ? input.model.trim() : defaultDecisionModel(endpoint);
  if (endpoint === DEFAULT_DECISIONS_ENDPOINT) {
    for (const alias of CODEX_LIQUID_ALIASES) {
      if (model.startsWith(`${alias}-`) && DATE_SNAPSHOT_SUFFIX.test(model.slice(alias.length + 1))) {
        throw new DecisionError(
          `Decision model must use the alias "${alias}" for ${DEFAULT_DECISIONS_ENDPOINT}`,
          "invalid_config",
        );
      }
    }
  }

  for (const field of ["apiKey", "apiKeyFile"] as const) {
    const value = input[field];
    if (value !== undefined && (typeof value !== "string" || !value.trim())) {
      throw new DecisionError(`Decision model ${field} must be a non-empty string`, "invalid_config");
    }
  }
  const apiKey = input.apiKey?.trim();
  const apiKeyFile = input.apiKeyFile?.trim();
  if (apiKey && /\s/u.test(apiKey)) {
    throw new DecisionError("Decision model apiKey must not contain whitespace", "invalid_config");
  }
  if (apiKey && apiKeyFile) {
    throw new DecisionError("Decision model accepts apiKey or apiKeyFile, not both", "invalid_config");
  }
  if (apiKeyFile && !isAbsolute(apiKeyFile)) {
    throw new DecisionError("Decision model apiKeyFile must be an absolute path", "invalid_config");
  }

  const timeoutMs = input.timeoutMs ?? 1500;
  if (typeof timeoutMs !== "number" || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) {
    throw new DecisionError("Decision model timeoutMs must be an integer between 1 and 60000", "invalid_config");
  }

  const dialect: DecisionDialect = input.dialect === undefined || input.dialect === "auto"
    ? (isSystemOnePath(endpoint) ? "systemone" : "decisions")
    : input.dialect;

  const escalation = input.escalation !== undefined
    ? resolveEscalationConfig(input.escalation, endpoint)
    : undefined;

  return {
    endpoint,
    ...(extractionsEndpoint ? { extractionsEndpoint } : {}),
    model,
    ...(apiKey ? { apiKey } : {}),
    ...(apiKeyFile ? { apiKeyFile } : {}),
    timeoutMs,
    dialect,
    ambientEnvKeys: input.ambientEnvKeys ?? defaultAmbientEnvKeys(endpoint),
    fileEnvKeys: input.fileEnvKeys ?? defaultFileEnvKeys(endpoint),
    preDispatchRetryAfterOrigins: input.preDispatchRetryAfterOrigins ?? [CODEX_ORIGIN],
    ...(escalation ? { escalation } : {}),
  };
}
