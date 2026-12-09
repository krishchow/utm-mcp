---
name: utm
description: Create, run, snapshot and operate UTM virtual machines on macOS through the utm MCP server, with no GUI and no desktop control. Use when asked to set up a Linux, Windows or macOS VM in UTM, make a sandbox or throwaway VM, snapshot or roll back a VM, run a command or copy files inside a guest, share a folder with a guest, or watch an OS installation.
---

# UTM virtual machines

The `utm` MCP server is a broker between you and UTM. Each tool is one fixed operation; there is no tool that runs an arbitrary command on the host. Use the tools rather than calling `utmctl` or `osascript` yourself: they apply the rules below, wait for the right states, and write an audit log.

Checked on UTM 5.0.9, macOS 26, Apple silicon, QEMU backend, with Debian 13 and Windows 11 guests; macOS 27 guests on the Apple Virtualization backend on a macOS 27 host.

## What you may touch

- **VMs.** You can change only VMs this server created, plus any the person running it allowed. Every other VM appears in `list_vms` with `managed: false` and is read-only. Do not look for a way around that; ask the user to allow the VM.
- **Host files.** Images, ISOs, shared folders and file transfers must be inside an allowed host directory. `get_policy` lists them. The server's exchange directory is always allowed and is the place for files going in and out of guests.
- **No undo.** `delete_vm`, `snapshot_restore` and `snapshot_delete` cannot be reversed. Before a restore, say what will be lost: everything in the VM since that snapshot. Ask first unless the VM is one you made for the task at hand.

When a tool refuses, the message says which setting the user would change (`UTM_MCP_HOST_DIRS` or `UTM_MCP_ALLOW_VMS`). Relay it.

## The shape of every task

1. `list_vms` or `get_vm` to see what exists. Use the UUID from then on.
2. Create, clone or start.
3. **`wait_for_guest`.** A VM that is `started` is powered on, not ready. Guest commands, file transfer and the IP address work only once the guest agent answers. If it returns `ready: false`, call it again; it does not mean failure.
4. Work inside with `guest_exec`, `guest_push_file`, `guest_pull_file`.
5. Stop with `stop_vm`. Mode `request` shuts the guest down cleanly; on Windows and macOS, which ignore UTM's request, it runs `shutdown` inside the guest.

## Getting a VM

**Linux, from nothing, in about a minute.** `create_linux_vm` takes a distribution's cloud image and configures it with cloud-init: no installer.

- Download an image for the host's architecture into an allowed directory, e.g. `https://cloud.debian.org/images/cloud/trixie/latest/debian-13-genericcloud-arm64.qcow2`, and check it against the published checksum.
- The result has a passwordless-sudo user (`agent` by default), the guest agent, and your SSH key if you passed one.
- Debian's `genericcloud` image cannot mount shared folders or read USB drives. Use the `generic` image when you need either. See [references/linux-guests.md](references/linux-guests.md).

**Windows, from an installer ISO, in about twenty minutes.** `create_windows_vm` writes an answer file and starts an unattended installation that needs no input. See [references/windows-guests.md](references/windows-guests.md) for what to expect and how to tell it is finished.

**macOS, from an IPSW, in under an hour plus the download.** `create_macos_vm` installs macOS on Apple's Virtualization framework, then `wait_for_macos_install`, `start_vm` and `wait_for_guest` take it to a signed-in account you reach over SSH. See [references/macos-guests.md](references/macos-guests.md).

**Another copy of a VM that works.** `clone_vm` takes about a second and gives the copy its own MAC address. Build one good VM, keep it stopped as a template, and clone it for each use. A cloned cloud-init Linux guest needs one more step before it has a network; it is in the Linux reference.

**A run you will throw away.** `start_vm` with `disposable: true` writes nothing to disk. Simpler than snapshot and restore when you want none of it kept.

## Inside the guest

`guest_exec` takes a program and its arguments as a list, not a shell line.

- For pipes, redirects, `&&` or globbing, run a shell: `["sh", "-c", "…"]` on Linux, `["powershell", "-NoProfile", "-Command", "…"]` or `["cmd", "/c", "…"]` on Windows.
- It returns `exit_code`, `stdout` and `stderr`. A non-zero exit code is a result, not a tool error.
- It runs as root on Linux and SYSTEM on Windows. That is an administrative channel: fine for setup and repair, wrong for testing how something behaves for an ordinary user. For that, SSH in as the user (below).
- On macOS it runs over SSH as the account `create_macos_vm` made, which has passwordless sudo: put `"sudo"` first for root. It needs the guest's network, unlike the guest agent.
- If it reports `timed_out`, the program may still be running in the guest. Start long jobs in the background and poll, rather than raising the timeout.
- On Linux and Windows it works when the guest has no network, which makes it the way to repair one.

`guest_push_file` and `guest_pull_file` move one file each and are binary safe. For a directory, archive it on one side and unpack on the other.

**SSH** suits long or interactive work, and work as a normal user. With the default shared network the guest's address from `wait_for_guest` or `get_vm` is reachable from the host directly, with no port forward. Run `ssh` yourself; it is not a broker tool. The address comes from DHCP and can change between boots, so look it up each time.

## Snapshots

- `snapshot_create` on a **running** VM captures the running state. `snapshot_restore` then returns the VM to that moment, still running, in a second or two.
- On a **stopped** VM a snapshot holds the disks only.
- **macOS VMs can only be snapshotted while stopped.**
- **Windows VMs can only be snapshotted while stopped.** Their NVMe disk rules out saving running state, and suspending them.
- A running-state snapshot holds the guest's memory, so it is large: about 800 MB for an idle 2 GiB Linux guest.
- A name already in use gets a number appended. Use the name or id the tool returns.
- Clones inherit their source's snapshots.
- **Shared folders are not covered.** Rolling back a guest does not roll back what it wrote to a shared folder. Keep experimental data on the guest's own disk.

## Sharing a folder

`guest_push_file` and `guest_pull_file` need no setup and are the default. Use `set_shared_folder` only when the guest must see a directory continuously. Share a small exchange directory, never a home directory or a project tree. The guest then has to mount it; the commands are in the guest references.

## The display

`capture_screen`, `send_keys` and `click` reach what no command can: an installer, a boot menu, a login screen. They are for those moments only. Reading a guest through screenshots is slow and lossy; once the guest agent answers, use `guest_exec`.

Never send `space` or `enter` blindly. Look with `capture_screen` first: the focused control may be a Cancel button.

## When something fails

| What you see | What it means |
|---|---|
| `…was not created by this server, so it is read-only here` | The VM is not yours to change. Ask the user to allow it. |
| `…is outside the directories this server may use` | Move the file into an allowed directory, or ask the user to allow that one. |
| `The guest agent is not answering` | The guest is still booting or installing, or has no agent. Call `wait_for_guest`. |
| `…is started. Stop it before you…` | Cloning, deleting and configuration changes need a stopped VM. |
| `Could not reach the guest over SSH` | A macOS guest is still starting, or has no network. Call `wait_for_guest`. |
| `wait_for_guest` is ready but `ip` is null | The agent is up and the guest has no address. Inspect with `guest_exec`. Usual after cloning a cloud-init guest. |
| A new Linux VM never becomes ready | The image may be for the wrong architecture, or may not run cloud-init. |

When a tool fails in a way this table does not explain, or you had to work around the server to finish, offer to report it (next section).

## Reporting problems with utm-mcp

`submit_feedback` is there only when the person running the server has turned feedback on. If it is not in your tool list and the user wants to report a problem, point them at https://github.com/krishchow/utm-mcp/issues instead.

When the server's tools let the user down, tell its maintainers with `submit_feedback`. They read reports later with no access to this session or this Mac, so write for that reader.

**When to file**

- A tool errored, timed out or did something its description did not lead you to expect: `create_windows_vm` never reaching a ready guest, `wait_for_guest` still `ready: false` long after the guest booted, a snapshot that did not restore what it held.
- The user needed something the tools could not do, such as a setting `configure_vm` does not offer.
- A tool worked, but you had to guess its arguments, retry, or fall back to `send_keys` and `capture_screen` to get past something.
- Something worked notably well.

Do not file about the guest operating system itself, the user's own images or ISOs, a refusal whose message names the setting to change (`UTM_MCP_HOST_DIRS`, `UTM_MCP_ALLOW_VMS`), or a call you got wrong against a clearly documented tool.

Finish or get blocked on the user's request first. Then show the user the exact report you would file (kind, severity, title, body and context) and ask whether to submit it. File only after an explicit yes to that report; a complaint, a request for help or silence is not a yes. If they change it, show the new version and ask again. One report per distinct problem, not one per failed call.

**What to include**

- `kind` (`bug`, `tool_failure`, `feature_request`, `friction`, `praise` or `other`), `severity` (`blocker`, `major`, `minor`), a one-line `title` naming the tool and the problem, and a `body` saying what happened and why it mattered.
- `context.goal`, `context.expected`, `context.actual`, and `context.tool_calls` in order, each with a short `arguments_summary` and any `error` text.
- `context.references.vmId`: the UUID of the VM involved, if there is one. The server adds that VM's status and backend, and its own, macOS's and UTM's versions.
- `context.repro_steps`, `context.workaround` and `context.suggestion` when you have them.

**What to leave out.** The report leaves this Mac. No passwords (`create_windows_vm` returns one), keys or tokens, nothing personal about the user, no host paths or VM names that reveal who they are (say "a Debian 13 cloud image" rather than the path), and guest output only as far as it shows the problem. Do not fill in `context.server_context`.

**Afterwards.** Tell the user it was filed. If the result says `queued`, the feedback service could not be reached: the report is waiting on this Mac and goes out the next time the server starts; pass on the note, which says how to cancel it. If the tool reports a size limit, shorten that field and submit again. Otherwise submit once: if a call timed out and you cannot tell whether it went through, say so rather than sending it again.

## Without the server

If the MCP server is not connected, the same operations exist as `utmctl` commands and AppleScript. [references/utmctl.md](references/utmctl.md), [references/configuration.md](references/configuration.md) and the guest references describe them. Nothing then enforces the rules above, so apply them yourself: touch only VMs you created or the user named.
