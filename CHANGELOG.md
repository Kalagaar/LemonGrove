# Changelog

## 0.19.0

- Register or adopt a manual Windows 11 x64 machine agent independently of Lemonade. Verify local permissions, TLS and a fixed volume before listening.
- Separate Windows and Linux package approvals. Require a verified detached Windows signature, matching digest and two certificate fingerprints.
- Collect read-only CPU, memory, fixed volume and optional adapter telemetry with gaps for unavailable readings. Preserve Linux workflows and SQLite schema 6.
- Support a trusted Node.js 24 installation at `/opt/node24/bin/node` on Debian and Ubuntu. Recheck transient systemd state without repeating service commands.

## 0.18.1

- Show the graphical topology on the main Storage page. Switch between share roots, local caches, declared disks and block storage. Open connected servers and the matching NAS dashboard.
- Reuse the Models map on desktop and mobile. Keep uncertain mappings distinct from matching agent reports and avoid ambiguous NAS attribution.
- Keep existing agents, permissions and SQLite schema 6 unchanged.

## 0.18.0

- Prepare read-only protocol 2 machine services locally on Debian and Ubuntu x64 with systemd. Verify a detached release signature and use a separate trusted helper.
- Stage, cancel, activate, recover, roll back and retire the service without removing the machine identity. Service controls stay on the host.
- Record local service evidence under Machines → Manage → Agent. Distinguish runtime, automatic start, boot changes, approved archive hashes and subsequent authenticated samples.
- Preserve manual installations, static bindings and SQLite schema 6. No automatic migration or new storage grants.

## 0.17.1

- Keep management and telemetry together under Machines. Preserve the selected machine, respect searches and redirect older Settings links.
- Show the registered machine type for current links in administrator views. Use the same onboarding flow from both entry points, preserve prerequisites when going back and explain Linux-only steps.
- Keep the selected model server and tab when a peer disconnects. Retain Library filters on refresh and fit model actions on small screens.
- Synchronize server filters with History and Backends URLs. Close dialogs when navigating away.
- Clear stale incidents and availability results after failed filter changes, prevent stale exports and flag limited coverage.
- Keep SQLite schema 6 and existing agent protocols unchanged.

## 0.17.0

- Prepare Linux x64 machine agents from the console with endpoint checks, sensor choices and separate configuration downloads.
- Stage agent and console credentials locally with dedicated issuance or enterprise requests. Keep existing files intact when renewing one identity.
- Require independent SHA-256 confirmation of both identities for new machine telemetry pairs. Review approved certificates, expiry and loaded trust under Machines.
- Preserve static inventory, previous archive support and SQLite schema 6. Services and configuration reloads remain operator-controlled.

## 0.16.1

- Show small transfer rates in B/s or KiB/s and scale the chart axis to the selected period.
- Explain the wait for a second reading before reporting missing CPU or network rates.
- Distinguish optional sensors from failures in local checks and agent diagnostics.

## 0.16.0

- Guide Linux machine onboarding with scoped sensor choices, private configuration templates and resumable page-local drafts.
- Check the standalone agent locally with the packaged preflight command. Review the report in the browser without uploading it.
- Run one-time diagnostics on configured machine agents without approving a pairing or recording a sample.
- Separate connection, identity and measurement quality in Machines. Flag duplicate UUIDs before collecting data.
- Keep existing inventory agents, storage permissions and SQLite schema 6 unchanged.

## 0.15.0

- Add first-run instructions and simulated screenshots for Fleet, machine telemetry, setup and model loading. Move detailed configuration to the [operator guide](docs/guide.md).
- Register hosts and guests before adding a service, adopt a machine agent or start with a running Lemonade server.
- Review mutual TLS identity separately from registration. Keep existing storage bindings and operational permissions unchanged.
- Track scoped machine metrics independently of Lemonade for up to 24 hours. Display missing readings and interruptions explicitly.
- Keep telemetry history when linking services and suspend automatic sampling after a backup restore.
- Distinguish declared storage mappings from pool reports and unverified LUNs.

## 0.14.1

- Connect each current storage agent to the selected volume in Models → Storage. Links follow the diagram when it resizes or scrolls. Stale, conflicting or unverified reports do not draw a connection.
- Distinguish direct access to a shared model cache from views with local cache space in Storage and Models.

## 0.14.0

- Separate Machines from Settings. Follow per-instance CPU, memory and accelerator readings, including unassigned servers.
- Put Backends before Models and group local caches, mapped shares, LUNs and reporting appliances in Storage. Keep the NAS dashboard available for details.

- Use a desktop sidebar, a compact mobile menu and an administrator shortcut to add infrastructure.
- Guide NAS-first setup for standalone and bundled TrueNAS apps or existing SMB/NFS shares. Check configured inventory on demand without requiring telemetry, a portal or any inference server.
- Filter the model library and backend catalog by explicit workload labels. Inspect common runtimes, per-node service data and source-labelled machine, request and command history.
- Add administrator fleet setup for machine registration before Lemonade, read-only monitoring, multi-server adoption and NAS-first onboarding. Resume private drafts without storing keys or approvals.
- Test and preview explicit servers, confirm selected rows and retry partial failures. Reject duplicate normalized addresses on first import, add and edit while preserving legacy database entries.
- Show registered machines that still need a current server link. Add setup entry points for empty and existing fleets and an administrator node activity view.
- Exclude onboarding drafts from database copies and offer a post-restore review without re-enabling permissions. Flag existing duplicate server addresses for administrators.

## 0.13.1

- Fix missing capacity for nested TrueNAS datasets. Query configured dataset IDs and their ancestors for lock checks. Report incomplete coverage without inventing quota values.

## 0.13.0

- Add an optional administrator portal for the NAS companion. Review mounted model folders, identify NFS and SMB exports, choose a primary cache and set a display name.
- Add an administrator NAS dashboard with optional host reporting, 24-hour sample history, local alerts, repository comparisons and reviewed registry changes with undo. Inventory-only configurations remain supported.
- Give Backends its own page, retain per-server shortcuts and redirect the legacy Settings link. Cover navigation and NAS flows on desktop and mobile.

## 0.12.0

- Add a read-only Linux NAS companion and two TrueNAS Custom App templates for standalone and bundled installations.
- Check authenticated NAS inventory on demand under Settings → Storage, inspect mount capacity, compare directory observations with inventory agents and review recent checks. No new database schema or transfer permissions.

## 0.11.0

- Prepare a reproducible Linux x64 inventory-only agent archive with a manifest and SHA-256 checks. Distribution is unsigned and intended for lab use.
- Compare approved, observed and available versions. Review one certificate or package change at a time with fresh mutual TLS evidence.
- Show client, server and CA expiry, suspend and resume checks, record external revocations and inspect the last 100 agent events per machine.
- Support operator-assisted rollback with a separately pinned previous package. Preserve existing static bindings, SQLite schema 6 and the dependency set.

## 0.10.0

- Register machines independently of their server addresses, link multiple instances and distinguish guests from physical hosts.
- Pair manually installed, inventory-only agents through a separate mTLS configuration. Confirm the leaf fingerprint and recheck evidence before saving.
- Inspect existing static agents without changing their bindings. Review metadata changes and reported host memory under Settings → Machines.
- Retain SQLite schema 6 and the existing dependencies. Agent enrollment is optional.

## 0.9.0

- Filter model and runtime choices using target hardware evidence. Preserve diagnostics for unavailable or unknown runtimes.
- Register multiple cache roots, protocols and server views per storage pool in Settings. Compare declarations with read-only agent reports.
- Preview context and parallel request targets against reported llama.cpp launch options without changing workloads.
- Keep SQLite schema 6, existing agent permissions and the dependency set.

## 0.8.0

- Inspect volumes, selected server storage, agent readiness and scoped memory from Models. Export a resource snapshot or estimate memory demand.
- Review checkpoint metadata, logical aliases, incomplete file sets and placement restrictions without exposing checkpoint paths.
- Compare performance, balanced and storage-saving strategies. Inspect matched medians, excluded runs, read tests and copy payback.
- Protect production workloads in model placement and placement benchmarks. Keep SQLite schema 6 and existing storage permissions.

## 0.7.0

- Inspect shared and local repository views and scoped memory with an optional [storage agent](docs/storage-agent.md).
- Restrict downloads by server and checkpoint repository.
- Measure sequential and random reads separately from inference and record available Linux I/O counters.
- Stage and verify an approved repository before switching its view. Keep both copies for rollback.
- Reject ambiguous agent grants and unsafe cache entries. Block conflicting writes until a switch is confirmed.
- Keep SQLite schema 6 and existing permissions. Agent read tests and switches default to disabled.

## 0.6.0

- Browse server catalogs and manage registered downloads with per-server grants and capacity checks.
- Group shared download volumes and switch managed single-file GGUF routes after checksum verification.
- Compare real chat benchmark measurements by placement and profile, including estimated copy payback.
- Preview temporary llama.cpp context and parallel request settings.
- Record model operations in SQLite schema 6. Restore clears both new permissions.
- Read the [upgrade instructions](docs/guide.md#upgrading-to-060) and [storage requirements](docs/model-placement.md).

## 0.5.0

- Inspect all six local backend states and choose a runtime when loading a model.
- Preview, confirm and verify backend installation, updates and removal on up to ten servers.
- Track progress, pause or cancel downloads and reconnect to known jobs after restart.
- Compare two or three installed backends on an empty test server and review each measurement.
- Add backend history in SQLite schema 5. Restore disables backend management permissions.

- Inventory history no longer records the small changes in total disk space that pooled filesystems such as ZFS report all the time.

## 0.4.0

- Group and tag servers, then filter the fleet dashboard and inventory.
- Save monitoring templates and inspect differences against a server or template.
- Preview and confirm bulk label, required model, maintenance and model command operations.
- Track hardware and software changes in SQLite schema 4 and retain the latest snapshot offline.
- Review engine update flags and check stable Lemonade releases manually or daily with explicit opt-in.

## 0.3.0

- Compare fixed chat workloads on up to three idle servers and inspect separate test history.
- Schedule synthetic checks for a loaded chat model. Failures open critical incidents.
- Detect slower generation and first-token regressions with configurable, per-server thresholds.
- Show nearest-rank P95 and P99 for generation speed, first-token latency and successful test durations.
- Upgrade SQLite to schema 3 and disable scheduled inference on restore.

## 0.2.0

- Schedule verified SQLite backups daily or weekly in UTC. Rotate automatic copies separately from manual backups and catch up after downtime.
- View console health, database and disk usage, collector failures and notification attempts in Settings → Operations. Retry eligible failures with confirmation.
- Check liveness at `/health` or `/live` and readiness at `/ready`.
- Upgrade unversioned databases transactionally to schema version 2. Restoring to a separate file disables automatic backups.
- Run end-to-end Chromium tests locally and on GitHub Actions with simulated servers.

Before upgrading, keep a verified copy of the database. See [upgrade and rollback instructions](docs/guide.md#backup-and-restore).
