CREATE TABLE IF NOT EXISTS assistant_mcp_tokens (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name text NOT NULL,
    token_hash text NOT NULL UNIQUE,
    token_prefix text NOT NULL,
    last_used_at timestamp(0) without time zone,
    revoked_at timestamp(0) without time zone,
    inserted_at timestamp(0) without time zone NOT NULL DEFAULT timezone('UTC', now())
);

CREATE INDEX IF NOT EXISTS assistant_mcp_tokens_user_id_idx ON assistant_mcp_tokens (user_id);

CREATE TABLE IF NOT EXISTS assistant_mcp_calls (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    token_id uuid REFERENCES assistant_mcp_tokens(id) ON DELETE SET NULL,
    user_id uuid REFERENCES users(id) ON DELETE SET NULL,
    tool text NOT NULL,
    outcome text NOT NULL,
    conversation_id text,
    duration_ms integer,
    inserted_at timestamp(0) without time zone NOT NULL DEFAULT timezone('UTC', now())
);

CREATE INDEX IF NOT EXISTS assistant_mcp_calls_token_tool_idx ON assistant_mcp_calls (token_id, tool, inserted_at);
