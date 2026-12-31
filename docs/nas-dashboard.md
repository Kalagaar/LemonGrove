# NAS dashboard and local selection

Use the administrator **Storage → NAS dashboard** page to review an appliance. **Settings → Storage** retains the cross-server registry and inventory checks. An existing inventory-only companion requires no new ports, credentials or background queries. The optional [TrueNAS portal](../apps/truenas/README.md) runs separately and accepts a dedicated administrator client certificate. The console never forwards its credentials or the browser's certificate.

## Enable reporting on a test appliance

1. Configure the [companion extensions](nas-protocol.md) on an isolated appliance. Bind each allowed hub read-only. Check each declared pool and dataset against the source actually mounted. Give only the companion a read-only API credential if host discovery is needed. A portal without host access can still select configured mounts.
2. Keep the console inventory listener restricted to the console. Limit the optional portal listener to the management network and test its separate trust chain. Confirm the selected roots and primary in the portal. A change persists only companion preferences in its own state directory.
3. In the console JSON file named by `LEMON_GROVE_NAS`, add `"telemetry": true` only for companions that support `/v1/status`. Optionally add an HTTPS portal origin for a direct browser link. Example for one appliance follows.

```json
[
  {
    "applianceId": "nas-01",
    "endpoint": "https://nas.example.org:9444",
    "ca": "/tls/nas-ca.pem",
    "cert": "/tls/console.pem",
    "key": "/tls/console.key",
    "telemetry": true,
    "portal": "https://nas.example.org:9445"
  }
]
```

4. Restart the test console. Check reported identity, pool health and dataset quota against TrueNAS. Confirm the intended interface and units under **Metrics**. Use **Check inventory** for directory observations. Refreshing the dashboard reads console state and does not request an inventory scan.
5. For rollback restore the previous provider file before restarting an older console. Keep a backup of the database and companion preferences. Removing both optional provider keys stops new reporting on the next console start.

## Reading the evidence

- The console requests status at startup and once per minute for enabled appliances. Missing data stays unknown. A status or sample older than two minutes loses its live designation. Metrics describe the NAS host. Filesystem capacity from a mount, dataset quota and physical pool capacity can overlap.
- The console keeps the latest observed sample in each five-minute interval over 24 hours, up to 289 samples per appliance. Use the chart or arrow keys to inspect history. Gaps are possible. Thresholds concern free pool space, default 15 percent. Alerts also report degraded or faulted pools, unavailable status and delayed metrics. The last 50 alert transitions stay local. No delivery channel is invoked.
- Samples, transitions and thresholds use the existing SQLite settings store. Pruning occurs on collection. Disabled or removed providers can leave saved settings behind. Keep appliance IDs stable and unique. Protect database backups accordingly.
- Directory and link comparisons cannot prove content equality or the configuration of a filtered view. A missing name can be intentional. Check the actual filter and any local copy before changing a mapping.

## Reviewing registry labels

Keep both roots selected on the same pool. Review the affected server names, protocols and paths against the actual mounts. The console checks recent complete inventories and agent evidence, then offers a single-use preview valid for 60 seconds. Confirming updates only the registry root label. No mount, service, transfer grant or model changes. When the evidence is ambiguous, review Storage manually.

The last change can be reviewed for undo within ten minutes in the same session and console process, provided the registry and primary are still compatible. Repeat the inventory check after confirmation. A changed registry, expired preview or changed inventory can require a new review.
