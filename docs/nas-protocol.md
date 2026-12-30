# NAS inventory protocol 1

The companion runs separately from Lemonade and the machine agent. It has no node binding, ZFS management access, shell, model transfer, benchmark or write interface. The only request is an authenticated HTTPS GET to `/v1/inventory` with no query or body. Concurrent requests share an in-progress scan. There is no background job.

## TrueNAS container

Use a non-root Linux x64 or arm64 container with Node 24.2+ in the 24 series, the release package.json and src/nas-companion.ts in their original relative layout. Use a read-only container filesystem, ordinary procfs, no privileged capabilities, and a dedicated account with only directory listing and traversal rights on the selected datasets. Do not mount the host root, Docker socket or management credentials.

Mount each selected Hugging Face hub as a **separate read-only mount** at `/inventory/<rootId>`. Mount configuration and TLS files read-only under `/config` and `/tls`. Use regular files and keep the private key readable only by the service account. Example /config/nas.json follows.

```json
{
  "applianceId": "nas-01",
  "bind": "0.0.0.0",
  "port": 9444,
  "ca": "/tls/console-ca.pem",
  "cert": "/tls/nas.pem",
  "key": "/tls/nas.key",
  "roots": [
    {
      "rootId": "hub",
      "poolId": "pool-a",
      "datasetId": "dataset-a",
      "protocols": ["NFS", "SMB"],
      "path": "/inventory/hub"
    }
  ]
}
```

Only bind and port are optional. Defaults appear above. Bind accepts a literal IP address and port accepts 1024 through 65535. IDs and TLS/config basenames use 1–64 ASCII letters, digits, dots, underscores or dashes, starting with a letter or digit. Specify 1–16 distinct roots. Each dataset ID maps to one pool ID per appliance. Use stable opaque labels, never paths or credentials.

Run `node src/nas-companion.ts inventory /config/nas.json` inside the container for a local JSON diagnostic. Inspect each root even when the command succeeds. Run `node src/nas-companion.ts serve /config/nas.json` for HTTPS. Restrict ingress to the console. Use a dedicated client CA that issues only to the console. The service accepts any valid client chain trusted by that CA. Use separate server trust and a server certificate covering the configured endpoint. Replace credentials externally and restart both processes to reload trust.

## Console

Pass parsed startup JSON to `nasProviders` from src/nas-client.ts. An unset configuration yields no providers. File paths below are local to the console.

```json
[
  {
    "applianceId": "nas-01",
    "endpoint": "https://nas.example.org:9444",
    "ca": "/tls/nas-ca.pem",
    "cert": "/tls/console.pem",
    "key": "/tls/console.key"
  }
]
```

Configure at most 16 distinct IDs and origins. Never take endpoints or credential paths from request parameters. The client loads credentials at startup. Each provider exposes only applianceId and fetch(). The client checks TLS trust, hostname, protocol, appliance ID and report structure. It rejects redirects, encoded responses, bodies over 512000 bytes and requests exceeding 10 seconds. Treat failures as unavailable evidence. A failed fetch must never replace prior observations with an empty inventory.

## Evidence and limits

The report contains applianceId, protocol, package version, scan start time `at` in Unix milliseconds, partial, pools and roots. Use `nasFresh(report)` before reconciliation. Reports older than five minutes or more than 30 seconds in the future remain inspectable only. The report partial flag is true if any root is partial.

- Group declared pools by applianceId and poolId. Physical total and free are always null. Dataset and protocol labels are operator declarations. The companion cannot prove ZFS identity, export permissions or client connectivity.
- Root total and free are mounted filesystem bytes from statfs, using available blocks for free. Quotas and shared space may overlap. Never sum roots or infer physical capacity from them.
- Repository records carry repoId, the lowercase SHA-256 hex of the exact case-sensitive UTF-8 hub directory basename including `models--`. This deterministic ID permits correlation and can be guessed from known names. It proves neither file identity nor completeness. Revision is the sole observed lowercase 40-hex snapshot directory name or null. It does not identify an active revision. No refs, model files or snapshot contents are read.
- Root error is null for a complete metadata scan. `unsafe` means mount verification failed, `unavailable` means enumeration failed, `incomplete` indicates skipped links, unsupported metadata or missing statistics, and `limit` indicates a scan budget was reached. skippedLinks counts observed links. Retain positive observations from partial roots with a warning. Never infer absence from partial or stale data, or infer removability from any inventory.

The scanner checks the exact read-only mount in Linux mountinfo and matches directory descriptors against kernel mount IDs. It opens directory components without following links and uses kernel descriptor paths to enumerate pinned directories. Keep mounts stable during each scan. Inventory is a sequence of observations and concurrent changes can affect results. Limits include 1 MiB of mount metadata, 2048 entries per root, 64 snapshot entries per repository and 1000 repositories per report. The five-second scan budget is cooperative. A blocked kernel operation can outlast it.
