// #5 (abc1, 2026-12-14): compiled test programs went into master through `git add -A`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compiledKind } from '../src/services/compiledFiles.js';

test('compiledKind: ELF, Mach-O, Java class, WebAssembly, static libraries and PE by their headers; text, images and scripts are not', () => {
  const b = (...x) => Buffer.from(x);
  assert.equal(compiledKind(Buffer.concat([b(0x7f, 0x45, 0x4c, 0x46, 2, 1, 1), Buffer.alloc(50)])), 'ELF');
  assert.equal(compiledKind(b(0xcf, 0xfa, 0xed, 0xfe, 7, 0, 0, 1)), 'Mach-O');
  assert.equal(compiledKind(b(0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 2)), 'Mach-O', 'universal: 2 builds');
  assert.equal(compiledKind(b(0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 65)), 'Java class', 'Java 21 (major 65)');
  assert.equal(compiledKind(b(0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 45)), 'Java class', 'Java 1.1 (major 45)');
  assert.equal(compiledKind(b(0xca, 0xfe, 0xba, 0xbe)), 'Mach-O', 'too short to tell: still compiled');
  assert.equal(compiledKind(b(0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0)), 'WebAssembly');
  assert.equal(compiledKind(Buffer.from('!<arch>\nfoo.o/')), 'static library');
  const pe = Buffer.alloc(0x90); pe.write('MZ', 0, 'latin1'); pe.writeUInt32LE(0x80, 0x3c); pe.write('PE\0\0', 0x80, 'latin1');
  assert.equal(compiledKind(pe), 'PE');
  assert.equal(compiledKind(Buffer.from('MZ is how this note starts, and it is long enough to have an offset at 0x3c...')), null, '"MZ" alone is not a program');
  assert.equal(compiledKind(Buffer.from('#!/bin/sh\necho hi\n')), null);
  assert.equal(compiledKind(b(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)), null, 'a PNG fixture');
  assert.equal(compiledKind(Buffer.from('int main(void) { return 0; }\n')), null);
  assert.equal(compiledKind(b(0x7f, 0x45)), null, 'too short');
  assert.equal(compiledKind(null), null);
});


test('Python bytecode: a .pyc header (3.12 magic + \\r\\n) is compiled; text starting with digits is not', () => {
  const pyc = Buffer.alloc(16); pyc.writeUInt16LE(3531, 0); pyc[2] = 0x0d; pyc[3] = 0x0a;
  assert.equal(compiledKind(pyc), 'Python bytecode');
  assert.equal(compiledKind(Buffer.from('ab\r\nsome text here, a CRLF file')), null);
  assert.equal(compiledKind(Buffer.from('#!/usr/bin/env python3\nprint(1)\n')), null);
});
