#!/usr/bin/env node
// Local alternative to the Release workflow (.github/workflows/release.yml), from the pending
// changesets:
//
//   npm run release -- --otp=<code> [--dry-run]
//
// From a clean, up-to-date main: consumes .changeset/*.md into the version and CHANGELOG.md,
// regenerates the plugin manifests for the new version, publishes to npm (prepublishOnly validates
// first), then commits, tags v<version> and pushes. The plugins can move in the same commit because
// main is pushed only after npm accepted the package; nothing is committed, tagged or pushed otherwise.
// Pass --otp, since npm asks for two-factor authentication. --dry-run goes as far as
// `npm publish --dry-run` and puts everything back.

import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const args = process.argv.slice(2).filter((arg) => arg !== "--");
const dryRun = args.includes("--dry-run");
const otp = args.find((arg) => arg.startsWith("--otp="));

const run = (cmd, cmdArgs, options = {}) => execFileSync(cmd, cmdArgs, { cwd: root, stdio: "inherit", ...options });
const read = (cmd, cmdArgs) => execFileSync(cmd, cmdArgs, { cwd: root, encoding: "utf8" }).trim();
const fail = (message) => {
  console.error(`release: ${message}`);
  process.exit(1);
};
const version = () => JSON.parse(readFileSync(`${root}package.json`, "utf8")).version;
// The tree is clean before anything is changed, so this undoes exactly what the release did,
// including the changeset files `changeset version` deleted.
const undo = () => run("git", ["checkout", "--", "."]);

try {
  read("npm", ["whoami"]);
} catch {
  // npm reports an unauthenticated publish as a 404, so check first.
  fail("not logged in to npm (npm whoami failed); run npm login, then try again");
}
if (read("git", ["status", "--porcelain"])) fail("the working tree has uncommitted changes; commit or stash them first");
if (read("git", ["branch", "--show-current"]) !== "main") fail("releases are cut from main; merge your branch first");
run("git", ["fetch", "--quiet", "origin", "main"]);
if (read("git", ["rev-parse", "HEAD"]) !== read("git", ["rev-parse", "origin/main"])) fail("main differs from origin/main; pull or push first");
if (!readdirSync(`${root}.changeset`).some((file) => file.endsWith(".md") && file !== "README.md")) {
  fail("no pending changesets; add one with npx changeset");
}

// The changelog links each entry to its PR, which needs a GitHub token.
const env = { ...process.env };
if (!env.GITHUB_TOKEN) {
  try {
    env.GITHUB_TOKEN = read("gh", ["auth", "token"]);
  } catch {
    fail("set GITHUB_TOKEN, or sign in with gh auth login, so the changelog can link each entry to its PR");
  }
}
run("npm", ["run", "--silent", "version-packages"], { env });
const next = version();
const tag = `v${next}`;
if (!next.includes("-")) run("npx", ["--no-install", "agentdist", "pack", "."], { stdio: ["inherit", "ignore", "inherit"] });

try {
  if (read("npm", ["view", `utm-mcp@${next}`, "version"])) {
    undo();
    fail(`utm-mcp@${next} is already on npm`);
  }
} catch {
  // npm view exits non-zero for a version that does not exist yet.
}
if (read("git", ["tag", "--list", tag])) {
  undo();
  fail(`tag ${tag} already exists`);
}

console.log(`release: publishing utm-mcp@${next}${dryRun ? " (dry run)" : ""}`);
try {
  run("npm", ["publish", "--access", "public", ...(otp ? [otp] : []), ...(dryRun ? ["--dry-run"] : [])]);
} catch {
  undo();
  fail("npm publish failed; nothing was committed, tagged or pushed");
}

if (dryRun) {
  undo();
  console.log(`release: dry run done; would commit, tag ${tag} and push`);
  process.exit(0);
}

run("git", ["add", "-A"]);
run("git", ["commit", "--quiet", "-m", `Release utm-mcp ${next}`]);
run("git", ["tag", "-a", tag, "-m", `utm-mcp ${next}`]);
run("git", ["push", "--quiet", "origin", "main", tag]);
console.log(`release: utm-mcp@${next} published, tagged ${tag} and pushed`);
