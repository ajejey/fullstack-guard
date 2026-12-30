/**
 * tools/explore-tool.ts
 *
 * The first tool to reach for: one question in, the code, the way it connects
 * and what depends on it out. The work is in graph/explore.ts, run by the
 * helper process.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Engine } from "../engine/client.js";

export function registerExploreTool(server: Pick<McpServer, "tool">, engine: Engine): void {
  server.tool(
    "explore",
    "Ask one question about this codebase and get the whole picture in one answer: the source with line numbers, how the pieces connect " +
      "from the screen through fetch and the API route to the database model, and everything that depends on them (callers, pages, routes, tests). " +
      "Name what you know: a function or component (saveOrder), a file, a route (POST /api/orders), a page (/orders) or a model field (Order.items.price), " +
      "or use plain words. Use it before grep and file reads when you need to understand how something works or what a change would break.",
    {
      question: z.string().describe("What you want to know, e.g. 'how does OrderForm save an order', 'what breaks if I change calculateTotal', 'Order.status'"),
      maxChars: z.number().int().min(2000).max(60000).optional().describe("Longest answer to return. Default 20000."),
    },
    async ({ question, maxChars }) => {
      try {
        return { content: [{ type: "text" as const, text: await engine.explore(question, maxChars) }] };
      } catch (err: any) {
        return { content: [{ type: "text" as const, text: `Error: ${err.message}` }], isError: true };
      }
    }
  );
}
