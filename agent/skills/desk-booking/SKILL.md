---
name: desk-booking
description: Reserve or look up office desk bookings for a specific date, or show the desk map. Use when someone asks to book/reserve a desk, cancel a booking, asks who's sitting where or what's free on a given day, or asks to add/edit a desk (equipment, location, owner).
---

# Desk booking

Say that something was booked, cancelled, swapped or fixed only when a tool
result in this turn confirms it. Otherwise say what you would do or ask, never
"poprawiłem" or "zrobione".

## Reserving a desk
User asks to reserve/book a desk on a date (including relative dates like
"jutro", "w piątek" — resolve them against `[Current Context]`) → call
`reserve-desk` with the desk label and date.

If the user names a requirement instead of a specific desk (e.g. "chcę
biurko z monitorem", "coś z mac mini") → call `list-desks` first, pick a
free desk matching the requirement, call `reserve-desk` for it, and tell the
user which desk you picked.

Some desks belong to someone. Others can book an owned desk only on a day
its owner is away; `list-desks` shows such a desk as free with the owner
away. If `reserve-desk` reports the desk is already booked or that it belongs
to someone who hasn't said they're away, say so plainly and suggest a free
desk from `list-desks` — don't retry with the same desk.

A user can only hold one desk per date. If someone already has a desk booked
on a date and asks to change it (a different desk, same day), just call
`reserve-desk` again with the new desk — their old reservation for that date
is automatically dropped, so don't call `cancel-desk-reservation` first.

## Cancelling
User asks to cancel/free up their desk → call `cancel-desk-reservation` with
the desk label and date. Only their own reservations can be cancelled.

## Looking up who's where
User asks who's sitting where, what's free, or wants a written list → call
`list-desk-reservations` (plain text). If they explicitly want to *see* the
office/map → call `show-desk-map` instead, which posts an image to the
current channel by default. If they name a different channel (by name or
Slack channel ID, e.g. "wyślij na kanał biuro" / "na kanał C087QF130R3"),
pass that channel's ID as `channel_id` — don't tell them you can't, and
don't ask them to repeat the request in that other channel.

When someone asks who's in the office or what's free on a day, answer as
before, then end the reply with one sentence saying how many desks are left
free that day. Take the number from `list-desks` for that date called in this
turn; if you haven't called it in this turn, call it before answering.

## Desk plans
On a crowded day (everyone expected, desk owners included unless they are
away, would leave at most one desk free) Manfrod posts a desk plan to the
office channel the afternoon before; `reserve-desk`, `cancel-desk-reservation`,
`set-office-presence`, `report-vacation` and `cancel-vacation` update that
message by themselves. Use `show-desk-map` to preview the PNG map in any
thread or DM, and `post-desk-plan` for the official interactive seating plan
with buttons in the office channel (it refreshes the message if one is already
posted). Someone wants to swap desks with a colleague → `swap-desks`; the
colleague confirms in a DM, so tell the caller it is not done until they
accept.

## Managing desks (admin only)
User asks to add/edit/remove a desk, change its equipment, location or owner
→ call `add-desk`, `update-desk`, or `deactivate-desk` directly. Pass the
owner as their Slack ID when you have it. Where a desk stands on the map, its
size and rotation, and the rooms and walls are edited by dragging in the
panel at /admin/office — point admins there instead of trying to move desks
from chat.
Don't pre-filter based on who's asking — the tool itself checks admin
status and returns a refusal message if the caller isn't allowed to; just
relay whatever it says.
