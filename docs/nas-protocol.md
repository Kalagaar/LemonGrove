# NAS inventory protocol 1

The companion runs separately from Lemonade and the machine agent. It has no node binding, ZFS management access, shell, model transfer, benchmark or model write interface. The default endpoint accepts an authenticated HTTPS GET to `/v1/inventory` with no query or body. Concurrent requests share an in-progress scan. There is no background job.

## TrueNAS container

Use a non-root Linux x64 or arm64 container with Node 24.2+ in the 24 series, the release package.json, src/nas-companion.ts and all src/companion-*.ts files in their original relative layout. Use a read-only container filesystem, ordinary procfs, no privileged capabilities, and a dedicated account with only directory listing and traversal rights on the selected datasets. Keep the host root, Docker socket and privileged management credentials outside the container.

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

In this base example bind and port are optional. Defaults appear above. Bind accepts a literal IP address and port accepts 1024 through 65535. IDs and TLS/config basenames use 1–64 ASCII letters, digits, dots, underscores or dashes, starting with a letter or digit. Specify 1–16 distinct roots. Each dataset ID maps to one pool ID per appliance. Use stable opaque labels, never paths or credentials.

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

Configure at most 16 distinct IDs and origins. Never take endpoints or credential paths from request parameters. The client loads credentials at startup. Inventory-only providers expose applianceId and fetch(). See the [dashboard guide](nas-dashboard.md) to enable status and a portal link. The client checks TLS trust, hostname, protocol, appliance ID and report structure. It rejects redirects, encoded responses, bodies over 512000 bytes and requests exceeding 10 seconds. Treat failures as unavailable evidence. A failed fetch must never replace prior observations with an empty inventory.

## Evidence and limits

The report contains applianceId, protocol, package version, scan start time `at` in Unix milliseconds, partial, pools and roots. Use `nasFresh(report)` before reconciliation. Reports older than five minutes or more than 30 seconds in the future remain inspectable only. The report partial flag is true if any root is partial.

- Group declared pools by applianceId and poolId. Physical total and free are always null. Dataset and protocol labels are operator declarations. The companion cannot prove ZFS identity, export permissions or client connectivity.
- Root total and free are mounted filesystem bytes from statfs, using available blocks for free. Quotas and shared space may overlap. Never sum roots or infer physical capacity from them.
- Repository records carry repoId, the lowercase SHA-256 hex of the exact case-sensitive UTF-8 hub directory basename including `models--`. This deterministic ID permits correlation and can be guessed from known names. It proves neither file identity nor completeness. Revision is the sole observed lowercase 40-hex snapshot directory name or null. It does not identify an active revision. No refs, model files or snapshot contents are read.
- Root error is null for a complete metadata scan. `unsafe` means mount verification failed, `unavailable` means enumeration failed, `incomplete` indicates skipped links, unsupported metadata or missing statistics, and `limit` indicates a scan budget was reached. skippedLinks counts observed links. Retain positive observations from partial roots with a warning. Never infer absence from partial or stale data, or infer removability from any inventory.

The scanner checks the exact read-only mount in Linux mountinfo and matches directory descriptors against kernel mount IDs. It opens directory components without following links and uses kernel descriptor paths to enumerate pinned directories. Keep mounts stable during each scan. Inventory is a sequence of observations and concurrent changes can affect results. Limits include 1 MiB of mount metadata, 2048 entries per root, 64 snapshot entries per repository and 1000 repositories per report. The five-second scan budget is cooperative. A blocked kernel operation can outlast it.

## Optional extensions in 0.13

Include all src/companion-*.ts next to src/nas-companion.ts for either extension. The original CLI and inventory-only configuration still work with just the original entry point. The inventory response retains the protocol 1 schema, even when host metrics are available.

### Local selection

See the [portal example](../apps/truenas/portal.example.json) and [installation instructions](../apps/truenas/README.md). Each optional source and dataset pair associates a configured root with an operator-declared host path and dataset name. A nested source such as /mnt/tank/models/cache/hub requires its own separate bind at /inventory/hub. Discovery groups NFS and SMB by exact export path, using the nearest matching parent for a nested source. No remote path is opened. Locked, incomplete, empty, missing and unsafe candidates cannot be added. Discovery grants no access. Existing static bindings continue to determine access if the API is unavailable.

The optional portal listener serves GET / and GET /api/view to a separate administrator client CA. It sends folder labels, counts and diagnostics without repository names, file contents or API credentials. Use the exact configured Host. Requests to POST /api/preview and POST /api/apply require the configured Origin, the view's X-CSRF-Token, JSON content type and explicit Content-Length up to 4096 bytes. Preview accepts name (1–64 printable ASCII characters without outer spaces), primary and roots (unique allowlisted IDs including primary). Apply accepts only the returned token. One pending preview per process is bound to the client certificate for 60 seconds. A new preview supersedes the previous one. Apply repeats the checks, including kernel mount, device and directory identity. A restart invalidates pending previews.

The first portal.initial entry is primary. Without initial all configured roots are selected in order. Apply writes only /state/selection.json using a private temporary file, file sync and same-directory rename. Keep a single writer. A failed or interrupted response may leave a committed selection. Reload before retrying. This is not a transaction with the host filesystem. If the appliance ID or configured root list changes, stop the app, preserve the old state separately and review initial before starting with a new empty state directory. A stale or invalid file fails startup. Alias and root selection never modify exports, ACLs, node mappings or models.

### Host status

With either extension the console listener also accepts GET /v1/status. It does not scan model directories. The response follows [NasStatus](../src/companion-status.ts). Primary is a root ID. Only selected inventory pool and dataset labels appear. Missing numbers remain null. Inventory filesystem statistics are never copied into physical pool totals. Verify source and dataset associations independently before relying on host values.

Optional top-level configuration in nas.json follows. Omit interface to accept rates only when one interface is present.

```json
{
  "truenas": {
    "endpoint": "wss://nas.example.org/api/current",
    "secret": "/secrets/api-key",
    "interface": "eth0"
  }
}
```

Use a dedicated TrueNAS 25.10 account limited to required read methods. TLS validation uses Node trust including any explicitly supplied extra CA. The client calls auth.login_with_api_key, system.info, sharing.nfs.query, sharing.smb.query, pool.query and pool.dataset.query. If identity is limited it tries network.configuration.config and system.version. A short core.subscribe subscription to reporting.realtime consumes collection_update fields. Each query requests at most 257 rows and keeps at most 256. Limited permission or truncation is shown in Connection. No generic RPC proxy is exposed.

The companion makes one non-recursive dataset query per sample, filtered by exact configured dataset names and their ancestors for lock checks. It skips this query when no roots have dataset mappings. The filter includes up to 256 distinct IDs, prioritizing mapped datasets. A missing requested ID or a truncated list marks dataset coverage as limited. Missing datasets retain null statistics, and a zero quota means no configured quota. Ancestor statistics never substitute for a nested dataset.

Status sampling is on demand with a six-second session deadline and 15-second cache. Times are Unix milliseconds, uptime is seconds, memory and storage are bytes. Disk and selected interface rates are per second. CPU and ARC demand data hit values are percentages. Temperature is in degrees Celsius. Missing or unsupported fields remain unknown. The telemetry time is local receipt time. The portal and status response are independent of any node agent.
