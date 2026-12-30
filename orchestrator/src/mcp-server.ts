/** Zero-dependency stdio JSON-RPC 2.0 MCP server exposing the 9 Broker tools. */
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { Broker } from "./broker.js";

const TOOL_SCHEMAS = [
  {
    name: "worker_spawn",
    description: "Spawn a cold delegated worker in an isolated git worktree.",
    inputSchema: {
      type: "object",
      required: ["ticketId", "module", "ownedFiles", "brief", "fixtureCmd", "maxUsd", "maxTurns"],
      additionalProperties: false,
      properties: {
        ticketId: { type: "string" },
        module: { type: "string", enum: ["M1", "M2", "M3", "M4", "M5", "other"] },
        ownedFiles: { type: "array", items: { type: "string" } },
        brief: { type: "string" },
        fixtureCmd: { type: "string" },
        maxUsd: { type: "number" },
        maxTurns: { type: "integer" },
        tier: { type: "string", enum: ["frontier", "cheap"] },
      },
    },
  },
  {
    name: "worker_wait",
    description: "Block until one or all delegated workers finish (zero token polling).",
    inputSchema: {
      type: "object",
      required: ["ticketIds", "mode", "timeoutSec"],
      additionalProperties: false,
      properties: {
        ticketIds: { type: "array", items: { type: "string" } },
        mode: { type: "string", enum: ["any", "all"] },
        timeoutSec: { type: "number" },
      },
    },
  },
  {
    name: "worker_status",
    description: "Inspect status, turns, USD spent, elapsed time, and last test exit code.",
    inputSchema: {
      type: "object",
      required: ["ticketId"],
      additionalProperties: false,
      properties: { ticketId: { type: "string" } },
    },
  },
  {
    name: "worker_diff",
    description: "Return worker patch, touched files, boundary violation flag, assumptions, and question.",
    inputSchema: {
      type: "object",
      required: ["ticketId"],
      additionalProperties: false,
      properties: { ticketId: { type: "string" } },
    },
  },
  {
    name: "worker_test",
    description: "Run the ticket's allowlisted fixture command inside its worktree.",
    inputSchema: {
      type: "object",
      required: ["ticketId", "testCmd"],
      additionalProperties: false,
      properties: {
        ticketId: { type: "string" },
        testCmd: { type: "string" },
      },
    },
  },
  {
    name: "worker_repair",
    description: "Dispatch a bounded repair round (max 2) with failing fixture feedback.",
    inputSchema: {
      type: "object",
      required: ["ticketId", "feedback", "failingFixture", "maxUsd"],
      additionalProperties: false,
      properties: {
        ticketId: { type: "string" },
        feedback: { type: "string" },
        failingFixture: { type: "string" },
        maxUsd: { type: "number" },
      },
    },
  },
  {
    name: "worker_accept",
    description: "Atomically apply a reviewed worker patch strictly inside ownedFiles.",
    inputSchema: {
      type: "object",
      required: ["ticketId"],
      additionalProperties: false,
      properties: { ticketId: { type: "string" } },
    },
  },
  {
    name: "worker_discard",
    description: "Discard a worker ticket and remove its isolated worktree.",
    inputSchema: {
      type: "object",
      required: ["ticketId"],
      additionalProperties: false,
      properties: { ticketId: { type: "string" } },
    },
  },
  {
    name: "budget_status",
    description: "Return spent, reserved, and remaining USD and wall-clock budgets.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
  },
] as const;

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

/** The host binds the authenticated role at attachment, never via JSON-RPC. */
export function attachMcpServer(broker: Broker, input: Readable, output: Writable, role = "lead") {
  const invoke = broker.toolsFor(role);
  const tools = TOOL_SCHEMAS.filter(tool => broker.toolNamesFor(role).includes(tool.name));
  const rl = createInterface({ input });

  function write(msg: unknown) {
    output.write(JSON.stringify(msg) + "\n");
  }

  async function handle(raw: string) {
    let req: JsonRpcRequest;
    try {
      req = JSON.parse(raw) as JsonRpcRequest;
    } catch {
      write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    if (!req || typeof req !== "object" || Array.isArray(req) ||
        (req.id != null && typeof req.id !== "string" && typeof req.id !== "number")) {
      write({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
      return;
    }
    const id = req.id;
    const method = req.method;
    if (method === "notifications/initialized") return;
    if (id === undefined) return;
    if (req.jsonrpc !== "2.0" || typeof method !== "string") {
      write({ jsonrpc: "2.0", id, error: { code: -32600, message: "Invalid Request" } });
      return;
    }
    if (method === "initialize") {
      write({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "traffic-eval-broker", version: "3.2.0" },
        },
      });
      return;
    }
    if (method === "ping") {
      write({ jsonrpc: "2.0", id, result: {} });
      return;
    }
    if (method === "tools/list") {
      write({ jsonrpc: "2.0", id, result: { tools } });
      return;
    }
    if (method === "tools/call") {
      const params = req.params;
      const name = typeof params?.name === "string" ? params.name : "";
      const args = params?.arguments ?? {};
      try {
        const value = await invoke(name, args);
        write({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(value) }],
            structuredContent: value,
            isError: false,
          },
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : "tool error";
        write({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: message }],
            isError: true,
          },
        });
      }
      return;
    }
    write({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
  }

  const pending = new Set<Promise<void>>();
  rl.on("line", line => {
    if (!line.trim()) return;
    const task = handle(line).catch(() => {
      write({ jsonrpc: "2.0", id: null, error: { code: -32603, message: "Internal error" } });
    }).finally(() => {
      pending.delete(task);
    });
    pending.add(task);
  });
  return {
    close: async () => {
      rl.close();
      await Promise.allSettled(pending);
    },
  };
}
