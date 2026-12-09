# macOS guests

Checked with a macOS 27.2.1 guest on a macOS 27.2.1 host, UTM 5.0.9, Apple Virtualization backend, created by `create_macos_vm` without an IPSW.

## What is different

macOS guests run on Apple's Virtualization framework, not QEMU, and have no QEMU guest agent. The server reaches them over SSH instead. To the agent the guest tools look the same, with these differences:

- `guest_exec` runs as the account `create_macos_vm` made (`agent` by default), not as root. The account has passwordless sudo: `["sudo", "…"]`.
- The command goes through the account's login shell (zsh) after each argument is quoted, so a list such as `["sh", "-c", "…"]` behaves as it does on Linux.
- It needs the guest's network. A guest that has lost its network can only be reached through the display tools.
- Exit code 255 can be the program's own, or a connection dropped by the program (a shutdown returns 255 with `Connection … closed by remote host`). When the server could not reach the guest at all, the call fails with `Could not reach the guest over SSH`.

## Creating one

1. `create_macos_vm`. With no `ipsw`, the server takes the latest macOS this Mac can run from Apple's catalog. If that image is already on disk (UTM's own cache, or the server's in `~/.utm-mcp/images`), the VM is created and the install starts at once. Otherwise the server downloads it from Apple over 8 connections, checks its SHA-1 against the catalog and keeps it, and the VM is created when it is done. The image is about 25 GB: about 5 minutes at 90 MB/s, where UTM's own single-connection download took over an hour on the same line. Each VM takes about 30 GB of disk once installed; the tool refuses up front when there is not room. The result includes the account's password; there is nothing else to do with it.
2. `wait_for_macos_install`, repeatedly, with the VM's name: it has no UUID until the download is done. It reports `phase` (`downloading`, `verifying the download`, `installing`) and `progress`. A download that was interrupted, for example because the server restarted, resumes on the next call. The installation takes about 4 minutes.
3. `start_vm`. The first start after installation creates the account, logs it in automatically and turns on Remote Login. There is no Setup Assistant to click through.
4. `wait_for_guest`. It was ready about 15 seconds after the start. On this first call the server signs in once with the password, authorises its own SSH key, writes `/etc/sudoers.d/utm-mcp`, and deletes the saved password.

Setup without clicks needs macOS 27 or later on both the host and the guest. On an older host or guest, macOS stops at Setup Assistant: drive it with `capture_screen`, `click` and `send_keys`, turn on Remote Login in System Settings, and the server still cannot sign in until its key is authorised. That path was not checked.

## Running it

- **Display.** The VM's window opens in UTM, and has to stay open for `capture_screen`. `click` uses the pixel coordinates of the captured image.
- **Stopping.** macOS ignores the shutdown request UTM sends, so `stop_vm` with `request` runs `sudo shutdown -h now` in the guest over SSH and waits; it took 8 seconds. If the guest cannot be reached it falls back to UTM's request, which macOS ignores: use `force` then.
- **Snapshots** hold the disks only. Taking and restoring one needs the VM stopped, and the tools say so rather than passing UTM's error through; deleting one works while it runs. Restoring takes a second.
- **Clones** take a second, get their own MAC address and so their own IP, and keep the account and the server's key: `wait_for_guest` is ready on the first try. They share the source's hostname and machine identity.
- **Address.** The guest gets its address from the host's DHCP server for the shared network (192.168.64.0/24). The server finds it in `/var/db/dhcpd_leases` by MAC address when UTM cannot report it. It can change between boots; look it up with `get_vm` or `wait_for_guest` each time.

## SSH yourself

For interactive work, `ssh agent@<ip>` with the server's key works from the host:

```bash
ssh -i ~/.utm-mcp/ssh/id_ed25519 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null agent@<ip>
```

Host keys are not pinned: every installation and every clone has new or shared ones, on a network only this Mac can reach.

## Not supported

- Shared folders: `set_shared_folder` refuses macOS VMs. Use `guest_push_file` and `guest_pull_file`.

## Not checked

- Installing from an IPSW you supply (`ipsw`), and macOS versions other than 27.
- `configure_vm` and `detach_media` on a macOS VM.
- Bridged networking.
