# Decisions

Why things are the way they are. Add to the end; do not rewrite history.

## Claude is reached with a Console API key, not a subscription (2026-12-20)

Anthropic's terms allow a Claude subscription (OAuth token) only for the subscriber's own use of
Claude Code and the Claude apps. An app that sends other people's messages must use an API key
(code.claude.com/docs/en/legal-and-compliance). So the site uses the Anthropic SDK with a key
from the Console, saved encrypted in the settings table (ANTHROPIC_API_KEY), billed to that
Console account's credits.

## Cost is an estimate, shown to superusers only

Each reply stores the token counts Anthropic reports and a cost worked out from the prices on
Administration, Models at that moment. The Console invoice is the exact figure. Users never see
cost or token counts, on any page or in any response.

## Spending limits

A chat stops answering when its cost reaches its limit (CHAT_LIMIT_USD, 20 by default, or the
chat's own limit set by a superuser). The superusers (or ADMIN_NOTIFY_EMAILS) are emailed once
per chat. The check runs before a reply starts, so a chat can pass its limit by one reply.
MONTHLY_CAP_USD is an optional stop for the whole site.

## Project files: whole when they fit, search when they do not

A project's text (text and code files, PDF text from pdftotext) is sent whole in the system
prompt with a cache breakpoint, so follow up questions read it at the cached price. When it is
larger than CONTEXT_BUDGET_TOKENS, each question instead gets the best matching passages from
PostgreSQL full text search over file_chunks. Pictures and scanned PDFs (no text layer, up to
20 MB and 100 pages) go to Claude as they are, with the first message.

## No server side model fallback

The model picker lets a chat use any shown model, and the cost estimate depends on knowing which
model answered, so the API's fallback option is not used. A refused reply is shown as such.

## Thinking is left at the model's default

The request does not set `thinking` or effort. Current models think adaptively on their own.

## Sharing by exact email

To share a chat or project the owner types the member's full email. There is no search and no
list of members, so customers cannot discover each other.

## Invite and reset links are shown to the superuser

The link is emailed and also shown once on the user's page with a Copy button, so it can be sent
by text. It is single use, stored only as a hash, and opening it asks for a click before it is
used, so a mail scanner that fetches links does not use it up.

## Progress is shown while Claude works (2026-12-20)

Jeff asked for feedback during the wait, as verbose as possible. The reply stream now carries
`status` events (what the server did: files read, passages found, model asked) and `thinking`
events, and the chat page lists them in a box with a running timer. To have something to show,
requests set `thinking: { type: "adaptive", display: "summarized" }`: still adaptive (the model
decides how much to think), only made visible. This replaces "Thinking is left at the model's
default" above for models that accept it (services/claude.js `showsThinking`). The notes are not
stored: after a reload only the answer remains.

## Web pages Claude writes open in a sandboxed side panel (2026-12-20)

An html or svg code block in a reply gets a Preview button, and a new reply that holds one opens
the panel by itself. The page runs in an iframe with `sandbox="allow-scripts allow-forms
allow-popups allow-popups-to-escape-sandbox"` and no `allow-same-origin`, so it has an origin of
its own and cannot read this site, its cookies or the person's session. For the same reason there
is no "open in a new tab" (a blob page opened that way would run as this site); Download saves
the file instead. Never add `allow-same-origin` to that frame.

## Large scanned PDFs are read with OCR in the background (2026-12-20)

A PDF with no text layer that is too large to send to Claude as pictures (over 20 MB or 100
pages) used to be refused. In a project it is now accepted with status `reading` and read page by
page by services/ocr.js: pdftoppm draws a page at 200 dpi, tesseract (English) reads it, and the
text is stored like any PDF's text, with page breaks, so search mode and page references work.
One file at a time, two pages at once, at low priority. Each page's text is kept on disk until
the file is done, so a deploy or reboot carries on where it stopped. Small scans still go to
Claude as pictures, which reads drawings and tables better than OCR text. Chat attachments are
not read this way: a large scan belongs in a project.

## Project memory (2026-12-20)

Jeff asked for a project to keep a memory of problems fixed (problem, cause, solution). Each
project has one Markdown text (`projects.memory`) that every chat in the project is given, after
the files so a new entry does not undo the files' cache. Claude cannot write it. It has one tool,
`draft_memory_entry`, and is told to call it once, only after the person confirms the fix worked
("yes that got it"), and not to ask or repeat. The draft shows under the reply with Save and Not
now; Save appends the entry with the date (SITE_TIMEZONE) and the saver's name. Jeff's rules:
anybody who can use the project can save, read and edit the memory, and mistakes are fixed by
editing the text directly on the project's Memory tab. The tool call is never answered with a
tool result: replies are stored as text, and a "[Site note: ...]" line under an earlier reply
tells Claude what became of its draft. Chats outside a project have no memory and no tool.

## The site brings itself back (2026-12-26)

An automatic Ubuntu update on December 25 restarted the services and the site stayed down for a
day. pm2 had been started by a deploy through the MCP server, so it belonged to that service and
stopped with it, and nothing started it again. Now deploy/install.sh writes the pm2-collab service
itself, and pm2 is only ever started through it (`systemctl start pm2-collab`). The service uses
`Restart=always` because pm2 exits cleanly when it is told to stop, which `on-failure` ignores. It
starts the app from ecosystem.config.js, not from `pm2 save`, so an app stopped with pm2 comes back
when the service restarts; to keep the site down use `systemctl stop pm2-collab`. app.js retries
its boot until PostgreSQL answers, and makes the session store only then, because that store fails
for good if the database is down when it is made; nginx is restarted if it crashes. PostgreSQL's own service
is left as Ubuntu ships it, which leaves automatic restart off on purpose.

## Claude can open links in a chat (2026-12-29)

Jeff asked whether chats could open links and said yes to adding it. Requests carry Anthropic's web
fetch tool, which opens public pages and PDFs on Anthropic's side; this server never fetches the
address. WEB_FETCH switches it off. There is no web search.
- Version `web_fetch_20250910` on purpose: it works on every model. Later versions filter pages by
  running code first, which makes the steps and cost of a reply harder to predict.
- `url_sources` leaves out links found inside fetched pages. The risk with this tool is a page that
  tricks Claude into opening an address that gives away chat or project content, and this way
  only links from people's messages and attachments can be opened. Do not loosen it lightly.
- WEB_FETCH_MAX_TOKENS does not limit PDFs: the API applies it to text only. WEB_FETCH_MAX_USES and
  the chat's spending limit are what hold a big PDF's cost.
- The API counts WEB_FETCH_MAX_USES per request. A reply Anthropic pauses is carried on in up to 3
  more requests (services/claude.js `continuation`), so a rare long reply could open more. The tool
  is not changed between them because that would invalidate Claude's earlier thinking.
- Only the answer's text is stored, as before. A follow up question opens the link again.

## New Claude models are looked for every day (2026-12-29)

Jeff asked for the model sync to run daily. deploy/install.sh writes /etc/cron.d/claude-collab, which
runs scripts/sync-models.js as the app user at 6 AM server time. It is the same sync as the Check for
new models button: a new model is added hidden and without prices, so nobody can use it before a
superuser prices it. The superusers (or ADMIN_NOTIFY_EMAILS) get one email naming the new models, and
none on a day without any. A failed run is not emailed: it is in the system log
(`journalctl -t claude-collab-models`) and the event log, and the next day tries again. The MCP
`deploy` tool does not write the cron file; only deploy/install.sh does.

## Missing model prices are filled in from Anthropic's price page (2026-12-30)

Jeff asked for prices to fill in when he checks for new models. The Models API has no prices, so
services/modelPrices.js reads the table on platform.claude.com/docs/en/about-claude/pricing.md and
matches it by the API's display name. This changes "without prices" in the entry above.
- Only a model whose four prices are all 0 is filled, new or already in the table. A price that is
  there, typed or filled earlier, is never changed, so a later price change is not picked up.
- A model stays hidden until a superuser ticks Shown.
- When the page cannot be read, or a model has no single clear price (Haiku 5.5 has two, by prompt
  length), the prices stay 0 and the page says which ones to type. Never guess: costs and spending
  limits depend on them.

## Haiku 5.5 costs more on long prompts (2026-12-30)

Anthropic charges 5 times every Haiku 5.5 price for a request whose prompt, cached parts included, is
over 100,000 tokens. The Models page keeps the lower prices, and `LONG_PROMPT` in services/claude.js
applies the 5 times. A reply that took several requests is priced one request at a time. If Anthropic
changes the threshold or the ratio, change it there.
