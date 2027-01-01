# Monitor a machine before installing Lemonade

For Windows 11 x64 use the [separate signed Windows agent](windows-agent.md). The installation steps below apply to Linux.

For permanent installations use the [local systemd workflow](agent-service.md) on Debian or Ubuntu x64. Keep existing manual installations separate. A local status import never starts polling or approves a change.

An administrator can pair a manually installed machine agent with an empty fleet.
Neither a storage root nor a Lemonade instance is required. This channel cannot install
software, browse files, manage models or execute jobs. An existing static binding or
[protocol 1 inventory agent](agent-onboarding.md) continues to work independently.
No automatic upgrade, protocol fallback or conversion takes place.

## Provision a dedicated identity

1. Register a Linux machine with a stable machine ID and its correct type. A parent
   host is optional. Leave the instance list empty until Lemonade is available.
2. Obtain and [verify the agent archive](agent-package.md) for Linux x64 and
   Node.js 24.2 or newer in the 24 series. Extract into a fresh administrator-owned
   directory. Use an unprivileged account and keep all credentials outside the package.
3. Generate one lowercase UUIDv4 per installation, for example with
   `node -p "require('node:crypto').randomUUID()"`. Persist it through upgrades.
   Clones need their own machine ID, UUID, key and certificate. The UUID is a label.
   The authenticated TLS peer and independent fingerprint check establish trust.
   They cannot attest the physical machine or detect a bit-for-bit clone.
4. Open **Configure agent**, set the endpoint and choose **Guided**, **Enterprise PKI** or
   **Already provisioned**. Use **Preview files** for the [local setup steps](agent-setup.md)
   and separate JSON downloads. The enrollment download contains one array entry.
   Merge it into the existing file without replacing other entries. A saved draft
   is page-local and omits the unregistered UUID. Keep your configuration files
   to resume after a restart. The examples below use previously provisioned paths.
   Issue separate server and client certificates with dedicated trust. The server
   certificate SAN must match the configured endpoint. Restrict the listener to the
   console by firewall and restrict client issuance to the console. Use the actual
   interface address on the machine. The listener defaults to loopback on port 9443.

Example private agent configuration with illustrative values only

```json
{
  "protocol": 2,
  "machine": "guest-01",
  "agentId": "1c810765-85d5-45a8-8462-d1dced91b45a",
  "scope": "vm",
  "bind": "192.0.2.10",
  "port": 9443,
  "ca": "/etc/grove/console-ca.pem",
  "cert": "/etc/grove/agent.pem",
  "key": "/etc/grove/agent.key"
}
```

## Local preflight

From the verified **extracted package** run the following command as the service
account. In a source checkout use `src/agent-inventory.ts`. Keep the configuration
and PEM files on local storage.

```sh
node src/agent.ts preflight /etc/grove/machine.json
```

This protocol 2 command prints a JSON report with `checkedAt` in epoch milliseconds
and a list of `checks`. Each check gives an ID, state, observation, expectation and
remediation. A failure exits with status 1. Warnings and skipped checks alone exit
with status 0. A runtime unable to load TypeScript may fail before producing JSON.
Review the report locally. Never paste configuration, credentials or inventory into
the console. The report cannot approve an agent.

The command checks Linux x64, Node 24.2+ in 24.x, configuration shape, local PEM
material, key pairing, certificate dates, server SAN presence and client CA roles.
It does not start a listener, perform DNS lookup or contact another service. It
cannot establish endpoint reachability, verify the remote trust chain or prove
the declared namespace. It samples local counters twice about one second apart.
The disk check uses block counters only and deliberately avoids `diskPath`, which
could refer to a remote filesystem. Unconfigured optional devices and interfaces
are marked **Optional**. A selected accelerator without a reading produces a
warning on a host or VM. Container scope excludes host accelerator and block
device counters. Unknown scope suppresses all readings.

After resolving blocking issues, start the listener separately.

```sh
node src/agent.ts serve /etc/grove/machine.json
```

## Console diagnostics and approval

Do not add node, model, inventory root or operational permission fields.
On the console add an entry to the private JSON array named by
`LEMON_GROVE_ENROLLMENT`. Preserve existing entries. Use a unique HTTPS origin,
without a path, credentials or query. Restart the console to load the file and TLS material.

```json
[
  {
    "machine": "guest-01",
    "agentId": "1c810765-85d5-45a8-8462-d1dced91b45a",
    "endpoint": "https://192.0.2.10:9443",
    "ca": "/etc/grove/agent-ca.pem",
    "cert": "/etc/grove/console.pem",
    "key": "/etc/grove/console.key"
  }
]
```

The administrator can check whether an enrollment exists and compare its UUID
with existing pairs without contacting an agent. The console rejects duplicate UUIDs
in the configuration file at startup. Resolve conflicts before restarting.

Run diagnostics explicitly to make one read-only request to the configured endpoint.
An unavailable stage stays unchecked. A failed stage includes a recovery action.
A disconnected service may prevent a more specific TLS or protocol diagnosis.
Suspension, recorded revocation, protected instances and static bindings prevent
this request. A successful response for an unpaired machine still requires review.
When all rate counters are empty, **Waiting for a second sample** indicates
that the console has no recent comparable observation. Run diagnostics again
after two seconds and within 90 seconds. Missing CPU or network rates after
that interval between samples require review. Zero is a valid measurement.
The console uses the last recorded agent timestamp or a temporary in-memory
diagnostic baseline. The first reading after a long gap can require another
sample. No automatic retry occurs.

Protocol 2 reports readings without sensor selections. A missing remote GPU or
NPU reading is informational. It cannot establish whether a device is present,
selected or working. Run local preflight with the intended service configuration
to distinguish an unconfigured accelerator from a missing reading.

Diagnostics issue no approval, write no sample or audit entry, and do not start a
polling job. For an approved agent they leave the existing schedule and trust intact.
Like other telemetry requests, a check may advance the agent's in-memory rate baseline.

Verify from the machine registry. Compare the ID, UUID, scope, version and SHA-256
leaf fingerprints of **both** the agent and the console through independent channels.
Enter each as 64 hex digits or colon-separated bytes. Confirm read-only access
only after reviewing the evidence. Confirmation performs another mTLS check.
A verification alone never starts polling. Each request sends only the machine ID
and the telemetry action to the fixed agent route. The client rejects stale reports
(over 90 seconds), clocks over 30 seconds ahead, unexpected fields and grants.
A protected instance or static binding blocks this pairing. Link an eligible instance
later without replacing the identity or resetting its history.

## Interpret measurements

Set the operator-declared scope to `host` for bare metal, `vm` for guests or
`container` for LXC and containers. Select `unknown` to suppress all counters.
The console checks the registered kind. Verify the actual namespace yourself.
Never sum host and guest memory. A VM total describes its allocation.

| Metric | Source and limitations |
| --- | --- |
| CPU and RAM | Linux CPU tick deltas and MemTotal minus MemAvailable. Containers use the visible cgroup v2 root, finite CPU quota and memory limit. Check that the cgroup root belongs to this guest. |
| GPU and NPU | Optional `gpu` such as `card0` for DRM busy percent and VRAM. Optional `npu` such as `accel0` requires a driver exposing `device/npu_busy_percent`. Other drivers return unknown. Device counters are suppressed in containers. |
| Disk capacity | Optional canonical directory `diskPath`. Filesystem blocks minus free blocks, including reserved capacity in the total. Check mount presence independently. A missing mount can expose its underlying filesystem. |
| Disk throughput | Optional `device` such as `vda`. Block sector deltas on that device only. Unavailable in containers. This selection is independent of diskPath. |
| Network | Optional `interface` such as `eth0`. One interface in the visible network namespace. Omit in a shared host namespace. |

Rates use bytes per second. The first reading, resets and long intervals can leave
gaps. Missing values are null. No sensor is inferred from Lemonade or a parent.
Storage evidence remains separate. Only a fresh matching file-share pool label can
be reported from inventory. Protocol, mount, directory and iSCSI or FC LUN identity
remain unverified. These metrics cannot grant access or establish physical capacity.

## Recover and retire

The console checks approved pairs independently of Lemonade roughly every 30 seconds
with up to eight checks in flight. Offline agents and changed pins produce gaps.
History uses the existing SQLite settings table with up to 120 observations per UTC
hour and 2,880 visible samples in the last 24 hours. Manual checks share that limit.
Older slots are overwritten on reuse. A suspended agent retains its history on disk.
Administrator-only history includes console receipt and agent observation times.

Check clock, configuration, client trust and server SAN after a failed check.
Use [rotation and version review](agent-package.md) for changed pins. Correct an
incorrect scope or UUID externally. For an actual replacement forget the pairing and
verify the new identity from scratch. Suspension stops checks. Forgetting clears
the local sample slots. Neither action revokes a certificate or stops the service.
Disable access externally when retiring an agent. Backups can contain old pins,
history and approvals. A restore through the console backup tool suspends machine
telemetry and retains its history. Review each identity and its CA revocation status
before choosing **Verify & resume** in Machines → Manage → Agent. Before starting a restored console isolate outbound access
or omit the enrollment file until you have reconciled trust and revocations.

## Certificate review

Machines → Certificates lists standalone pairs only. Dates refer to approved
leaves. Trust details show the last observed agent expiry and loaded client
identity separately. Review the earliest console CA expiry and check the agent
trust store locally. Alerts count machines requiring attention or renewal
within 14 days.

Use the [local renewal procedure](agent-setup.md) for one side at a time.
Review checks the configured endpoint again. Only the selected change may
be approved, with a matching independent fingerprint and fresh evidence.
After replacing an expired approved identity, use Verify & resume to restart
collection. If another pin changed, complete that separate review as well.
Cancelling does not roll back external files. Keep the previous configuration
until the replacement has been verified.