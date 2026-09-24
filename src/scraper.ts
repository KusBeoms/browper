import { Browser } from "puppeteer";
import { assessPage, extractPage, loadPage, type JunkReason, type PageImage } from "./page.js";
import { ddgDateRange, parseLooseDate, parseMaxAge, formatDay } from "./dates.js";
// puppeteer-extra + stealth: plain puppeteer's headless Chrome has tells
// (navigator.webdriver, missing plugins/mimeTypes, headless-only UA quirks)
// that search engines fingerprint and block on. The stealth plugin patches
// those out so scrape requests look like a normal browser.
//
// Imported as `* as` + unwrapped manually (rather than a default import)
// because these packages' CJS-authored type declarations don't resolve
// cleanly to a default export under this project's Node16 module
// resolution - `any` here trades type safety for not fighting the resolver
// over a two-call surface (`.use()`, `.launch()`).
import * as puppeteerExtraModule from "puppeteer-extra";
import stealthPluginModule from "puppeteer-extra-plugin-stealth";

const puppeteerExtra: any = (puppeteerExtraModule as any).default ?? puppeteerExtraModule;
const StealthPlugin: any = stealthPluginModule;

puppeteerExtra.use(StealthPlugin());

export interface ScrapeResult {
  title: string;
  url: string;
  snippet: string;
  // "YYYY-MM-DD" from the page itself, else from the search index; null if unknown.
  publishedAt: string | null;
  content?: string;
  images?: PageImage[];
}

export type SkipReason = JunkReason | "OUTDATED" | "NOT_AN_ARTICLE" | "IRRELEVANT" | "FETCH_FAILED" | "BLOCKED_BY_BOT_CHECK";

export interface SkippedResult {
  url: string;
  reason: SkipReason;
}

export type ScrapeStatus = "OK" | "NO_RESULTS" | "LOW_RELEVANCE";

export interface ScrapeResponse {
  status: ScrapeStatus;
  // Present when status != OK: tells the caller to retry with a different query.
  action?: "RETRY_WITH_DIFFERENT_QUERY";
  retryHint?: { message: string; suggestions: string[] };
  results: ScrapeResult[];
  skipped: SkippedResult[];
}

export interface ScrapeOptions {
  maxResults?: number;
  fetchContent?: boolean;
  contentMaxChars?: number;
  // Only keep results published within this window, e.g. "3m", "2w", "7d", "1y".
  maxAge?: string;
}

const DEFAULT_MAX_RESULTS = 5;
const DEFAULT_CONTENT_MAX_CHARS = 3000;
const MIN_CONTENT_CHARS = 200;
const MAX_SEARCH_PAGES = 3;
const FETCH_CONCURRENCY = 4;
export const NAV_TIMEOUT_MS = 15000;

// Only results whose hostname matches (or is a subdomain of) one of these
// domains are kept. Add more trusted domains here as needed.
const ALLOWED_DOMAINS = [
  // 사용자 지정 핵심 도메인
  "namu.wiki",
  "google.com",
  "google.co.kr",
  "cloudflare.com",
  "tistory.com",
  "naver.com",
  "kusbeoms.com",

  // 국내 주요 대기업 공식 사이트
  "samsung.com",
  "sk.com",
  "skhynix.com",
  "lg.com",
  "lge.com",
  "hyundai.com",
  "hyundai.co.kr",
  "hyundai-motorgroup.com",
  "kia.com",
  "kakaocorp.com",
  "kakao.com",
  "posco.co.kr",
  "posco.com",
  "lotte.co.kr",
  "hanwha.co.kr",
  "hanwha.com",
  "doosan.com",
  "gs.co.kr",
  "cj.net",
  "kt.com",

  // 세계 주요 대기업 공식 사이트
  "apple.com",
  "microsoft.com",
  "amazon.com",
  "meta.com",
  "tesla.com",
  "nvidia.com",
  "intel.com",
  "tsmc.com",
  "toyota-global.com",
  "sony.com",
  "ibm.com",
  "oracle.com",
  "netflix.com",
  "walmart.com",
  "berkshirehathaway.com",
  "jpmorganchase.com",
  "visa.com",
  "boeing.com",
  "siemens.com",
  "volkswagen.com",

  // 백과사전 / 참고자료
  "wikipedia.org",

  // 정부 / 공공기관 (모든 *.go.kr 서브도메인 포함)
  "go.kr",

  // 금융 정보
  "finance.yahoo.com",
  "yahoo.com",
  "investing.com",
  "alphasquare.co.kr",
  "bloomberg.com",
  "reuters.com",
  "cnbc.com",
  "wsj.com",
  "ft.com",

  // 국내 주요 언론사
  "yna.co.kr",
  "chosun.com",
  "joongang.co.kr",
  "donga.com",
  "hani.co.kr",
  "khan.co.kr",
  "hankyung.com",
  "mk.co.kr",
  "sedaily.com",
  "edaily.co.kr",
  "ytn.co.kr",
  "kbs.co.kr",
  "mbc.co.kr",
  "sbs.co.kr",

  // 해외 주요 언론사
  "bbc.com",
  "nytimes.com",
  "cnn.com",
];

function isAllowedUrl(rawUrl: string): boolean {
  try {
    const hostname = new URL(rawUrl).hostname.toLowerCase();
    return ALLOWED_DOMAINS.some(
      (domain) => hostname === domain || hostname.endsWith(`.${domain}`)
    );
  } catch {
    return false;
  }
}

const MAX_SEARCH_ATTEMPTS = 3;

// Text that shows up on a search engine's bot-check/CAPTCHA/anomaly page
// instead of real results (Bing's Korean and English challenge pages, DDG's
// anomaly notice, and generic phrasing other engines reuse). Matching this
// distinguishes "blocked" from "genuinely zero results" so callers get a
// real error instead of a silently empty result set.
const BLOCK_INDICATORS = [
  /계속하려면.*(과제|퍼즐).*해결/i,
  /사람인지\s*확인/i,
  /unusual traffic/i,
  /automated (queries|requests)/i,
  /solve.{0,20}(puzzle|captcha)/i,
  /verify you are human/i,
  /detected unusual activity/i,
];

export function looksBlocked(bodyText: string): boolean {
  return BLOCK_INDICATORS.some((re) => re.test(bodyText));
}

let browserPromise: Promise<Browser> | null = null;

async function launchBrowser(): Promise<Browser> {
  return puppeteerExtra.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  });
}

// Returns a live browser, transparently relaunching if the cached instance
// has crashed or disconnected since the last call.
export async function getBrowser(): Promise<Browser> {
  if (browserPromise) {
    const browser = await browserPromise.catch(() => null);
    if (browser && browser.isConnected()) {
      return browser;
    }
    browserPromise = null;
  }
  browserPromise = launchBrowser();
  return browserPromise;
}

export async function closeBrowser(): Promise<void> {
  if (browserPromise) {
    const browser = await browserPromise.catch(() => null);
    if (browser) {
      await browser.close().catch(() => {});
    }
    browserPromise = null;
  }
}

function isHomepage(rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl);
    return /^\/?(index\.\w+)?$/.test(url.pathname) && !url.search;
  } catch {
    return false;
  }
}

interface SearchHit {
  title: string;
  url: string;
  snippet: string;
  // Date DuckDuckGo shows for the result (only present when a date filter is set).
  indexedAt: string | null;
}

// Query words used for a rough relevance check: search operators, excluded
// terms and quotes are stripped; one-letter tokens carry no signal.
function queryTerms(query: string): string[] {
  return query
    .replace(/\b(site|inurl|intitle|filetype):\S+/gi, " ")
    .replace(/(^|\s)-\S+/g, " ")
    .replace(/["'“”‘’()]/g, " ")
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length >= 2);
}

// Fraction of query terms that appear somewhere in the text (substring match,
// so Korean terms still match when followed by particles like 은/는/의).
function relevance(terms: string[], text: string): number {
  if (terms.length === 0) return 1;
  const lower = text.toLowerCase();
  return terms.filter((t) => lower.includes(t)).length / terms.length;
}

const LOW_RELEVANCE_THRESHOLD = 0.5;

function buildRetryHint(
  query: string,
  status: Exclude<ScrapeStatus, "OK">,
  context: { maxAge?: string; allFilteredByDomain: boolean }
): { message: string; suggestions: string[] } {
  const terms = queryTerms(query);
  const suggestions: string[] = [];
  if (context.maxAge) suggestions.push(`검색 기간을 넓히거나(maxAge="${context.maxAge}"보다 긴 값) maxAge 없이 다시 검색하세요.`);
  if (/["“”]|\b(site|inurl|intitle|filetype):/i.test(query)) suggestions.push("따옴표나 site: 같은 검색 연산자를 빼고 검색하세요.");
  if (terms.length >= 4) suggestions.push("키워드를 핵심 단어 2~3개로 줄여서 검색하세요.");
  if (terms.length <= 1) suggestions.push("대상을 더 구체적으로 좁히는 키워드를 추가하세요.");
  if (context.allFilteredByDomain) suggestions.push("검색 결과가 모두 허용되지 않은 사이트였습니다. 뉴스/백과사전/공식 사이트에서 쓸 법한 표현으로 바꿔 보세요.");
  suggestions.push(/[가-힣]/.test(query) ? "같은 내용을 영어 검색어로 바꿔 검색해 보세요." : "같은 내용을 한국어 검색어로 바꿔 검색해 보세요.");
  suggestions.push("동의어나 더 일반적인 표현으로 바꿔 검색해 보세요.");

  const message =
    status === "NO_RESULTS"
      ? "유의미한 검색 결과를 찾지 못했습니다. 검색어를 바꿔서 다시 시도하세요."
      : "검색 결과가 검색어와 관련성이 낮아 보입니다. 검색어를 바꿔서 다시 시도하세요.";
  return { message, suggestions };
}

export async function scrapeQuery(query: string, options: ScrapeOptions = {}): Promise<ScrapeResponse> {
  const maxResults = options.maxResults ?? DEFAULT_MAX_RESULTS;
  const fetchContent = options.fetchContent ?? true;
  const contentMaxChars = options.contentMaxChars ?? DEFAULT_CONTENT_MAX_CHARS;

  let cutoffDay: string | null = null;
  let dateRange: string | undefined;
  if (options.maxAge) {
    const cutoff = parseMaxAge(options.maxAge);
    if (!cutoff) throw new Error(`Invalid maxAge "${options.maxAge}" (expected e.g. "7d", "2w", "3m", "1y")`);
    cutoffDay = formatDay(cutoff);
    dateRange = ddgDateRange(cutoff);
  }
  const isOutdated = (day: string | null) => !!(cutoffDay && day && day < cutoffDay);

  // Content fetching filters out junk pages, so gather spare candidates.
  const wanted = fetchContent ? maxResults * 3 : maxResults;
  const hits = await searchWithRetry(query, dateRange, (found) => found.filter((h) => isAllowedUrl(h.url)).length >= wanted);

  const skipped: SkippedResult[] = [];
  const seen = new Set<string>();
  const candidates: SearchHit[] = [];
  for (const hit of hits) {
    if (!hit.url || seen.has(hit.url) || !isAllowedUrl(hit.url)) continue;
    seen.add(hit.url);
    if (isOutdated(hit.indexedAt)) skipped.push({ url: hit.url, reason: "OUTDATED" });
    // A site's front page always looks "recent", but it isn't a post.
    else if (cutoffDay && isHomepage(hit.url)) skipped.push({ url: hit.url, reason: "NOT_AN_ARTICLE" });
    else candidates.push(hit);
  }

  const terms = queryTerms(query);
  const results: ScrapeResult[] = [];
  const scores: number[] = [];
  const accept = (result: ScrapeResult, fullText: string): void => {
    const score = relevance(terms, `${result.title} ${result.snippet} ${fullText}`);
    if (score === 0) {
      skipped.push({ url: result.url, reason: "IRRELEVANT" });
    } else if (results.length < maxResults) {
      results.push(result);
      scores.push(score);
    }
  };

  if (!fetchContent) {
    for (const hit of candidates) {
      if (results.length >= maxResults) break;
      accept({ title: hit.title, url: hit.url, snippet: hit.snippet, publishedAt: hit.indexedAt }, "");
    }
  } else {
    const browser = await getBrowser();
    for (let i = 0; i < candidates.length && results.length < maxResults; i += FETCH_CONCURRENCY) {
      const chunk = candidates.slice(i, i + FETCH_CONCURRENCY);
      const outcomes = await Promise.all(chunk.map((hit) => fetchCandidate(browser, hit)));
      chunk.forEach((hit, j) => {
        const outcome = outcomes[j];
        if ("reason" in outcome) {
          skipped.push({ url: hit.url, reason: outcome.reason });
          return;
        }
        const publishedAt = outcome.publishedAt ?? hit.indexedAt;
        if (isOutdated(publishedAt)) {
          skipped.push({ url: hit.url, reason: "OUTDATED" });
          return;
        }
        accept(
          {
            title: outcome.title || hit.title,
            url: hit.url,
            snippet: hit.snippet,
            publishedAt,
            content: outcome.text.slice(0, contentMaxChars),
            images: outcome.images,
          },
          outcome.text
        );
      });
    }
  }

  let status: ScrapeStatus = "OK";
  if (results.length === 0) status = "NO_RESULTS";
  else if (Math.max(...scores) < LOW_RELEVANCE_THRESHOLD) status = "LOW_RELEVANCE";

  return {
    status,
    ...(status !== "OK" && {
      action: "RETRY_WITH_DIFFERENT_QUERY" as const,
      retryHint: buildRetryHint(query, status, {
        maxAge: options.maxAge,
        allFilteredByDomain: hits.length > 0 && seen.size === 0,
      }),
    }),
    results,
    skipped,
  };
}

async function searchWithRetry(
  query: string,
  dateRange: string | undefined,
  enough: (hits: SearchHit[]) => boolean
): Promise<SearchHit[]> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= MAX_SEARCH_ATTEMPTS; attempt++) {
    try {
      return await runSearch(query, dateRange, enough);
    } catch (error) {
      lastError = error;
      // The cached browser/page may be in a bad state (crashed tab, dead
      // connection); force a fresh browser on the next attempt.
      await closeBrowser();
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

// DuckDuckGo's no-JS HTML endpoint (as opposed to the normal JS-heavy
// duckduckgo.com/?q=) - plain server-rendered result markup, no bot
// challenge in front of it under normal request volume, so it's a steadier
// primary source than Bing (which CAPTCHA-walls headless traffic quickly).
// Follows the "Next" button until `enough` is satisfied or MAX_SEARCH_PAGES.
async function runSearch(
  query: string,
  dateRange: string | undefined,
  enough: (hits: SearchHit[]) => boolean
): Promise<SearchHit[]> {
  const browser = await getBrowser();
  const page = await browser.newPage();
  page.setDefaultNavigationTimeout(NAV_TIMEOUT_MS);
  await page.setUserAgent(
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
  );

  try {
    // df accepts d/w/m/y or a custom "YYYY-MM-DD..YYYY-MM-DD" range.
    const params = new URLSearchParams({ q: query, kl: "kr-kr" });
    if (dateRange) params.set("df", dateRange);
    await page.goto(`https://html.duckduckgo.com/html/?${params}`, { waitUntil: "domcontentloaded" });

    const hits: SearchHit[] = [];
    for (let pageNo = 1; ; pageNo++) {
      const bodyText = await page.evaluate(() => document.body?.innerText ?? "");
      if (looksBlocked(bodyText)) {
        throw new Error("Search engine returned a bot-check/CAPTCHA page instead of results");
      }

      const pageHits = await page.evaluate(() => {
        function resolveDdgUrl(rawHref: string): string {
          try {
            const parsed = new URL(rawHref, location.href);
            // DDG's html endpoint routes result clicks through /l/?uddg=<encoded-target> -
            // unwrap it so callers get the real destination, not a DDG redirect link.
            const uddg = parsed.searchParams.get("uddg");
            if (uddg) return decodeURIComponent(uddg);
          } catch {
            // fall through to raw href
          }
          return rawHref;
        }

        const items = Array.from(document.querySelectorAll(".result:not(.result--ad)"));
        return items.map((item) => {
          const titleEl = item.querySelector("a.result__a") as HTMLAnchorElement | null;
          const snippetEl = item.querySelector(".result__snippet");
          const rawHref = titleEl?.getAttribute("href") ?? "";
          // With a date filter, DDG appends the result's date as a bare
          // <span> after the URL: "2026-09-23T00:00:00.0000000".
          const dateText = item.querySelector(".result__extras__url > span:last-child")?.textContent ?? "";
          return {
            title: titleEl?.textContent?.trim() ?? "",
            url: resolveDdgUrl(rawHref),
            snippet: snippetEl?.textContent?.trim() ?? "",
            dateText: dateText.trim(),
          };
        });
      });

      for (const { dateText, ...hit } of pageHits) {
        const date = parseLooseDate(dateText);
        hits.push({ ...hit, indexedAt: date ? formatDay(date) : null });
      }
      if (pageHits.length === 0 || pageNo >= MAX_SEARCH_PAGES || enough(hits)) break;

      // Pagination is a POST form; page 2+ also has a "Previous" form.
      const NEXT_FORM = ".nav-link form:not(:has(input[value*='Prev' i], input[value*='이전']))";
      if (!(await page.$(NEXT_FORM))) break;
      await Promise.all([
        page.waitForNavigation({ waitUntil: "domcontentloaded" }),
        page.$$eval(NEXT_FORM, (forms) => (forms.pop() as HTMLFormElement | undefined)?.submit()),
      ]);
    }
    return hits;
  } finally {
    await page.close().catch(() => {});
  }
}

type CandidateOutcome =
  | { title: string; text: string; images: PageImage[]; publishedAt: string | null }
  | { reason: SkipReason };

// Open a search result with JS rendering and decide whether it is usable.
async function fetchCandidate(browser: Browser, hit: SearchHit): Promise<CandidateOutcome> {
  const page = await browser.newPage().catch(() => null);
  if (!page) return { reason: "FETCH_FAILED" };
  page.setDefaultNavigationTimeout(NAV_TIMEOUT_MS);
  try {
    const response = await loadPage(page, hit.url);
    if ((response?.status() ?? 200) >= 400) return { reason: "ERROR_PAGE" };

    const extracted = await extractPage(page);
    if (looksBlocked(extracted.text)) return { reason: "BLOCKED_BY_BOT_CHECK" };
    const junk = assessPage(hit.url, extracted, { minChars: MIN_CONTENT_CHARS, rejectCrossSite: true });
    if (junk) return { reason: junk };

    return {
      title: extracted.title,
      text: extracted.text,
      images: extracted.images,
      publishedAt: extracted.publishedAt,
    };
  } catch {
    return { reason: "FETCH_FAILED" };
  } finally {
    await page.close().catch(() => {});
  }
}
