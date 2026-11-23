DO $roles$
DECLARE
    history regclass;
BEGIN
    IF NOT EXISTS (
        SELECT FROM pg_roles
        WHERE rolname = 'crm_app' AND rolcanlogin
          AND NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
    ) THEN
        RAISE EXCEPTION 'Expected the unprivileged crm_app login from deployment';
    END IF;

    history := 'crm_meta.schema_migrations'::regclass;
    IF (SELECT count(*) FROM pg_attribute WHERE attrelid = history AND attnum > 0 AND NOT attisdropped) <> 6
       OR EXISTS (
          SELECT FROM (VALUES
              ('version', 'integer'::regtype),
              ('filename', 'text'::regtype),
              ('sha256', 'text'::regtype),
              ('applied_order', 'bigint'::regtype),
              ('applied_at', 'timestamptz'::regtype),
              ('duration_ms', 'bigint'::regtype)
          ) AS expected(name, type)
          LEFT JOIN pg_attribute a ON a.attrelid = history AND a.attname = expected.name AND NOT a.attisdropped
          WHERE a.atttypid IS DISTINCT FROM expected.type OR a.attnotnull IS DISTINCT FROM TRUE
             OR (expected.name = 'applied_order' AND a.attidentity IS DISTINCT FROM 'a')
       ) OR EXISTS (
          SELECT FROM (VALUES ('version', 'p'), ('filename', 'u'), ('applied_order', 'u')) AS expected(name, kind)
          JOIN pg_attribute a ON a.attrelid = history AND a.attname = expected.name
          WHERE NOT EXISTS (
              SELECT FROM pg_constraint c WHERE c.conrelid = history AND c.contype::text = expected.kind
                AND c.conkey = ARRAY[a.attnum]
          )
       ) OR pg_get_serial_sequence('crm_meta.schema_migrations', 'applied_order') IS NULL THEN
        RAISE EXCEPTION 'Invalid migration history table definition';
    END IF;

    IF NOT EXISTS (
        SELECT FROM pg_roles
        WHERE rolname = 'crm_owner' AND NOT rolcanlogin
          AND NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
    ) OR NOT EXISTS (
        SELECT FROM pg_roles
        WHERE rolname = 'crm_migrator' AND rolcanlogin AND NOT rolinherit
          AND NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
    ) THEN
        RAISE EXCEPTION 'Invalid crm_owner or crm_migrator role attributes';
    END IF;

    IF NOT EXISTS (
        SELECT FROM pg_auth_members
        WHERE roleid = 'crm_owner'::regrole AND member = 'crm_migrator'::regrole
          AND set_option AND NOT inherit_option AND NOT admin_option
    ) OR EXISTS (
        SELECT FROM pg_auth_members
        WHERE member IN ('crm_owner'::regrole, 'crm_app'::regrole)
           OR (member = 'crm_migrator'::regrole
               AND (roleid <> 'crm_owner'::regrole OR NOT set_option OR inherit_option OR admin_option))
    ) THEN
        RAISE EXCEPTION 'Unexpected CRM role membership or membership options';
    END IF;

    IF NOT has_database_privilege('crm_app', current_database(), 'CONNECT')
       OR NOT has_database_privilege('crm_migrator', current_database(), 'CONNECT')
       OR has_database_privilege('crm_app', current_database(), 'CREATE,TEMPORARY')
       OR has_database_privilege('crm_migrator', current_database(), 'CREATE,TEMPORARY')
       OR has_database_privilege('crm_owner', current_database(), 'CREATE,TEMPORARY')
       OR EXISTS (
          SELECT FROM pg_namespace
          WHERE has_schema_privilege('crm_app', oid, 'CREATE')
             OR has_schema_privilege('crm_migrator', oid, 'CREATE')
             OR (nspname NOT IN ('crm', 'crm_meta') AND has_schema_privilege('crm_owner', oid, 'CREATE'))
       ) THEN
        RAISE EXCEPTION 'Unexpected effective database or schema privileges for CRM roles';
    END IF;

    IF (SELECT count(*) FROM pg_namespace
        WHERE nspname IN ('crm', 'crm_meta') AND nspowner = 'crm_owner'::regrole) <> 2
       OR NOT EXISTS (
          SELECT FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'crm_meta' AND c.relname = 'schema_migrations'
            AND c.relkind = 'r' AND c.relpersistence = 'p' AND c.relowner = 'crm_owner'::regrole
       ) THEN
        RAISE EXCEPTION 'Invalid system schema or migration history ownership';
    END IF;

    IF has_table_privilege('crm_app', 'crm_meta.schema_migrations', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
       OR has_any_column_privilege('crm_app', 'crm_meta.schema_migrations', 'SELECT,INSERT,UPDATE,REFERENCES')
       OR has_sequence_privilege('crm_app', pg_get_serial_sequence('crm_meta.schema_migrations', 'applied_order'), 'USAGE,SELECT,UPDATE')
       OR EXISTS (
          SELECT FROM pg_shdepend
          WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
            AND refclassid = 'pg_authid'::regclass AND refobjid = 'crm_app'::regrole
            AND deptype = 'o'
       ) THEN
        RAISE EXCEPTION 'crm_app owns objects or has access to migration history';
    END IF;
END;
$roles$;
