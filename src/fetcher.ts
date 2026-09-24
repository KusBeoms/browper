import { getBrowser, looksBlocked, NAV_TIMEOUT_MS } from "./scraper.js";
import { assessPage, extractPage, JUNK_MESSAGES, loadPage, type JunkReason, type PageImage } from "./page.js";

export interface FetchOptions {
  maxChars?: number;
}

export interface FetchSuccess {
  ok: true;
  requestedUrl: string;
  finalUrl: string;
  status: number | null;
  title: string;
  // "YYYY-MM-DD" from page metadata or visible date text; null if not found.
  publishedAt: string | null;
  content: string;
  truncated: boolean;
  // Content images (og:image first), junk like icons/logos/tracking pixels removed.
  images: PageImage[];
}

export type FetchErrorCode =
  | "INVALID_URL"
  | "UNSUPPORTED_PROTOCOL"
  | "DNS_NOT_RESOLVED"
  | "CONNECTION_REFUSED"
  | "CONNECTION_RESET"
  | "TIMEOUT"
  | "SSL_ERROR"
  | "NO_INTERNET"
  | "TOO_MANY_REDIRECTS"
  | "ABORTED"
  | "BLOCKED_BY_BOT_CHECK"
  | JunkReason
  | "HTTP_BAD_REQUEST"
  | "HTTP_UNAUTHORIZED"
  | "HTTP_FORBIDDEN"
  | "HTTP_NOT_FOUND"
  | "HTTP_GONE"
  | "HTTP_RATE_LIMITED"
  | "HTTP_CLIENT_ERROR"
  | "HTTP_SERVER_ERROR"
  | "HTTP_SERVICE_UNAVAILABLE"
  | "BROWSER_ERROR"
  | "UNKNOWN";

export interface FetchFailure {
  ok: false;
  requestedUrl: string;
  error: {
    code: FetchErrorCode;
    message: string;
    // Whether retrying the same request later has a reasonable chance of
    // succeeding (transient network/server trouble vs. a permanent problem).
    retryable: boolean;
    httpStatus?: number;
    // The raw underlying error (e.g. "net::ERR_NAME_NOT_RESOLVED at ..."),
    // kept for debugging; `code`/`message` are the refined form.
    detail?: string;
  };
}

export type FetchResult = FetchSuccess | FetchFailure;

const DEFAULT_MAX_CHARS = 10000;

class FetchError extends Error {
  constructor(
    readonly code: FetchErrorCode,
    message: string,
    readonly retryable: boolean,
    readonly httpStatus?: number,
    readonly detail?: string
  ) {
    super(message);
  }
}

// A user-supplied URL may legitimately be a short page, so only near-empty
// pages count as EMPTY_CONTENT here (search results use a higher bar).
const MIN_CONTENT_CHARS = 50;

// Chrome network error names (as surfaced in puppeteer's goto() error
// message, e.g. "net::ERR_NAME_NOT_RESOLVED at https://...") mapped to a
// refined code. Checked in order; first match wins.
const NET_ERROR_RULES: Array<[RegExp, FetchErrorCode, string, boolean]> = [
  [/ERR_NAME_NOT_RESOLVED|ERR_NAME_RESOLUTION_FAILED/, "DNS_NOT_RESOLVED", "도메인을 찾을 수 없습니다. 주소가 올바른지 확인하세요.", false],
  [/ERR_INTERNET_DISCONNECTED|ERR_NETWORK_CHANGED/, "NO_INTERNET", "인터넷 연결이 끊어져 있습니다.", true],
  [/ERR_CONNECTION_REFUSED/, "CONNECTION_REFUSED", "서버가 연결을 거부했습니다.", true],
  [/ERR_CONNECTION_(RESET|CLOSED|ABORTED)|ERR_EMPTY_RESPONSE/, "CONNECTION_RESET", "서버와의 연결이 도중에 끊어졌습니다.", true],
  [/ERR_CONNECTION_TIMED_OUT|ERR_TIMED_OUT/, "TIMEOUT", "서버 응답 시간이 초과되었습니다.", true],
  [/ERR_CERT_|ERR_SSL_|ERR_BAD_SSL/, "SSL_ERROR", "SSL/TLS 인증서 오류로 안전하게 연결할 수 없습니다.", false],
  [/ERR_TOO_MANY_REDIRECTS/, "TOO_MANY_REDIRECTS", "리다이렉트가 너무 많이 반복됩니다.", false],
  [/ERR_ABORTED/, "ABORTED", "페이지 로딩이 중단되었습니다. (파일 다운로드 링크이거나 페이지가 즉시 이동한 경우일 수 있습니다)", false],
  [/ERR_ADDRESS_UNREACHABLE|ERR_ADDRESS_INVALID/, "CONNECTION_REFUSED", "서버 주소에 도달할 수 없습니다.", true],
  [/ERR_UNSAFE_PORT|ERR_INVALID_URL|ERR_DISALLOWED_URL_SCHEME/, "INVALID_URL", "브라우저가 허용하지 않는 주소(포트/형식)입니다.", false],
];

function httpStatusError(status: number, statusText: string): FetchError {
  const detail = `HTTP ${status}${statusText ? ` ${statusText}` : ""}`;
  switch (status) {
    case 400: return new FetchError("HTTP_BAD_REQUEST", "잘못된 요청입니다. (400)", false, status, detail);
    case 401: return new FetchError("HTTP_UNAUTHORIZED", "로그인(인증)이 필요한 페이지입니다. (401)", false, status, detail);
    case 403: return new FetchError("HTTP_FORBIDDEN", "접근이 거부되었습니다. 권한이 없거나 봇 접근을 차단한 사이트일 수 있습니다. (403)", false, status, detail);
    case 404: return new FetchError("HTTP_NOT_FOUND", "페이지를 찾을 수 없습니다. (404)", false, status, detail);
    case 410: return new FetchError("HTTP_GONE", "페이지가 삭제되었습니다. (410)", false, status, detail);
    case 429: return new FetchError("HTTP_RATE_LIMITED", "요청이 너무 많아 일시적으로 차단되었습니다. 잠시 후 다시 시도하세요. (429)", true, status, detail);
    case 502:
    case 503:
    case 504: return new FetchError("HTTP_SERVICE_UNAVAILABLE", `서버가 일시적으로 응답할 수 없는 상태입니다. (${status})`, true, status, detail);
  }
  if (status >= 500) return new FetchError("HTTP_SERVER_ERROR", `서버 내부 오류가 발생했습니다. (${status})`, true, status, detail);
  return new FetchError("HTTP_CLIENT_ERROR", `요청이 실패했습니다. (${status})`, false, status, detail);
}

function refineError(error: unknown): FetchError {
  if (error instanceof FetchError) return error;
  const raw = error instanceof Error ? error.message : String(error);
  const name = error instanceof Error ? error.name : "";

  for (const [pattern, code, message, retryable] of NET_ERROR_RULES) {
    if (pattern.test(raw)) return new FetchError(code, message, retryable, undefined, raw);
  }
  if (name === "TimeoutError" || /timeout.*exceeded/i.test(raw)) {
    return new FetchError("TIMEOUT", `페이지 로딩 시간(${NAV_TIMEOUT_MS / 1000}초)이 초과되었습니다.`, true, undefined, raw);
  }
  if (/Failed to launch|Could not find (Chrome|browser)|Target closed|Protocol error|Session closed/i.test(raw)) {
    return new FetchError("BROWSER_ERROR", "내부 브라우저 실행/통신 중 오류가 발생했습니다.", true, undefined, raw);
  }
  return new FetchError("UNKNOWN", "알 수 없는 오류가 발생했습니다.", false, undefined, raw);
}

function parseUrl(rawUrl: string): URL {
  let url: URL;
  if (/\s/.test(rawUrl)) {
    throw new FetchError("INVALID_URL", "URL에 공백이 포함되어 있습니다.", false, undefined, rawUrl);
  }
  try {
    // Accept bare "example.com/path" by assuming https.
    url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(rawUrl) ? rawUrl : `https://${rawUrl}`);
  } catch {
    throw new FetchError("INVALID_URL", "올바른 URL 형식이 아닙니다.", false, undefined, rawUrl);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new FetchError("UNSUPPORTED_PROTOCOL", `지원하지 않는 프로토콜입니다: ${url.protocol} (http/https만 가능)`, false, undefined, rawUrl);
  }
  // URL() leaves hostnames like "ht!tp" intact; real hosts (punycode already
  // applied by URL) are only letters/digits/hyphens/dots, or a bracketed IPv6.
  if (!/^([a-z0-9-]+\.)*[a-z0-9-]+$|^\[[0-9a-f:.]+\]$/i.test(url.hostname)) {
    throw new FetchError("INVALID_URL", "올바른 URL 형식이 아닙니다.", false, undefined, rawUrl);
  }
  return url;
}

export async function fetchUrl(rawUrl: string, options: FetchOptions = {}): Promise<FetchResult> {
  const requestedUrl = rawUrl.trim();
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;

  try {
    const url = parseUrl(requestedUrl);
    const browser = await getBrowser().catch((e) => {
      throw new FetchError("BROWSER_ERROR", "내부 브라우저를 실행하지 못했습니다.", true, undefined, e instanceof Error ? e.message : String(e));
    });
    const page = await browser.newPage();
    page.setDefaultNavigationTimeout(NAV_TIMEOUT_MS);

    try {
      const response = await loadPage(page, url.href);

      const status = response?.status() ?? null;
      if (status !== null && status >= 400) {
        throw httpStatusError(status, response?.statusText() ?? "");
      }

      const extracted = await extractPage(page);
      if (looksBlocked(extracted.text)) {
        throw new FetchError("BLOCKED_BY_BOT_CHECK", "사이트가 봇 확인(CAPTCHA) 페이지를 반환했습니다.", true, status ?? undefined);
      }
      const junk = assessPage(url.href, extracted, { minChars: MIN_CONTENT_CHARS, rejectCrossSite: false });
      if (junk) {
        throw new FetchError(junk, JUNK_MESSAGES[junk], false, status ?? undefined, `finalUrl: ${extracted.finalUrl}`);
      }

      const text = extracted.text;
      return {
        ok: true,
        requestedUrl,
        finalUrl: extracted.finalUrl,
        status,
        title: extracted.title,
        publishedAt: extracted.publishedAt,
        content: text.slice(0, maxChars),
        truncated: text.length > maxChars,
        images: extracted.images,
      };
    } finally {
      await page.close().catch(() => {});
    }
  } catch (error) {
    const refined = refineError(error);
    return {
      ok: false,
      requestedUrl,
      error: {
        code: refined.code,
        message: refined.message,
        retryable: refined.retryable,
        ...(refined.httpStatus !== undefined && { httpStatus: refined.httpStatus }),
        ...(refined.detail && { detail: refined.detail }),
      },
    };
  }
}
