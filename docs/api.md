# Console HTTP API v1

### Windows machine agents

The administrator-only machines list keeps Linux `packages` separate from
`windowsPackages`. The latter contains at most one signed Windows build.
Download via the existing `package` action with `node` set to `@machine`,
`target` set to `win32-x64`, machine ID, revision, version and digest.
Windows standalone confirmation requires `packageDigest` and both certificate
fingerprints. A ticket lasts at most 120 seconds. Approval rechecks the
configured endpoint. No service reports are accepted for Windows.

The [manual Windows agent](windows-agent.md) sends the protocol 2 response
with exactly two additional fields, `target` set to `win32-x64` and
`networkConfigured` set to a boolean. With network sampling disabled,
`rx` and `tx` must be null. The registry exposes
`standalone[id].networkConfigured` from the latest approved Windows sample
or null when unknown. Linux response fields are unchanged.

### Local machine service evidence

The existing administrator-only `POST /api/settings/machines` accepts
`action=serviceReport`, machine `id`, current `revision` and the exact
[status object](agent-service.md#interpret-status) in `report` for paired Linux
machine agents only. The timestamp must increase, be at most five minutes old and
no more than 30 seconds ahead. The latest operator observation is kept in the registry
until replaced or unpaired. Repeated observations of an enabled, active selection
can record a changed boot ID. This neither grants trust nor writes telemetry.
On initial Linux standalone confirmation, optional `packageDigest` is an independently
verified lowercase SHA-256. Known archives must match. Package metadata can
include `detached` with `signature` (base64) and `signer` (SHA-256 of DER SPKI).
The embedded manifest's `signed` flag remains false.

Use the prefix `/api/v1/` for the endpoints below. The unversioned `/api/` prefix is an alias.
Requests use the console session cookie. Changes require same-origin checks and JSON request bodies
up to 64,000 bytes. Login sets an HTTP-only cookie. Successful responses are JSON except for
the event stream. Errors return `{"error":"message"}` with HTTP 400 for invalid input, 401 for a missing
session, 403 for insufficient access, 404 for an unknown read path, 405 for an unknown change and
429 for login throttling. Timestamps are Unix milliseconds.

Public probes use root paths outside the API prefix. GET or HEAD `/health` and `/live` return
200. GET or HEAD `/ready` returns 200 when polling is running and SQLite is readable at the current
schema version, otherwise 503. GET returns only `{"status":"ok"}` or `{"status":"unavailable"}`.

| Method and path | Access | Result |
|---|---|---|
| GET session | Public | Setup state, anonymous access and signed-in user |
| POST login, logout | Public login, signed-in logout | Send name and password for login. Logout clears the cookie. |
| GET fleet | Viewer | Snapshot with server readings, warnings and maintenance end times |
| GET availability?days=7 | Viewer | Rolling 1, 7, 30 or 90 days capped at retention. Returns since, now and rows with durations in ms, uptime in percent, outages, repaired, MTTR, models and daily UTC calendar. |
| GET incidents?status=active | Viewer | Filter by node and status (active, open, acknowledged, closed, all). Returns up to 50 items, more and fleet-wide active and unacknowledged totals. Use before=ID for older records. Assignees are visible only to administrators. |
| GET incidents?id=ID | Administrator | Administrator names and up to 100 history entries, newest first. Use before=LOG_ID for earlier entries. |
| POST incidents | Administrator | Send numeric id and action acknowledge, assign (include assignee name or null) or comment (include text up to 1000 characters). Returns updated status and assignee. |
| GET stream | Viewer | Server-sent events carrying fleet snapshots |
| GET models, speeds, meters, history | Viewer | Catalog, performance summaries, recent readings or fleet activity |
| GET trends?node=ID&range=24h | Viewer | Points and events over 1h, 24h, 7d or 30d |
| GET requests?node=ID, commands?node=ID | Viewer | Latest requests or available models and recent commands |
| GET plan?node=ID&action=load&model=NAME | Administrator | Proposed command, side effects, warnings and required confirmation |
| POST commands | Administrator | Send node, action, model, unloads, warnings and any required confirm from the preview. Check commands for the final result. |
| GET settings | Administrator | Server configuration without API keys, notification status and recent changes |
| GET settings/backends | Administrator | Per-server catalogs, active tasks and latest 100 history rows. Optional node filter for history. |
| POST settings/backends/control | Administrator | Send numeric task id and action pause or cancel. Check the observed outcome in history. |
| GET settings/management | Administrator | Servers with labels, monitoring profile, local policies, last ten inventory snapshots and update status, plus templates and cached release information |
| POST settings/templates | Administrator | Send action save, name and source node, or action delete and name. Up to 50 unique names. |
| POST settings/preview | Administrator | Send ids and operation. Returns token, expires and rows with effects, refusal or required confirmation. |
| POST settings/apply | Administrator | Send the single-use token and optional confirm array in target order. Returns a result per server. |
| POST settings/updates | Administrator | Send {} to check the latest stable Lemonade release. Returns version and checked when known, attempted and optional error. |
| PUT settings/notifications | Administrator | Send enabled and optional muteMinutes (0, 30, 60 or 240) for all channels. |
| PUT settings/channels | Administrator | Send channel id, enabled, nodes (array of server IDs, empty for all), minimum (info, warning or critical) and afterMinutes (integer 0–10080). Returns settings. |
| POST settings/notifications/test | Administrator | Send a channel id or an empty object for the default webhook. Sends a test even when disabled. |
| PUT settings/policy | Administrator | Replace one server's thresholds and automatic recovery policy. Returns settings. |
| POST settings/maintenance | Administrator | Send node and action start, schedule, end or remove. Start and schedule take minutes, zone and optional note. Schedule also takes start and repeat (once, daily, weekly). Remove takes id. |
| GET settings/health | Administrator | Process uptime in seconds, memory and disk bytes, database readiness, backup status and per-server collector counters |
| POST settings/models | Administrator | Read server catalog, jobs, placement and audit data or confirm a model operation. See below. |
| GET settings/probes | Administrator | Latest 100 tests in items, optional node filter. Nodes list ready chat models, next due time and running state. |
| PUT settings/performance | Administrator | Send node, deviation (0 or integer 10–90), minutes (0, 5, 15, 30, 60, 360 or 1440). For scheduled checks include model, url and confirm equal to the server name. Zero disables the respective feature. |
| POST settings/probes | Administrator | Send kind (benchmark or synthetic), model and targets. Each target requires node, url and confirm equal to the server name. Up to three benchmark targets or one configured check. Returns items. |
| GET settings/deliveries | Administrator | Latest 50 delivery attempts with more flag. Optional channel ID, failed=1 and before=ID filters. |
| POST settings/deliveries/retry | Administrator | Send numeric delivery id. Only the latest failed test or a still-pending eligible incident can be retried. Returns ok with the outcome. |
| GET settings/backups | Administrator | Managed names under files or null for in-memory storage, plus schedule, lastRun, lastBackup and busy |
| PUT settings/backups | Administrator | Send frequency (off, daily, weekly), time (HH:mm UTC), weekday (0 Sunday through 6 Saturday) and keep (1–30 automatic backups). Returns schedule and status. |
| POST settings/backups | Administrator | Send action backup or restore. Restore requires a managed name. Returns target and files after verification. |

Viewer routes also allow anonymous access when the administrator has enabled it.
Settings, backups, user management and command execution remain restricted.

## Performance results

`GET speeds` includes `tpsP95`, `tpsP99` (tokens/s), `ttftP95`, `ttftP99` (seconds) and
`trend.speed` and `trend.latency` with recent and baseline medians and percent change when available.
Latency percentiles use only reported nonnegative timings. See [sample criteria](guide.md#compare-servers).

Test results use milliseconds for `duration` and `ttft`. A successful HTTP request to run tests
can include individual failed or skipped results. Inspect each `outcome` and `reason`.
`batch` correlates attempts. A missing completion token count is null. The console accepts
only the built-in prompts. Synthetic checks and anomaly detection default to off.

## Monitoring policy example

Send the full policy for the selected node. An empty rules array clears custom rules.
Omitting recovery selects monitor-only mode.

```json
{
  "node": "alfa",
  "rules": [
    { "metric": "cpu", "threshold": 90, "clear": 80, "seconds": 120, "severity": "critical", "cooldown": 600 },
    { "metric": "required", "seconds": 60, "severity": "warning" }
  ]
}
```

Choose one rule per metric from `cpu`, `gpu`, `vram`, `ram`, `queue`, `freeDisk`, `speed`, `ttft` and
`required`. Thresholds are percentages, queued request counts, decimal GB free, tokens/s or seconds.
Free disk and generation speed trigger below the threshold. Other numeric metrics trigger above it.
Clear defaults to threshold. Required models use presence instead of a numeric threshold.
Choose info, warning or critical. Duration and optional cooldown are whole seconds from 0 to 86400.

To authorize automatic commands also include `confirm` equal to the exact server name, `url` equal
to its saved address, `models` equal to its ordered requiredModels array and a `recovery` object.
Use mode reload or pin, delay of 10–86400 seconds, attempts of 1–5 per hour and an optional boolean
shared. Setting shared to true accepts the risk of losing other resident models if a load fails.
Review [recovery and backup behavior](guide.md#automatic-model-recovery) before enabling writes.

## Bulk operations

Use `POST settings/preview` with an array of 1–50 unique server IDs in `ids` and an `operation`.

| Operation | Additional fields |
|---|---|
| labels | group string and tags array, both required. Empty values clear the respective field. |
| template | template name in template |
| required | requiredModels array of exact names |
| maintenance | action start, schedule or end, with the same window fields as settings/maintenance |
| model | action load, unload, pin or unpin and model name, maximum 10 servers |
| backend | action install, update or uninstall, recipe and backend, maximum 10 servers |
| backend | action compare, model and backends array of 2–3 distinct installed runtimes on one empty server |

For example, preview `{"ids":["alfa","bravo"],"operation":"maintenance","action":"start","minutes":30}`.
Review every row. Apply with `{"token":"<token from preview>"}` in the same session within two minutes.
Only the latest preview in that session remains valid. Changes to server configuration or templates
invalidate previews. For production commands supply the server name at its original index in
`confirm`, using null for other rows. Configuration changes commit together. Model commands are
checked individually before submission. Skipped servers are listed in the response. Poll the command
history for final outcomes.

## Backend operations

Set `backendCommands` to true when editing a server to enable administration. Comparisons also
require `commands`. Both `GET plan` and `POST commands` take an optional `backend` for a single
load. The backend must be installed and selectable for the model. The same field works with
bulk model loads.

Example request bodies for `POST settings/preview` follow.

```json
{"ids":["alfa","bravo"],"operation":"backend","action":"install","recipe":"llamacpp","backend":"vulkan"}
```

```json
{"ids":["alfa"],"operation":"backend","action":"compare","model":"chat","backends":["vulkan","cpu"]}
```

Submit the returned token via `settings/apply`. Read `settings/backends` for active tasks and
history, including batch, actor, progress and terminal status. Comparisons return measurements
in `results` with `duration` and `ttft` in milliseconds and nullable `tokens`. Check the task
status before using results. A failed comparison may retain partial measurements.

## Model operations

POST JSON to `settings/models` with `node`, its exact saved `url` and one `action`.
Read actions are `library` (items and free bytes), `jobs` (model jobs only), `activity`
(audit and watcher status), `summary` (historical comparisons) and `inspect` (managed
routes, transfer progress, audit and comparisons). Paths and API keys are excluded.

With [storage bindings](storage-agent.md), `storage` returns the agent inventory and
availability, and `cachePlan` accepts a model and returns the route, repository size, free
space, required bytes and revision. Inspection includes agent data when available.

Use `action: "intelligence"` for the administrator-only [resource inventory](#resource-inventory).
Alternatively send `action: "inspect"` with the boolean `intelligence: true` to include the
same object under `intelligence`. Ordinary inspection and progress polling do not request it.

Other actions require `model` and `confirm` equal to the server name.

- `pull` requires the reviewed catalog `size` in GB and `volume` (configured ID or null).
- `pause` and `cancel` require `volume` and the active model `job` ID.
- `move` requires `target` (local or shared), source `bytes` and `existing` destination
  bytes or null from inspection. A started response is asynchronous. Follow the audit.
- `read` measures bounded sequential and random reads for a mapped checkpoint.
- `switch` requires the reviewed `revision` and opposite `target` (local or shared).
  Follow progress with `inspect`. An unresolved switch blocks console file writes across all
  servers. Follow [manual recovery](storage-agent.md#unconfirmed-switches) if status cannot be verified.
- `benchmark` requires `location` (local or shared) and an execution `profile` label of up
  to 64 characters. It runs one benchmark and returns a measurement.

For a llama.cpp chat load, `GET plan` accepts optional `ctx_size` (1–1048576) and
`parallel_requests` (1–32) query parameters. Submit the returned `options` and
`warnings` unchanged to `POST commands`. Overrides apply only to that load.

## Resource inventory

Send an administrator request to the existing model operations endpoint.

```json
{"action":"intelligence","node":"alpha","url":"http://192.0.2.10:13305"}
```

This action reads the selected fresh server's installed catalog with checkpoint paths and
download status. It reads inventory once per configured agent and reuses the selected
agent's response. It can inspect configured legacy routes. Use on explicit refresh only.
There is no inference, read test, copy, download, agent plan or automatic retry.
The response contains no checkpoint paths, launch arguments, certificate material or agent URLs.

- `at` is the assembly time in Unix milliseconds. `node` is the selected ID. `stale`
  indicates stale server or agent evidence or an unavailable checkpoint inventory.
  `pending` indicates an outstanding switch commitment. `inventoryError` is null on
  success. A cached catalog fallback has unknown checkpoint metadata.
- `nodes[]` covers the fleet. `agent` is missing, offline, stale or ready. Ready means
  that an inventory response passed validation and timestamp checks. It does not certify
  ACLs, firewall rules or certificate lifetime. `kind` is view, direct or unknown.
  `scope` qualifies the agent's `memory` values (total, free and available bytes).
  `serverRamGb` and `serverUsedGb` are separate Lemonade readings in GB. Never substitute
  them for host availability. `reads` and `moves` reflect basic agent and console permissions.
  `downloads` reflects the server grant alone. Consult individual action checks and
  `diagnostics` before proceeding. Missing data stays null.
- `volumes[]` contains id, kind, member node IDs in `nodes`, free and total bytes, stale
  and conflict flags. Shared agent IDs group shared capacities. Local IDs use the
  `local:` prefix. Reported capacities group only by explicit download ID, otherwise
  by `reported:` and node ID. A reported ID colliding with an agent share is stored
  separately under `declared:` and both are marked conflicting. Fresh members contribute
  conservative minima. Inconsistent totals flag a conflict. An entirely stale group has
  no current capacity. Do not sum potentially overlapping groups.
- `models[]` contains installed IDs for the selected server, type, recipe, decimal
  `sizeGb`, repository, revision, aliases, loaded and required flags and `files[]`.
  File entries expose role, presence, format and optional shard and part numbers.
  `state` is single, split, multi, missing, unsupported or unknown. A single main catalog
  entry cannot prove that the repository contains no other files. Aliases match the exact
  logical main path after separator normalization. Letter case is preserved.
  `location` is local, shared or unknown. `locationSource` is agent, repository, route
  or unknown. A repository observation does not verify each checkpoint.
- Each `advisor` contains status, reasons, workload, eligible, target, free, needed, fits,
  performance, balanced, storageSaving and payback. Blocked takes precedence over insufficient
  evidence. Eligible permits plan review only. A complete repository size and the ability
  to reuse a local copy require a separate guarded plan. Estimated advice can retain a
  shared copy to avoid extra storage. Measured advice uses matching inference results.
  Unavailable choices and unmeasured savings stay null. Returning to shared storage
  preserves the parked local copy and does not reclaim space.
- `benchmarks[]` separates inference from `reads[]` (at, location, mbps and p95ms).
  It uses the latest 500 model operations on the selected server, ignoring replaced endpoints.
  The newest valid matching sample selects the profile, runtime fingerprint and exact
  output length of at least 16 tokens. When loaded, the current runtime must match.
  Local and shared counts include up to 15 samples per location. `excluded[]` reports
  reason and count. `result` requires at least three per location. It gives median total
  duration and TTFT in milliseconds, end-to-end tokens per second, fastest and balanced
  choices, and optional payback in requests based on an actual verified copy. Unmapped
  tests have operator-declared locations. Read samples are descriptive historical data.
  `coldLoadMs` is null because neither inference nor storage reads establish cold-load time.

Models refuses benchmark, read, move and switch on production servers. Inventory timestamps
over five minutes old or more than 30 seconds ahead cannot authorize agent-dependent
operations. Existing explicit confirmation, placement and download controls still apply.
These additions reuse schema 6 and do not persist a new inventory or simulation.

## Storage registry and profile preview

Administrator access is required. All registry paths are private descriptive labels. Keep credentials out of these fields.

- `POST /api/v1/settings/storage` with `{}` returns `revision`, `rows`, `servers` and `pools`. It requests only inventory from configured agents whose server identity still matches. Capacity is grouped by volume ID. Inconsistent totals and stale observations cannot provide a reliable total.
- `PUT /api/v1/settings/storage` replaces the console-local declarations with `{revision, rows}`. Start with the revision from the last read. A changed revision requires a new read. Each row has `pool`, `root`, `node`, `endpoint` (the fingerprint returned for that node), `protocol` (NFS, SMB or Local), `mode` (direct, filtered, mixed or local), and an absolute `path`. Use Local with local. Root IDs are scoped to a pool. At most 100 mappings and 60,000 serialized bytes of rows. The response includes the resulting revision and rows. No mount, file operation, persistent service configuration or permission is changed.
- `GET /api/v1/settings/profiles` returns the latest server observations and loaded llama.cpp chat models. The console compares targets locally. Context and parallel request values are nullable. Offline or stale servers return no model options.

## Inventory agent lifecycle

Administrator-only `GET /api/settings/machine-types` maps instance IDs to registered machine types for current endpoint links. It omits unlinked or stale bindings and returns no agent configuration.

Administrator-only `POST /api/settings/machines` also accepts the following JSON actions.
Use `list` to obtain the registry revision, eligible instances, package metadata and
per-machine status. Pass the current `revision`, registered `id` and linked `node`
on subsequent requests unless specified below. All certificate fingerprints are SHA-256 of DER certificates.

For standalone machine agents, `list` also reports the configured UUID or null as
`standalone[id].agentId` and flags UUID conflicts with another pairing via `duplicate`.
Reading the list does not contact an agent.

Send exactly `{"action":"diagnose","id":"guest-01","revision":2}` for an explicit
read-only check of the registered enrollment. Omit `node`. The console checks
eligibility before making at most one authenticated request. The response includes
`checkedAt` in epoch milliseconds and an ordered `checks` array. Each check has
`id`, `state` (`pass`, `warn`, `fail` or `skip`), `observed`, `expected` and `remediation`.
A skipped stage has no evidence. Inspect individual checks even when HTTP succeeds.
No history entry, review ticket or approval is issued. An agent may advance its
volatile counter baseline when queried. Use the existing verify and confirm steps
for pairing. See [machine telemetry](machine-telemetry.md) for the offline procedure.

| Action | Additional input and result |
| --- | --- |
| `package` | Matching `version` and `digest`. Returns an uncompressed tar attachment with no-store caching. No path or URL is accepted as a package source. |
| `review` | Check fresh evidence and return a short-lived session ticket, change kind and certificate/version summary. No inventory payload. |
| `approve` | Ticket, `inventoryOnly: true` and either an independent `fingerprint` or the selected archive `digest` and `verified: true`. A downgrade also needs `rollback: true` and `historical: true` for a previous approval without a stored digest. Confirmation repeats the check. |
| `reject` | Consume the ticket and preserve approvals. |
| `suspend`, `resume` | Suspend locally or verify before resuming. |
| `revoke`, `revoked` | With `confirmed: true` record the external request, then the CA decision. The approved leaf is blocked at request time. |
| `history` | Return up to 100 events for this machine, newest first. |

Use an optional `reason` up to 160 printable characters for decisions. Refresh and
review again after conflicting changes, expired evidence or a failed confirmation.
Existing `verify`, `confirm`, `inspect`, `unpair` and static `legacy` operations
remain available. Static agents have no lifecycle actions.

## NAS inventory

Administrators can POST to `/api/v1/settings/nas` with exactly one field. `{"action":"list"}` returns configured appliance IDs and the latest 20 summaries without polling. `{"action":"refresh"}` requests fresh [NAS reports](nas-protocol.md) from startup providers in `LEMON_GROVE_NAS` and inventory from eligible mapped agents. No endpoint, path or credentials are accepted from the browser.

A refresh returns an additional `snapshot` with the registry revision, timestamp, sources, mount observations and comparisons. A comparison can be null with an explanatory status. Entries are limited to the first 100 per mapping with the full count. Timestamps are Unix milliseconds. Check age against the source time. Stale and unavailable reports cannot prove absence. Summaries persist in console settings, without paths, repository names or transport details.
