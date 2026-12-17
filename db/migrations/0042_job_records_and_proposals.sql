CREATE TABLE IF NOT EXISTS recurring_job_records (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    reminder_id uuid NOT NULL REFERENCES recurring_reminders(id) ON DELETE CASCADE,
    record_key text NOT NULL,
    label text NOT NULL DEFAULT '',
    status text NOT NULL DEFAULT 'active',
    data jsonb NOT NULL DEFAULT '{}'::jsonb,
    updated_at timestamp(0) without time zone NOT NULL DEFAULT timezone('UTC'::text, now()),
    inserted_at timestamp(0) without time zone NOT NULL DEFAULT timezone('UTC'::text, now()),
    UNIQUE (reminder_id, record_key)
);

CREATE INDEX IF NOT EXISTS recurring_job_records_reminder_idx ON recurring_job_records (reminder_id);

CREATE TABLE IF NOT EXISTS recurring_job_events (
    id bigserial PRIMARY KEY,
    reminder_id uuid NOT NULL REFERENCES recurring_reminders(id) ON DELETE CASCADE,
    record_key text,
    kind text NOT NULL,
    summary text NOT NULL,
    data jsonb NOT NULL DEFAULT '{}'::jsonb,
    inserted_at timestamp(0) without time zone NOT NULL DEFAULT timezone('UTC'::text, now())
);

CREATE INDEX IF NOT EXISTS recurring_job_events_lookup_idx ON recurring_job_events (reminder_id, record_key, inserted_at DESC);

CREATE TABLE IF NOT EXISTS job_proposals (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    kind text NOT NULL CHECK (kind IN ('recurring', 'task')),
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'created', 'cancelled')),
    owner_user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    channel_id text NOT NULL,
    thread_ts text,
    message_ts text,
    draft jsonb NOT NULL,
    revision integer NOT NULL DEFAULT 0,
    created_entity_id uuid,
    decided_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
    decided_at timestamp(0) without time zone,
    inserted_at timestamp(0) without time zone NOT NULL DEFAULT timezone('UTC'::text, now()),
    updated_at timestamp(0) without time zone NOT NULL DEFAULT timezone('UTC'::text, now())
);

CREATE INDEX IF NOT EXISTS job_proposals_thread_idx ON job_proposals (channel_id, thread_ts, status);
CREATE INDEX IF NOT EXISTS job_proposals_owner_idx ON job_proposals (owner_user_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS job_proposals_pending_key
    ON job_proposals (owner_user_id, channel_id, thread_ts) NULLS NOT DISTINCT
    WHERE status = 'pending';

ALTER TABLE agent_tasks ADD COLUMN IF NOT EXISTS max_checks integer;
