---
"utm-mcp": minor
---

Add macOS guests: `create_macos_vm` installs macOS on Apple's Virtualization framework from an IPSW (or the latest one UTM downloads), `wait_for_macos_install` follows it, the first `start_vm` sets up the account with Remote Login, and `wait_for_guest`, `guest_exec` and file transfer reach the guest over SSH with a key the server authorises.
