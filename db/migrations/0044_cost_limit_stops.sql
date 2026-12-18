CREATE TABLE IF NOT EXISTS cost_limit_stops (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_user_id uuid NOT NULL,
    recurring_reminder_id uuid REFERENCES recurring_reminders(id) ON DELETE CASCADE,
    task_id uuid REFERENCES agent_tasks(id) ON DELETE CASCADE,
    channel_id text NOT NULL,
    thread_ts text,
    message_ts text,
    limit_usd numeric(10, 2) NOT NULL,
    spent_usd numeric(10, 2) NOT NULL,
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'raised', 'once', 'left')),
    inserted_at timestamp(0) without time zone NOT NULL DEFAULT timezone('UTC'::text, now()),
    updated_at timestamp(0) without time zone NOT NULL DEFAULT timezone('UTC'::text, now()),
    CHECK ((recurring_reminder_id IS NULL) <> (task_id IS NULL))
);

CREATE INDEX IF NOT EXISTS cost_limit_stops_thread_idx ON cost_limit_stops (channel_id, status);
