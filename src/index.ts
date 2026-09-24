#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { randomInt, createHash } from "node:crypto";
import { scrapeQuery, closeBrowser } from "./scraper.js";
import { fetchUrl } from "./fetcher.js";

const server = new McpServer({
  name: "browper",
  version: "1.0.0",
});

function getFormattedNow(timeZone?: string) {
  const now = new Date();
  const resolvedTimeZone = timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const formatted = new Intl.DateTimeFormat("sv-SE", {
    timeZone: resolvedTimeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(now);
  return {
    iso: now.toISOString(),
    epochMs: now.getTime(),
    timeZone: resolvedTimeZone,
    formatted,
  };
}

server.tool(
  "scrape_query",
  "Search the web for a query (via DuckDuckGo) and return the scrape timestamp plus scraped results: title, url, snippet, and (by default) extracted full page text for each result.",
  {
    query: z.string().min(1).describe("The search query to look up"),
    maxResults: z
      .number()
      .int()
      .min(1)
      .max(20)
      .optional()
      .describe("Maximum number of results to return (default 5)"),
    fetchContent: z
      .boolean()
      .optional()
      .describe("If true (default), visit each result page and include extracted text content. Set to false to skip and only return title/url/snippet."),
  },
  async ({ query, maxResults, fetchContent }) => {
    try {
      const results = await scrapeQuery(query, { maxResults, fetchContent });
      const output = { scrapedAt: getFormattedNow(), results };
      return {
        content: [{ type: "text", text: JSON.stringify(output, null, 2) }],
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        content: [{ type: "text", text: `Scrape failed: ${message}` }],
        isError: true,
      };
    }
  }
);

server.tool(
  "fetch_url",
  "Open a specific URL in a headless browser and return its title, final URL (after redirects), HTTP status, and extracted page text. On failure, returns a refined error object with a stable `code` (e.g. DNS_NOT_RESOLVED, TIMEOUT, HTTP_NOT_FOUND, HTTP_FORBIDDEN, SSL_ERROR, BLOCKED_BY_BOT_CHECK), a human-readable `message`, and whether it is `retryable`.",
  {
    url: z.string().min(1).describe('The URL to open, e.g. "https://example.com/page". A bare domain like "example.com" is treated as https.'),
    maxChars: z
      .number()
      .int()
      .min(100)
      .max(100000)
      .optional()
      .describe("Maximum number of characters of page text to return (default 10000)."),
  },
  async ({ url, maxChars }) => {
    const result = await fetchUrl(url, { maxChars });
    const output = { fetchedAt: getFormattedNow(), ...result };
    return {
      content: [{ type: "text", text: JSON.stringify(output, null, 2) }],
      ...(!result.ok && { isError: true }),
    };
  }
);

server.tool(
  "get_current_time",
  "Get the current date and time, optionally in a specific IANA time zone (e.g. \"Asia/Seoul\", \"UTC\", \"America/New_York\"). Defaults to the server's local time zone.",
  {
    timeZone: z
      .string()
      .optional()
      .describe("IANA time zone name, e.g. \"Asia/Seoul\". Defaults to the server's local time zone."),
  },
  async ({ timeZone }) => {
    try {
      const result = getFormattedNow(timeZone);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        content: [{ type: "text", text: `Failed to get current time: ${message}` }],
        isError: true,
      };
    }
  }
);

server.tool(
  "generate_random",
  "Generate one or more cryptographically random integers within an inclusive [min, max] range.",
  {
    min: z.number().int().describe("Inclusive lower bound."),
    max: z.number().int().describe("Inclusive upper bound. Must be >= min."),
    count: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .describe("How many random values to generate (default 1, max 100)."),
  },
  async ({ min, max, count }) => {
    try {
      if (max < min) throw new Error(`max (${max}) must be >= min (${min})`);
      const n = count ?? 1;
      // randomInt's upper bound is exclusive, so +1 makes `max` itself reachable.
      const values = Array.from({ length: n }, () => randomInt(min, max + 1));
      const result = n === 1 ? { value: values[0] } : { values };
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { content: [{ type: "text", text: `Failed to generate random value: ${message}` }], isError: true };
    }
  }
);

server.tool(
  "sha256_hash",
  "Compute the SHA-256 hash of a given text string.",
  {
    text: z.string().describe("The text to hash."),
    encoding: z.enum(["hex", "base64"]).optional().describe('Output encoding (default "hex").'),
  },
  async ({ text, encoding }) => {
    try {
      const hash = createHash("sha256").update(text, "utf8").digest(encoding ?? "hex");
      return { content: [{ type: "text", text: JSON.stringify({ algorithm: "sha256", encoding: encoding ?? "hex", hash }) }] };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { content: [{ type: "text", text: `Failed to hash text: ${message}` }], isError: true };
    }
  }
);

async function shutdown() {
  await closeBrowser();
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

const transport = new StdioServerTransport();
await server.connect(transport);
