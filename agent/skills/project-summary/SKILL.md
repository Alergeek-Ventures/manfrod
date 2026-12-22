---
name: project-summary
description: 'On-demand summary of what''s happened in this project/channel — status, decisions, milestones from notes. Use when asked for the project''s status, "what''s new", "what happened today/this week", or a summary for a specific date/range. Time-aware: bucket by recency (today vs last 2 days vs last week vs older) unless the user names a specific period.'
---

# Project summary

## 0. Work out which project

- **User names a project** ("stan projektu Acme", "co nowego u 10bps") →
  pass that name/slug as `list-recent-notes`'s `project` parameter directly.
  If you're not sure it'll match (ambiguous name, unsure spelling), call
  `list-projects` first to confirm the exact name/slug, then use it.
- **No project named** → say nothing and pass no `project` param at all.
  `list-recent-notes` then defaults to whatever project the *current
  channel* is mapped to (if any) — this covers the common case of asking
  "what's the state of the project" from inside that project's own channel.
  If the channel isn't mapped to a project either, results fall back to
  your normal access-scoped notes (unfiltered by project).
- If `list-recent-notes` comes back saying it doesn't recognize the named
  project, call `list-projects` and retry with the closest match, or ask
  the user to clarify if nothing's close.

## 1. Work out the time scope from the request

- **A specific date or range is named** ("co było 15 lipca", "między 10 a 20
  czerwca") → use exactly that as `since`/`until`.
- **"Today" / "dzisiaj"** → `since = until =` today's date, from `Now` in
  your current-context system prompt.
- **"Yesterday" / "wczoraj"** → `since = until =` yesterday.
- **No time cue at all** ("jaki jest stan projektu", "co słychać", "podsumuj
  projekt", "co nowego") → no fixed range. Pull a wider window (see step 2)
  and present it tiered by recency (step 3). This is the default case.

Compute date boundaries yourself from `Now` (e.g. today − 1 day, today − 7
days) — don't ask the user to do date math.

## 2. Pull the notes

Call `list-recent-notes` — it lists notes in chronological order (has a real
`inserted_at` date per note), unlike `search-notes` which ranks by semantic
relevance and is the wrong tool here.

- Specific range or "today"/"yesterday" → pass that `since`/`until` directly,
  default `limit` is fine.
- No time cue → call with no `since`/`until` and a larger `limit` (e.g. 200)
  to get a broad recent window in one call, newest first.
- If the user asks about the project's origin/history/"what was the very
  first thing" → call again with `order: "asc"` (and no `since`) to get the
  oldest notes directly, rather than guessing from the tail of a
  newest-first list.

If nothing comes back, say so plainly ("nic nie znalazłem na dziś" /
"brak notatek w tym okresie") — don't pad it out or imply you searched
harder than you did.

If `linear-list-issues` (or the other `linear_*` tools) are available in
this conversation, the project has a connected Linear team — pull recent/open
issues too and fold them into the summary alongside the notes (e.g. under
their own short "Linear" line or merged into the relevant time tier). If
those tools aren't offered, the project has no Linear connection — don't
mention Linear at all, just summarize from notes as usual. A project uses
either Linear or Kaneo: do the same with `kaneo-list-tasks` when that is the
one offered, under a "Kaneo" line.

If `read-slack-canvas` is available in this conversation, also check the
project's channel for a pinned canvas: call it with the channel (use
`list-slack-canvases` first if you need to resolve the channel/id). Canvases
often hold the standing project overview (goals, decisions, links) that notes
don't repeat day to day — fold anything relevant in as background context
alongside the notes, rather than as its own dated tier. If the channel has no
pinned canvas ("Ten kanał nie ma przypiętego canvasu"), say nothing about it
and just proceed with notes as usual. If the tool isn't offered, skip this
step entirely.

## 3. Structure the answer

**Specific date/range or "today"/"yesterday" requested:** one section,
just that window's notes, most recent first. No other tiers.

**No time cue (general "what's the state of things" question):** bucket the
pulled notes into tiers by each note's date vs. `Now`, most detail on the
newest tier, tapering off:

1. **Dzisiaj / Dziś** — today's notes, in full.
2. **Ostatnie 2 dni** — the rest of the last 2 days, in full.
3. **Ostatni tydzień** — 3–7 days ago, can be a bit more condensed (group
   related items).
4. **Wcześniej** — older than a week, summarize briefly (one line per theme,
   not per note) — this tier is about giving orientation, not a full log.

Skip a tier entirely if it's empty rather than saying "nothing here". If the
oldest tier's notes look cut off by the `limit` you passed (result count ==
limit), say there may be older history not shown rather than implying that's
everything.

Keep the whole reply proportionate to what was actually found — a quiet
project gets a short answer, don't manufacture structure over one or two
notes.

## Notes on scope

- `list-recent-notes` reads the same access-scoped notes as `search-notes`/
  `get-note` — it's just ordered by time instead of relevance, plus the
  optional project scoping from step 0. If the user then asks to drill into
  one item, use `get-note` with its id.
- `search-notes` doesn't take a `project` parameter — it's relevance-based
  and access-scoped only. If a topic question needs project scoping too,
  say what you found and let the user narrow it down rather than guessing.
- If the question is about a specific topic within the project rather than
  general activity ("co się dzieje z fakturami"), prefer `search-notes` for
  that (it's about relevance, not time) — `project-summary` applies when the
  ask is about *when things happened*, not *what's true about X*.
