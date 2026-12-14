ALTER TABLE sent_dms
  ADD COLUMN IF NOT EXISTS origin_channel_id text,
  ADD COLUMN IF NOT EXISTS origin_thread_ts text;

CREATE INDEX IF NOT EXISTS sent_dms_origin_index
  ON sent_dms (origin_channel_id, origin_thread_ts, inserted_at)
  WHERE origin_thread_ts IS NOT NULL;
