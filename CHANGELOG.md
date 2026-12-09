# utm-mcp

## 0.2.0

### Minor Changes

- [#6](https://github.com/krishchow/utm-mcp/pull/6) [`ba643ec`](https://github.com/krishchow/utm-mcp/commit/ba643ec8de73102406266aa3dec0cbf9b85a2ee1) Thanks [@krishchow](https://github.com/krishchow)! - Add macOS guests: `create_macos_vm` installs macOS on Apple's Virtualization framework from an IPSW (or the latest one UTM downloads), `wait_for_macos_install` follows it, the first `start_vm` sets up the account with Remote Login, and `wait_for_guest`, `guest_exec` and file transfer reach the guest over SSH with a key the server authorises.

## 0.1.1

### Patch Changes

- [#3](https://github.com/krishchow/utm-mcp/pull/3) [`135f7f7`](https://github.com/krishchow/utm-mcp/commit/135f7f75ef91fcf5a822074cb2fa374dbf5cca5c) Thanks [@krishchow](https://github.com/krishchow)! - Read the feedback hub from the shared `MCP_FEEDBACK_ENDPOINT` when `UTM_MCP_FEEDBACK_ENDPOINT` is not set, so one setting turns feedback on for every MCP server that reads it.

## 0.1.0

- First release: an MCP server that creates and operates UTM virtual machines on macOS through a fixed set of operations (Linux from cloud images, unattended Windows installs, clones, snapshots, guest commands and file transfer), limited to VMs it created and host directories you allow, with an audit log; a skill for using it; Claude Code and Codex plugins; and `submit_feedback` when a feedback hub is configured.
