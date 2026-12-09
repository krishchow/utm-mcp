// The MCP server: a broker between an agent and UTM. Every tool maps to a fixed utmctl command or a
// fixed AppleScript; there is no tool that runs an arbitrary host command or script.
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import * as scripts from "./applescript.mjs";
import { osascript, utmctl, utmctlOk } from "./exec.mjs";
import { feedbackGuidance, registerUtmFeedback } from "./feedback.mjs";
import { buildLinuxSeed, buildWindowsSupport, removeMedia } from "./media.mjs";
import { audit, describePolicy, FILES_DIR, hostPath, isManaged, requireManaged } from "./policy.mjs";
import * as macos from "./macos.mjs";
import * as images from "./restore-image.mjs";
import * as utm from "./utm.mjs";

const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const NOTES = `${scripts.MANAGED_MARKER} (created by the utm-mcp server)`;
const GENERIC_WINDOWS_PRO_KEY = "W269N-WFGWX-YVC9B-4J6C9-T83GX";

const vm = z.string().min(1).describe("The VM's UUID or exact name. Prefer the UUID once you have it.");
const newName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/, "Use letters, digits, dot, dash and underscore, starting with a letter or digit.");

const server = new McpServer(
  { name: "utm", version: VERSION },
  {
    instructions:
      "Creates and operates UTM virtual machines on this Mac. Tools that change or enter a VM work only on VMs this server created (or ones its operator allowed); every other VM is visible in list_vms but read-only. " +
      "A VM being started does not mean its guest is ready: call wait_for_guest before guest_exec or file transfer. " +
      "delete_vm and snapshot_restore cannot be undone, so confirm with the user before using them on anything they care about. Call get_policy to see which host directories you may use." +
      feedbackGuidance,
  },
);

registerUtmFeedback(server, VERSION);

/** Register a tool whose handler returns a plain object. Every call is written to the audit log. */
function tool(name, config, handler) {
  server.registerTool(name, config, async (args) => {
    try {
      const result = await handler(args);
      audit(name, args, { ok: true });
      if (result?.content) return result;
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    } catch (error) {
      audit(name, args, { ok: false, error: error.message });
      return { isError: true, content: [{ type: "text", text: error.message }] };
    }
  });
}

const readOnly = { readOnlyHint: true, openWorldHint: false };
const change = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const destructive = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

async function managedVm(ref) {
  const found = await utm.resolveVm(ref);
  requireManaged(found);
  return found;
}

async function stoppedVm(ref, action) {
  const found = await managedVm(ref);
  if (found.status !== "stopped") throw new Error(`"${found.name}" is ${found.status}. Stop it before you ${action}.`);
  return found;
}

/** Apple Virtualization VMs can only be snapshotted or rolled back while stopped. */
function requireStoppedForSnapshot(found, action) {
  if (found.backend === "apple" && found.status !== "stopped") {
    throw new Error(
      `"${found.name}" is ${found.status}, and a macOS VM can only ${action} while stopped: it has no running-state snapshots. ` +
        "Call stop_vm first (it shuts macOS down cleanly), then try again.",
    );
  }
}

async function newVmName(name) {
  if (await utm.vmExists(name)) throw new Error(`A virtual machine named "${name}" already exists.`);
  if (macos.pendingCreate(name)) throw new Error(`A macOS VM named "${name}" is already waiting for its restore image to download.`);
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const gib = (bytes) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;

/** Create a macOS VM from a restore image on disk and start installing. Returns its UUID. */
async function createAndInstallMacos(name, ipsw, plan) {
  const notes = `${NOTES}\n${macos.userNote(plan.username)}`;
  const id = await osascript(scripts.CREATE_MACOS, [name, ipsw, plan.memory_mib, plan.cpus, plan.disk_mib, notes], { timeoutMs: 600_000 });
  await osascript(scripts.INSTALL_MACOS, [id], { timeoutMs: 600_000 });
  return id;
}

// VMs waiting for their restore image, by name: download, then create and install. Started by
// create_macos_vm, and again by wait_for_macos_install after the server restarts.
const creating = new Map();

function finishCreate(name) {
  if (creating.has(name)) return creating.get(name);
  const plan = macos.pendingCreate(name);
  const job = (async () => {
    const ipsw = await images.download(plan.image);
    const id = await createAndInstallMacos(name, ipsw, plan);
    macos.clearPendingCreate(name);
    return id;
  })();
  job.catch(() => creating.delete(name)); // The next wait retries, resuming the download.
  creating.set(name, job);
  return job;
}

// ---------------------------------------------------------------------------------------------
// Looking

tool("get_policy", {
  description: "What this server is allowed to touch: which VMs it may change, which host directories you may name for images, shared folders and file transfer, and where its audit log is. Read-only.",
  inputSchema: {},
  annotations: readOnly,
}, async () => ({ server_version: VERSION, utm_version: await osascript(scripts.UTM_VERSION), ...describePolicy() }));

tool("list_vms", {
  description: "List every VM registered in UTM with its UUID, name, status and backend. `managed` says whether this server may change it.",
  inputSchema: {},
  annotations: readOnly,
}, async () => ({ vms: (await utm.listVms()).map((item) => ({ ...item, managed: isManaged(item) })) }));

tool("get_vm", {
  description: "One VM in detail: status, memory, CPUs, drives, network, shared folder, snapshots, and the guest's IP address if its guest agent is answering. Works on any VM.",
  inputSchema: { vm },
  annotations: readOnly,
}, async (args) => {
  const found = await utm.resolveVm(args.vm);
  const detail = await utm.describeVm(found.id);
  const apple = found.backend === "apple";
  const addresses = found.status !== "started" ? null : apple ? [await macos.guestIp(found.id)].filter(Boolean) : await utm.guestAddresses(found.id);
  let snapshotList = [];
  try {
    snapshotList = await utm.snapshots(found.id);
  } catch {
    // Not every backend has snapshots.
  }
  return { ...found, managed: isManaged(found), ...detail, guest_agent: !apple && addresses !== null, ...(apple ? { ssh_user: await macos.sshUser(found.id) } : {}), guest_addresses: addresses ?? [], snapshots: snapshotList };
});

// ---------------------------------------------------------------------------------------------
// Creating

tool("create_linux_vm", {
  description:
    "Create a Linux VM from a distribution's cloud image and start it. cloud-init creates a passwordless-sudo user, installs the QEMU guest agent and authorises your SSH key, with no installer. " +
    "The image is copied; the original is not modified. Returns as soon as the VM is started: call wait_for_guest next (first boot takes about a minute). " +
    "Use an arm64 image on Apple silicon, for example Debian's debian-13-genericcloud-arm64.qcow2. Debian's `genericcloud` kernel cannot mount shared folders; use the `generic` image if you need one.",
  inputSchema: {
    name: newName.describe("Name for the new VM. Also becomes the guest's hostname."),
    image: z.string().describe("Absolute host path of the cloud image (.qcow2 or .img), inside an allowed host directory."),
    memory_mib: z.number().int().min(512).max(65536).default(2048),
    cpus: z.number().int().min(1).max(32).default(2),
    disk_gib: z.number().int().min(4).max(2048).default(16).describe("Size to grow the system disk to."),
    user: z.string().regex(/^[a-z_][a-z0-9_-]{0,30}$/).default("agent").describe("Login to create in the guest."),
    ssh_public_key: z.string().regex(/^(ssh|ecdsa)-[A-Za-z0-9-]+ [A-Za-z0-9+/=]+( [^\n]*)?$/).optional().describe("A public key line to authorise for that user."),
    start: z.boolean().default(true),
  },
  annotations: change,
}, async (args) => {
  const image = hostPath(args.image);
  await newVmName(args.name);
  const seed = await buildLinuxSeed({ name: args.name, user: args.user, sshPublicKey: args.ssh_public_key });
  let id;
  try {
    id = await osascript(scripts.CREATE_LINUX, [args.name, image, seed.iso, args.memory_mib, args.cpus, args.disk_gib * 1024, NOTES], { timeoutMs: 600_000 });
  } finally {
    seed.cleanup();
  }
  if (args.start) await utmctlOk(["start", id, "--hide"]);
  return { id, name: args.name, user: args.user, status: args.start ? "started" : "stopped", next: "Call wait_for_guest; the first boot installs the guest agent and takes about a minute." };
});

tool("create_windows_vm", {
  description:
    "Create a Windows 11 (ARM64) VM from an installer ISO and start an unattended installation: an answer file partitions the disk, installs Windows, creates a local administrator, and installs UTM's guest tools so the guest agent answers. " +
    "Returns once the installer is booting. Installation takes about 20 minutes, reboots several times and needs no input. Poll wait_for_guest (it is ready when the guest agent answers) and use capture_screen to see where it is. " +
    "When it is done, stop the VM and call detach_media: the answer disc holds the account password in plain text.",
  inputSchema: {
    name: newName.describe("Name for the new VM."),
    iso: z.string().describe("Absolute host path of a Windows 11 ARM64 installer ISO, inside an allowed host directory."),
    memory_mib: z.number().int().min(4096).max(65536).default(4096),
    cpus: z.number().int().min(2).max(32).default(4),
    disk_gib: z.number().int().min(40).max(2048).default(64),
    username: z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,19}$/).default("agent").describe("Local administrator account to create."),
    password: z.string().min(1).max(64).optional().describe("Password for that account. One is generated and returned if you leave this out."),
    edition: z.string().default("Windows 11 Pro").describe("Image name inside the ISO to install."),
    product_key: z.string().regex(/^([A-Z0-9]{5}-){4}[A-Z0-9]{5}$/).optional().describe("Defaults to Microsoft's public generic key for Windows 11 Pro, which installs without activating."),
  },
  annotations: change,
}, async (args) => {
  const iso = hostPath(args.iso);
  await newVmName(args.name);
  const password = args.password ?? randomBytes(9).toString("base64url");
  const computerName = args.name.replace(/[^A-Za-z0-9-]/g, "-").slice(0, 15);
  const support = await buildWindowsSupport(args.name, {
    computerName,
    username: args.username,
    password,
    edition: args.edition,
    productKey: args.product_key ?? GENERIC_WINDOWS_PRO_KEY,
  });
  const id = await osascript(scripts.CREATE_WINDOWS, [args.name, iso, support, args.memory_mib, args.cpus, args.disk_gib * 1024, NOTES]);
  await utmctlOk(["start", id, "--hide"]);
  await utm.pressKeyThroughBoot(id, 20);
  return {
    id,
    name: args.name,
    username: args.username,
    password,
    status: "installing",
    next: "Poll wait_for_guest until ready (about 20 minutes). Use capture_screen to watch. If the screen shows a firmware shell or 'Press any key to boot from CD', stop the VM and start it again with boot_from_cd. Afterwards call stop_vm, then detach_media.",
  };
});

tool("clone_vm", {
  description:
    "Copy a stopped VM under a new name, and give the copy its own MAC address so both can be on the network. Takes about a second. " +
    "The copy is otherwise identical: same hostname, machine identity, SSH host keys and snapshots. A Linux guest set up by cloud-init needs its cloud-init state reset before the copy gets a network address; see the utm skill.",
  inputSchema: { vm, name: newName.describe("Name for the copy.") },
  annotations: change,
}, async (args) => {
  const source = await stoppedVm(args.vm, "clone it");
  await newVmName(args.name);
  await utmctlOk(["clone", source.id, "--name", args.name], { timeoutMs: 600_000 });
  const copy = await utm.resolveVm(args.name);
  const mac = utm.randomMac();
  await osascript(scripts.SET_MAC, [copy.id, mac]);
  return { id: copy.id, name: copy.name, mac, status: "stopped", cloned_from: source.name };
});

tool("create_macos_vm", {
  description:
    "Create a macOS VM on Apple's Virtualization framework and start installing macOS into it. Apple silicon only. " +
    "Without an IPSW, the server takes the latest macOS this Mac can run from Apple's catalog. If that image is not on disk yet, it downloads it from Apple (about 25 GB, over several connections; minutes on a fast line) and keeps it for the next VM, and the VM is created once the download is done. The finished VM takes about 30 GB of disk. " +
    "Then: poll wait_for_macos_install with the VM's name until installed is true (it reports the download, then the installation, about 5 minutes), call start_vm, whose first start sets up the account with automatic login and Remote Login, and poll wait_for_guest, which authorises the server's SSH key and gives the account passwordless sudo. " +
    "Setting the account up without any clicks needs macOS 27 or later on both this Mac and the guest; on older versions the guest stops at Setup Assistant, which you would have to drive with capture_screen, click and send_keys.",
  inputSchema: {
    name: newName.describe("Name for the new VM."),
    ipsw: z.string().optional().describe("Absolute host path of a macOS restore image (.ipsw), inside an allowed host directory. Leave out to use the latest from Apple."),
    memory_mib: z.number().int().min(4096).max(65536).default(8192),
    cpus: z.number().int().min(2).max(32).default(4),
    disk_gib: z.number().int().min(40).max(2048).default(64).describe("Size of the system disk. It is sparse: the host only stores what the guest writes."),
    username: z.string().regex(macos.USERNAME).default("agent").describe("Short name of the administrator account to create."),
    password: z.string().min(1).max(64).regex(/^[^\n]*$/).optional().describe("Password for that account. One is generated and returned if you leave this out."),
  },
  annotations: change,
}, async (args) => {
  let ipsw = args.ipsw ? hostPath(args.ipsw) : null;
  await newVmName(args.name);
  let image = null;
  if (!ipsw) {
    image = await images.latestImage();
    ipsw = images.existingImage(image);
  }
  const needed = images.VM_BYTES + (ipsw ? 0 : 26 * 1024 ** 3);
  if (images.freeBytes() < needed) {
    throw new Error(`A macOS VM needs about ${gib(needed)} free disk space${ipsw ? "" : ", including the restore image download"}; ${gib(images.freeBytes())} is free.`);
  }
  const password = args.password ?? randomBytes(9).toString("base64url");
  const plan = { memory_mib: args.memory_mib, cpus: args.cpus, disk_mib: args.disk_gib * 1024, username: args.username };
  macos.savePendingAccount(args.name, { username: args.username, password });
  const account = { name: args.name, username: args.username, password, ...(image ? { macos: `${image.version} (${image.build})` } : {}) };
  if (ipsw) {
    try {
      const id = await createAndInstallMacos(args.name, ipsw, plan);
      return { id, ...account, status: "installing", next: "Poll wait_for_macos_install until installed is true, then call start_vm and poll wait_for_guest." };
    } catch (error) {
      removeMedia(args.name);
      throw error;
    }
  }
  macos.savePendingCreate(args.name, { ...plan, image });
  finishCreate(args.name);
  return {
    ...account,
    status: "downloading",
    next: `The restore image is downloading; the VM is created when it is done. Poll wait_for_macos_install with vm "${args.name}" until installed is true, then call start_vm and poll wait_for_guest.`,
  };
});

tool("wait_for_macos_install", {
  description: "Wait for a macOS VM started by create_macos_vm: first its restore image download, if it needed one, then the installation. Returns `installed: true` when it has finished, or the phase and progress so far (0 to 1) when the time runs out; call it again to keep waiting. Use the VM's name while it is downloading: it has no UUID until then.",
  inputSchema: { vm, timeout_seconds: z.number().int().min(1).max(600).default(300) },
  annotations: readOnly,
}, async (args) => {
  const deadline = Date.now() + args.timeout_seconds * 1000;
  const plan = macos.pendingCreate(args.vm);
  if (plan) {
    const outcome = await Promise.race([
      finishCreate(args.vm).then((id) => ({ id }), (error) => ({ error })),
      sleep(Math.max(0, deadline - Date.now())).then(() => null),
    ]);
    if (!outcome) {
      const status = images.downloadStatus(plan.image);
      return {
        name: args.vm,
        installed: false,
        phase: status?.phase === "verifying" ? "verifying the download" : "downloading",
        progress: status?.size ? Number((status.bytes / status.size).toFixed(3)) : 0,
        ...(status?.size ? { downloaded: `${gib(status.bytes)} of ${gib(status.size)}` } : {}),
      };
    }
    if (outcome.error) throw new Error(`${outcome.error.message} Call wait_for_macos_install again to retry; the download resumes where it stopped.`);
  }
  const found = await managedVm(args.vm);
  for (;;) {
    const state = await macos.installProgress(found.id);
    if (state.error) {
      throw new Error(
        `UTM has no installation in progress for "${found.name}": ${state.error} ` +
          "UTM forgets a finished installation when it restarts, so if one completed earlier, call start_vm; otherwise create the VM again.",
      );
    }
    if (!state.installing) return { id: found.id, name: found.name, installed: true, next: "Call start_vm, then poll wait_for_guest." };
    if (Date.now() >= deadline) return { id: found.id, name: found.name, installed: false, phase: "installing", progress: state.progress };
    await sleep(5000);
  }
});

// ---------------------------------------------------------------------------------------------
// Running

tool("start_vm", {
  description: "Start a VM, or resume a suspended one. Returns when UTM reports it started, which is before the guest has booted: call wait_for_guest next.",
  inputSchema: {
    vm,
    disposable: z.boolean().default(false).describe("Run without saving anything to disk; every change is gone when the VM stops."),
    boot_from_cd: z.boolean().default(false).describe("Tap a key for the first 20 seconds to get past an installer disc's 'Press any key to boot from CD or DVD' prompt."),
  },
  annotations: change,
}, async (args) => {
  const found = await managedVm(args.vm);
  // An Apple VM's window has to be open for capture_screen, so it is not hidden.
  const apple = found.backend === "apple";
  const account = apple ? macos.pendingAccount(found.name) : null;
  const argv = ["start", found.id, ...(apple ? [] : ["--hide"]), ...(args.disposable ? ["--disposable"] : [])];
  // UTM applies provisioning only on the first start after macOS is installed and ignores it after.
  if (account) argv.push(...macos.provisioningArgs(account));
  await utmctlOk(argv, account ? { input: `${account.password}\n` } : undefined);
  if (args.boot_from_cd) await utm.pressKeyThroughBoot(found.id, 20);
  return {
    id: found.id,
    name: found.name,
    status: await utm.status(found.id),
    ...(account ? { note: `On the first start after installation macOS sets up the account "${account.username}" by itself. Poll wait_for_guest.` } : {}),
  };
});

tool("stop_vm", {
  description: "Stop a VM. `request` shuts the guest OS down cleanly and waits up to two minutes (Windows and macOS ignore UTM's plain request, so on those it runs `shutdown` inside the guest, through the guest agent or SSH); `force` powers it off at once, like pulling the plug; `kill` ends the VM process and is for a VM that does not respond to force.",
  inputSchema: { vm, mode: z.enum(["request", "force", "kill"]).default("request") },
  annotations: change,
}, async (args) => {
  const found = await managedVm(args.vm);
  if (found.status === "stopped") return { id: found.id, name: found.name, status: "stopped" };
  // Windows and macOS ignore UTM's shutdown request, so shut them down from inside when the server can
  // reach the guest. Otherwise, and for Linux, the request is sent as usual.
  let shutDownInside = false;
  if (args.mode === "request" && found.status === "started") {
    if (found.backend === "apple") shutDownInside = await macos.shutdown(found);
    else if (await utm.isWindowsGuest(found.id)) shutDownInside = await utm.shutdownWindows(found.id);
  }
  // A guest that is already shutting down from the inside needs no second request.
  if (!shutDownInside && (found.status === "started" || args.mode !== "request")) await utmctlOk(["stop", found.id, `--${args.mode}`]);
  const stopped = await utm.waitForStatus(found.id, "stopped", args.mode === "request" ? 120_000 : 20_000);
  return {
    id: found.id,
    name: found.name,
    status: await utm.status(found.id),
    ...(stopped ? {} : { note: args.mode === "request" ? "The guest has not shut down yet. If the server could not reach it (no guest agent or SSH yet), it only sent UTM's request, which Windows and macOS ignore. Shut it down from inside with guest_exec once wait_for_guest is ready, and call stop_vm again to wait, or use mode force." : "Still stopping." }),
  };
});

tool("suspend_vm", {
  description: "Pause a running VM in memory. start_vm resumes it. Not available for a VM with an NVMe disk, which includes Windows VMs made here.",
  inputSchema: { vm },
  annotations: change,
}, async (args) => {
  const found = await managedVm(args.vm);
  await utmctlOk(["suspend", found.id]);
  await utm.waitForStatus(found.id, "paused", 20_000);
  return { id: found.id, name: found.name, status: await utm.status(found.id) };
});

tool("delete_vm", {
  description: "Delete a VM and all of its data, including its disks and snapshots. There is no undo. The VM must be stopped. Confirm with the user first unless you created this VM for the current task.",
  inputSchema: { vm },
  annotations: destructive,
}, async (args) => {
  const found = await stoppedVm(args.vm, "delete it");
  await utmctlOk(["delete", found.id]);
  removeMedia(found.name);
  return { deleted: found.name, id: found.id };
});

// ---------------------------------------------------------------------------------------------
// Configuring

tool("configure_vm", {
  description: "Change a stopped VM's memory, CPU count or system disk size. A disk can be grown; the guest then has to grow its own partition (cloud-init Linux images do that on the next boot).",
  inputSchema: {
    vm,
    memory_mib: z.number().int().min(512).max(65536).optional(),
    cpus: z.number().int().min(1).max(32).optional(),
    disk_gib: z.number().int().min(4).max(2048).optional().describe("New size of the first fixed disk."),
  },
  annotations: change,
}, async (args) => {
  const found = await stoppedVm(args.vm, "change its configuration");
  await osascript(scripts.CONFIGURE, [found.id, args.memory_mib ?? "", args.cpus ?? "", args.disk_gib ? args.disk_gib * 1024 : "", "0"], { timeoutMs: 600_000 });
  return { id: found.id, name: found.name, ...(await utm.describeVm(found.id)) };
});

tool("detach_media", {
  description: "Remove every removable drive (installer ISO, guest tools, answer disc) from a stopped VM and delete the install media this server generated for it. Do this once an installation has finished.",
  inputSchema: { vm },
  annotations: change,
}, async (args) => {
  const found = await stoppedVm(args.vm, "detach its media");
  await osascript(scripts.CONFIGURE, [found.id, "", "", "", "1"]);
  removeMedia(found.name);
  return { id: found.id, name: found.name, drives: (await utm.describeVm(found.id)).drives };
});

tool("set_shared_folder", {
  description:
    "Share one host directory with a stopped VM. Linux guests use mode VirtFS and mount it with `mount -t 9p -o trans=virtio,version=9p2000.L share <dir>`; Windows guests use WebDAV and see a network drive once the guest tools are installed. " +
    "The folder is the host's real directory: snapshots do not cover it, and a rollback does not undo what the guest wrote there. Prefer guest_push_file and guest_pull_file unless the guest needs a live view.",
  inputSchema: {
    vm,
    directory: z.string().describe("Absolute host path of the directory to share, inside an allowed host directory."),
    mode: z.enum(["VirtFS", "WebDAV"]).default("VirtFS"),
  },
  annotations: change,
}, async (args) => {
  const found = await stoppedVm(args.vm, "change its shared folder");
  if (found.backend === "apple") throw new Error("Shared folders are not supported for Apple Virtualization VMs here yet. Use guest_push_file and guest_pull_file.");
  const directory = hostPath(args.directory);
  if (!statSync(directory).isDirectory()) throw new Error(`${directory} is not a directory.`);
  await osascript(scripts.SET_SHARE, [found.id, args.mode, directory]);
  return { id: found.id, name: found.name, shared_folder: directory, mode: args.mode };
});

// ---------------------------------------------------------------------------------------------
// Inside the guest

tool("wait_for_guest", {
  description: "Wait until the guest can be reached, which is what makes guest_exec, file transfer and the IP address available: through the guest agent on QEMU VMs, over SSH on macOS VMs. Returns `ready` with the guest's IP, or `ready: false` if the time ran out; call it again to keep waiting. On a macOS VM's first boot it also authorises the server's SSH key and gives the account passwordless sudo.",
  inputSchema: { vm, timeout_seconds: z.number().int().min(1).max(600).default(120) },
  annotations: readOnly,
}, async (args) => {
  const found = await managedVm(args.vm);
  const wait = found.backend === "apple" ? macos.waitForGuest(found, args.timeout_seconds * 1000) : utm.waitForGuest(found.id, args.timeout_seconds * 1000);
  return { id: found.id, name: found.name, ...(await wait) };
});

tool("guest_exec", {
  description:
    "Run a program inside the guest and return its exit code, stdout and stderr. The command is a program and its arguments, not a shell line: for pipes, redirects or `&&`, run a shell, e.g. [\"sh\", \"-c\", \"…\"] on Linux or [\"powershell\", \"-NoProfile\", \"-Command\", \"…\"] on Windows. " +
    "Runs with the guest agent's privileges: root on Linux, SYSTEM on Windows. On macOS it runs over SSH as the account create_macos_vm made, which has passwordless sudo: prefix [\"sudo\"] for root.",
  inputSchema: {
    vm,
    command: z.array(z.string()).min(1).describe("Program followed by its arguments."),
    env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string()).optional().describe("Environment variables to set."),
    stdin: z.string().optional().describe("Text to send to the program's standard input."),
    timeout_seconds: z.number().int().min(1).max(3600).default(120),
  },
  annotations: change,
}, async (args) => {
  const found = await managedVm(args.vm);
  if (found.backend === "apple") {
    const result = await macos.exec(found, args.command, { env: args.env, stdin: args.stdin, timeoutMs: args.timeout_seconds * 1000 });
    return execResult(result);
  }
  const argv = ["exec", found.id, "--hide"];
  if (args.stdin !== undefined) argv.push("--input");
  for (const [key, value] of Object.entries(args.env ?? {})) argv.push("--env", `${key}=${value}`);
  argv.push("--cmd", ...args.command);
  const result = await utmctl(argv, { input: args.stdin, timeoutMs: args.timeout_seconds * 1000 });
  if (/guest agent is not running/i.test(result.stderr)) throw new Error("The guest agent is not answering. Call wait_for_guest first.");
  return execResult(result);
});

function execResult(result) {
  return {
    exit_code: result.timedOut ? null : result.code,
    stdout: result.stdout,
    stderr: result.stderr,
    ...(result.timedOut ? { timed_out: true, note: "Stopped waiting; the program may still be running in the guest." } : {}),
    ...(result.truncated ? { truncated: true } : {}),
  };
}

tool("guest_push_file", {
  description: `Copy one file from the host into the guest. The host file must be inside an allowed host directory (the exchange directory ${FILES_DIR} always is). Binary safe. For a directory, archive it first.`,
  inputSchema: {
    vm,
    host_path: z.string().describe("Absolute path of the file on the host."),
    guest_path: z.string().min(1).describe("Destination path in the guest, e.g. /tmp/in.tar or C:\\Users\\Public\\in.zip."),
  },
  annotations: change,
}, async (args) => {
  const found = await managedVm(args.vm);
  const source = hostPath(args.host_path);
  if (!statSync(source).isFile()) throw new Error(`${source} is not a file.`);
  if (found.backend === "apple") await macos.pushFile(found, source, args.guest_path);
  else await utmctlOk(["file", "push", found.id, args.guest_path, "--hide"], { stdinFile: source, timeoutMs: 1_800_000 });
  return { pushed: source, guest_path: args.guest_path, bytes: statSync(source).size };
});

tool("guest_pull_file", {
  description: `Copy one file from the guest to the host. The destination must be inside an allowed host directory (the exchange directory ${FILES_DIR} always is). Binary safe. Replaces an existing file.`,
  inputSchema: {
    vm,
    guest_path: z.string().min(1).describe("Path of the file in the guest."),
    host_path: z.string().describe("Absolute destination path on the host."),
  },
  annotations: change,
}, async (args) => {
  const found = await managedVm(args.vm);
  const destination = hostPath(args.host_path, { mustExist: false });
  if (found.backend === "apple") await macos.pullFile(found, args.guest_path, destination);
  else await utmctlOk(["file", "pull", found.id, args.guest_path, "--hide"], { stdoutFile: destination, timeoutMs: 1_800_000 });
  return { pulled: args.guest_path, host_path: destination, bytes: statSync(destination).size };
});

// ---------------------------------------------------------------------------------------------
// Snapshots

tool("snapshot_list", {
  description: "List a VM's snapshots, newest first. `includes_running_state` means restoring it returns the VM to that running moment rather than to a powered-off disk.",
  inputSchema: { vm },
  annotations: readOnly,
}, async (args) => {
  const found = await utm.resolveVm(args.vm);
  return { id: found.id, name: found.name, snapshots: await utm.snapshots(found.id) };
});

tool("snapshot_create", {
  description: "Save the VM's current state as a snapshot. Taken while the VM is running it includes the running state and takes a second or two; taken while stopped it holds the disks only. A VM with an NVMe disk, which includes Windows VMs made here, and any macOS VM can only be snapshotted while stopped. Shared folders and removable drives are not included.",
  inputSchema: { vm, name: z.string().min(1).max(80).describe("A name already in use gets a number appended; the name actually used is returned.") },
  annotations: change,
}, async (args) => {
  const found = await managedVm(args.vm);
  requireStoppedForSnapshot(found, "take a snapshot");
  const created = (await utmctlOk(["snapshot", "create", found.id, "--name", args.name], { timeoutMs: 600_000 })).trim();
  const all = await utm.snapshots(found.id);
  return { id: found.id, name: found.name, snapshot: all.find((item) => item.name === created) ?? { name: created } };
});

tool("snapshot_restore", {
  description: "Replace the VM's current state with a snapshot. Everything that happened in the VM since that snapshot is lost, and there is no undo; take a new snapshot first if the current state might matter. Does not affect shared folders.",
  inputSchema: { vm, snapshot: z.string().min(1).describe("The snapshot's name or id.") },
  annotations: destructive,
}, async (args) => {
  const found = await managedVm(args.vm);
  requireStoppedForSnapshot(found, "be restored to a snapshot");
  await utmctlOk(["snapshot", "restore", found.id, "--snapshot", args.snapshot], { timeoutMs: 600_000 });
  return { id: found.id, name: found.name, restored: args.snapshot, status: await utm.status(found.id) };
});

tool("snapshot_delete", {
  description: "Delete a snapshot and its data. There is no undo. The VM's current state is not affected.",
  inputSchema: { vm, snapshot: z.string().min(1).describe("The snapshot's name or id.") },
  annotations: destructive,
}, async (args) => {
  const found = await managedVm(args.vm);
  await utmctlOk(["snapshot", "delete", found.id, "--snapshot", args.snapshot], { timeoutMs: 600_000 });
  return { id: found.id, name: found.name, deleted: args.snapshot };
});

// ---------------------------------------------------------------------------------------------
// The display, for what a command cannot reach: an installer, a login screen, a boot menu.

tool("capture_screen", {
  description: "Take a picture of a running VM's display and return it. The VM needs a display device: Windows and macOS VMs made here have one, Linux VMs made here are headless and do not. A macOS VM's window must be open in UTM. Use this to see where an installer or boot is, not as the normal way to read a guest.",
  inputSchema: { vm },
  annotations: readOnly,
}, async (args) => {
  const found = await managedVm(args.vm);
  const dir = mkdtempSync(join(tmpdir(), "utm-mcp-screen-"));
  try {
    const file = join(dir, "screen.png");
    await osascript(scripts.CAPTURE, [found.id, file]);
    return { content: [{ type: "image", data: readFileSync(file).toString("base64"), mimeType: "image/png" }] };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

tool("send_keys", {
  description: `Type into a running VM's display. Give \`text\` to type characters, or \`keys\` to press named keys and combinations in order, e.g. ["tab", "enter"], ["alt+f4"], ["ctrl+alt+delete"]. Known keys: ${utm.KEY_NAMES.join(", ")}. A last resort for screens no command can reach.`,
  inputSchema: {
    vm,
    text: z.string().max(500).optional(),
    keys: z.array(z.string()).max(50).optional(),
  },
  annotations: change,
}, async (args) => {
  if (args.text === undefined && !args.keys?.length) throw new Error("Give text or keys.");
  const found = await managedVm(args.vm);
  if (args.text !== undefined) await osascript(scripts.KEYSTROKE, [found.id, args.text]);
  for (const combo of args.keys ?? []) await utm.sendScanCodes(found.id, utm.scanCodesFor(combo));
  return { sent: { text: args.text, keys: args.keys } };
});

tool("click", {
  description: "Click at a position on a running VM's display, in the pixel coordinates of the image capture_screen returns. A last resort for screens no command or key can reach.",
  inputSchema: { vm, x: z.number().int().min(0), y: z.number().int().min(0), button: z.enum(["left", "right"]).default("left") },
  annotations: change,
}, async (args) => {
  const found = await managedVm(args.vm);
  await osascript(scripts.CLICK, [found.id, args.x, args.y, args.button]);
  return { clicked: { x: args.x, y: args.y, button: args.button } };
});

await server.connect(new StdioServerTransport());
