// Every local command the broker runs goes through here. Programs are named by absolute path and
// arguments are passed as an array, so nothing is ever interpreted by a shell.
import { spawn } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";

export const UTMCTL = process.env.UTMCTL ?? "/Applications/UTM.app/Contents/MacOS/utmctl";
export const OSASCRIPT = "/usr/bin/osascript";
export const HDIUTIL = "/usr/bin/hdiutil";
export const SSH = "/usr/bin/ssh";
export const SSH_KEYGEN = "/usr/bin/ssh-keygen";
export const PLUTIL = "/usr/bin/plutil";
export const SW_VERS = "/usr/bin/sw_vers";

const MAX_OUTPUT = 200_000;

/**
 * Run a program to completion. Never rejects for a non-zero exit: the caller reads `code`.
 * `stdinFile` and `stdoutFile` stream a host file through the child without buffering it.
 * `env` is added to the server's own environment.
 */
export function run(file, args, { input, stdinFile, stdoutFile, env, timeoutMs = 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { stdio: ["pipe", "pipe", "pipe"], ...(env ? { env: { ...process.env, ...env } } : {}) });
    let stdout = "";
    let stderr = "";
    let truncated = false;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    const append = (current, chunk) => {
      if (current.length >= MAX_OUTPUT) {
        truncated = true;
        return current;
      }
      return current + chunk.toString("utf8");
    };
    if (stdoutFile) child.stdout.pipe(createWriteStream(stdoutFile));
    else child.stdout.on("data", (chunk) => { stdout = append(stdout, chunk); });
    child.stderr.on("data", (chunk) => { stderr = append(stderr, chunk); });

    child.stdin.on("error", () => {});
    if (stdinFile) createReadStream(stdinFile).pipe(child.stdin);
    else child.stdin.end(input ?? "");

    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr, truncated, timedOut });
    });
  });
}

// utmctl writes this line to stderr during successful calls; it carries no information.
const UTMCTL_NOISE = /^Error from event: .*OSStatus error -10004\.\)\s*$/;

export async function utmctl(args, options) {
  const result = await run(UTMCTL, args, options);
  result.stderr = result.stderr.split("\n").filter((line) => !UTMCTL_NOISE.test(line)).join("\n").trim();
  return result;
}

/** utmctl for calls that must succeed; the error carries what UTM said. */
export async function utmctlOk(args, options) {
  const result = await utmctl(args, options);
  if (result.timedOut) throw new Error(`utmctl ${args[0]} timed out.`);
  if (result.code !== 0) {
    const said = result.stderr.split("\n").filter((line) => !/^Error from event:/.test(line)).join(" ").trim();
    throw new Error(said || `utmctl ${args[0]} failed with exit code ${result.code}.`);
  }
  return result.stdout;
}

/** Run one of the broker's own fixed AppleScripts. Values travel as arguments, never as script text. */
export async function osascript(script, args = [], { timeoutMs = 120_000 } = {}) {
  const result = await run(OSASCRIPT, ["-", ...args.map(String)], { input: script, timeoutMs });
  if (result.timedOut) throw new Error("UTM did not answer in time.");
  if (result.code !== 0) {
    // "12:34: execution error: UTM got an error: <message> (-2700)" -> "<message>"
    const message = result.stderr.trim().replace(/^.*execution error: (UTM got an error: )?/s, "").replace(/ \(-?\d+\)\s*$/, "");
    throw new Error(message || "UTM rejected the request.");
  }
  return result.stdout.replace(/\n$/, "");
}
