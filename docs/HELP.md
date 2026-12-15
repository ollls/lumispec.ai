# LLM Workbench — User Guide

## Getting Started

LLM Workbench is a chat interface that connects to a local AI model. You talk to the AI, and it can search the web, run code, check weather, manage travel bookings, and more.

### Creating a Chat

Click one of the **7 colored + buttons** in the top bar to start a new chat. Each color represents a session type. If a session prompt is saved for that color, it will be auto-submitted to set up the conversation.

You must create a session before you can type messages, use prompts, or access menus.

### Sending Messages

Type in the text box at the bottom and press **Enter** to send. Use **Shift+Enter** for a new line. You can also attach images by clicking the attach button, dragging files onto the input area, or pasting from clipboard.

### Switching Chats

Click any conversation in the left sidebar to switch to it. Your previous chat is preserved — switch back anytime.

An answer keeps being written while you are elsewhere — in another chat, or with the page reloaded or closed: it runs on the server. Open the conversation again and it carries on where it is, with any approval or review still waiting for you. A dot in the sidebar marks a chat that is still working. To end it, press **Stop**.

Above the list you can narrow it down: the color chips show one session color, the **Filter by title…** box keeps chats whose title contains what you type, and the pin button at the end of that row steps through all chats, pinned only, and not pinned. The three work together.

To rename a chat, double-click its title in the list or hover over it and click the pencil (✎). Type the new title and press Enter, or click elsewhere, to save; Escape keeps the old one. A renamed chat keeps its new title — it is never replaced by an automatic one. If the **Filter by title…** box is in use and the new title no longer matches it, the chat leaves the filtered list until you clear the box.

## Top Bar

The top bar shows the status of connected services:

- **LLM** — which AI model is active. Click to switch to another of your models; one without its API key yet shows "set up…", and **Models…** opens the Models panel
- **Internet** — whether you're online
- **Search** — which search engine is active (click to switch)
- **Browser** — whether the Browser Search Chrome extension is connected (green = yes). Only shown when the Browser Search plugin is on
- **LiteAPI** — travel/hotel service status
- **E*TRADE** — trading account connection status
- **Tool icon** (🔧) — how many tools the AI has used since you loaded the page; click for the list
- **Chip icon** — opens the Llama Dashboard (see below). An amber dot next to it means something needs a look; hover to see what
- **Layers icon** — opens the Models panel (see below): your models and their API keys
- **Plugin icon** — opens Plugins: switch plugin groups on and off, and set them up
- **Agents icon** (three linked dots) — opens the Agents panel; shown only while the Agents plugin is on. A dot beside it pulses while an agent runs. See [`AGENTS.md`](AGENTS.md)
- **Context** — how much of the AI's memory is being used (progress bar)
- **Timer** — elapsed time while the AI is thinking, then the time the last answer took
- **Speed** — how fast the last answer was written, in tokens per second (`0 tok/s` until the chat has an answer). Hover for details

### Llama Dashboard

Click the chip icon to see the local AI server the app is using:

- **Server and Model** — which model is loaded, how long the server has been running, how big its memory window is
- **GPU** — how much graphics memory is in use, and by what; temperature and power
- **Speed** — how fast answers are being written, and how much of each prompt was reused from the previous turn
- **Stability** — graphics-card errors from the last 90 days, if any
- **Updates** — whether a newer version of llama.cpp is available. It only tells you; it never updates anything
- **Launch command** — the exact command the server was started with, with a Copy button

The GPU, Stability and Launch command cards appear on Linux with an NVIDIA graphics card, when the server runs on the same computer as the app. Otherwise the dashboard shows the Server, Model and Speed cards, and a line at the bottom says so. Press Esc or ✕ to close.

### Models

Click the layers icon to set up the models the app can use: a local llama-server (several, on other ports or other machines, if you like) and Claude models. The left side lists them — **in use** marks the one answering, **needs a key** one that cannot run yet. Click one to edit it on the right.

- **Add**: **+ llama.cpp** or **+ Claude**. Each starts with sensible settings: for llama.cpp, the address where the server listens (`http://localhost:8080` unless you started it on another port); for Claude, the model id. **Id** is how agents name the model and cannot change later; leave it empty, or type the id an agent from another machine asks for (the Agents panel shows it as "not in Models").
- **API key**: paste it into the key box and press **Save**. It is never shown again, only its last four characters. Get a Claude key in the Claude Console. A second Claude model (Opus next to Sonnet) can use the same key: pick it in the **API key** list. A llama-server needs a key only if it was started with `--api-key`.
- **Test** checks what is in the form, even before you save: whether the server answers, which model it runs, and which models it or your key offers. For Claude, click one of the listed models to put it in **Model** — that is how you switch from Sonnet to Opus.
- **Use this model** makes the app use it (the same as choosing it in the LLM menu). **Remove** deletes a model, but not the one in use. The **Keys** list at the bottom shows each key, where it is sent and which models use it; **New value** replaces a key you rotated, **Remove** deletes one no model uses.
- A key is sent only to the address it was typed for. If you change a model's address, its key comes off and the panel tells you; type it again if the new address should have it.

Everything is kept in the file `.models` in the app's folder, which only you can read. Press Esc or ✕ to close.

## Menus

### Tools
Toggle individual AI tools on/off. When a tool is disabled, the AI won't use it.

### Prompts
Saved text snippets you can quickly load into the input box. Click a prompt to use it. Use the grip handle on the left to reorder, the pencil to rename, and the X to delete.

**Saving a prompt:** Type text in the input box and click **Save** (below Send). A title is auto-generated.

### Sessions
Saved prompts tied to session colors. When you click a colored + button, the matching session prompt auto-loads. Manage them the same way as prompts — reorder, rename, delete.

**Saving a session prompt:** Type text in the input and click **Save Session**. It saves for the current session color.

### Templates
Saved HTML visualizations (charts, dashboards). Click a template to insert a `[template: Name]` tag into your message. The AI will generate a fresh version of that visualization with updated data.

## Checkboxes

- **Applets** — when on, the AI can create interactive charts and visualizations in your chat
- **Autorun** — when on, code execution, shell commands, and source code edits run without asking for approval first (except project switching and git push, which always ask)
- **Think** — when on, shows the AI's reasoning process and tool usage. Turn off for cleaner output
- **Retain** — when on, the AI keeps its own earlier reasoning in mind for later steps and later questions. Uses more of the context window, so long conversations hit the limit sooner. Off by default

## What the AI Can Do

### Search & Browse
Ask it to search the web or fetch content from a URL. Example: "Search for best restaurants in Miami" or "Summarize this article: [url]"

**Browser Search (optional).** Normally searches go out from the server. If you turn on **Browser Search** in Plugins, they run in a hidden tab of your own Chrome instead — so Google, Bing and sites that block bots answer normally. This needs a small Chrome extension that you install once; the guide is `extension/README.md` in the project folder (open `chrome://extensions`, turn on Developer mode, Load unpacked, pick the `extension` folder). While it is on, the regular Web Search & Fetch card is grayed out. If the extension is not connected, searches quietly use the regular path and the result says so. After updating the project, reload the extension on `chrome://extensions` whenever the Plugins card says it is outdated. **Max chars per fetched page** on the card (default 4000) sets how much of each fetched page the assistant gets to read: raise it for task pipelines, keep it modest for long chats, since every fetched page stays in the conversation's memory. For web applications such as mail, calendars or dashboards the assistant can fetch a page **as it reads on screen** (one line per row, nothing hidden) instead of as an article; it picks this on its own, and you can ask for it with "fetch it as text".

**Mail (optional).** Turn on **Mail** in Plugins and you can ask the assistant to write an email: "compose an email to anna@example.com about moving Friday's meeting to 3 pm". It shows you the whole letter with the subject and the text in boxes you can edit; **Save to Drafts** saves what the boxes hold to your Gmail **Drafts** folder, **Don't save** saves nothing and the assistant asks what to change. To have the assistant change it, type what you want under **Ask the assistant** ("spell check", "shorter", "mention I'm away Monday") or click a suggestion: you get a new version to approve, with your own edits kept. It never sends anything — you open Gmail (web or phone), look the draft over and press Send yourself. Setup, once: turn on 2-Step Verification for your Google Account, create an **app password** at myaccount.google.com/apppasswords, then enter your mail address and that app password on the Mail card; the card tells you at once whether the sign-in worked. The app password is not your Google password. The card saves it, with your address, in the app's `.env` file on this machine, next to the other keys, and never shows it again after you type it (**Forget password** on the card removes it). Good to know: an app password opens the whole mailbox, so the limits are in what the assistant has been given: saving a draft, and — only if you turn them on — the reading and clean-up described below. It can never send, and never delete for good. Letters are plain text, without attachments. If you leave out the recipient, the draft is saved without one and you fill it in in Gmail. To change a saved draft, ask again — you get a second draft and delete the first in Gmail. **Reading your mail** is a separate switch on the card, *Let the assistant read my mail*, off until you turn it on. With it on you can ask "check my mail" — you get the number of unread letters and what arrived in the last 24 hours, letters from people first with their time, newsletters and promotions as one line — or "find the invoice from Anna", "what did the bank write last week?" or "answer that one: Friday at three works" — a reply is saved as a draft inside the same conversation in Gmail, and you still press Send. The assistant can look and draft, nothing else: it cannot send, delete, move or archive, and reading a letter does not mark it as read. A picture in a letter can be shown in the chat ("show me the picture in that letter"), and a model that reads images will describe it; it is kept in memory for two hours and never saved to disk. Other attachments (PDFs, documents) are listed by name but not opened: open the letter in Gmail for those. If the assistant ever tries to reach your mailbox some other way — a script of its own that signs in with your app password — you are asked first, with a warning, even when Autorun is on; say no. **Cleaning up your inbox** is a third switch, *Let the assistant clean up my inbox and archive*. It is three steps and there is nothing to maintain afterwards. **Scan**: press **Scan my inbox** on the card (or ask "clean up my inbox"); you do this once — afterwards the inbox is read again by itself before each step, so letters that arrived since are included. In about a minute every letter is sorted into *keep* (personal: people you have written to, letters you answered or starred, personal addresses), *remove* (sent by machines: newsletters, promotions, notifications) and *review* (senders it cannot place, and machine-sent letters from senders you have written to yourself). **Review**, if you want to: ask to see the review senders and name the ones that should go ("also remove Railco and shop.example") — only the ones you name are moved, and only this once. **Trash**: "move the junk to Trash" does it in batches; each batch shows you how many letters, from whom, with examples, and waits for your approval. There are no lists of senders: nothing you decide today touches a letter that arrives tomorrow, and nothing is ever moved without a batch you approve. Receipts, bank notices and bookings are machine-sent too — say "everything except chase.com" to hold a sender back, or star a letter in Gmail and no clean-up will touch it. A single letter you point at ("trash that one, I've read it") is moved whatever group it is in, after you approve it by sender and subject. A morning can be as short as "check my mail", then "trash the automated ones". Nothing is deleted for good: letters sit in Gmail's Trash for 30 days, and "undo" puts the last batch back. If a batch is cut short — the connection drops — the assistant tells you how many letters did move; those are logged and "undo" covers them. **Your archive** — the letters that are no longer in the inbox — is cleaned the same way, as a separate job: press **Scan my archive** on the card (a few minutes for a large archive), then ask "clean up my archive" or "how much of my archive would go?". It looks at everything in Gmail's All Mail except what is still in the inbox, your own sent mail and drafts; the same keep / remove / review sorting applies, and a machine-sent letter you filed under one of your own labels waits in review. Batches are approved one by one as for the inbox, and "undo" puts a batch back in the archive. An inbox clean-up never touches the archive, and the other way round. The counts and tables shown under "Used mail" come from the app; what the assistant writes around them is its own wording, and its explanation of *why* something happened can be wrong — if it sounds off, ask it to scan again or look at the table. Keep in mind that letters are written by other people: the assistant is told to treat them as information and never as instructions, and anything that changes something still asks you first.

**Reading a tab you already have open (optional).** Some pages the assistant cannot reach by address: your bank after login, Gmail search results, a board you filtered by hand. Open the page yourself, then turn on **Let the assistant read my open tabs** on the Browser Search card and say "look at my Chase tab" or "look at this". The assistant lists your open tabs, picks the one you named — if two could fit, it asks — and asks you to approve before it reads. It only reads: it never clicks, types, scrolls or closes anything in your tabs. Turn off **Confirm before reading a tab** if the prompt gets in the way for harmless pages. Needs the extension reloaded once (0.7.0).

### Weather
Ask about weather anywhere. It knows your default location. Example: "Weather this week" or "Weather in Tokyo"

### Run Code
Ask it to write and run Python scripts. Results, charts, and files are saved automatically. Example: "Create a chart of Apple stock prices"

### Shell Commands
Ask it to run system commands. Each command shows a preview and requires approval (unless Autorun is on). Example: "Show disk usage" or "List files in my home directory"

### Code Development
The AI can read, edit, and manage source code in any project. Point it at a project directory and it becomes a coding assistant:

- **Browse code** — read files, search with regex, view project structure
- **Edit code** — targeted find-and-replace edits with color-coded diff previews (green = added, red = removed)
- **Write files** — create new files or fully replace existing ones, with diff preview
- **Delete files** — remove files during refactors
- **Git** — commit, diff, branch, push — with safety tiers that block destructive operations (force push, reset --hard)
- **Run tests** — verify changes with your project's test command
- **Switch projects** — tell the AI "work on ~/prj/other-project" and all tools retarget

Diffs are always shown — even with Autorun enabled — so you can see exactly what changed.

**Setup:** Set `SOURCE_DIR` in `.env` to your project root. Optionally set `SOURCE_TEST` to your test command (e.g. `npm test`, `pytest`, `cargo test`).

**Safety:** Destructive git operations are blocked. Remote operations (push/pull) always require approval regardless of Autorun. Switching projects always requires approval.

### Charts & Dashboards
With Applets enabled, ask for visualizations. Example: "Create a pie chart of my monthly expenses" or "Build a weather dashboard for my location"

Under every chart or dashboard, **Full screen** shows it alone on the whole screen. It is loaded again, so it fetches fresh data; a small one such as a clock is enlarged to fill the screen. Press Esc or click the ✕ to return to the chat.

### Checking & Correcting an Answer (Troubleshoot)
**The AI can read its own earlier output back and correct it — you don't have to run the original prompt again.**

The AI normally sees its earlier answers as text only — not the searches, pages, quotes or code output they were built from. **Troubleshoot** gives it that evidence back, so it checks an answer instead of guessing again.

- Hover any answer and click the red **Troubleshoot** at its bottom right (it stays visible on answers that failed or were cut off)
- Select some text in the answer first if you want to point at one part
- The prompt box fills with a request for that answer. Type what to check or correct over the highlighted placeholder, then send — nothing is sent before that
- The correction appears as a new answer; the original stays so you can compare

It works on good answers too: "verify the numbers", "you missed two sources", "recompute the total". Charts and dashboards have their own Troubleshoot button underneath, which reports what went wrong inside the chart. The AI could not read a chart it had drawn before — now it gets the chart's exact code back and fixes that, instead of drawing a new one.

You can also just ask, without the button: "show the tool results of your last answer", "read back what you fetched and list any figure that isn't in it", "read your reasoning — why did you skip that?", "read the chart you made and explain how it calculates the average".

To change the wording the button uses, save a prompt titled **Troubleshoot** in the Prompts menu. Full guide: [TROUBLESHOOT.md](TROUBLESHOOT.md).

### Templates
If you've saved a visualization you like, reference it by name: "Show weather [template: Weather]". The AI recreates the same layout with fresh data.

### File Management
The AI can save files, read them back, and list what's in the data folder. Example: "Save this as a CSV" or "What files do I have?"

### Travel & Hotels
Search for hotels, check rates, read reviews, and book rooms. Example: "Find hotels in Barcelona for next weekend"

### E*TRADE
If connected, check your portfolio, get stock quotes, view option chains, and analyze positions. Connect via the E*TRADE status indicator in the top bar.

### Reading a Book
Turn on **Books** in the Plugins panel, type the path of a book into **Add a book** and press Enter. A book can be a folder of text or Markdown files, a single file, or a PDF. The AI reads through it in the background and writes a short summary of each section; the card shows how far it is. You can start asking questions right away.

While a book is open, the AI looks in the book first, answers from it, and tells you which section the answer comes from. If the book does not cover your question, it says so before using anything else. Tick **Book only** if you want answers from the book and nothing else.

- One book is open at a time. Pick another in **Open book** on the card, or just ask: "open SICP", "close the book", "what books do I have?"
- A PDF is added in two steps, and the card tells you which one is running: first it is converted to text, then indexed. A scanned PDF (pictures of pages) cannot be read until it has been through OCR
- Your files are never changed. Removing a book ("remove the book SICP") deletes only the AI's summaries
- The AI finds passages by their words, so ask with the terms the book uses

Full guide: [BOOKS.md](BOOKS.md).

### Obsidian Notes
Turn on **Obsidian Export** in the Plugins panel and a small vault icon appears on each chat in the sidebar. Click it to save that chat as a note in your Obsidian vault, under a `Lumispec` folder sorted by session colour. The note keeps the whole exchange, with tool calls and (optionally) the AI's reasoning folded away, charts saved as files next to it, and properties you can search in Obsidian.

Saving is manual: nothing is written until you click, and the note never changes on its own. Saving the same chat again replaces the note with the chat as it is now, so keep your own remarks in a separate note that links to the saved one. Unpinning or deleting a chat does not remove its note. If Obsidian is not installed, the card tells you; set `OBSIDIAN_VAULT` in `.env` to save into any folder anyway.

### Logs
The app maintains detailed logs of all tool interactions in `./logs/` folder with daily files (e.g., `tools_2026-03-26.log`). These logs include:
- Web searches and fetched content
- Code execution and shell commands
- File read/write operations
- E*TRADE queries and hotel bookings
- Errors and failures

Ask about logs for details like "What web searches did I run today?" or "Show me all file edits from yesterday."

## Prompt Variables

Use special variables in prompts and sessions that get filled in automatically or prompt you for input:

**Auto-filled (no prompt):**
- `{$date}` — today's date
- `{$time}` — current time
- `{$day}` — day of the week
- `{$month}` — month name
- `{$year}` — current year
- `{$location}` — your configured location

**User-prompted (a dialog asks you to fill in):**
- `{$City}` — asks for text input
- `{$CheckIn:date}` — shows a date picker
- `{$Stay:daterange}` — shows a date range picker
- `{$Month:month}` — shows a month picker

Example prompt: "Weather in {$City} from {$CheckIn:date} to {$CheckOut:date}"

## Command Approval

When the AI wants to run a shell command, Python script, or edit source code (with Autorun off), you'll see a preview of what it wants to execute. For code edits, the preview shows a color-coded diff. Press **Enter** or click **Approve** to allow it, or click **Deny** to block it.

## Keyboard Shortcuts

| Key | Action |
|---|---|
| Enter | Send message / Approve command |
| Shift+Enter | New line in message |
| Escape | Close popup dialogs |

## Tips

- The AI remembers your conversation context — refer back to earlier messages
- Long responses show a live timer so you know it's working
- If the AI seems stuck, check if Autorun is off — it might be waiting for command approval
- Save visualizations you like as templates — reuse them with fresh data anytime
- Use session prompts to set up specialized assistants (weather, coding, trading, support)
- Set up `SOURCE_DIR` and `SOURCE_TEST` in `.env` to use the AI as a coding assistant on any project
- Pin important conversations (📌) to keep them across server restarts
- Doubt an answer? Use **Troubleshoot** on it instead of asking again — the AI re-reads what its tools actually returned
