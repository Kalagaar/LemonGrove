# Monitor a Windows 11 x64 machine

An administrator can register a Windows host or VM in Machines before installing
Lemonade. The standalone agent runs in the foreground as a standard user. It
provides read-only protocol 2 telemetry over mutual TLS. Closing the window,
logging out or restarting Windows requires another manual start. Console
suspension pauses collection but leaves the local process running.

## Publish the Windows catalog locally

From the exact console release source with Node.js 24, build the deterministic
Windows archive in an empty output location. For example, from the project root
on a trusted build machine run the following command once.

```sh
node --input-type=module -e "import {windowsAgentPackage} from './src/agent-package.ts'; import {writeFileSync} from 'node:fs'; const p=windowsAgentPackage(); writeFileSync(p.filename,p.bytes,{flag:'wx'}); console.log(p.filename,p.sha256)"
```

Have the release operator sign the **exact tar bytes** externally with RSA
PKCS#1 v1.5 and SHA-256, using a key of at least 2048 bits. Keep the signing
private key out of the console, package and guest. Configure two read-only
files on the console and restart it.

| Variable | Local file |
| --- | --- |
| `LEMON_GROVE_WINDOWS_AGENT_SIGNER` | Independently trusted public key in SPKI PEM |
| `LEMON_GROVE_WINDOWS_AGENT_SIGNATURE` | Binary detached signature for this release |

The console rebuilds and verifies the archive at startup. A missing or
incorrect signature leaves the Windows catalog empty. The Linux catalog,
existing approved sampling and machine registration remain independent.
Only the current signed Windows version is available for new associations.
The inner manifest remains unsigned. The detached signature covers it.

## Register and prepare the PC

1. Register a Windows machine, select physical host or VM and record its machine
   ID. Use Windows 11 x64, Windows PowerShell 5.1 and Node.js 24.2 or newer in
   24.x with TypeScript enabled. ARM64 and Server editions are outside this scope.
2. Obtain the Windows archive, binary signature and trusted release public key.
   Compare the SHA-256 of the public key's DER SPKI and archive with the release
   operator over an independent channel. The following PowerShell example uses
   Node to verify the signature before extraction. Stop on any mismatch.

   ```powershell
   $archive = 'lemon-grove-agent-0.19.0-win32-x64.tar'
   Get-FileHash -Algorithm SHA256 $archive
   node -e "const fs=require('node:fs'),c=require('node:crypto'),p=process.argv[1],key=c.createPublicKey(fs.readFileSync('release-public.pem')); console.log(c.createHash('sha256').update(key.export({format:'der',type:'spki'})).digest('hex')); if(!c.verify('sha256',fs.readFileSync(p),key,fs.readFileSync(p+'.sig'))) process.exit(1)" $archive
   if ($LASTEXITCODE -ne 0) { throw 'Signature verification failed' }
   ```

   Extract into a fresh trusted local directory after the independent comparison.
   Expect only `package.json`, `LICENSE.md`, `src/agent.ts`, `manifest.json`
   and `SHA256SUMS`. Check the manifest target `win32-x64` and protocol 2.
   Keep the code read-only during operation. For adoption, verify the original
   archive and installed files. If uncertain, re-extract the verified archive
   in a fresh directory, keeping the identity separate.
3. For a new installation generate a unique lowercase UUIDv4 locally with
   `node -p "require('node:crypto').randomUUID()"`. Preserve it on updates.
   A clone needs a new registration, UUID, key and certificate. When adopting
   the same agent, retain its existing identifiers and trusted certificates.
4. Provision the private keys independently on their respective systems using
   your approved PKI. Use a dedicated client CA on the PC and a server CA on
   the console. The agent leaf must have a SAN covering the exact endpoint
   used by the console. Use server and client authentication roles respectively.
   Keep local unencrypted PEM keys protected by NTFS. Exchange only public
   materials. No certificate issuance or private key entry runs in the browser.
5. Prepare a private local folder outside the archive. Restrict its ACL and
   the configuration and PEM files to the intended user, SYSTEM and local
   Administrators. Remove broad inherited access before adding any sensitive
   material. Use an owner in this same set. Protect the entire directory tree
   against replacement. No junctions, symbolic links, network drives or UNC
   paths. Use a private LAN address reachable from the console only.

## Configure and run

Example `C:\Grove\machine.json` in UTF-8. Replace all example identities and
addresses. Use `host` for bare metal and `vm` for a guest. Select one fixed
local volume by drive letter. Omit `interface` to disable network readings.

```json
{
  "protocol": 2,
  "machine": "workstation",
  "agentId": "c305cc32-b99f-4425-a9e1-aa807a3c6bfc",
  "scope": "vm",
  "volume": "C",
  "interface": "Ethernet",
  "bind": "192.0.2.10",
  "port": 9443,
  "ca": "C:\\Grove\\client-ca.pem",
  "cert": "C:\\Grove\\server.pem",
  "key": "C:\\Grove\\server-key.pem"
}
```

Run from the extracted directory in a non-elevated PowerShell window.

```powershell
$report = node .\src\agent.ts preflight C:\Grove\machine.json | ConvertFrom-Json
$report.checks | Format-Table id,state,observed,remediation
if ($LASTEXITCODE -ne 0) { throw 'Correct the failed check and retry' }
node .\src\agent.ts serve C:\Grove\machine.json
```

Preflight opens no listener. It checks the platform, local access, configuration,
TLS material, fixed drive and optional counters. It cannot prove network reachability
or client trust. Serve repeats the checks. The agent invokes a fixed local Windows
PowerShell query for drive type and capacity, the selected interface and startup
checks. If policy prevents local queries, consult the administrator. The agent
never accepts commands or sensor selections from a remote caller.

## Enroll and verify

Add one entry to the JSON array referenced by `LEMON_GROVE_ENROLLMENT` on
the console and restart the console to load it. Keep the client key there.

```json
[{
  "machine": "workstation",
  "agentId": "c305cc32-b99f-4425-a9e1-aa807a3c6bfc",
  "endpoint": "https://192.0.2.10:9443",
  "ca": "/config/windows/server-ca.pem",
  "cert": "/config/windows/client.pem",
  "key": "/config/windows/client-key.pem"
}]
```

Compare the UUID and both SHA-256 leaf fingerprints independently. Run this
command locally on each side with its own public leaf certificate.

```sh
node -e "console.log(new (require('node:crypto').X509Certificate)(require('node:fs').readFileSync(process.argv[1])).fingerprint256)" server.pem
```

Use the matching Windows package digest and confirm within two minutes.
The console takes a fresh reading during confirmation. A changed identity,
expired proof or different platform requires a new verification. Approving
an archive records the operator's digest and does not attest the running
binary. No telemetry is stored by a standalone diagnosis.

Check two consecutive readings about 30 seconds apart. CPU and optional
adapter byte rates use deltas. First samples, counter resets and gaps longer
than 90 seconds leave rates unknown. RAM and fixed volume usage are reported
in bytes. RAM capacity is the memory visible to Windows. It can be lower
than installed memory when, for example, firmware reserves RAM for a GPU.
No adapter name or path is transmitted. An unavailable selected
adapter allows partial telemetry. Missing disk data after startup leaves a
gap. After changing configuration or certificates restart the local process
and review any changed pins. Stop with Ctrl+C. Forgetting a pairing and
revoking a certificate are separate actions.

No Windows service, automatic startup, remote installation, SMB inventory,
GPU/NPU reporting, block I/O rates, storage grants or model operations are
included. Existing Linux service reports and Linux archives remain Linux-only.
