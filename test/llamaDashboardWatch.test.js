// The Llama Dashboard describes the watched llama-server (models/current.js llamaServer()) only:
// switching to another drops its readings, and a /props answer that arrives after the switch is
// not taken for the new server's (its chat template sets the tool-call format, and so the prompt).
// Both servers are on other hosts, so nothing of this machine (GPU, /proc, journal) is read.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { getDashboard } from '../src/services/llamaDashboard.js';
import { modelStore, clientFor } from '../src/services/models/index.js';
import { useTestModels, resetModels } from './helpers/models.js';

const XML_TEMPLATE = '{% for t in tools %}<function=name><parameter=x>{% endfor %}';
const realFetch = globalThis.fetch;
const savedDir = process.env.LLAMA_CPP_DIR;
let hold = null;

before(() => {
  delete process.env.LLAMA_CPP_DIR;          // no checkout, so no update check on GitHub
  useTestModels({ active: 'gpu1', llama: { id: 'gpu1', url: 'http://gpu1.test:8080' } });
  modelStore().add({ kind: 'llama', name: 'gpu2', url: 'http://gpu2.test:8080' });
  globalThis.fetch = async (url) => {
    const u = new URL(String(url));
    if (u.pathname === '/props') {
      if (hold && u.hostname === 'gpu1.test') await hold;
      const props = u.hostname === 'gpu1.test'
        ? { model_alias: 'xml-model', chat_template: XML_TEMPLATE }
        : { model_alias: 'json-model', chat_template: '{{ messages }}' };
      return new Response(JSON.stringify(props), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };
});
after(() => {
  globalThis.fetch = realFetch;
  if (savedDir === undefined) delete process.env.LLAMA_CPP_DIR; else process.env.LLAMA_CPP_DIR = savedDir;
  resetModels();
});

test('switching llama-servers drops the readings; a late /props is not noted on the new server', async () => {
  const first = await getDashboard();
  assert.equal(first.url, 'http://gpu1.test:8080');
  assert.equal(first.server.model, 'xml-model');
  assert.equal(clientFor('gpu1').toolFormat(), 'xml');

  modelStore().setActive('gpu2');
  const second = await getDashboard();
  assert.equal(second.url, 'http://gpu2.test:8080');
  assert.equal(second.server.model, 'json-model', 'not gpu1\'s reading from the 15 s cache');

  // gpu1 again, its /props held; the switch to gpu2 happens while it is in flight.
  modelStore().setActive('gpu1');
  let release;
  hold = new Promise(r => { release = r; });
  const inFlight = getDashboard();
  modelStore().setActive('gpu2');
  assert.equal((await getDashboard()).server.model, 'json-model', 'the panel asks gpu2 meanwhile');
  release();
  await inFlight;
  hold = null;
  assert.equal(clientFor('gpu2').toolFormat(), 'json', 'gpu1\'s XML template is not taken for gpu2');
  assert.equal(clientFor('gpu1').toolFormat(), 'xml', 'it is gpu1\'s, and noted there');
  assert.equal((await getDashboard()).server.model, 'json-model', 'gpu1\'s late reading is not cached for gpu2');
});
