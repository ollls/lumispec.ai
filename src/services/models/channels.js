// Channel-framed answers (Muse Glimmer and other templates of its kind): the model writes a series
// of messages, each addressed to a recipient —
//   <|start|>assistant to=self<|message|>…reasoning…<|eom|>
//   <|start|>assistant to=commentary<|message|>I'll read the file.<|eom|>
//   <|start|>assistant to=read_file<|message|>{"path": "/etc/hostname"}<|eot|>
// llama-server's own parser turns a message to a tool into a native tool call, and fails the whole
// request with a 500 ("does not match the expected peg-native format") when the request declared no
// `tools` — the app never does (docs/dev/TOOLS.md). So the llama client asks for the raw text
// (`reasoning_format: "none"`) and this splitter turns it back into what every other model gives:
// reasoning in `reasoning_content`, everything the user should see in `content`, and a message to a
// tool as a `<tool_call>` block the app's parser reads. Pure; tested in test/channels.test.js.

/** Recipients whose text is reasoning; and those whose text the user sees. Anything else is a tool. */
const REASONING = new Set(['self', 'analysis', 'thinking']);
const VISIBLE = new Set(['user', 'commentary', 'final', 'all']);
const HEADER_LIMIT = 300;   // a header this long with no <|message|> is not a header: show it

/** Is this chat template channel-framed (messages addressed with `to=`, calls as <atem:invoke>)? Pure. */
export function templateUsesChannels(chatTemplate) {
  const t = typeof chatTemplate === 'string' ? chatTemplate : '';
  return t.includes('<atem:invoke') && t.includes('<|start|>') && /assistant to=/.test(t);
}

/** The recipient a header names ("assistant to=commentary" → "commentary"); 'user' when it names none. */
export function recipientOf(header) {
  const m = String(header).match(/to\s*=\s*([^\s<>]+)/);
  return m ? m[1].replace(/^functions\./, '') : 'user';
}

/**
 * One message to a tool as text the app's parser reads. The body may be the call's arguments as
 * JSON (what the model writes most), a whole {"name", "arguments"} call, a <tool_call> block (what
 * the prompt asks for), or the template's own <atem:invoke> syntax — rewritten as <invoke> so the
 * parser coerces each value to the type the tool declares. Pure.
 */
export function toolMessageToCall(recipient, body) {
  let b = String(body).trim();
  // A closing </tool_call> with no opening tag (the model wrote the body of a block it never opened,
  // 2026-12-20 nc002 Project): the tag is not part of the arguments.
  if (/<\/tool_call>\s*$/.test(b) && !/<tool_call>/.test(b)) b = b.replace(/\s*<\/tool_call>\s*$/, '');
  if (/<atem:invoke\b/i.test(b)) {
    return b.replace(/<\/?atem:function_calls>/gi, '')
      .replace(/<(\/?)atem:(invoke|parameter)\b/gi, '<$1$2').trim();
  }
  if (/<tool_call>|<function\s*=|<invoke\b/i.test(b)) return b;
  const block = (call) => `<tool_call>\n${call}\n</tool_call>`;
  if (!b) return block(JSON.stringify({ name: recipient, arguments: {} }));
  let parsed;
  try { parsed = JSON.parse(b); } catch { parsed = undefined; }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    if (typeof parsed.name === 'string' && parsed.arguments && typeof parsed.arguments === 'object') return block(JSON.stringify(parsed));
    return block(JSON.stringify({ name: recipient, arguments: parsed }));
  }
  // Not JSON as written: hand it to the parser as the arguments, where its repairs (raw newlines,
  // Python literals) get a chance, and a repair message goes back to the model when they fail.
  return block(`{"name": ${JSON.stringify(recipient)}, "arguments": ${b}}`);
}

/**
 * Incremental splitter. feed(text) and end() return { reasoning, content } — the text to pass on
 * now. The request's generation prompt ends with `<|start|>assistant`, so the answer opens with a
 * header (" to=self<|message|>"). A marker split across two chunks is held back until complete.
 * Reasoning and visible text stream as they come; a tool message is held until it ends.
 */
export class ChannelSplitter {
  constructor() {
    this.buf = '';
    this.mode = 'header';
    this.header = '';
    this.recipient = null;
    this.toolBody = '';
    this.shown = false;        // visible content already passed on (the next message starts a paragraph)
    this.reasoned = false;     // the same for reasoning
    this.paragraph = false;    // the current message has passed text on
  }

  feed(text) {
    const out = { reasoning: '', content: '' };
    this.buf += text;
    let held = '';
    const lt = this.buf.lastIndexOf('<');
    if (lt !== -1 && /^<(\|\w*\|?)?$/.test(this.buf.slice(lt))) {
      held = this.buf.slice(lt);
      this.buf = this.buf.slice(0, lt);
    }
    const re = /<\|(\w+)\|>/g;
    let last = 0, m;
    while ((m = re.exec(this.buf))) {
      this.#text(this.buf.slice(last, m.index), out);
      this.#marker(m[1], out);
      last = re.lastIndex;
    }
    this.#text(this.buf.slice(last), out);
    this.buf = held;
    return out;
  }

  /** The stream ended: whatever is open is closed (a cut-off tool message still becomes a call). */
  end() {
    const out = { reasoning: '', content: '' };
    if (this.buf) { this.#text(this.buf, out); this.buf = ''; }
    if (this.mode === 'body') this.#close(out);
    else if (this.header.trim() && !this.shown) { this.#visible(this.header.trim(), out); this.header = ''; }
    return out;
  }

  #text(t, out) {
    if (!t) return;
    if (this.mode === 'header') {
      this.header += t;
      // A header is one line. A newline before <|message|> means the model closed the header some
      // other way ("assistant to=tool_call>" + newline + the call) and the message has begun: the first
      // line is the header, the rest is its body. 2026-12-20: Muse Glimmer 1.5 wrote its source_edit
      // so; the call was held as a header, dropped at <|eot|>, and the run ended on its announcement
      // (seen in logs/channels-raw — the cause of the "announce and stop" answers).
      const nl = this.header.indexOf('\n');
      if (nl !== -1 && /\bto\s*=/.test(this.header.slice(0, nl))) {
        const head = this.header.slice(0, nl), rest = this.header.slice(nl + 1);
        this.header = '';
        this.#open(recipientOf(head));
        this.#text(rest, out);
        return;
      }
      // Never got a header: plain text after all (a template change, a model that ignores it).
      if (this.header.length > HEADER_LIMIT) { this.#open('user'); this.#text(this.header, out); this.header = ''; }
      return;
    }
    const r = this.recipient;
    if (REASONING.has(r)) this.#reason(t, out);
    else if (VISIBLE.has(r)) this.#visible(t, out);
    else this.toolBody += t;
  }

  #reason(t, out) {
    if (!this.paragraph) {
      t = t.replace(/^\s+/, '');
      if (!t) return;
      if (this.reasoned) out.reasoning += '\n\n';
      this.paragraph = true;
    }
    out.reasoning += t;
    this.reasoned = true;
  }

  #visible(t, out) {
    if (!this.paragraph) {
      t = t.replace(/^\s+/, '');
      if (!t) return;
      if (this.shown) out.content += '\n\n';
      this.paragraph = true;
    }
    out.content += t;
    this.shown = true;
  }

  #marker(name, out) {
    if (name === 'message') {
      if (this.mode === 'header') { this.#open(recipientOf(this.header)); this.header = ''; }
      return;   // a stray <|message|> inside a body is dropped
    }
    // <|start|> opens the next header; <|eom|>, <|eot|>, <|end|>, <|call|>, <|return|> end the message.
    if (this.mode === 'body') this.#close(out);
    this.mode = 'header';
    this.header = '';
  }

  #open(recipient) {
    this.mode = 'body';
    this.recipient = recipient;
    this.toolBody = '';
    this.paragraph = false;
  }

  #close(out) {
    const r = this.recipient;
    if (!REASONING.has(r) && !VISIBLE.has(r)) {
      if (this.shown) out.content += '\n\n';
      out.content += toolMessageToCall(r, this.toolBody);
      this.shown = true;
    }
    this.mode = 'header';
    this.recipient = null;
    this.toolBody = '';
    this.paragraph = false;
  }
}

/** A whole answer at once (non-streaming): { reasoning, content }. Pure. */
export function splitChannels(text) {
  const s = new ChannelSplitter();
  const a = s.feed(text), b = s.end();
  return { reasoning: a.reasoning + b.reasoning, content: a.content + b.content };
}
