#!/usr/bin/env node
// The plugin manifests (`npm run gen:plugins`, generated from agentdist.json) pin the utm-mcp version
// they start. After a version bump they lag package.json until the release workflow moves them, once
// npm has that version, and they must never lead it: a plugin that pins a version npm lacks cannot
// start. So check that they are exactly what agentdist generates for the version they pin, and that
// this version is not ahead of package.json. Run by `npm run validate`, and so before every publish.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (path) => JSON.parse(readFileSync(`${root}${path}`, "utf8"));
const numbers = (version) => version.split(/[.+-]/).slice(0, 3).map(Number);
const compare = (a, b) => {
  const [x, y] = [numbers(a), numbers(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
};

const version = read("package.json").version;
const pinned = read(".claude-plugin/plugin.json").version;
if (compare(pinned, version) > 0) {
  console.error(`The plugins pin utm-mcp@${pinned}, ahead of package.json's ${version}. Run npm run gen:plugins.`);
  process.exit(1);
}
try {
  execFileSync("npx", ["--no-install", "agentdist", "pack", ".", "--check", "--as-version", pinned], { cwd: root, stdio: "inherit" });
} catch {
  console.error(`The plugin manifests are not what agentdist.json gives for utm-mcp@${pinned}. Run npm run gen:plugins.`);
  process.exit(1);
}
if (pinned !== version) console.log(`The plugins still pin ${pinned}; the release workflow moves them to ${version} once npm has it.`);
