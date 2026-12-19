/**
 * Built-in zip / tar.gz implementation using only Node.js (zlib), run as a
 * child process like the external archivers so timeouts and output limits
 * apply the same way:
 *
 *   node archive-cli.js create  <zip|tar.gz> <archive> <source>
 *   node archive-cli.js extract <zip|tar.gz> <archive> <destination>
 *   node archive-cli.js list    <zip|tar.gz> <archive>
 *
 * It is the primary backend on Windows, where System32\tar.exe mangles or
 * crashes on non-ASCII names, and the last-resort fallback elsewhere.
 * Names are stored as UTF-8 (zip: language-encoding flag; tar: PAX headers).
 * Archives are processed in memory; zip64 is not supported.
 *
 * Extraction is defensive: entries with absolute paths or ".." are refused,
 * nothing is written through symlinks, and symlink entries are created last
 * and only when they point inside the destination.
 */
import {
  chmodSync, closeSync, createReadStream, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync,
  readlinkSync, realpathSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join, relative, resolve, sep, isAbsolute } from 'node:path';
import { createGunzip, deflateRawSync, gunzipSync, gzipSync, inflateRawSync } from 'node:zlib';

type EntryType = 'file' | 'dir' | 'symlink';

interface Entry {
  name: string;
  type: EntryType;
  mode: number;
  mtime: Date;
  data: Buffer;
  /** symlink target */
  link?: string;
}

class ArchiveError extends Error {}

// ─── helpers ────────────────────────────────────────────────

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Code page 437 for bytes 0x80-0xFF (zip names without the UTF-8 flag). */
const CP437 =
  'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ ';

function decodeCp437(buf: Buffer): string {
  let out = '';
  for (const b of buf) out += b < 0x80 ? String.fromCharCode(b) : CP437[b - 0x80];
  return out;
}

/** Collect the source tree; names are relative to the source's parent, with "/". */
function collect(source: string): Entry[] {
  const entries: Entry[] = [];
  const base = dirname(source);
  const walk = (abs: string) => {
    const info = lstatSync(abs);
    const name = relative(base, abs).split(sep).join('/');
    const common = { mode: info.mode & 0o7777, mtime: info.mtime };
    if (info.isSymbolicLink()) {
      entries.push({ ...common, name, type: 'symlink', data: Buffer.alloc(0), link: readlinkSync(abs) });
    } else if (info.isDirectory()) {
      entries.push({ ...common, name: name + '/', type: 'dir', data: Buffer.alloc(0) });
      for (const child of readdirSync(abs).sort()) walk(join(abs, child));
    } else if (info.isFile()) {
      entries.push({ ...common, name, type: 'file', data: readFileSync(abs) });
    }
  };
  walk(source);
  return entries;
}

// ─── zip ────────────────────────────────────────────────────

function dosDateTime(d: Date): { time: number; date: number } {
  const year = Math.max(1980, d.getFullYear());
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

function writeZip(entries: Entry[]): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf-8');
    const raw = e.type === 'symlink' ? Buffer.from(e.link!, 'utf-8') : e.data;
    const deflated = raw.length ? deflateRawSync(raw) : raw;
    const useDeflate = deflated.length < raw.length;
    const body = useDeflate ? deflated : raw;
    const crc = crc32(raw);
    const { time, date } = dosDateTime(e.mtime);
    const typeBits = e.type === 'dir' ? 0o040000 : e.type === 'symlink' ? 0o120000 : 0o100000;
    const external = (((typeBits | (e.mode || (e.type === 'dir' ? 0o755 : 0o644))) << 16) | (e.type === 'dir' ? 0x10 : 0)) >>> 0;
    if (offset > 0xfffffffe || body.length > 0xfffffffe) throw new ArchiveError('archive too large (zip64 is not supported)');

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(useDeflate ? 8 : 0, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    parts.push(local, name, body);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE((3 << 8) | 20, 4); // made by Unix: external attrs carry the mode
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(useDeflate ? 8 : 0, 10);
    cd.writeUInt16LE(time, 12);
    cd.writeUInt16LE(date, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(body.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt32LE(external, 38);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, name);
    offset += local.length + name.length + body.length;
  }
  const cdBuf = Buffer.concat(central);
  if (entries.length > 0xfffe) throw new ArchiveError('too many entries (zip64 is not supported)');
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cdBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cdBuf, end]);
}

/** Central directory + end record of a zip file, read without loading the whole archive. */
function zipDirectory(file: string): Buffer {
  const fd = openSync(file, 'r');
  try {
    const size = fstatSync(fd).size;
    const tailLen = Math.min(size, 65557);
    const tail = Buffer.alloc(tailLen);
    readSync(fd, tail, 0, tailLen, size - tailLen);
    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) throw new ArchiveError('not a zip file (end of central directory not found)');
    const cdSize = tail.readUInt32LE(eocd + 12);
    const cdOffset = tail.readUInt32LE(eocd + 16);
    if (cdOffset === 0xffffffff) throw new ArchiveError('zip64 archives are not supported');
    // Rebuild a small buffer laid out like a zip: central directory, then the end record
    const cd = Buffer.alloc(cdSize);
    readSync(fd, cd, 0, cdSize, cdOffset);
    const end = Buffer.from(tail.subarray(eocd, eocd + 22));
    end.writeUInt32LE(0, 16);
    return Buffer.concat([cd, end]);
  } finally {
    closeSync(fd);
  }
}

function readZip(buf: Buffer, withData: boolean): Entry[] {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new ArchiveError('not a zip file (end of central directory not found)');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  if (p === 0xffffffff || count === 0xffff) throw new ArchiveError('zip64 archives are not supported');
  const entries: Entry[] = [];
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new ArchiveError('corrupt central directory');
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const madeBy = buf.readUInt16LE(p + 4) >> 8;
    const external = buf.readUInt32LE(p + 38);
    const localOffset = buf.readUInt32LE(p + 42);
    const nameBuf = buf.subarray(p + 46, p + 46 + nameLen);
    const name = (flags & 0x0800 ? nameBuf.toString('utf-8') : decodeCp437(nameBuf)).replace(/\\/g, '/');
    p += 46 + nameLen + extraLen + commentLen;

    const unixMode = madeBy === 3 ? external >>> 16 : 0;
    const isLink = (unixMode & 0o170000) === 0o120000;
    const isDir = name.endsWith('/') || (unixMode & 0o170000) === 0o040000 || (madeBy !== 3 && (external & 0x10) !== 0);
    let data = Buffer.alloc(0);
    if (withData && !isDir) {
      if (buf.readUInt32LE(localOffset) !== 0x04034b50) throw new ArchiveError(`corrupt local header for ${name}`);
      const start = localOffset + 30 + buf.readUInt16LE(localOffset + 26) + buf.readUInt16LE(localOffset + 28);
      const body = buf.subarray(start, start + csize);
      if (flags & 0x1) throw new ArchiveError(`encrypted entry not supported: ${name}`);
      if (method === 0) data = Buffer.from(body);
      else if (method === 8) data = inflateRawSync(body);
      else throw new ArchiveError(`unsupported compression method ${method} for ${name}`);
      if (crc32(data) !== crc) throw new ArchiveError(`CRC mismatch for ${name}`);
    }
    entries.push({
      name: isDir && !name.endsWith('/') ? name + '/' : name,
      type: isDir ? 'dir' : isLink ? 'symlink' : 'file',
      mode: unixMode & 0o7777,
      mtime: new Date(),
      data: isLink ? Buffer.alloc(0) : data,
      link: isLink ? data.toString('utf-8') : undefined,
    });
  }
  return entries;
}

// ─── tar ────────────────────────────────────────────────────

function paxRecord(key: string, value: string): Buffer {
  const body = ` ${key}=${value}\n`;
  let len = Buffer.byteLength(body) + 1;
  while (String(len).length + Buffer.byteLength(body) !== len) len = String(len).length + Buffer.byteLength(body);
  return Buffer.from(`${len}${body}`, 'utf-8');
}

function tarHeader(name: string, type: string, size: number, mode: number, mtime: Date, link = ''): Buffer {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, 'utf-8');
  h.write(mode.toString(8).padStart(7, '0') + '\0', 100);
  h.write('0000000\0', 108);
  h.write('0000000\0', 116);
  h.write(size.toString(8).padStart(11, '0') + '\0', 124);
  h.write(Math.floor(mtime.getTime() / 1000).toString(8).padStart(11, '0') + '\0', 136);
  h.write('        ', 148);
  h.write(type, 156);
  h.write(link, 157, 100, 'utf-8');
  h.write('ustar\0', 257);
  h.write('00', 263);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  return h;
}

const pad512 = (n: number) => Buffer.alloc((512 - (n % 512)) % 512);
const fitsUstar = (s: string) => Buffer.byteLength(s) < 100 && /^[\x20-\x7e]*$/.test(s);

function writeTarGz(entries: Entry[]): Buffer {
  const blocks: Buffer[] = [];
  for (const e of entries) {
    const type = e.type === 'dir' ? '5' : e.type === 'symlink' ? '2' : '0';
    const link = e.link ?? '';
    if (!fitsUstar(e.name) || !fitsUstar(link) || e.data.length > 0o77777777777) {
      const pax = Buffer.concat([
        paxRecord('path', e.name),
        ...(link ? [paxRecord('linkpath', link)] : []),
        ...(e.data.length > 0o77777777777 ? [paxRecord('size', String(e.data.length))] : []),
      ]);
      blocks.push(tarHeader('PaxHeader/' + basename(e.name).replace(/[^\x20-\x7e]/g, '_').slice(0, 80), 'x', pax.length, 0o644, e.mtime), pax, pad512(pax.length));
    }
    const shortName = fitsUstar(e.name) ? e.name : e.name.replace(/[^\x20-\x7e]/g, '_').slice(0, 99);
    const shortLink = fitsUstar(link) ? link : link.replace(/[^\x20-\x7e]/g, '_').slice(0, 99);
    blocks.push(tarHeader(shortName, type, e.type === 'file' ? Math.min(e.data.length, 0o77777777777) : 0, e.mode || (e.type === 'dir' ? 0o755 : 0o644), e.mtime, shortLink));
    if (e.type === 'file') blocks.push(e.data, pad512(e.data.length));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

function parseOctal(buf: Buffer): number {
  if (buf[0] & 0x80) {
    // base-256 (GNU) for large values
    let n = 0;
    for (let i = 1; i < buf.length; i++) n = n * 256 + buf[i];
    return n;
  }
  const s = buf.toString('latin1').replace(/\0.*$/s, '').trim();
  return s ? parseInt(s, 8) : 0;
}

function cstring(buf: Buffer): string {
  const end = buf.indexOf(0);
  return buf.subarray(0, end < 0 ? buf.length : end).toString('utf-8');
}

function parsePax(buf: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let p = 0;
  while (p < buf.length) {
    const space = buf.indexOf(0x20, p);
    if (space < 0) break;
    const len = parseInt(buf.subarray(p, space).toString('latin1'), 10);
    if (!len) break;
    const record = buf.subarray(space + 1, p + len - 1).toString('utf-8');
    const eq = record.indexOf('=');
    if (eq > 0) out[record.slice(0, eq)] = record.slice(eq + 1);
    p += len;
  }
  return out;
}

function readTarGz(gz: Buffer): Entry[] {
  let buf: Buffer;
  try {
    buf = gunzipSync(gz);
  } catch (err) {
    throw new ArchiveError(`not a gzip file: ${(err as Error).message}`);
  }
  const entries: Entry[] = [];
  let p = 0;
  let pax: Record<string, string> = {};
  let longName: string | undefined;
  let longLink: string | undefined;
  while (p + 512 <= buf.length) {
    const h = buf.subarray(p, p + 512);
    if (h.every((b) => b === 0)) break;
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : h[i];
    if (sum !== parseOctal(h.subarray(148, 156))) throw new ArchiveError(`corrupt tar header at offset ${p}`);
    const type = String.fromCharCode(h[156] || 0x30);
    let size = parseOctal(h.subarray(124, 136));
    if (pax.size) size = Number(pax.size);
    const data = buf.subarray(p + 512, p + 512 + size);
    p += 512 + size + ((512 - (size % 512)) % 512);
    if (type === 'x') {
      pax = { ...pax, ...parsePax(data) };
      continue;
    }
    if (type === 'g') continue;
    if (type === 'L') {
      longName = cstring(data);
      continue;
    }
    if (type === 'K') {
      longLink = cstring(data);
      continue;
    }
    const prefix = h.subarray(257, 263).toString('latin1').startsWith('ustar') ? cstring(h.subarray(345, 500)) : '';
    const rawName = cstring(h.subarray(0, 100));
    const name = pax.path ?? longName ?? (prefix ? `${prefix}/${rawName}` : rawName);
    const link = pax.linkpath ?? longLink ?? cstring(h.subarray(157, 257));
    pax = {};
    longName = longLink = undefined;
    const entryType: EntryType | undefined =
      type === '5' ? 'dir' : type === '2' ? 'symlink' : type === '0' || type === '7' || type === '\0' ? 'file' : undefined;
    if (!entryType) {
      if (type === '1') process.stderr.write(`warning: skipping hard link ${name}\n`);
      continue;
    }
    entries.push({
      name: entryType === 'dir' && !name.endsWith('/') ? name + '/' : name,
      type: entryType,
      mode: parseOctal(h.subarray(100, 108)) & 0o7777,
      mtime: new Date(parseOctal(h.subarray(136, 148)) * 1000),
      data: entryType === 'file' ? Buffer.from(data) : Buffer.alloc(0),
      link: entryType === 'symlink' ? link : undefined,
    });
  }
  return entries;
}

/** Entry names of a .tar.gz, streamed (constant memory, file data is skipped). */
async function listTarGz(file: string): Promise<string[]> {
  const names: string[] = [];
  let buf: Buffer = Buffer.alloc(0);
  let skip = 0;
  let pending: { type: string; size: number; header: Buffer } | undefined;
  let pax: Record<string, string> = {};
  let longName: string | undefined;
  let done = false;
  const stream = createReadStream(file).pipe(createGunzip());
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      while (!done) {
        if (skip) {
          const n = Math.min(skip, buf.length);
          buf = buf.subarray(n);
          skip -= n;
          if (skip) break;
        }
        if (pending) {
          // metadata entries (pax / GNU long name) need their data
          const padded = pending.size + ((512 - (pending.size % 512)) % 512);
          if (buf.length < padded) break;
          const data = buf.subarray(0, pending.size);
          if (pending.type === 'x') pax = { ...pax, ...parsePax(data) };
          else if (pending.type === 'L') longName = cstring(data);
          buf = buf.subarray(padded);
          pending = undefined;
          continue;
        }
        if (buf.length < 512) break;
        const h = buf.subarray(0, 512);
        buf = buf.subarray(512);
        if (h.every((b) => b === 0)) {
          done = true;
          break;
        }
        let sum = 0;
        for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : h[i];
        if (sum !== parseOctal(h.subarray(148, 156))) throw new ArchiveError('corrupt tar header');
        const type = String.fromCharCode(h[156] || 0x30);
        const size = pax.size ? Number(pax.size) : parseOctal(h.subarray(124, 136));
        if (type === 'x' || type === 'L') {
          pending = { type, size, header: h };
          continue;
        }
        if (type !== 'g' && type !== 'K') {
          const prefix = h.subarray(257, 263).toString('latin1').startsWith('ustar') ? cstring(h.subarray(345, 500)) : '';
          const rawName = cstring(h.subarray(0, 100));
          const name = pax.path ?? longName ?? (prefix ? `${prefix}/${rawName}` : rawName);
          names.push(type === '5' && !name.endsWith('/') ? name + '/' : name);
          pax = {};
          longName = undefined;
        }
        skip = size + ((512 - (size % 512)) % 512);
      }
      if (done) break;
    }
  } catch (err) {
    if (err instanceof ArchiveError) throw err;
    throw new ArchiveError(`not a valid tar.gz: ${(err as Error).message}`);
  } finally {
    stream.destroy();
  }
  return names;
}

// ─── extraction ─────────────────────────────────────────────

function safeSegments(name: string): string[] {
  const normalized = name.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) throw new ArchiveError(`refusing absolute entry: ${name}`);
  const segments = normalized.split('/').filter((s) => s && s !== '.');
  if (segments.includes('..')) throw new ArchiveError(`refusing entry outside destination: ${name}`);
  return segments;
}

function within(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function extract(entries: Entry[], destination: string): void {
  mkdirSync(destination, { recursive: true });
  const root = realpathSync.native(destination);
  const links: Entry[] = [];
  for (const e of entries) {
    const segments = safeSegments(e.name);
    if (!segments.length) continue;
    if (e.type === 'symlink') {
      links.push(e);
      continue;
    }
    const target = join(root, ...segments);
    const parent = e.type === 'dir' ? target : dirname(target);
    mkdirSync(parent, { recursive: true });
    // Never write through a symlink (pre-existing or created by the archive)
    if (!within(root, realpathSync.native(parent))) throw new ArchiveError(`refusing to write through a symlink: ${e.name}`);
    if (e.type === 'dir') continue;
    writeFileSync(target, e.data);
    if (process.platform !== 'win32' && e.mode) chmodSync(target, e.mode);
  }
  for (const e of links) {
    const target = join(root, ...safeSegments(e.name));
    const pointsTo = resolve(dirname(target), e.link!);
    if (!within(root, pointsTo)) {
      process.stderr.write(`warning: skipping symlink ${e.name} -> ${e.link} (points outside the destination)\n`);
      continue;
    }
    mkdirSync(dirname(target), { recursive: true });
    try {
      symlinkSync(e.link!, target);
    } catch (err) {
      process.stderr.write(`warning: could not create symlink ${e.name}: ${(err as Error).message}\n`);
    }
  }
}

// ─── CLI ────────────────────────────────────────────────────

async function main(argv: string[]): Promise<void> {
  const [op, format, archive, path] = argv;
  if (!['create', 'extract', 'list'].includes(op) || !['zip', 'tar.gz'].includes(format) || !archive) {
    throw new ArchiveError('usage: archive-cli <create|extract|list> <zip|tar.gz> <archive> [source|destination]');
  }
  const zip = format === 'zip';
  if (op === 'create') {
    if (!path) throw new ArchiveError('missing source');
    const entries = collect(resolve(path));
    writeFileSync(archive, zip ? writeZip(entries) : writeTarGz(entries));
    return;
  }
  if (op === 'list') {
    // Raw names exactly as stored (other listers may sanitize "../" away)
    const names = zip ? readZip(zipDirectory(archive), false).map((e) => e.name) : await listTarGz(archive);
    process.stdout.write(names.join('\n') + (names.length ? '\n' : ''));
    return;
  }
  if (!path) throw new ArchiveError('missing destination');
  const buf = readFileSync(archive);
  extract(zip ? readZip(buf, true) : readTarGz(buf), resolve(path));
}

main(process.argv.slice(2)).catch((err) => {
  process.stderr.write(`${err instanceof ArchiveError ? '' : 'error: '}${(err as Error).message}\n`);
  process.exitCode = 1;
});
