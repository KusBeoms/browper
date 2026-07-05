import puppeteer, { Browser } from "puppeteer";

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
const NAV_TIMEOUT_MS = 15000;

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

let browserPromise: Promise<Browser> | null = null;

function getBrowser(): Promise<Browser> {
  if (!browserPromise) {
    browserPromise = puppeteer.launch({
      headless: true,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
  }
  return browserPromise;
}

export async function closeBrowser(): Promise<void> {
  if (browserPromise) {
    const browser = await browserPromise;
    await browser.close();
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

  const browser = await getBrowser();
  const page = await browser.newPage();
  page.setDefaultNavigationTimeout(NAV_TIMEOUT_MS);
  await page.setUserAgent(
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
  );

  let results: ScrapeResult[];
  try {
    const searchUrl = `https://www.bing.com/search?q=${encodeURIComponent(query)}&setlang=ko&cc=KR`;
    await page.goto(searchUrl, { waitUntil: "domcontentloaded" });

    results = await page.evaluate(() => {
      function resolveBingUrl(rawHref: string): string {
        try {
          const parsed = new URL(rawHref, location.href);
          const u = parsed.searchParams.get("u");
          if (u && u.startsWith("a1")) {
            let b64 = u.slice(2).replace(/-/g, "+").replace(/_/g, "/");
            while (b64.length % 4) b64 += "=";
            return atob(b64);
          }
        } catch {
          // fall through to raw href
        }
        return rawHref;
      }

      const items = Array.from(document.querySelectorAll("li.b_algo"));
      return items.map((item) => {
        const titleEl = item.querySelector("h2 a") as HTMLAnchorElement | null;
        const snippetEl = item.querySelector(".b_caption p, .b_algoSlug, .b_lineclamp2, .b_lineclamp3, .b_lineclamp4");
        const rawHref = titleEl?.href ?? "";
        return {
          title: titleEl?.textContent?.trim() ?? "",
          url: resolveBingUrl(rawHref),
          snippet: snippetEl?.textContent?.trim() ?? "",
        };
      });
    });
  } finally {
    await page.close();
  }

  results = results.filter((r) => r.url && isAllowedUrl(r.url)).slice(0, maxResults);

  if (fetchContent) {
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
