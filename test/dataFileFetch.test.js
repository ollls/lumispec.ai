import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileKindOfUrl, looksLikeHtml, plainTextResult, runWebFetch, BINARY_URL_ERROR } from '../src/tools/plugin-web.js';

// An address that is a file, not a page: never opened in Chrome (it would be downloaded), and a
// text body that is not markup is returned as it is.

test('the address says whether it is a data file, a binary download or a page', () => {
  assert.equal(fileKindOfUrl('https://fred.stlouisfed.org/graph/fredgraph.csv?id=SP500&cosd=2026-11-09&coed=2026-11-27'), 'data');
  assert.equal(fileKindOfUrl('https://example.com/api/v1/prices.JSON'), 'data');
  assert.equal(fileKindOfUrl('https://example.com/feed.xml#top'), 'data');
  assert.equal(fileKindOfUrl('https://example.com/files/report.xlsx'), 'binary');
  assert.equal(fileKindOfUrl('https://example.com/dl/game.lha?mirror=2'), 'binary');
  for (const page of ['https://example.com/', 'https://example.com/news/story.html', 'https://example.com/a/b', 'https://example.com/report.pdf',
    'https://example.com/v1.2/overview', 'https://example.com/search?q=data.csv', 'not a url']) assert.equal(fileKindOfUrl(page), null, page);
});

test('markup is told from plain text', () => {
  assert.equal(looksLikeHtml('<!DOCTYPE html><html><head><title>x</title>'), true);
  assert.equal(looksLikeHtml('  \n<div class="a">hi</div>'), true);
  assert.equal(looksLikeHtml('observation_date,SP500\n2026-11-09,7549.94\n'), false);
  assert.equal(looksLikeHtml('{"a": 1, "note": "x < y and y > z"}'), false);
  assert.equal(looksLikeHtml(''), false);
});

test('a text body is returned as it is, with its size, and cut at the fetch cap with a note', () => {
  const csv = 'observation_date,SP500\r\n2026-11-09,7549.94\r\n2026-11-10,7520.93\r\n';
  const r = plainTextResult('https://x.example/a.csv', csv, { maxChars: 4000, tier: 'stealth' });
  assert.equal(r.content, 'observation_date,SP500\n2026-11-09,7549.94\n2026-11-10,7520.93\n');
  assert.equal(r.lines, 4);
  assert.equal(r.truncated, undefined);
  assert.match(r.format, /plain text/);
  const long = plainTextResult('https://x.example/a.csv', 'a,b\n'.repeat(5000), { maxChars: 1000, tier: 'stealth' });
  assert.equal(long.content.length, 1000);
  assert.equal(long.truncated, true);
  assert.match(long.note, /first 1000 of 20000/);
  assert.match(plainTextResult('https://x.example/a.txt', 'PK\u0003\u0004\u0000binary', { maxChars: 100, tier: 'regular' }).error, /binary file/);
});

test('a binary download is refused before anything is loaded', async () => {
  const r = await runWebFetch('https://example.invalid/setup.exe');
  assert.equal(r.error, BINARY_URL_ERROR);
});
