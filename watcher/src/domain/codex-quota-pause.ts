import type { TaskEvent } from "./task.ts";

// Symphony pauses all dispatch while the Codex account quota is exhausted and reports the pause in
// its state API (`codex_quota_pause`). The Watcher journals each pause once, on the task whose run
// detected it, so ops-alerts.ts can raise exactly one alert per pause from the journal alone.

export const codexQuotaPausedEvent = "codex_quota_paused";

const quotaCodes = new Set([
  "usageLimitExceeded",
  "apiKeySpendLimitExceeded",
  "projectSpendLimitExceeded",
  "organizationSpendLimitExceeded",
  "gatewaySpendLimitExceeded",
]);
const maxMessageLength = 300;

export interface CodexQuotaPause {
  /** Symphony instance (service) whose dispatch is paused. */
  service: string;
  issueIdentifier: string;
  code: string;
  pausedAt: string;
  resumeAt: string;
  /** "reset_time" when read from Codex's message, "default" for the fixed fallback pause. */
  resumeSource: "reset_time" | "default";
  message: string;
}

function isoTimestamp(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 40) return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
}

/**
 * Validates the `codex_quota_pause` field of one Symphony state snapshot. Anything malformed is
 * ignored (undefined): the pause itself is enforced by Symphony, the journal row only feeds the
 * alert.
 */
export function parseCodexQuotaPause(service: string, value: unknown): CodexQuotaPause | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  const issueIdentifier = raw.issue_identifier;
  const code = raw.code;
  const pausedAt = isoTimestamp(raw.paused_at);
  const resumeAt = isoTimestamp(raw.resume_at);
  const resumeSource = raw.resume_source;
  if (typeof issueIdentifier !== "string" || !/^[A-Za-z][A-Za-z0-9]*-\d+$/.test(issueIdentifier))
    return undefined;
  if (typeof code !== "string" || !quotaCodes.has(code)) return undefined;
  if (!pausedAt || !resumeAt || Date.parse(resumeAt) < Date.parse(pausedAt)) return undefined;
  if (resumeSource !== "reset_time" && resumeSource !== "default") return undefined;
  const message = typeof raw.message === "string" ? raw.message.slice(0, maxMessageLength) : "";
  return { service, issueIdentifier, code, pausedAt, resumeAt, resumeSource, message };
}

export function parseCodexQuotaPauseEvent(event: TaskEvent): CodexQuotaPause | undefined {
  try {
    const body = JSON.parse(event.body ?? "null") as Partial<CodexQuotaPause> | null;
    if (!body || typeof body.service !== "string") return undefined;
    return parseCodexQuotaPause(body.service, {
      issue_identifier: body.issueIdentifier,
      code: body.code,
      paused_at: body.pausedAt,
      resume_at: body.resumeAt,
      resume_source: body.resumeSource,
      message: body.message,
    });
  } catch {
    return undefined;
  }
}
