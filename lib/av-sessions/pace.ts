import type { AvSessionWatch } from "../db/schema.ts";
import type { ReadResult } from "./client.ts";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

export const WATCH_MODES = ["once", "until_done"] as const;
export type WatchMode = (typeof WATCH_MODES)[number];

export const WATCH_WINDOW_MS: Record<WatchMode, number> = { once: 2 * HOUR, until_done: 24 * HOUR };
export const WATCH_LIMIT_MS = 24 * HOUR;
export const STALLED_AFTER_MS = 45 * MINUTE;
export const QUIET_AFTER_MS = 4 * HOUR;
export const MAX_ERRORS = 5;

const PACE = [
  { until: 3 * MINUTE, every: 30 * SECOND },
  { until: 15 * MINUTE, every: 2 * MINUTE },
  { until: HOUR, every: 5 * MINUTE },
  { until: 4 * HOUR, every: 15 * MINUTE },
];
const SLOWEST = 30 * MINUTE;

export const checkDelay = (sinceMovedMs: number) => PACE.find(({ until }) => sinceMovedMs < until)?.every ?? SLOWEST;

export type WakeReason = "answered" | "not_started" | "stalled" | "quiet" | "expired" | "unreadable";

type WatchState = Pick<
  AvSessionWatch,
  "mode" | "seenIdleAt" | "sessionStatus" | "stallReported" | "errors" | "movedAt" | "activeAt" | "expiresAt"
>;

export interface Judgement {
  wake: WakeReason | null;
  close: boolean;
  state: Pick<AvSessionWatch, "seenIdleAt" | "sessionStatus" | "stallReported" | "errors" | "movedAt" | "activeAt">;
}

function judgeUnreadable(watch: WatchState, reason: "access" | "tool" | "transport", now: number): Judgement {
  const errors = reason === "tool" ? watch.errors + 1 : watch.errors;
  const { seenIdleAt, sessionStatus, stallReported, movedAt, activeAt } = watch;
  const state = { seenIdleAt, sessionStatus, stallReported, errors, movedAt, activeAt };
  if (errors >= MAX_ERRORS) return { wake: "unreadable", close: true, state };
  const expired = now >= watch.expiresAt.getTime();
  return { wake: expired ? "expired" : null, close: expired, state };
}

export function judge(watch: WatchState, reading: ReadResult, now = Date.now()): Judgement {
  if (!reading.ok) return judgeUnreadable(watch, reading.reason, now);
  const { status, idleAt } = reading.value;
  const answered = status === "idle" && idleAt > watch.seenIdleAt;
  const moved = answered || status !== watch.sessionStatus;
  const activeAt = new Date(Math.max(watch.activeAt.getTime(), Math.min(reading.value.activeAt, now)));
  const progressed = activeAt.getTime() > watch.activeAt.getTime();
  const state = {
    seenIdleAt: answered ? idleAt : watch.seenIdleAt,
    sessionStatus: status,
    stallReported: watch.stallReported && !progressed,
    errors: 0,
    movedAt: moved ? new Date(now) : watch.movedAt,
    activeAt,
  };
  if (status === "failed") return { wake: "not_started", close: true, state };
  if (answered) return { wake: "answered", close: watch.mode === "once" || now >= watch.expiresAt.getTime(), state };
  if (now >= watch.expiresAt.getTime()) return { wake: "expired", close: true, state };
  const silentFor = now - activeAt.getTime();
  if (silentFor >= QUIET_AFTER_MS) return { wake: "quiet", close: true, state };
  if (status !== "idle" && silentFor >= STALLED_AFTER_MS && !state.stallReported)
    return { wake: "stalled", close: false, state: { ...state, stallReported: true } };
  return { wake: null, close: false, state };
}
