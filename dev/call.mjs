#!/usr/bin/env node
// Call one tool on the server over stdio, the way a harness would:
//   node dev/call.mjs <tool> ['<json arguments>'] [--save-image <file>]
//   node dev/call.mjs --list
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const [name, ...rest] = process.argv.slice(2);
const saveAt = rest.indexOf("--save-image");
const imageFile = saveAt >= 0 ? rest[saveAt + 1] : null;
const json = rest.find((arg, index) => !arg.startsWith("--") && (saveAt < 0 || index !== saveAt + 1)) ?? "{}";

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [fileURLToPath(new URL("../bin/utm-mcp.mjs", import.meta.url))],
  env: process.env,
});
const client = new Client({ name: "dev-call", version: "0" });
await client.connect(transport);

if (name === "--list") {
  for (const tool of (await client.listTools()).tools) console.log(tool.name.padEnd(20), tool.description.slice(0, 90));
} else {
  const result = await client.callTool({ name, arguments: JSON.parse(json) }, undefined, { timeout: 3_600_000 });
  for (const item of result.content) {
    if (item.type === "text") console.log(item.text);
    else if (item.type === "image") {
      if (imageFile) writeFileSync(imageFile, Buffer.from(item.data, "base64"));
      console.log(`[image ${item.mimeType}, ${Math.round((item.data.length * 3) / 4 / 1024)} kB${imageFile ? `, saved to ${imageFile}` : ""}]`);
    }
  }
  if (result.isError) process.exitCode = 1;
}
await client.close();
