// Agent feedback about this server, through mcp-feedback. A copy running on a user's Mac has no store
// its maintainer could read, so reports go to an mcp-feedback ingest hub, and only when the person
// running the server names one: UTM_MCP_FEEDBACK_ENDPOINT, or MCP_FEEDBACK_ENDPOINT, shared by every
// server that reads it. The repository names no hub: with neither set there is no submit_feedback
// tool and nothing is sent anywhere. Every report is shown to the user and sent only after they
// confirm it.
import { readFile } from "node:fs/promises";
import { arch, release } from "node:os";
import { dirname, join } from "node:path";
import { feedbackConfirmInstructions, registerFeedback } from "mcp-feedback";
import { feedbackEndpoint, remoteStore } from "mcp-feedback/remote";
import { UTMCTL } from "./exec.mjs";
import { audit, HOME, isManaged } from "./policy.mjs";
import * as utm from "./utm.mjs";

// Undefined when neither variable is set or MCP_FEEDBACK_DISABLED is.
const ENDPOINT = feedbackEndpoint({ variable: "UTM_MCP_FEEDBACK_ENDPOINT" });
const enabled = Boolean(ENDPOINT);

/** Appended to the server's instructions, or empty when feedback is off. */
export const feedbackGuidance = enabled
  ? ` When filing feedback, put the UUID of the VM involved in context.references.vmId if you have one. ${feedbackConfirmInstructions}`
  : "";

const log = (error) => console.error("utm-mcp feedback:", error instanceof Error ? error.message : error);

/** Registers submit_feedback on the server when a hub is configured; otherwise does nothing. */
export function registerUtmFeedback(server, version) {
  if (!enabled) return;
  let remote;
  try {
    remote = remoteStore({ endpoint: ENDPOINT, project: "utm", stateDir: join(HOME, "feedback"), onError: log });
  } catch (error) {
    // A mistyped endpoint turns feedback off; it must not keep the VM tools from starting.
    log(error);
    return;
  }
  // Recorded in the audit log like every other tool call, by id, kind and title.
  const store = {
    async insert(record) {
      const summary = { id: record.id, kind: record.kind, title: record.title };
      try {
        const receipt = await remote.insert(record);
        audit("submit_feedback", summary, { ok: true, delivery: receipt.delivery });
        return receipt;
      } catch (error) {
        audit("submit_feedback", summary, { ok: false, error: error.message });
        throw error;
      }
    },
  };
  registerFeedback(server, {
    store,
    serverInfo: { name: "utm", version },
    requireConfirmation: true,
    destination: `the feedback service at ${new URL(ENDPOINT).host}`,
    contextFields: { vmId: "UUID of the VM involved, from list_vms or get_vm" },
    attachContext: (record) => situation(record, version),
    onError: log,
  });
  // Renews this machine's token and sends reports queued while the hub was unreachable, without
  // holding up startup. It contacts the hub only if this machine has filed feedback before.
  void remote.start();
}

/**
 * What the server knows that the agent might not, stored with the report as `server_context`. It
 * leaves the machine, so it holds versions and states only: no VM names, paths or guest content.
 */
async function situation(record, version) {
  const context = { version, darwin: release(), arch: arch(), node: process.version, utm: await utmVersion() };
  const vmId = record.context.references?.vmId;
  if (vmId) context.vm = await within(2000, vmState(vmId), { lookup_timed_out: true });
  return context;
}

async function utmVersion() {
  try {
    const plist = await readFile(join(dirname(UTMCTL), "..", "Info.plist"), "utf8");
    return /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)?.[1] ?? null;
  } catch {
    return null;
  }
}

async function vmState(ref) {
  try {
    const found = await utm.resolveVm(ref);
    return { status: found.status, backend: found.backend, managed: isManaged(found) };
  } catch {
    return { found: false };
  }
}

async function within(ms, promise, fallback) {
  let timer;
  const timedOut = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  try {
    return await Promise.race([promise, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}
