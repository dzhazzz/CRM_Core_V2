CREATE TABLE crm.users (
    id uuid PRIMARY KEY,
    login text COLLATE "C" NOT NULL UNIQUE
        CHECK (login ~ '^[a-z0-9][a-z0-9._-]{2,63}$'),
    display_name text NOT NULL
        CHECK (char_length(display_name) <= 128 AND btrim(display_name) <> ''),
    password_hash text NOT NULL
        CHECK (char_length(password_hash) <= 1024 AND btrim(password_hash) <> ''),
    status text NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'disabled')),
    created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE crm.company (
    id uuid PRIMARY KEY,
    installation_slot smallint NOT NULL DEFAULT 1 UNIQUE
        CHECK (installation_slot = 1),
    name text NOT NULL
        CHECK (char_length(name) <= 200 AND btrim(name) <> ''),
    created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE crm.settings (
    company_id uuid PRIMARY KEY
        REFERENCES crm.company (id) ON UPDATE RESTRICT ON DELETE RESTRICT,
    language_tag text NOT NULL CHECK (
        char_length(language_tag) BETWEEN 2 AND 35
        AND language_tag COLLATE "C" ~ '^[a-z]{2,8}(-[A-Za-z0-9]{1,8})*$'
    ),
    base_currency text COLLATE "C" NOT NULL
        CHECK (base_currency ~ '^[A-Z]{3}$'),
    time_zone text NOT NULL CHECK (
        char_length(time_zone) BETWEEN 1 AND 128
        AND time_zone COLLATE "C" ~ '^[A-Za-z][A-Za-z0-9_+/-]*$'
    )
);

CREATE TABLE crm.installation_state (
    id smallint PRIMARY KEY CHECK (id = 1),
    first_admin_user_id uuid
        REFERENCES crm.users (id) ON UPDATE RESTRICT ON DELETE RESTRICT,
    company_id uuid
        REFERENCES crm.settings (company_id) ON UPDATE RESTRICT ON DELETE RESTRICT,
    completed_at timestamptz,
    CONSTRAINT installation_completion_shape CHECK (
        (completed_at IS NULL AND first_admin_user_id IS NULL AND company_id IS NULL)
        OR
        (completed_at IS NOT NULL AND first_admin_user_id IS NOT NULL AND company_id IS NOT NULL)
    )
);

INSERT INTO crm.installation_state (id) VALUES (1);

CREATE FUNCTION crm.complete_installation_once()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog
AS $trigger$
BEGIN
    IF OLD.completed_at IS NOT NULL THEN
        RAISE EXCEPTION 'Installation is already complete';
    END IF;

    NEW.completed_at := clock_timestamp();
    RETURN NEW;
END;
$trigger$;

CREATE TRIGGER complete_installation_once
    BEFORE UPDATE ON crm.installation_state
    FOR EACH ROW EXECUTE FUNCTION crm.complete_installation_once();

REVOKE EXECUTE ON FUNCTION crm.complete_installation_once() FROM PUBLIC;

CREATE VIEW crm.schema_version AS
    SELECT max(version) AS version
    FROM crm_meta.schema_migrations;

GRANT USAGE ON SCHEMA crm TO crm_app;
GRANT INSERT (id, login, display_name, password_hash) ON crm.users TO crm_app;
GRANT INSERT (id, name) ON crm.company TO crm_app;
GRANT INSERT (company_id, language_tag, base_currency, time_zone)
    ON crm.settings TO crm_app;
GRANT SELECT (id, first_admin_user_id, company_id, completed_at),
      UPDATE (first_admin_user_id, company_id)
    ON crm.installation_state TO crm_app;
GRANT SELECT ON crm.schema_version TO crm_app;
