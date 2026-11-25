# utmctl, directly

What the MCP server's tools run underneath, for when the server is not connected. Checked on UTM 5.0.9; run `utmctl <subcommand> --help` before relying on a flag elsewhere.

```bash
UTMCTL=/Applications/UTM.app/Contents/MacOS/utmctl   # not on PATH
```

- It talks to the UTM app and starts it if needed. `--hide` keeps the main window from appearing.
- It prints `Error from event: … (OSStatus error -10004.)` on stderr during successful calls. Ignore that line and trust the exit code.
- The first call from a new terminal can raise a macOS prompt asking to let it control UTM.
- A VM is named by UUID or exact name.

| Task | Command |
|---|---|
| List VMs | `$UTMCTL list` |
| Status | `$UTMCTL status <vm>` |
| Start or resume | `$UTMCTL start <vm> --hide` |
| Start without saving disk changes | `$UTMCTL start <vm> --hide --disposable` |
| Ask the guest to shut down | `$UTMCTL stop <vm> --request` |
| Power off / kill the process | `$UTMCTL stop <vm> --force` / `--kill` |
| Pause in memory | `$UTMCTL suspend <vm>` |
| Clone a stopped VM | `$UTMCTL clone <vm> --name <new>` |
| Delete, with no confirmation | `$UTMCTL delete <vm>` |

`start` and `stop --request` return before the guest has finished booting or shutting down. Poll `status`, and poll `ip-address` until it succeeds to know the guest agent is up.

## Inside the guest

```bash
$UTMCTL exec <vm> --cmd uname -a                       # exit code, stdout and stderr come back
$UTMCTL exec <vm> --cmd sh -c 'cd /srv && ls | wc -l'  # --cmd takes a program and arguments
$UTMCTL exec <vm> --env NAME=value --cmd printenv NAME
echo data | $UTMCTL exec <vm> --input --cmd tee /tmp/in.txt
$UTMCTL file push <vm> /tmp/remote.bin < local.bin
$UTMCTL file pull <vm> /var/log/syslog > syslog.txt
$UTMCTL ip-address <vm>
```

`--cmd` must come last; everything after it is the command.

## Snapshots

```bash
$UTMCTL snapshot create  <vm> --name before-upgrade
$UTMCTL snapshot list    <vm> --json
$UTMCTL snapshot restore <vm> --snapshot before-upgrade
$UTMCTL snapshot delete  <vm> --snapshot before-upgrade
```

On the Apple Virtualization backend, UTM's documentation says snapshots need macOS 27 and a stopped or suspended VM. Not checked here.
