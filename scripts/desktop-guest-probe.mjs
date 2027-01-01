// Standalone smoke harness executed inside the container with just the job environment.
const res = await fetch(process.env.MCP_URL, {
  method: "POST",
  headers: {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${process.env.TURNPANEL_TOKEN}`,
  },
  body: JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "desktop_step", arguments: { action: "observe" } },
  }),
});
const text = await res.text();
const data = text.split("\n").find((line) => line.startsWith("data:"));
const rpc = JSON.parse(data ? data.slice(5) : text);
const result = rpc.result;
if (!result || result.isError) throw new Error("Desktop MCP request failed");
const image = result.content.find((c) => c.type === "image");
console.log(JSON.stringify({ ...result.structuredContent, jpeg: image?.data }));
