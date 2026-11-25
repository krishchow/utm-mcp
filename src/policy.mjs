// What the broker will and will not do, decided by whoever configures the server, not by the agent
// calling it. Read once from the environment at startup.
import { appendFileSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

const expand = (path) => (path.startsWith("~/") ? join(homedir(), path.slice(2)) : path);
const list = (value, separator) => (value ?? "").split(separator).map((item) => item.trim()).filter(Boolean);

/** The broker's own directory: generated install media, the exchange directory, the audit log. */
export const HOME = resolve(expand(process.env.UTM_MCP_HOME ?? "~/.utm-mcp"));
export const MEDIA_DIR = join(HOME, "media");
export const FILES_DIR = join(HOME, "files");
const AUDIT_LOG = join(HOME, "audit.log");

mkdirSync(MEDIA_DIR, { recursive: true, mode: 0o700 });
mkdirSync(FILES_DIR, { recursive: true, mode: 0o700 });

const real = (path) => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};

/** Host directories the agent may name: images and ISOs to install from, files to push or pull, folders to share. */
export const HOST_DIRS = [FILES_DIR, ...list(process.env.UTM_MCP_HOST_DIRS, ":").map((dir) => resolve(expand(dir)))].map(real);

/** VMs the broker did not create but has been told it may operate, by name or UUID. */
export const ALLOWED_VMS = list(process.env.UTM_MCP_ALLOW_VMS, ",");

export function describePolicy() {
  return {
    managed_vms: "VMs this server created (marked in their UTM notes)" + (ALLOWED_VMS.length ? `, plus: ${ALLOWED_VMS.join(", ")}` : ""),
    host_directories: HOST_DIRS,
    exchange_directory: FILES_DIR,
    audit_log: AUDIT_LOG,
    configured_by: "UTM_MCP_HOST_DIRS (colon-separated directories) and UTM_MCP_ALLOW_VMS (comma-separated names or UUIDs) in the server's environment",
  };
}

/**
 * Resolve a host path the agent supplied and require it to be inside an allowed directory.
 * Symlinks are resolved first, so a link inside an allowed directory cannot point out of it.
 * A file that does not exist yet is judged by its parent directory.
 */
export function hostPath(path, { mustExist = true } = {}) {
  if (typeof path !== "string" || !isAbsolute(expand(path))) throw new Error("Host paths must be absolute.");
  const wanted = resolve(expand(path));
  let resolved;
  try {
    resolved = realpathSync(wanted);
  } catch {
    if (mustExist) throw new Error(`No such file or directory on the host: ${wanted}`);
    try {
      resolved = join(realpathSync(dirname(wanted)), basename(wanted));
    } catch {
      throw new Error(`The directory for ${wanted} does not exist on the host.`);
    }
  }
  if (!HOST_DIRS.some((dir) => resolved === dir || resolved.startsWith(dir + sep))) {
    throw new Error(
      `${wanted} is outside the directories this server may use (${HOST_DIRS.join(", ")}). ` +
        "The person running the server can add one with UTM_MCP_HOST_DIRS.",
    );
  }
  return resolved;
}

export function isManaged(vm) {
  return vm.managed || ALLOWED_VMS.includes(vm.name) || ALLOWED_VMS.some((ref) => ref.toUpperCase() === vm.id);
}

export function requireManaged(vm) {
  if (!isManaged(vm)) {
    throw new Error(
      `"${vm.name}" was not created by this server, so it is read-only here. ` +
        "The person running the server can allow it with UTM_MCP_ALLOW_VMS.",
    );
  }
}

const SECRET_KEYS = new Set(["password", "stdin", "product_key"]);

/** One line per tool call. Secrets and bulk input are left out. */
export function audit(tool, args, outcome) {
  const safe = Object.fromEntries(Object.entries(args ?? {}).map(([key, value]) => [key, SECRET_KEYS.has(key) ? "[redacted]" : value]));
  try {
    appendFileSync(AUDIT_LOG, `${JSON.stringify({ time: new Date().toISOString(), tool, args: safe, ...outcome })}\n`, { mode: 0o600 });
  } catch {
    // The log is a record, not a gate: a full disk should not stop a VM from being shut down.
  }
}
