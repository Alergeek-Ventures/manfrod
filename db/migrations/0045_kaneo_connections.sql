CREATE TABLE IF NOT EXISTS project_kaneo_connections (
    id uuid DEFAULT gen_random_uuid() NOT NULL PRIMARY KEY,
    project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    workspace_id text NOT NULL,
    workspace_slug text NOT NULL,
    workspace_name text NOT NULL,
    kaneo_project_id text NOT NULL,
    kaneo_project_slug text NOT NULL,
    kaneo_project_name text NOT NULL,
    connected_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
    inserted_at timestamp(0) without time zone DEFAULT timezone('UTC', now()) NOT NULL,
    updated_at timestamp(0) without time zone DEFAULT timezone('UTC', now()) NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS project_kaneo_connections_project_id_index ON project_kaneo_connections (project_id);

DROP TRIGGER IF EXISTS project_kaneo_connections_set_updated_at ON project_kaneo_connections;
CREATE TRIGGER project_kaneo_connections_set_updated_at BEFORE UPDATE ON project_kaneo_connections FOR EACH ROW EXECUTE FUNCTION set_updated_at();
