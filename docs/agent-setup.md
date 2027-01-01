# Stage a Linux machine agent and console identity

Use the verified [agent archive](agent-package.md) from 0.17.0 or later on **both**
sides. Run the helper on the Linux machine and on the Linux console host, outside
the running console. The same file is available in a source checkout. The command
does not install dependencies, contact a CA, start a service, change the firewall,
write console settings or approve a pairing.

## Prepare each side

Use Linux x64, Node.js 24.2 or newer in 24.x with TypeScript enabled, OpenSSL 3 at
`/usr/bin/openssl`, and local storage supporting hard links and private permissions.
Guided issuance uses Linux `/proc/self/fd`. Verify the archive digest independently,
extract into a new versioned directory and check `SHA256SUMS`. Keep that directory
read-only for the service and run the examples from there.

As the intended credential owner create a private parent directory on each host.
Use a trusted local path without symlinks. Keep the parent and stage directories
at mode 0700 and private keys at 0600. Use a fresh stage name per installation
or renewal. Never stage under a model share, the web root or source control.

```sh
umask 077
mkdir -m 700 "$HOME/grove-identities"
stage="$HOME/grove-identities/guest-01-v1"
```

Choose the exact agent DNS name or IPv4 address used in the console HTTPS endpoint.
Omit the scheme and port. Use the same host value on both sides. No DNS lookup
is needed. Keep the registered machine ID and UUIDv4 from the
[machine setup](machine-telemetry.md) separate from the certificate host.

## Choose issuance

### Guided dedicated roots

On the machine run

```sh
node src/agent-setup.ts init "$stage" agent guided guest.example.invalid
```

On the console host run

```sh
node src/agent-setup.ts init "$stage" console guided guest.example.invalid
```

Each side creates an independent P-256 key, a request and its own dedicated root
for a single leaf. The issued server certificate has an exact DNS or IP SAN and
serverAuth. The client certificate has clientAuth. The leaf lifetime is 365 days
and the root lifetime is 730 days. The temporary root signing key uses an unlinked
file descriptor. No reusable signing key is installed. Renewal generates a new root.

### Enterprise requests

Choose `enterprise` instead of `guided` on each side. Example for the machine

```sh
node src/agent-setup.ts init "$stage" agent enterprise guest.example.invalid
```

For the console use `console enterprise` with the same host. Submit only each
side's `request.csr` to your PKI through the approved channel. Require a non-CA
leaf, digital signature usage and exactly one EKU matching the role. Preserve
the exact server SAN. Wildcard matches and CN fallback are disabled.

Use separate dedicated trust roots per role. Any valid client of a trusted client
CA could otherwise reach the inventory listener. Do not use a general corporate
trust bundle. Confirm the issuing policy and the root fingerprint independently.
The helper accepts a PEM leaf followed by up to five intermediates in order, and
one separate self-signed PEM root. Import the response locally on each side

```sh
node src/agent-setup.ts issue "$stage" returned-chain.pem dedicated-root.pem
```

This checks local key matching, chain signatures, TLS purpose, host for the agent,
validity dates and OpenSSL authentication level 2. Check revocation and CA policy
externally. The helper does not query distribution points.

## Exchange public certificates

On each side run

```sh
node src/agent-setup.ts status "$stage"
```

The JSON state progresses from `csr` to `issued` to `ready`. Guided setup starts
at `issued`. The `local` and `peer` sections show the leaf `fingerprint` and
`issuerFingerprint` of the trust root as lowercase SHA-256 hex. The corresponding
`expires` and `issuerExpires` values use epoch milliseconds. Unavailable identities
are null. Review intermediate validity separately.

Transfer **only** `identity.pem` and `issuer.pem` from each side to the other.
Use authenticated transfer into separate incoming files. Never transfer the stage
directory or `identity.key`. Independently compare both fingerprints with the
originating operator. Set `PEER_ROOT_SHA256` to their verified issuer fingerprint.
Run on both hosts using the other side's public files

```sh
node src/agent-setup.ts trust "$stage" incoming/identity.pem incoming/issuer.pem "$PEER_ROOT_SHA256"
node src/agent-setup.ts status "$stage"
```

Compare the returned peer leaf fingerprint against the independent value again.
Stop on disagreement. The command validates and stores the peer chain for review
and the root for trust. Runtime TLS trusts the configured CA. The console separately
checks approved leaf pins. A ready stage is local evidence only.

## Activate manually

Use the existing [protocol 2 templates](machine-telemetry.md) with absolute paths
as seen by each process. For both roles set `key` to the local `identity.key`,
`cert` to the local `identity.pem` and `ca` to `peer-ca.pem`. Keep the server
and console files on their own hosts. For containers expose only the required
files read-only to the intended service UID. Never give the application signing
credentials. Append the console entry to the existing enrollment file without
replacing other entries.

Run the extracted agent as the intended service account with the prepared config

```sh
node src/agent.ts preflight /etc/grove/machine.json
```

Resolve failures, restrict ingress to the console and arrange the existing manual
start and console trust reload. Run diagnostics, verify the UUID and observed
fingerprints out of band and explicitly approve read-only pairing. No model or
storage grants are needed.

## Retry and renew

Repeat a command with the same arguments to finish an interrupted public import
or inspect an existing stage. Mismatched parameters, key changes and conflicting
certificates are rejected. Keep hidden stage records intact. Public files are
published individually with exclusive links. Do not activate a partially written
stage. After a crash inspect any private temporary directories locally and use a
fresh stage if consistency cannot be confirmed.

For rotation create a new sibling stage on the changing side. Preserve machine
and agent IDs. Trust the unchanged side's verified public pair there. On the
unchanged side reuse the original key and leaf and stage the replacement trust
in a new sibling directory

```sh
next="$HOME/grove-identities/guest-01-trust-v2"
node src/agent-setup.ts trust "$stage" incoming/identity.pem incoming/issuer.pem "$PEER_ROOT_SHA256" "$next"
```

Use the **new** independently verified peer root fingerprint. Rerun this command
to recheck the separate trust directory. Status on the original stage continues
to describe its original peer. Change only the unchanged side's CA path to
`peer-ca.pem` in the new directory. Coordinate the reload on both sides and
approve changed pins separately. A temporary outage is possible without an
externally planned trust overlap. Preserve the previous paths for rollback
while they remain valid and trusted. Never roll back to compromised credentials.
