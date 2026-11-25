# Linux guests

Checked with Debian 13 (arm64) on UTM 5.0.9, QEMU backend. Other distributions follow the same shape; their package and service names can differ.

## From a cloud image

Distributions publish small disk images meant to boot unattended and configure themselves with cloud-init on first start. That replaces the installer entirely. `create_linux_vm` does the following, and each step can be done by hand:

1. Writes a cloud-init seed: a `meta-data` file (instance id, hostname) and a `user-data` file that creates a sudo user, authorises an SSH key, installs `qemu-guest-agent` and starts it.
2. Packs the two files into an ISO whose volume is labelled `cidata`, which is how cloud-init's NoCloud source recognises it:
   `hdiutil makehybrid -iso -joliet -default-volume-name cidata -o seed.iso seed/`
3. Creates the VM with two drives: the cloud image, and the seed on a fixed `VirtIO` drive.
4. Grows the disk to the requested size. The image's own size is only a few GiB.
5. Starts the VM and waits for the guest agent. cloud-init grows the root filesystem to fill the disk.

About a minute from start to a reachable guest, most of it the package install.

Do further setup (more packages, files, services) after the first boot with `guest_exec` or SSH.

### Choosing an image

- Match the host: `arm64` (also written `aarch64`) on Apple silicon.
- Take the `.qcow2` (or a `.img` that is qcow2 inside). UTM copies it into the VM.
- Debian publishes two flavours. **`genericcloud`** has a cut-down kernel: it is smaller and boots fast, but it has no USB storage driver and no 9p driver, so it cannot read a removable (USB) drive and cannot mount a shared folder. **`generic`** has the full kernel. Use `genericcloud` for a plain sandbox and `generic` when you need a shared folder. A `genericcloud` guest can be converted in place: `apt-get install -y linux-image-arm64`, remove `linux-image-cloud-arm64`, reboot.
- The seed has to be on a drive the kernel can read. That is why the seed goes on a fixed VirtIO drive: a removable drive is USB, and a `genericcloud` guest would boot with cloud-init finding nothing, leaving hostname `localhost`, no user and no agent.
- Verify the download against the distribution's published checksum before booting it.

The seed drive stays attached after first boot. It is harmless: cloud-init acts once per instance id. Its contents are readable inside the guest, so do not put a secret in `user-data`.

## Guest agent

`guest_exec`, file transfer and the guest's IP address need it. `create_linux_vm` installs it; on a guest made another way:

```bash
apt-get install -y qemu-guest-agent && systemctl enable --now qemu-guest-agent
```

`spice-vdagent` is a different thing (clipboard and display resizing) and does not provide these.

## Shared folder

After `set_shared_folder` (mode `VirtFS`), mount it in the guest by its tag, `share`:

```bash
mkdir -p /mnt/share
mount -t 9p -o trans=virtio,version=9p2000.L share /mnt/share
```

- `unknown filesystem type '9p'` means the kernel has no 9p driver. See "Choosing an image".
- Files appear with the host user's numeric id (usually 501). Root in the guest can read and write them; an ordinary guest user gets `Permission denied` on write. Either work on the share as root, or copy in and out of it.
- For a mount that survives reboots, add to `/etc/fstab`: `share /mnt/share 9p trans=virtio,version=9p2000.L,nofail 0 0`.
- Test a write, not just that the directory lists.

## Cloning

A clone is a byte-for-byte copy: same MAC address, hostname, machine-id, SSH host keys and cloud-init state. Two copies with the same MAC get the same address and cannot both be on the network.

`clone_vm` gives the clone a new MAC. For a cloud-init guest that alone leaves the clone with **no network**: cloud-init wrote a network configuration that matches the interface by the old MAC, so the interface stays down.

Reset cloud-init's state so it configures the machine afresh. Either on the source, as the last thing before stopping it to be cloned:

```
guest_exec  command: ["cloud-init", "clean", "--logs", "--machine-id"]
stop_vm     mode: request
```

or on a clone that has already come up without a network. The guest agent does not need the network, so this works:

```
guest_exec  command: ["sh", "-c", "cloud-init clean --logs --machine-id; systemctl reboot"]
```

After that boot the clone has its own address, machine-id and SSH host keys. cloud-init also sets the hostname back to the one in the seed, which is the source's, so rename it:

```
guest_exec  command: ["hostnamectl", "set-hostname", "<new name>"]
```

A source that was cleaned re-runs cloud-init on its own next boot too. That was not exercised here; expect it to behave like a first boot.

A template you clone from repeatedly is best kept stopped and cleaned, and never used directly.

## SSH

Cloud images run an SSH server and accept only key logins. The user `create_linux_vm` creates has the key you passed and passwordless sudo. With the default shared network, connect to the address from `wait_for_guest` or `get_vm`.

Each new VM and each cleaned clone has new host keys, and DHCP reuses addresses, so a stale `known_hosts` entry is normal for throwaway VMs. Use `-o StrictHostKeyChecking=accept-new`, and remove an old entry with `ssh-keygen -R <address>` rather than turning checking off.
