# Lemon Grove

Monitor [Lemonade](https://github.com/lemonade-sdk/lemonade) servers from one console. See which models are answering, where memory is running low and which services need attention.

**0.19.0** · [Monitor a Windows 11 x64 machine](docs/windows-agent.md) before installing Lemonade. Run a signed, read-only agent manually and inspect CPU, memory, a fixed local volume and an optional network adapter.

Open **Storage** to see how agents report shared volumes and local caches. Select a share to inspect the mapped servers, then open a node or its NAS dashboard.

[Run a permanent machine agent on Debian or Ubuntu](docs/agent-service.md) with a signed archive, local systemd controls and read-only reporting. Check service status and boot changes separately from authenticated telemetry.

Use **Machines → Manage** to manage the selected machine and return to its telemetry. [Set up a Linux machine](docs/machine-telemetry.md) with a guided local installation or adopt its existing agent. Choose [dedicated issuers or enterprise PKI](docs/agent-setup.md), check both fingerprints and track renewals under Machines → Certificates. Private keys stay on their respective systems.

![Fleet showing a missing required model, live resource usage and request progress](docs/fleet.png)

*All screenshots show the 0.18.0 interface with simulated machines and workloads.*

## Install

Clone the project and run **one** of the options below from the repository root. Start in a fresh directory. If you already have a console, [back up its database](docs/guide.md#backup-and-restore) and keep your existing configuration.

```sh
git clone https://github.com/Kalagaar/LemonGrove.git
cd LemonGrove
```

### Docker Compose

With Docker Engine and Compose v2 installed, save this as `fleet.json` next to `compose.example.yaml`. The console listens inside the container and the example publishes the port only on the host’s loopback interface.

```json
{"listen":{"host":"0.0.0.0","port":13400},"servers":[]}
```

```sh
docker compose -f compose.example.yaml up -d --build
docker compose -f compose.example.yaml logs lemon-grove
```

Compose stores the database in a named volume. Use an address reachable from the container when adding a server.

### Node.js

Use Node.js 24 or later. Save the following as `fleet.json` for a local console. The runtime has no npm dependencies.

```json
{"listen":{"host":"127.0.0.1","port":13400},"servers":[]}
```

```sh
node src/main.ts
```

### First sign-in

Open [http://127.0.0.1:13400](http://127.0.0.1:13400) on the same computer. Use the one-time code from the terminal or container logs to create the first administrator. Configure [HTTPS](docs/guide.md#https) before allowing network access.

**Just exploring?** With Node.js installed, run `node test/demo.ts` instead of starting the console. Open the same URL and sign in with `demo` / `lemonade-demo`. The demo runs in memory with simulated servers. The machine agent shown below requires separate setup.

## Set up your fleet

Open **Fleet setup** or **+ Add**. Choose the starting point that matches your environment.

| Starting point | First step |
|---|---|
| A new machine | Register the host, VM or container. Pair an [optional machine agent](docs/machine-telemetry.md) or link a service later. |
| One running server | Choose **Monitor only** and check its Lemonade URL. No agent is required. |
| Several running servers | Choose **Adopt existing servers**, preview up to ten addresses and confirm the reachable ones you want. |
| Shared models | Choose **Start with storage** and follow the [TrueNAS Companion guide](apps/truenas/README.md) for read-only inventory. |

![Machines displaying a connected host with no linked Lemonade service and 15 minutes of CPU readings](docs/machines.png)

The standalone agent targets Linux x64 and Windows 11 x64 with Node.js 24.2 or newer in the 24 series. Administrators install it manually and verify its identity over mutual TLS. A gap in the chart means a measurement is missing.

<details>
<summary>See all four setup paths</summary>

![Fleet setup offering machine registration, adoption, monitoring and NAS setup](docs/onboarding.png)

</details>

## Daily operations

- **Machines and Fleet** separate host readings from service activity. [Review onboarding and permissions](docs/onboarding.md) before enabling commands.
- **Backends and Models** show installed runtimes and model availability. [Compare performance](docs/guide.md#compare-servers) and preview the impact of loading a model.
- **Storage** connects [storage inventories](docs/storage-agent.md) to the [NAS dashboard](docs/nas-dashboard.md). A mapping alone grants no file access.
- **History, Availability and Incidents** help trace an outage, schedule maintenance and [route notifications](docs/guide.md#notification-channels).

<details>
<summary>Preview a model load before confirming</summary>

![Load preview for Qwen3-4B with memory estimates and a warning about affected models](docs/load.png)

</details>

## Roadmap

The next priorities are agent lifecycle validation, assisted Lemonade installation and hardware-aware backend selection. Longer term, a scheduler could recommend where to run a model using available capacity and workload constraints. These are plans and may change.

[Operator guide](docs/guide.md) · [HTTP API](docs/api.md) · [Development](docs/guide.md#development) · [Changelog](CHANGELOG.md) · [Security](SECURITY.md)

## Licence

Lemon Grove is independent of the Lemonade project. [PolyForm Noncommercial 1.0.0](LICENSE.md) applies. Commercial use requires a [separate licence](docs/guide.md#licence).
