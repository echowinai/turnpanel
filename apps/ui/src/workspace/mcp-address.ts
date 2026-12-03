/** The MCP address of a space, as a client outside TurnPanel reaches it (api.md section 6). */
export const mcpAddress = (base: string, spaceId: string) => `${base}/mcp/spaces/${spaceId}`;
