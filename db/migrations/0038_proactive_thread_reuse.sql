ALTER TABLE proactive_threads
  ADD COLUMN IF NOT EXISTS thread_key text,
  ADD COLUMN IF NOT EXISTS run_id text,
  ADD COLUMN IF NOT EXISTS last_posted_at timestamp without time zone;

CREATE INDEX IF NOT EXISTS proactive_threads_thread_key_idx
  ON proactive_threads (channel_id, thread_key, last_posted_at DESC)
  WHERE thread_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS proactive_threads_run_id_idx ON proactive_threads (run_id) WHERE run_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS proactive_posts (
    id bigserial PRIMARY KEY,
    channel_id text NOT NULL,
    thread_key text,
    run_id text,
    kind text NOT NULL,
    posted_at timestamp without time zone NOT NULL DEFAULT timezone('UTC', now())
);

CREATE INDEX IF NOT EXISTS proactive_posts_channel_idx ON proactive_posts (channel_id, posted_at DESC);
CREATE INDEX IF NOT EXISTS proactive_posts_run_id_idx ON proactive_posts (run_id) WHERE run_id IS NOT NULL;

ALTER TABLE agent_tasks ALTER COLUMN thread_ts DROP NOT NULL;

CREATE TABLE IF NOT EXISTS proactive_pending_bindings (
    id bigserial PRIMARY KEY,
    run_id text NOT NULL,
    task_id uuid,
    job_id bigint,
    inserted_at timestamp without time zone NOT NULL DEFAULT timezone('UTC', now())
);

CREATE INDEX IF NOT EXISTS proactive_pending_bindings_run_id_idx ON proactive_pending_bindings (run_id);
