# utm-mcp

An MCP server that lets an AI coding agent set up and manage [UTM](https://getutm.app) virtual
machines on macOS, and a skill that teaches the agent to use it. No GUI and no desktop control.

As a plugin, which your harness keeps up to date:

- **Claude Code:** `/plugin marketplace add krishchow/utm-mcp`, then `/plugin install utm@utm`.
- **Codex:** it reads `.codex-plugin/plugin.json` and `.agents/plugins/marketplace.json` from this
  repository.

Or into any harness agentdist supports (Claude Code, Codex, Cursor, GitHub Copilot, Gemini CLI and
others), for you or for one repository:

```bash
npx utm-mcp install     # pick harnesses, and user or repository scope
```

Both set up the same server and skill, from `agentdist.json`; the plugin manifests are generated
from it with `npm run gen:plugins`. Either way the server runs from npm with `npx`, and the settings
below are read from your environment.

## A broker, not a shell

The server sits between the agent and UTM. Each tool is one fixed operation: a specific `utmctl`
command, or one of a fixed set of AppleScripts in `src/applescript.mjs` with the values passed as
arguments. There is no tool that runs an arbitrary command or script on the host, and nothing is
passed through a shell.

What it enforces is decided by whoever configures it, through the server's environment:

| Rule | Default | Setting |
|---|---|---|
| Which VMs it may change | Only VMs it created, marked in their UTM notes. All others are visible and read-only. | `UTM_MCP_ALLOW_VMS`: comma-separated names or UUIDs to add |
| Which host paths the agent may name, for images, ISOs, shared folders and file transfer | Only its exchange directory, `~/.utm-mcp/files`. Symlinks are resolved before the check. | `UTM_MCP_HOST_DIRS`: colon-separated directories to add |
| Where it keeps generated install media, the exchange directory and the audit log | `~/.utm-mcp` | `UTM_MCP_HOME` |

Every tool call is appended to `~/.utm-mcp/audit.log` with its arguments (passwords and stdin left
out) and whether it succeeded.

What it does not restrict: `guest_exec` runs any program inside a VM the server manages, as root or
SYSTEM. The VM is the sandbox. Destructive tools carry MCP's destructive hint so a harness can ask
first, but the server itself does not prompt.

This is a policy layer, not a security boundary against a hostile agent that also has a shell on
the host: such an agent can call `utmctl` directly. It keeps a cooperative agent inside the lines
and leaves a record.

## Tools

| | |
|---|---|
| Look | `get_policy`, `list_vms`, `get_vm` |
| Create | `create_linux_vm` (cloud image and cloud-init), `create_windows_vm` (unattended install from an ISO), `create_macos_vm` and `wait_for_macos_install` (install from an IPSW), `clone_vm` |
| Run | `start_vm`, `stop_vm`, `suspend_vm`, `delete_vm` |
| Configure | `configure_vm`, `set_shared_folder`, `detach_media` |
| Guest | `wait_for_guest`, `guest_exec`, `guest_push_file`, `guest_pull_file` |
| Snapshots | `snapshot_list`, `snapshot_create`, `snapshot_restore`, `snapshot_delete` |
| Display | `capture_screen`, `send_keys`, `click` |
| Feedback | `submit_feedback`, only when feedback is turned on (below) |

The guest tools are the same for Linux, Windows and macOS. On Linux and Windows they go through the
QEMU guest agent. macOS guests run on Apple's Virtualization framework, which has none, so the server
reaches them over SSH instead: UTM turns on Remote Login when it sets the guest up, and on the first
`wait_for_guest` the server signs in once with the account's password to authorise its own key
(`~/.utm-mcp/ssh/id_ed25519`) and give the account passwordless sudo. The password is kept in
`~/.utm-mcp/media/<vm>/` only until then. Setting a macOS guest up without clicks needs macOS 27 or
later on both the host and the guest.

Without an IPSW of your own, `create_macos_vm` reads Apple's catalog
(`mesu.apple.com`) and downloads the image from the URL it names on `updates.cdn-apple.com`, over
several connections, checking it against the catalog's SHA-1. These are the only network requests the
server makes besides feedback. Images are kept in `~/.utm-mcp/images`; UTM's own cached image is
reused when it is the same one.

## Feedback

Off unless you turn it on. Set `UTM_MCP_FEEDBACK_ENDPOINT` to the URL of an
[mcp-feedback](https://github.com/krishchow/feedback) ingest hub, or `MCP_FEEDBACK_ENDPOINT` to cover
every MCP server that reads it at once, and the server offers agents a `submit_feedback` tool for
reporting what went wrong (or right) with its tools. The first wins when both are set. With neither
there is no such tool and nothing is sent anywhere.

- The agent shows you each report and sends it only after you say yes. The tool's description names
  the host it goes to.
- A report holds what the agent wrote, plus the server's version, the macOS (Darwin), Node and UTM
  versions, the Mac's architecture, and, for the VM it names, that VM's status, backend and whether
  the server manages it. No VM names, host paths or guest content are added.
- When the hub cannot be reached, the report waits in `~/.utm-mcp/feedback/queue` and is sent the next
  time the server starts. Deleting the file cancels it. The installation's token is kept beside it.
- Each submission is written to the audit log by id, kind and title.
- `MCP_FEEDBACK_DISABLED=1` turns it off even when the endpoint is set.

Reports are anonymous: each installation is a random `install:…` id.

## Layout

- `src/server.mjs`: the tools.
- `src/policy.mjs`: the rules above and the audit log.
- `src/exec.mjs`, `src/applescript.mjs`: every local command the server can run.
- `src/media.mjs`: the cloud-init seed and the Windows answer file.
- `src/macos.mjs`: macOS guests: the install, the account handoff, and SSH in place of the guest agent.
- `src/feedback.mjs`: `submit_feedback`, when `UTM_MCP_FEEDBACK_ENDPOINT` or `MCP_FEEDBACK_ENDPOINT`
  is set.
- `skills/utm/`: the skill, with references for Linux guests, Windows guests, and doing the same
  things by hand.
- `dev/call.mjs`: call one tool over stdio, for development: `node dev/call.mjs list_vms`.
- `scripts/release.mjs`: cuts a release (below).

## Releasing

Versions come from [Changesets](https://github.com/changesets/changesets). A PR that changes what
users get adds one: `npx changeset`, or a `.changeset/<short-name>.md` file naming the bump (`patch`,
`minor`, `major`) and one line for the changelog. Don't edit `version` or `CHANGELOG.md` by hand.

1. When changesets land on `main`, the Release workflow opens or updates a **Version Packages** PR
   that bumps `package.json` and writes `CHANGELOG.md`.
2. Merging it publishes to npm (trusted publishing), tags `v<version>` and creates the GitHub Release.
3. Once npm lists the version, the workflow regenerates the plugin manifests, which pin
   `utm-mcp@<version>`, and pushes them to `main`. They trail `package.json` for those few minutes and
   never lead it; `npm run validate` checks exactly that.

Without the workflow, from a clean, up-to-date `main` with pending changesets:

```bash
npm run release -- --otp=<code>
```

It consumes the changesets, regenerates the plugin manifests, validates and publishes, then commits,
tags and pushes. Nothing is committed, tagged or pushed unless npm accepted the package.
`--dry-run` goes as far as `npm publish --dry-run` and puts everything back.

## Requirements

macOS on Apple silicon with UTM 5 in `/Applications`, Node 22.13 or later (`engines` in `package.json`; the server
says so and exits on anything older, and `.nvmrc` picks Node 22 for work on this repository). The
first use raises a macOS prompt asking to let the calling app control UTM. Windows installs need
UTM's Windows guest tools to have been downloaded once.
