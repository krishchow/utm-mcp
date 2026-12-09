// macOS restore images (IPSW). The server finds the latest one in Apple's catalog, downloads it from
// Apple's CDN over several connections at once (UTM's own download uses one and is several times
// slower), checks it against the catalog's SHA-1, and keeps it for the next VM. The only hosts it
// contacts are Apple's catalog and the download URL that catalog names.
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { PLUTIL, run, SW_VERS } from "./exec.mjs";
import { HOME } from "./policy.mjs";

const CATALOG = "https://mesu.apple.com/assets/macos/com_apple_macOSIPSW/com_apple_macOSIPSW.xml";
const DOWNLOAD_HOST = "updates.cdn-apple.com";
export const IMAGES_DIR = join(HOME, "images");
// UTM keeps the image it downloaded itself here; reusing it saves 25 GB.
const UTM_CACHE = join(homedir(), "Library/Containers/com.utmapp.UTM/Data/Library/Caches");
const CHUNK = 64 * 1024 * 1024;
const CONNECTIONS = 8;
/** Room an installed macOS VM takes, on top of the image. */
export const VM_BYTES = 35 * 1024 ** 3;

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const gib = (bytes) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;

function newer(a, b) {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) > (pb[i] ?? 0);
  }
  return false;
}

/** The newest restore image in Apple's catalog that this Mac can run: no newer major version than its own. */
export async function latestImage() {
  const response = await fetch(CATALOG);
  if (!response.ok) throw new Error(`Apple's restore image catalog answered HTTP ${response.status}.`);
  mkdirSync(IMAGES_DIR, { recursive: true, mode: 0o700 });
  const xml = join(IMAGES_DIR, "catalog.xml");
  const json = join(IMAGES_DIR, "catalog.json");
  writeFileSync(xml, await response.text());
  const converted = await run(PLUTIL, ["-convert", "json", "-o", json, xml]);
  if (converted.code !== 0) throw new Error(`Could not read Apple's restore image catalog: ${converted.stderr.trim()}`);
  const catalog = JSON.parse(readFileSync(json, "utf8"));
  rmSync(xml, { force: true });
  rmSync(json, { force: true });

  const hostMajor = Number((await run(SW_VERS, ["-productVersion"])).stdout.trim().split(".")[0]);
  let best = null;
  // Every Mac model lists its restore images; the universal ones (UniversalMac_…_Restore.ipsw) are
  // what a VM installs from. Collect them wherever the catalog nests them.
  const restores = [];
  const walk = (node) => {
    if (!node || typeof node !== "object") return;
    if (typeof node.FirmwareURL === "string" && /\/UniversalMac_[^/]*_Restore\.ipsw$/.test(node.FirmwareURL)) restores.push(node);
    for (const child of Object.values(node)) walk(child);
  };
  walk(catalog.MobileDeviceSoftwareVersionsByVersion);
  for (const restore of restores) {
    if (!restore.ProductVersion) continue;
    const url = new URL(restore.FirmwareURL);
    if (url.protocol !== "https:" || url.hostname !== DOWNLOAD_HOST) continue;
    if (Number(restore.ProductVersion.split(".")[0]) > hostMajor) continue;
    if (!best || newer(restore.ProductVersion, best.version)) {
      best = { url: url.href, sha1: restore.FirmwareSHA1?.toLowerCase(), version: restore.ProductVersion, build: restore.BuildVersion, file: basename(url.pathname) };
    }
  }
  if (!best) throw new Error("Apple's catalog lists no macOS restore image this Mac can run.");
  return best;
}

/** A complete copy already on disk: the server's own, or the one UTM downloaded for itself. */
export function existingImage(image) {
  for (const path of [join(IMAGES_DIR, image.file), join(UTM_CACHE, image.file)]) {
    if (existsSync(path) && statSync(path).isFile()) return path;
  }
  return null;
}

export function freeBytes() {
  mkdirSync(IMAGES_DIR, { recursive: true, mode: 0o700 });
  const fs = statfsSync(IMAGES_DIR);
  return fs.bavail * fs.bsize;
}

// ---------------------------------------------------------------------------------------------
// Downloading. One job per image, shared by every VM waiting for it. A job survives being
// interrupted: the finished chunks are recorded beside the partial file, and the next job resumes.

const jobs = new Map();

/** Progress of the download for this image, or null when none has started in this server. */
export function downloadStatus(image) {
  const job = jobs.get(image.file);
  return job ? { phase: job.phase, bytes: job.bytes, size: job.size, error: job.error?.message } : null;
}

/** Start the download, or join the one running. Resolves to the image's path once it is verified. */
export function download(image) {
  const running = jobs.get(image.file);
  if (running && !running.error) return running.promise;
  const job = { phase: "starting", bytes: 0, size: 0, error: null };
  job.promise = runDownload(image, job).catch((error) => {
    job.error = error;
    throw error;
  });
  job.promise.catch(() => {}); // Reported through downloadStatus and to whoever awaits it.
  jobs.set(image.file, job);
  return job.promise;
}

async function runDownload(image, job) {
  const final = join(IMAGES_DIR, image.file);
  const part = `${final}.part`;
  const stateFile = `${final}.part.json`;

  const head = await fetch(image.url, { method: "HEAD" });
  if (!head.ok) throw new Error(`Apple's CDN answered HTTP ${head.status} for ${image.file}.`);
  const size = Number(head.headers.get("content-length"));
  if (!size) throw new Error(`Apple's CDN did not say how large ${image.file} is.`);
  job.size = size;

  let state = { url: image.url, size, done: [] };
  try {
    const saved = JSON.parse(readFileSync(stateFile, "utf8"));
    if (saved.url === image.url && saved.size === size && existsSync(part)) state = saved;
  } catch {
    // Nothing to resume.
  }
  const chunks = Math.ceil(size / CHUNK);
  const done = new Set(state.done);
  const missing = size - [...done].reduce((sum, index) => sum + Math.min(CHUNK, size - index * CHUNK), 0);
  if (freeBytes() < missing) throw new Error(`Downloading ${image.file} needs ${gib(missing)} more free disk space; ${gib(freeBytes())} is free.`);
  job.bytes = size - missing;
  job.phase = "downloading";

  const handle = await open(part, existsSync(part) ? "r+" : "w+", 0o600);
  try {
    await handle.truncate(size);
    const queue = [...Array(chunks).keys()].filter((index) => !done.has(index));
    const save = () => writeFileSync(stateFile, JSON.stringify({ ...state, done: [...done] }), { mode: 0o600 });

    const fetchChunk = async (index) => {
      const start = index * CHUNK;
      const end = Math.min(start + CHUNK, size) - 1;
      for (let attempt = 1; ; attempt++) {
        let written = 0;
        try {
          const response = await fetch(image.url, { headers: { Range: `bytes=${start}-${end}` } });
          if (response.status !== 206) throw new Error(`HTTP ${response.status} for a range request.`);
          for await (const piece of response.body) {
            await handle.write(piece, 0, piece.length, start + written);
            written += piece.length;
            job.bytes += piece.length;
          }
          if (written !== end - start + 1) throw new Error("The connection closed early.");
          done.add(index);
          save();
          return;
        } catch (error) {
          job.bytes -= written;
          if (attempt >= 5) throw new Error(`Downloading ${image.file} failed: ${error.message}`);
          await sleep(2000 * attempt);
        }
      }
    };
    const worker = async () => {
      while (queue.length) await fetchChunk(queue.shift());
    };
    await Promise.all(Array.from({ length: CONNECTIONS }, worker));
  } finally {
    await handle.close();
  }

  if (image.sha1) {
    job.phase = "verifying";
    const hash = createHash("sha1");
    for await (const piece of createReadStream(part, { highWaterMark: 8 * 1024 * 1024 })) hash.update(piece);
    if (hash.digest("hex") !== image.sha1) {
      rmSync(part, { force: true });
      rmSync(stateFile, { force: true });
      throw new Error(`${image.file} did not match the SHA-1 in Apple's catalog and was deleted. Try again.`);
    }
  }
  renameSync(part, final);
  rmSync(stateFile, { force: true });
  job.phase = "done";
  return final;
}
