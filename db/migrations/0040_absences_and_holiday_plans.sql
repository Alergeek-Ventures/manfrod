CREATE TABLE IF NOT EXISTS absences (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    start_date date NOT NULL,
    end_date date NOT NULL,
    kind text NOT NULL CONSTRAINT absences_kind CHECK (kind = ANY (ARRAY['off'::text, 'working_away'::text])),
    details text NOT NULL DEFAULT '',
    access varchar(255)[] NOT NULL DEFAULT ARRAY['internal']::varchar[] CONSTRAINT absences_access CHECK (cardinality(access) > 0),
    source text NOT NULL DEFAULT 'tool',
    inserted_at timestamp(0) without time zone NOT NULL DEFAULT timezone('UTC'::text, now()),
    updated_at timestamp(0) without time zone NOT NULL DEFAULT timezone('UTC'::text, now()),
    CONSTRAINT absences_range CHECK (end_date >= start_date)
);

CREATE INDEX IF NOT EXISTS absences_user_dates_idx ON absences (user_id, start_date, end_date);
CREATE INDEX IF NOT EXISTS absences_dates_idx ON absences (start_date, end_date);
CREATE INDEX IF NOT EXISTS absences_access_gin_idx ON absences USING gin (access);

CREATE TABLE IF NOT EXISTS holiday_plans (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    period date NOT NULL,
    status text NOT NULL CONSTRAINT holiday_plans_status CHECK (status = ANY (ARRAY['asked'::text, 'reasked'::text, 'planned'::text, 'working'::text, 'off'::text, 'unsure'::text, 'declined'::text])),
    note text,
    asked_on date,
    recheck_on date,
    inserted_at timestamp(0) without time zone NOT NULL DEFAULT timezone('UTC'::text, now()),
    updated_at timestamp(0) without time zone NOT NULL DEFAULT timezone('UTC'::text, now()),
    CONSTRAINT holiday_plans_user_period UNIQUE (user_id, period)
);

CREATE INDEX IF NOT EXISTS holiday_plans_period_idx ON holiday_plans (period);

CREATE FUNCTION pg_temp.date_or_null(value text) RETURNS date LANGUAGE plpgsql AS $$
BEGIN
    RETURN value::date;
EXCEPTION WHEN others THEN
    RETURN NULL;
END
$$;

INSERT INTO absences (user_id, start_date, end_date, kind, details, access, source, inserted_at, updated_at)
SELECT
    parsed.user_id,
    parsed.start_date,
    parsed.end_date,
    CASE WHEN parsed.value ~* 'pracuje poza biurem' THEN 'working_away' ELSE 'off' END,
    btrim(regexp_replace(parsed.value, '^\d{4}-\d{2}-\d{2}\.\.\d{4}-\d{2}-\d{2}\s*(—\s*)?', '')),
    parsed.access,
    'migrated_fact',
    parsed.inserted_at,
    parsed.updated_at
FROM (
    SELECT
        set_by_user_id AS user_id,
        value,
        access,
        inserted_at,
        updated_at,
        pg_temp.date_or_null(substring(value from 1 for 10)) AS start_date,
        pg_temp.date_or_null(substring(value from 13 for 10)) AS end_date
    FROM facts
    WHERE key LIKE 'absence:%'
        AND set_by_user_id IS NOT NULL
        AND cardinality(access) > 0
        AND value ~ '^\d{4}-\d{2}-\d{2}\.\.\d{4}-\d{2}-\d{2}'
) parsed
WHERE parsed.end_date >= parsed.start_date
    AND parsed.end_date >= current_date - 7;

INSERT INTO holiday_plans (user_id, period, status, note, asked_on, recheck_on, inserted_at, updated_at)
SELECT
    parsed.user_id,
    parsed.period,
    parsed.status,
    parsed.note,
    CASE WHEN parsed.status IN ('asked', 'reasked') THEN parsed.status_date END,
    CASE WHEN parsed.status = 'unsure' THEN parsed.status_date END,
    parsed.inserted_at,
    parsed.updated_at
FROM (
    SELECT
        set_by_user_id AS user_id,
        pg_temp.date_or_null(split_part(key, ':', 3)) AS period,
        substring(value from '^[a-z]+') AS status,
        pg_temp.date_or_null(substring(value from '^[a-z]+:(\d{4}-\d{2}-\d{2})')) AS status_date,
        nullif(btrim(substring(value from ' — (.*)$')), '') AS note,
        inserted_at,
        updated_at
    FROM facts
    WHERE key LIKE 'holiday-plan:%'
        AND set_by_user_id IS NOT NULL
) parsed
WHERE parsed.period IS NOT NULL
    AND parsed.status IN ('asked', 'reasked', 'planned', 'working', 'off', 'unsure', 'declined')
ON CONFLICT (user_id, period) DO NOTHING;
