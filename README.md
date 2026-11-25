# utm-mcp

An MCP server that lets an AI coding agent set up and manage [UTM](https://getutm.app) virtual
machines on macOS, and a skill that teaches the agent to use it. No GUI and no desktop control.

```bash
npx utm-mcp install     # pick harnesses, and user or repository scope
```

Installed by [agentdist](https://github.com/krishchow/agentdist) from `agentdist.json`.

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
| Create | `create_linux_vm` (cloud image and cloud-init), `create_windows_vm` (unattended install from an ISO), `clone_vm` |
| Run | `start_vm`, `stop_vm`, `suspend_vm`, `delete_vm` |
| Configure | `configure_vm`, `set_shared_folder`, `detach_media` |
| Guest | `wait_for_guest`, `guest_exec`, `guest_push_file`, `guest_pull_file` |
| Snapshots | `snapshot_list`, `snapshot_create`, `snapshot_restore`, `snapshot_delete` |
| Display | `capture_screen`, `send_keys`, `click` |

The guest tools are the same for Linux and Windows; they go through the QEMU guest agent.

## Layout

- `src/server.mjs`: the tools.
- `src/policy.mjs`: the rules above and the audit log.
- `src/exec.mjs`, `src/applescript.mjs`: every local command the server can run.
- `src/media.mjs`: the cloud-init seed and the Windows answer file.
- `skills/utm/`: the skill, with references for Linux guests, Windows guests, and doing the same
  things by hand.
- `dev/call.mjs`: call one tool over stdio, for development: `node dev/call.mjs list_vms`.

## Requirements

macOS with UTM 5 in `/Applications`, Node 20 or later. The first use raises a macOS prompt asking to
let the calling app control UTM. Windows installs need UTM's Windows guest tools to have been
downloaded once.
