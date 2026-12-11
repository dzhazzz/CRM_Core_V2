CREATE TABLE crm.entities (
    id uuid PRIMARY KEY,
    code text COLLATE pg_catalog."C" NOT NULL,
    name text NOT NULL,
    name_key text COLLATE pg_catalog."C" NOT NULL,
    description text,

    CONSTRAINT entities_code_format_ck CHECK (
        char_length(code) BETWEEN 1 AND 64
        AND code ~ '^[a-z][a-z0-9]*(_[a-z0-9]+)*$'
        AND code !~ '[^a-z0-9_]'
    ),
    CONSTRAINT entities_name_length_ck
        CHECK (char_length(name) BETWEEN 1 AND 128),
    CONSTRAINT entities_name_key_not_empty_ck
        CHECK (name_key <> ''),
    CONSTRAINT entities_description_length_ck
        CHECK (description IS NULL OR char_length(description) BETWEEN 1 AND 2000),
    CONSTRAINT entities_code_uq UNIQUE (code),
    CONSTRAINT entities_name_key_uq UNIQUE (name_key)
);

CREATE TABLE crm.entity_system_fields (
    id uuid PRIMARY KEY,
    entity_id uuid NOT NULL REFERENCES crm.entities(id) ON DELETE CASCADE,
    system_key text COLLATE pg_catalog."C" NOT NULL,
    name text NOT NULL,

    CONSTRAINT entity_system_fields_key_ck CHECK (
        system_key IN ('id', 'created_at', 'updated_at',
                       'created_by', 'updated_by', 'assignees')
    ),
    CONSTRAINT entity_system_fields_name_length_ck
        CHECK (char_length(name) BETWEEN 1 AND 128),
    CONSTRAINT entity_system_fields_entity_key_uq UNIQUE (entity_id, system_key)
);

GRANT SELECT (id, code, name, name_key, description),
      INSERT (id, code, name, name_key, description),
      UPDATE (name, name_key, description), DELETE
    ON TABLE crm.entities TO crm_app;

GRANT SELECT (id, entity_id, system_key, name),
      INSERT (id, entity_id, system_key, name)
    ON TABLE crm.entity_system_fields TO crm_app;

DO $entity_metadata_permissions$
DECLARE
    app oid := 'crm_app'::regrole;
    owner_role oid := 'crm_owner'::regrole;
    expected record;
    op record;
BEGIN
    IF NOT has_schema_privilege(app, 'crm', 'USAGE')
       OR has_schema_privilege(app, 'crm', 'USAGE WITH GRANT OPTION')
       OR has_schema_privilege(app, 'crm_meta', 'USAGE')
       OR NOT has_database_privilege(app, current_database(), 'CONNECT')
       OR has_database_privilege(app, current_database(), 'CONNECT WITH GRANT OPTION')
       OR has_database_privilege(app, current_database(), 'CREATE,TEMPORARY')
       OR EXISTS (SELECT 1 FROM pg_namespace n WHERE has_schema_privilege(app, n.oid, 'CREATE'))
       OR EXISTS (
           SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname IN ('crm', 'crm_meta')
             AND CASE WHEN c.relkind = 'S'
                 THEN has_sequence_privilege(app, c.oid, 'USAGE,SELECT,UPDATE')
                 ELSE false END
       )
       OR has_function_privilege(app, 'crm.complete_installation_once()', 'EXECUTE')
       OR EXISTS (
           SELECT 1
           FROM pg_namespace n
           CROSS JOIN LATERAL aclexplode(n.nspacl) a
           WHERE n.nspname IN ('crm', 'crm_meta') AND a.grantee = 0
       )
       OR EXISTS (
           SELECT 1
           FROM pg_default_acl d
           CROSS JOIN LATERAL aclexplode(d.defaclacl) a
           WHERE d.defaclrole = owner_role
             AND d.defaclnamespace IN (0, 'crm'::regnamespace, 'crm_meta'::regnamespace)
             AND (
                 a.grantee = app
                 OR (a.grantee = 0 AND NOT EXISTS (
                     SELECT 1
                     FROM aclexplode(acldefault(
                         CASE WHEN d.defaclobjtype = 'S'
                              THEN 's'::"char" ELSE d.defaclobjtype END,
                         owner_role
                     )) AS stock
                     WHERE d.defaclnamespace = 0
                       AND (stock.grantee, stock.privilege_type, stock.is_grantable)
                         = (a.grantee, a.privilege_type, a.is_grantable)
                 ))
             )
       ) THEN
        RAISE EXCEPTION 'Unexpected crm_app schema, function or default privileges';
    END IF;

    FOR expected IN
        SELECT *
        FROM (VALUES
            ('crm.users'::regclass,
             'id login last_name first_name middle_name status password_hash auth_version email position phone telegram whatsapp max created_at last_login_at role',
             'id login last_name first_name middle_name email position phone telegram whatsapp max password_hash role',
             'auth_version last_login_at login last_name first_name middle_name email position phone telegram whatsapp max status password_hash', false, false),
            ('crm.company'::regclass, '', 'id name', '', false, false),
            ('crm.settings'::regclass, 'time_zone',
             'company_id language_tag base_currency time_zone', '', false, false),
            ('crm.installation_state'::regclass,
             'id first_admin_user_id company_id completed_at',
             '', 'first_admin_user_id company_id', false, false),
            ('crm.auth_sessions'::regclass,
             'user_id auth_version token_digest expires_at',
             'user_id auth_version token_digest expires_at',
             'auth_version token_digest expires_at', false, true),
            ('crm.files'::regclass, 'id avatar_user_id media_type size_bytes sha256',
             'id avatar_user_id size_bytes sha256', '', false, true),
            ('crm.schema_version'::regclass, 'version', '', '', true, false),
            ('crm_meta.schema_migrations'::regclass, '', '', '', false, false),
            ('crm.entities'::regclass, 'id code name name_key description',
             'id code name name_key description', 'name name_key description', false, true),
            ('crm.entity_system_fields'::regclass, 'id entity_id system_key name',
             'id entity_id system_key name', '', false, false)
        ) AS matrix(relation, readable, insertable, writable, select_table, delete_table)
    LOOP
        IF NOT EXISTS (
            SELECT 1 FROM pg_class
            WHERE oid = expected.relation AND relowner = owner_role
        ) OR EXISTS (
            SELECT 1 FROM pg_class c
            CROSS JOIN LATERAL aclexplode(c.relacl) a
            WHERE c.oid = expected.relation AND a.grantee = 0
        ) OR EXISTS (
            SELECT 1 FROM pg_attribute c
            CROSS JOIN LATERAL aclexplode(c.attacl) a
            WHERE c.attrelid = expected.relation AND a.grantee = 0
        ) THEN
            RAISE EXCEPTION 'Unexpected owner or PUBLIC privileges on %', expected.relation;
        END IF;

        FOR op IN
            SELECT *
            FROM (VALUES
                ('SELECT', expected.readable, expected.select_table),
                ('INSERT', expected.insertable, false),
                ('UPDATE', expected.writable, false),
                ('REFERENCES', '', false),
                ('DELETE', NULL, expected.delete_table),
                ('TRUNCATE', NULL, false),
                ('TRIGGER', NULL, false),
                ('MAINTAIN', NULL, false)
            ) AS operations(privilege, columns, table_allowed)
        LOOP
            IF has_table_privilege(app, expected.relation, op.privilege)
                    IS DISTINCT FROM op.table_allowed
               OR has_table_privilege(app, expected.relation, op.privilege || ' WITH GRANT OPTION')
               OR (op.columns IS NOT NULL AND (
                   EXISTS (
                       SELECT unnest(string_to_array(op.columns, ' '))
                       EXCEPT
                       SELECT c.attname::text FROM pg_attribute c
                       WHERE c.attrelid = expected.relation
                         AND c.attnum > 0 AND NOT c.attisdropped
                   )
                   OR EXISTS (
                       SELECT 1 FROM pg_attribute c
                       WHERE c.attrelid = expected.relation
                         AND c.attnum > 0 AND NOT c.attisdropped
                         AND (
                             has_column_privilege(app, expected.relation, c.attnum, op.privilege)
                                 IS DISTINCT FROM
                                 (c.attname::text = ANY(string_to_array(op.columns, ' ')))
                             OR has_column_privilege(app, expected.relation, c.attnum,
                                                     op.privilege || ' WITH GRANT OPTION')
                         )
                   )
               )) THEN
                RAISE EXCEPTION 'Unexpected crm_app privilege % on %',
                                op.privilege, expected.relation;
            END IF;
        END LOOP;
    END LOOP;
END;
$entity_metadata_permissions$;
