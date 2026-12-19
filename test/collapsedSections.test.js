import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';
import { collapsedPanels, openCollapsed, addCollapsedText, mayHaveCollapsed } from '../src/services/collapsedSections.js';
import { htmlToMarkdown } from '../src/tools/plugin-web.js';

// Shasta County Superior Court, 2026-12-15: the Criminal Division page keeps its answers in USWDS
// accordions that the page's script marks `hidden`. The article view stopped at "Find Information
// About", the text view had the headings only, and the model fell back to scraping with run_python.
// The shape below is that page's markup, cut down: a header menu built the same way (must stay
// closed), the accordion, and a closed <details>.
const ANSWER = 'You can search our Case Index online or submit a written request for a criminal background search. Name searches are limited to cases filed within Shasta County.';
const PAGE = `<!doctype html><html><head><title>Criminal Division</title></head><body>
<header><nav><ul>
  <li><button aria-expanded="false" aria-controls="menu-1">Online Services</button>
      <div id="menu-1" hidden><a href="/pay">Pay Traffic Fines</a><a href="/records">Court Case Records</a></div></li>
</ul></nav></header>
<main>
  <h1>Criminal Division</h1>
  <p>The Criminal Division handles cases involving misdemeanor and felony criminal charges.</p>
  <h2>Find Information About</h2>
  <div class="usa-accordion">
    <h3><button aria-expanded="false" aria-controls="acc-1">Appeals</button></h3>
    <div id="acc-1" hidden><p>Appeals of misdemeanor convictions go to the Appellate Division of the Superior Court. A notice of appeal must be filed within 30 days.</p></div>
    <h3><button aria-expanded="false" aria-controls="acc-2">&#8203;Name Indexing/Search Fees</button></h3>
    <div id="acc-2" hidden><p>${ANSWER} See the <a href="/system/files/filingfees.pdf">Fee Schedule</a>.</p></div>
    <h3><button aria-expanded="false" aria-controls="acc-3">Jurisdiction</button></h3>
    <div id="acc-3" style="display: none; color: red"><p>The court has jurisdiction over infraction, misdemeanor and felony cases filed by a prosecuting agency in the county.</p></div>
  </div>
  <details><summary>How do I obtain a copy of a record?</summary><p>Use form CF-055 and pay by check or money order to the Superior Court.</p></details>
</main>
<footer><button aria-expanded="false" aria-controls="foot-1">More</button><div id="foot-1" hidden>Footer links</div></footer>
</body></html>`;

test('collapsedPanels finds accordion panels and closed <details>, not menus in nav/header/footer', () => {
  const { document } = parseHTML(PAGE);
  const labels = collapsedPanels(document).map(p => p.label);
  assert.deepEqual(labels, ['Appeals', 'Name Indexing/Search Fees', 'Jurisdiction', 'How do I obtain a copy of a record?']);
});

test('collapsedPanels skips an open <details>, menu roles and panels nested in another panel', () => {
  const { document } = parseHTML(`<body>
    <details open><summary>Open</summary><p>x</p></details>
    <button aria-expanded="false" aria-controls="m">Menu</button><ul id="m" role="menu" hidden><li>a</li></ul>
    <button aria-expanded="false" aria-controls="outer">Outer</button>
    <div id="outer" hidden><button aria-expanded="false" aria-controls="inner">Inner</button><div id="inner" hidden>deep</div></div>
  </body>`);
  assert.deepEqual(collapsedPanels(document).map(p => p.label), ['Outer']);
});

test('openCollapsed clears the hiding markers and keeps the section headings as text', () => {
  const { document } = parseHTML(PAGE);
  assert.equal(openCollapsed(document), 4);
  const main = document.querySelector('main');
  assert.equal(main.querySelectorAll('[hidden]').length, 0);
  assert.ok(!/display\s*:\s*none/.test(main.innerHTML));
  assert.ok(main.textContent.includes('jurisdiction over infraction'), 'the display:none panel is open');
  assert.ok(document.querySelector('details').hasAttribute('open'));
  assert.equal(main.querySelectorAll('button').length, 0, 'toggle buttons became text');
  assert.ok(main.querySelector('h3').textContent.includes('Appeals'));
  assert.ok(document.getElementById('menu-1').hasAttribute('hidden'), 'header menu stays closed');
});

test('article view (htmlToMarkdown) includes every collapsed answer with its links, not the menu', () => {
  const { markdown } = htmlToMarkdown(PAGE, 'https://court.example/divisions/criminal', { maxChars: 20000 });
  assert.ok(markdown.includes('Name searches are limited'), markdown);
  assert.ok(markdown.includes('Appellate Division'));
  assert.ok(markdown.includes('jurisdiction over infraction'));
  assert.ok(markdown.includes('filingfees.pdf'), 'links inside a panel survive');
  assert.ok(markdown.includes('Name Indexing/Search Fees'), 'heading kept');
  assert.ok(!markdown.includes('Pay Traffic Fines'));
});

test('article view of a FAQ made of closed <details> keeps every question and answer', () => {
  const faq = `<html><body><header><nav><a href="/">Home</a></nav></header><main><h1>Frequently Asked Questions</h1>
${['copies of a record', 'pay a fine', 'request an interpreter', 'find my case number'].map(q =>
    `<details><summary>How do I ${q}?</summary><p>To ${q}, visit the clerk's office at 1515 Court Street during office hours, or send a written request by mail with a stamped envelope for the reply.</p></details>`).join('\n')}
</main></body></html>`;
  const { markdown } = htmlToMarkdown(faq, 'https://court.example/faq', { maxChars: 20000 });
  for (const q of ['copies of a record', 'pay a fine', 'request an interpreter', 'find my case number']) {
    assert.ok(markdown.includes(`How do I ${q}?`), `question: ${q}\n${markdown}`);
    assert.ok(markdown.includes(`To ${q}, visit`), `answer: ${q}`);
  }
});

test('text view: each collapsed section goes right after its heading line', () => {
  // What Chrome's innerText gives for the page: hidden panels missing.
  const screen = ['Criminal Division', 'The Criminal Division handles cases involving misdemeanor and felony criminal charges.',
    'Find Information About', 'Appeals', '​Name Indexing/Search Fees', 'Jurisdiction', 'How do I obtain a copy of a record?'].join('\n');
  const lines = addCollapsedText(screen, PAGE).split('\n');
  const at = (s) => lines.findIndex(l => l.includes(s));
  assert.equal(at('Appellate Division'), at('Appeals') + 1);
  assert.equal(at('Name searches are limited'), at('Name Indexing/Search Fees') + 1);
  assert.equal(at('jurisdiction over infraction'), at('Jurisdiction') + 1);
  assert.equal(at('CF-055'), at('How do I obtain a copy') + 1);
  assert.equal(lines.filter(l => l.includes('How do I obtain a copy')).length, 1, 'the <details> summary is not repeated');
  assert.equal(at('Pay Traffic Fines'), -1);
  assert.equal(at('Footer links'), -1);
});

test('text view: a section with no heading line is added at the end; one already on screen is not repeated', () => {
  const screen = `Criminal Division\n${ANSWER} See the Fee Schedule.\nSomething else`;
  const out = addCollapsedText(screen, PAGE);
  assert.equal(out.split(ANSWER).length, 2, 'Name Indexing answer was on screen already');
  const tail = out.slice(out.indexOf('Collapsed sections (closed on the page):'));
  assert.ok(tail.includes('Appeals\nAppeals of misdemeanor'), tail);
  assert.ok(tail.includes('How do I obtain a copy of a record?\nUse form CF-055'));
});

test('pages without collapsed sections are untouched', () => {
  const plain = '<html><body><main><h1>Story</h1><p>' + 'A plain paragraph of text. '.repeat(40) + '</p></main></body></html>';
  assert.equal(mayHaveCollapsed(plain), false);
  assert.equal(addCollapsedText('Story\nA plain paragraph', plain), 'Story\nA plain paragraph');
  const { document } = parseHTML(plain);
  assert.equal(openCollapsed(document), 0);
});
