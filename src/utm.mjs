// Operations on UTM, built from the fixed commands in exec.mjs and applescript.mjs.
import * as scripts from "./applescript.mjs";
import { osascript, utmctl, utmctlOk } from "./exec.mjs";

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

function parseRow(line) {
  const [id, status, backend, managed, ...name] = line.split("\t");
  return { id, name: name.join("\t"), status, backend, managed: managed === "1" };
}

export async function listVms() {
  const out = await osascript(scripts.LIST);
  return out.split("\n").filter(Boolean).map(parseRow);
}

/** Find one VM by UUID or exact name. */
export async function resolveVm(ref) {
  try {
    return parseRow(await osascript(scripts.RESOLVE, [ref]));
  } catch {
    throw new Error(`No virtual machine with the name or UUID "${ref}". Use list_vms to see what exists.`);
  }
}

export async function vmExists(name) {
  return (await listVms()).some((vm) => vm.name === name);
}

export async function describeVm(id) {
  const out = await osascript(scripts.DESCRIBE, [id]);
  const info = { drives: [], networks: [], shared_folders: [] };
  for (const line of out.split("\n")) {
    const at = line.indexOf("=");
    const key = line.slice(0, at);
    const value = line.slice(at + 1);
    if (key === "drive") {
      const [driveId, removable, bus, hostSizeMib, source] = value.split("\t");
      info.drives.push({ id: driveId, removable: removable === "true", interface: bus, host_size_mib: Number(hostSizeMib), source: source || null });
    } else if (key === "network") {
      const [mode, mac] = value.split("\t");
      info.networks.push({ mode, mac });
    } else if (key === "shared_folder") info.shared_folders.push(value);
    else if (key === "memory_mib" || key === "cpus" || key === "displays") info[key] = Number(value);
    else if (key) info[key] = value;
  }
  return info;
}

export async function status(id) {
  return (await utmctlOk(["status", id])).trim();
}

export async function waitForStatus(id, wanted, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const now = await status(id);
    if (now === wanted) return true;
    if (Date.now() >= deadline) return false;
    await sleep(1500);
  }
}

/** The guest's addresses, or null when the guest agent does not answer. */
export async function guestAddresses(id) {
  const result = await utmctl(["ip-address", id, "--hide"], { timeoutMs: 20_000 });
  if (result.code !== 0 || result.timedOut) return null;
  return result.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
}

/**
 * Wait for the guest agent, which is what "ready" means: a started VM may still be booting.
 * Gives the network a little longer once the agent answers, since the agent can be up first.
 */
export async function waitForGuest(id, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let agentSince = 0;
  for (;;) {
    const now = await status(id);
    if (now !== "started") return { ready: false, status: now, reason: `The VM is ${now}, not started.` };
    const addresses = await guestAddresses(id);
    if (addresses) {
      if (addresses.length > 0) return { ready: true, ip: addresses[0], addresses };
      agentSince ||= Date.now();
      if (Date.now() - agentSince > 30_000 || Date.now() >= deadline) {
        return { ready: true, ip: null, addresses: [], note: "The guest agent answers but the guest has no IP address. guest_exec and file transfer still work; use them to inspect its network." };
      }
    } else if (Date.now() >= deadline) {
      return { ready: false, status: now, reason: "The guest agent has not answered yet. The guest may still be booting or installing, or has no guest agent." };
    }
    await sleep(3000);
  }
}

/** Whether the guest agent answers and the guest is Windows. Linux guests have no cmd.exe, so they answer no. */
export async function isWindowsGuest(id) {
  const result = await utmctl(["exec", id, "--hide", "--cmd", "cmd.exe", "/c", "ver"], { timeoutMs: 20_000 });
  return result.code === 0 && !result.timedOut && /Windows/i.test(result.stdout);
}

/** Windows often ignores the shutdown request UTM sends, so shut it down from inside. */
export async function shutdownWindows(id) {
  const result = await utmctl(["exec", id, "--hide", "--cmd", "shutdown.exe", "/s", "/t", "0"], { timeoutMs: 30_000 });
  return result.code === 0 && !result.timedOut;
}

export async function snapshots(id) {
  const out = await utmctlOk(["snapshot", "list", id, "--json"]);
  return JSON.parse(out || "[]").map((item) => ({
    id: item.id,
    name: item.name,
    created: item.created,
    size_bytes: item.size,
    includes_running_state: item.includesRunningState,
    data_missing: item.dataMissing,
  }));
}

/** A locally administered address in the range QEMU uses. */
export function randomMac() {
  const byte = () => Math.floor(Math.random() * 256).toString(16).padStart(2, "0").toUpperCase();
  return `52:54:00:${byte()}:${byte()}:${byte()}`;
}

// PC AT set 1 make codes. A key is released by sending its code with the high bit set.
const KEYS = {
  esc: [0x01], enter: [0x1c], tab: [0x0f], space: [0x39], backspace: [0x0e],
  up: [0xe0, 0x48], down: [0xe0, 0x50], left: [0xe0, 0x4b], right: [0xe0, 0x4d],
  delete: [0xe0, 0x53], home: [0xe0, 0x47], end: [0xe0, 0x4f], pageup: [0xe0, 0x49], pagedown: [0xe0, 0x51],
  f1: [0x3b], f2: [0x3c], f3: [0x3d], f4: [0x3e], f5: [0x3f], f6: [0x40], f7: [0x41], f8: [0x42], f9: [0x43], f10: [0x44], f11: [0x57], f12: [0x58],
  ctrl: [0x1d], shift: [0x2a], alt: [0x38], win: [0xe0, 0x5b],
};
"1234567890".split("").forEach((digit, index) => { KEYS[digit] = [0x02 + index]; });
"qwertyuiop".split("").forEach((letter, index) => { KEYS[letter] = [0x10 + index]; });
"asdfghjkl".split("").forEach((letter, index) => { KEYS[letter] = [0x1e + index]; });
"zxcvbnm".split("").forEach((letter, index) => { KEYS[letter] = [0x2c + index]; });

export const KEY_NAMES = Object.keys(KEYS);

const press = (codes) => codes;
const release = (codes) => codes.map((code) => (code === 0xe0 ? code : code | 0x80));

/** "enter", "alt+f4", "ctrl+alt+delete": hold everything before the last key, tap the last one. */
export function scanCodesFor(combo) {
  const names = combo.toLowerCase().split("+").map((part) => part.trim());
  const unknown = names.find((name) => !KEYS[name]);
  if (unknown) throw new Error(`Unknown key "${unknown}". Known keys: ${KEY_NAMES.join(", ")}.`);
  const held = names.slice(0, -1).map((name) => KEYS[name]);
  const key = KEYS[names.at(-1)];
  return [...held.flatMap(press), ...press(key), ...release(key), ...held.reverse().flatMap(release)];
}

export async function sendScanCodes(id, codes) {
  await osascript(scripts.SCAN_CODES, [id, ...codes]);
}

/**
 * Windows and other installer discs show "Press any key to boot from CD or DVD" for a few seconds
 * and otherwise fall through to an empty disk. Tap a key through that window.
 *
 * The key is an arrow, never space or enter: the taps can outlast the prompt, and Windows Setup's
 * first window has Cancel focused, where space or enter cancels the installation.
 */
export async function pressKeyThroughBoot(id, seconds) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    try {
      await sendScanCodes(id, scanCodesFor("left"));
    } catch {
      // The display may not be up for the first moment after start.
    }
    await sleep(700);
  }
}
