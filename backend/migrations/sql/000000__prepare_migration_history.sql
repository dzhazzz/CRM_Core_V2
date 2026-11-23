-- Prepare the roles, schemas and history for system migrations.
CREATE ROLE crm_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE crm_migrator LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
GRANT crm_owner TO crm_migrator WITH ADMIN FALSE, INHERIT FALSE, SET TRUE;

DO $permissions$
BEGIN
    EXECUTE format('GRANT CONNECT ON DATABASE %I TO crm_migrator', current_database());
    EXECUTE format('REVOKE CREATE, TEMPORARY ON DATABASE %I FROM PUBLIC', current_database());
END;
$permissions$;

REVOKE CREATE ON SCHEMA public FROM PUBLIC;
CREATE SCHEMA crm AUTHORIZATION crm_owner;
CREATE SCHEMA crm_meta AUTHORIZATION crm_owner;

CREATE TABLE crm_meta.schema_migrations (
    version integer PRIMARY KEY CHECK (version >= 0),
    filename text NOT NULL UNIQUE,
    sha256 text NOT NULL CHECK (sha256 COLLATE "C" ~ '^[0-9a-f]{64}$'),
    applied_order bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
    applied_at timestamptz NOT NULL,
    duration_ms bigint NOT NULL CHECK (duration_ms >= 0)
);
ALTER TABLE crm_meta.schema_migrations OWNER TO crm_owner;
