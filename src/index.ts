#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { scrapeQuery, closeBrowser } from "./scraper.js";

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
  "Search the web for a query (via Bing) and return the scrape timestamp plus scraped results: title, url, snippet, and (by default) extracted full page text for each result.",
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

async function shutdown() {
  await closeBrowser();
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

const transport = new StdioServerTransport();
await server.connect(transport);
