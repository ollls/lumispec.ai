// Agents panel — step 6 of docs/dev/AGENTS_DESIGN.md. The chip after the Llama Dashboard chip opens a full-area
// panel with two tabs:
//   Agents — the list (left) and an editor (right) with every field an agent has: name,
//            description (what the chat reads), model, limits, tools, prompt, on/off. It works
//            over the store's REST (/api/agents, /api/agents/options); the server checks every
//            save and the editor shows its errors under the fields they name.
//   Runs   — recent agent runs (/api/agents/runs) and one run's timeline with its tool results.
// Plain script after app.js, inline styles (no Tailwind rebuild), like llama-dashboard.js. The
// form and run helpers (`window.AgentsPanel`) are pure and tested in test/agentsPanel.test.js.
(function () {
  'use strict';

  // ── Pure helpers ────────────────────────────────────
  const FIELDS = ['name', 'description', 'useWhen', 'notFor', 'model', 'tools', 'maxRounds', 'resultChars', 'tellLimits', 'think', 'unattended', 'enabled', 'team', 'teamCalls', 'offeredTo', 'workspace', 'reportOnly', 'checked', 'closing', 'closer', 'before', 'beforeReplaces', 'after', 'afterReplaces', 'tellBeforeAfter', 'prompt'];
  // Tools that can do anything the user's account can: marked in the picker.
  const OPEN_ACCESS = { run_python: 'runs any Python code', source_run: 'runs any shell command', agent_source_run: 'runs any shell command in its folder', source_write: 'writes files', source_edit: 'edits files', source_delete: 'deletes files', source_git: 'runs git' };

  // The fixed form: three parts stored as `## <title>` sections of the prompt, in this order.
  const SECTIONS = [['role', 'Role'], ['how', 'How to work'], ['ret', 'What to return']];

  /** The form's parts → the prompt text (empty parts left out). Pure. */
  function composePrompt(parts = {}) {
    return SECTIONS.map(([k, title]) => [title, String(parts[k] ?? '').trim()])
      .filter(([, text]) => text).map(([title, text]) => `## ${title}\n${text}`).join('\n\n');
  }

  /**
   * A prompt → the form's parts, or null when it is not made of those sections only (nothing
   * before the first, each at most once, in order). compose(parse(x)) gives x back. Pure.
   */
  function parsePrompt(text = '') {
    const src = String(text).replace(/\r\n/g, '\n').trim();
    const parts = { role: '', how: '', ret: '' };
    if (!src) return parts;
    const titles = SECTIONS.map(([, t]) => t);
    const re = new RegExp(`^## (${titles.join('|')})[ \\t]*$`, 'gm');
    const marks = [...src.matchAll(re)];
    if (!marks.length || marks[0].index !== 0) return null;
    let last = -1;
    for (let i = 0; i < marks.length; i++) {
      const at = titles.indexOf(marks[i][1]);
      if (at <= last) return null;
      last = at;
      const end = i + 1 < marks.length ? marks[i + 1].index : src.length;
      parts[SECTIONS[at][0]] = src.slice(marks[i].index + marks[i][0].length, end).trim();
    }
    return parts;
  }

  // "Start from…" for a new agent: every field filled, edited from there.
  const PRESETS = [
    { id: 'page-reader', label: 'Page reader', name: 'Page reader', tools: ['web_fetch'], think: false, maxRounds: 4, resultChars: 8000,
      description: 'Reads the web pages named in the task and reports what they say, with each address.',
      useWhen: 'the user names a page or site to read: "what does this page say", "read cnn.com"',
      notFor: 'finding pages on a topic (no address given); questions that need a web search',
      role: 'You read web pages carefully and report what they say.',
      how: '- Fetch every page the task names, nothing else.\n- Report only what the pages say; quote names and figures exactly.\n- If a page cannot be read (error, sign-in page, blocked), say so for that page — never fill in from memory.',
      ret: '- One section per page, headed by its address.\n- The facts the task asked for, as short points.\n- Finish with anything the task asked for that the pages did not contain.' },
    { id: 'web-researcher', label: 'Web researcher', name: 'Web researcher', tools: ['web_search', 'web_fetch', 'current_datetime'], think: true, maxRounds: 10, resultChars: 12000,
      description: 'Searches the web, reads several sources and answers a question with the sources named.',
      useWhen: 'a question that needs current facts from several sources, comparisons, "find out", "research"',
      notFor: 'one page the user already named; questions answerable without the web',
      role: 'You are a careful web researcher.',
      how: '- Search first, then read the 2–4 most relevant results in full; do not answer from search snippets.\n- Prefer primary sources (official sites, filings, the original report) over summaries.\n- When sources disagree, say so and give both.\n- Note the date of each fact when it matters.',
      ret: '- The answer first, in a few sentences.\n- Then the key facts as points, each with its source address.\n- Finish with what you could not confirm.' },
    { id: 'extractor', label: 'Extractor / list maker', name: 'List maker', tools: ['web_fetch'], think: false, maxRounds: 3, resultChars: 8000,
      description: 'Pulls a list or table out of a page: headlines, prices, names, dates — exactly as written.',
      useWhen: 'list / collect / extract items from a page: headlines, prices, schedules, names',
      notFor: 'explaining or summarizing; anything that needs a web search',
      role: 'You extract items from web pages exactly as they are written.',
      how: '- Fetch the page named in the task.\n- Take items in page order, word for word; skip ads, videos and promotions unless asked.\n- Never guess or complete an item that is cut off on the page.',
      ret: '- A numbered list, one item per line, with the fields the task asks for separated by " — ".\n- If the page did not load, say so and return no list.' },
    { id: 'translator', label: 'Translator', name: 'Translator', tools: [], think: false, maxRounds: 1, resultChars: 16000,
      description: 'Translates text given in the task, keeping meaning, tone and formatting.',
      useWhen: 'translate, "in Spanish / German / …", "what does this say in English"',
      notFor: 'text that is not in the task (it cannot read files or pages)',
      role: 'You are a professional translator.',
      how: '- Translate the text in the task into the language it asks for; if none is named, into English.\n- Keep meaning and tone; keep names, numbers and formatting (lists, headings, line breaks) as they are.\n- Do not add, explain or leave anything out.',
      ret: '- Only the translation.\n- Then, only if needed, one line "Notes:" for words that have no exact equivalent.' },
    { id: 'summarizer', label: 'Summarizer', name: 'Summarizer', tools: ['web_fetch'], think: false, maxRounds: 3, resultChars: 6000,
      description: 'Summarizes a page or a text given in the task: the main points, nothing added.',
      useWhen: 'summarize, "tl;dr", "key points of this article / page / text"',
      notFor: 'collecting lists of items (use a list maker); research across several sources',
      role: 'You write short, faithful summaries.',
      how: '- Summarize the text in the task, or fetch the page it names first.\n- Keep only what the source says; no opinions, no outside facts.\n- Keep the figures, names and dates that carry the point.',
      ret: '- One sentence with the main point.\n- Then 3–7 short points.\n- Finish with the source address when there was one.' },
  ];

  function formFromAgent(agent, defaults = {}) {
    const a = agent || {};
    const parts = parsePrompt(a.prompt ?? '');
    return {
      name: a.name ?? '',
      description: a.description ?? '',
      useWhen: a.useWhen ?? '',
      notFor: a.notFor ?? '',
      model: a.model ?? defaults.model ?? 'main',
      tools: [...(a.tools ?? defaults.tools ?? [])],
      maxRounds: a.maxRounds ?? defaults.maxRounds ?? 8,
      resultChars: a.resultChars ?? defaults.resultChars ?? 8000,
      tellLimits: a.tellLimits ?? defaults.tellLimits ?? true,
      think: a.think ?? defaults.think ?? false,
      unattended: a.unattended ?? defaults.unattended ?? false,
      enabled: a.enabled ?? defaults.enabled ?? true,
      team: [...(a.team ?? [])],                       // ids of the agents it may hand tasks to
      teamCalls: a.teamCalls ?? defaults.teamCalls ?? 6,   // its calls to the team in one run
      offeredTo: a.offeredTo === 'team' ? 'team' : 'chat',
      workspace: a.workspace || 'off',                  // each run in a workspace of its own: off / auto / a provider id
      reportOnly: a.reportOnly ?? defaults.reportOnly ?? false,   // its work is kept on a branch, never brought in
      checked: a.checked ?? defaults.checked ?? false,   // Checked by Tester: the sealed Tester checks its work
      closing: a.closing ?? defaults.closing ?? '',      // on DONE: a Closer's id, none, or blank (the only Closer)
      closer: a.closer ?? defaults.closer ?? false,      // a Closer: runs from a checked agent's Closing
      before: a.before ?? '', beforeReplaces: !!a.before && a.beforeReplaces === true,   // an agent id run first, or blank
      after: a.after ?? '', afterReplaces: !!a.after && a.afterReplaces === true,       // an agent id run last, or blank
      tellBeforeAfter: a.tellBeforeAfter !== false,
      // The form when the prompt is made of its sections (or empty); free text otherwise.
      promptMode: parts ? 'form' : 'free',
      role: parts?.role ?? '', how: parts?.how ?? '', ret: parts?.ret ?? '',
      prompt: parts ? '' : (a.prompt ?? ''),
    };
  }

  /** A preset over the defaults → a new agent's form. Pure. */
  function formFromPreset(p, defaults = {}) {
    return formFromAgent({ ...p, prompt: composePrompt(p) }, defaults);
  }

  /** The prompt the form stands for, in either mode. */
  const promptOf = (f) => (f.promptMode === 'free' ? String(f.prompt) : composePrompt(f));

  /** Switch the prompt editor: form → free carries the parts over as text; free → form splits it when it can. */
  function switchMode(f, mode) {
    if (mode === f.promptMode) return { form: f, note: null };
    if (mode === 'free') return { form: { ...f, promptMode: 'free', prompt: composePrompt(f) }, note: null };
    const parts = parsePrompt(f.prompt);
    if (parts) return { form: { ...f, promptMode: 'form', ...parts, prompt: '' }, note: null };
    return { form: { ...f, promptMode: 'form', role: '', how: String(f.prompt).trim(), ret: '', prompt: '' },
      note: 'Your text is under "How to work" — move what belongs to Role and What to return.' };
  }

  /** The body the REST takes. Numbers stay numbers when they parse; the server checks ranges. */
  function payloadFromForm(f) {
    const num = (v) => (String(v).trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : v);
    return {
      name: String(f.name).trim(), description: String(f.description).trim(),
      useWhen: String(f.useWhen ?? '').trim(), notFor: String(f.notFor ?? '').trim(), model: f.model,
      tools: [...f.tools], maxRounds: num(f.maxRounds), resultChars: num(f.resultChars), tellLimits: !!f.tellLimits, think: !!f.think, unattended: !!f.unattended,
      enabled: !!f.enabled, team: [...(f.team || [])], teamCalls: num(f.teamCalls ?? 6), offeredTo: f.offeredTo === 'team' ? 'team' : 'chat',
      workspace: f.workspace || 'off',
      reportOnly: !!f.reportOnly,
      checked: !!f.checked, closing: f.closing || '', closer: !!f.closer,
      before: f.before || '', beforeReplaces: !!f.before && !!f.beforeReplaces, after: f.after || '', afterReplaces: !!f.after && !!f.afterReplaces,
      tellBeforeAfter: f.tellBeforeAfter !== false, prompt: promptOf(f),
    };
  }

  /** The built-in agents' mark: a hammer and a wrench crossed, in the top bar icons' line style. */
  function toolsIcon(size = 13) {
    return `<svg class="ap-builtin-icon" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${size < 15 ? 2 : 1.8}" stroke-linecap="round" stroke-linejoin="round" aria-label="Built-in agent" role="img"><title>Built-in agent — comes with the app</title>`
      + '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>'
      + '<path d="M10.9 5.2 8.8 3.1 3.1 8.8 5.2 10.9z"/><path d="M8.1 8.1 12.5 12.5M14.5 14.5 20 20"/></svg>';
  }

  // The fields a built-in agent's shipped version sets (services/builtinAgents.js BUILTIN_FIELDS):
  // project folder, test command and On are the user's and never count as a change.
  const BUILTIN_FIELDS = ['name', 'description', 'useWhen', 'notFor', 'model', 'tools', 'maxRounds', 'resultChars', 'tellLimits', 'think', 'unattended', 'teamCalls', 'offeredTo', 'workspace', 'reportOnly', 'checked', 'closer', 'team', 'before', 'after', 'closing', 'beforeReplaces', 'afterReplaces', 'prompt'];
  const BUILTIN_LABELS = { name: 'name', description: 'what it does', useWhen: 'use when', notFor: 'not for', model: 'model', tools: 'tools', maxRounds: 'rounds', resultChars: 'answer size', tellLimits: 'tell limits', think: 'Think', unattended: 'Unattended', teamCalls: 'team calls', offeredTo: 'offered to', workspace: 'each run', reportOnly: 'report only', checked: 'checked by Tester', closer: 'Closer', team: 'team', before: 'Before', after: 'After', closing: 'Closing', beforeReplaces: 'Before replaces', afterReplaces: 'After replaces', prompt: 'prompt' };

  /**
   * A built-in's links (kinds in the shipped spec: { team: [kinds], before, after }) as the ids its
   * fellow built-ins have in this install — the same as builtinLinks() on the server. Pure.
   */
  function resolveBuiltinLinks(links = {}, agents = []) {
    const idOf = (k) => agents.find(a => a.builtin === k)?.id || '';
    return { team: (links.team || []).map(idOf).filter(Boolean), before: links.before ? idOf(links.before) : '', after: links.after ? idOf(links.after) : '', closing: links.closing ? idOf(links.closing) : '' };
  }

  /** Which shipped fields the form now differs in (live, unsaved edits included). `links` = resolveBuiltinLinks(). Pure. */
  function builtinFormChanges(form, defaults, links = {}) {
    if (!form || !defaults) return [];
    const p = payloadFromForm(form);
    const want = { beforeReplaces: false, afterReplaces: false, checked: false, closer: false, ...defaults, team: [], before: '', after: '', closing: '', ...(Array.isArray(links) ? { team: links } : links) };
    const norm = (v) => (Array.isArray(v) ? [...v].map(String).sort().join(',') : String(v ?? '').replace(/\r\n/g, '\n').trim());
    return BUILTIN_FIELDS.filter(f => f in want && norm(p[f]) !== norm(want[f]))
      .filter(f => !(f === 'name' && new RegExp(`^${defaults.name}( \\d+)?$`).test(p.name)));   // "Coder 2" is its default name
  }

  /** The form with one field back at its shipped value (not saved). Pure. */
  function revertBuiltinField(form, field, defaults, links = {}) {
    const l = { team: [], before: '', after: '', closing: '', ...(Array.isArray(links) ? { team: links } : links) };
    const shipped = field in l ? l[field] : field in defaults ? defaults[field] : (['beforeReplaces', 'afterReplaces', 'checked', 'closer'].includes(field) ? false : undefined);
    return formFromAgent({ ...payloadFromForm(form), [field]: shipped });
  }

  function sameForm(a, b) {
    if (!a || !b) return a === b;
    const norm = (f) => JSON.stringify({ ...payloadFromForm(f), tools: [...f.tools].sort(), team: [...(f.team || [])].sort() });
    return norm(a) === norm(b);
  }

  /** Tools grouped by plugin: groups with something usable first, then by name. */
  function toolGroups(tools = []) {
    const groups = new Map();
    for (const t of tools) {
      const key = t.plugin || t.group || 'Other';
      if (!groups.has(key)) groups.set(key, { plugin: key, alwaysOn: !!t.alwaysOn, tools: [] });
      groups.get(key).tools.push({ ...t, openAccess: OPEN_ACCESS[t.name] || null });
    }
    return [...groups.values()].sort((x, y) => {
      const ax = x.tools.some(t => t.available), ay = y.tools.some(t => t.available);
      if (ax !== ay) return ax ? -1 : 1;
      if (x.alwaysOn !== y.alwaysOn) return x.alwaysOn ? -1 : 1;
      return x.plugin.localeCompare(y.plugin);
    });
  }

  /** The Think checkbox for the chosen model: can it be ticked, and the note under it. */
  function thinkState(model, think) {
    if (!model) return { can: false, note: 'Pick a model first.' };
    if (model.alwaysThinks) return { can: false, always: true, note: `${model.id === 'main' ? 'The chat\'s current model' : model.label}${model.model ? ` (${model.model})` : ''} always thinks: its thinking cannot be switched off, so this box has no effect. Slower and more output tokens than a model with Think off.` };
    if (model.canThink) return { can: true, note: think ? 'The model reasons before each step: slower, better at planning several calls.' : 'No reasoning: faster; fine for fetching, extracting and reformatting.' };
    const who = model.id === 'main' ? 'The chat\'s current model' : model.label;
    return { can: false, note: `${who} cannot have its thinking switched${model.model ? ` (${model.model})` : ''}, so this has no effect${think ? ' — it is stored as on and applies when the model can' : ''}.` };
  }

  /**
   * The picker's groups: those with a usable tool, or with a tool this agent already has, are
   * shown; groups whose plugin is off fold into one row. Pure.
   */
  function splitGroups(groups, selected = []) {
    const shown = [], folded = [];
    for (const g of groups) (g.tools.some(t => t.available || selected.includes(t.name)) ? shown : folded).push(g);
    return { shown, folded };
  }

  /** A tool's description cut to its first sentence, for the one-line row (the tooltip has it all). */
  function firstSentence(text = '') {
    const m = String(text).match(/^.*?[.!?](?=\s|$)/);
    return (m ? m[0] : String(text)).trim();
  }

  /** The server's 400 errors → { field: [messages] }. */
  function errorsByField(errors = []) {
    const out = {};
    for (const e of errors) (out[e.field || 'form'] ||= []).push(e.message);
    return out;
  }

  /** The plugins that are off among those agent `a`'s tools need (its tool-off warnings). */
  function offPluginsIn(a) {
    return [...new Set((a.warnings || []).filter(w => w.field === 'tools' && w.offPlugin).map(w => w.offPlugin))];
  }

  /** The Before / After steps agent `a` will skip because a plugin they need is off (checkStages marks them `skips`). */
  function skipsOf(a) {
    return (a.warnings || []).filter(w => w.skips);
  }

  /** Why the chat does not offer this agent now, from the list entry (mirrors unavailableReason()). */
  function offerState(a) {
    if (!a.enabled) return { offered: false, text: 'switched off' };
    if (a.errors?.length) return { offered: false, text: a.errors[0].message };
    const blocked = (a.warnings || []).find(x => x.blocks);
    if (blocked) return { offered: false, text: blocked.message, tip: (a.warnings || []).filter(x => x.field === 'team').map(x => x.message).join('\n') };
    // Tools that are off: a short row ("not offered — web_fetch is off"), every message as the tooltip.
    const off = (a.warnings || []).filter(x => x.field === 'tools');
    if (off.length) {
      const names = off.map(x => (x.message.match(/^"([^"]+)"/) || [])[1]).filter(Boolean);
      // Run after another agent: say it is skipped there, and which plugin to turn on.
      const plugins = [...new Set(off.map(x => x.offPlugin).filter(Boolean))];
      if (plugins.length && a.stagedBy?.length) return { offered: false, text: `skipped after ${a.stagedBy.join(', ')} — the ${plugins.join(' and ')} plugin${plugins.length > 1 ? 's are' : ' is'} off`, tip: off.map(x => x.message).join('\n') };
      return { offered: false, text: `not offered — ${names.join(', ') || 'a tool'} ${names.length > 1 ? 'are' : 'is'} off`, tip: off.map(x => x.message).join('\n') };
    }
    const w = (a.warnings || []).find(x => x.field === 'model');
    if (w) return { offered: false, text: w.message };
    // Kept for its coordinators: not a problem, so not a warning — unless nothing can call it.
    if (a.offeredTo === 'team') {
      const by = [...(a.leaders || []), ...(a.stagedBy || []).filter(n => !(a.leaders || []).includes(n))];
      return by.length
        ? { offered: false, team: true, text: `other agents only — called by ${by.join(', ')}` }
        : { offered: false, text: 'other agents only, and no agent calls it: nothing can call it' };
    }
    const left = (a.warnings || []).filter(x => x.field === 'team');
    if (left.length) return { offered: true, warn: true, text: `offered — ${plural(left.length, 'team member')} cannot run now`, tip: left.map(x => x.message).join('\n') };
    const twin = (a.warnings || []).find(x => x.lookalike?.length);
    if (twin) return { offered: true, warn: true, text: `offered — the chat cannot tell it from ${twin.lookalike.join(', ')}`, tip: twin.message };
    if ((a.warnings || []).some(x => x.field === 'prompt')) return { offered: true, warn: true, text: 'offered — but it has no tools for what its prompt asks' };
    return { offered: true, text: 'offered to the chat' };
  }

  /**
   * The list row's bulb (pure): red = switched off; amber = on, but a plugin it needs is off (or
   * something else keeps it from running); green = offered to the chat; blue = fine, but not offered
   * to the chat (kept for other agents, or the Agents plugin is off). `plugins` = the off plugins
   * (named in the tip only); `tip` explains the colour. Why (2026-12-17): the old status line was cut
   * off by a long model label, hiding "plugin off" for Coder and Coder Solo.
   */
  function bulbOf(a, { pluginOn = true } = {}) {
    // A Before / After step skipped because its plugin is off: a ⚠ beside the bulb, said in the same tip.
    const skips = skipsOf(a).map(w => {
      const p = w.offPlugins || [];
      return `⚠ ${w.field === 'before' ? 'Before' : 'After'} it, ${w.skips} is skipped: the ${p.join(' and ')} plugin${p.length > 1 ? 's are' : ' is'} off.`;
    });
    const b = bulbColour(a, pluginOn);
    return { ...b, skips: skips.length > 0, tip: skips.length ? `${b.tip}\n${skips.join('\n')}` : b.tip };
  }

  function bulbColour(a, pluginOn) {
    const plugins = offPluginsIn(a);
    const off = plugins.length ? `the ${plugins.join(' and ')} plugin${plugins.length > 1 ? 's are' : ' is'} off` : '';
    const o = offerState(a);
    const detail = (t) => (t && t !== o.text ? `\n${t}` : '');
    if (!a.enabled) return { color: 'red', plugins, tip: `Red — switched off: the chat and other agents cannot call it.${off ? `\nAlso, ${off}: turn it on in Plugins before you switch the agent on.` : ''}` };
    if (plugins.length) return { color: 'amber', plugins, tip: `Amber — on, but ${off}, so it cannot run. Turn ${plugins.length > 1 ? 'them' : 'it'} on in Plugins.` };
    if (!o.offered && !o.team && !(a.offeredTo === 'team' && /^other agents only/.test(o.text))) return { color: 'amber', plugins, tip: `Amber — on, but it cannot run now: ${o.text}${detail(o.tip)}` };
    if (o.offered && pluginOn !== false) return { color: 'green', plugins, tip: `Green — offered to the chat.${o.warn ? `\nBut: ${o.text.replace(/^offered — /, '')}${detail(o.tip)}` : ''}` };
    if (o.offered) return { color: 'blue', plugins, tip: 'Blue — ready, but not offered to the chat: the Agents plugin is off.' };
    return { color: 'blue', plugins, tip: `Blue — ready, but not offered to the chat: ${o.text}.` };
  }

  /**
   * The Team picker's rows for the agent being edited (`selfId`; null = new): every other agent of
   * the user's, with why it cannot be picked — it leads a team itself (one level only). → rows, and
   * `leadBy`: the coordinators this agent is a member of (then it cannot have a team). Pure.
   */
  function teamChoices(agents = [], selfId = null, team = []) {
    const mine = agents.filter(a => !a.app && a.id !== selfId);
    const leadBy = mine.filter(c => (c.team || []).includes(selfId)).map(c => c.name);
    const rows = mine.map(a => ({
      id: a.id, name: a.name, checked: team.includes(a.id),
      blocked: a.team?.length ? `${a.name} leads a team of its own` : null,
      note: a.offeredTo === 'team' ? 'other agents only' : '',
    }));
    return { rows, leadBy };
  }

  /**
   * The Before / After pickers' choices for the agent being edited (`selfId`; null = new): blank,
   * then every other agent of the user's (never an app agent), with a note when it is off or kept
   * for other agents. A saved value naming no agent stays listed, marked missing. Pure.
   */
  function stageChoices(agents = [], selfId = null, value = '') {
    const rows = [{ id: '', name: '— nothing —', note: '' }];
    for (const a of agents.filter(x => !x.app && x.id !== selfId)) {
      rows.push({ id: a.id, name: a.name, note: a.enabled === false ? 'off' : a.offeredTo === 'team' ? 'other agents only' : '' });
    }
    if (value && !rows.some(r => r.id === value)) rows.push({ id: value, name: value, note: 'missing' });
    return rows;
  }

  /**
   * The Closing choices for a checked agent (docs/dev/AGENTS_DESIGN.md, "Closing: the Closer type"):
   * the agents marked Closer, then None. Blank means the project's only Closer; with several, blank
   * is no choice yet (`needsChoice`: the editor asks before saving); with none, blank is None. A
   * value no longer a Closer stays listed, marked. → { options: [{ value, label }], closers, needsChoice }. Pure.
   */
  function closingChoices(agents = [], selfId = null, value = '') {
    const closers = agents.filter(a => !a.app && a.id !== selfId && a.closer === true);
    const v = String(value || '');
    const options = [];
    if (closers.length === 1) options.push({ value: '', label: `${closers[0].name} — the project's only Closer` });
    else if (closers.length > 1) options.push({ value: '', label: '— pick a Closer —' });
    else options.push({ value: '', label: 'None — no agent is marked Closer yet' });
    if (closers.length > 1 || (closers.length === 1 && v === closers[0].id)) for (const c of closers) options.push({ value: c.id, label: c.name });
    if (v && v !== 'none' && !closers.some(c => c.id === v)) options.push({ value: v, label: `${agents.find(a => a.id === v)?.name || v} (not a Closer)` });
    options.push({ value: 'none', label: 'None — leave the Tester\'s tests on a branch for me' });
    return { options, closers: closers.map(c => c.name), needsChoice: closers.length > 1 && !v };
  }

  /** The list entry for the sealed Tester: not a file, never edited — it opens a read-only page. */
  const TESTER_ID = '__tester';

  /**
   * The Tester's read-only page: what it is, which agents it checks (each with its Closing) and the
   * Closers — from the project's agents. → { checked: [{ name, closing }], closers: [names] }. Pure.
   */
  function testerOverview(agents = []) {
    const mine = agents.filter(a => !a.app);
    const closers = mine.filter(a => a.closer === true);
    const checked = mine.filter(a => a.checked === true).map(a => {
      const v = String(a.closing || '').toLowerCase();
      const named = v && v !== 'none' ? mine.find(c => c.id === v || c.name.toLowerCase() === v) : null;
      const closing = v === 'none' ? 'None' : named ? (named.closer ? named.name : `${named.name} (not a Closer: none closes)`) : v ? `${v} (missing: none closes)`
        : closers.length === 1 ? closers[0].name : closers.length ? 'not chosen: none closes' : 'None';
      return { name: a.name, closing };
    });
    return { checked, closers: closers.map(c => c.name) };
  }

  /** The note beside After while Checked by Tester is ticked (it then runs on DONE only). Pure. */
  const CHECKED_AFTER_NOTE = 'Runs after the Tester\'s check and the closing, only on DONE; on NOT DONE the chain stops here and the caller gets the Tester\'s hint.';

  /**
   * Runs in display order: a coordinator's members, and an agent's Before and After, right under it,
   * indented one step per level (an After's own After goes deeper). Pure.
   */
  function nestRuns(runs = []) {
    const ids = new Set(runs.map(r => r.id));
    const out = [];
    const seen = new Set();
    const add = (r, depth, parent) => {
      if (seen.has(r.id)) return;
      seen.add(r.id);
      out.push(depth ? { run: r, depth, parent } : { run: r, depth: 0 });
      for (const c of runs.filter(x => x.parentRunId === r.id).reverse()) add(c, depth + 1, r.agent);
    };
    for (const r of runs) if (!(r.parentRunId && ids.has(r.parentRunId))) add(r, 0);
    return out;
  }

  // Same expression as NEEDS_TOOLS_RE in services/agents.js (the server stores the warning).
  const NEEDS_TOOLS_RE = /\b(fetch\w*|search\w*|look(?:s|ing)? up|brows\w*|download\w*|web ?pages?|websites?|urls?|https?:\/\/\S+|[\w-]+\.(?:com|org|net|io|gov|edu))\b/i;

  /** Live, in the editor: a form with no tools whose description or prompt asks to fetch or search. Pure. */
  function noToolsWarning(f) {
    if (!f || f.tools.length) return null;
    const m = `${f.description}\n${promptOf(f)}`.match(NEEDS_TOOLS_RE);
    return m ? `No tools are ticked, but the prompt asks it to reach outside the task ("${m[0]}"). Without web_fetch or web_search it can only say it cannot — tick the tool it needs.` : null;
  }

  const secs = (ms) => (ms == null ? '—' : ms < 1000 ? `${ms} ms` : ms < 60000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(ms / 60000)}m ${Math.round((ms % 60000) / 1000)}s`);
  const nf = (n) => (n == null ? '—' : Number(n).toLocaleString('en-US'));
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const argLine = (args) => Object.entries(args || {}).map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`).join(', ') || 'no arguments';

  /** One run's events → rows { t, text, tone, result? } for the timeline. */
  function runRows(run) {
    const rows = [];
    for (const e of run?.events || []) {
      const t = secs(e.t);
      switch (e.type) {
        case 'start': rows.push({ t, tone: 'dim', text: `started on ${run.model?.label || 'the model'}${run.model?.name ? ` (${run.model.name})` : ''}` }); break;
        case 'round_start': rows.push({ t, tone: 'dim', text: `round ${e.round + 1}: prompt ${nf(e.promptTokens)} of ${nf(e.limit)} tokens${e.load ? ` · server slots in use ${e.load.busy} of ${e.load.total}` : ''}` }); break;
        case 'first_token': rows.push({ t, tone: e.waitMs > 10000 ? 'warn' : 'dim', text: `first token after ${secs(e.waitMs)}` }); break;
        case 'round_end': rows.push({ t, tone: 'dim', text: `round ${e.round + 1} done in ${secs(e.ms)} · ${nf(e.completionTokens)} tokens written${e.reasoningChars ? ` (${nf(e.reasoningChars)} chars of reasoning)` : ''}${e.tokPerSec ? ` at ${e.tokPerSec} tok/s` : ''}${e.promptCached != null ? ` · prompt ${nf(e.promptProcessed)} read, ${nf(e.promptCached)} cached` : ''}` }); break;
        case 'tool_start': break;
        case 'tool_use': rows.push({
          t, tone: e.outcome === 'failed' || e.outcome === 'denied' ? 'warn' : 'ok',
          text: `${e.outcome === 'failed' ? '⚠' : e.outcome === 'denied' ? '⚠' : '✓'} ${e.name} — ${argLine(e.args)} · ${secs(e.ms)}${e.outcome === 'failed' ? ` · failed: ${e.detail || ''}` : e.outcome === 'denied' ? ' · denied' : e.outcome === 'fallback' ? ' · fallback' : ''} · ${nf(e.resultChars)} chars`,
          result: e.result ?? null, dropped: !!e.dropped,
        }); break;
        case 'status': rows.push({ t, tone: 'warn', text: e.text }); break;
        case 'end': rows.push({ t, tone: e.status === 'done' ? 'ok' : 'warn', text: `${e.status} (${e.ended || '—'})${e.error ? ` — ${e.error}` : ''}` }); break;
        default: break;
      }
    }
    return rows;
  }

  /** A check row's result in words (the Runs tab). Pure. */
  function checkRowWords(x) {
    const flags = (x.flags || []).length ? ` (${x.flags.join(', ')})` : '';
    const base = { pass: 'passed', fail: `failed${x.exit != null ? `, exit ${x.exit}` : ''}`, flaky: 'flaky: failed, then passed with nothing changed', 'changed-after-fail': 'passed only after its test changed', untested: 'untested' }[x.result] || x.result;
    return `${base}${x.why && x.result !== 'pass' ? ` — ${x.why}` : ''}${flags}`;
  }

  function runIcon(r) {
    return r.status === 'running' ? '⏳' : r.status === 'done' ? '✓' : r.status === 'stopped' ? '■' : '⚠';
  }

  /**
   * Where a field ends up, for the chips beside its label: `chat` = the agent's line in the chat's
   * "## Agents" block, `agent` = the agent's own system prompt, `run` = applied by the app (no text).
   * `on` false = not at the moment, with the tip saying why. Mirrors agentsSection() and
   * buildAgentPrompt(); the Preview button shows the real text. Pure.
   */
  const DESTS = { chat: 'Chat', agent: 'Agent', run: 'Enforced' };
  function fieldRoutes(field, form = {}) {
    const f = form || {};
    const told = f.tellLimits === true;
    const hasTools = (f.tools || []).length > 0 || (f.team || []).length > 0;   // a team brings the agent tool
    const promptEmpty = !String(promptOf(f) || '').trim();
    const main = !f.model || f.model === 'main';
    const R = (to, on, tip) => ({ to, label: DESTS[to], on, tip });
    switch (field) {
      case 'name': return [
        R('chat', true, 'Starts its line in the chat. The chat calls the agent by this name.'),
        R('agent', promptEmpty, 'Used in the agent\'s prompt only when the Prompt field is blank.'),
      ];
      case 'description': return [R('chat', true, 'Tells the chat what the agent does. The agent never sees it.')];
      case 'useWhen': return [R('chat', true, 'Shown to the chat as "Use when: …". The agent never sees it.')];
      case 'notFor': return [R('chat', true, 'Shown to the chat as "Not for: …". The agent never sees it.')];
      case 'model': return [
        R('chat', !main, main ? 'Not shown for "main". Any other model is shown as "runs on …".' : 'Shown to the chat as "runs on …".'),
        R('agent', hasTools, hasTools ? 'Sets the tool-call syntax its prompt teaches.' : 'No effect on the prompt while the agent has no tools.'),
        R('run', true, 'The model that runs the agent. "main" = the chat\'s current model.'),
      ];
      case 'maxRounds': return [
        R('agent', told, told ? 'Stated in its prompt under "Your limits".' : 'Not stated up front, but it sees "Rounds left: N" after each tool round.'),
        R('run', true, 'After this many tool rounds it must answer, without tools.'),
      ];
      case 'resultChars': return [
        R('agent', told, told ? 'Stated in its prompt under "Your limits".' : 'Not stated. It finds out only when its answer is cut.'),
        R('run', true, 'A longer answer is cut to this length.'),
      ];
      case 'tellLimits': return [R('agent', told, told ? 'Adds a "Your limits" section to its prompt.' : 'No "Your limits" section. The limits are enforced anyway.')];
      case 'think': return [R('run', true, 'A model setting, not prompt text. Works only on models that can switch thinking.')];
      case 'unattended': return [R('agent', true, f.unattended ? 'Its "Questions" section says nobody can answer: it decides and lists what it assumed.' : 'Its "Questions" section lets it begin an answer with STOP and ask you; it goes on with your answers.'), R('run', true, f.unattended ? 'A STOP is never shown to you: it is told to decide.' : 'A STOP opens a dialog for your answers (Skip = it decides), unless the turn is Unattended.')];
      case 'tools': {
        const own = (f.tools || []).length > 0;
        return [
        R('chat', true, own ? 'Shown to the chat as "(tools: …)".' : 'Shown to the chat as "(no tools)".'),
        R('agent', true, own ? 'Its prompt lists these tools and how to call them.' : (f.team || []).length ? 'Its prompt lists only the "agent" tool, for its team.' : 'Its prompt says it has no tools.'),
        R('run', true, 'It can call only these tools. Other agents only through its Team.'),
      ]; }
      case 'prompt': return [R('agent', true, 'Your instructions to the agent. The chat never sees them. The Preview prompt button at the bottom shows everything the agent gets.')];
      case 'teamCalls': {
        const has = (f.team || []).length > 0;
        return [
          R('agent', has, has ? 'Stated in its "Your team" section: "You have N team calls in this run."' : 'No effect while no one is in its team.'),
          R('run', has, has ? 'A call past this many is refused: it must answer from what the team reported.' : 'No effect while no one is in its team.'),
        ];
      }
      case 'team': {
        const has = (f.team || []).length > 0;
        return [
          R('chat', has, has ? 'Shown to the chat as "(team: …)".' : 'Nothing shown while no one is ticked.'),
          R('agent', has, has ? 'Its prompt gets a "Your team" section: one line per member, and the "agent" tool to call them.' : 'No team section in its prompt.'),
          R('run', true, 'It can call only these agents, at most 6 times per run. They cannot call anyone.'),
        ];
      }
      case 'offeredTo': {
        const team = f.offeredTo === 'team';
        return [
          R('chat', !team, team ? 'Not listed for the chat: only coordinators that have it in their team call it.' : 'Listed for the chat, and for any coordinator that has it in its team.'),
        ];
      }
      case 'workspace': {
        const on = (f.workspace || 'off') !== 'off';
        return [
          R('agent', false, on ? 'Nothing: it is told only the folder it works in.' : 'Nothing.'),
          R('run', true, on ? 'Each run gets a workspace of its own made from the project folder, so several runs work at once. When a run ends with an answer, its work is brought into the project and the workspace removed; a run that fails leaves nothing behind. With none possible, runs take turns in the folder.' : 'Its runs work in the project folder itself.'),
        ];
      }
      case 'reportOnly': return [
        R('agent', false, 'Nothing: its prompt should say that its files stay off the project.'),
        R('run', true, f.reportOnly ? 'With a workspace, what it writes is never brought into the project: it is kept on a branch report/<agent>-<time>, named in its result, and only the newest 3 such branches are kept. Its answer is the result.' : 'With a workspace, its work is brought into the project when it answers.'),
      ];
      case 'before': case 'after': {
        const has = !!f[field], before = field === 'before', told = has && f.tellBeforeAfter !== false;
        return [
          R('chat', told, told ? 'Named in its line: the caller is told what runs before and after it.' : has ? 'Not named: "Tell" is off.' : 'Nothing while blank.'),
          R('agent', told, told ? 'Its prompt gets a "Before and after you" section.' : has ? 'Not told: "Tell" is off.' : 'Nothing while blank.'),
          R('run', has, has ? (before ? 'Runs first, on the task as the caller wrote it; its answer goes to this agent.' : 'Runs last, on the same task; its answer comes back with this agent\'s.') : 'Nothing runs.'),
        ];
      }
      case 'beforeReplaces': case 'afterReplaces': {
        const which = field === 'beforeReplaces' ? 'before' : 'after', has = !!f[which], on = has && !!f[field];
        return [R('run', has, !has ? 'Nothing while blank.' : which === 'before'
          ? (on ? 'This agent gets Before\'s answer only; the request is not passed on.' : 'This agent gets the request, then Before\'s answer.')
          : (on ? 'After gets this agent\'s answer; the caller gets After\'s answer instead.' : 'After gets the same task, not this agent\'s answer; its answer is added.'))];
      }
      case 'tellBeforeAfter': {
        const has = !!(f.before || f.after), on = has && f.tellBeforeAfter !== false;
        return [
          R('chat', on, on ? 'The caller\'s line names them.' : 'Nothing added.'),
          R('agent', on, on ? 'Adds a "Before and after you" section to its prompt.' : 'No section. They still run.'),
        ];
      }
      case 'checked': return [
        R('chat', !!f.checked, f.checked ? 'Its line tells the caller that its answer comes with DONE or NOT DONE, and to pass a NOT DONE hint on as it is.' : 'Nothing.'),
        R('agent', !!f.checked, f.checked ? 'Its prompt gets "The Tester checks your work": the Tester reads only what a user sees, so it describes what it built in the README and --help.' : 'Nothing.'),
        R('run', !!f.checked, f.checked ? 'After it, the sealed Tester checks its work against the request\'s numbered requirements. DONE: its Closing runs, then After. NOT DONE: the chain stops, and the caller gets the verdict and the hint.' : 'No check: After runs on every answer.'),
      ];
      case 'closing': return [
        R('run', !!f.checked, !f.checked ? 'No effect while Checked by Tester is off.' : f.closing === 'none' ? 'On DONE nothing closes: the Tester\'s tests stay on a branch for you.' : 'On DONE this Closer runs with the Tester\'s verdict and its branch; the app deletes the Tester\'s branches after it.'),
      ];
      case 'closer': return [
        R('agent', !!f.closer, f.closer ? 'Its prompt gets the closing contract: settle the Tester\'s branch first, never change the program or a test\'s expected values.' : 'Nothing.'),
        R('run', !!f.closer, f.closer ? 'Runs only from a checked agent\'s Closing, after a DONE — always in a workspace, never called by the chat.' : 'An ordinary agent.'),
      ];
      case 'enabled': return [
        R('chat', f.enabled !== false && f.offeredTo !== 'team', f.enabled === false ? 'Not listed for the chat.' : f.offeredTo === 'team' ? 'Kept for its coordinators (see Offered to).' : 'Listed for the chat, unless it has errors or a tool or model problem.'),
        R('run', true, 'When off, it cannot be called, even by name.'),
      ];
      default: return [];
    }
  }

  /** The project's open check as one line (GET /api/agents/open; services/tester/open.js). Pure. */
  function openLineText(o) {
    if (!o) return '';
    const ids = [...new Set((o.failing || []).map(f => f.req))];
    const when = o.at ? new Date(o.at).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
    return `Open: ${o.owner} · NOT DONE · ${ids.length} failing${ids.length ? ` (${ids.join(', ')})` : ''}${when ? ` · ${when}` : ''}`;
  }

  /**
   * The PROJECT.md reminder (2026-12-20): after direct coding PROJECT.md falls behind, since only the
   * agents' chain runs Project by itself. → { text, button } | null — null below the threshold or
   * with no Project agent (GET /api/agents/project → projectMd). Pure.
   */
  const PROJECT_MD_STALE = 3;
  function projectMdNote(pm) {
    if (!pm) return null;
    if (!pm.tracked) return { text: 'No PROJECT.md yet: the briefing every agent reads before it starts.', button: 'Create it' };
    if (pm.since < PROJECT_MD_STALE) return null;
    return { text: `PROJECT.md: ${pm.since} commits since it was last updated.`, button: 'Update it' };
  }

  const helpers = { projectMdNote, PROJECT_MD_STALE, openLineText, bulbOf, skipsOf, offPluginsIn, builtinFormChanges, revertBuiltinField, resolveBuiltinLinks, toolsIcon, BUILTIN_FIELDS, teamChoices, stageChoices, closingChoices, CHECKED_AFTER_NOTE, testerOverview, TESTER_ID, nestRuns, fieldRoutes, DESTS, NEEDS_TOOLS_RE, noToolsWarning, composePrompt, parsePrompt, PRESETS, formFromPreset, switchMode, promptOf, splitGroups, firstSentence, thinkState, formFromAgent, payloadFromForm, sameForm, toolGroups, errorsByField, offerState, runRows, runIcon, checkRowWords, secs, FIELDS, OPEN_ACCESS };
  if (typeof window !== 'undefined') window.AgentsPanel = helpers;
  if (typeof document === 'undefined' || (typeof window !== 'undefined' && window.__agentsPanelNoUI)) return;

  // ── UI ──────────────────────────────────────────────
  const button = document.getElementById('agents-toggle');
  const pluginPanel = document.getElementById('plugin-config-panel');
  if (!button || !pluginPanel) return;

  const css = `
  #agents-panel{position:absolute;inset:0;z-index:40;background:#09090b;overflow-y:auto;padding:28px 24px 32px;color:#d4d4d8;font-size:13px;line-height:1.45}
  #agents-panel.ap-hidden{display:none}
  #agents-panel .ap-wrap{max-width:1200px;margin:0 auto}
  #agents-panel .ap-head{display:flex;align-items:center;gap:16px;margin-bottom:14px}
  #agents-panel .ap-proj{color:#d4d4d8;font-size:13px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  #agents-panel .ap-proj small{color:#71717a;font-size:11px;margin-left:6px}
  #agents-panel .ap-setup label{display:flex;gap:8px;align-items:flex-start;padding:5px 2px;cursor:pointer}
  #agents-panel .ap-setup label.off{cursor:default;opacity:.55}
  #agents-panel .ap-setup small{display:block;color:#71717a;font-size:11px}
  #agents-panel h2{font-size:18px;font-weight:600;color:#e4e4e7;margin:0}
  #agents-panel .ap-tabs{display:flex;gap:4px;margin-left:12px}
  #agents-panel .ap-tab{padding:4px 12px;border-radius:6px;color:#a1a1aa;cursor:pointer}
  #agents-panel .ap-tab.on{background:#27272a;color:#e4e4e7}
  #agents-panel .ap-close{margin-left:auto;color:#71717a;font-size:24px;line-height:1;width:36px;height:36px;border-radius:8px;cursor:pointer}
  #agents-panel .ap-close:hover{color:#e4e4e7;background:#3f3f46}
  #agents-panel .ap-banner{border-radius:8px;padding:8px 12px;margin-bottom:12px;border:1px solid;display:flex;gap:12px;align-items:center}
  #agents-panel .ap-banner.warn{background:#422006;border-color:#854d0e;color:#fde68a}
  #agents-panel .ap-banner.info{background:#1e1b4b;border-color:#3730a3;color:#c7d2fe}
  #agents-panel .ap-banner.ok{background:#052e16;border-color:#166534;color:#bbf7d0}
  #agents-panel .ap-banner.info{display:block}
  #agents-panel .ap-sec{color:#a1a1aa;font-size:11px;text-transform:uppercase;letter-spacing:.05em;font-weight:600;margin:14px 2px 6px;padding-top:10px;border-top:1px solid #27272a}
  #agents-panel .ap-sec:first-of-type{border-top:0;padding-top:0;margin-top:4px}
  #agents-panel .ap-sec small{display:block;text-transform:none;letter-spacing:0;font-weight:400;color:#71717a;font-size:11px;margin-top:1px}
  #agents-panel .ap-draft{border:1px solid #27272a;border-radius:8px;padding:8px 10px 10px;margin:8px 0 4px}
  #agents-panel .ap-draft label.ap-l{margin-top:0}
  #agents-panel .ap-draftrow{display:flex;gap:10px;align-items:center;margin-top:6px;flex-wrap:wrap}
  #agents-panel .ap-draftrow .ap-hint{margin:0}
  #agents-panel .ap-cols{display:grid;grid-template-columns:300px 1fr;gap:14px;align-items:start}
  #agents-panel .ap-card{background:#18181b;border:1px solid #27272a;border-radius:10px;padding:12px 14px;min-width:0}
  #agents-panel .ap-item{padding:8px 10px;border-radius:8px;cursor:pointer;border:1px solid transparent;margin-bottom:4px}
  #agents-panel .ap-item:hover{background:#27272a}
  #agents-panel .ap-item.on{background:#1e1b4b;border-color:#3730a3}
  #agents-panel .ap-item .ap-name{color:#e4e4e7;font-weight:600}
  #agents-panel .ap-bulb{display:inline-block;width:9px;height:9px;border-radius:50%;margin-right:7px;vertical-align:1px}
  #agents-panel .ap-bulb-green{background:#4ade80;box-shadow:0 0 6px #4ade8099} #agents-panel .ap-bulb-blue{background:#1d4ed8;box-shadow:0 0 7px #2563ebcc}
  #agents-panel .ap-skipwarn{color:#fbbf24;font-size:12px;margin:0 6px 0 -2px;font-weight:400}
  #agents-panel .ap-bulb-amber{background:#fbbf24;box-shadow:0 0 6px #fbbf2499} #agents-panel .ap-bulb-red{background:#ff3b3b;box-shadow:0 0 7px #ff3b3bcc}
  #agents-panel .ap-builtin-icon{display:inline-block;vertical-align:-2px;color:#a5b4fc;flex:none}
  #agents-panel .ap-item .ap-meta{color:#71717a;font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  #agents-panel .ap-ok{color:#4ade80} #agents-panel .ap-warn{color:#fbbf24} #agents-panel .ap-err{color:#f87171} #agents-panel .ap-dim{color:#71717a}
  #agents-panel label.ap-l{display:block;color:#a1a1aa;font-size:12px;margin:12px 0 4px}
  #agents-panel .ap-hint{color:#71717a;font-size:12px;margin-top:3px}
  #agents-panel .ap-count{float:right;color:#71717a;font-size:11px;font-variant-numeric:tabular-nums}
  #agents-panel .ap-count.over{color:#f87171}
  #agents-panel input[type=text],#agents-panel input[type=number],#agents-panel select,#agents-panel textarea{width:100%;background:#09090b;border:1px solid #3f3f46;border-radius:6px;color:#e4e4e7;padding:6px 8px;font:inherit}
  #agents-panel textarea{resize:vertical}
  #agents-panel .ap-presets{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-bottom:6px}
  #agents-panel .ap-modes{display:inline-flex;align-items:center;gap:6px;float:right;margin-right:12px;margin-top:-3px;font-size:11px;color:#71717a}
  #agents-panel .ap-seg{display:inline-flex;border:1px solid #3f3f46;border-radius:6px;overflow:hidden}
  #agents-panel .ap-mode{font:inherit;font-size:11px;padding:2px 10px;background:transparent;color:#d4d4d8;border:0;cursor:pointer}
  #agents-panel .ap-mode+.ap-mode{border-left:1px solid #3f3f46}
  #agents-panel .ap-mode:hover{background:#27272a;color:#fff}
  #agents-panel .ap-mode.on{background:#4f46e5;color:#fff;cursor:default}
  #agents-panel .ap-mode:focus-visible{outline:2px solid #818cf8;outline-offset:-2px}
  #agents-panel textarea.ap-part{min-height:64px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}
  #agents-panel .ap-modal{position:fixed;inset:0;background:rgba(0,0,0,.6);z-index:60;display:flex;align-items:center;justify-content:center;padding:24px}
  #agents-panel .ap-modal>div{background:#18181b;border:1px solid #3f3f46;border-radius:10px;padding:14px 16px;max-width:900px;width:100%;max-height:90vh;overflow-y:auto}
  #agents-panel .ap-modal pre{max-height:none}
  #agents-panel textarea.ap-prompt{min-height:260px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}
  #agents-panel input:focus,#agents-panel select:focus,#agents-panel textarea:focus{outline:none;border-color:#6366f1}
  #agents-panel .ap-fielderr{color:#f87171;font-size:12px;margin-top:3px}
  #agents-panel .ap-fieldwarn{color:#fbbf24;font-size:12px;margin-top:3px}
  #agents-panel .ap-row{display:grid;grid-template-columns:1fr 1fr;gap:12px}
  #agents-panel .ap-tools{columns:260px;column-gap:10px;margin-top:4px}
  #agents-panel .ap-group{border:1px solid #27272a;border-radius:8px;padding:6px 10px;break-inside:avoid;display:inline-block;width:100%;margin-bottom:10px}
  #agents-panel details.ap-fold>summary{color:#a1a1aa;font-size:12px;padding:4px 0 8px;list-style:none}
  #agents-panel details.ap-fold>summary::before{content:'▸ ';color:#71717a} #agents-panel details.ap-fold[open]>summary::before{content:'▾ '}
  #agents-panel .ap-gwarn{color:#fbbf24;text-transform:none;letter-spacing:0;font-weight:400;margin-left:6px}
  #agents-panel .ap-offp{color:#fbbf24}
  #agents-panel .ap-group h4{margin:0 0 4px;font-size:11px;text-transform:uppercase;letter-spacing:.05em;color:#71717a;font-weight:600}
  #agents-panel .ap-tool{display:flex;gap:6px;align-items:center;padding:2px 0;cursor:pointer;min-width:0}
  #agents-panel .ap-tool .ap-tline{display:flex;gap:6px;align-items:baseline;min-width:0;white-space:nowrap}
  #agents-panel .ap-tool .ap-tname{flex-shrink:0}
  #agents-panel .ap-tool.off{opacity:.55}
  #agents-panel .ap-tool small{color:#71717a;font-size:11px;overflow:hidden;text-overflow:ellipsis;min-width:0}
  #agents-panel .ap-tag{font-size:10px;border-radius:4px;padding:0 4px;margin-left:4px}
  #agents-panel .ap-tag.open{background:#422006;color:#fde68a} #agents-panel .ap-tag.offp{background:#27272a;color:#a1a1aa}
  #agents-panel .ap-btn{font-size:12px;color:#c7d2fe;border:1px solid #3f3f46;border-radius:6px;padding:4px 12px;cursor:pointer;background:transparent}
  #agents-panel .ap-btn:hover{background:#27272a}
  #agents-panel .ap-btn.primary{background:#4f46e5;border-color:#4f46e5;color:#fff}
  #agents-panel .ap-btn.primary:hover{background:#6366f1}
  #agents-panel .ap-btn.danger{color:#fca5a5} #agents-panel .ap-btn.armed{background:#7f1d1d;color:#fff;border-color:#991b1b}
  #agents-panel .ap-btn[disabled]{opacity:.45;cursor:default}
  #agents-panel .ap-actions{display:flex;gap:8px;align-items:center;margin-top:14px;position:sticky;bottom:-32px;background:#18181b;padding:10px 0}
  #agents-panel .ap-dirty{color:#fbbf24;font-size:12px}
  #agents-panel .ap-check{display:flex;gap:6px;align-items:center;margin-top:12px;cursor:pointer}
  #agents-panel .ap-checkrow{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-top:12px}
  #agents-panel .ap-checkrow .ap-check{margin-top:0}
  #agents-panel .ap-dests{display:inline-flex;gap:4px;margin-left:6px;vertical-align:1px}
  #agents-panel .ap-dest{font-size:10px;line-height:15px;border-radius:4px;padding:0 5px;border:1px solid transparent;cursor:help;letter-spacing:.02em}
  #agents-panel .ap-dest:focus-visible{outline:2px solid #6366f1;outline-offset:1px}
  #agents-panel .ap-dest.chat{background:#1e1b4b;color:#c7d2fe;border-color:#312e81}
  #agents-panel .ap-dest.agent{background:#052e16;color:#86efac;border-color:#14532d}
  #agents-panel .ap-dest.run{background:#082f49;color:#7dd3fc;border-color:#0c4a6e}
  #agents-panel .ap-dest.off{background:transparent;color:#71717a;border:1px dashed #3f3f46}
  #agents-panel .ap-legend{color:#71717a;font-size:12px;margin:2px 0 4px;line-height:1.9}
  #agents-panel .ap-legend .ap-dest{cursor:default}
  #ap-tip{position:fixed;z-index:70;max-width:300px;background:#27272a;color:#e4e4e7;border:1px solid #3f3f46;border-radius:6px;padding:6px 9px;font-size:12px;line-height:1.4;box-shadow:0 6px 20px rgba(0,0,0,.5);pointer-events:none}
  #ap-tip[hidden]{display:none}
  #ap-tip b{font-weight:600}
  #agents-panel table{width:100%;border-collapse:collapse;font-size:12px}
  #agents-panel td,#agents-panel th{padding:5px 6px;border-top:1px solid #27272a;text-align:left;vertical-align:top}
  #agents-panel th{color:#71717a;font-weight:600}
  #agents-panel tr.ap-run{cursor:pointer} #agents-panel tr.ap-run:hover{background:#27272a} #agents-panel tr.ap-run.on{background:#1e1b4b}
  #agents-panel pre{background:#09090b;border:1px solid #27272a;border-radius:6px;padding:8px 10px;white-space:pre-wrap;overflow-wrap:anywhere;font-size:12px;max-height:340px;overflow-y:auto;margin:6px 0 0}
  #agents-panel .ap-tl td:first-child{color:#71717a;white-space:nowrap;font-variant-numeric:tabular-nums;width:70px}
  #agents-panel details summary{cursor:pointer;color:#a1a1aa}
  #agents-toggle .ap-dot{display:none;width:6px;height:6px;border-radius:999px;background:#818cf8;margin-left:4px;animation:ap-pulse 1.2s infinite}
  #agents-toggle.ap-busy .ap-dot{display:inline-block}
  @keyframes ap-pulse{0%,100%{opacity:.35}50%{opacity:1}}
  `;
  const style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);

  const panel = document.createElement('div');
  panel.id = 'agents-panel';
  panel.className = 'ap-hidden slim-scrollbar';
  pluginPanel.parentElement.insertBefore(panel, pluginPanel.nextSibling);
  const dot = document.createElement('span');
  dot.className = 'ap-dot';
  button.appendChild(dot);

  const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const api = async (path, opts = {}) => {
    const res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...opts });
    let body = null;
    try { body = await res.json(); } catch {}
    return { ok: res.ok, status: res.status, body };
  };

  const st = {
    tab: 'agents', options: null, foldOpen: false, agents: [], pluginOn: null,
    selected: null,        // agent id, 'new', or null
    form: null, saved: null, errors: {}, warnings: [], notice: null,
    pending: null,         // { id } — a switch waiting for "discard unsaved changes?"
    deleteArmed: false, saving: false,
    runs: [], runId: null, run: null,
    app: '', feature: '',  // the selected agent is an app agent: its kind and the feature that runs it
    draftText: '', drafting: false,
    project: null,         // GET /api/agents/project: the current project, its agents folder, the templates
    setup: null,           // the "Set up agents" box while open: { kinds: Set, gitignore }
    resetArmed: false,
    open: null,            // GET /api/agents/open: the project's open check (NOT DONE, not dismissed)
  };
  const dirty = () => st.form && !sameForm(st.form, st.saved);
  const isOpen = () => !panel.classList.contains('ap-hidden');

  // ── data ────────────────────────────────────────────
  async function loadAll() {
    const [opts, list, plugins, project, open] = await Promise.all([api('/api/agents/options'), api('/api/agents'), api('/api/plugins'), api('/api/agents/project'), api('/api/agents/open')]);
    st.open = open.ok ? open.body.open : null;
    if (opts.ok) st.options = opts.body;
    const before = st.project?.project;
    if (project.ok) st.project = project.body;
    if (list.ok) st.agents = list.body;
    // The open agent belongs to the project it was opened in: after a project switch (or once it is
    // gone) close it, so the editor never shows — or saves — another project's agent.
    const switched = before !== undefined && project.ok && st.project.project !== before;
    const gone = list.ok && st.selected && st.selected !== 'new' && !st.agents.some(a => a.id === st.selected);
    if ((switched && st.selected !== 'new') || gone) {
      const name = st.form?.name;
      st.selected = null; st.form = st.saved = null; st.pending = null; st.preview = null;
      st.builtin = ''; st.builtinChanges = []; st.builtinOutdated = []; st.builtinMissing = []; st.app = '';
      if (switched && name) st.notice = { tone: 'warn', text: `The project changed: "${name}" belonged to ${before || 'no project'}, so it was closed.` };
    }
    if (plugins.ok) st.pluginOn = !!plugins.body.find(g => g.group === 'agents')?.enabled;
    // The setup notice says "Nothing was committed": gone once the agent files are (nc001, 2026-12-19).
    if (st.notice?.untilCommitted && project.ok && st.project.prep && !st.project.prep.pending?.length) st.notice = null;
  }
  // #20: the conversation open in the chat (app.js state), as one timeline.
  async function loadTimeline() {
    const id = typeof state !== 'undefined' ? state.currentConversationId : null;
    if (!id) { st.timeline = { none: true }; return; }
    const r = await api(`/api/agents/timeline?conversation=${encodeURIComponent(id)}`);
    st.timeline = r.ok ? r.body : { error: r.body?.error || 'The timeline could not be read.' };
  }
  async function loadRuns() {
    const r = await api('/api/agents/runs');
    if (r.ok) st.runs = r.body;
    if (st.runId) {
      const one = await api(`/api/agents/runs/${encodeURIComponent(st.runId)}`);
      st.run = one.ok ? one.body : null;
    }
  }

  async function select(id, { force = false } = {}) {
    if (!force && dirty() && id !== st.selected) { st.pending = { id }; render(); return; }
    st.pending = null; st.deleteArmed = false; st.errors = {}; st.notice = null; st.modeNote = null; st.preset = null; st.preview = null;
    st.selected = id;
    if (id === TESTER_ID) { st.form = st.saved = null; st.warnings = []; render(); return; }   // read-only: nothing to load
    st.app = ''; st.feature = ''; st.builtin = ''; st.builtinChanges = []; st.builtinOutdated = []; st.builtinMissing = []; st.showDefault = false;
    if (id === 'new') {
      st.form = formFromAgent({ name: '', description: '', prompt: '' }, st.options?.defaults);
      st.saved = formFromAgent({ name: '', description: '', prompt: '' }, st.options?.defaults);
      st.warnings = [];
    } else if (id) {
      const r = await api(`/api/agents/${encodeURIComponent(id)}`);
      if (!r.ok) { st.selected = null; st.form = st.saved = null; st.notice = { tone: 'warn', text: r.body?.error || 'Could not load the agent.' }; }
      else {
        st.form = formFromAgent(r.body); st.saved = formFromAgent(r.body);
        st.app = r.body.app || ''; st.feature = r.body.feature || '';
        st.builtin = r.body.builtin || ''; st.builtinChanges = r.body.builtinChanges || []; st.builtinOutdated = r.body.builtinOutdated || []; st.builtinMissing = r.body.builtinMissing || [];
        st.warnings = r.body.warnings || [];
        if (r.body.errors?.length) st.errors = errorsByField(r.body.errors);
      }
    } else { st.form = st.saved = null; }
    render();
  }

  async function save() {
    if (!st.form || st.saving) return;
    // Several Closers and none chosen: ask before saving (the design's "the editor asks for a choice").
    if (st.form.checked && closingChoices(st.agents, st.selected === 'new' ? null : st.selected, st.form.closing).needsChoice) {
      st.errors = { ...st.errors, closing: ['Pick the Closer that settles its work after a DONE, or None.'] };
      st.notice = { tone: 'warn', text: 'Not saved — see the fields marked below.' };
      render();
      return;
    }
    st.saving = true; renderActions();
    const isNew = st.selected === 'new';
    const r = await api(isNew ? '/api/agents' : `/api/agents/${encodeURIComponent(st.selected)}`, { method: isNew ? 'POST' : 'PATCH', body: JSON.stringify(payloadFromForm(st.form)) });
    st.saving = false;
    if (!r.ok) {
      st.errors = errorsByField(r.body?.errors || [{ field: 'form', message: r.body?.error || `Save failed (${r.status}).` }]);
      st.notice = { tone: 'warn', text: 'Not saved — see the fields marked below.' };
      render();
      return;
    }
    st.errors = {}; st.warnings = r.body.warnings || [];
    st.selected = r.body.id;
    if (r.body.builtin) { const g = await api(`/api/agents/${encodeURIComponent(r.body.id)}`); st.builtinChanges = g.ok ? g.body.builtinChanges || [] : st.builtinChanges; st.builtinOutdated = g.ok ? g.body.builtinOutdated || [] : st.builtinOutdated; st.builtinMissing = g.ok ? g.body.builtinMissing || [] : st.builtinMissing; }
    st.form = formFromAgent(r.body); st.saved = formFromAgent(r.body);
    st.notice = { tone: 'ok', text: isNew ? `Agent "${r.body.name}" created.` : 'Saved.' };
    await loadAll();
    render();
  }

  async function remove() {
    if (!st.deleteArmed) { st.deleteArmed = true; renderActions(); setTimeout(() => { if (st.deleteArmed) { st.deleteArmed = false; renderActions(); } }, 4000); return; }
    const name = st.saved?.name;
    const r = await api(`/api/agents/${encodeURIComponent(st.selected)}`, { method: 'DELETE' });
    st.deleteArmed = false;
    if (!r.ok) { st.notice = { tone: 'warn', text: r.body?.error || 'Delete failed.' }; render(); return; }
    if (r.body.reset) {   // an app or built-in agent: written again from its default
      await loadAll();
      await select(r.body.agent?.id || null, { force: true });
      st.notice = { tone: 'ok', text: `"${r.body.agent?.name || name}" is back to its default.` };
      render();
      return;
    }
    st.selected = null; st.form = st.saved = null;
    await loadAll();
    st.notice = { tone: 'ok', text: `Agent "${name}" deleted.` };
    render();
  }

  /** "Set up agents for this project": the chosen templates written into its .lumispec/agents. */
  async function setupProject() {
    const body = { kinds: [...st.setup.kinds], gitignore: st.setup.gitignore, prepare: !!(st.project?.prep && st.setup.prepare), includeOthers: !!st.setup.includeOthers };
    const r = await api('/api/agents/setup', { method: 'POST', body: JSON.stringify(body) });
    if (!r.ok) { st.notice = { tone: 'warn', text: r.body?.error || `Setup failed (${r.status}).` }; render(); return; }
    st.setup = null;
    await loadAll();
    const names = r.body.written.map(w => w.name);
    const p = r.body.prepared ? prepNote(r.body.prepared) : null;
    const setUp = `Set up: ${names.join(', ')} — in ${r.body.root}${r.body.gitignored ? ', kept out of git' : ''}.`;
    st.notice = !names.length ? { tone: 'ok', text: 'Those agents are already in this project.' }
      : p ? { tone: p.tone, text: `${setUp} ${p.text}` }
      : { tone: 'ok', untilCommitted: true, text: `${setUp} Nothing was committed: before the first run, in the project folder run ${r.body.gitignored ? 'git add .gitignore && git commit -m "Agents"' : 'git add .lumispec && git commit -m "Agents"'}${st.project?.isRepo ? '' : ' (after git init)'}.` };
    render();
  }

  /** "Reset to template" for an agent made from one: every template field back; its On switch stays. */
  async function resetToTemplate() {
    if (!st.resetArmed) { st.resetArmed = true; renderActions(); setTimeout(() => { if (st.resetArmed) { st.resetArmed = false; renderActions(); } }, 4000); return; }
    st.resetArmed = false;
    const r = await api(`/api/agents/${encodeURIComponent(st.selected)}/reset`, { method: 'POST' });
    if (!r.ok) { st.notice = { tone: 'warn', text: r.body?.error || 'Reset failed.' }; render(); return; }
    await loadAll();
    await select(r.body.agent?.id || st.selected, { force: true });
    st.notice = { tone: 'ok', text: `"${r.body.agent?.name || ''}" is back to its template. Your On switch is as it was.` };
    render();
  }

  /** "Update from template" (#17): fields the user never changed take the template's new version; missing templates it names are added. */
  async function updateFromTemplate() {
    const r = await api(`/api/agents/${encodeURIComponent(st.selected)}/update`, { method: 'POST' });
    if (!r.ok) { st.notice = { tone: 'warn', text: r.body?.error || 'Update failed.' }; render(); return; }
    await loadAll();
    await select(r.body.agent?.id || st.selected, { force: true });
    const what = [r.body.updated?.length ? `updated: ${r.body.updated.map(f => BUILTIN_LABELS[f] || f).join(', ')}` : '', r.body.added?.length ? `added: ${r.body.added.map(k => st.options?.builtins?.[k]?.defaults?.name || k).join(', ')}` : ''].filter(Boolean).join('; ');
    st.notice = { tone: 'ok', text: `"${r.body.agent?.name || ''}" is up to date with its template (${what || 'nothing to change'}). Your own changes stay. Commit the project's .lumispec/agents files before the next run: an agent's work is not brought into a project with uncommitted changes.` };
    render();
  }

  /** Draft from description: the Agent designer writes a draft into the editor; nothing is saved. */
  async function draft() {
    const description = st.draftText.trim();
    if (!description || st.drafting || st.selected !== 'new') return;
    st.drafting = true; st.notice = null; render();
    const r = await api('/api/agents/draft', { method: 'POST', body: JSON.stringify({ description }) });
    st.drafting = false;
    await loadAll();   // the designer may just have been (re)created
    if (st.selected !== 'new') { render(); return; }   // the user moved on meanwhile
    if (!r.ok) { st.notice = { tone: 'warn', text: r.body?.error || `Draft failed (${r.status}).` }; render(); return; }
    const b = r.body;
    st.preset = null; st.modeNote = null;
    st.form = formFromAgent(b.draft, st.options?.defaults);
    st.errors = b.errors?.length ? errorsByField(b.errors) : {};
    st.warnings = b.warnings || [];
    const extra = [
      b.suggested?.length ? `It also suggests ${b.suggested.join(', ')} — open-access tools are never ticked for you; tick them yourself if you want them.` : '',
      b.dropped?.length ? `Left out tools that do not exist here: ${b.dropped.join(', ')}.` : '',
    ].filter(Boolean).join(' ');
    st.notice = { tone: 'ok', text: `Drafted by ${b.by?.name || 'the Agent designer'} on ${b.by?.model || 'its model'}. Review it, change anything, then Create agent.${extra ? ' ' + extra : ''}` };
    render();
  }

  function draftBox() {
    const designer = st.agents.find(a => a.app === 'designer');
    const model = designer ? (st.options?.models.find(m => m.id === designer.model)?.label || designer.model) : 'Main';
    const busy = st.drafting;
    return `<div class="ap-draft">
      <label class="ap-l">Or describe the agent you want</label>
      <textarea data-draft rows="3" placeholder="e.g. Reads my bank's rates page and returns today's mortgage rates as a table, with the date they were published" ${busy ? 'disabled' : ''}>${esc(st.draftText)}</textarea>
      <div class="ap-draftrow"><button class="ap-btn primary" data-act="draft" ${busy || !st.draftText.trim() ? 'disabled' : ''}>${busy ? 'Drafting… (can take a minute)' : 'Draft from description'}</button>
      <span class="ap-hint">Written by ${designer ? `<a href="#" data-act="select" data-id="${esc(designer.id)}" style="color:#a5b4fc">${esc(designer.name)}</a>` : 'the Agent designer'} on ${esc(model)} — fills the form below, nothing is saved.</span></div></div>`;
  }

  async function pluginOn() {
    const r = await api('/api/plugins/agents/toggle', { method: 'POST', body: JSON.stringify({ enabled: true }) });
    st.notice = r.ok ? { tone: 'ok', text: 'Agents plugin on: the chat can call the agents marked "offered".' } : { tone: 'warn', text: r.body?.error || 'Could not switch the plugin on.' };
    await loadAll();
    render();
  }

  // ── render ──────────────────────────────────────────
  function render() {
    if (!isOpen()) return;
    hideTip();   // the chip it points at is about to be replaced
    const pj = st.project?.project;
    const projLine = pj ? `<span class="ap-proj" title="Agents live in ${esc(st.project.folder)}">Project: ${esc(pj.split('/').filter(Boolean).pop() || pj)}<small>${esc(pj)}</small></span>`
      : '<span class="ap-proj ap-warn">No project open</span>';
    const head = `<div class="ap-head"><h2>Agents</h2>${projLine}
      <div class="ap-tabs"><span class="ap-tab ${st.tab === 'agents' ? 'on' : ''}" data-act="tab" data-tab="agents">Agents</span><span class="ap-tab ${st.tab === 'runs' ? 'on' : ''}" data-act="tab" data-tab="runs">Runs</span><span class="ap-tab ${st.tab === 'timeline' ? 'on' : ''}" data-act="tab" data-tab="timeline" title="This conversation's agent runs as one timeline: briefs, tests, commits, endings">Timeline</span><span class="ap-tab ${st.tab === 'supervisor' ? 'on' : ''}" data-act="tab" data-tab="supervisor" title="What's new: the Supervisor reads this conversation's logs and comments on what its agents did">Supervisor</span></div>
      <button class="ap-close" data-act="close" title="Close (Esc)">×</button></div>`;
    const plug = st.pluginOn === false
      ? `<div class="ap-banner warn">The Agents plugin is off: you can edit agents here, but the chat cannot call them. <button class="ap-btn" data-act="plugin-on">Turn it on</button></div>` : '';
    const note = st.notice ? `<div class="ap-banner ${st.notice.tone}">${esc(st.notice.text)}</div>` : '';
    const pv = st.preview;
    const modal = pv ? `<div class="ap-modal" data-act="preview-close"><div data-stop>
      <div style="display:flex;align-items:center;gap:10px;margin-bottom:6px"><strong style="color:#e4e4e7">What "${esc(st.form?.name || 'this agent')}" will see</strong><span class="ap-dim">${pv.chars.toLocaleString('en-US')} characters · unsaved changes included</span><button class="ap-close" data-act="preview-close" style="margin-left:auto">×</button></div>
      ${pv.errors?.length ? `<div class="ap-fieldwarn">Not saveable yet: ${esc(pv.errors.map(e => e.message).join(' '))}</div>` : ''}
      ${st.app ? '' : pv.chatLine == null ? '<div class="ap-hint">Not offered to the chat: only its coordinators call it. They read the same kind of line under "Your team".</div>' : `<label class="ap-l">The line the chat reads to pick it</label><pre>${esc(pv.chatLine)}</pre>`}
      <label class="ap-l">Its system prompt</label><pre>${esc(pv.prompt)}</pre>
      <div class="ap-hint">${st.app ? `The task ${esc(st.feature || 'the app')} writes arrives as the user message, with the date and time.` : 'The task the chat writes arrives as the user message, with the date and time.'}${pv.missing?.length ? ` Left out because their plugin is off: ${esc(pv.missing.join(', '))}.` : ''}</div></div></div>` : '';
    panel.innerHTML = `<div class="ap-wrap">${head}${plug}${note}${st.tab === 'agents' ? agentsTab() : st.tab === 'timeline' ? timelineTab() : st.tab === 'supervisor' ? '<div class="ap-card" id="ap-sv-slot"></div>' : runsTab()}</div>${modal}`;
    placeSupervisor();
    if (st.tab === 'agents') { updateCounters(); renderActions(); }
  }

  function agentsTab() {
    const modelLabel = (id) => st.options?.models.find(m => m.id === id)?.label || id;
    const mine = st.agents.filter(a => !a.app && !a.builtin), apps = st.agents.filter(a => a.app), builtins = st.agents.filter(a => a.builtin);
    const appRows = apps.map(a => `<div class="ap-item ${a.id === st.selected ? 'on' : ''}" data-act="select" data-id="${esc(a.id)}">
        <div class="ap-name">${esc(a.name)}</div>
        <div class="ap-meta">${esc(modelLabel(a.model))}${a.think ? ' · Think' : ''}</div>
        <div class="ap-meta ${a.errors?.length ? 'ap-err' : 'ap-dim'}" title="${esc(a.errors?.[0]?.message || '')}">used by ${esc(a.feature || 'the app')}</div></div>`).join('');
    const row = (a) => {
      const b = bulbOf(a, { pluginOn: st.pluginOn });
      const model = st.options?.models.find(m => m.id === a.model)?.label || a.model;
      return `<div class="ap-item ${a.id === st.selected ? 'on' : ''}" data-act="select" data-id="${esc(a.id)}" title="${esc(b.tip)}">
        <div class="ap-name"><span class="ap-bulb ap-bulb-${b.color}"></span>${b.skips ? '<span class="ap-skipwarn">⚠</span>' : ''}${a.builtin ? `${toolsIcon(13)} ` : ''}${esc(a.name)}</div>
        <div class="ap-meta">${esc(model)} · ${a.tools.length ? `${a.tools.length} tool${a.tools.length === 1 ? '' : 's'}` : 'no tools'}${a.team?.length ? ` · leads ${esc(st.agents.filter(m => a.team.includes(m.id)).map(m => m.name).join(', ') || a.team.join(', '))}` : ''}</div>
        ${a.builtin ? (a.builtinOutdated?.length || a.builtinMissing?.length ? `<div class="ap-meta ap-warn" title="Open it and click Update from template: your own changes stay">template updated — open to update</div>` : `<div class="ap-meta ap-dim">${a.builtinChanges?.length ? `differs from template: ${esc(a.builtinChanges.map(f => BUILTIN_LABELS[f] || f).join(', '))}` : 'as the template'}</div>`) : ''}</div>`;
    };
    const nChecked = testerOverview(st.agents).checked.length;
    const testerRow = `<div class="ap-item ${st.selected === TESTER_ID ? 'on' : ''}" data-act="select" data-id="${TESTER_ID}" title="The sealed Tester: built into the app, not edited here">
        <div class="ap-name">${toolsIcon(13)} Tester <span class="ap-tag">built in</span></div>
        <div class="ap-meta ap-dim">${nChecked ? `checks ${nChecked} agent${nChecked === 1 ? '' : 's'} here` : 'checks the agents with Checked by Tester'} · settings on the Agents card</div></div>`;
    const appSection = `<div class="ap-sec" title="Agents the app's own features run. They belong to the app, not to a project; the chat never calls them.">App agents<small>run by the app's features, never offered to the chat</small></div>${testerRow}${appRows}`;
    const P = st.project || {};
    let projectPart;
    if (!P.project) {
      projectPart = `<div class="ap-banner warn" style="display:block">No project is open. Agents live in a project, in its <code>.lumispec/agents</code> folder: open one with the chat's Project button.</div>`;
    } else if (st.setup) {
      projectPart = setupBox();
    } else {
      const projectAgents = [...builtins, ...mine];
      const missing = (P.templates || []).filter(t => !projectAgents.some(a => a.builtin === t.kind));
      projectPart = `<button class="ap-btn primary" data-act="select" data-id="new" style="width:100%;margin-bottom:10px">+ New agent</button>
        <div class="ap-sec" title="Saved in ${esc(P.folder || '')}: they are part of the project and go with it.">Agents in this project<small>the chat, or their coordinator, can hand them tasks</small></div>
        ${projectAgents.length ? reminderLine(P.prep) : ''}
        ${openLine()}
        ${projectMdLine()}
        ${projectAgents.map(row).join('') || `<div class="ap-dim" style="padding:8px 2px">This project has no agents yet.</div>
          <button class="ap-btn primary" data-act="setup-open" style="width:100%;margin-top:4px">Set up agents for this project</button>
          <div class="ap-hint" style="margin-top:6px">Copies the templates you choose${(P.templates || []).length ? ` — ${esc(P.templates.map(t => t.name).join(', '))} —` : ''} into ${esc(P.folder || '.lumispec/agents')}. They are the project's from then on: change them as you like.</div>`}
        ${projectAgents.length && missing.length ? `<button class="ap-btn" data-act="setup-open" style="width:100%;margin-top:8px" title="Copy more templates into this project">Add from templates</button>` : ''}`;
    }
    const left = `<div class="ap-card">${projectPart}${appSection}</div>`;
    return `<div class="ap-cols">${left}<div class="ap-card">${editor()}</div></div>`;
  }

  /**
   * The setup box's git part. With a provider that prepares projects (P.prep, from the workspace
   * registry): "Prepare the project" (on by default) and, when the folder holds other uncommitted
   * files, an unticked "Commit my other files too". Without one: the manual steps, as before.
   */
  function prepBox(P, copies, checked) {
    const pr = P.prep;
    if (!pr) {
      return `<div class="${P.isRepo ? 'ap-hint' : 'ap-fieldwarn'}" style="margin-top:6px">Agents that work in a copy of the project per run${copies.length ? ` (${esc(copies.join(', '))})` : ''} need a git repository with at least one commit — without one they work in this folder, one after another${checked.length ? `, and agents checked by the Tester (${esc(checked.join(', '))}) do not run` : ''}. In a terminal, in the project folder:<br>1. <code>git init</code>${P.isRepo ? ' (done: this folder is a git repository)' : ''}<br>2. Set up the agents here<br>3. <code>git add .lumispec &amp;&amp; git commit -m "Agents"</code><br>Or turn on the Workspaces plugin (Plugins): then the app can do these steps for you.</div>`;
    }
    const others = pr.others || [];
    const otherBox = st.setup.prepare && others.length ? `<label style="margin-left:22px"><input type="checkbox" data-act="setup-others" ${st.setup.includeOthers ? 'checked' : ''}><span>Commit my other files too<small>${others.length} file${others.length === 1 ? '' : 's'} not committed: ${esc(others.slice(0, 5).join(', '))}${others.length > 5 ? ', …' : ''}. The Tester checks committed work only, so they must be committed before the first run. Look first: none should hold a password, key or token, and build output (node_modules, binaries) belongs in .gitignore.</small></span></label>` : '';
    return `<label style="margin-top:6px"><input type="checkbox" data-act="setup-prepare" ${st.setup.prepare ? 'checked' : ''}><span>Prepare the project<small>${pr.repo ? '' : 'Makes this folder a git repository, then '}${pr.repo ? 'Commits' : 'commits'} only the agent files${st.setup.gitignore ? ' (with Keep them out of git: the .gitignore line)' : ''}, so agents can work in copies of the project and the Tester can give a verdict. Nothing else is touched.</small></span></label>${otherBox}`;
  }

  /**
   * The reminder above the project's agents: setup's files the provider says are not committed, with
   * a button that commits them (prepareNow) and the commands. '' when there is nothing, or no provider.
   */
  /**
   * The project's open check (2026-12-20): the continuation point after a restart, a new
   * conversation or a project switch. Continue sends the chat a message that calls the checked agent
   * with the hint as it is; Dismiss drops it (the Tester's branch is kept).
   */
  function openLine() {
    const o = st.open;
    if (!o) return '';
    const busy = !!window.LumiChat?.busy?.();
    return `<div class="ap-fieldwarn" style="margin-bottom:8px" title="${esc(o.branch ? `The Tester's tests are on branch ${o.branch}` : 'The Tester\'s last check in this project')}">⚠ ${esc(openLineText(o))}
      <div style="margin-top:6px;display:flex;gap:6px"><button class="ap-btn primary" data-act="open-continue" ${busy ? 'disabled title="The chat is answering: wait for it to finish"' : 'title="Sends the chat a message: call ' + esc(o.owner) + ' again with the Tester\'s hint"'}>Continue</button><button class="ap-btn" data-act="open-dismiss" title="Drop this open check. The Tester's branch stays.">Dismiss</button></div></div>`;
  }
  function projectMdLine() {
    const n = projectMdNote(st.project?.projectMd);
    if (!n) return '';
    const busy = !!window.LumiChat?.busy?.();
    return `<div class="ap-hint" style="margin-bottom:8px">${esc(n.text)} <button class="ap-btn" data-act="projectmd-update" style="margin-left:6px" ${busy ? 'disabled title="The chat is answering: wait for it to finish"' : `title="Sends the chat a message: call ${esc(st.project.projectMd.agent)} to update PROJECT.md"`}>${esc(n.button)}</button></div>`;
  }
  function projectMdUpdate() {
    const pm = st.project?.projectMd;
    if (!pm) return;
    if (!window.LumiChat?.send?.(`Call ${pm.agent} to ${pm.tracked ? 'update' : 'create'} PROJECT.md.`)) { st.notice = { tone: 'warn', text: 'The chat could not take the message now (is it answering, or is no conversation open?).' }; render(); return; }
    close();
  }
  async function openContinue() {
    if (!st.open?.message) return;
    if (!window.LumiChat?.send?.(st.open.message)) { st.notice = { tone: 'warn', text: 'The chat could not take the message now (is it answering, or is no conversation open?).' }; render(); return; }
    close();
  }
  async function openDismiss() {
    const r = await api('/api/agents/open/dismiss', { method: 'POST', body: JSON.stringify({}) });
    await loadAll();
    if (!r.ok) st.notice = { tone: 'warn', text: r.body?.error || `Dismiss failed (${r.status})` };
    render();
  }

  function reminderLine(pr) {
    const f = pr?.pending || [];
    if (!f.length) return '';
    const names = f.map(x => `<code>${esc(x === '.lumispec' ? '.lumispec/' : x)}</code>`).join(' and ');
    const it = f.length === 1 ? 'it' : 'them';
    return `<div class="ap-fieldwarn" style="margin-bottom:8px">${names} ${f.length === 1 ? 'is' : 'are'} not committed${pr.repo ? '' : ' — this folder is not a git repository yet'}. Commit ${it} before the run, or every Tester check will give NO VERDICT.
      <div style="margin-top:6px"><button class="ap-btn" data-act="prepare-now">Commit ${it} for me</button></div>
      <div style="margin-top:4px">Or in the project folder: <code>${pr.repo ? '' : 'git init &amp;&amp; '}git add ${esc(f.join(' '))} &amp;&amp; git commit -m "Agents"</code></div></div>`;
  }

  /** What a prepare did, in words for the notice; tone warn when something is left to do. */
  function prepNote(p) {
    if (!p) return { tone: 'ok', text: '' };
    if (p.error) return { tone: 'warn', text: `Preparing the project did not finish: ${p.error}` };
    const done = [p.initialized ? 'Created a git repository.' : '', p.committed ? `Committed ${p.files.join(', ')} (${p.committed}).` : 'Nothing needed committing.'].filter(Boolean).join(' ');
    const left = p.others?.length ? ` Still not committed: ${p.others.slice(0, 5).join(', ')}${p.others.length > 5 ? ', …' : ''} — the Tester checks committed work only: commit them before the first run.` : '';
    return { tone: left ? 'warn' : 'ok', text: done + left };
  }

  /** "Commit them for me" on the reminder: prepares the project as it is (setup's own files only). */
  async function prepareNow() {
    const r = await api('/api/agents/prepare', { method: 'POST', body: JSON.stringify({}) });
    await loadAll();
    st.notice = prepNote(r.ok ? r.body : { error: r.body?.error || `failed (${r.status})` });
    render();
  }

  /** "Set up agents for this project": the templates with checkboxes, .gitignore, Set up / Cancel. */
  function setupBox() {
    const P = st.project || {};
    const have = new Set(st.agents.filter(a => a.builtin && !a.app).map(a => a.builtin));
    const nameOf = (k) => (P.templates || []).find(t => t.kind === k)?.name || k;
    const copies = (P.templates || []).filter(t => t.workspace && t.workspace !== 'off').map(t => t.name);   // from the templates, never a fixed list
    const checked = (P.templates || []).filter(t => t.checked).map(t => t.name);
    const rows = (P.templates || []).map(t => {
      const l = t.links || {};
      const brings = [...(l.team || []), l.before, l.after, l.closing].filter(Boolean).filter(k => !have.has(k));
      if (have.has(t.kind)) return `<label class="off"><input type="checkbox" checked disabled><span><b>${esc(t.name)}</b> <small>already in this project</small></span></label>`;
      // A template whose plugin is off: set up anyway; said here so its skips are no surprise.
      const off = t.offPlugins || [];
      const runsAfter = (P.templates || []).filter(o => o.links?.after === t.kind).map(o => o.name);
      const offNote = off.length ? `<small style="color:#fbbf24">Needs the ${esc(off.join(' and '))} plugin${off.length === 1 ? ', which is' : 's, which are'} off: it is set up anyway, and ${runsAfter.length ? `skipped after ${esc(runsAfter.join(', '))}` : 'not offered'} until you turn ${off.length === 1 ? 'it' : 'them'} on in Plugins.</small>` : '';
      return `<label><input type="checkbox" data-act="setup-kind" data-kind="${esc(t.kind)}" ${st.setup.kinds.has(t.kind) ? 'checked' : ''}>
        <span><b>${esc(t.name)}</b><small>${esc(t.description)}${t.checked ? ' Checked by the Tester.' : ''}${brings.length ? ` Brings ${esc(brings.map(nameOf).join(', '))} with it.` : ''}</small>${offNote}</span></label>`;
    }).join('');
    return `<div class="ap-setup"><div class="ap-sec" style="border-top:0;margin-top:0;padding-top:0">Set up agents for this project<small>${esc(P.project || '')}</small></div>
      ${rows}
      ${checked.length ? `<div class="ap-hint" style="margin-top:6px">The Tester is not a template: it is built into the app, the same for every project. ${esc(checked.join(' and '))} ${checked.length === 1 ? 'is' : 'are'} checked by it; on DONE, ${checked.length === 1 ? 'its' : 'their'} Closing runs, then ${checked.length === 1 ? 'its' : 'their'} After.</div>` : ''}
      <label style="margin-top:6px"><input type="checkbox" data-act="setup-gitignore" ${st.setup.gitignore ? 'checked' : ''}><span>Keep them out of git<small>adds <code>.lumispec/agents/</code> to the project's .gitignore. Otherwise they are committed with the project like any other file, once you commit them.</small></span></label>
      ${prepBox(P, copies, checked)}
      <div style="display:flex;gap:8px;margin-top:10px"><button class="ap-btn primary" data-act="setup-go" ${st.setup.kinds.size ? '' : 'disabled'}>Set up</button><button class="ap-btn" data-act="setup-cancel">Cancel</button></div>
      ${P.prep && st.setup.prepare ? '' : `<div class="ap-hint" style="margin-top:6px">Nothing is committed for you: ${P.prep ? 'commit the agent files' : 'do step 3'} before the first run.</div>`}</div>`;
  }

  function fieldNotes(field) {
    const errs = (st.errors[field] || []).map(m => `<div class="ap-fielderr">${esc(m)}</div>`).join('');
    const warns = st.warnings.filter(w => w.field === field && field !== 'prompt')   // the no-tools warning is shown live under Tools
      .map(w => `<div class="ap-fieldwarn">${esc(w.message)}</div>`).join('');
    return errs + warns;
  }

  /** The chips beside a field's label (see fieldRoutes); refreshed in place as the form changes. */
  function destChips(field) {
    return fieldRoutes(field, st.form).filter(r => !(st.app && r.to === 'chat')).map(r => {
      const tip = r.tip;
      return `<span class="ap-dest ${r.to}${r.on ? '' : ' off'}" tabindex="0" role="note" data-tip="${esc(tip)}" data-tip-title="${esc(r.label)}" aria-label="${esc(`${r.label}: ${tip}`)}">${esc(r.label)}</span>`;
    }).join('');
  }
  const dests = (field) => `<span class="ap-dests" data-dests="${field}">${destChips(field)}</span>`;
  function refreshDests() {
    for (const el of panel.querySelectorAll('[data-dests]')) el.innerHTML = destChips(el.dataset.dests);
  }

  function editor() {
    if (st.pending) {
      return `<div class="ap-banner warn">This agent has unsaved changes.
        <button class="ap-btn" data-act="discard">Discard them</button><button class="ap-btn" data-act="keep">Keep editing</button></div>`;
    }
    if (st.selected === TESTER_ID) return testerPage();
    if (!st.form) return `<div class="ap-dim" style="padding:24px 8px">Pick an agent on the left, or create one.<br><br>
      An agent is an assistant the chat can hand one task to. It has its own prompt, its own tools and its own model, and sees nothing but the task it is given.</div>`;
    const o = st.options || { models: [], tools: [], limits: {} };
    const L = o.limits || {};
    const f = st.form;
    // A model this machine's Models lacks (an agent committed elsewhere) stays shown and selected,
    // marked, rather than the select falling silently on its first option (Main).
    const missing = f.model && o.models.length && !o.models.some(m => m.id === f.model)
      ? `<option value="${esc(f.model)}" selected>${esc(f.model)} — not in Models</option>` : '';
    // An app agent with no model yet (the Supervisor): the select says so instead of showing Main.
    const none = !f.model ? '<option value="" selected disabled>— pick a model —</option>' : '';
    const models = none + missing + o.models.map(m => `<option value="${esc(m.id)}" ${m.id === f.model ? 'selected' : ''}>${esc(m.label)}${m.model && m.id !== 'main' ? ` — ${esc(m.model)}` : ''}${m.configured === false ? ' (not set up)' : ''}</option>`).join('');
    const chosen = o.models.find(m => m.id === f.model);
    const modelNote = chosen?.dataRecipient ? `<div class="ap-fieldwarn">This agent's task, prompt and tool results are sent to ${esc(chosen.dataRecipient)}.</div>` : '';
    // 2026-12-15: no on/off dot — green nearly always, it said nothing, and each tool of a plugin that
    // is off already says "plugin off". The one case to act on is said in words on the heading: a
    // plugin that is off, in the main list because this agent uses its tools (the fold has its own).
    const offWarn = (g) => g.tools.some(t => t.available) ? '' : `<span class="ap-gwarn">— plugin off: this agent's tools here won't run until it's on</span>`;
    const box = (g, warn = true) => `<div class="ap-group"><h4>${esc(g.plugin)}${warn ? offWarn(g) : ''}</h4>${g.tools.map(t => `
      <label class="ap-tool ${t.available ? '' : 'off'}" title="${esc(t.description)}">
        <input type="checkbox" data-tool="${esc(t.name)}" ${f.tools.includes(t.name) ? 'checked' : ''}>
        <span class="ap-tline"><span class="ap-tname">${esc(t.name)}${t.openAccess ? `<span class="ap-tag open" title="${esc(t.openAccess)}">open access</span>` : ''}${t.available ? '' : '<span class="ap-tag offp">plugin off</span>'}</span><small>${esc(firstSentence(t.description))}</small></span>
      </label>`).join('')}</div>`;
    const { shown, folded } = splitGroups(toolGroups(o.tools), f.tools);
    const groups = shown.map(g => box(g)).join('');
    const fold = folded.length
      ? `<details class="ap-fold" ${st.foldOpen ? 'open' : ''}><summary>Plugin off: ${esc(folded.map(g => g.plugin).join(', '))} — ${folded.reduce((n, g) => n + g.tools.length, 0)} tools you can pick now and use once the plugin is on</summary><div class="ap-tools">${folded.map(g => box(g, false)).join('')}</div></details>`
      : '';
    const unknown = f.tools.filter(t => !o.tools.some(x => x.name === t));
    const isNew = st.selected === 'new';
    return `
      ${(st.errors.form || []).map(m => `<div class="ap-banner warn">${esc(m)}</div>`).join('')}
      ${isNew ? `<div class="ap-presets"><span class="ap-dim">Start from:</span>${PRESETS.map(p => `<button class="ap-btn ${st.preset === p.id ? 'primary' : ''}" data-act="preset" data-id="${p.id}">${esc(p.label)}</button>`).join('')}<button class="ap-btn ${!st.preset ? 'primary' : ''}" data-act="preset" data-id="">Blank</button></div>
      <div class="ap-hint" style="margin-bottom:4px">A preset fills every field below — name, routing lines, model settings, tools and prompt — as a starting point.</div>
      ${draftBox()}` : ''}
      ${st.builtin ? builtinBanner() : ''}
      ${st.app ? `<div class="ap-banner info"><b>App agent</b> — run by ${esc(st.feature || 'the app')}, never offered to the chat. Change its model, Think, tools or prompt here. <b>Reset to default</b> (or deleting its file) brings back the shipped version.</div>` : ''}
      <div class="ap-legend">Where each field goes:
        <span class="ap-dest chat">Chat</span> the line the chat reads to choose an agent ·
        <span class="ap-dest agent">Agent</span> the agent's own prompt ·
        <span class="ap-dest run">Enforced</span> applied by the app, never shown as text.
        A dashed mark means not right now. Hover or focus a mark for details; the <b>Preview prompt</b> button at the bottom shows the exact text.</div>
      <label class="ap-l">Name ${dests('name')} <span class="ap-count" data-count="name" data-max="${L.name || 40}"></span></label>
      <input type="text" data-field="name" value="${esc(f.name)}" placeholder="e.g. Researcher" maxlength="${(L.name || 40) + 20}">
      ${fieldNotes('name')}
      ${st.app ? '' : `<label class="ap-l">What it does ${dests('description')} <span class="ap-count" data-count="description" data-max="${L.description || 500}"></span></label>
      <textarea data-field="description" rows="2" placeholder="One or two sentences: what it does and what it returns">${esc(f.description)}</textarea>
      ${fieldNotes('description')}
      <div class="ap-row">
        <div><label class="ap-l">Use it when ${dests('useWhen')} <span class="ap-count" data-count="useWhen" data-max="${L.useWhen || 150}"></span></label>
          <input type="text" data-field="useWhen" value="${esc(f.useWhen)}" placeholder="the requests that fit, in the user's words">${fieldNotes('useWhen')}</div>
        <div><label class="ap-l">Not for ${dests('notFor')} <span class="ap-count" data-count="notFor" data-max="${L.notFor || 150}"></span></label>
          <input type="text" data-field="notFor" value="${esc(f.notFor)}" placeholder="requests that look similar but should not come here">${fieldNotes('notFor')}</div>
      </div>
      <div class="ap-hint">The chat reads these three lines — nothing else about this agent — to decide when to hand it a task. Preview shows the line.</div>`}
      <div class="ap-row">
        <div><label class="ap-l">Model ${dests('model')}</label><select data-field="model">${models}</select>${modelNote}${fieldNotes('model')}</div>
        <div class="ap-row">
          <div><label class="ap-l">Tool rounds (${L.maxRounds?.min ?? 1}–${L.maxRounds?.max ?? 20}) ${dests('maxRounds')}</label><input type="number" data-field="maxRounds" value="${esc(f.maxRounds)}" min="${L.maxRounds?.min ?? 1}" max="${L.maxRounds?.max ?? 20}">${fieldNotes('maxRounds')}</div>
          <div><label class="ap-l">Answer length, chars ${dests('resultChars')}</label><input type="number" data-field="resultChars" value="${esc(f.resultChars)}" min="${L.resultChars?.min ?? 500}" max="${L.resultChars?.max ?? 40000}" step="500">${fieldNotes('resultChars')}</div>
        </div>
      </div>
      <div class="ap-hint">Tool rounds: how many times it may call tools before it must answer. Answer length: the most the chat receives back (${L.resultChars?.min ?? 500}–${L.resultChars?.max ?? 40000}); a longer answer is cut at the last full line. Both are enforced whether or not the agent is told.</div>
      <div class="ap-checkrow"><label class="ap-check"><input type="checkbox" data-field="tellLimits" ${f.tellLimits ? 'checked' : ''}> Tell the agent its limits</label>${dests('tellLimits')}</div>
      <div class="ap-hint">On: the app adds both limits to the agent's prompt, so it can fit its answer and plan its tool calls. Off: the limits are still enforced, the agent just isn't told.</div>
      ${fieldNotes('tellLimits')}
      ${(() => { const t = thinkState(chosen, f.think); return `<div class="ap-checkrow"><label class="ap-check" style="${t.can ? '' : 'opacity:.55;cursor:default'}"><input type="checkbox" data-field="think" ${f.think || t.always ? 'checked' : ''} ${t.can || (f.think && !t.always) ? '' : 'disabled'}> Think — let the model reason before it answers</label>${dests('think')}</div><div class="ap-hint" data-think-note>${esc(t.note)}</div>`; })()}
      ${fieldNotes('think')}
      <div class="ap-checkrow"><label class="ap-check"><input type="checkbox" data-field="unattended" ${f.unattended ? 'checked' : ''}> Unattended — never stop to ask questions</label>${dests('unattended')}</div>
      <div class="ap-hint">On: it decides itself and lists what it assumed, even when the turn is attended. Off: it may begin an answer with STOP and its questions; you answer in a dialog (Skip = it decides) and it goes on. Never aborts the run.</div>
      ${fieldNotes('unattended')}
      <label class="ap-l">Tools ${dests('tools')} <span class="ap-count" data-count="tools"></span></label>
      <div class="ap-hint">None = an agent that only writes (it can still run on another model). "Open access" tools can run anything your account can.</div>
      ${unknown.length ? `<div class="ap-fielderr">Not a tool any more: ${esc(unknown.join(', '))} — untick it below or it cannot be saved.</div>` : ''}
      ${fieldNotes('tools')}
      <div class="ap-fieldwarn" data-notools>${esc(noToolsWarning(f) || '')}</div>
      <div class="ap-tools">${groups}${unknown.map(t => `<label class="ap-tool"><input type="checkbox" data-tool="${esc(t)}" checked><span>${esc(t)}<span class="ap-tag offp">unknown</span></span></label>`).join('')}</div>
      ${fold}
      ${st.app ? '' : projectBox(f)}
      ${st.app ? '' : teamBox(f)}
      ${st.app ? '' : testerBox(f)}
      ${st.app ? '' : stageBox(f)}
      <label class="ap-l">Prompt ${dests('prompt')} <span class="ap-count" data-count="prompt" data-max="${L.prompt || 20000}"></span>
        <span class="ap-modes">Edit as<span class="ap-seg" role="group" aria-label="Edit the prompt as">${[['form', 'Form'], ['free', 'Free text']].map(([m, label]) => `<button type="button" class="ap-mode ${f.promptMode === m ? 'on' : ''}" data-act="mode" data-mode="${m}" aria-pressed="${f.promptMode === m}" title="${m === 'form' ? 'Three boxes: Role, How to work, What to return' : 'One box for the whole prompt'}">${label}</button>`).join('')}</span></span></label>
      ${st.modeNote ? `<div class="ap-fieldwarn">${esc(st.modeNote)}</div>` : ''}
      ${f.promptMode === 'form' ? `
        <label class="ap-l">Role</label>
        <textarea class="ap-part" data-field="role" rows="2" placeholder="Who it is and what it is good at, in a line or two">${esc(f.role)}</textarea>
        <label class="ap-l">How to work</label>
        <textarea class="ap-part" data-field="how" rows="5" placeholder="The order of work, what to check, what never to do — one point per line">${esc(f.how)}</textarea>
        <label class="ap-l">What to return</label>
        <textarea class="ap-part" data-field="ret" rows="3" placeholder="Format, order, what to include or leave out (length comes from the limits above)">${esc(f.ret)}</textarea>`
      : `<textarea class="ap-prompt" data-field="prompt" placeholder="Its instructions: its role, how to work, what to return.">${esc(f.prompt)}</textarea>`}
      <div class="ap-hint">${f.promptMode === 'form' ? 'Stored as "## Role / ## How to work / ## What to return" sections of the prompt. Switching to Free text keeps everything typed here. ' : ''}The app adds the rest itself: that the answer goes back to the chat, the limits when that switch is on, and — with tools — the tool-call format and the tools.</div>
      ${fieldNotes('prompt')}
      ${st.app ? '' : `<div class="ap-checkrow"><label class="ap-check"><input type="checkbox" data-field="enabled" ${f.enabled ? 'checked' : ''}> On — it may be called</label>${dests('enabled')}</div>`}
      <div class="ap-actions" id="ap-actions"></div>
      ${isNew ? '' : '<div class="ap-hint">Saved as ' + esc(st.app ? 'data/agents/' : (st.project?.folder ? st.project.folder + '/' : '.lumispec/agents/')) + esc(st.selected) + '.md — you can also edit that file by hand.</div>'}`;
  }

  /** A built-in agent: what it is, what differs from the shipped default, the default itself. */
  function builtinBanner() {
    const spec = st.options?.builtins?.[st.builtin];
    const d = spec?.defaults || {};
    const links = builtinLinksNow();
    const behind = st.builtinOutdated || [], missing = st.builtinMissing || [];
    const ch = builtinFormChanges(st.form, spec?.defaults, links).filter(f => !behind.includes(f));   // the user's own changes
    const nameOf = (id) => st.agents.find(a => a.id === id)?.name || id;
    const linkText = [links.team.length ? `team: ${links.team.map(nameOf).join(', ')}` : '', links.before ? `before: ${nameOf(links.before)}` : '', links.after ? `after: ${nameOf(links.after)}` : ''].filter(Boolean).map(t => `, ${t}`).join('');
    const chips = ch.map(f => `<button class="ap-btn" data-act="revertField" data-name="${esc(f)}" title="Put ${esc(BUILTIN_LABELS[f] || f)} back as the template has it (then Save)">↺ ${esc(BUILTIN_LABELS[f] || f)}</button>`).join(' ');
    const def = st.showDefault && spec ? `<div class="ap-hint" style="margin-top:6px">${esc(d.name)} template — model ${esc(d.model)}, tools: ${esc((d.tools || []).join(', ') || 'none')}${esc(linkText)}, each run: ${esc(d.workspace)}, ${esc(String(d.maxRounds))} rounds, offered to ${esc(d.offeredTo)}.</div>
        <div class="ap-hint">What it does: ${esc(d.description)} Use when: ${esc(d.useWhen)}. Not for: ${esc(d.notFor)}.</div><pre>${esc(d.prompt)}</pre>` : '';
    return `<div class="ap-banner info" style="display:block"><div style="display:flex;gap:8px;align-items:center">${toolsIcon(16)}<b>Made from the ${esc(d.name || 'built-in')} template</b> — it is this project's now: change it as you like.</div>
      <div style="margin-top:6px">${ch.length
        ? `Differs from the template in: ${chips} — click one to put it back, then Save. <b>Reset to template</b> (below) puts all of them back at once.`
        : 'As the template.'}
      <button class="ap-btn" data-act="showDefault">${st.showDefault ? 'Hide the template' : 'Show the template'}</button></div>
      ${behind.length || missing.length ? `<div class="ap-banner warn" style="display:block;margin-top:6px"><b>The template has changed since this agent was written.</b> ${behind.length ? `Behind it: ${esc(behind.map(f => BUILTIN_LABELS[f] || f).join(', '))} — fields you never changed. ` : ''}${missing.length ? `It now works with ${esc(missing.map(k => st.options?.builtins?.[k]?.defaults?.name || k).join(', '))}, which this project does not have. ` : ''}<b>Update from template</b> takes the new version${missing.length ? ' and adds what is missing' : ''}; your own changes stay. <button class="ap-btn primary" data-act="updateTemplate">Update from template</button></div>` : ''}
      <div class="ap-hint" style="margin-top:4px">Your On switch is yours: it does not count as a change and a reset leaves it.</div>${def}</div>`;
  }

  /** The selected built-in's shipped team, Before and After, as ids in this install. */
  const builtinLinksNow = () => resolveBuiltinLinks(st.options?.builtins?.[st.builtin]?.links, st.agents);

  /** The "Each run" choices: off, auto, then every workspace provider (switched off ones marked). */
  function workspaceOptions(value) {
    const ws = st.options?.workspaces || [];
    const opt = (v, label) => `<option value="${esc(v)}" ${v === (value || 'off') ? 'selected' : ''}>${esc(label)}</option>`;
    const anyOn = ws.some(w => w.enabled);
    return opt('off', 'works in the project folder')
      + opt('auto', `gets a workspace of its own — auto${anyOn ? '' : ' (no provider switched on: see Plugins)'}`)
      + ws.map(w => opt(w.id, `gets a workspace of its own — ${w.label}${w.enabled ? '' : ` (switched off: Plugins → ${w.plugin || 'Workspaces'})`}`)).join('');
  }

  /** A workspace asked for that cannot be had now (its provider switched off): what the agent does instead. */
  function noWorkspaceNote(f) {
    const v = f.workspace || 'off';
    if (v === 'off' || !st.options?.workspaces) return '';
    const ws = st.options.workspaces;
    const can = v === 'auto' ? ws.some(w => w.enabled) : ws.some(w => w.id === v && w.enabled);
    if (can) return '';
    return `<div class="ap-fieldwarn">No workspace now: Workspaces is off (Plugins). It works in the project folder instead, like an agent set to "works in the project folder": its runs take turns, and a run cut short leaves what it wrote in the project.${f.reportOnly ? ' <b>Report only cannot apply</b>: its files go into the project too.' : ''}</div>`;
  }

  /** Each run. An agent has no folder or test command of its own: it works in the chat's project
   *  folder (the Project button, which also holds the folder's test command), or in a copy of it. */
  function projectBox(f) {
    return `<div class="ap-row">
        <div><label class="ap-l">Each run ${dests('workspace')}</label>
          <select data-field="workspace" ${f.closer ? 'disabled' : ''}>${workspaceOptions(f.closer && (f.workspace || 'off') === 'off' ? 'auto' : f.workspace)}</select>${f.closer ? '<div class="ap-hint">A Closer always works in a workspace of its own: it merges the Tester\'s branch.</div>' : ''}${fieldNotes('workspace')}${noWorkspaceNote(f)}</div>
      </div>
      <div class="ap-checkrow"><label class="ap-check" title="${esc((f.workspace || 'off') === 'off' ? 'Needs a workspace (Each run): without one, its files are written in the project folder itself.' : 'What it writes stays on a branch report/<agent>-<time>, never in the project. A general setting that may be dropped later: for checking work, use Checked by Tester.')}"><input type="checkbox" data-field="reportOnly" ${f.reportOnly ? 'checked' : ''} ${(f.workspace || 'off') === 'off' ? 'disabled' : ''}> Report only — never bring its work into the project</label>${dests('reportOnly')}</div>
      ${fieldNotes('reportOnly')}
      <div class="ap-hint">It works in your project folder — the one the chat's Project button sets — or, with a workspace, in a copy of it made for each run. Its tests run with that folder's test command, set on the Project button or worked out from the folder.</div>`;
  }

  /** Team (makes it a coordinator) and Offered to (keep it for coordinators only). */
  function teamBox(f) {
    const selfId = st.selected === 'new' ? null : st.selected;
    const { rows, leadBy } = teamChoices(st.agents, selfId, f.team);
    const picker = leadBy.length
      ? `<div class="ap-hint">It is in the team of ${esc(leadBy.join(', '))}, so it cannot have a team of its own (one level only).</div>`
      : rows.length
        ? `<div class="ap-tools">${rows.map(r => `<label class="ap-tool ${r.blocked && !r.checked ? 'off' : ''}" title="${esc(r.blocked || '')}">
            <input type="checkbox" data-team="${esc(r.id)}" ${r.checked ? 'checked' : ''} ${r.blocked && !r.checked ? 'disabled' : ''}>
            <span class="ap-tline"><span class="ap-tname">${esc(r.name)}${r.note ? `<span class="ap-tag">${esc(r.note)}</span>` : ''}</span>${r.blocked ? `<small>${esc(r.blocked)}</small>` : ''}</span></label>`).join('')}</div>`
        : '<div class="ap-hint">No other agents yet. Create the agents it should lead first.</div>';
    const off = f.offeredTo === 'team' || !!f.closer;
    const lock = f.closer ? 'disabled' : '';
    return `<label class="ap-l">Team ${dests('team')} <span class="ap-count">${f.team.length ? `${f.team.length} selected` : 'none'}</span></label>
      <div class="ap-hint">Agents it may hand tasks to. With a team it is a <b>coordinator</b>: it splits the work, briefs each member and checks their answers. Members cannot call anyone, and a member cannot lead a team.</div>
      ${fieldNotes('team')}${picker}
      ${f.team.length ? `<label class="ap-l">Team calls per run (1–${st.options?.limits?.teamCalls?.max ?? 100}) ${dests('teamCalls')}</label>
      <input type="number" data-field="teamCalls" value="${esc(f.teamCalls)}" min="1" max="${st.options?.limits?.teamCalls?.max ?? 100}" style="max-width:8em">
      <div class="ap-hint">Each call is one member's whole run. Leave room for fixes after the parts are built.</div>${fieldNotes('teamCalls')}` : ''}
      <label class="ap-l">Offered to ${dests('offeredTo')}</label>
      <div class="ap-checkrow"><label class="ap-check"><input type="radio" name="ap-offered" data-offered="chat" ${off ? '' : 'checked'} ${lock}> The chat, and any agent that names it</label></div>
      <div class="ap-checkrow"><label class="ap-check"><input type="radio" name="ap-offered" data-offered="team" ${off ? 'checked' : ''} ${lock}> Other agents only — coordinators that have it in their team, and agents that run it before or after them; the chat never calls it directly</label></div>
      ${f.closer ? '<div class="ap-hint">A Closer is offered to other agents only: it runs from a checked agent\'s Closing, never for the chat.</div>' : ''}${fieldNotes('offeredTo')}`;
  }

  /** The Tester's read-only page (its list entry): what it does, whom it checks here, where its settings are. */
  function testerPage() {
    const { checked, closers } = testerOverview(st.agents);
    return `<div class="ap-banner info"><b>Tester</b> — one sealed role, built into the app. It cannot be edited or copied: what it does is the same everywhere, so its verdict can be relied on.</div>
      <div class="ap-hint" style="margin:8px 0">After an agent with <b>Checked by Tester</b> answers, the Tester takes the request it was given and its numbered requirements (the spec under <code>plans/</code>, or ones it declares), writes its own tests without reading the changed code, and runs one check per requirement: a requirement passes when its check exits 0. <b>DONE</b>: the agent's Closing settles the work, then its After runs. <b>NOT DONE</b>: the chain stops, and the caller gets a hint with every failing check, for the fix.</div>
      <label class="ap-l">Checked in this project</label>
      ${checked.length ? `<div class="ap-hint">${checked.map(c => `${esc(c.name)} — closing: ${esc(c.closing)}`).join('<br>')}</div>` : '<div class="ap-dim">No agent yet: tick Checked by Tester on the agent whose work should be checked (Lead, Coder Solo…).</div>'}
      <label class="ap-l">Closers</label>
      ${closers.length ? `<div class="ap-hint">${esc(closers.join(', '))}</div>` : '<div class="ap-dim">None: after a DONE the Tester\'s tests stay on a branch for you. Tick Closer on an agent to have it settle them.</div>'}
      <label class="ap-l">Settings</label>
      <div class="ap-hint">Its model, rounds and time limit per check are on the <b>Agents</b> card in Plugins, under Tester: one for the whole app.</div>`;
  }

  /** Checked by Tester (with Closing) and Closer (docs/dev/AGENTS_DESIGN.md, Design 2026-12-18). */
  function testerBox(f) {
    const selfId = st.selected && st.selected !== 'new' ? st.selected : null;
    const { options, closers, needsChoice } = closingChoices(st.agents, selfId, f.closing);
    const leadBy = teamChoices(st.agents, selfId, f.team).leadBy;
    const dim = (on) => (on ? '' : 'opacity:.55;cursor:default');
    const closing = f.checked ? `<div class="ap-row"><div><label class="ap-l">Closing ${dests('closing')}</label>
        <select data-field="closing">${options.map(o => `<option value="${esc(o.value)}" ${o.value === (f.closing || '') ? 'selected' : ''}>${esc(o.label)}</option>`).join('')}</select>
        <div class="ap-hint">Who settles the work after a DONE: brings in the Tester's tests that add to the project's, and documents what was built. Only agents marked Closer are offered.</div>
        ${needsChoice ? `<div class="ap-fieldwarn">Several agents are Closers (${esc(closers.join(', '))}): pick one, or None.</div>` : ''}${fieldNotes('closing')}</div></div>` : '';
    return `<label class="ap-l">Tester</label>
      <div class="ap-hint">The Tester is one sealed role of the app: it checks an agent's work from the request alone, against its numbered requirements, and answers DONE or NOT DONE with a hint for the fix. Its model and limits are on the Agents card (Plugins).</div>
      <div class="ap-checkrow"><label class="ap-check" style="${dim(!f.closer)}" title="${f.closer ? 'A Closer runs after the check: it is not checked itself.' : ''}"><input type="checkbox" data-field="checked" ${f.checked ? 'checked' : ''} ${f.closer ? 'disabled' : ''}> Checked by Tester — the Tester checks its work after it</label>${dests('checked')}</div>
      ${f.checked && leadBy.length ? `<div class="ap-hint">It is in the team of ${esc(leadBy.join(', '))}: inside a team it is checked on every part it is given, and each NOT DONE goes back to the coordinator.</div>` : ''}
      ${f.checked && f.reportOnly ? '<div class="ap-fieldwarn">Report only keeps its work out of the project, so the Tester would check the project without it: untick one of the two.</div>' : ''}
      ${fieldNotes('checked')}${closing}
      <div class="ap-checkrow"><label class="ap-check" style="${dim(!f.checked)}" title="${f.checked ? 'A checked agent cannot be a Closer.' : ''}"><input type="checkbox" data-field="closer" ${f.closer ? 'checked' : ''} ${f.checked ? 'disabled' : ''}> Closer — closes after the Tester's DONE, for the agents that pick it in Closing</label>${dests('closer')}</div>
      ${f.closer ? '<div class="ap-hint">Its prompt gets the closing contract (Preview prompt shows it). It always works in a workspace and is offered to other agents only.</div>' : ''}${fieldNotes('closer')}`;
  }

  /** Before and After: an agent run first and one run last around every call, each with its Replace box. */
  function stageBox(f) {
    const selfId = st.selected && st.selected !== 'new' ? st.selected : null;
    const picker = (field) => `<select data-field="${field}">${stageChoices(st.agents, selfId, f[field])
      .map(r => `<option value="${esc(r.id)}" ${r.id === f[field] ? 'selected' : ''}>${esc(r.name)}${r.note ? ` (${esc(r.note)})` : ''}</option>`).join('')}</select>`;
    const replace = (field, tip) => `<label class="ap-check" title="${esc(tip)}" style="${f[field] ? '' : 'opacity:.55;cursor:default'}"><input type="checkbox" data-field="${field}Replaces" ${f[field] && f[`${field}Replaces`] ? 'checked' : ''} ${f[field] ? '' : 'disabled'}> Replace</label>`;
    const any = !!(f.before || f.after);
    return `<label class="ap-l">Before and after</label>
      <div class="ap-hint">Agents the app runs around every call of this one, whoever calls it. Blank = nothing runs.</div>
      <div class="ap-row">
        <div><label class="ap-l">Before ${dests('before')}</label>${picker('before')}
          <div class="ap-checkrow">${replace('before', 'Off: this agent gets the request, then Before\'s answer. On: it gets Before\'s answer only.')}</div>
          <div class="ap-hint">${f.before ? (f.beforeReplaces ? 'Its answer becomes this agent\'s task; the request is not passed on.' : 'This agent gets the request, then its answer.') : 'Runs first, on the task as the caller wrote it.'}</div>${fieldNotes('before')}</div>
        <div><label class="ap-l">After ${dests('after')}</label>${picker('after')}
          <div class="ap-checkrow">${replace('after', 'Off: it gets the same task, not this agent\'s answer, and its answer is added. On: it gets this agent\'s answer and the caller gets its answer instead.')}</div>
          <div class="ap-hint">${f.after ? (f.afterReplaces ? 'It gets this agent\'s answer; the caller gets its answer instead.' : 'It gets the same task, not this agent\'s answer; its answer is added after this one\'s.') : 'Runs last, on the same task.'}</div>${f.checked && f.after ? `<div class="ap-fieldwarn" data-checked-after>${esc(CHECKED_AFTER_NOTE)}</div>` : ''}${fieldNotes('after')}</div>
      </div>
      <div class="ap-checkrow"><label class="ap-check" style="${any ? '' : 'opacity:.55;cursor:default'}"><input type="checkbox" data-field="tellBeforeAfter" ${any && f.tellBeforeAfter ? 'checked' : ''} ${any ? '' : 'disabled'}> Tell this agent and its caller what runs before and after it</label>${dests('tellBeforeAfter')}</div>
      <div class="ap-hint">${any ? 'Off: they still run, unannounced (a silent logger, say).' : 'Nothing runs before or after this agent.'}</div>
      ${fieldNotes('tellBeforeAfter')}`;
  }

  function renderActions() {
    const el = panel.querySelector('#ap-actions');
    if (!el || !st.form) return;
    const isNew = st.selected === 'new';
    el.innerHTML = `<button class="ap-btn primary" data-act="save" ${st.saving || (!dirty() && !isNew) ? 'disabled' : ''}>${st.saving ? 'Saving…' : isNew ? 'Create agent' : 'Save'}</button>
      ${dirty() && !isNew ? '<button class="ap-btn" data-act="revert">Revert</button>' : ''}
      ${dirty() ? '<span class="ap-dirty">Unsaved changes</span>' : ''}
      <span style="flex:1"></span>
      ${isNew || st.app ? '' : `<button class="ap-btn" data-act="duplicate" title="A copy of the saved version — same settings and prompt, switched off — to change without touching this one">Duplicate</button>`}
      <button class="ap-btn" data-act="preview" title="The prompt exactly as the agent will get it, and the line the chat reads">Preview prompt</button>
      ${isNew ? '' : st.app
        ? `<button class="ap-btn danger ${st.deleteArmed ? 'armed' : ''}" data-act="delete" title="Bring back the shipped version">${st.deleteArmed ? 'Reset? Click again' : 'Reset to default'}</button>`
        : `${st.builtin ? `<button class="ap-btn ${st.resetArmed ? 'armed' : ''}" data-act="reset" title="Put every template field back (prompt, tools, model, team…); your On switch stays">${st.resetArmed ? 'Reset? Click again' : 'Reset to template'}</button>` : ''}
          <button class="ap-btn danger ${st.deleteArmed ? 'armed' : ''}" data-act="delete" title="Remove it from this project">${st.deleteArmed ? 'Delete? Click again' : 'Delete'}</button>`}`;
  }

  function updateCounters() {
    if (!st.form) return;
    for (const el of panel.querySelectorAll('[data-count]')) {
      const k = el.dataset.count;
      if (k === 'tools') { el.textContent = st.form.tools.length ? `${st.form.tools.length} selected` : 'none selected'; continue; }
      const n = (k === 'prompt' ? promptOf(st.form) : String(st.form[k] || '')).length, max = Number(el.dataset.max);
      el.textContent = `${n.toLocaleString('en-US')} / ${max.toLocaleString('en-US')}`;
      el.classList.toggle('over', n > max);
    }
  }

  function runsTab() {
    const rows = nestRuns(st.runs).map(({ run: r, depth, parent }) => `<tr class="ap-run ${r.id === st.runId ? 'on' : ''}" data-act="run" data-id="${esc(r.id)}">
      <td>${runIcon(r)}</td><td${depth ? ` style="padding-left:${20 * depth}px" title="${r.stage ? `${{ before: 'Before', after: 'After', check: 'The Tester\'s check of', closing: 'Closing after the check of' }[r.stage] || r.stage} ${esc(parent)}` : `Called by ${esc(parent)}`}"` : ''}>${depth ? '↳ ' : ''}${esc(r.agent)}${r.stage ? ` <span class="ap-dim">(${esc(r.stage)})</span>` : ''}${r.check ? ` <span class="${r.check.verdict === 'done' ? 'ap-ok' : 'ap-warn'}">${esc(r.check.verdict === 'done' ? 'DONE' : r.check.verdict === 'not-done' ? 'NOT DONE' : 'no verdict')}</span>` : ''}</td><td class="ap-dim">${esc(new Date(r.startedAt).toLocaleString())}</td>
      <td>${secs(r.elapsedMs ?? r.durationMs)}</td><td>${r.rounds}</td><td>${r.toolCalls}${r.failedCalls ? ` <span class="ap-warn">(${r.failedCalls} failed)</span>` : ''}</td>
      <td class="ap-dim">${esc(r.model?.label || '')}</td><td class="ap-dim" style="max-width:320px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(r.task)}</td></tr>`).join('');
    const list = st.runs.length
      ? `<table><tr><th></th><th>Agent</th><th>Started</th><th>Time</th><th>Rounds</th><th>Tool calls</th><th>Model</th><th>Task</th></tr>${rows}</table>`
      : '<div class="ap-dim">No agent runs since the app started. Older runs are in logs/agent-runs_*.jsonl.</div>';
    return `<div class="ap-card">${list}<div class="ap-hint" style="margin-top:8px">The last 50 runs since the app started; every finished run is also a line in logs/agent-runs_YYYY-MM-DD.jsonl.</div></div>
      ${st.run ? `<div class="ap-card" style="margin-top:14px">${runDetail(st.run)}</div>` : ''}`;
  }

  // The Supervisor tab (js/supervisor.js). The panel redraws its HTML often; the Supervisor is one
  // element made once and moved into the tab on each redraw, so a look that runs, its lines and the
  // reports survive redraws and tab switches. It follows the conversation open in the chat.
  let svHost = null, svView = null;
  function placeSupervisor() {
    const slot = panel.querySelector('#ap-sv-slot');
    if (!slot || !window.SupervisorView) return;
    const id = typeof state !== 'undefined' ? state.currentConversationId || '' : '';
    if (!svHost) { svHost = document.createElement('div'); svView = SupervisorView.mount(svHost, { conversationId: id, popOut: true }); }
    else svView.setConversation(id);
    slot.appendChild(svHost);
  }

  /** One line per entry, indented by who called whom; a start or an end opens to the brief / the answer. */
  function timelineTab() {
    const T = st.timeline;
    if (!T) return '<div class="ap-card ap-dim">Loading…</div>';
    if (T.none) return '<div class="ap-card ap-dim">Open a conversation in the chat: the timeline shows its agent runs.</div>';
    if (T.error) return `<div class="ap-card"><div class="ap-fielderr">${esc(T.error)}</div></div>`;
    const tone = { start: 'ok', end: 'ok', refused: 'warn', timeout: 'warn', running: 'dim' };
    const mark = { start: '▶', end: '■', refused: '!', timeout: '!', running: '…', test: '·', commit: '·', brought: '·' };
    // Local time, with a row where the day changes: a conversation's runs can span days (2026-12-24).
    let day = null;
    const rows = (T.entries || []).map(e => {
      const d = new Date(e.at).toLocaleDateString([], { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric' });
      const dayRow = d !== day ? `<tr><td colspan="2" class="ap-dim" style="padding-top:${day ? 10 : 0}px">${esc(d)}</td></tr>` : '';
      day = d;
      const failed = e.kind === 'test' && !/→ passed/.test(e.text);
      const cls = failed ? 'warn' : tone[e.kind] || '';
      const text = `${e.kind === 'start' || e.kind === 'end' || e.kind === 'running' ? '' : `${e.agent} · `}${e.text}`;
      const body = e.detail ? `<details><summary>${esc(text)}</summary><pre>${esc(e.detail)}</pre></details>` : esc(text);
      return `${dayRow}<tr><td>${esc(new Date(e.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }))}</td><td class="ap-${cls}" style="padding-left:${8 + 22 * e.depth}px">${mark[e.kind] || '·'} ${body}</td></tr>`;
    }).join('');
    return `<div class="ap-card"><div style="display:flex;gap:12px;align-items:baseline;margin-bottom:8px"><strong style="color:#e4e4e7">${esc(T.conversation?.title || 'This conversation')}</strong><span class="ap-dim">${plural(T.runs || 0, 'agent run')} · briefs, tests, commits, refused commands, what came into the project, endings — click a ▶ or ■ line for the brief or the answer</span></div>
      ${rows ? `<table class="ap-tl">${rows}</table>` : '<div class="ap-dim">No agent ran in this conversation (in the run logs since it began).</div>'}</div>`;
  }

  /** A check run's verdict: the line, a row per requirement, and on NOT DONE the hint in full. */
  function checkDetail(c) {
    const rows = (c.rows || []).map(x => `<tr><td>${esc(x.req)}${x.earlier ? ' <span class="ap-dim">(earlier)</span>' : ''}</td><td>${esc(x.text || '')}</td><td><code>${esc(x.command || '—')}</code></td>
      <td class="${x.result === 'pass' ? 'ap-ok' : 'ap-warn'}">${esc(checkRowWords(x))}</td></tr>`).join('');
    return `<label class="ap-l">Verdict</label><div class="${c.verdict === 'done' ? 'ap-ok' : 'ap-warn'}">${esc(c.text || c.verdict)}</div>
      ${rows ? `<table class="ap-tl"><tr><th>Req</th><th>Requirement</th><th>Check</th><th>Result</th></tr>${rows}</table>` : ''}
      ${(c.unclear || []).length ? `<label class="ap-l">Unclear in the request</label><pre>${esc(c.unclear.join('\n'))}</pre>` : ''}
      ${c.branch ? `<div class="ap-hint">Its tests: branch ${esc(c.branch)}</div>` : ''}
      ${c.hint ? `<label class="ap-l">Hint for the fix (passed to the caller)</label><pre>${esc(c.hint)}</pre>` : ''}`;
  }

  function runDetail(r) {
    const rows = runRows(r).map(row => `<tr><td>${esc(row.t)}</td><td class="ap-${row.tone}">${esc(row.text)}${row.result ? `<details><summary>result</summary><pre>${esc(row.result)}</pre></details>` : row.dropped ? ' <span class="ap-dim">(result dropped: the run had too many events)</span>' : ''}</td></tr>`).join('');
    return `<div style="display:flex;gap:12px;align-items:baseline;flex-wrap:wrap"><strong style="color:#e4e4e7">${runIcon(r)} ${esc(r.agent)}</strong>
      <span class="ap-dim">${r.parentRunId ? `${r.stage ? `${esc(r.stage)} ` : 'called by '}${esc(st.runs.find(x => x.id === r.parentRunId)?.agent || r.stageOf || (r.stage ? 'its agent' : 'its coordinator'))} · ` : ''}${r.noAnswer ? 'nothing to add · ' : ''}${esc(r.id)} · ${r.workspace ? `workspace ${esc(r.workspace.name)} (${esc(r.workspace.label)}) · ` : ''}${esc(r.status)} · ${secs(r.elapsedMs ?? r.durationMs)} · ${plural(r.rounds, 'round')} · ${plural(r.toolCalls, 'tool call')}${r.conversationId ? ` · chat ${esc(r.conversationId.slice(0, 8))}` : ''}</span></div>
      <label class="ap-l">Task</label><pre>${esc(r.task)}</pre>
      ${r.answer != null ? `<label class="ap-l">Answer (${(r.answerChars ?? 0).toLocaleString('en-US')} chars${r.truncated ? ', cut to the agent\'s answer length' : ''})</label><pre>${esc(r.answer)}</pre>` : ''}
      ${r.error ? `<div class="ap-fielderr">${esc(r.error)}</div>` : ''}
      ${r.check ? checkDetail(r.check) : ''}
      <label class="ap-l">Timeline</label><table class="ap-tl">${rows}</table>`;
  }

  // ── events ──────────────────────────────────────────
  let runsTimer = null;
  function setRunsPolling() {
    clearInterval(runsTimer); runsTimer = null;
    if (isOpen() && st.tab === 'runs') {
      const busy = st.runs.some(r => r.status === 'running');
      runsTimer = setInterval(async () => { await loadRuns(); render(); setRunsPolling(); }, busy ? 2000 : 10000);
    } else if (isOpen() && st.tab === 'timeline') {
      // Kept current while it is open: often while something runs, else now and then.
      const busy = (st.timeline?.entries || []).some(e => e.kind === 'running');
      runsTimer = setInterval(async () => { await loadTimeline(); render(); setRunsPolling(); }, busy ? 3000 : 15000);
    }
  }

  async function open() {
    if (!pluginPanel.classList.contains('hidden')) document.getElementById('plugin-config-close')?.click();
    const dash = document.getElementById('llama-dash');
    if (dash && !dash.classList.contains('ld-hidden')) document.getElementById('llama-toggle')?.click();
    window.ModelsPanel?.close();
    panel.classList.remove('ap-hidden');
    render();
    await loadAll();
    if (st.tab === 'runs') await loadRuns();
    render();
    setRunsPolling();
  }
  /** Opens the panel on one run in the Runs tab (the chat's agent summary links here). */
  async function openRun(id) {
    st.tab = 'runs'; st.runId = id; st.run = null;
    await open();
    panel.querySelector('.ap-run.on')?.scrollIntoView({ block: 'nearest' });
  }
  helpers.openRun = openRun;
  function close() {
    panel.classList.add('ap-hidden');
    clearInterval(runsTimer); runsTimer = null;
    hideTip();
  }

  // One tooltip for the field chips: fixed position (the panel scrolls and the cards clip), placed
  // under the chip or above it near the bottom, kept inside the window; hover and keyboard focus.
  const tipEl = document.createElement('div');
  tipEl.id = 'ap-tip'; tipEl.hidden = true; tipEl.setAttribute('role', 'tooltip');
  document.body.appendChild(tipEl);
  let tipFor = null;
  function showTip(chip) {
    if (!chip?.dataset.tip) return;
    tipFor = chip;
    tipEl.innerHTML = `<b>${esc(chip.dataset.tipTitle)}</b> — ${esc(chip.dataset.tip)}`;
    tipEl.hidden = false;
    const r = chip.getBoundingClientRect(), w = tipEl.offsetWidth, h = tipEl.offsetHeight;
    const left = Math.max(8, Math.min(r.left, window.innerWidth - w - 8));
    const below = r.bottom + 6 + h <= window.innerHeight - 8;
    tipEl.style.left = `${left}px`;
    tipEl.style.top = `${below ? r.bottom + 6 : Math.max(8, r.top - h - 6)}px`;
  }
  function hideTip() { tipFor = null; tipEl.hidden = true; }
  panel.addEventListener('mouseover', (e) => { const c = e.target.closest?.('.ap-dest[data-tip]'); if (c && c !== tipFor) showTip(c); });
  panel.addEventListener('mouseout', (e) => { if (tipFor && !tipFor.contains(e.relatedTarget) && document.activeElement !== tipFor) hideTip(); });
  panel.addEventListener('focusin', (e) => { if (e.target.matches?.('.ap-dest[data-tip]')) showTip(e.target); });
  panel.addEventListener('focusout', (e) => { if (e.target === tipFor) hideTip(); });
  panel.addEventListener('scroll', hideTip, true);

  button.addEventListener('click', (e) => { e.stopPropagation(); isOpen() ? close() : open(); });
  document.getElementById('plugins-toggle')?.addEventListener('click', () => { if (isOpen()) close(); });
  document.getElementById('llama-toggle')?.addEventListener('click', () => { if (isOpen()) close(); });
  document.addEventListener('keydown', (e) => {
    if (!isOpen()) return;
    if (e.key === 'Escape' && tipFor) { e.preventDefault(); hideTip(); return; }
    if (e.key === 'Escape' && st.preview) { e.preventDefault(); st.preview = null; render(); return; }
    if (e.key === 'Escape' && !e.defaultPrevented) close();
    if ((e.ctrlKey || e.metaKey) && e.key === 's' && st.tab === 'agents' && st.form) { e.preventDefault(); save(); }
  });

  panel.addEventListener('click', async (e) => {
    const t = e.target.closest('[data-act]');
    if (!t) return;
    const act = t.dataset.act;
    if (t.tagName === 'A') e.preventDefault();
    if (act === 'close') return close();
    if (act === 'tab') { st.tab = t.dataset.tab; st.notice = null; if (st.tab === 'runs') await loadRuns(); if (st.tab === 'timeline') { st.timeline = null; render(); await loadTimeline(); } render(); if (st.tab === 'supervisor') svView?.reload(); setRunsPolling(); return; }
    if (act === 'select') return select(t.dataset.id);
    if (act === 'discard') return select(st.pending?.id, { force: true });
    if (act === 'keep') { st.pending = null; return render(); }
    if (act === 'save') return save();
    if (act === 'revert') { st.form = formFromAgent(st.saved); st.errors = {}; return render(); }
    if (act === 'delete') return remove();
    if (act === 'reset') return resetToTemplate();
    if (act === 'updateTemplate') return updateFromTemplate();
    if (act === 'setup-open') {
      const have = new Set(st.agents.filter(a => a.builtin && !a.app).map(a => a.builtin));
      st.setup = { kinds: new Set((st.project?.templates || []).map(x => x.kind).filter(k => !have.has(k))), gitignore: false, prepare: true, includeOthers: false };
      st.notice = null; return render();
    }
    if (act === 'setup-cancel') { st.setup = null; return render(); }
    if (act === 'setup-kind' && st.setup) { t.checked ? st.setup.kinds.add(t.dataset.kind) : st.setup.kinds.delete(t.dataset.kind); return render(); }
    if (act === 'setup-gitignore' && st.setup) { st.setup.gitignore = t.checked; return render(); }
    if (act === 'setup-prepare' && st.setup) { st.setup.prepare = t.checked; return render(); }
    if (act === 'setup-others' && st.setup) { st.setup.includeOthers = t.checked; return; }
    if (act === 'prepare-now') return prepareNow();
    if (act === 'open-continue') return openContinue();
    if (act === 'projectmd-update') return projectMdUpdate();
    if (act === 'open-dismiss') return openDismiss();
    if (act === 'setup-go' && st.setup) return setupProject();
    if (act === 'duplicate' && st.selected && st.selected !== 'new') {
      const from = st.saved?.name || st.selected;
      const r = await api(`/api/agents/${encodeURIComponent(st.selected)}/duplicate`, { method: 'POST' });
      if (!r.ok) { st.notice = { tone: 'warn', text: r.body?.error || 'Could not duplicate it.' }; render(); return; }
      await loadAll();
      await select(r.body.id, { force: true });
      st.notice = { tone: 'ok', text: `"${r.body.name}" made from "${from}", switched off. The chat picks agents by name, What it does and Use when only — change those so it can tell the two apart, then switch it on.` };
      render();
      return;
    }
    if (act === 'showDefault') { st.showDefault = !st.showDefault; render(); return; }
    if (act === 'revertField' && st.form && st.builtin) {
      const spec = st.options?.builtins?.[st.builtin];
      if (spec) { st.form = revertBuiltinField(st.form, t.dataset.name, spec.defaults, builtinLinksNow()); render(); }
      return;
    }
    if (act === 'preset' && st.form) {
      const p = PRESETS.find(x => x.id === t.dataset.id);
      st.preset = p ? p.id : null; st.errors = {}; st.modeNote = null;
      st.form = p ? formFromPreset(p, st.options?.defaults) : formFromAgent({}, st.options?.defaults);
      return render();
    }
    if (act === 'mode' && st.form) {
      const r = switchMode(st.form, t.dataset.mode);
      st.form = r.form; st.modeNote = r.note;
      return render();
    }
    if (act === 'preview' && st.form) {
      const body = { ...payloadFromForm(st.form), ...(st.selected && st.selected !== 'new' ? { id: st.selected } : {}) };
      const r = await api('/api/agents/preview', { method: 'POST', body: JSON.stringify(body) });
      st.preview = r.ok ? r.body : { prompt: r.body?.error || 'Preview failed.', chars: 0, chatLine: '' };
      return render();
    }
    if (act === 'preview-close') {
      if (e.target.closest('[data-stop]') && !e.target.matches('button')) return;
      st.preview = null; return render();
    }
    if (act === 'plugin-on') return pluginOn();
    if (act === 'draft') return draft();
    if (act === 'run') { st.runId = t.dataset.id; await loadRuns(); render(); }
  });

  // The "Plugin off" fold stays as the user left it across re-renders (toggle does not bubble).
  panel.addEventListener('toggle', (e) => { if (e.target.matches?.('details.ap-fold')) st.foldOpen = e.target.open; }, true);

  panel.addEventListener('input', (e) => {
    if (!st.form) return;
    const el = e.target;
    if (el.matches('[data-draft]')) {
      st.draftText = el.value;
      const b = panel.querySelector('[data-act="draft"]');
      if (b) b.disabled = st.drafting || !st.draftText.trim();
      return;
    }
    if (el.dataset.team) {
      const id = el.dataset.team;
      st.form.team = el.checked ? [...new Set([...st.form.team, id])] : st.form.team.filter(x => x !== id);
      render(); return;
    } else if (el.dataset.offered) {
      st.form.offeredTo = el.dataset.offered;
      render(); return;
    } else if (el.dataset.tool) {
      const name = el.dataset.tool;
      st.form.tools = el.checked ? [...new Set([...st.form.tools, name])] : st.form.tools.filter(x => x !== name);
    } else if (el.dataset.field) {
      const k = el.dataset.field;
      st.form[k] = el.type === 'checkbox' ? el.checked : el.value;
      if (k === 'model' || k === 'before' || k === 'after' || k === 'beforeReplaces' || k === 'afterReplaces' || k === 'checked' || k === 'closer' || k === 'closing' || k === 'reportOnly') { render(); return; }   // notes and boxes beside them change
      if (k === 'think') {
        const note = panel.querySelector('[data-think-note]');
        if (note) note.textContent = thinkState(st.options?.models.find(m => m.id === st.form.model), st.form.think).note;
      }
    } else return;
    if (st.notice?.tone === 'ok') { st.notice = null; panel.querySelector('.ap-banner.ok')?.remove(); }
    updateCounters();
    refreshDests();
    renderActions();
    const nt = panel.querySelector('[data-notools]');
    if (nt) nt.textContent = noToolsWarning(st.form) || '';
  });

  // Chip dot while any agent runs (agent-runs.js announces starts and ends); Runs tab follows.
  document.addEventListener('agent-runs-change', async (e) => {
    button.classList.toggle('ap-busy', (e.detail?.running || 0) > 0);
    if (isOpen() && st.tab === 'runs') { await loadRuns(); render(); setRunsPolling(); }
  });
  window.addEventListener('beforeunload', (e) => { if (isOpen() && dirty()) { e.preventDefault(); e.returnValue = ''; } });
})();
