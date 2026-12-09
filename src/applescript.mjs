// The complete set of AppleScripts the broker can run. Each takes its values through `argv`.
// Results come back as lines of tab-separated fields or key=value pairs, parsed in utm.mjs.

/** Written into a VM's notes when the broker creates it; this is what makes a VM the broker's own. */
export const MANAGED_MARKER = "utm-mcp:managed";

const LOOKUP = `
on lookup(vmRef)
  tell application "UTM"
    -- A reference is not checked until it is used, so touch it to find out whether it exists.
    try
      set vm to virtual machine id vmRef
      get name of vm
      return vm
    end try
    set vm to virtual machine named vmRef
    get name of vm
    return vm
  end tell
end lookup
`;

const ROW = `
on row(vm)
  tell application "UTM"
    set managed to "0"
    try
      set cfg to configuration of vm
      if (notes of cfg) contains "${MANAGED_MARKER}" then set managed to "1"
    end try
    return (id of vm) & tab & (status of vm as text) & tab & (backend of vm as text) & tab & managed & tab & (name of vm)
  end tell
end row
`;

export const LIST = `${ROW}
on run argv
  set out to {}
  tell application "UTM"
    repeat with vm in virtual machines
      set end of out to my row(vm)
    end repeat
  end tell
  set AppleScript's text item delimiters to linefeed
  return out as text
end run
`;

export const RESOLVE = `${LOOKUP}${ROW}
on run argv
  return my row(my lookup(item 1 of argv))
end run
`;

export const DESCRIBE = `${LOOKUP}
on run argv
  set vm to my lookup(item 1 of argv)
  set out to {}
  tell application "UTM"
    set cfg to configuration of vm
    set end of out to "memory_mib=" & (memory of cfg)
    set end of out to "cpus=" & (cpu cores of cfg)
    try
      set end of out to "architecture=" & (architecture of cfg)
      set end of out to "share_mode=" & (directory share mode of cfg as text)
      set shown to displays of cfg
      set end of out to "displays=" & (count of shown)
    end try
    repeat with d in drives of cfg
      set src to ""
      try
        set src to POSIX path of (source of d)
      end try
      set iface to ""
      try
        set iface to (interface of d as text)
      end try
      set end of out to "drive=" & (id of d) & tab & (removable of d) & tab & iface & tab & (host size of d) & tab & src
    end repeat
    repeat with n in network interfaces of cfg
      set end of out to "network=" & (mode of n as text) & tab & (address of n)
    end repeat
    try
      set shareList to registry of vm
      repeat with i from 1 to (count of shareList)
        set end of out to "shared_folder=" & (POSIX path of (item i of shareList))
      end repeat
    end try
  end tell
  set AppleScript's text item delimiters to linefeed
  return out as text
end run
`;

// The cloud-init seed goes on a fixed VirtIO drive: removable drives are USB, which cut-down cloud
// kernels cannot read. A size given together with a source is ignored at creation, so the disk is
// grown in a second step, listing both drives because the list is the complete set.
export const CREATE_LINUX = `
on run argv
  set {vmName, imagePath, seedPath, memoryMib, cpuCount, diskMib, vmNotes} to argv
  tell application "UTM"
    set vm to make new virtual machine with properties {backend:qemu, configuration:{name:vmName, notes:vmNotes, architecture:"aarch64", memory:(memoryMib as integer), cpu cores:(cpuCount as integer), drives:{{source:(POSIX file imagePath)}, {source:(POSIX file seedPath), interface:VirtIO}}}}
    set cfg to configuration of vm
    set ds to drives of cfg
    set drives of cfg to {{id:(id of item 1 of ds), guest size:(diskMib as integer)}, {id:(id of item 2 of ds)}}
    update configuration of vm with cfg
    return id of vm
  end tell
end run
`;

// Windows 11 on ARM: UEFI with TPM 2.0, a local-time clock, an NVMe system disk, and a display for
// the installer. The installer ISO is first so the firmware offers to boot it.
export const CREATE_WINDOWS = `
on run argv
  set {vmName, isoPath, supportPath, memoryMib, cpuCount, diskMib, vmNotes} to argv
  tell application "UTM"
    set vm to make new virtual machine with properties {backend:qemu, configuration:{name:vmName, notes:vmNotes, architecture:"aarch64", memory:(memoryMib as integer), cpu cores:(cpuCount as integer), uefi:true, tpm:true, rtc local time:true, drives:{{removable:true, source:(POSIX file isoPath)}, {guest size:(diskMib as integer), interface:NVMe}, {removable:true, source:(POSIX file supportPath)}}, displays:{{hardware:"virtio-ramfb"}}}}
    return id of vm
  end tell
end run
`;

// macOS on the Apple backend. Without an IPSW, install downloads the latest one this Mac supports.
export const CREATE_MACOS = `
on run argv
  set {vmName, ipswPath, memoryMib, cpuCount, diskMib, vmNotes} to argv
  -- Made outside the tell block: inside it, UTM is asked to resolve the file and fails.
  if ipswPath is not "" then set ipswFile to POSIX file ipswPath
  tell application "UTM"
    set cfg to {name:vmName, notes:vmNotes, os:macOS, memory:(memoryMib as integer), cpu cores:(cpuCount as integer), drives:{{guest size:(diskMib as integer)}}}
    if ipswPath is not "" then set cfg to cfg & {macRecoveryIpsw:ipswFile}
    set vm to make new virtual machine with properties {backend:apple, configuration:cfg}
    return id of vm
  end tell
end run
`;

export const INSTALL_MACOS = `${LOOKUP}
on run argv
  set vm to my lookup(item 1 of argv)
  tell application "UTM" to install vm
end run
`;

// "installing<tab>progress", or an error when the installation failed or none was started.
export const INSTALL_PROGRESS = `${LOOKUP}
on run argv
  set vm to my lookup(item 1 of argv)
  tell application "UTM"
    set p to query install vm
    return (installing of p as text) & tab & (progress of p as text)
  end tell
end run
`;

export const GET_NOTES = `${LOOKUP}
on run argv
  set vm to my lookup(item 1 of argv)
  tell application "UTM"
    set cfg to configuration of vm
    return notes of cfg
  end tell
end run
`;

export const SET_MAC = `${LOOKUP}
on run argv
  set vm to my lookup(item 1 of argv)
  tell application "UTM"
    set cfg to configuration of vm
    set nics to network interfaces of cfg
    if (count of nics) > 0 then
      set nic to item 1 of nics
      set address of nic to (item 2 of argv)
      set network interfaces of cfg to {nic} & rest of nics
      update configuration of vm with cfg
    end if
  end tell
end run
`;

// memoryMib, cpuCount and diskMib are "" to leave a setting alone. diskMib applies to the first
// fixed drive. dropRemovable is "1" to remove every removable drive.
export const CONFIGURE = `${LOOKUP}
on run argv
  set {vmRef, memoryMib, cpuCount, diskMib, dropRemovable} to argv
  set vm to my lookup(vmRef)
  tell application "UTM"
    set cfg to configuration of vm
    if memoryMib is not "" then set memory of cfg to (memoryMib as integer)
    if cpuCount is not "" then set cpu cores of cfg to (cpuCount as integer)
    if diskMib is not "" or dropRemovable is "1" then
      set kept to {}
      set resized to false
      repeat with d in drives of cfg
        if (removable of d) then
          if dropRemovable is not "1" then set end of kept to {id:(id of d)}
        else if diskMib is not "" and not resized then
          set end of kept to {id:(id of d), guest size:(diskMib as integer)}
          set resized to true
        else
          set end of kept to {id:(id of d)}
        end if
      end repeat
      set drives of cfg to kept
    end if
    update configuration of vm with cfg
  end tell
end run
`;

export const SET_SHARE = `${LOOKUP}
on run argv
  set {vmRef, shareMode, sharePath} to argv
  set vm to my lookup(vmRef)
  tell application "UTM"
    set cfg to configuration of vm
    if shareMode is "VirtFS" then
      set directory share mode of cfg to VirtFS
    else
      set directory share mode of cfg to WebDAV
    end if
    update configuration of vm with cfg
    update registry of vm with {{POSIX file sharePath}}
  end tell
end run
`;

export const CAPTURE = `${LOOKUP}
on run argv
  set vm to my lookup(item 1 of argv)
  tell application "UTM" to capture screen vm to (POSIX file (item 2 of argv))
end run
`;

// argv: vm, text, then any of shift / control / option / command.
export const KEYSTROKE = `${LOOKUP}
on run argv
  set vm to my lookup(item 1 of argv)
  tell application "UTM"
    set mods to {}
    repeat with m in (rest of rest of argv)
      set m to m as text
      if m is "shift" then set end of mods to shift
      if m is "control" then set end of mods to control
      if m is "option" then set end of mods to option
      if m is "command" then set end of mods to command
    end repeat
    if (count of mods) > 0 then
      input keystroke vm text (item 2 of argv) with modifiers mods
    else
      input keystroke vm text (item 2 of argv)
    end if
  end tell
end run
`;

// argv: vm, then PC AT set 1 scan codes as decimal integers.
export const SCAN_CODES = `${LOOKUP}
on run argv
  set vm to my lookup(item 1 of argv)
  set codeList to {}
  repeat with c in (rest of argv)
    set end of codeList to (c as integer)
  end repeat
  tell application "UTM" to input scan code vm codes codeList
end run
`;

export const CLICK = `${LOOKUP}
on run argv
  set vm to my lookup(item 1 of argv)
  set x to (item 2 of argv) as integer
  set y to (item 3 of argv) as integer
  tell application "UTM"
    if (item 4 of argv) is "right" then
      input mouse click vm at {x, y} with mouse button right
    else
      input mouse click vm at {x, y}
    end if
  end tell
end run
`;

export const UTM_VERSION = `
on run argv
  tell application "UTM" to return UTM version
end run
`;
