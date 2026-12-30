# Model storage and placement

## API boundary

Lemon Grove targets the [Lemonade 2026.52.0 API](https://github.com/lemonade-sdk/lemonade/blob/v2026.52.0/docs/api/lemonade.md).
The [model listing](https://github.com/lemonade-sdk/lemonade/blob/v2026.52.0/docs/api/openai.md)
supports `show_all` and optional checkpoint paths. Downloads use the server's default cache.
A pull has no per-request destination. Changing `models_dir` affects the whole server.
The console leaves this setting alone. It never uses a delete followed by a pull to relocate files.

## Library and Downloads

1. Open **Settings → Servers → Edit**. Assign the same model volume ID to servers using
   one download directory. Choose distinct IDs for different volumes. Unknown IDs are kept separate.
2. Enable downloads only for the servers that should write there. Placement has a separate
   switch. Changing a server's name, URL, credential or production role clears both grants.
   A database restore clears them too.
3. In **Models → Library**, choose a server and search by model, type or recipe.
   Choose **Download**, review the size, free space and other users of that volume,
   then type the server name. Only eligible registered catalog entries with known size
   can be pulled. The console sends no custom definitions or backend arguments.
4. **Downloads** shows the server queue, including jobs from other clients. Pause or
   cancel a running model job by confirming its server. Request a paused model again
   from Library to let Lemonade retry it. A cancellation can leave partial files.
   A successful request is not proof of installation. Lemon Grove checks the catalog
   and records the outcome. Restarting the console resumes observation only.

Use one writer at a time per volume. The console checks running downloads on other servers
with the same volume ID. An unreachable peer prevents that check. Other clients can race
the check. Shared files may still require separate model registration on each node.
Storage groups disk readings by the configured IDs. It cannot discover mount identity,
quota or deduplication from Lemonade.

## Optional managed routes

This feature is for a trusted POSIX installation with a single writer. It supports a
**single regular GGUF** per model and a dedicated symbolic link per node. Split models,
multi-checkpoint bundles, directory models and registry-managed cache links are unsuitable.
The console and the model server must see the same absolute paths and effective file access.
Mount the relevant directories explicitly. A node's private disk must also be reachable
from the console. Without those mounts use declared benchmarks and manage files externally.

Use dedicated directories writable only by trusted operators and the service account.
Keep third-party writers out of them. Use the same UID for reading files created with
mode 0600. The destination filesystem must support hard links and the link directory must
support atomic rename. Stop external loads, background model management and competing
writers while switching. A check over HTTP cannot fence other clients.

1. Prepare an immutable, verified model file. Compute its SHA-256 independently.
   In the shared directory put a regular text file named `.lemon-grove-volume` containing
   the shared volume ID. In the local directory put a file of that name containing the
   server ID. Use different identifiers. Keep markers on the mounted volumes only.
2. Create a dedicated absolute symbolic link to the current file. Register that link as
   the model's checkpoint on the server. Confirm that `GET /v1/models?include_paths=true`
   reports the link itself as its only checkpoint, of type `main`. If Lemonade reports a
   resolved target, a different path, or multiple checkpoints, the switch is refused.
   Checkpoint paths are checked privately and omitted from management responses.
3. Set `LEMON_GROVE_PLACEMENT` to an operator-owned, read-only JSON file outside the
   repository. Replace the sample hash, URL, IDs and paths with actual values. Each URL
   must exactly match the normalized server URL in Settings.

```json
[
  {
    "node": "alpha",
    "url": "http://192.0.2.10:13305",
    "model": "user.chat",
    "volume": "library",
    "shared": "/srv/library/chat.gguf",
    "local": "/srv/alpha/weights/chat.gguf",
    "link": "/srv/alpha/routes/chat.gguf",
    "sha256": "0000000000000000000000000000000000000000000000000000000000000000"
  }
]
```

4. Start the console with the manifest, enable placement for this server, then open
   **Models → Distribution**. Select an unloaded model outside maintenance with no
   requirement or scheduled check. Review the current route, available space and other
   configured users of the shared file. Type the server name.
5. The console copies to an exclusive temporary file, verifies the source stream and
   the written file, and publishes it without replacing an existing file. An existing
   destination must match the pinned digest. After rechecking the checkpoint, grants,
   memory residency and mounts it replaces only the dedicated link. The original stays
   available. A switch updates the link for the next load. Verify the actual runtime
   after loading. To roll back, unload and switch back through Distribution.
6. If interrupted, inspect the link and the latest operation before retrying. A complete
   verified file or an unfinished temporary file can remain. No automatic cleanup,
   relocation replay or deletion of shared model files is performed.

## Comparing storage and execution profiles

Use an idle test server with model commands enabled. Load the same chat model and choose
**Models → Benchmark**. For a managed route the console checks the registered link.
Otherwise select the storage yourself. Record the runtime configuration in the profile
label, including cache condition and concurrent share readers if relevant.
The label describes the actual setup and never sets engine flags.

Each confirmation issues one streaming chat request with a fixed prompt, temperature zero
and at most 64 output tokens. A one-minute cooldown applies per server and model. Keep the
workload, weights, runtime, context and cache conditions consistent. Measure at least three
times on each path. The most recent successful sample selects the comparison group. It
requires matching execution fingerprints, profile labels and output counts of at least
16 tokens. Up to 15 matching samples per location are taken from the last 500 operations.
Median end-to-end rate includes the time to first token. The balanced suggestion favors
shared storage within 10% of the fastest median. Estimated payback divides measured local
copy and verification time by the per-request time saved, rounded up.

This measures inference after loading. It does not time the initial load, evict OS caches,
infer layer placement or measure network traffic. Storage streaming capability depends on
the recipe and hardware. Compare different MoE strategies as separate named experiments.
A storage recommendation for a measured model does not predict an unseen model's speed.
