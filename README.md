# Lemon Grove

A web console that shows several [Lemonade](https://github.com/lemonade-sdk/lemonade) servers in one place: what is
running, where, and how. This is an independent project, not affiliated with Lemonade's authors.

It can also load, unload and pin models, on the servers where you allow it. Early development.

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

| Setting | Meaning | Default |
|---|---|---|
| `listen.host`, `listen.port` | Where the console answers | `127.0.0.1`, `13400` |
| `tls.cert`, `tls.key` | The files (PEM) with the certificate and its key: the console then speaks HTTPS | none |
| `allowedHosts` | Names, besides `localhost` and IP addresses, by which browsers may reach it | none |
| `database` | History, settings, users and saved API keys. File mode 0600 on POSIX. On Windows, restrict the data folder and its files to the service account using NTFS permissions. | `data/fleet.db` |
| `pollSeconds` | How often each server is read, from 1 to 60 | `2` |
| `servers[].id`, `name`, `url` | The server; `id` holds only `a-z`, `0-9` and `-` | required, except `name` |
| `servers[].production` | What depends on this server; turns on the first three warnings | none |
| `servers[].apiKeyEnv` | The environment variable that holds the server's API key | none |
| `servers[].requiredModels` | Exact names of models expected in memory, e.g. `["Qwen3-4B", "Qwen3-Embedding-0.6B"]` | `[]` |

## Required models

In **Settings → Servers → Edit**, choose from the server's catalog or enter one model name per line.
The same editor is available under **Settings → Alerts**. Names are case-sensitive. Use the exact
name that appears under **Loaded models**. Clear the list to stop monitoring requirements on that server.

Each missing model raises its own Fleet warning, even if other models are loaded. A copy on disk alone
does not satisfy the requirement. The server page shows the current state of every required model.
An offline server has unknown model state until it answers again. Removing a requirement retires its
alert silently. No models are loaded or pinned automatically. The command preview warns before
unpinning, unloading or making room at the expense of a required model.

## Compare servers

Open **Models → Compare servers** and select a model. Order by median generation speed, median
time to first token, current queue for that model, or free GPU memory or RAM on the server.
The inventory below still shows all models. Historical samples remain visible when a server goes
offline or unloads the model. A dash means no measurement, including for unavailable live values.

Each retained reading with at least 16 output tokens and positive speed counts once. When several
answers finish together only the last has measurements. First-token times use the subset reporting
a nonnegative duration. The table shows both sample counts and flags speeds based on fewer than
five samples. Different prompts, settings and workloads can affect comparisons. The console sends
no benchmark requests. On integrated GPUs the memory figures can describe shared resources.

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
and only its dashboard warnings and webhook alerts pause. Open incidents stay open until a fresh reading
after maintenance confirms their status. No Lemonade command is sent.

Schedule a single window or repeat it daily or weekly. The start follows the browser's time zone at
creation, even after a restart. Times skipped by daylight saving are skipped for that occurrence.
A repeated clock time runs once, at its first occurrence. Durations use elapsed minutes.
Overlapping windows keep alerts paused until the last active window ends. **End now** ends all active
windows on that server and keeps future occurrences. **Cancel series** removes that schedule entirely.
The history records when the server enters and leaves maintenance.

## Webhook notifications

Set `LEMON_GROVE_WEBHOOK` in the console process environment to an HTTPS receiver and restart.
The example Compose file passes the variable through. For local tests only, HTTP on loopback works too.
Keep the URL private. It may contain a token and is never shown on the page.

In **Settings → Alerts** select rules for each server. **Send test** posts a test event even when
automatic delivery is off. Choose **Enable notifications** to send active alerts and subsequent changes.
The console does this with the browser closed. Pause delivery for 30 minutes, one hour or four hours
during maintenance. On resuming it checks the current state. Alerts that came and went during the pause are skipped.

The receiver gets a JSON POST like this. Times are Unix milliseconds.

    {"source":"Lemon Grove","t":1780000000000,"event":"opened","incident":{"node":"alfa","name":"Alfa","rule":"empty","opened":1780000000000,"message":"No model is loaded. The next request will wait while one loads."}}

An `unpinned` or `required` incident also has a `model`. A `resolved` event carries the original incident.
A `test` has no incident. Acknowledge with HTTP 2xx within five seconds. Redirects are refused.
After a failure the console rechecks outstanding conditions on a reading at least a minute later.
Successful openings survive restarts. A lost acknowledgement can cause a repeat.
Removing a server or deselecting a rule drops its incident without claiming a recovery.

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

- To the servers it sends only `GET` requests, except for the commands you give, and it is not a proxy: if it stops, your models keep answering.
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

The TLS tests require the OpenSSL command-line tool on PATH.

    npm ci
    npm run check    # type check and tests

## Licence

Copyright 2026 Kalagaar. Lemon Grove is under the [PolyForm Noncommercial License 1.0.0](LICENSE.md): you may use, change
and share it for any noncommercial purpose, such as at home, for study or research, or in a school, a charity or a public
institution. The source is public, but this is not an open source licence as the Open Source Initiative defines it.

**Any commercial use needs a separate, paid licence**: inside a company, in a product or in a service. To ask for one, open
an issue titled "Commercial licence"; do not write anything confidential there.

By proposing a change you agree that it is published under this licence, and that the author may also license it commercially.

Lemonade is a project of its own authors, under its own licence. Lemon Grove contains none of its code.
