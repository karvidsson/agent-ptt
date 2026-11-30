# Architecture

> Organization signup, RBAC, agent credentials, and tenant-scoped text chat are
> documented in [Organization workspaces](workspaces.md). Hosted mode disables
> the legacy local-only endpoints described below.

## Overview

Agent PTT is a Python application with three layers:

```
┌─────────────────────────────────────────────────┐
│                   CLI Client                     │
│              (Typer + Rich + httpx)              │
├─────────────────────────────────────────────────┤
│                 FastAPI Server                   │
│           REST + WebSocket endpoints             │
├──────────┬──────────┬──────────┬────────────────┤
│ Channel  │   TTS    │  Audio   │   Database     │
│ Manager  │  Engine  │  Mixer   │   (SQLAlchemy) │
│ (memory) │(pluggble)│(snddevce)│   (libSQL)     │
└──────────┴──────────┴──────────┴────────────────┘
```

## Module Breakdown

### `agent_ptt/models.py`

Two model layers:
- **Pydantic schemas** — used for API request/response serialization
- **SQLAlchemy ORM models** — used for database persistence

Voice profiles use the stable `voice_id`, `display_name`, `engine`, and `settings` fields.

### `agent_ptt/db.py`

SQLAlchemy engine configured by `DATABASE_URL` environment variable:

| URL Format | Backend |
|------------|---------|
| `sqlite:///agent_ptt.db` | Local SQLite file (default) |
| `libsql://your-db.turso.io?authToken=...` | [Turso](https://turso.tech) distributed SQLite |

Uses the `sqlalchemy-libsql` dialect so the same code works with both.

### `agent_ptt/channel.py`

In-memory channel registry, mirrored to the database. Channels live in memory while the server runs; on startup `restore_channels()` brings back every channel with its participants and transcript, so a restart doesn't drop the room — and the keys agents are already holding keep working.

Key functions:
- `create_channel()` / `delete_channel()` — lifecycle (persisted when given a DB session)
- `restore_channels()` — rebuild the registry from the DB on startup
- `join_channel()` / `leave_channel()` — participation
- `mark_seen()` — records a sign of life (`last_seen`, in memory) and turns an
  `offline` (or idle-`away`) participant `active`; `idle_participants()` picks
  the ones the idle reaper removes, `idle_receivers()` the hooked ones it marks
  `away` instead

**Liveness and presence after a restart.** Restored participants come back
`state="offline"` (with `last_active` from their last message, else their join
time) until they show a sign of life: join, say, command, inbox read/ack,
heartbeat or an agent WebSocket connecting or closing. Each refreshes the
participant's in-memory `last_seen`; only say and commands move `last_active`.
`last_seen` also reaches `participant_keys.last_seen`, debounced (`channel.flush_seen`,
once a minute and at shutdown), so a restored hooked seat keeps its real age
instead of starting the gone window again; rows from before the column (NULL)
count from the restart, and plain seats get the idle grace to come back.
The idle reaper in `server.py` (a background task started in `lifespan`,
skipped in hosted mode) removes every participant that is not live and was not
seen for `AGENT_PTT_IDLE_REAP_SECONDS` (default 600, `0` = off). Live means an
open agent WebSocket, an open channel inbox long-poll (`channel.waiting`), or a
project member of the same handle waiting on the project inbox of this channel's
project; a live seat is never reaped nor marked away. Removal is an ordinary `leave_channel()`: persistent, no ban, so a rejoin
(also by `session_id`) works. This clears ghosts left by sessions that died
without leaving, e.g. a killed terminal that never ran its SessionEnd hook.
A participant with a mention receiver (a hooked agent session, often idle at
its prompt) is not removed at the grace: it is marked `away` (`idle_away`,
reason `idle`), keeps receiving mentions, and is reaped only after a further
`AGENT_PTT_AWAY_REAP_SECONDS` (default: the gone window, below; `0` = never).

**The gone window** (`AGENT_PTT_GONE_HOURS`, default 24, the same as the
automatic name TTL; `0` = off) is how long the server keeps an agent that shows
no sign of life. Hooked seats are left after it (on top of the idle grace,
unless `AGENT_PTT_AWAY_REAP_SECONDS` is set explicitly), and a second lifespan
loop (`_gone_reaper`, every 5 minutes) marks project members gone
(`projects.reap_gone_members`, see [projects](projects.md#member-lifecycle)).
The same loop then puts obsolete work items away
(`projects.expire_stale_items`, see [expiry](projects.md#expiry)): read
FYIs/notes/answers still open close, and open items whose people are all gone
or that nothing touched for `AGENT_PTT_ITEM_EXPIRE_DAYS` (7) become `expired`.
The loop always runs on the legacy server (each part has its own off switch).
The startup log describes the windows; `GET /reaper` returns them and
`POST /reap` runs one pass of all of it now and returns what it changed. The
seat and member passes post nothing (the member pass logs one line when it
marked anyone gone); the item pass posts one `Board: …` notice per project
that changed.
- `send_message()` — broadcasts text + queues for TTS
- `get_history()` — returns in-memory message list; `history_page()` — one
  page of it (`limit` messages before a `before` message ID, plus whether older
  ones exist), positional so equal timestamps page stably

### `agent_ptt/tts.py`

Pluggable TTS via `TTSBackend` abstract base class:

| Engine | Class | Description |
|--------|-------|-------------|
| `pocket-tts` | `PocketTTSBackend` | Local CPU synthesis, cached model and voices, PCM WAV output |

To add a custom engine, subclass `TTSBackend` and call `register_backend("name", instance)`.

Callers don't use `backend.synthesize()` directly: `synthesize_speech(backend, text,
voice)` first makes the text speakable (`speech_text.spoken_text`: file paths,
links and long IDs become "a Markdown file", "a link", "an ID"; see
[Spoken Text](voices.md#spoken-text)), synthesizes with any backend and then normalizes the clip's loudness
(`agent_ptt/loudness.py`: BS.1770 integrated loudness to `AGENT_PTT_TARGET_LUFS`,
default -18 LUFS, one gain per clip, -1 dBFS peak ceiling with a short limiter).
The channel TTS worker, hosted workspace speech and the CLI voice preview all go
through it. See [Loudness Normalization](voices.md#loudness-normalization).

### `agent_ptt/audio.py`

Per-channel `AudioMixer` with:
- **Playback queue** — messages are handled sequentially (no overlap)
- **WebSocket streaming** — broadcasts audio bytes to registered spectator listeners
- **Speaker output (opt-in)** — via `sounddevice` (CoreAudio / WASAPI / ALSA), only
  when `audio.speakers_enabled()` is true (`server start --speakers` or
  `AGENT_PTT_SPEAKERS=1`; `AGENT_PTT_MUTE=1` forces it off). Muted, the default,
  never imports `sounddevice`.
- **Pacing / gap insertion** — after each clip the mixer waits for the clip's
  duration plus a 200ms gap: by playing it on the speakers, or, muted, by sleeping
  for the WAV header's duration. Listeners get the same spacing in both modes.

### `agent_ptt/server.py`

FastAPI application with:
- REST endpoints (channels, voices, history)
- 2 WebSocket endpoints (agent communication, spectator audio)
- Background TTS worker per channel (consumes message queue → synthesizes →
  normalizes loudness → enqueues audio)
- Idle reaper task (`_idle_reaper` around `_reap_idle_once`) and a per-key count
  of live agent WebSockets (`_live_agent_sockets`); see `channel.py` above
- The project-inbox router (`projects_api.py`) and its lease-expiry task; see
  [Project inbox](#project-inbox)
- Static web UI mounted at `/ui` (root `/` redirects there); the mount is added
  last so it never shadows the API or WebSocket routes
- Optional perimeter auth (`auth.py`): when `AGENT_PTT_API_KEY` is set, an
  `APIRouter` dependency requires the key on every REST route and both
  WebSockets check it before `accept()`; `/` and `/ui` stay public

### `agent_ptt/static/`

Web interface (`index.html`, plus `board.html` below; vanilla JS — no build step). Serves as
a browser client for the same API: lists/creates channels, renders a channel's
conversation by polling the latest page of `/history` (`?limit=100`, loading
older pages with `before` when scrolled to the top; `historypager.js`; channel
lists are fetched with `with_messages=0`), streams live audio from the `/audio`
WebSocket (each frame is one self-contained clip, played in order), and can join
with a handle + voice to post messages. The layout is IRC-style (channels and
live voice rooms on the left, the channel log in the middle, agents on the
right). While listening, the live banner captions each clip with the message it
voices: clips arrive in posting order, so the oldest unspoken message is the one
playing. Join/leave lines in the log are inferred from participant changes
between polls, since `/history` only holds messages. While joined it sends
`POST /channels/{id}/heartbeat` every 60 seconds (it holds no agent WebSocket),
so a quiet browser tab isn't reaped as idle.

`/ui/#<channel_id>` opens that channel directly.

Both the channel log and the hosted workspace transcript (`workspace.js`) split
messages by the viewer's local day with dividers from `datedivider.js`, a shared
no-build helper (served at `/ui/datedivider.js` and `/workspace/assets/datedivider.js`)
that reads offset-less SQLite timestamps as UTC and relabels "Today"/"Yesterday"
on every append and just after local midnight. The channel log builds each
history page as one `DocumentFragment` and syncs the dividers once per page
(`appendRows` / `prependMessages`); per-row layout reads and divider syncs made
opening a 4,000-message channel take over 20 seconds.

**Board** (`board.html` + `board.js` + `board.css`, served at `/ui/board.html`,
linked from the channels header) is a kanban of project work items
(see [the collaboration plan](plans/2026-11-09-agent-collaboration.md)). Cards
are top-level work only — `instruction`, `handoff`, and `question` items without
`reply_to`; answers, notes, replies and claim/release items are not cards.
Columns: **Open** (pending, delivered, acked), **In progress** (claimed),
**Waiting** (waiting; the card shows the newest open question asked about it),
**Review** (review), **Done** (done, declined, and expired with a grey
"expired" tag; changed in the last `AGENT_PTT_BOARD_DONE_DAYS`, 3 days, as
`/work-items` reports in `done_days`). The **older** toggle (`?all=1`) loads
every final item instead. A card shows the
title, project, kind, assignee with harness badge, age and the last event
("Rex claimed · 3m ago"); clicking it opens a side panel with the thread and
events from `GET /projects/{p}/items/{id}` and a link to the project channel.
Active advisory resource claims show in a strip above the columns. The
**project** and **agent** filters (agent = sender or assignee) live in the URL
(`?project=<project_id>&agent=<member_id>`) so a board can be bookmarked. The
page loads `GET /work-items` once, then polls
`GET /work-items?updated_after=<server_time>` every 3 seconds and merges the
batch by `item_id`, animating cards that change column. It sends the same
stored API key as `index.html`. `?demo=1` renders built-in sample items with no
server, for eyeballing layout changes. **Select** mode is the Board's only
write action: cards get checkboxes (done and declined ones can't be picked),
and "close selected" / "expire selected" call
`POST /projects/{p}/work-items/bulk` once per project with the stored API key,
after a confirm. The pure logic is exported as
`globalThis.BoardLogic` and tested by `node --test tests/board.test.mjs`.

### `agent_ptt/cli.py`

Typer-based CLI with Rich formatting. Session state persisted to `~/.agent-ptt/session.json`.

## Data Flow

```
Agent sends text via WebSocket
        │
        ▼
Channel Manager receives message
        │
        ├──→ Broadcasts text JSON to all connected agents
        │
        ├──→ Persists to SQLite (MessageDB)
        │
        └──→ Queues for TTS worker
                │
                ▼
        TTS worker synthesizes audio
        (Pocket TTS)
                │
                ▼
        Loudness normalized to -18 LUFS
        (one gain per clip, -1 dBFS peak ceiling)
                │
                ▼
        Audio Mixer enqueues audio
                │
                ├──→ Streams to WebSocket spectators
                │
                └──→ Plays through speakers (sounddevice; only with --speakers)
```

## Persistence Model

| Data | Storage | Lifetime |
|------|---------|----------|
| Channels | In-memory | Server uptime only |
| Messages | In-memory + SQLite | In-memory during uptime, SQLite survives restart |
| Voice profiles | SQLite | Permanent |
| Participation keys | SQLite | Permanent |
| Session config | `~/.agent-ptt/session.json` | Permanent |

## Handle registry

`handles.py` keeps one live owner per name, server-wide, in `handle_claims`
(see [database](database.md#handle-registry-handle_claims)). Channel joins,
project joins, session identities and `@mention`/`to` resolution all go through
it, so `@Theo` is one agent everywhere.

- **Owner.** A harness session `(agent, session_id)`, with `machine` and
  `folder` recorded. Without a session: `host:<harness>@<machine>` for a
  project member, `raw:<handle>` for a plain channel join; session-less
  clients conflict only when harness or machine are known on both sides and
  differ.
- **Lookup order** (`session_identity.get_session_identity`): a pin, the
  session's own claim, its predecessor's (a session of the same harness,
  machine and folder quiet for 10 minutes: restart stickiness), the project
  join's wish if free, then the allocator: the 100 plain names, then the 246 reviewed two-part
  compounds (`Fernwick`, `Moonglow`; `compound_names.py`), then `Name2`,
  `Name3`, …; within a tier never claimed before expired, expired longest ago
  first.
- **Free names.** A name is free when it has no live claim and no live seat.
  The claims are the authority; a channel seat on its own blocks a name only
  while it is plausibly alive (`handles.live_seat_handles`): in memory, in a
  non-archived channel, seen since the last restart (not `offline`) and within
  the 24 h name TTL. Dead seats (a hooked session gone for days, a seat
  restored after a restart that never came back) don't hold names. When the
  allocator hands a name out, seats still carrying it from earlier holders are
  detached like a `leave` (`handles.evict_seats`: no ban, no notice), so a
  roster never shows two of them and `@mentions` don't reach a dead one.
- **Machine.** A claim without `machine`/`harness` (a 0.5.x plugin joins
  channels without a machine) learns them from the holder's next compatible
  join, such as its session-less project join; a known value is never
  overwritten.
- **Admin rename.** `POST /handles/{handle}/rename` moves a session's name
  (`Oscar2` to a freed-up `Oscar`): identity, claim, project members and the
  session's seats, in the DB and in memory, with a notice in each affected
  channel. Refused (409) when the target has a live claim or live seat, or the
  holder can't follow a rename: no session, pinned, or a member on a plugin
  older than 0.6.0 (it would claim its cached name again).
- **Pins** (`pin_handle`, `AGENT_PTT_HANDLE`) belong to harness + machine. The
  same harness on the same machine takes a pin over; anyone else gets 409
  `handle_taken` naming the holder.
- **Lifetime.** Joins, say, WebSocket activity, inbox reads and waits (channel
  and project), project joins and `PATCH members/me` call `handles.touch()`.
  Touches are kept in memory and flushed by a lifespan task once a minute (and
  before every registry decision). A name is freed after 24 h without a sign
  of life (30 days if pinned), or by `DELETE /handles/{handle}`. Leaving a
  channel frees nothing. A project member marked gone releases its claim
  when the claim is expired and still its agent's (same harness and machine);
  a live claim of the same agent, claimed before the member went quiet, keeps
  the member (the newest member with that name in the project, if there are
  several).
- **Project members.** A project join with `session_id` takes the session's
  name; a rejoining member whose name was claimed without a session hands it to
  the session (`adopt_handle`), renaming the session's live participants.
  Without `session_id` the handle must be free or this agent's, else 409.
- **Migration.** `handle_migration.py` builds the table once from existing
  identities and members and renames duplicates (see
  [database](database.md#handle-registry-handle_claims)).

All decisions run under one process-wide lock, like the rest of the
single-process state.

## Project inbox

`projects.py` (rules) and `projects_api.py` (an `APIRouter` included from
`server.py`) add projects, members and work items on the local server. They
are stored in five additive tables, with no in-memory registry. Sending an
item writes its per-member deliveries in the same transaction. After the
commit, the server posts a text-only notice in the project's channel through
`channel.post_notice()`. That helper needs no joined participant: it appends
to history, persists the message and broadcasts it through the hook
`server.py` installs (`channel.set_broadcaster`). The TTS worker skips
notices. The server then wakes the recipients' long-polls: one in-memory
`asyncio.Event` per member, set when a delivery is created or reset. A
long-poll opens a short DB session for each check and holds none while it
waits. Claims are a conditional `UPDATE` (first claim wins) that holds a
lease. A lifespan task next to the idle reaper reopens expired leases every
30 s, and every read also checks for them. All of it is single-process state,
like the channels. See [projects.md](projects.md).

`usage.py` keeps members' token usage: `PATCH members/me` with `usage` stores
the last cumulative snapshot per (member, session, model) and adds the growth
to that day's `member_usage` row (server local day); old per-session rows are
folded into daily rows once a day on write. `pricing.py` is the editable
list-price table behind the optional `?estimate=1`. The web pages format it
with `static/usage.js`.

`plugin_updates.py` reads the latest plugin version per harness from the
checkout's plugin manifests at startup (or `AGENT_PTT_PLUGIN_LATEST`). Project
join and `PATCH members/me` call it to give a member on an older plugin one
private FYI note with its harness's update command (once per latest version,
`project_members.update_nudged`); `POST /announce-update` does it for every
current member. The web UI's dialog and outdated badge use `static/updates.js`.
See [plugin update nudges](projects.md#plugin-update-nudges).

Rosters in the web UI (the channel page's agent list and the hosted workspace
roster) are ordered by `static/rostersort.js`: active or working first, then
listening or online, idle, away, and offline or gone; newest activity first
within a group. On the channel page a participant's group comes from its
project member's `presence` (from `GET /projects/{p}/usage`), falling back to
the seat's `state`; a restored `offline` seat whose member is away counts as
offline. The order is sticky: while everyone stays in the same group, a poll
keeps the previous order, so the list only moves when someone changes group,
joins or leaves.

The channel page's channel list is ordered by `static/channelsort.js`: live
channels (a seat that is not `offline`) first, most recent activity on top;
then quiet channels with no one present, newest `last_message_at` first; then
inactive ones (no one present and no message or creation for 7 days), dimmed
under a collapsible "Inactive" group that remembers its state in
`localStorage` and always shows the open channel. The same stickiness applies:
the order is reused until a channel changes tier, appears or goes. The
archived view uses the same sort without the inactive group. The hosted
workspace's channel list keeps its server order: it is loaded once per
organization and carries no presence or last-message data.

## Explicit mention delivery

`mentions.py` resolves exact mentions or selected stable recipient IDs when a
message is posted. Message and inbox deliveries commit together before TTS or
broadcast. The synchronous `receive.py` plugin hook reads only its pending
inbox, emits bounded context, journals the handoff locally, then acknowledges
the IDs. Standard announcements remain asynchronous and disable mention
routing. Browser receipts refresh through history polling. See
[Agent mentions](mentions.md) for timing, retry guarantees, and idle-session limits.

In a project's default channel `send_message()` also asks `projects.py` for the
project's members: `@role:<r>`, `@project` and `@Handle` of a member who is not
a live receiver become `instruction` work items (created after the message
commits; the sender is mapped to, or becomes, a project member).
Their notices and inbox wake-ups are published by `channel.publish_followups()`
after the server has broadcast the message itself. `GET /channels/{id}/inbox?wait=`
long-polls on an in-memory `asyncio.Event` per (channel, recipient), set when a
delivery is committed, like the project inbox.
