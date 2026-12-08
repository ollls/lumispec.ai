// A command or script that reaches the user's mailbox on its own — an IMAP / SMTP library, the
// mail host, the app password in .env, or the app's own mail modules — instead of through the
// `mail` tool. That tool is where the limits are (read-only folders, no letter text in the log, no
// send, every move approved); a script the model writes has none of them, and the app password
// opens the whole mailbox. Such a command always asks the user, Autorun or not.
//
// 2026-11-29: asked "can you look at the picture?" about an attachment the tool lists by name
// only, the model — under Autorun — wrote a dozen node scripts that read MAIL_PASSWORD out of
// .env and signed in to imap.gmail.com themselves, opening All Mail read-write.
//
// Text recognition, not a sandbox: it catches the plain cases, like services/llamaGuard.js.
import { scriptsNamedIn } from './llamaGuard.js';

const MAILBOX_RE = new RegExp([
  'MAIL_PASSWORD',
  '\\bimapflow\\b', '\\bimaplib\\b', '\\bIMAP4(?:_SSL)?\\b', '\\bnode-imap\\b', '\\bimap-simple\\b', '\\bimapclient\\b', '\\bimap_tools\\b',
  '\\bsmtplib\\b', '\\bnodemailer\\b', '\\bpoplib\\b',
  // imap.gmail.com, smtp.office365.com — not a web address: Pop!_OS's /etc/os-release has
  // HOME_URL="https://pop.system76.com", and a `cat /etc/os-release` asked for mailbox approval (2026-12-08)
  '(?<!https?://)\\b(?:imap|smtp|pop|pop3)\\.[a-z0-9-]+\\.[a-z.]{2,}',
  'mailCredentials', '\\breadAccount\\s*\\(', 'services/mail(?:Tidy)?\\.js', // the app's own way in
].join('|'), 'i');

/** The first line of `text` that reaches a mailbox directly, or null. */
export function reachesMailbox(text) {
  for (const line of String(text || '').split('\n')) {
    if (MAILBOX_RE.test(line)) return line.trim().slice(0, 200);
  }
  return null;
}

/**
 * @returns {Promise<null | { line: string, file: string|null }>} what in the command (or a script
 *   file it names) opens the mailbox outside the mail tool
 */
export async function findMailboxAccess(command, { cwd = null, scripts = true } = {}) {
  const direct = reachesMailbox(command);
  if (direct) return { line: direct, file: null };
  if (!scripts) return null;
  for (const { path, text } of await scriptsNamedIn(command, cwd)) {
    const line = reachesMailbox(text);
    if (line) return { line, file: path };
  }
  return null;
}

export function mailboxWarning(found) {
  return '⚠ This would open your MAILBOX directly, outside the Mail plugin: with the app password it can read, move and delete '
    + 'any letter, and none of the plugin\'s limits or approvals apply to it.\n'
    + `Found${found.file ? ` in ${found.file}` : ''}: ${found.line}`;
}

export const MAILBOX_DENIED = 'The user did not approve reaching the mailbox outside the "mail" tool. Do not sign in to the mail server, read the mail '
  + 'password or load mail libraries from a script — not to fetch an attachment, not for anything. Use the "mail" tool; what it cannot do '
  + '(open an attachment, send, delete for good) say plainly, and tell the user they can do it in their mail program.';
