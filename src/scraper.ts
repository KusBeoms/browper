import { Browser } from "puppeteer";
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
  content?: string;
}

export interface ScrapeOptions {
  maxResults?: number;
  fetchContent?: boolean;
  contentMaxChars?: number;
}

const DEFAULT_MAX_RESULTS = 5;
const DEFAULT_CONTENT_MAX_CHARS = 3000;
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

export async function scrapeQuery(
  query: string,
  options: ScrapeOptions = {}
): Promise<ScrapeResult[]> {
  const maxResults = options.maxResults ?? DEFAULT_MAX_RESULTS;
  const fetchContent = options.fetchContent ?? true;
  const contentMaxChars = options.contentMaxChars ?? DEFAULT_CONTENT_MAX_CHARS;

  let lastError: unknown;
  for (let attempt = 1; attempt <= MAX_SEARCH_ATTEMPTS; attempt++) {
    try {
      const rawResults = await runSearch(query, maxResults);
      const results = rawResults.filter((r) => r.url && isAllowedUrl(r.url)).slice(0, maxResults);

      if (fetchContent) {
        const browser = await getBrowser();
        await Promise.all(
          results.map(async (result) => {
            try {
              result.content = await fetchPageText(browser, result.url, contentMaxChars);
            } catch {
              result.content = undefined;
            }
          })
        );
      }

      return results;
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
async function runSearch(query: string, maxResults: number): Promise<ScrapeResult[]> {
  const browser = await getBrowser();
  const page = await browser.newPage();
  page.setDefaultNavigationTimeout(NAV_TIMEOUT_MS);
  await page.setUserAgent(
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
  );

  try {
    const searchUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}&kl=kr-kr`;
    await page.goto(searchUrl, { waitUntil: "domcontentloaded" });

    const bodyText = await page.evaluate(() => document.body?.innerText ?? "");
    if (looksBlocked(bodyText)) {
      throw new Error("Search engine returned a bot-check/CAPTCHA page instead of results");
    }

    return await page.evaluate(() => {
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

      const items = Array.from(document.querySelectorAll(".result, .web-result"));
      return items.map((item) => {
        const titleEl = item.querySelector("a.result__a") as HTMLAnchorElement | null;
        const snippetEl = item.querySelector(".result__snippet");
        const rawHref = titleEl?.getAttribute("href") ?? "";
        return {
          title: titleEl?.textContent?.trim() ?? "",
          url: resolveDdgUrl(rawHref),
          snippet: snippetEl?.textContent?.trim() ?? "",
        };
      });
    });
  } finally {
    await page.close().catch(() => {});
  }
}

async function fetchPageText(
  browser: Browser,
  url: string,
  maxChars: number
): Promise<string> {
  const page = await browser.newPage();
  page.setDefaultNavigationTimeout(NAV_TIMEOUT_MS);
  try {
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await page.waitForNetworkIdle({ idleTime: 500, timeout: 5000 }).catch(() => {});
    const text = await page.evaluate(() => document.body?.innerText ?? "");
    return text.replace(/\s+/g, " ").trim().slice(0, maxChars);
  } finally {
    await page.close();
  }
}
