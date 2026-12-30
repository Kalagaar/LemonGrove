# Lemon Grove on TrueNAS

Target: TrueNAS Community Edition 25.10, as a Docker Compose [Custom App](https://apps.truenas.com/managing-apps/installing-custom-apps/). Use **Install via YAML**. These are operator templates, outside the TrueNAS catalog. Test with a disposable dataset before using live storage.

| Choose one | Contents | Exposure |
| --- | --- | --- |
| [companion.yaml](companion.yaml) | Inventory service for an existing Lemon Grove 0.12 console | TCP 9444, mutual TLS, restrict to that console |
| [bundle.yaml](bundle.yaml) | Independent console and companion containers | TCP 13400, HTTPS, restrict to administrators. The companion only joins the internal inventory network |

## Stage a release

Use a verified archive or a clean, reviewed release tree. For a source install copy the following **regular files** under a new version directory, preserving relative paths. No build, npm install, Docker socket or TrueNAS API token is needed.

- `0.12.0/companion/` contains `package.json`, `LICENSE.md` and `src/nas-companion.ts`.
- For the bundle, `0.12.0/console/` contains `package.json`, `LICENSE.md`, `src/` and `web/`.
- Keep the templates and examples outside both runtime mounts. Never copy a checkout with private files or dependencies into the app. For the packaged layout, run `sha256sum -c SHA256SUMS` in the extracted directory before editing anything.

Replace **every** example path under `/mnt/tank/apps/lemon-grove` and `/mnt/tank/models/hub`. Replace `192.0.2.10` with a management address assigned to the NAS. Provision paths first. The templates refuse to create absent bind sources. Use a reviewed Node 24 Bookworm Slim image (24.2 or newer). Pin its verified digest for repeatable deployments.

## Prepare access and TLS

1. Choose distinct, unprivileged UIDs and GIDs. Replace both example user settings as appropriate. Do not rely on UID 568 being exclusive. Give the companion only directory list/traverse on the selected hub. No model contents are needed. Check effective ACLs, including inherited rights. Exclude nested mounts, mounted snapshots and unrelated data. Use one read-only bind per hub.
2. Copy `nas.example.json` to `companion/config/nas.json` next to the version directory. Use stable IDs and only the actual export protocols. For each additional hub add one root and one read-only bind at `/inventory/<rootId>`. Use the same pool and dataset labels for multiple exports of the same storage. Mount the actual cache root, not a symlink view.
3. Put the server chain `nas.pem`, key `nas.key` and dedicated console client CA `console-ca.pem` in `companion/tls/`. Issue a server certificate for the NAS DNS name or, for the bundle, for DNS SAN `companion`. Only the console should have a client certificate from the trusted client CA. Keep CA private keys offline.
4. Copy `providers.example.json` to the console configuration as `providers.json`. For standalone mode replace the endpoint with the NAS HTTPS origin and set `LEMON_GROVE_NAS` to the provider file path **inside the console**. Mount `nas-ca.pem`, client chain `console.pem` and key `console.key` in its own TLS directory. Adjust paths in the provider file if needed. Restart the console to load changes.
5. For the bundle use `console/config/providers.json`, `console/tls/` and `console/config/fleet.json` from `fleet.example.json`. Set the actual console hostname in allowedHosts. Add the separate browser chain `web.pem` and key `web.key`. Keep `console/data/` private and writable only by the console. Start with an empty database or restore a verified offline backup. Never share a live database between consoles.

Keep each TLS directory readable only by its service. Configuration, runtime and model mounts must stay read-only. Neither container needs privileged mode or host networking.

## Install and verify

In Apps, open Discover Apps, then the menu and **Install via YAML**. Use a lowercase name such as `lemon-grove`. Paste the adapted manifest. Validate with `docker compose config --quiet` before submission. TrueNAS performs basic YAML validation. Review all bind sources, address restrictions and permissions separately.

For a new console use its private first-start log to set up the first administrator over HTTPS. Keep setup codes private. Under Settings → Storage, select **Check inventory**. Inspect every root under Shares. A running container alone does not prove access. For local diagnostics run `node src/nas-companion.ts inventory /config/nas.json` as the configured user in the companion container.

Use the same volume and root IDs in a node mapping. Reconcile compares one shared mapping per node against a unique pool/root pair across fresh providers and checks the protocol and agent mode. A label match cannot verify a physical path. For multiple appliances use unambiguous labels. The agent reports names and locations, not snapshot revisions. The console displays up to 100 comparisons per mapping and keeps 20 check summaries. Offline reports never substitute previous results. See the [protocol](../../docs/nas-protocol.md) for limits.

## Update or remove

Save the manifest, configuration, trust material and a consistent console backup privately. Stage a new version alongside the old one. Change the versioned bind sources and restart the app. Verify inventory and console access again. Revert to the earlier paths and compatible runtime if needed. Restore the matching database backup separately only after preserving newer data. For removal, detach the provider and restart the external console, then remove the app without deleting host datasets. Revoke its certificates. Never remove the model dataset.
