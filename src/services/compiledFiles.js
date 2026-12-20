// Is this file a compiled program or object file? By its first bytes, never its name (#5 in
// docs/dev/AGENTS_IMPROVING.md).
//
// Why (2026-12-14, abc1 kvstore run): agents ran `git add -A` with no .gitignore for build output, and
// the compiled test programs went into master (test_acc, test_acc_noint, test_acceptance,
// test_queue_run, …). Only compiled code counts: images, fixtures, data and scripts are left alone.
import { openSync, readSync, closeSync } from 'node:fs';

const MACHO = new Set(['feedface', 'feedfacf', 'cefaedfe', 'cffaedfe']);   // 32/64-bit, both byte orders

/** The kind of compiled file a header shows, or null. Pure. */
export function compiledKind(buf) {
  if (!buf || buf.length < 4) return null;
  if (buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) return 'ELF';
  const magic = buf.subarray(0, 4).toString('hex');
  if (MACHO.has(magic)) return 'Mach-O';
  // CA FE BA BE starts both a Java class and a universal (fat) Mach-O. The next 4 bytes tell them
  // apart: a class has its version there (minor 0, major 45–70: Java 1.1 to 26), a universal
  // program its number of builds (1–4 in practice).
  if (magic === 'cafebabe') return buf.length >= 8 && buf.readUInt32BE(4) >= 30 ? 'Java class' : 'Mach-O';
  if (magic === '0061736d') return 'WebAssembly';   // "\0asm"
  if (buf.length >= 8 && buf.subarray(0, 8).toString('latin1') === '!<arch>\n') return 'static library';
  // Python bytecode (.pyc, __pycache__): a 2-byte version number, then "\r\n". 3.0 starts at 3000,
  // 3.13 is 3571 (its low byte is never printable text). 2026-12-20 (runb05, nc002): a Tester's pty helper left
  // __pycache__/*.pyc that came into master with the "Work of …" commit, then rode every report branch.
  if (buf.length >= 16 && buf[2] === 0x0d && buf[3] === 0x0a) {
    const v = buf.readUInt16LE(0);
    if (v >= 3000 && v < 4000) return 'Python bytecode';   // Python 3 only: 2.x numbers read as two ASCII letters
  }
  // PE: "MZ" and, at the offset stored at 0x3c, "PE\0\0" — "MZ" alone could start a text file
  if (buf[0] === 0x4d && buf[1] === 0x5a && buf.length >= 0x40) {
    const at = buf.readUInt32LE(0x3c);
    if (at + 4 <= buf.length && buf.subarray(at, at + 4).toString('latin1') === 'PE\0\0') return 'PE';
  }
  return null;
}

/** compiledKind of a file's first 4 KB; null when it cannot be read. */
export function compiledFileKind(path) {
  let fd;
  try {
    fd = openSync(path, 'r');
    const buf = Buffer.alloc(4096);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return compiledKind(buf.subarray(0, n));
  } catch { return null; }
  finally { if (fd !== undefined) try { closeSync(fd); } catch { /* closed */ } }
}
