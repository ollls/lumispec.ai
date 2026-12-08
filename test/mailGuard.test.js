import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { reachesMailbox, findMailboxAccess, mailboxWarning, MAILBOX_DENIED } from '../src/services/mailGuard.js';

// A command that opens the mailbox by itself always asks, Autorun or not. Text recognition only.

test('the scripts the model wrote on 2026-11-29 are recognised', () => {
  const script = `node --input-type=module -e "
const { ImapFlow } = await import('imapflow');
const fs = await import('fs');
const env = fs.readFileSync('.env','utf8');
const pass = env.match(/MAIL_PASSWORD=(.+)/)[1].trim();
const c = new ImapFlow({ host:'imap.gmail.com', port:993, secure:true, auth:{user, pass} });
"`;
  assert.match(reachesMailbox(script), /imapflow/);
  assert.match(reachesMailbox('import imaplib\nM = imaplib.IMAP4_SSL("imap.gmail.com")'), /imaplib/);
  assert.match(reachesMailbox('s = smtplib.SMTP_SSL("smtp.gmail.com", 465)'), /smtplib/);
  assert.match(reachesMailbox('grep MAIL_PASSWORD .env'), /MAIL_PASSWORD/);
  assert.match(reachesMailbox("import { readAccount } from './src/services/mailCredentials.js'"), /mailCredentials/);
  assert.match(reachesMailbox("const m = await import('./src/services/mail.js')"), /services\/mail\.js/);
  assert.match(reachesMailbox('openssl s_client -connect imap.mail.yahoo.com:993'), /imap\.mail\.yahoo\.com/);
});

test('ordinary commands are left alone', () => {
  for (const ok of ['npm test', 'git log --oneline -5', 'python3 analyze.py portfolio.csv', 'ls -la src/services', 'node -e "console.log(1)"',
    'curl -s https://example.com/imap-guide.html', 'echo "send me an email"', 'pip install pandas', 'cat docs/HELP.md']) {
    assert.equal(reachesMailbox(ok), null, ok);
  }
});

test('a script file the command names is read too; python source is checked as given', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mailguard-'));
  await writeFile(join(dir, 'getatt.mjs'), "import { ImapFlow } from 'imapflow';\nconsole.log('x');\n");
  await writeFile(join(dir, 'plot.py'), 'import pandas as pd\nprint(pd.__version__)\n');
  const hit = await findMailboxAccess('node getatt.mjs', { cwd: dir });
  assert.equal(hit.file, join(dir, 'getatt.mjs'));
  assert.match(hit.line, /imapflow/);
  assert.equal(await findMailboxAccess('python3 plot.py', { cwd: dir }), null);
  assert.equal((await findMailboxAccess('import imaplib', { scripts: false })).file, null);
  assert.match(mailboxWarning(hit), /open your MAILBOX directly/);
  assert.match(mailboxWarning(hit), /getatt\.mjs/);
  assert.match(MAILBOX_DENIED, /Use the "mail" tool/);
});

test('a web address whose host starts with pop. / imap. is not a mail server (Pop!_OS os-release, 2026-12-08)', async () => {
  assert.equal(reachesMailbox('HOME_URL="https://pop.system76.com"'), null);
  assert.equal(reachesMailbox('SUPPORT_URL="http://imap.example.com/help"'), null);
  // the bare host is still a mail server
  assert.match(reachesMailbox('server = "pop.gmail.com"'), /pop\.gmail\.com/);
  assert.match(reachesMailbox('openssl s_client -connect imap.gmail.com:993'), /imap\.gmail\.com/);
  const dir = await mkdtemp(join(tmpdir(), 'mailguard-'));
  await writeFile(join(dir, 'os-release'), 'NAME="Pop!_OS"\nHOME_URL="https://pop.system76.com"\nSUPPORT_URL="https://support.system76.com"\n');
  assert.equal(await findMailboxAccess('cat os-release | head -5; lscpu', { cwd: dir }), null);
});
