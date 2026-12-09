# Windows guests

Checked with Windows 11 Pro 24H2 (ARM64, build 26100) on UTM 5.0.9, QEMU backend, installed by `create_windows_vm` from a Microsoft consumer ISO.

## Installing

`create_windows_vm` needs an ARM64 Windows 11 installer ISO in an allowed host directory, and UTM's Windows guest tools already downloaded on the Mac. It then:

1. Builds a small support disc holding an answer file (`autounattend.xml`) and UTM's guest tools installer.
2. Creates the VM: UEFI with TPM 2.0, a local-time clock, an NVMe system disk, a display, the installer ISO and the support disc.
3. Starts it and taps an arrow key through the firmware's "Press any key to boot from CD or DVD" prompt.
4. Returns. Windows Setup reads the answer file and does the rest: partitions the disk, installs, skips the first-run questions, creates a local administrator, logs it in, and runs the guest tools installer silently.

It took **20 minutes** from the call to the guest agent answering, with no input. Poll `wait_for_guest`; `ready: true` is the signal that it is finished. `capture_screen` shows the stage: "Installing Windows 11 … % complete" on blue, then "Installing … %" on black after the first restart, then the desktop.

The account is `agent` unless you chose another, with the password you gave or the generated one the tool returned. Tell the user what it is. Windows is installed with Microsoft's generic key and is not activated.

**When it is ready:** shut the guest down, then call `detach_media`. The support disc contains the account password in plain text; `detach_media` removes it from the VM and deletes it from the host.

### If the installation stalls

- **A firmware shell, or the "Press any key" prompt still showing.** The key tap missed. `stop_vm` with mode `force`, then `start_vm` with `boot_from_cd: true`.
- **A blue screen with only a Cancel button and no percentage, and it stays that way.** Setup was cancelled or has crashed. Restart the same way. This is what a stray `space` or `enter` does: the first Setup window has Cancel focused. Never send those keys to an installer without looking first.
- To investigate inside the installer, `send_keys` with `["shift+f10"]` opens a command prompt. Setup's logs are in `X:\$WINDOWS.~BT\Sources\Panther` (`setuperr.log`, `setupact.log`). The installer environment has `type`, `more`, `find` and `diskpart`, but no `findstr`, `tasklist` or PowerShell.

## Running commands

`guest_exec` and file transfer work exactly as on Linux. What differs is what you run:

```
guest_exec  command: ["cmd", "/c", "ver & whoami"]
guest_exec  command: ["powershell", "-NoProfile", "-Command", "Get-Service | Where-Object Status -eq Running"]
guest_push_file  guest_path: C:\Users\Public\in.zip
```

- Commands run as `NT AUTHORITY\SYSTEM`, not as the logged-in user. They cannot see that user's mapped drives or desktop session.
- The guest agent is an x64 program running under emulation, so processes it starts report `PROCESSOR_ARCHITECTURE` as `AMD64` on an ARM64 Windows. Do not use that to detect the machine's architecture.
- Output uses CRLF line endings.
- Exit codes, stdout, stderr, stdin and environment variables all come through.

## Shutting down

Windows ignored UTM's shutdown request: the VM was still running two minutes later. So `stop_vm` with mode `request` asks the guest agent whether the guest is Windows and, if it is, runs `shutdown /s /t 0` inside it, then waits up to two minutes. Shutdown took up to a minute and a half when run by hand. If the guest agent is not answering yet, `stop_vm` can only send UTM's request; use mode `force` then.

## Snapshots and suspend

A Windows VM made here has an NVMe system disk, and QEMU cannot save running state with an emulated NVMe device. So:

- `snapshot_create` on a **running** Windows VM fails with "Suspend is not supported when an emulated NVMe device is active."
- `snapshot_create` on a **stopped** Windows VM works. Shut down, snapshot, start.
- For a throwaway run, `start_vm` with `disposable: true` needs no snapshot at all. That was checked on Linux, not on a Windows VM.

## Shared folders

`set_shared_folder` with mode `WebDAV` is the Windows mode, and the guest tools install the service that serves it (`spice-webdavd`, which was running). Mapping the share inside the logged-in user's session was **not checked here**: `guest_exec` runs as SYSTEM and cannot see it. Prefer `guest_push_file` and `guest_pull_file`.

## A reusable base

Install once, shut down, `detach_media`, take a snapshot while stopped, and keep that VM as a template that is never used directly. `clone_vm` it for each task. Clones share the source's computer name and machine identity; whether two Windows clones coexist on the network without further changes was not checked.
