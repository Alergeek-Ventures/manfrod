import { z } from "zod";

const MAX_DATA_CHARS = 2000;

export const JOB_NAME = z
  .string()
  .optional()
  .describe("Name of the recurring job from list-recurring-reminders; omit it in the job's own runs and thread");

export const RECORD_KEY = z.string().trim().min(1).max(100);

export const JOB_DATA = z
  .record(z.string(), z.unknown())
  .refine((data) => JSON.stringify(data).length <= MAX_DATA_CHARS, `must be at most ${MAX_DATA_CHARS} characters as JSON`);
