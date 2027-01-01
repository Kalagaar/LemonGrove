# Local machine service

Use this optional, separately distributed helper for one read-only protocol 2
machine agent per system. Reference targets are Debian 13 and Ubuntu 24.04 LTS
on Linux x64 with systemd. The helper checks the exact distribution ID, not
the release number. Install Node.js 24.2 or newer in 24.x with TypeScript
enabled at a stable real path of `/usr/bin/node`, `/usr/local/bin/node` or
`/opt/node24/bin/node`. A root-owned `/usr/local/bin/node` launcher may link
directly to `/opt/node24/bin/node`. No hard link is needed. The unit pins the
real executable path reported by Node. Keep the executable and all ancestors
root-owned, with no group or other write access. Use a regular executable
(mode 0755) and real directories traversable by the service account. Check
the trusted runtime path before invoking the helper as root. An existing
unit pinned to another location must still match its original executable.
Use a trusted root environment without injected Node options. The commands
below run locally as the operator with root privileges. The agent runs as an
unprivileged user. No Lemonade service or model storage is required.

## Establish trust and prepare the host

1. Authenticate `agent-service.ts` separately through a trusted operator channel
   before executing it. Keep it outside the archive in a root-controlled
   directory. Independently verify the publisher key fingerprint and install
   one RSA public key (SPKI PEM, at least 2048 bits) at
   `/etc/grove/release-public.pem`. Keep release signing keys offline. Release
   trust is independent of the two mTLS identities.
2. Reserve `lemon-grove-agent.service`, `/opt/lemon-grove-agent` and a dedicated
   locked local system account with a private group and no other memberships.
   For a new account only, run the following command after checking for
   existing names and services.

   ```sh
   useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin lemon-grove-agent
   ```

3. Prepare the [machine registration](machine-telemetry.md) and
   [separate TLS identities](agent-setup.md). Provision `/etc/grove/machine.json`
   with protocol 2, the registered machine ID, stable UUIDv4, scope and
   absolute TLS paths. Keep only the agent leaf, its key and client trust
   chain accessible to the service. Put them outside home directories and
   release directories. Keep configuration and credentials root-owned,
   readable by the private group (0750 directories, 0640 files). Keep issuer
   and console private keys inaccessible. The optional disk path must be
   visible inside the service sandbox. Preflight runs under the service
   identity on each start. The helper checks the configuration envelope
   before staging. Full TLS and sensor checks happen in agent preflight.
4. Use local filesystems with atomic rename and fsync. Keep parent directories,
   the Node executable and all managed files root-owned without group or
   other write access. Avoid symlinks, unit overrides, presets that change
   enablement and concurrent edits. Existing unmanaged services, legacy
   storage bindings and manual archives require separate operator review.
   Never reuse a port or UUID from another running agent.

## Install and update

Obtain the exact six-file release tar (0.18.0 or later) and a separate binary
RSA PKCS#1 v1.5 SHA-256 signature over the entire tar. The format-1 inner
manifest retains its unsigned label and protocol-1 compatibility marker.
Only the detached signature authenticates these bytes. Neither a digest
alone nor an unsigned five- or six-file package qualifies for managed use.
The helper checks the fixed headers, paths, metadata, hashes and padding
before writing any release files. It never imports downloaded code.

```sh
archive=lemon-grove-agent-0.18.1-linux-x64.tar
node agent-service.ts plan "$archive" "$archive.sig"
node agent-service.ts stage "$archive" "$archive.sig" --apply
node agent-service.ts status
node agent-service.ts activate --apply
node agent-service.ts status
```

Review the planned version, digest and machine. Stage verifies the inputs
again, writes a new version directory under `/opt/lemon-grove-agent` and
records the selection without changing systemd. Compare the staged version
before activation. Activation replaces the managed unit, reloads systemd,
enables it at boot and restarts it, including previously stopped services.
Plan the interruption. The service checks SHA256SUMS and runs preflight
before serving. Automatic boots rely on protected local files. The helper
revalidates signatures and extracted bytes on subsequent commands.

Use the same sequence for updates. Keep the same Node path, release key,
machine ID and agent UUID. A changed signing key requires a separate
migration. Never replace a same-version build in place. The highest
committed version is retained across rollback and removal. A prior signed
version is selectable only via the recorded one-step rollback. Rollback
consumes that slot and clears any staged selection. Return to the high
version by staging its original signed archive again.

## Control and recover

```sh
node agent-service.ts stop --apply
node agent-service.ts start --apply
node agent-service.ts disable --apply
node agent-service.ts enable --apply
node agent-service.ts rollback --apply
node agent-service.ts recover --apply
node agent-service.ts remove --apply
```

Choose one operation at a time. Enable and disable change boot policy only.
Start and stop change runtime only. Rollback enables and restarts the previous
release. Remove stops, disables and unregisters the managed unit while keeping
the account, identity, release files and journal. It does not revoke trust or
forget console history. Archive cleanup and credential retirement are separate
operator operations.

Unit replacement and systemd jobs cannot form one atomic transaction. A
durable pending record precedes each switch or removal. After an interruption,
inspect local unit state and outstanding jobs. If a killed helper left
`/opt/lemon-grove-agent/busy`, verify the recorded PID, confirm no helper or
systemd job is still running and clear only the stale lock manually. Retry
staging after interrupted extraction. Temporary directories are never used
as runnable releases. For interrupted start, stop, enable or disable, inspect
status and retry the desired command. For pending activation or rollback,
recover restores the committed unit and prior runtime and enablement,
or unregisters an incomplete first install while preserving the stage.
For pending removal it completes removal. Resolve invalid credentials,
changed unit files or damaged release evidence independently before retrying.
If the helper refuses operation, a local administrator can still stop the
unit with systemd. Never delete the journal to bypass a refusal.

Cancel an uncommitted stage with `node agent-service.ts unstage --apply`. The current service and its enablement are unchanged. Verified files stay on disk for reuse.

## Interpret status

Only a successful `status` emits the requested local evidence on stdout.
It contains schema 1, machine, agentId, distro, arch, bootId, at (epoch
milliseconds), active, enabled, version, digest, previous, staged and phase.
Versions and the committed SHA-256 digest are nullable. No paths, certificates
or logs are included. Treat errors and transitional systemd states as unknown.

After a boot policy change, systemd may briefly report that a managed unit
needs a reload or is missing from memory. With an unchanged managed unit on
disk the helper can repeat that read twice, waiting 100 ms and then 200 ms.
Each systemctl show call has a three-second timeout. The helper never repeats
a mutation. Conflicting active or enabled states, changed unit contents,
unexpected overrides and failed commands stop verification. If the discrepancy
persists, inspect the unit and outstanding jobs before requesting status again.
A failed final read can follow a successful change. Check the actual state
before issuing another control command.

| Phase | Meaning |
| --- | --- |
| absent | No managed install |
| staged | A verified candidate awaits activation, possibly alongside a running version |
| activating, rolling-back, removing | Uncommitted transition requiring operator recovery |
| installed | Committed unit, possibly stopped or disabled |
| removed | Unit retired, local identity retained |

This local snapshot does not attest to the running binary, sustained service
health or console approval. Review both mTLS identities and observed version
independently. Confirm fresh approved telemetry across two samples and repeat
after a real guest reboot with a different boot ID before claiming persistence.
Keep historical samples, trust changes and reboot evidence separate.
