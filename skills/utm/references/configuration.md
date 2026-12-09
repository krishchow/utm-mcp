# Creating and configuring VMs with AppleScript

The MCP server's `create_*`, `configure_vm`, `clone_vm` and `set_shared_folder` tools cover the common cases. This is what they do underneath, and how to do what they do not expose (extra drives, network modes, port forwards), for a person or for a session without the server.

`utmctl` cannot create a VM or change its hardware. AppleScript can. Run it with `osascript`, and pass values as arguments rather than pasting them into the script text, so a name or path with a quote in it cannot break or change the script:

```bash
osascript - "my-vm" 4096 <<'EOF'
on run argv
  set {vmName, memoryMib} to argv
  tell application "UTM"
    set vm to virtual machine named vmName
    set cfg to configuration of vm
    set memory of cfg to (memoryMib as integer)
    update configuration of vm with cfg
  end tell
end run
EOF
```

Checked on UTM 5.0.9, QEMU backend, unless marked otherwise. The authoritative list of properties is `sdef /Applications/UTM.app`.

## The pattern

1. The VM must be **stopped** to change its configuration.
2. Read the whole configuration into a variable: `set cfg to configuration of vm`.
3. Change properties of `cfg`.
4. Write it back: `update configuration of vm with cfg`.

Read nested values through the variable. `drives of cfg` works; `drives of configuration of vm` in one expression fails with error -1700.

## Create

```applescript
tell application "UTM"
  set vm to make new virtual machine with properties {backend:qemu, configuration:{name:"my-vm", architecture:"aarch64", memory:2048, cpu cores:2, drives:{{guest size:16384}}}}
  return id of vm
end tell
```

- Sizes are in MiB.
- `architecture` is QEMU's name: `aarch64` on Apple silicon runs at native speed with the hypervisor. Another architecture (`x86_64`) is emulated and much slower.
- What you do not specify gets these defaults: shared network with a random MAC, one serial port on a pseudo-terminal, UEFI on, hypervisor on, **no display** and no sound. That is a headless machine, which suits a guest you reach by agent or SSH. Add an entry to `displays` if you need a screen.
- `make` returns as soon as the VM exists. It is `stopped`.

## Drives

Each entry in `drives` is one of:

| Entry | Result |
|---|---|
| `{guest size:16384}` | A new empty disk of that size, stored in the VM. |
| `{source:(POSIX file "/path/disk.qcow2")}` | A disk made from an existing image. The image is **copied into the VM**; the original is not used again. |
| `{removable:true, source:(POSIX file "/path/install.iso")}` | A removable drive (attached as USB) with that image in it. The file is **referenced in place**, not copied, so it must stay where it is. |
| `{source:…, interface:VirtIO}` | The same with an explicit interface: `VirtIO`, `NVMe`, `SCSI`, `IDE`, `USB` and others. |

Things that are not obvious:

- **`drives` is the complete list.** When you update a configuration, any existing drive you leave out is removed and its image file is deleted. To keep a drive, include it by id: `{id:"…"}`.
- A `guest size` given together with a `source` at creation is ignored. Create first, then resize.
- A removable drive cannot use the `VirtIO` interface; the VM will refuse to start with `Device … is not removable`.

Grow a disk (the VM must be stopped; shrinking was not tried):

```applescript
tell application "UTM"
  set vm to virtual machine named "my-vm"
  set cfg to configuration of vm
  set ds to drives of cfg
  -- keep every drive: list them all, changing only the one being resized
  set drives of cfg to {{id:(id of item 1 of ds), guest size:32768}, {id:(id of item 2 of ds)}}
  update configuration of vm with cfg
end tell
```

The guest still has to grow its partition and filesystem. Cloud-init images do that on the next boot by themselves.

## Memory and CPUs

```applescript
set memory of cfg to 4096      -- MiB
set cpu cores of cfg to 4      -- 0 means the host's default
```

## Network

A new VM has one interface in `shared` mode: the guest gets a DHCP address on a private network and the host can reach it directly at that address. Nothing else is needed for SSH from the host.

Change the MAC address (needed after a clone, which copies it):

```applescript
set nic to item 1 of network interfaces of cfg
set address of nic to "52:54:00:12:34:56"
set network interfaces of cfg to {nic}
update configuration of vm with cfg
```

Setting the address to an empty string does not generate a new one; it leaves the old one in place. Supply a value.

The other modes are `emulated`, `host` and `bridged`. In `emulated` mode the guest is not reachable from the host by address, and you reach it through entries in the interface's `port forwards`, each `{protocol:TCP, host address:"127.0.0.1", host port:2222, guest address:"", guest port:22}`. Port forwards were not exercised here.

## Shared folder

Two settings, both made while the VM is stopped: how the folder is presented, and which folder it is.

```bash
osascript - "my-vm" "/Users/me/vm-exchange" <<'EOF'
on run argv
  set {vmName, sharePath} to argv
  tell application "UTM"
    set vm to virtual machine named vmName
    set cfg to configuration of vm
    set directory share mode of cfg to VirtFS
    update configuration of vm with cfg
    update registry of vm with {{POSIX file sharePath}}
  end tell
end run
EOF
```

- `VirtFS` is for Linux guests, which mount it as a 9p filesystem with the tag `share`. `WebDAV` is the mode for Windows guests, and is what a new VM is set to; it needs the SPICE guest tools in the guest. Only `VirtFS` with Linux was exercised here.
- The directory must exist. Files the guest creates there are owned on the host by the user running UTM.
- The guest-side mount is in [linux-guests.md](linux-guests.md).

## Other things in the dictionary

Not exercised here; check `sdef /Applications/UTM.app` before using them.

- `export vm to file` and `import new virtual machine from file` move a VM as a `.utm` package.
- `install guest tools vm` puts the Windows guest tools ISO in the VM's empty removable drive.
- The Apple backend (`backend:apple`) has its own configuration record, with `directory shares` in place of the share mode and registry. Creating and installing macOS guests on it (`os:macOS`, `install`, `query install`, and `utmctl start --provision-…`) is covered in [macos-guests.md](macos-guests.md). Guest commands and file transfer go through the QEMU guest agent, so the server uses SSH for Apple VMs.
