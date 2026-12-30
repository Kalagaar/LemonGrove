# Optional storage agent

The console works without an agent. The agent runs with Node.js 24 on the machine that sees
the same files as Lemonade. It has no shell or file upload interface. Its only Lemonade requests
are loopback GETs for the catalog, health and downloads. No changes to the Lemonade API are required.

## Inventory first

Store a private JSON file outside the repository. This example inventories a filtered view.

```json
{
  "node": "alpha",
  "scope": "container",
  "volume": "pool",
  "view": "/srv/view",
  "shared": "/srv/pool",
  "models": []
}
```

Run `node src/agent.ts inventory /etc/grove/alpha.json` as an unprivileged user. No credentials,
volume markers or listener are needed. Set scope to host, container or unknown according to what
the process can observe. A container reading does not establish available RAM on its host.

Use absolute canonical paths. For a direct shared cache set both paths to its root. On Windows,
use native paths accessible to the service account, including UNC paths where appropriate.
Check the account's access independently. An interactive drive mapping may be unavailable.
The agent resolves repository directories under the declared roots. Paths through an unrecognized
root, broken links and missing volumes require investigation. Mount identity, permissions and
file equality cannot be inferred from free space, names or link targets. Never sum view capacities.
Inventory lists up to 1,000 repository entries and the explicitly mapped checkpoints.

## Console binding and download policy

Point the console's LEMON_GROVE_AGENTS environment variable to a private, read-only JSON file.
Restart the console to apply changes. A policy-only file needs no agent.

```json
[
  { "node": "alpha", "url": "http://192.0.2.10:13305", "repositories": ["team/chat"] },
  { "node": "bravo", "url": "http://192.0.2.11:13305", "repositories": [] }
]
```

With this file configured, each pull requires an exact saved server ID and URL and every
checkpoint must resolve to an allowed owner/repository. Unknown servers, empty lists and
unrecognized metadata block downloads. The console checks again on submission. Without the
file the existing download rules apply. Derive lists from the storage owner's inclusion policy.
Keep only one authorized writer per shared cache. With an agent, downloads require a
complete inventory of a direct shared root. A filtered or mixed view, a mapped model or
repository, or a linked destination blocks the pull. A policy-only binding cannot detect
filesystem aliases. Exclude every repository managed on any peer from the writer's list.
While a configured fleet has a watched download, other console pulls wait for verification. A download uses Lemonade's configured root.
Volume IDs coordinate jobs. They cannot select a destination or register another node's copy.

To connect an agent, add an `agent` object to the appropriate console binding.

```json
{
  "endpoint": "https://agent.example.org:9443",
  "ca": "/etc/grove/server-ca.pem",
  "cert": "/etc/grove/client.pem",
  "key": "/etc/grove/client.key"
}
```

On the node add `ca`, `cert`, `key` to the inventory file for the dedicated client CA, server
certificate and private key. Use a private client CA issuing only the authorized console identity.
Any valid client certificate it issues grants access to enabled agent actions. Restrict network
access to the console. Set `bind` to the management interface address and `port` if needed.
Defaults are loopback and 9443. Set `lemonadePort` if different from 13305 and supply
LEMONADE_API_KEY in the agent environment when required. Keep secrets outside backups and Git.
Start with `node src/agent.ts serve /etc/grove/alpha.json`. Inspect **Models → Storage**.

## Measurement

Add one entry per approved repository to the agent's models array. Replace the illustrative
revision and SHA-256 with independently trusted values. Use the exact installed model ID.

```json
{
  "model": "chat",
  "repo": "models--team--chat",
  "file": "snapshots/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/chat.gguf",
  "sha256": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
}
```

- **Distribution → Test reads** requires agent `reads: true`, server commands, confirmation,
  an idle non-production node with no loaded models and an installed single main checkpoint.
  Wait one minute between runs. Sequential throughput covers up to 64 MiB. Random p95 uses
  128 repeatable reads of up to 64 KiB each. OS caches can dominate both measurements.
- **Benchmark** checks the resolved location of mapped files before and after the existing
  chat test. Linux host scope records aggregate disk reads, received network bytes and major
  page faults. Container scope reports only network namespace RX. Host-mounted network
  filesystems may bypass those interfaces. Unknown scope suppresses all three. Missing or
  decreasing counters give unknown deltas. None measures per-model or per-share traffic. The configured digest identifies a cohort. Samples do not hash the file.
- Compare at least three matching inference runs per location and execution profile.
  Measure streaming and layered MoE separately. Keep cache conditions comparable. Read tests
  and verification warm the cache. Neither test measures a cold model load or evicts caches.
  See [comparison rules](model-placement.md).

## Reversible repository switch

Leave `moves` off until the following prerequisites have been checked on a disposable copy.
Use the same account as Lemonade for private local files. Grant read-only access to the shared
tree and exclusive write access to the local view. Use trusted trees and separate, non-nested
mounts. Create a regular .lemon-grove-volume file at each root containing the node ID in the
view and the volume ID on the share. The view must already contain an absolute directory link
to the approved shared repository. Direct shares and unrelated local folders cannot switch.
Known network filesystem types and UNC paths are rejected for local staging. Verify the
underlying devices and mapped drives independently. A resolved directory cannot establish
the physical medium or the mount options. Check directory link, hard link and rename support
on the target filesystem, especially Windows. Do not rely on exclusion filters to hide an
existing local directory. Review every model alias before switching a whole repository.

1. Stop other writers, view refresh tasks, downloads and external model loads for the entire
   operation. The console lock covers this process only. No distributed filesystem lock exists.
   Use one agent per view. Do not mix legacy placement routes and agent switches on one node.
2. Enable `moves: true` on the agent and placement on the server. Production servers, required
   models, configured synthetic checks and loaded models block the switch. Confirm that
   Lemonade reports the exact view path and no other application depends on the repository.
3. Review the entire repository size in **Distribution**. The first promotion stages a local
   copy, checks every file against the source and checks the mapped GGUF against SHA-256.
   Partial files, reserved Windows names, case collisions and escaping links block copying.
   Verification binds each digest to device, inode, link count, size and high-resolution
   timestamps. The agent checks the trees again across approval and after activation.
   Local hard links preserve shared blob contents within this copy. The original NAS tree stays
   untouched. Local files are private. Keep copies immutable and avoid pulls into this view.
4. The agent waits up to 60 seconds for the console's second authorization after verification.
   The console rechecks permissions and workload. The agent checks local health and storage
   again. Two renames exchange the directory and link, leaving a brief gap. Verify the actual
   path and visibility before resuming other clients. Switching back retains the local copy
   under .grove-&lt;repository&gt;/local for future reuse. This does not reclaim disk space.

A changed tree blocks reuse or rollback. On failure, lost connectivity or interruption, inspect
the live entry, .grove-&lt;repository&gt;/link, local copy and .grove-stage-* directories before
retrying. The two renames are not a crash-atomic transaction. If the live entry is missing,
restore the verified original link or directory while all clients are stopped. Never overwrite
a newly created entry. An error after the first rename attempt preserves recovery artifacts
and reports an unknown outcome, even if a compensating rename appeared to succeed. Neither
timestamps nor path checks can exclude an external writer racing the final rename. File IDs
and timestamp precision depend on the filesystem. Use private staging and quiescent sources.

### Unconfirmed switches

Before sending commit, the console saves pendingStorageSwitch in its existing SQLite setting
table. While pending it blocks pulls and both kinds of placement writes across all servers.
On restart it polls the same job on the original endpoint. It never resends commit. Only a
confirmed terminal result removes the block. The agent retains one job in memory. Restarting
it can lose that evidence.

If the job remains unknown, stop the console, the agent and other writers. Preserve the audit,
a database backup and both trees. Verify the live directory or link, the parked entry, the
independent checkpoint digest and the registered view path. Resolve any partial switch before
restarting clients. If job evidence is permanently lost, an authorized database operator must
record the verified outcome and clear only the matching pendingStorageSwitch setting with
the console offline. Restart with writes disabled and inspect inventory before re-enabling
them. No browser override is available.
