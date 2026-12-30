# Inventory-only agent onboarding

Use this optional channel to verify an agent that an operator has installed manually.
It sends one inventory request to a preconfigured HTTPS origin. It cannot install software,
grant model access, benchmark a disk, switch repositories or change Lemonade settings.

Existing [storage bindings](storage-agent.md) continue to use their existing configuration.
Keep working legacy agents on that channel. An agent without a machine identity can still
supply legacy inventory. It cannot satisfy an enrollment check. Do not copy its binding
into the candidate file or use a candidate as a fallback for a failed binding.

## 1. Prepare the machine

Choose a stable machine identifier independently of the Lemonade URL, hostname, node ID
and storage pool. Record it in the operator inventory. Use 1–64 ASCII letters, digits,
underscores, hyphens or dots, without a leading dot. Use a distinct identifier for a clone.
The identifier is an operator assertion authenticated through the agent certificate.
It does not prove that two guests share a physical host or memory.

Install Node.js 24 and the matching release of the agent source on the machine that sees
the files. Use an unprivileged service account with read-only access to the inventory roots.
Keep configuration and keys outside the repository. Provision a server certificate with
the DNS name or IP address of the agent in its subject alternative names. Configure a
dedicated client CA that issues only the authorized console certificate. Restrict incoming
connections to the console. The agent requires client certificates.

Save a private agent file such as `/etc/grove/alpha-inventory.json`.

```json
{
  "node": "alpha",
  "machine": "machine-01",
  "scope": "container",
  "volume": "pool",
  "view": "/srv/pool",
  "shared": "/srv/pool",
  "models": [],
  "moves": false,
  "reads": false,
  "bind": "192.0.2.10",
  "port": 9443,
  "ca": "/etc/grove/console-ca.pem",
  "cert": "/etc/grove/agent.pem",
  "key": "/etc/grove/agent.key"
}
```

The example inventories a direct shared root. For a filtered view, set `view` to its
separate absolute directory. Select `host`, `container` or `unknown` according to
the memory scope. The presence of `machine` locks this agent to inventory. Nonempty
model mappings and enabled read or move grants prevent startup.

Use the native canonical absolute path visible to the service account. In particular,
expand Windows short path aliases and check both NTFS and share permissions. Do not
assume a drive letter mapped by an interactive user exists in a service session.

Check the local inventory first. It can contain private repository names. Start the
listener separately after reviewing the result and network policy.

```sh
node src/agent.ts inventory /etc/grove/alpha-inventory.json
node src/agent.ts serve /etc/grove/alpha-inventory.json
```

## 2. Provision the console

Set `LEMON_GROVE_ENROLLMENT` to the path of a separate private JSON file readable by
the console at startup. Leave it unset to provision no candidates. Mount the file
and TLS material read-only. Each entry has exactly seven fields.

```json
[
  {
    "node": "alpha",
    "url": "http://192.0.2.10:13305",
    "machine": "machine-01",
    "endpoint": "https://192.0.2.10:9443",
    "ca": "/etc/grove/agent-ca.pem",
    "cert": "/etc/grove/console.pem",
    "key": "/etc/grove/console.key"
  }
]
```

Use one entry per node. Copy the exact stored Lemonade URL, without a trailing slash.
The agent endpoint must be a canonical HTTPS origin without credentials, path, query or
fragment. Only the endpoint receives the fixed `POST /v1/storage` inventory request.
Redirects are rejected. The console reads the TLS files at startup. Restart it after
changing the candidate file or rotating credentials.

## 3. Verify before associating

As an administrator open **Settings → Machines**. Use **Register machine** on
an unassigned instance or **Add machine** to create a record first. The ID is
permanent. Use **Edit machine** to link additional instances. An instance whose
address changed must be reviewed again. Unlink it explicitly before assigning
its replacement elsewhere. Remove a record only after detaching guests and
forgetting its pairing. These actions change console metadata only.

Open **Agent** and select **Pair agent** for a configured instance. Check
the machine and manual installation, then run the checks. The review lasts at
most two minutes and belongs to the current session. Confirmation repeats the
inventory request. Changing the registry, identity, scope or volume invalidates
the review. A machine has one paired agent. Sibling instances do not inherit
the pairing. Production instances and existing static bindings cannot be paired
through this flow. Their file-based configuration stays authoritative.

Use **Check inventory** on demand. **Resources** sums available host reports in
this view once per paired bare-metal identity. Empty and guest observations
remain unknown. **Refresh** clears observations. **Activity** shows recent
registry changes. **Forget pairing** clears the association in this console
without changing files or revoking certificates. Stop trusting a candidate by
removing its entry from the private configuration and restarting the console.

Compare the server leaf certificate SHA-256 fingerprint with the value obtained
independently from the machine operator. A changed leaf requires renewed review.
The fingerprint uses the certificate DER bytes and 64 lowercase hexadecimal digits.

Protocol 1 requires the expected node and machine, a numeric three-part agent version,
explicit inventory-only permissions and a complete inventory. Reports over five minutes old
or more than 30 seconds ahead are rejected. Check clock synchronization before retrying.
A refused request can indicate a node mismatch or unreadable roots. For incomplete
inventory, verify the mounts, reported capacity and repository list. The request has a
10-second timeout and a 512,000-byte response limit.

Successful evidence includes certificate expiry and observation time in Unix milliseconds,
version, scope, volume ID and repository count. It excludes credentials, paths, URLs,
repository names and raw errors. Only valid host-scoped reports can include a RAM total.
Treat this as a report on one operator-identified machine, never as proof of physical topology.
A successful check grants no operational
rights to Models. Removing a candidate from the file and restarting the console stops
future checks through that candidate. Revoke compromised credentials separately.
