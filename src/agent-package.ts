import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { agentVersion } from './agent-inventory.ts';

export type AgentPackage = {
  filename: string; version: string; target: 'linux-x64'|'win32-x64'; protocol: 1|2;
  sha256: string; size: number; signed: false; bytes: Buffer;
  detached?: {signer:string; signature:string};
};

const limit = 1024 * 1024;
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const json = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2) + '\n');
const semver = /^(?:0|[1-9]\d{0,4})\.(?:0|[1-9]\d{0,4})\.(?:0|[1-9]\d{0,4})$/;
const payload = ['package.json','LICENSE.md','src/agent.ts'] as const;
const helper='src/agent-setup.ts';

function read(path: URL | string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || !info.size || info.size > limit) throw Error();
    const data = Buffer.alloc(info.size);
    let at = 0;
    while (at < data.length) {
      const n = readSync(fd, data, at, data.length - at, null);
      if (!n) throw Error();
      at += n;
    }
    if (fstatSync(fd).size !== data.length) throw Error();
    return data;
  } finally { closeSync(fd); }
}

// A fixed ustar subset. Regular files only, no owner names, host paths or build timestamps.
function header(name: string, size: number) {
  const block = Buffer.alloc(512);
  const octal = (n: number, width: number) => n.toString(8).padStart(width,'0');
  block.write(name);
  block.write('0000644',100);
  block.write('0000000',108);
  block.write('0000000',116);
  block.write(octal(size,11),124);
  block.write('00000000000',136);
  block.fill(32,148,156);
  block.write('0',156);
  block.write('ustar',257);
  block.write('00',263);
  const sum = block.reduce((a,b) => a+b,0);
  block.write(octal(sum,6) + '\0 ',148);
  return block;
}
const padding = (size: number) => (512 - size % 512) % 512;

function build(version: string, license: Buffer, source: Buffer, setup?: Buffer, windows=false): AgentPackage {
  const names=[...payload,...(setup?[helper]:[]),'manifest.json','SHA256SUMS'];
  if (!semver.test(version) || !license.length || !source.length || setup?.length===0) throw Error();
  const target = windows?'win32-x64':'linux-x64', protocol = windows?2:1;
  const files = [
    json({ name: 'lemon-grove-agent', version, private: true, type: 'module', engines: { node: '24.x' } }),
    license, source, ...(setup?[setup]:[]),
  ];
  files.push(json({ format: 1, version, target, protocol, inventoryOnly: true, signed: false,
    distribution: windows?'Detached signature required':'Unsigned · lab only',
    files: files.map((bytes,i) => ({ name: names[i], size: bytes.length, sha256: hash(bytes) })) }));
  files.push(Buffer.from(files.map((bytes,i) => hash(bytes) + '  ' + names[i] + '\n').join('')));
  const blocks = files.flatMap((data,i) => [header(names[i]!,data.length), data, Buffer.alloc(padding(data.length))]);
  const bytes = Buffer.concat([...blocks, Buffer.alloc(1024)]);
  if (bytes.length > limit) throw Error();
  return { filename: 'lemon-grove-agent-' + version + '-' + target + '.tar', version, target, protocol,
    sha256: hash(bytes), size: bytes.length, signed: false, bytes };
}

export function agentPackage(): AgentPackage {
  const text = (relative: string) => Buffer.from(read(new URL(relative, import.meta.url)).toString('utf8').replaceAll('\r\n','\n'));
  try {
    return build(agentVersion(), text('../LICENSE.md'), text('./agent-inventory.ts'), text('./agent-setup.ts'));
  } catch { throw Error('Cannot build inventory agent package'); }
}

// Windows ships a single telemetry entry point. The Linux verifier always rebuilds
// Linux metadata, so even a five-member Windows archive cannot be a legacy rollback.
export function windowsAgentPackage(): AgentPackage {
  const text=(relative:string)=>Buffer.from(read(new URL(relative,import.meta.url)).toString('utf8').replaceAll('\r\n','\n'));
  try {
    return build(agentVersion(),text('../LICENSE.md'),text('./agent-windows.ts'),undefined,true);
  } catch { throw Error('Cannot build Windows machine agent package'); }
}

// Never extract or execute an input archive. Rebuild the complete expected byte stream,
// including every header, checksum, manifest field, padding byte and end marker.
export function verifyAgentPackage(bytes: Buffer, sha256: string): AgentPackage {
  try {
    if (!Buffer.isBuffer(bytes) || bytes.length > limit || typeof sha256 !== 'string' ||
        !/^[a-f0-9]{64}$/.test(sha256) || hash(bytes) !== sha256) throw Error();
    let offset = 0;
    const take = (name: string) => {
      const block = bytes.subarray(offset,offset+512);
      const size = parseInt(block.toString('ascii',124,135),8);
      if (!Number.isSafeInteger(size) || size <= 0 || size > limit || !block.equals(header(name,size))) throw Error();
      const start = offset + 512;
      offset = start + size + padding(size);
      if (offset > bytes.length) throw Error();
      return bytes.subarray(start,start+size);
    };
    const { version } = JSON.parse(take(payload[0]).toString('utf8'));
    if (typeof version !== 'string') throw Error();
    const license=take(payload[1]), source=take(payload[2]);
    // Historical five-file packages predate the local-only setup CLI.
    const setup=bytes.subarray(offset,offset+helper.length).equals(Buffer.from(helper))?take(helper):undefined;
    const expected = build(version,license,source,setup);
    if (!bytes.equals(expected.bytes)) throw Error();
    return expected;
  } catch { throw Error('Agent package integrity or format check failed'); }
}

export function previousAgentPackage(path: string, sha256: string): AgentPackage {
  try {
    const previous = verifyAgentPackage(read(path),sha256);
    const current = agentVersion().split('.').map(Number);
    const prior = previous.version.split('.').map(Number);
    const first = current.findIndex((part,i) => part !== prior[i]);
    if (first < 0 || current[first]! <= prior[first]!) throw Error();
    return previous;
  } catch { throw Error('Check previous agent package, version and trusted SHA-256'); }
}
