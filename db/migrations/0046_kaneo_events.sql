CREATE TABLE IF NOT EXISTS kaneo_events (
    id text NOT NULL PRIMARY KEY,
    task_id text NOT NULL,
    actor_id text,
    payload jsonb NOT NULL,
    status text DEFAULT 'received' NOT NULL,
    batch_id text,
    session_id text,
    outcome text,
    received_at timestamp without time zone DEFAULT timezone('UTC', now()) NOT NULL,
    started_at timestamp without time zone
);

CREATE INDEX IF NOT EXISTS kaneo_events_task_id_index ON kaneo_events (task_id) WHERE status = 'received';
CREATE INDEX IF NOT EXISTS kaneo_events_batch_id_index ON kaneo_events (batch_id);
CREATE INDEX IF NOT EXISTS kaneo_events_received_at_index ON kaneo_events (received_at);
