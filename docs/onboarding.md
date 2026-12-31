# Add infrastructure to Lemon Grove

Use **+ Add** or **Fleet setup** as a console administrator. An empty fleet starts with **Set up your fleet**. Existing services keep their permissions. A viewer can monitor visible servers but cannot start setup.

## Choose a starting point

- **Start with a machine** opens the machine registry. Create a permanent identity for a physical machine, VM or container. Leave the instances empty if Lemonade is not installed yet. Record the parent host if known. Machines with missing links appear in setup. Install Lemonade independently before connecting its endpoint. The [agent guide](agent-onboarding.md) describes the optional inventory-only pairing procedure.
- **Monitor only** connects one Lemonade instance without an agent. Test the address, assign a name and indicate any production use. Provide an API key only for a trusted service over HTTPS. Confirm only after reviewing the address and reported version.
- **Adopt existing servers** accepts up to ten explicitly supplied addresses. Paste one HTTP(S) origin, hostname or IP per line and check the suggested names. Importing the list does not probe a network. Preview contacts those services. Select verified rows and confirm within two minutes. Confirmation rechecks selected services. Keep the remaining rows for correction or save a draft before leaving. Multiple instances on a single machine may have different ports. Assign each instance in Machines.
- **Start with storage** opens the NAS guide even without an inference server.

A newly adopted endpoint starts with commands, downloads, placement and backend control off. Setup does not install software or grant permissions. Two hostnames for the same service may look different. Resolve aliases before adoption. Exact normalized duplicates are rejected on new imports and changes. Review existing duplicates manually. Totals can count the same service twice until the duplicate is removed. Changing the address can invalidate agent links and permissions.

The console saves one server draft and one NAS bookmark per administrator for 24 hours. Save explicitly before leaving. Saving the server draft retains editable names, addresses and production labels. Do not put credentials in any of these fields. Enter API keys separately. They are never kept in a draft. A successfully added server may store its key in the private console database. A new review is required after resuming. Drafts are excluded from new database copies.

## Bring storage online

1. Open **Storage → Set up NAS**. Choose an existing Companion, a standalone [TrueNAS Custom App](../apps/truenas/README.md), a bundled console and Companion, or a mounted SMB/NFS share.
2. The NAS administrator chooses actual cache directories and read-only mounts. Share discovery does not authorize access. Keep keys, ACLs and mount operations outside the browser. The console administrator registers each provider through the private provider file and restarts the console after changing that file.
3. Reload providers, select the appliance and choose **Check read-only inventory**. This explicitly requests all configured inventories and relevant mapped agent reports. The console records the check. Browser access to the management portal is independent of console-to-Companion mTLS. Host telemetry is optional.
4. Review the selected roots and any incomplete results. Finish without a server if desired. A bookmark restores the guide step only. It never restores a successful check.
5. For each service, record the path visible to that service in **Settings → Storage**. A generic share without a Companion uses this registry after a server is present. A registry declaration alone cannot establish physical access. Inspect filters and local overrides before interpreting a missing directory. See the [NAS dashboard](nas-dashboard.md) for changing a primary cache and reviewing mappings.

## Daily operation

**Machines** groups per-instance readings by registered machine. An instance without a current link remains visible under Unassigned instances. Use **Settings → Machines** for registration, linking and agent lifecycle. A guest reading cannot establish the host total.

**Storage** takes a snapshot on entry and refresh. It reads the registry, requests metadata from configured storage agents and uses existing appliance telemetry. Open **NAS dashboard** on an appliance for metrics and explicit inventory checks. A node appears under a pool only when its registry endpoint is current and the reporting pool is unambiguous. Check the share status for evidence. A declared link cannot prove that a share is mounted.

In **Settings → Storage**, use Local for an independent disk, NFS or SMB for a file share, and iSCSI or Fibre Channel for a mounted LUN. Give each block volume its own ID and supply the mounted directory. A block declaration does not discover, connect, format or mount a device. Block mappings stay out of NAS comparisons and primary share changes. A reported cache and a declared path can refer to the same disk. Never sum their capacity.

The model library and backend manager use the same explicit model labels. Backend functions use fresh, unambiguous downloaded model entries for a matching recipe and any required backend. They describe workload evidence, not an exhaustive vendor capability matrix. Models known only to a remote catalog can appear in the model library without contributing to the downloaded inventory. All functions retains entries without a known label. The **Common runtimes only** filter intersects matching runtime names across the selected scope. Authorization and operation-specific checks still apply separately to every server.

Open a node's **Activity timeline** for a snapshot of recent request intervals, console commands and linked machine events. Machine events can concern other instances on that machine. Operating system and service log files are not collected. The reported RAM belongs to the environment visible to Lemonade. Do not sum guest and physical host measurements.

## Review a restored console

After restoring a snapshot to a new database, check **Fleet → Review restored settings**. Compare server addresses, identity, production dependencies, certificate trust and storage mappings with independent records. The checklist records administrator acknowledgement only. It cannot verify a remote identity or turn operations back on. Review notifications, scheduled backups, automation and permissions separately. Models and mount configuration are outside the database backup.
