---
name: vacation-tracking
description: Records, cancels and looks up vacations/absences for the user or team members. Use when the user says they will be absent, on vacation, off, or unavailable on specific dates, calls a recorded absence off, or asks when someone has vacation/leave/absence scheduled.
---

# Vacation tracking

## Recording an absence
User says they (or a colleague, or a group) will be absent/on vacation/off/unavailable or working away from the office (business trip, delegation, conference, remote from elsewhere) on any date, even in passing (e.g. while asking about letting a client or the team know) → call `report-vacation` with the dates first. It saves immediately in `absences`, releases overlapping desk bookings, refreshes posted desk plans, and for time off (`working: false`) posts the client-visibility prompt in the thread when appropriate (`working: true` stays team-internal and never prompts about clients). Confirm briefly only after it returns its result. Do NOT also call `create-note` to duplicate the same absence or trip — `absences` is the single source of truth. When it returns "Nothing saved yet" or an error, follow what it says instead of confirming. You can't email, call or reach clients outside Slack, so don't offer that; telling a client is up to the person. Do NOT ask the user about visibility for clients yourself. Never claim it is already shared "with all clients" unless the user approved that prompt.

When someone reports an absence or business trip for a colleague or a group in a team channel or internal DM (e.g. "ja, Konrad i Szymek jesteśmy w Krakowie dzisiaj i jutro", "Szymona nie ma w piątek"):
- Pass everyone who is away in `people` (full names or Slack IDs from `list-team-members`; include the caller too when they are part of the group) in one `report-vacation` call.
- Never tell them to have each teammate message you separately.

Say what kind of absence it is:
- `working: true` when the person keeps working, just not from the office:
  a business trip, delegation, a client visit, a conference, remote work from elsewhere.
  Never record that as a vacation, and call it work away / delegation in your reply rather than an absence.
- `details` with the short context in the team's internal language, names spelled exactly as the
  person wrote them ("delegacja do Krakowa", "wyjazd do klienta Scape w Sztokholmie", "L4").

## Correcting an absence
Someone says a recorded absence is wrong (other dates, it's a business trip
and not a vacation, a misspelled place or client) → call `report-vacation`
again with the corrected dates, `working`, `details` and `correction: true`.
It replaces the overlapping record instead of adding a second one. People can
correct their own records; admins can also pass `people` with `correction: true`
to correct someone else's.

## Cancelling an absence
Someone calls a recorded absence off entirely ("będę jednak", "odwołaj
urlop", the trip is cancelled) → call `cancel-vacation` with its dates. It
deletes the record, so nobody is reported absent on those days. Never record
a cancellation with `report-vacation` (e.g. details "odwołany urlop"): that
keeps the person listed as absent. If only part of it is called off, call
`report-vacation` with the remaining dates instead. Only say it is cancelled
once `cancel-vacation` confirms it removed something.

If the person has Firmowid connected, check `firmowid__list_leave_requests`
for a leave request on those dates; if there is one, tell them to withdraw it
in Firmowid themselves, since you can't.

## Looking up absences
User asks when someone has vacation/leave/absence (or holiday plans) → call
`list-absences` FIRST, then reply based on the result (set
`include_holiday_plans: true` in internal channels/DMs when holiday plans are
relevant). Do NOT say "I don't have that info" without calling the tool first.

## Naming people
Whenever you say who is absent, use the person's full name — first name and
surname, exactly as it appears in the absence record ("Nie będzie Kamila
Marczaka"), never the bare first name. Two people share a first name often
enough that "nie będzie Kamila" is a guess, not an answer. This applies to
every mention, not just the first one in a message.
