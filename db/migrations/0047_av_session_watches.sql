CREATE TABLE IF NOT EXISTS av_session_watches (
    id uuid DEFAULT gen_random_uuid() NOT NULL PRIMARY KEY,
    user_id uuid NOT NULL,
    session_id text NOT NULL,
    title text,
    channel_id text NOT NULL,
    thread_ts text,
    run_id text,
    mode text NOT NULL,
    goal text NOT NULL,
    status text DEFAULT 'active' NOT NULL,
    outcome text,
    seen_idle_at bigint DEFAULT 0 NOT NULL,
    session_status text,
    stall_reported boolean DEFAULT false NOT NULL,
    errors integer DEFAULT 0 NOT NULL,
    checks integer DEFAULT 0 NOT NULL,
    moved_at timestamp without time zone DEFAULT timezone('UTC', now()) NOT NULL,
    active_at timestamp without time zone DEFAULT timezone('UTC', now()) NOT NULL,
    next_check_at timestamp without time zone NOT NULL,
    expires_at timestamp without time zone NOT NULL,
    limit_at timestamp without time zone NOT NULL,
    inserted_at timestamp without time zone DEFAULT timezone('UTC', now()) NOT NULL,
    closed_at timestamp without time zone,
    CONSTRAINT av_session_watches_mode CHECK (mode IN ('once', 'until_done')),
    CONSTRAINT av_session_watches_status CHECK (status IN ('active', 'closed'))
);

CREATE INDEX IF NOT EXISTS av_session_watches_next_check_at_index ON av_session_watches (next_check_at) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS av_session_watches_session_id_index ON av_session_watches (session_id);
