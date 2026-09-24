import type { HTTPResponse, Page } from "puppeteer";
import { formatDay, parseLooseDate } from "./dates.js";

export interface PageImage {
  url: string;
  alt?: string;
}

export interface ExtractedPage {
  finalUrl: string;
  title: string;
  // Text of the main content region (article/main/...), whitespace-collapsed.
  text: string;
  images: PageImage[];
  // "YYYY-MM-DD", from page metadata or visible date text; null if not found.
  publishedAt: string | null;
  signals: {
    hasPasswordInput: boolean;
  };
}

// Why a page was judged not worth returning. Codes are shared with
// fetch_url's error codes.
export type JunkReason = "LOGIN_REQUIRED" | "ERROR_PAGE" | "REDIRECTED_AWAY" | "EMPTY_CONTENT";

export const JUNK_MESSAGES: Record<JunkReason, string> = {
  LOGIN_REQUIRED: "로그인이 필요한 페이지입니다.",
  ERROR_PAGE: "오류/삭제/존재하지 않음 안내 페이지입니다. (HTTP 상태는 정상이지만 내용이 오류 페이지)",
  REDIRECTED_AWAY: "요청한 문서가 아닌 다른 곳(홈페이지/다른 사이트)으로 리다이렉트되었습니다.",
  EMPTY_CONTENT: "페이지에 의미 있는 본문 내용이 없습니다.",
};

const STABLE_POLL_MS = 300;
const STABLE_BUDGET_MS = 4000;
const MAX_IMAGES = 10;

// Ads/trackers dominate load time on news sites and never contribute content.
const BLOCKED_HOSTS = /(^|\.)(doubleclick\.net|googlesyndication\.com|googleadservices\.com|google-analytics\.com|googletagmanager\.com|adservice\.google\.[a-z.]+|facebook\.net|criteo\.(com|net)|taboola\.com|outbrain\.com|scorecardresearch\.com|amazon-adsystem\.com|adnxs\.com|dable\.io|mobon\.net|realclick\.co\.kr|clickmon\.co\.kr|adpnut\.com)$/i;
const BLOCKED_TYPES = new Set(["media", "font"]);

async function blockNoise(page: Page): Promise<void> {
  await page.setRequestInterception(true);
  page.on("request", (req) => {
    if (req.isInterceptResolutionHandled()) return;
    let host = "";
    try {
      host = new URL(req.url()).hostname;
    } catch {
      // data:/blob: URLs - let them through
    }
    if (BLOCKED_TYPES.has(req.resourceType()) || BLOCKED_HOSTS.test(host)) req.abort().catch(() => {});
    else req.continue().catch(() => {});
  });
}

// blog.naver.com/<id>/<logNo> is an iframe shell; the mobile page has the
// post inline and loads much faster.
function rewriteUrl(url: string): string {
  const m = url.match(/^https?:\/\/blog\.naver\.com\/([\w-]+)\/(\d+)/);
  return m ? `https://m.blog.naver.com/${m[1]}/${m[2]}` : url;
}

// Navigate and wait until JS-rendered content has actually appeared:
// DOMContentLoaded alone misses SPA/CSR pages whose text is injected later.
// Waits for network idle, scrolls once to trigger lazy-loaded content/images,
// then waits until the visible text stops growing.
export async function loadPage(page: Page, url: string): Promise<HTTPResponse | null> {
  await blockNoise(page);
  let response: HTTPResponse | null = null;
  try {
    response = await page.goto(rewriteUrl(url), { waitUntil: "domcontentloaded" });
  } catch (error) {
    // Heavy pages can blow the navigation timeout while a slow third-party
    // script holds up DOMContentLoaded, even though the content is already
    // there. Only give up if nothing rendered.
    const isTimeout = error instanceof Error && (error.name === "TimeoutError" || /timeout/i.test(error.message));
    const rendered = await page.evaluate(() => document.body?.innerText.length ?? 0).catch(() => 0);
    if (!isTimeout || rendered === 0) throw error;
  }
  await settle(page);

  // Naver blog/cafe render the post inside an iframe; the outer document is
  // just a shell. Load the frame's document directly so extraction sees it.
  const frameSrc = await page
    .evaluate(() => (document.querySelector("iframe#mainFrame, iframe#cafe_main") as HTMLIFrameElement | null)?.src ?? "")
    .catch(() => "");
  if (frameSrc && /^https?:/.test(frameSrc)) {
    await page.goto(frameSrc, { waitUntil: "domcontentloaded" });
    await settle(page);
  }
  return response;
}

async function settle(page: Page): Promise<void> {
  // Short: sites with polling/analytics never go idle; the stable-text check
  // below is what actually detects when rendering is done.
  await page.waitForNetworkIdle({ idleTime: 500, timeout: 3000 }).catch(() => {});
  await page
    .evaluate(async () => {
      window.scrollTo(0, document.body?.scrollHeight ?? 0);
      await new Promise((r) => setTimeout(r, 400));
      window.scrollTo(0, 0);
    })
    .catch(() => {});

  const deadline = Date.now() + STABLE_BUDGET_MS;
  let lastLength = -1;
  let stableChecks = 0;
  while (Date.now() < deadline) {
    const length = await page.evaluate(() => document.body?.innerText.length ?? 0).catch(() => 0);
    if (length > 0 && length === lastLength) {
      if (++stableChecks >= 2) break;
    } else {
      stableChecks = 0;
    }
    lastLength = length;
    await new Promise((r) => setTimeout(r, STABLE_POLL_MS));
  }
}

interface RawExtraction {
  title: string;
  text: string;
  images: PageImage[];
  dateCandidates: string[];
  hasPasswordInput: boolean;
}

export async function extractPage(page: Page): Promise<ExtractedPage> {
  const raw: RawExtraction = await page.evaluate((maxImages: number) => {
    // Hide page chrome so body-level fallback text isn't mostly menus/footers.
    // (The page is thrown away afterwards, so mutating it is fine.)
    for (const el of document.querySelectorAll<HTMLElement>(
      "nav, footer, aside, [role=navigation], [role=contentinfo], [role=banner], header"
    )) {
      if (el.tagName === "HEADER" && el.closest("article, main")) continue;
      el.style.display = "none";
    }

    // Pick the main content region: the known content container with the
    // most text, falling back to <body>.
    const ROOT_SELECTORS = [
      "article", "main", "[role=main]", "[itemprop=articleBody]",
      ".se-main-container", "#postViewArea", // Naver blog
      "#dic_area", "#newsct_article", "#articleBodyContents", // Naver news
      ".tt_article_useless_p_margin", ".entry-content", ".article_view", // Tistory / WordPress
      "#mw-content-text", // Wikipedia
      ".article-body", ".article_body", "#article-body", "#content", ".content", ".post",
    ];
    let root: HTMLElement = document.body;
    let best = 0;
    for (const el of document.querySelectorAll<HTMLElement>(ROOT_SELECTORS.join(","))) {
      const len = el.innerText?.length ?? 0;
      if (len > best && len >= 200) {
        best = len;
        root = el;
      }
    }

    // ---- images ----
    const images: { url: string; alt?: string }[] = [];
    const seen = new Set<string>();
    const JUNK_IMG = /(icon|logo|sprite|avatar|emoji|emoticon|favicon|btn_|button|pixel|spacer|blank\.|loading|placeholder|badge|\/ads?\/|banner|profile|reporter|byline|branding|promotion|subscribe)/i;
    const JUNK_ALT = /(배너|banner|광고|구독|로고|logo|프로필|profile|아이콘|icon|프로모션|promotion)/i;
    const addImage = (src: string | null | undefined, alt?: string | null) => {
      if (!src || (alt && JUNK_ALT.test(alt))) return;
      let abs: string;
      try {
        abs = new URL(src.trim(), location.href).href;
      } catch {
        return;
      }
      if (!/^https?:/.test(abs) || /\.svg(\?|$)/i.test(abs) || JUNK_IMG.test(abs)) return;
      if (seen.has(abs)) return;
      seen.add(abs);
      // Some sites double-escape alt text ("&quot;"); decode it once more.
      const decoder = document.createElement("textarea");
      decoder.innerHTML = alt ?? "";
      const cleanAlt = decoder.value.replace(/\s+/g, " ").trim();
      images.push(cleanAlt ? { url: abs, alt: cleanAlt } : { url: abs });
    };
    const largestFromSrcset = (srcset: string | null) => {
      if (!srcset) return null;
      let bestUrl: string | null = null;
      let bestW = -1;
      for (const part of srcset.split(",")) {
        const [u, d] = part.trim().split(/\s+/);
        const w = parseFloat(d ?? "1") || 1;
        if (u && w > bestW) {
          bestW = w;
          bestUrl = u;
        }
      }
      return bestUrl;
    };

    const og = document.querySelector<HTMLMetaElement>('meta[property="og:image"], meta[name="twitter:image"]')?.content;
    addImage(og, document.querySelector<HTMLMetaElement>('meta[property="og:image:alt"]')?.content);

    for (const img of root.querySelectorAll("img")) {
      if (images.length >= maxImages) break;
      const lazy =
        img.getAttribute("data-lazy-src") || img.getAttribute("data-src") ||
        img.getAttribute("data-original") || img.getAttribute("data-lazy");
      const src = lazy || largestFromSrcset(img.getAttribute("srcset")) || img.currentSrc || img.getAttribute("src");
      // Skip tracking pixels / inline icons. Size is unknown (0) for lazy
      // images that never loaded; give those the benefit of the doubt.
      const rect = img.getBoundingClientRect();
      if (!lazy && rect.width === 0 && rect.height === 0) continue; // hidden
      const w = Math.max(img.naturalWidth, rect.width, Number(img.getAttribute("width")) || 0);
      const h = Math.max(img.naturalHeight, rect.height, Number(img.getAttribute("height")) || 0);
      if ((w > 0 && w < 100) || (h > 0 && h < 80)) continue;
      addImage(src, img.getAttribute("alt"));
    }

    // ---- published date candidates, most reliable first ----
    const dateCandidates: string[] = [];
    const META_DATES = [
      'meta[property="article:published_time"]', 'meta[name="article:published_time"]',
      'meta[itemprop="datePublished"]', 'meta[name="pubdate"]', 'meta[name="publishdate"]',
      'meta[name="date"]', 'meta[name="DC.date.issued"]', 'meta[property="og:published_time"]',
      'meta[property="article:modified_time"]', 'meta[property="og:updated_time"]',
    ];
    for (const sel of META_DATES) {
      const v = document.querySelector<HTMLMetaElement>(sel)?.content;
      if (v) dateCandidates.push(v);
    }
    const findLdDate = (node: unknown): void => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) return node.forEach(findLdDate);
      const obj = node as Record<string, unknown>;
      for (const key of ["datePublished", "dateCreated", "uploadDate", "dateModified"]) {
        if (typeof obj[key] === "string") dateCandidates.push(obj[key] as string);
      }
      if (obj["@graph"]) findLdDate(obj["@graph"]);
    };
    for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
      try {
        findLdDate(JSON.parse(s.textContent ?? ""));
      } catch {
        // malformed JSON-LD is common; ignore
      }
    }
    const timeEl = root.querySelector("time[datetime]") ?? document.querySelector("time[datetime]");
    if (timeEl) dateCandidates.push(timeEl.getAttribute("datetime") ?? "");
    const VISIBLE_DATES = [
      ".se_publishDate", ".blog_date", "._ARTICLE_DATE_TIME", ".media_end_head_info_datestamp_time",
      ".date", ".article-date", ".post-date", ".published", ".byline time",
    ];
    for (const el of document.querySelectorAll<HTMLElement>(VISIBLE_DATES.join(","))) {
      const v = el.getAttribute("data-date-time") || el.innerText;
      if (v) dateCandidates.push(v);
      if (dateCandidates.length > 30) break;
    }
    // Last resort: first date-looking string near the top of the content.
    const head = root.innerText.slice(0, 600).match(/\d{4}\s*[.\-/년]\s*\d{1,2}\s*[.\-/월]\s*\d{1,2}/);
    if (head) dateCandidates.push(head[0]);

    return {
      title: document.title ?? "",
      text: root.innerText ?? "",
      images,
      dateCandidates,
      hasPasswordInput: !!document.querySelector('input[type="password"]'),
    };
  }, MAX_IMAGES);

  let publishedAt: string | null = null;
  for (const candidate of raw.dateCandidates) {
    const date = parseLooseDate(candidate);
    if (date) {
      publishedAt = formatDay(date);
      break;
    }
  }

  return {
    finalUrl: page.url(),
    title: raw.title.trim(),
    text: raw.text.replace(/\s+/g, " ").trim(),
    images: raw.images,
    publishedAt,
    signals: { hasPasswordInput: raw.hasPasswordInput },
  };
}

const LOGIN_URL = /(^|[/.?&=_-])(login|log-in|signin|sign-in|sign_in|nidlogin|oauth|sso|auth|accounts?)([/.?&=_-]|$)/i;
const LOGIN_TEXT = /(로그인(이|을)?\s*(필요|해\s*주세요|하세요|후)|회원만|please\s+(log|sign)\s*in|(log|sign)\s*in\s+to\s+(continue|view|see)|login required|you must be logged in)/i;
const ERROR_TEXT = /(\b404\b|not\s+found|페이지를\s*찾을\s*수\s*없|존재하지\s*않는\s*(페이지|게시|글|문서|기사)|삭제(된|되었)|비공개|접근(할\s*수\s*없|이\s*제한|\s*권한)|권한이\s*없|page\s+(does\s*not|doesn'?t|no\s+longer)\s+exist|has\s+been\s+(removed|deleted)|something\s+went\s+wrong|오류가\s*발생|error\s+occurred|잘못된\s*(접근|경로|요청))/i;
// Pages this short are judged mostly on their text; longer pages are
// probably real content that merely mentions "404" or "login" somewhere.
const SHORT_PAGE_CHARS = 1500;

function normalizedHost(url: URL): string {
  return url.hostname.toLowerCase().replace(/^(www|m|mobile)\./, "");
}

function isRootPath(url: URL): boolean {
  return /^\/?(index\.\w+)?$/.test(url.pathname) && !url.search;
}

export interface AssessOptions {
  // Minimum main-content length to count as meaningful.
  minChars: number;
  // Treat landing on a different site as junk (true for search results,
  // where it usually means an expired link; false for fetch_url, where the
  // caller may deliberately pass a short link).
  rejectCrossSite: boolean;
}

// Decide whether an HTTP-200 page is actually useful, or is a login wall,
// a "soft 404", a redirect to somewhere unrelated, or an empty shell.
export function assessPage(requestedUrl: string, page: ExtractedPage, options: AssessOptions): JunkReason | null {
  let requested: URL | null = null;
  let final: URL | null = null;
  try {
    requested = new URL(requestedUrl);
    final = new URL(page.finalUrl);
  } catch {
    // unparsable URL: skip the redirect checks
  }
  const short = page.text.length < SHORT_PAGE_CHARS;
  const titleAndHead = `${page.title} ${page.text.slice(0, 300)}`;

  if (requested && final) {
    const landedOnLogin = LOGIN_URL.test(final.hostname + final.pathname) && !LOGIN_URL.test(requested.hostname + requested.pathname);
    if (landedOnLogin) return "LOGIN_REQUIRED";
  }
  if (short && (page.signals.hasPasswordInput || LOGIN_TEXT.test(titleAndHead))) return "LOGIN_REQUIRED";

  if (requested && final && requested.href !== final.href) {
    const rh = normalizedHost(requested);
    const fh = normalizedHost(final);
    const sameSite = rh === fh || rh.endsWith(`.${fh}`) || fh.endsWith(`.${rh}`);
    if (options.rejectCrossSite && !sameSite) return "REDIRECTED_AWAY";
    // Asked for a specific document, got bounced to the site's homepage.
    if (sameSite && !isRootPath(requested) && isRootPath(final)) return "REDIRECTED_AWAY";
  }

  if (short && ERROR_TEXT.test(titleAndHead)) return "ERROR_PAGE";
  if (page.text.length < options.minChars) return "EMPTY_CONTENT";
  return null;
}
