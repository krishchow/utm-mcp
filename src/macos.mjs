// macOS guests on the Apple backend. They have no QEMU guest agent, so the guest tools reach them
// over SSH instead: UTM turns on Remote Login when it sets the guest up, and the server then
// authorises its own key and gives the account passwordless sudo. Like the rest of the broker, each
// operation here is fixed; the agent's command is only ever an argument list, quoted for the guest.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as scripts from "./applescript.mjs";
import { osascript, run, SSH, SSH_KEYGEN, utmctl } from "./exec.mjs";
import { mediaDir } from "./media.mjs";
import { HOME, MEDIA_DIR } from "./policy.mjs";
import * as utm from "./utm.mjs";

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

const SSH_DIR = join(HOME, "ssh");
const KEY = join(SSH_DIR, "id_ed25519");
const ASKPASS = join(SSH_DIR, "askpass");

/** Written into a macOS VM's notes: the account the server signs in to the guest as. Clones keep it. */
const USER_NOTE = "utm-mcp:ssh-user=";
export const userNote = (username) => `${USER_NOTE}${username}`;
export const USERNAME = /^[a-z_][a-z0-9_-]{0,30}$/;

// ---------------------------------------------------------------------------------------------
// The account, between create_macos_vm and the first successful sign-in

const accountFile = (vmName) => join(MEDIA_DIR, vmName, "macos-account.json");

/** Kept only until wait_for_guest has authorised the server's key; the password then is deleted. */
export function savePendingAccount(vmName, account) {
  writeFileSync(join(mediaDir(vmName), "macos-account.json"), JSON.stringify(account), { mode: 0o600 });
}

export function pendingAccount(vmName) {
  try {
    return JSON.parse(readFileSync(accountFile(vmName), "utf8"));
  } catch {
    return null;
  }
}

function clearPendingAccount(vmName) {
  rmSync(accountFile(vmName), { force: true });
}

// A VM whose restore image is still downloading does not exist in UTM yet: UTM reads the hardware
// model from the image when it creates the VM. What to create is kept here until then.
const createFile = (vmName) => join(MEDIA_DIR, vmName, "macos-create.json");

export function savePendingCreate(vmName, plan) {
  writeFileSync(join(mediaDir(vmName), "macos-create.json"), JSON.stringify(plan), { mode: 0o600 });
}

export function pendingCreate(vmName) {
  try {
    return JSON.parse(readFileSync(createFile(vmName), "utf8"));
  } catch {
    return null;
  }
}

export function clearPendingCreate(vmName) {
  rmSync(createFile(vmName), { force: true });
}

/** The account the server signs in as, from the VM's notes; null for a VM it cannot reach over SSH. */
export async function sshUser(id) {
  const notes = await osascript(scripts.GET_NOTES, [id]).catch(() => "");
  const found = notes.match(/utm-mcp:ssh-user=([a-z_][a-z0-9_-]{0,30})/);
  return found ? found[1] : null;
}

/** Arguments for the first start after installation, which sets up the account and Remote Login. */
export function provisioningArgs(account) {
  return ["--provision-username", account.username, "--provision-password-stdin", "--provision-auto-login", "--provision-ssh"];
}

// ---------------------------------------------------------------------------------------------
// Installation

export async function installProgress(id) {
  try {
    const [installing, progress] = (await osascript(scripts.INSTALL_PROGRESS, [id])).split("\t");
    return { installing: installing === "true", progress: Number(progress.replace(",", ".")) };
  } catch (error) {
    return { installing: false, error: error.message };
  }
}

// ---------------------------------------------------------------------------------------------
// Finding the guest

const normalMac = (mac) => mac.split(":").map((part) => parseInt(part, 16)).join(":");

/** The host's DHCP server for Apple's shared network records each guest by MAC address. */
function leasedAddress(mac) {
  let leases;
  try {
    leases = readFileSync("/var/db/dhcpd_leases", "utf8");
  } catch {
    return null;
  }
  const wanted = normalMac(mac);
  for (const block of leases.split("}")) {
    const ip = block.match(/ip_address=(\S+)/)?.[1];
    const hw = block.match(/hw_address=\d+,(\S+)/)?.[1];
    if (ip && hw && normalMac(hw) === wanted) return ip;
  }
  return null;
}

/** The guest's IPv4 address: from UTM if it can say, otherwise from the DHCP leases. */
export async function guestIp(id) {
  const result = await utmctl(["ip-address", id, "--hide"], { timeoutMs: 20_000 });
  if (result.code === 0 && !result.timedOut) {
    const v4 = result.stdout.split("\n").map((line) => line.trim()).find((line) => /^\d+\.\d+\.\d+\.\d+$/.test(line));
    if (v4) return v4;
  }
  const { networks } = await utm.describeVm(id);
  for (const { mac } of networks) {
    const ip = mac && leasedAddress(mac);
    if (ip) return ip;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// SSH

/** Quote one word for the guest's shell. */
const quote = (word) => `'${String(word).replace(/'/g, `'\\''`)}'`;

async function ensureKey() {
  mkdirSync(SSH_DIR, { recursive: true, mode: 0o700 });
  if (!existsSync(KEY)) {
    const made = await run(SSH_KEYGEN, ["-q", "-t", "ed25519", "-N", "", "-C", "utm-mcp", "-f", KEY]);
    if (made.code !== 0) throw new Error(`Could not create the server's SSH key: ${made.stderr.trim()}`);
  }
  // Hands ssh the password from the environment for the one sign-in that needs it.
  writeFileSync(ASKPASS, '#!/bin/sh\nprintf \'%s\\n\' "$UTM_MCP_SSH_PASSWORD"\n', { mode: 0o700 });
}

// The guests live on the host's private VM network and get new host keys on every installation and
// address reuse, so host keys are not pinned. The user's own ssh configuration is not read.
function sshArgs(ip, user, password) {
  const auth = password
    ? ["-o", "PubkeyAuthentication=no", "-o", "PreferredAuthentications=password,keyboard-interactive", "-o", "NumberOfPasswordPrompts=1"]
    : ["-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes", "-i", KEY];
  return ["-F", "/dev/null", "-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null", "-o", "LogLevel=ERROR", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15", ...auth, `${user}@${ip}`];
}

async function ssh(ip, user, remoteCommand, { password, ...options } = {}) {
  await ensureKey();
  const env = password ? { SSH_ASKPASS: ASKPASS, SSH_ASKPASS_REQUIRE: "force", UTM_MCP_SSH_PASSWORD: password } : undefined;
  return run(SSH, [...sshArgs(ip, user, password), remoteCommand], { env, ...options });
}

/** ssh exits 255 when it could not connect or sign in; anything else is the guest program's own code. */
const unreachable = (result) => result.timedOut || result.code === 255;

/** First sign-in with the password: authorise the server's key, then give the account passwordless sudo. */
async function bootstrap(ip, user, password) {
  const publicKey = readFileSync(`${KEY}.pub`, "utf8");
  const authorise = await ssh(ip, user, "umask 077 && mkdir -p ~/.ssh && cat >> ~/.ssh/authorized_keys", { password, input: publicKey });
  if (authorise.code !== 0) return { ok: false, reason: authorise.stderr.trim() || `exit ${authorise.code}` };
  // The username matched USERNAME when it was created, so it is safe inside the quotes.
  const sudoers = `sudo -S -p '' sh -c "echo '${user} ALL=(ALL) NOPASSWD: ALL' > /etc/sudoers.d/utm-mcp && chmod 440 /etc/sudoers.d/utm-mcp"`;
  const sudo = await ssh(ip, user, sudoers, { input: `${password}\n` });
  return sudo.code === 0 ? { ok: true } : { ok: false, reason: `The key works but passwordless sudo was not set up: ${sudo.stderr.trim()}` };
}

/**
 * Ready means the server can sign in with its key. On the first boot that waits for macOS to finish
 * setting up the account, then uses the password once to authorise the key.
 */
export async function waitForGuest(found, timeoutMs) {
  const user = await sshUser(found.id);
  if (!user) return { ready: false, reason: `"${found.name}" is an Apple Virtualization VM this server did not set up, so it has no way into the guest.` };
  const deadline = Date.now() + timeoutMs;
  let last = "The guest has no IP address yet; it may still be starting up.";
  for (;;) {
    const now = await utm.status(found.id);
    if (now !== "started") return { ready: false, status: now, reason: `The VM is ${now}, not started.` };
    const ip = await guestIp(found.id);
    if (ip) {
      const probe = await ssh(ip, user, "true", { timeoutMs: 20_000 });
      if (probe.code === 0) return { ready: true, ip, user, access: "ssh" };
      last = `SSH to ${ip} is not answering yet (${probe.stderr.trim() || "no response"}). macOS may still be setting up the account.`;
      const account = pendingAccount(found.name);
      if (account && /denied|publickey/i.test(probe.stderr)) {
        const setup = await bootstrap(ip, user, account.password);
        if (setup.ok) {
          clearPendingAccount(found.name);
          return { ready: true, ip, user, access: "ssh", note: "Signed in with the password once to authorise the server's SSH key and give the account passwordless sudo. The saved password has been deleted." };
        }
        last = `Signing in with the password did not work yet: ${setup.reason}`;
      }
    }
    if (Date.now() >= deadline) return { ready: false, status: now, reason: last };
    await sleep(5000);
  }
}

async function target(found) {
  const user = await sshUser(found.id);
  if (!user) throw new Error(`"${found.name}" is an Apple Virtualization VM this server did not set up, so it has no way into the guest.`);
  const ip = await guestIp(found.id);
  if (!ip) throw new Error("The guest has no IP address yet. Call wait_for_guest first.");
  return { ip, user };
}

function failIfUnreachable(result) {
  if (unreachable(result)) throw new Error(`Could not reach the guest over SSH${result.timedOut ? " in time" : ""}: ${result.stderr.trim() || "no response"}. Call wait_for_guest first.`);
}

export async function exec(found, command, { env, stdin, timeoutMs }) {
  const { ip, user } = await target(found);
  const vars = Object.entries(env ?? {}).map(([key, value]) => quote(`${key}=${value}`));
  const line = [...(vars.length ? ["env", ...vars] : []), ...command.map(quote)].join(" ");
  const result = await ssh(ip, user, line, { input: stdin, timeoutMs });
  // A program that drops the connection, such as shutdown, has run: that is a result, not a failure to reach the guest.
  if (result.code === 255 && /Connection refused|Connection timed out|Operation timed out|No route to host|Permission denied|Could not resolve/i.test(result.stderr)) failIfUnreachable(result);
  return result;
}

/**
 * Shut the guest down from inside, because macOS ignores the shutdown request UTM sends. Returns false
 * when the guest cannot be reached over SSH, so the caller can fall back to that request.
 */
export async function shutdown(found) {
  let where;
  try {
    where = await target(found);
  } catch {
    return false;
  }
  const result = await ssh(where.ip, where.user, "sudo -n shutdown -h now", { timeoutMs: 30_000 });
  // shutdown drops the connection, so 255 with "closed by remote host" means it worked.
  return result.code === 0 || (result.code === 255 && /closed by remote host/i.test(result.stderr));
}

export async function pushFile(found, source, guestPath) {
  const { ip, user } = await target(found);
  const result = await ssh(ip, user, `cat > ${quote(guestPath)}`, { stdinFile: source, timeoutMs: 1_800_000 });
  failIfUnreachable(result);
  if (result.code !== 0) throw new Error(result.stderr.trim() || `Writing ${guestPath} failed with exit code ${result.code}.`);
}

export async function pullFile(found, guestPath, destination) {
  const { ip, user } = await target(found);
  const result = await ssh(ip, user, `cat ${quote(guestPath)}`, { stdoutFile: destination, timeoutMs: 1_800_000 });
  if (result.code !== 0 || result.timedOut) rmSync(destination, { force: true });
  failIfUnreachable(result);
  if (result.code !== 0) throw new Error(result.stderr.trim() || `Reading ${guestPath} failed with exit code ${result.code}.`);
}
