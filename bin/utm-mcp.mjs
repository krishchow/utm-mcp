#!/usr/bin/env node
import { fileURLToPath } from "node:url";

// npx only warns about package.json's engines, so say it plainly instead of failing later on a
// missing API. Kept in step with "engines".
const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  process.stderr.write(`utm-mcp needs Node 22.13 or later; this is Node ${process.versions.node}.\n`);
  process.exit(1);
}

const INSTALLER_COMMANDS = new Set(["install", "uninstall", "status", "harnesses"]);
const argv = process.argv.slice(2);

if (INSTALLER_COMMANDS.has(argv[0])) {
  // The installer is the agentdist engine reading agentdist.json one level above this file;
  // nothing about any harness lives here. Loaded on demand so the server does not pay for it.
  const { runCli } = await import("agentdist");
  const packageRoot = fileURLToPath(new URL("..", import.meta.url));
  process.exit(await runCli({ packageRoot, argv, bin: "npx utm-mcp" }));
} else if (argv.includes("--help") || argv.includes("-h")) {
  process.stdout.write(
    "utm-mcp                 run the MCP server on stdio\n" +
      "utm-mcp install         install the server and skill into your AI coding harnesses\n" +
      "utm-mcp uninstall       remove what install wrote\n" +
      "utm-mcp status          show where it is installed\n",
  );
} else {
  await import("../src/server.mjs");
}
