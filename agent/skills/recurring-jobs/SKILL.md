---
name: recurring-jobs
description: Set up, list, change, or cancel jobs that repeat on a calendar schedule with no end ("every day at 8 send me X", "every Friday ask the team for Y", "stop doing that daily thing"). Use whenever the user wants something done automatically at fixed times, not once and not until some goal is reached.
---

# Recurring jobs

These are user-owned cron jobs (`create-recurring-reminder` /
`list-recurring-reminders` / `update-recurring-reminder` /
`delete-recurring-reminder`). They run the same way as the built-in
cron-skills: on schedule, your instructions become a full autonomous agent
turn with all your normal tools — not a plain text ping. Use this for
anything that should *do* something repeatedly, not just remind the user of
something once.

If the user wants a single one-off nudge at a specific moment instead
("przypomnij mi jutro o 10 o spotkaniu") → that's `set-reminder`
/ `list-reminders` / `cancel-reminder`, not this.

A recurring job never ends on its own. All its runs continue in one thread
in the owner's DM, so a run sees what earlier runs did (older history is
summarized), and replies to DMs it sent show up in its later runs.
Something that should stop once a goal is reached ("check every day until
the client answers") is a long-running task (`create-task`), not this. Both
together are common: a job that every Friday asks a channel for something
and starts a task to collect the answers.

A job runs at most four times a day. When something has to happen at a
different time for each person ("ask each person right before their limit
resets"), run the job once a day and have that run call
`schedule-followup-check` with `working_hours: true` for each person due
before the next run: the follow-up fires in the job's thread at that time,
moved to 8:00 when it falls at night, and sends that one person a DM. Never
run a job every hour to check whether it is time yet.

## Choosing the right scheduling tool

- One-off personal reminder ("przypomnij mi jutro o 10") → `set-reminder`.
- One-off timed follow-up inside a job or thread (including per-person `working_hours: true` DMs) → `schedule-followup-check`.
- Repeating on a calendar schedule with no end → `propose-job` with `kind: "recurring"` in live chat (`create-recurring-reminder` only from background runs).
- Multi-step goal that stops when done → `propose-job` with `kind: "task"` in live chat (`create-task` only from background runs).

## Setting one up

In a live Slack conversation, do **not** call `create-recurring-reminder` directly. First align on what is unclear (goal, success criterion, schedule, who may be contacted, the cost limit per run in dollars, `max_cost_usd`, default $1), then call `propose-job` with `kind: "recurring"` to post the interactive card (editable fields, `Stwórz` / `Anuluj`). If the user asks for changes in chat, call `update-job-proposal` with `action: "update"`; if they explicitly confirm in chat, call `action: "confirm"`. In a channel only that person sees the card, so never repeat its contents in the thread; the confirmation after creation is posted for everyone by itself.

- `name` — short unique slug (e.g. `morning_brief`, `monday_report`).
- `cron` — standard 5-field cron (`minute hour day-of-month month
  day-of-week`). "codziennie o 8" → `0 8 * * *`. "w poniedziałki o 9" →
  `0 9 * * 1`. Resolve relative/vague timing against `[Current Context]`
  before writing the expression.
- `instructions` — procedural rules for each run; see "Writing the instructions" below.
- `initial_records` — optional starting rows seeded into `recurring_job_records` when the user clicks `Stwórz`.
- `timezone` — omit unless the user names one; defaults to Europe/Warsaw.

## Operational memory (state & history)

Recurring jobs have dedicated structured memory — **never** keep per-person or per-item state in `instructions` or in Zettelkasten notes (`create-note`):

- **Core state (`upsert-job-record`):** current state of each person or entity the job tracks (reset times, status, last reported values). It is injected automatically as `[Job state records]` on every run and in the job's thread.
- **Episodic log (`log-job-event` / `list-job-events`):** append-only history of actions (`asked`, `replied`, `no_reply`, `skipped_leave`, `reported_usage`). Log each action right after it happens and query `list-job-events` for exact counts, dates, or averages instead of guessing.
- **Procedural instructions (`instructions`):** rules only, never a hardcoded snapshot table.

## Writing the instructions

Each run gets these instructions in the job's thread in the owner's DM,
weeks after this conversation. Write them so that run can act without
guessing:

- **Self-contained.** Who asked and why, channel IDs, people with their
  Slack IDs and what applies to each of them. Freeze only what the user
  decided; anything that can change (who is on the team, who picked what)
  should be looked up at run time with search-notes or list-team-members,
  and say so.
- **Steps with the tools named**, in order. Your reply in that run only
  reaches the owner's DM, so say where results go: `post-slack-message` for
  a channel, `send-dm` for one person, or the owner's DM. Say what the owner
  should get, e.g. one line with a link to the post.
- **Follow-up over days is a task.** When the run asks people for something
  and has to chase answers, post first, then `create-task` with the
  `channel` and `thread_ts` of that post, a success criterion, the first
  check, and a deadline after which it posts the summary there and closes.
  Never `schedule-followup-check` or `set-reminder` for this: they fire in
  the owner's DM, not in the thread.
- **One run, one task.** If each run starts a task, first check
  `list-tasks` and close the previous run's task if it is still open, so
  they don't pile up.
- **Nothing private.** The instructions are shown in the admin panel and
  the run may post publicly, so leave out pay, health, personal remarks and
  anything said privately that the task doesn't need.

When it posts in channels or messages other people, make the proposal say
what it will send, where, and how it follows up, so the user can correct it
on the card.

## Listing / checking

User asks what's scheduled, or you need a reminder's ID before
updating/deleting it → call `list-recurring-reminders`.

## Changing one

User wants a different time, different instructions, or to pause/resume it
→ call `update-recurring-reminder` with the `id` from `list-recurring-reminders`
and only the fields that changed (`cron`, `instructions`, `timezone`,
`enabled`). Changing `cron` cancels and reschedules pending runs
automatically — don't delete and recreate.

## Cancelling

User wants it stopped for good → call `delete-recurring-reminder` with the
`id`. This cancels all pending scheduled runs too. If they just want it
paused temporarily, prefer `update-recurring-reminder` with `enabled:
false` instead of deleting.
