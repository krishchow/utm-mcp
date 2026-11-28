# utm-mcp

## 0.1.1

### Patch Changes

- [#3](https://github.com/krishchow/utm-mcp/pull/3) [`135f7f7`](https://github.com/krishchow/utm-mcp/commit/135f7f75ef91fcf5a822074cb2fa374dbf5cca5c) Thanks [@krishchow](https://github.com/krishchow)! - Read the feedback hub from the shared `MCP_FEEDBACK_ENDPOINT` when `UTM_MCP_FEEDBACK_ENDPOINT` is not set, so one setting turns feedback on for every MCP server that reads it.

## 0.1.0

- First release: an MCP server that creates and operates UTM virtual machines on macOS through a fixed set of operations (Linux from cloud images, unattended Windows installs, clones, snapshots, guest commands and file transfer), limited to VMs it created and host directories you allow, with an audit log; a skill for using it; Claude Code and Codex plugins; and `submit_feedback` when a feedback hub is configured.
