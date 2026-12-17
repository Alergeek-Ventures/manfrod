ALTER TABLE nodes ADD COLUMN IF NOT EXISTS content_updated_at timestamp(0) without time zone;
