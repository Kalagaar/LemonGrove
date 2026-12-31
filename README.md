# Lemon Grove

A web console that shows several [Lemonade](https://github.com/lemonade-sdk/lemonade) servers in one place: what is
running, where, and how. This is an independent project, not affiliated with Lemonade's authors.

It can also load, unload and pin models, on the servers where you allow it. Early development.

For a read-only NAS inventory or a combined console and companion, see the [TrueNAS Custom App guide](apps/truenas/README.md). Inventory uses mutual TLS and works without a TrueNAS API key. The optional [NAS dashboard and companion portal](docs/nas-dashboard.md) can also display host telemetry and discovered exports using a separate read-only TrueNAS account.

![The first page, with simulated servers](docs/fleet.png)

Free for any noncommercial use; for commercial use, ask for a licence: see [Licence](#licence).

## What it shows

- **A meter for each server:** CPU, GPU, NPU, GPU memory and RAM over the last two minutes.
- **The loaded models:** device, context, pinned or not, how they were started, and the progress of the request being
  served.
- **Warnings** you choose for each server: no answer, a model that will unload after a pause, no model loaded, an older
  Lemonade than elsewhere, a model disk filling up.
- **The last hour:** which model was loaded where, and when it was answering. History is kept for 30 days, or as long as you set.
- **Every model on every server:** on disk or loaded.
- **History by server:** inspect eight metrics for an hour, a day, a week or 30 days, review events and export CSV.
- **Monitoring and recovery** with thresholds, scheduled maintenance and optional automatic commands.
- **Availability and incidents** with measured uptime, required model coverage, incident ownership and multi-channel notifications.
- **Backup and restore** with manual or scheduled SQLite snapshots, verification and automatic rotation.
- **Operations** with console health, storage, collector failures, delivery history and guarded retries.
- **Performance** with comparable chat benchmarks, scheduled synthetic checks, anomaly alerts and P95/P99 metrics.
- **Fleet management** with groups, tags, reusable templates, configuration comparisons, bulk actions and inventory history.
- **Backends** with install, update and removal across servers, progress, history and comparative benchmarks.

A figure that a server does not report is shown as "not reported", never as zero.

## Try it without a Lemonade server

You need Node.js 24 or later. There is nothing to install.

    node test/demo.ts

Then open http://127.0.0.1:13400 and log in as `demo`, password `lemonade-demo`.

## Run it on your servers

    cp fleet.example.json fleet.json    # then write your servers in it, or leave the list empty
    node src/main.ts

Add, test, change and remove servers in the page, under **Settings**. The file fills the settings at the first start;
after that they live in the database, and only `listen`, `tls`, `allowedHosts` and `database` are still read from the file.

With Docker, start from `compose.example.yaml`.

### Set up a fleet

An administrator can open **Set up your fleet** on an empty Fleet page or **Fleet setup** on an existing fleet. The four starting points are also available at `#setup` and through **+ Add**. See the [onboarding and verification guide](docs/onboarding.md).

- **Start with a machine** opens Machines. Choose Add machine to register the host or guest. An agent and a Lemonade instance can be linked separately. Setup lists machines that still need a current instance link.
- **Adopt existing servers** accepts up to ten explicit addresses. Paste one per line to suggest editable names locally. Pasting never contacts a server. Add any API key separately and describe production use for protected workloads.
- **Monitor only** connects one server without installing an agent. A test needs just the server address. Supply a name before previewing.
- **Start with storage** opens NAS setup. You can prepare storage before adding Lemonade instances. Server mappings require separate confirmation.

**Monitor only** starts regular console polling of one existing Lemonade endpoint. A successful health check establishes reachability at that moment. Host-level telemetry, OS logs and access to model files are outside this check. The console disables operational permissions on the new entry. Administrators can change permissions later in Settings. Use a least-privilege credential because the wizard cannot restrict the key's permissions on the remote server.

**NAS setup** guides preparation and review. Install the Companion, configure dedicated read-only mounts, provision mutual TLS and register the provider separately. The wizard cannot create shares, change filesystem permissions or move models. Its private progress marker saves only the current step. Resume by checking the current provider and inventory again. A confirmed registry mapping associates console records and grants no filesystem access.

Use trusted HTTP(S) origins without paths or credentials in setup. A bare host defaults to HTTP port 13305. Prefer HTTPS for keys. For a server behind a path prefix use Settings → Servers. New server lists and address changes reject duplicate normalized addresses. Different ports are distinct. Existing database entries remain editable even when an old bootstrap file or saved list has duplicates.

Preview runs a read-only health check on each server. Select successful rows explicitly and confirm within two minutes. The console rechecks selected rows and saves successful additions independently. Retry the remaining rows after correcting errors. Both flows start with commands, backend changes, downloads and placement disabled. Link instances to machines and review permissions separately. Confirmed server keys are stored in the console database.

**Save draft** keeps one private server draft per administrator for 24 hours. It includes names, addresses and production labels only. Keep secrets out of those fields. The NAS progress marker is separate. Resume requires re-entering any keys and repeating checks. Drafts are excluded from other accounts and pruned on subsequent draft access.

| Setting | Meaning | Default |
|---|---|---|
| `listen.host`, `listen.port` | Where the console answers | `127.0.0.1`, `13400` |
| `tls.cert`, `tls.key` | The files (PEM) with the certificate and its key: the console then speaks HTTPS | none |
| `allowedHosts` | Names, besides `localhost` and IP addresses, by which browsers may reach it | none |
| `database` | History, settings, users and saved API keys. File mode 0600 on POSIX. On Windows, restrict the data folder and its files to the service account using NTFS permissions. | `data/fleet.db` |
| `pollSeconds` | How often each server is read, from 1 to 60 | `2` |
| `servers[].id`, `name`, `url` | The server; `id` holds only `a-z`, `0-9` and `-` | required, except `name` |
| `servers[].production` | What depends on this server; turns on the first three warnings | none |
| `servers[].group`, `servers[].tags` | Optional group and up to 12 case-sensitive tags, each up to 40 characters | none |
| `servers[].apiKeyEnv` | The environment variable that holds the server's API key | none |
| `servers[].requiredModels` | Exact names of models expected in memory, e.g. `["Qwen3-4B", "Qwen3-Embedding-0.6B"]` | `[]` |

## Managing a fleet

Use **Settings → Servers** to assign a group and comma-separated tags. These labels are visible
to everyone who can see the fleet, including users of open view. Keep sensitive data out of labels.
Group and tag filters narrow the cards, totals, warnings and timeline on the Fleet page.

Administrators can use **Settings → Management** to compare servers against a reference server
or a named template. Save a template from a server to copy its alerts, custom rules, anomaly
threshold and required models. Applying one replaces these fields. A changed set of required models
disables automatic recovery. Server comparisons also cover command permissions, recovery policies
and scheduled checks. These settings, maintenance, labels, production status, addresses and keys
stay local to each server. Editing a source server does not change saved templates.

Select visible servers or check individual rows. Preview label changes, required models, templates,
maintenance or model commands before confirming. Settings apply together in a single transaction.
A preview is valid in the same login session for up to two minutes. A newer preview, server edit
or template change invalidates it. Scheduled windows use the browser's time zone.
Model commands run independently on up to ten servers. Review each warning and type the production
server names when prompted. A server in maintenance is skipped. **Submitted** means the command
was accepted. Check each server's command history for its outcome.

The inventory records changes to the information Lemonade reports, including CPU, RAM, GPU,
NPU, model disk capacity, OS, Lemonade and engine versions. Management shows the last ten
snapshots per server. Retention follows the history setting and preserves the latest known
snapshot for configured servers, including offline ones. Use **Refresh** for new readings.

**Check for updates** compares installed Lemonade versions with the
[latest stable release](https://github.com/lemonade-sdk/lemonade/releases/latest).
It makes one HTTPS request to GitHub's public API from the console host, without server data
or API keys. Requests within one minute reuse the last result. To enable daily checks set
`LEMON_GROVE_UPDATE_CHECKS=1` and restart the console. By default only manual checks contact GitHub.
Failures show a warning and keep the last verified version. Unrecognized version strings show
**Unknown**. Engine update flags come directly from Lemonade. The existing **outdated** alert
compares peers in your fleet. No software is installed by the check.

## Required models

In **Settings → Servers → Edit**, choose from the server's catalog or enter one model name per line.
The same editor is available under **Settings → Alerts**. Names are case-sensitive. Use the exact
name that appears under **Loaded models**. Clear the list to stop monitoring requirements on that server.

Each missing model raises its own Fleet warning, even if other models are loaded. A copy on disk alone
does not satisfy the requirement. The server page shows the current state of every required model.
An offline server has unknown model state until it answers again. Removing a requirement retires its
alert silently. Automatic commands are off by default. The command preview warns before
unpinning, unloading or making room at the expense of a required model.

## Custom alerts

Open **Settings → Alerts → Thresholds and recovery → Configure** next to a server. Select a metric,
its alert and recovery thresholds, severity and duration in seconds. For example, alert when CPU usage
stays above 90% for 120 seconds and clear when it falls to 80% or less. Zero seconds triggers on the
first qualifying observation. **Between alerts** limits repeated notifications for the same
server, metric and optional model. Recovery notices go through immediately. Dashboard alerts remain visible.

| Metric | Condition | Measurement |
|---|---|---|
| CPU, GPU, GPU memory, RAM | Above | Percent. GPU memory totals include all reported devices when every capacity is known. |
| Free disk | Below | Decimal GB on the model disk. Independent of the default 10% alert. |
| Queued requests | Above | Total across loaded models when all report queue length. |
| Generation | Below | Lowest positive tokens/s measured on new responses with at least 16 output tokens. |
| First token | Above | Longest reported first-token delay in seconds among new completed responses. |
| Missing required model | Absent | Override severity and delay for each required model. Clear on return. |

Durations require successive qualifying readings. Missing data resets the pending timer and cannot
close a delivered incident. Speed and latency may be sparse, so start with zero duration.
Maintenance and confirmed outages reset pending timers. Settings and notification delivery history
survive restarts. Pending durations start over. Threshold alerts include info, warning or critical severity.

## Automatic model recovery

1. In **Settings → Servers → Edit**, choose required models and enable commands.
2. In **Settings → Alerts → Configure**, choose **Auto reload** or **Auto reload & pin**. The second
   option also pins required models that are already resident. **Monitor only** disables automation.
3. Set a delay of 10 to 86,400 seconds and a limit of 1 to 5 commands per model per rolling hour.
   Review the model list and type the server name to authorize future automatic commands.

The console runs this policy without an open browser. It waits for fresh readings, rechecks the
catalog and model slots, avoids busy servers and planned evictions, verifies the result and records
commands under `[automatic recovery]`. Failed or blocked recovery raises a critical alert.
Attempts are at least one minute apart. The hourly cap uses the command log and survives restarts.
Changing the server address, key, required models or production setting, or turning off commands, disables recovery.
Start maintenance before deliberately unloading or unpinning models. Pausing notifications alone leaves recovery active.

Automatic loads require a local model, known slot capacity and a single GPU with reported memory,
no reported shared memory and at least 120% of the model's disk size free. This is a conservative
estimate. Context and backend overhead can still exceed available memory. NPU loads and uncertain
capacity require manual review. Other resident models block automatic loads unless you explicitly accept
the risk of loading alongside idle models. **Lemonade may unload every resident model after a failed load**,
including pinned ones. Checks and commands are separate requests. External changes can race them.

## Model library and storage

Administrators can search the server catalog, download registered models, monitor jobs and
compare inference on shared and local storage in **Models**. File switching is optional and
supports [managed single-file routes](docs/model-placement.md) and an optional
[storage agent](docs/storage-agent.md) for repository views. The agent reports local and
shared locations, scoped memory, read performance and available I/O counters. A separate
repository allowlist can restrict downloads even without an agent.

For llama.cpp chat models the load dialog accepts temporary context and parallel request
overrides. The preview shows the values and the extra memory risk. Leaving them empty
preserves the server defaults.

## Upgrading to 0.11.0

Open **Settings → Machines → Agent** to prepare a [manual Linux x64 installation](docs/agent-package.md),
review version and certificate changes, or suspend inventory requests. Only administrators
can download the unsigned lab archive. Verify its digest independently. Node.js 24.2 or
newer in the 24 series is required on the target. No remote installation runs.

Read the [lifecycle procedure](docs/agent-onboarding.md#agent-lifecycle) before rotating
certificates or changing versions. Keep a verified local copy of the previous service.
Existing pairings may require an initial client fingerprint review. Static inventory
bindings keep their existing behavior. No new environment variable, dependency or database
migration is required. Protect backups containing the machine registry and agent history.
An older console cannot enforce new suspension and revocation records. Disable enrollment
and reconcile trust before reverting the console.

## Upgrading to 0.10.0

Open **Settings → Machines** as an administrator. Register a durable ID, choose the
operating system and machine type, then link existing Lemonade instances. Add new
Lemonade endpoints under **Servers**. Each instance belongs to at most one machine.
Group guests under a registered physical host. These declarations do not install
software, alter a server or prove the physical identity of a resource.

The [agent onboarding guide](docs/agent-onboarding.md) explains the optional
inventory-only channel. Existing agents keep their static bindings. No new files
are required unless you choose to provision a new candidate. Inventory checks
are manual. They grant no model operations. Protect database backups, which
include machine names, instance associations and reviewed certificate fingerprints.
The database remains at schema 6 and the dependency set is unchanged.

## Machine telemetry in 0.15.0

Open **Machines → Add machine** as an administrator. Register a new machine,
adopt an existing agent or start with a running Lemonade server. Save an unfinished
identity on the current page or finish registration and return later to connect the
agent. Trust decisions are never saved in a draft. Link eligible Lemonade instances
without replacing the machine ID. Use **Settings → Machines** for certificates,
suspension and revocation. Viewer and public access remain unchanged.

The optional [read-only machine agent](docs/machine-telemetry.md) runs on Linux x64
with Node.js 24.2+ in the 24 series. Verify the archive and provision mutual TLS
outside the browser. Confirming a protocol 2 identity enables independent sampling
every 30 seconds. No model storage or Lemonade server is required. Select a machine
to explore up to 24 hours of CPU, memory, accelerator, disk and network readings.
Missing values and interruptions leave gaps. Do not combine physical and guest totals.

Existing inventory-only agents remain on protocol 1. No automatic installation,
new grants, dependency changes or schema migration are required. Restoring a backup
suspends standalone collection until an administrator verifies and resumes it.

## Upgrading to 0.9.0

No database migration or new runtime dependency is needed. Agents remain optional.
Existing agent trust and download permissions are unchanged. Keep your private binding file mounted read-only across upgrades.

- **Machines** shows instance telemetry grouped by machine, including unassigned servers. **Settings → Machines** manages registrations and agent associations.
- **Storage** shows available local cache observations, declared disks, NFS and SMB shares, mounted LUN declarations and configured appliances. Open an appliance to inspect its NAS dashboard. Mapped nodes reflect registry links to a unique reporting pool. See [storage evidence](docs/onboarding.md#daily-operation) for the limits of these observations.
- **Settings → Storage** records model folders in the console. Reuse a volume ID for a physical capacity pool, a root ID for the same cache, and give each server its own absolute path and access mode. Use distinct IDs for independent disks. Review the draft, then save. Removing an entry forgets the declaration only. Backups include these paths, so keep them private.
- A server's existing model volume ID remains an independent declaration. The registry does not change it, select a download target, create directories or grant access. Even a matching agent volume cannot verify a typed path. Filtered and mixed views can expose different repositories. Conflicting capacities are withheld.
- **Settings → Profiles** compares example or custom targets with currently reported llama.cpp chat launch options. Unknown values stay unknown. Refresh for a new snapshot. No model is reloaded and no target is persisted.
- Hardware-aware choices depend on fresh runtime evidence for the selected server. Use **Installed** for the full on-disk list or **Runtime diagnostics** to review excluded variants. A manual required-model name is a monitoring reference. Loads must still pass the server checks. Hardware support and enough free memory are separate requirements.

## Upgrading to 0.8.0

The database stays at schema 6. No new credentials, mounts, storage agents or grants are required.
Use **Models** as an administrator to inspect resources before planning a change.

1. **Storage** groups volumes and distinguishes agent evidence from server reports. Select a volume to see its members. **Export JSON** saves the snapshot, including private server and model names. Handle it as operational data.
2. **Hosts** separates host and container memory. Adjust the hypothetical weights, KV cache, context and parallel requests to estimate demand. The estimate excludes runtime overhead. **Agents** shows trust prerequisites, workload restrictions and capabilities. An agent connection alone grants no permission.
3. In **Library**, select an installed model name to check the file set, revision, logical aliases and location evidence. Verify physical link targets and other writers independently. Missing links can cause an external client to trigger a download.
4. **Placement** compares strategies. Changing expected requests or copy time only changes a local estimate. Expand **Simulate copy and rollback** to try capacity limits, unavailable storage, missing files and uncertain switch outcomes. The exercise never submits an operation. **Benchmark Lab** explains which observations qualify. Read speed, warm inference and cold loads measure different things. The console does not evict caches or initiate a load to populate a chart.
5. **Distribution** still requires an explicit plan and confirmation. A switch back keeps the parked copy on disk. Follow the [storage guide](docs/storage-agent.md) before enabling writes.

## Upgrading to 0.7.0

Version 0.7.0 keeps schema 6. Existing installations require no agent, extra mounts or new permissions.
Read the [storage guide](docs/storage-agent.md) before enabling repository operations.

## Upgrading to 0.6.0

Keep a verified copy of your current database before upgrading. Lemon Grove uses SQLite
`user_version` to apply pending migrations in a single transaction on startup. It upgrades
unversioned, 0.2, 0.3, 0.4 and 0.5 databases automatically to schema version 6 and refuses newer, unsupported schema versions. A migration
failure rolls back the transaction and stops startup. To roll back the release, use the previous
application with the pre-upgrade copy. See the [release notes](CHANGELOG.md).

## Backup and restore

Administrators can use **Settings → Console → Backup and restore** with a disk database.
**Create backup** takes an online SQLite snapshot, removes login sessions and checks database integrity.
The host stores up to ten manual copies in a `backups` directory beside the database. Move older
manual copies to protected storage before creating more. Rotation leaves manual copies untouched.
Keep an off-host copy and back up `fleet.json`, certificates and environment variables separately.

In **Automatic backups**, choose daily or weekly, set a UTC time and retain 1–30 copies (default 7).
Scheduling starts off. **Save schedule** sets the next future slot. The next run is displayed in
your browser's local time. The scheduler checks on startup and every 30 seconds. After downtime it
creates one catch-up copy. Failed jobs retry after 15 minutes. A copy already in progress blocks overlap.
Only after verification does rotation remove older automatic copies created for this database.
If cleanup fails, the console reports it separately and keeps the normal schedule.

**Treat snapshots as confidential.** They include saved API keys, password hashes, users, settings
and history in an unencrypted SQLite file. Restrict the data and backup directories to the service account.
Only restore trusted files. Models and files stored on Lemonade servers are outside this backup.

1. Select the snapshot and choose **Restore to new file**. The live database stays active.
2. Stop the console, keep the original database and set `database` in `fleet.json` to the new path
   displayed by the console. For Docker use the path inside the container.
3. Restart, sign in with an administrator account from the snapshot, check the server addresses and
   re-enable any desired commands, recovery, anonymous viewing, notifications, synthetic checks and scheduled backups. These start disabled.
   To roll back, stop the console, point it at the original file and restart.

For offline recovery or a custom destination, run these commands from the project directory.
The destination must be new, without journal or WAL files, on a volume supporting hard links.

    node src/backup.ts backup data/fleet.db data/archive.db
    node src/backup.ts restore data/archive.db data/restored.db

## Console health and delivery history

Open **Settings → Operations** as an administrator. **Refresh** updates the process uptime,
memory, SQLite schema and file size including WAL, disk space, verified backup time and next run.
Each collector reports its last attempt, last success and failed health checks since it started.
An unreachable Lemonade server does not make the console itself unavailable.

Use the public `/health` (or existing `/live`) for liveness and `/ready` for readiness. Readiness
requires the polling service to be running with a readable database at the expected schema version.
Probes return only status and work over plain HTTP even on the built-in HTTPS listener.

Filter **Delivery history** by channel and outcome. History starts after upgrade, survives restarts
and follows the configured history period. It records attempt number, event, channel ID, HTTP status
or connection failure, incident identifiers and the administrator for manual actions. It omits
credentials, receiver URLs, message bodies, internal notes and provider replies.

**Retry** confirms a fresh attempt of the latest failed delivery. Incident retries must still be
pending and pass current routing, maintenance, acknowledgement and pause checks. Trying again
immediately skips the automatic retry delay. A successful retry clears the pending attempt.
Test messages can be retried even when automatic delivery is off. A receiver may already have
processed a request whose acknowledgement was lost.

## Compare servers

Open **Models → Compare servers** and select a model. Order by median generation speed, median
time to first token, P95 or P99 first-token latency, current queue for that model, or free GPU memory or RAM on the server.
The inventory below still shows all models. Historical samples remain visible when a server goes
offline or unloads the model. A dash means no measurement, including for unavailable live values.

Each retained reading with at least 16 output tokens and positive speed counts once. When several
answers finish together only the last has measurements. First-token times use the subset reporting
a nonnegative duration. The table shows both sample counts and flags speeds based on fewer than
five samples. Different prompts, settings and workloads can affect comparisons. On integrated GPUs
the memory figures can describe shared resources.

P95 and P99 use the nearest rank, sorted from low to high. For example, P95 of 100 measurements
is the 95th. A high latency percentile describes slow responses. A high tokens/s percentile
describes fast generation. With fewer than 100 samples P99 is the maximum. All retained qualifying
observations contribute to the percentiles. **Recent change** compares medians of the latest five
samples and the previous twenty. Incomplete windows or a zero reference show a dash.

## Benchmarks and synthetic checks

Administrators can open **Settings → Performance** or follow the link from **Models**.
All inference tests are opt-in. Enable commands on the intended servers and load a chat model first.
The [Lemonade chat API](https://lemonade-server.ai/docs/api/openai/) receives one fixed streaming
request per target. The test can use compute, compete with arriving traffic and reset idle timers.

- **Run benchmark** compares the same model on one to three servers. Select the servers, review
  their addresses and confirm. Each receives the same counting task at temperature zero with a
  64-token output limit. A shared batch ID groups results. Compare equivalent hardware workloads,
  model builds and settings. Prompt caching may affect repeated runs.
- **Configure** selects one loaded chat model per server. Choose a check every 5, 15, 30, 60,
  360 or 1440 minutes and type the server name. **Check now** runs the configured check once and
  restarts its interval. The fixed prompt asks for OK with a 16-token limit. A complete stream with
  visible text passes. This tests response availability, without scoring the meaning of the answer.
  An HTTP error, timeout, malformed stream or empty reply opens a critical incident. A successful
  check resolves it. Skips leave the incident unchanged. Disabling checks retires it.
- The scheduler looks for due checks every 30 seconds. It runs one check after missed intervals.
  Tests share the command lock and allow three concurrent servers. Manual attempts are limited to
  one per server, model and test type per minute. High reported CPU, GPU or NPU use (85% or more),
  busy models, queues, stale readings and maintenance prevent dispatch. The console rechecks
  [loaded models](https://lemonade-server.ai/docs/api/lemonade/) immediately before sending.
  The model can still change between that check and the request. The console cancels the client
  request when maintenance begins or the 20-second inference timeout expires. A backend may
  continue processing a cancelled request.
- **Test history** shows the last 100 results, optionally filtered by server. The summary groups
  those results by test type, model and server. Elapsed P95/P99 use successful runs. First token
  is time to first nonblank text. Effective tokens/s divides reported completion tokens by
  end-to-end time, including prompt and network overhead. Missing usage stays blank. The console
  retains timings, counts, outcome and operator under the history policy and discards generated text.

Live resource meters still reflect test activity. To isolate ordinary performance measurements,
the collector excludes the target model's aggregate completion counters during a test and through
the first fresh reading afterwards. Real requests sharing that interval are excluded too.

## Anomaly alerts

Under **Settings → Performance → Configure**, choose a deviation of 10–90%, or zero to turn alerts off.
This passive feature works with commands disabled. For each server and model, a drop in median
generation speed or increase in median first-token latency at or above the threshold opens a warning
incident. Each metric requires 25 qualifying observations, including complete latency data for a
latency alert. The incident keeps its original reference as the rolling window moves. A new measurement
must bring the recent median within half the configured threshold to clear it. Incidents use the existing
channel routing, acknowledgement and escalation settings.

## History

Open **History** or follow the link on a server's page. Choose a server, period and metric.
Move the pointer over the chart or focus it and use the arrow keys to inspect intervals.
The page uses local time and refreshes once a minute while you are away from the plot.
The event list shows up to 100 recent events from that server during the selected period.

| Period | Each point |
|---|---|
| 1 hour | 10 seconds of raw readings |
| 24 hours | 2 minutes |
| 7 days | 15 minutes |
| 30 days | 1 hour |

Longer periods use the mean of the available minute averages, including recent readings still awaiting
compaction. The summary shows the mean and highest of the displayed intervals. Missing measurements
are omitted, and empty intervals leave gaps. Export CSV includes all eight metrics, UTC interval starts
and empty fields for missing values. Periods beyond the retention set in **Settings → Console** are hidden.

## Server maintenance

Administrators can open **Settings → Maintenance** and choose **Start now** or **Schedule** beside a server.
Set a duration in minutes and, optionally, a note visible to administrators in the schedule and change log.
Viewers see the active status and end time. The server keeps running, readings and history continue,
and only its dashboard warnings and notifications pause. Open incidents stay open until a fresh reading
after maintenance confirms their status. No Lemonade command is sent.

Schedule a single window or repeat it daily or weekly. The start follows the browser's time zone at
creation, even after a restart. Times skipped by daylight saving are skipped for that occurrence.
A repeated clock time runs once, at its first occurrence. Durations use elapsed minutes.
Overlapping windows keep alerts paused until the last active window ends. **End now** ends all active
windows on that server and keeps future occurrences. **Cancel series** removes that schedule entirely.
The history records when the server enters and leaves maintenance.

## Availability and uptime

Open **Availability** for a rolling day, week, 30 days or 90 days. The history setting caps the
period (30 days by default). Select a day in the UTC calendar to inspect a server, or use **Export CSV**
for the server and required model summaries. Durations in the file are in milliseconds.

- Uptime is time online divided by observed online plus offline time. Fleet uptime weights each server
  by its measured time. Coverage shows the measured share of the period outside maintenance.
- Recording starts with the first observations after upgrade. Time before those readings, restarts,
  gaps longer than the greater of 30 seconds and three polling intervals, and time after the last
  reading are unknown. Neither unknown time nor maintenance enters the uptime calculation.
- Each observed offline episode beginning in the period counts as an outage. Mean time to repair
  (MTTR) uses only uninterrupted online → offline → online transitions within the period.
- A required model is available when it is loaded on an online server. Offline time and time missing
  from memory count against that model only while it is required. Alert delays do not change these measurements.

## Incident center

**Incidents** tracks each server, rule and optional model even when all notifications are off.
Filter by server and status to find current and past faults. Administrators can select **Review**
to acknowledge an incident, assign it to another administrator, add internal notes and read its history.
Acknowledgement assigns the current administrator if the incident is unassigned. Viewers see status and
fault details. Assignees, authors and notes stay private to administrators and are omitted from deliveries.

A confirmed recovery closes the incident. Maintenance and missing measurements leave it open.
Removing the server or rule retires it. A recurrence gets a new number. Active incidents survive
restarts and history cleanup. Closed incidents and their notes follow the history retention setting.
Database backups include this history, so protect the backup files.

## Notification channels

Set the console environment and restart. The example Compose file passes both variables through.
The original `LEMON_GROVE_WEBHOOK` still defines the **default** HTTPS receiver.
For additional destinations set `LEMON_GROVE_CHANNELS` to a JSON array, for example

```json
[
  { "id": "events", "type": "webhook", "url": "https://example.org/events" },
  { "id": "operations", "type": "teams", "url": "https://example.org/teams-workflow" },
  { "id": "team", "type": "slack", "url": "https://example.org/slack-hook" },
  { "id": "chat", "type": "discord", "url": "https://example.org/discord-hook" },
  { "id": "pager", "type": "telegram", "token": "123456:REPLACE_ME", "chatId": "-123456" },
  { "id": "oncall", "type": "email", "apiKey": "REPLACE_ME", "from": "alerts@example.org", "to": "ops@example.org" }
]
```

Include only the entries you need, up to 12. Replace placeholders with your own endpoints or credentials.
Use [Teams](https://learn.microsoft.com/en-us/microsoftteams/platform/webhooks-and-connectors/how-to/add-incoming-webhook)
with an Adaptive Card receiver, [Slack](https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks/)
or [Discord](https://docs.discord.com/developers/resources/webhook) incoming webhooks,
a [Telegram bot](https://core.telegram.org/bots/api#sendmessage) with a string chat ID, or
[Resend](https://resend.com/docs/api-reference/emails/send-email) for email. URLs must use HTTPS except for
loopback HTTP tests. Keep URLs, tokens and addresses out of version control. The console stores routes
and delivery state by type and public ID. Use a new ID when changing recipients. IDs must be unique,
1–40 letters, digits, underscores or hyphens. The ID `default` is reserved.

In **Settings → Alerts**, select rules for each server. Under **Notification channels** use **Send test**
to contact a receiver even while deliveries are off. New channels start disabled. In **Routing**, enable each
channel and choose servers, minimum severity and escalation delay. Offline defaults to critical and other
built-in alerts to warning unless the rule specifies severity. Zero minutes delivers immediately. For example,
route warnings immediately to Slack and send critical alerts to a second channel after 15 minutes only if
still open and unacknowledged. The delay runs from opening and is checked on fleet updates. Only channels
that received the opening or escalation can receive its recovery. Each retries independently.

Choose **Enable notifications** to start automatic delivery, including current alerts. The console works
with the browser closed. Pause all channels for 30 minutes, one hour or four hours. On resuming it checks
the current state. Alerts that came and went during the pause are skipped.

### Webhook notifications

The generic receiver gets a JSON POST like this. Times are Unix milliseconds.

    {"source":"Lemon Grove","t":1780000000000,"event":"opened","incident":{"id":42,"node":"alfa","name":"Alfa","rule":"empty","opened":1780000000000,"message":"No model is loaded. The next request will wait while one loads."}}

An `unpinned` or `required` incident also has a `model`. A `resolved` event carries the original incident.
Delayed openings use `escalated`. A `test` has no incident. Acknowledge with HTTP 2xx within five seconds. Redirects are refused.
Failed deliveries are retried while relevant, after 1, 2, 4, 8 and then 15 minutes between attempts.
Retry deadlines survive restarts. Explicitly changing the notification mode resets pending retry delays.
Successful openings survive restarts. A lost acknowledgement can cause a repeat.
Removing a server or deselecting a rule drops its incident without claiming a recovery.

## Backend management

Open **Backends** in the top navigation or on a server page. Administrators can filter the
catalog by server, group, tag, runtime and state. A runtime is a recipe and backend pair such
as `llamacpp:vulkan`. The catalog comes from Lemonade's
[system information](https://github.com/lemonade-sdk/lemonade/blob/v2026.52.0/docs/api/lemonade.md#get-v1system-info).
The console reads it on connection, on model or version changes and about every five minutes.
Refresh reads the latest console snapshot. Review **Requirements** for manual host setup.
Driver, kernel and container runtime installation remain host operations.

### Install, update or uninstall

1. Under **Settings → Servers → Edit** enable **Allow backend installation, updates and removal**.
   This permission starts off and resets on restore or a change to the server's identity, key or production use.
   Keep the server API key on the console host and use a trusted network and HTTPS. Backend packages
   run on the target machine. Check the publisher and tier before confirming.
2. Choose a row action, or filter by runtime, choose the bulk action and select up to ten servers.
   Review the effects and refusals. Type each required production server name.
3. Confirm and check **Backend history**. Each server runs independently. **Submitted** means work
   has started. Completion requires a fresh catalog check. Keep other clients from starting models
   during changes. Lemonade can unload models during removal.

The console uses the [Lemonade backend API](https://github.com/lemonade-sdk/lemonade/blob/v2026.52.0/docs/api/lemonade.md#post-v1install).
The server must support the download job list. Native packages use the experimental dry run where
available. An asset preview does not guarantee availability. The console leaves sources and hardware
checks under Lemonade's control. It blocks changes in maintenance, concurrent backend downloads and
updates or removals with resident models of the same recipe. Existing production traffic and jobs
started outside the console can race these checks.

Pause or cancel a running download in **Backend history**. To retry a paused download, preview the
operation again. Lemonade owns the job even when the browser closes. On restart the console resumes
monitoring known downloads for up to two hours from submission. It never replays commands. Inspect
the target server before retrying interrupted or unverified operations. History keeps the actor,
timestamps, versions and results according to the console's retention setting. The page shows the
latest 100 records, optionally filtered by server.

### Compare backends on one server

Use an idle test server with no resident or required models, no scheduled synthetic checks and no
external traffic. Enable both model commands and backend management. Choose a downloaded chat model
and two or three up-to-date installed backends with a selectable recipe. Preview and confirm.
The console loads each backend in turn, checks which backend actually runs, sends the same fixed
benchmark prompt and unloads the test model. It leaves saved model options alone. When the runtime
or an idle model cannot be verified it stops and may leave the model loaded for manual review.

Compare first-token latency, request time, reported output tokens and output tokens per second
including time to first token. Loading time is excluded. Each row represents one request, so repeat
the comparison before drawing conclusions. A missing token count leaves throughput blank.

For everyday use, **Load a model → Backend** selects an installed backend for that load only.
The default uses Lemonade's normal selection. Lemonade itself can fetch runtime files on model
load even when explicit backend management is disabled. Enforce download policy on the host.

## Commands

![Loading a model, with its effects shown first](docs/load.png)

At first the console only reads. To load, unload and pin models from it, edit the server in **Settings, Servers** and
turn its commands on; then use the buttons in the server's page. Only administrators see them.

Before each command the console reads the server and tells what will happen: which models leave the memory, whether the
new one fits, what is answering now. It sends the command only if that is still true when you confirm. On a server that
production depends on, you must also type its name except when pinning. Every command is recorded with who gave it and how it ended.

Good to know about Lemonade (checked on its version 2026.51.5):

- **If a load fails, Lemonade unloads every model on that server, pinned ones too, and tries once more.** The console
  warns before, and afterwards says what is missing.
- It keeps a number of models of each type (`max_loaded_models`). To make room it unloads the one used least recently.
  If all of them are pinned, the load is refused.
- An unload waits for the answer under way, and meanwhile the server may not answer others.
- A pin holds until the model is unloaded or the server restarts.
- Pinning may need Lemonade's administrator key, if the server has one: give that key to the console.

Before a load, the console checks the disk catalog again. It refuses to proceed if the catalog is unavailable or the model is missing. The check and the load are separate requests, so avoid changing the files during a load.

## Users and login

The first time, the console writes a code in its log (`docker compose logs`). Open the page and use it to create the first
user, an administrator. Then add the others in **Settings, Users**:

| Role | Can |
|---|---|
| Administrator | change the settings and the users, and give commands to the servers |
| Viewer | look at everything, and change their own password |

An administrator can also let anyone look without logging in. Changing anything always needs an administrator.

An administrator can give a new password to who lost theirs. If the only administrator lost it, run this on the machine:

    node src/recover.ts fleet.json <name>
    docker compose exec lemon-grove node src/recover.ts /config/fleet.json <name>    # with Docker

### HTTPS

**Over plain HTTP, passwords cross the network in the clear.** Give the console a certificate, and it speaks HTTPS on the
same port; who still types `http://` is sent to `https://`. Without a certificate authority, make one for its address:

    mkdir -m 700 tls
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 800 -keyout tls/fleet.key -out tls/fleet.crt \
      -subj "/CN=Lemon Grove" -addext "subjectAltName=IP:192.0.2.5" -addext "basicConstraints=critical,CA:FALSE" \
      -addext "extendedKeyUsage=serverAuth"

Then write `"tls": { "cert": "tls/fleet.crt", "key": "tls/fleet.key" }` in the configuration. With Docker, mount the folder and
write the paths inside the container; its user (id 1000) must be able to read the key. Browsers warn about such a
certificate until you add `fleet.crt` to the trusted ones on your computer. Never give the key to anyone.

A reverse proxy works too: give it a name of its own, add that to `allowedHosts`, and let it set `X-Forwarded-Proto`.
Behind a proxy all visitors share one address, and so the wait after wrong passwords.

Browsers send a site's cookies to every port of the same host: do not share the host name with programs you do not trust.

## Good to know

- The console polls with `GET`. Inference tests and model commands require explicit activation. Your models keep answering if the console stops.
- Lemonade counts a read of `/v1/slots` as a use of the model, which would keep idle models loaded. The console asks for
  it only while that model is already answering.
- `/v1/slots` describes only the model used last, so the progress of a request is shown for that one. The others show
  that they are answering.
- Lemonade does not count embedding and reranking requests. The console notices them through the token counters of
  llama.cpp, so they appear in the timeline but not in the list of requests.
- Every server is described the same way: machine, system, Lemonade version, the engine running now with its version, and
  the CPU, GPU and NPU beside their meters. Lemonade does not tell what it runs in: write it as `machine` in the
  configuration (`bare-metal`, `vm`, `lxc` or `container`). Names are cleaned up, because each system words them differently.
- A server's page also shows the work done: tokens read and written per second, and the requests now running or waiting.
  Only llama.cpp reports the tokens it reads and its queue.
- The speed of a model is the one it really reached on that server: the median over the retained answers, as
  Lemonade measured them. Answers shorter than 16 tokens do not count. When several end between two readings, only the
  last one is measured. Embedding and reranking models write no tokens, so they have no speed.
- Some Lemonade versions find an NPU but cannot measure its use. The console then says so, and shows no meter for it.
  An NPU that none of the server's backends can run on has no meter at all.
- RAM is what the Lemonade process sees. In a container, that is the container's memory.
- The time to the idle unload is known only after the console has seen the model used once.

## Development

The [HTTP API](docs/api.md) supports `/api/v1/` and the existing `/api/` paths.

The TLS tests require the OpenSSL command-line tool on PATH.

    npm ci
    npm run check    # TypeScript and backend tests
    npx playwright install chromium --only-shell
    npm run test:ui  # Chromium with temporary databases and loopback servers
    npm run check:all

On Linux CI, add `--with-deps` to the browser installation command. Playwright is a development
dependency. The runtime Docker image needs no browser. The UI tests cover login, desktop and mobile
navigation, backup and restore, delivery retries, CSV download, incident management, benchmarks and synthetic checks.

## Licence

Copyright 2026 Kalagaar. Lemon Grove is under the [PolyForm Noncommercial License 1.0.0](LICENSE.md): you may use, change
and share it for any noncommercial purpose, such as at home, for study or research, or in a school, a charity or a public
institution. The source is public, but this is not an open source licence as the Open Source Initiative defines it.

**Any commercial use needs a separate, paid licence**: inside a company, in a product or in a service. To ask for one, open
an issue titled "Commercial licence"; do not write anything confidential there.

By proposing a change you agree that it is published under this licence, and that the author may also license it commercially.

Lemonade is a project of its own authors, under its own licence. Lemon Grove contains none of its code.
