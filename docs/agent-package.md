# Manual inventory agent package

For Windows 11 x64 use the [separate signed Windows agent](windows-agent.md). The installation steps below apply to Linux.

**Unsigned by default · lab only.** The console builds an uncompressed tar archive for Linux x64 and
Node.js 24 with TypeScript support and `import.meta.main` (24.2 or newer in the 24 series).
Install Node separately. The archive has no installer or command runner. Permanent installation on
Debian or Ubuntu requires a [separately trusted local helper](agent-service.md) and a verified signature. Windows and ARM hosts cannot run this distribution.
Existing static storage bindings remain separate. Leave their deployments unchanged.

## Verify the download offline

Use HTTPS or a trusted loopback context for the browser digest check.
Download the package as an administrator in Machines → Connect agent or Machines → Manage. Obtain the expected
lowercase SHA-256 digest independently from a trusted release operator. Comparing a file
only to a hash from the same download page cannot authenticate the publisher.

The current package contains six regular files. The console builds `package.json` from
the release version, includes `LICENSE.md`, and ships the inventory module as
`src/agent.ts`. An independent [setup helper](agent-setup.md) is shipped as
`src/agent-setup.ts` for local use only. The service never loads the helper.
Historical five-file archives remain usable for a verified rollback.
The two remaining files are `manifest.json` (format 1, target, version,
protocol, inventory-only policy and payload sizes and hashes) and `SHA256SUMS` (payloads
and manifest). Fixed order, permissions, timestamps and LF line endings make the same
inputs reproducible. The archive digest covers the entire tar including its headers.

In a private staging directory, set `EXPECTED_SHA256` to the independently verified digest.
Use an empty, version-specific extraction directory. Stop on any failed step.

```sh
set -eu
archive=lemon-grove-agent-0.19.0-linux-x64.tar
printf '%s  %s\n' "${EXPECTED_SHA256:?Missing trusted digest}" "$archive" | sha256sum --check -
tar -tf "$archive"
mkdir -m 750 agent-0.19.0
tar --no-same-owner -xf "$archive" -C agent-0.19.0
(cd agent-0.19.0 && sha256sum --check SHA256SUMS && cat manifest.json)
node --version
```

For additional provenance, a release operator can sign the exact archive outside the
console using a separate signing system. For example, with a detached RSA/SHA-256
signature and an independently trusted public key, run the following command after the
archive hash check and before extraction.

```sh
openssl dgst -sha256 -verify release-public.pem -signature "$archive.sig" "$archive"
```

Keep all signing secrets outside the application. Export the exact archive from a trusted release tree in a clean directory with Node.js 24.

```sh
node --input-type=module -e "import {agentPackage} from './src/agent-package.ts'; import {writeFileSync} from 'node:fs'; const p=agentPackage(); writeFileSync(p.filename,p.bytes,{flag:'wx'}); console.log(p.sha256)"
```

Sign these exact bytes offline using RSA PKCS#1 v1.5 with SHA-256. Set
`LEMON_GROVE_AGENT_SIGNER` to the operator-pinned RSA public SPKI PEM file
and `LEMON_GROVE_AGENT_SIGNATURE` to the binary signature file, both read-only.
Restart the console to load the matching pair. A partial or invalid pair blocks startup.
Leave both unset for manual lab use. The internal manifest remains unsigned.
The console offers a separate .sig download after successful verification.
Compare the SHA-256 fingerprint of the DER SPKI through an independent channel
and provision the same public key separately on the host. A signature authenticates
a release archive only. It cannot prove which code is currently running.

## Install and associate

For a machine without Lemonade or storage use [machine telemetry](machine-telemetry.md).
The manifest retains protocol 1 as the baseline for archive compatibility. Starting with
0.15.0 the same inventory-only executable supports a separate protocol 2 configuration.
From 0.16.0, use the [local preflight](machine-telemetry.md#local-preflight)
before starting a protocol 2 service. Run it from the verified extracted directory
as the intended service account. It has no remote RPC equivalent.
Choose one mode per installation. Do not roll back a machine agent to an inventory-only
protocol 1 release. The following installation example is for the original node mode.

1. Place the verified directory on the target under administrator ownership. Give the
   dedicated service account read and traversal access only. Keep the prior directory.
2. Follow [inventory-only onboarding](agent-onboarding.md) to prepare a private JSON
   configuration, dedicated client and server trust, a restricted listener and read-only
   storage access. The machine ID is mandatory. Keep `models` empty and `reads` and
   `moves` false. The package rejects additional configuration fields.
3. From the extracted directory run the local check as the service account. Review
   identity, version, inventory completeness, storage and scope. Output can contain
   private repository names. Start the listener manually or through your service manager.

```sh
node src/agent.ts inventory /etc/grove/alpha-inventory.json
node src/agent.ts serve /etc/grove/alpha-inventory.json
```

4. Verify the observed identity and server leaf fingerprint independently before
   approving the pairing. Protocol 1 accepts only inventory for the configured node.
   The reported version comes from the installed package at process startup. A version
   string alone does not attest the running files. Retain the verified archive digest.

## Updates and certificate rotation

Stage each release separately. Stop the old process, switch the service to the verified
directory, restart and inspect before approving the new version. Keep the previous pin
until the review completes. Investigate an unexpected identity or certificate change
separately from an upgrade.

The console reads the client certificate, key and server CA bundle at startup. The
agent reads its server credentials and trusted client CA at startup. Check both leaf
expiry dates. The CA date is the earliest expiry in the console's server trust bundle,
which can include unused roots. It says nothing about the agent's client CA. Local
client metadata can remain visible during a failed connection.

Provision replacements externally. For planned CA rollover, provision overlapping trust
first, restart the affected processes, replace leaf certificates and matching keys,
restart again, and verify mTLS. Confirm the new server fingerprint through an independent
channel. Remove retired trust and restart after validation. If a key is compromised,
isolate access and follow the issuing authority's revocation procedure. Suspension and
forgetting a pairing affect the console only. Neither stops the service nor revokes a
certificate.

## Rollback and removal

A trusted operator may provision a previous local archive and its independently pinned
SHA-256 at console startup. Both values belong in protected operator configuration.
The loader requires a regular file up to 1 MiB, a strictly older numeric version, the
same five-file canonical format and matching hashes. It validates bytes without
extracting or executing them. The digest pin is the trust decision for older code.
The first package release has no earlier official archive in this format. Retain a
known-good installation independently.

For manual rollback, stop the new agent and restore the previous verified directory
and compatible configuration. Retain current valid credentials. Restart and reverify
identity, certificate, version and inventory before approving the rollback. If no trusted
previous package exists, leave access suspended until a verified installation is available.

To uninstall, suspend console access, stop and disable the service, remove the enrollment
entry and restart the console. Forget the pairing when appropriate. Retire certificates
and credentials externally, then remove only the dedicated agent installation and service
configuration. Leave model repositories, shared mounts and other bindings untouched.
