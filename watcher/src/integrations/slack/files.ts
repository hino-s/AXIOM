const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_DELAY_MS = 1_000;
const MAX_RETRY_AFTER_MS = 10_000;
const IMF_FIXDATE =
  /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), [0-9]{2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) [0-9]{4} [0-9]{2}:[0-9]{2}:[0-9]{2} GMT$/;
const MAX_SLACK_FILE_BYTES = 25 * 1024 * 1024;

interface SlackFileDownloadOptions {
  expectedSize: number;
  timeoutMs?: number;
  maxAttempts?: number;
  retryDelayMs?: number;
}

export async function downloadSlackFile(
  downloadUrl: string,
  botToken: string,
  {
    expectedSize,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
    retryDelayMs = DEFAULT_RETRY_DELAY_MS,
  }: SlackFileDownloadOptions,
): Promise<ArrayBuffer> {
  const url = new URL(downloadUrl);
  if (url.protocol !== "https:" || !isSlackHostname(url.hostname)) {
    throw new Error(`Refusing to download a file from a non-Slack URL: ${url.hostname}`);
  }
  if (!Number.isSafeInteger(expectedSize) || expectedSize < 0) {
    throw new Error(`Invalid Slack file size: ${expectedSize}.`);
  }
  if (expectedSize > MAX_SLACK_FILE_BYTES) {
    throw new SlackFileTooLargeError(expectedSize);
  }

  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers: { Authorization: `Bearer ${botToken}` },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        discardBody(response.body);
        if (attempt < maxAttempts && isTransientResponse(response.status)) {
          await sleep(retryDelay(response, retryDelayMs));
          continue;
        }
        throw new SlackFileHttpError(response.status);
      }

      const contentType = response.headers.get("content-type");
      if (contentType?.split(";", 1)[0].trim().toLowerCase() === "text/html") {
        discardBody(response.body);
        throw new SlackFileHtmlError();
      }

      const data = await readBoundedResponse(response);
      if (data.byteLength !== expectedSize) {
        throw new SlackFileSizeMismatchError(expectedSize);
      }
      return data;
    } catch (error) {
      if (
        error instanceof SlackFileTooLargeError ||
        attempt >= maxAttempts ||
        !isTransientFetchError(error)
      ) {
        throw error;
      }
      await sleep(retryDelayMs);
    }
  }
}

function isSlackHostname(hostname: string): boolean {
  return hostname === "slack.com" || hostname.endsWith(".slack.com");
}

function discardBody(source: { cancel(): Promise<void> } | null): void {
  if (!source) return;
  // Start cancellation immediately, keeping both throws and rejections out of retry handling.
  void Promise.try(() => source.cancel()).catch(() => {});
}

async function readBoundedResponse(response: Response): Promise<ArrayBuffer> {
  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > MAX_SLACK_FILE_BYTES) {
    discardBody(response.body);
    throw new SlackFileTooLargeError(contentLength);
  }
  if (!response.body) return new ArrayBuffer(0);

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    totalBytes += value.byteLength;
    if (totalBytes > MAX_SLACK_FILE_BYTES) {
      discardBody(reader);
      throw new SlackFileTooLargeError(totalBytes);
    }
    chunks.push(value);
  }

  const data = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    data.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return data.buffer;
}

function isTransientResponse(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function isTransientFetchError(error: unknown): boolean {
  return (
    error instanceof TypeError ||
    (error instanceof DOMException &&
      (error.name === "AbortError" || error.name === "TimeoutError"))
  );
}

function retryDelay(response: Response, fallbackMs: number): number {
  const retryAfter = response.headers.get("retry-after")?.trim();
  if (!retryAfter) return fallbackMs;

  let delayMs: number;
  if (/^[0-9]+$/.test(retryAfter)) {
    delayMs = Number(retryAfter) * 1_000;
  } else if (IMF_FIXDATE.test(retryAfter)) {
    const retryAt = Date.parse(retryAfter);
    if (Number.isNaN(retryAt)) return fallbackMs;
    delayMs = Math.max(0, retryAt - Date.now());
  } else {
    return fallbackMs;
  }

  if (delayMs > MAX_RETRY_AFTER_MS) throw new SlackFileHttpError(response.status);
  return delayMs;
}

export class SlackFileHtmlError extends Error {
  constructor() {
    super(
      "Slack file download returned an HTML page instead of the file. Check that the bot token has the files:read scope.",
    );
  }
}

export class SlackFileTooLargeError extends Error {
  constructor(size: number) {
    super(`Slack file exceeds the 25 MiB transfer limit (${size} bytes).`);
  }
}

export class SlackFileHttpError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`Slack file download returned HTTP ${status}.`);
    this.status = status;
  }
}

export class SlackFileSizeMismatchError extends Error {
  constructor(expectedSize: number) {
    super(`Slack file download did not match the expected size of ${expectedSize} bytes.`);
  }
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}
