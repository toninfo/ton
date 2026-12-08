/** Loads the local MCP server only for `ton mcp serve` (see main.ts). */
export const loadMcpServe = () => import("./server.ts");
