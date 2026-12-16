CREATE TABLE crm.entity_custom_fields (
    id uuid PRIMARY KEY,
    entity_id uuid NOT NULL REFERENCES crm.entities(id) ON DELETE CASCADE,
    code text COLLATE pg_catalog."C" NOT NULL,
    name text NOT NULL,
    name_key text COLLATE pg_catalog."C" NOT NULL,
    type text NOT NULL,
    is_required boolean NOT NULL DEFAULT false,
    default_value text DEFAULT NULL,
    is_multiline boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now(),

    CONSTRAINT entity_custom_fields_code_format_ck CHECK (
        char_length(code) BETWEEN 1 AND 64
        AND code ~ '^[a-z][a-z0-9]*(_[a-z0-9]+)*$'
        AND code !~ '[^a-z0-9_]'
        AND code NOT IN ('id', 'created_at', 'updated_at',
                         'created_by', 'updated_by', 'assignees')
    ),
    CONSTRAINT entity_custom_fields_name_length_ck
        CHECK (char_length(name) BETWEEN 1 AND 128),
    CONSTRAINT entity_custom_fields_name_key_not_empty_ck
        CHECK (name_key <> ''),
    CONSTRAINT entity_custom_fields_type_ck
        CHECK (type = 'string'),
    CONSTRAINT entity_custom_fields_default_value_ck CHECK (
        default_value IS NULL OR (
            char_length(default_value) <= 10000
            AND (is_multiline OR default_value COLLATE pg_catalog."C" !~ U&'[\000A\000D\2028\2029]')
        )
    ),
    CONSTRAINT entity_custom_fields_entity_code_uq UNIQUE (entity_id, code),
    CONSTRAINT entity_custom_fields_entity_name_key_uq UNIQUE (entity_id, name_key)
);

CREATE INDEX entity_custom_fields_entity_created_id_idx
    ON crm.entity_custom_fields USING btree (entity_id, created_at, id);

ALTER TABLE crm.entity_system_fields
    ADD COLUMN name_key text COLLATE pg_catalog."C";

-- Use fixed keys for the exact labels supplied by migration 000008 and ENTITY-01.
WITH expected(system_key, name, name_key) AS (
    VALUES ('id', 'ID', 'id'),
           ('created_at', 'Дата создания', 'дата создания'),
           ('updated_at', 'Дата изменения', 'дата изменения'),
           ('created_by', 'Кем создана', 'кем создана'),
           ('updated_by', 'Кем изменена', 'кем изменена'),
           ('assignees', 'Ответственный', 'ответственный')
)
UPDATE crm.entity_system_fields AS f
SET name_key = expected.name_key
FROM expected
WHERE f.system_key = expected.system_key
  AND f.name COLLATE pg_catalog."C" = expected.name;

DO $system_field_backfill$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM crm.entity_system_fields f
        LEFT JOIN crm.entities e ON e.id = f.entity_id
        WHERE f.name_key IS NULL OR e.id IS NULL
    ) THEN
        RAISE EXCEPTION 'Unexpected existing system field name, key or entity';
    END IF;

    IF EXISTS (
        SELECT e.id
        FROM crm.entities e
        LEFT JOIN crm.entity_system_fields f ON f.entity_id = e.id
        GROUP BY e.id
        HAVING count(f.id) <> 6 OR count(DISTINCT f.system_key) <> 6
    ) THEN
        RAISE EXCEPTION 'An entity does not have the full set of six system fields';
    END IF;
END;
$system_field_backfill$;

ALTER TABLE crm.entity_system_fields
    ALTER COLUMN name_key SET NOT NULL,
    ADD CONSTRAINT entity_system_fields_name_key_not_empty_ck CHECK (name_key <> ''),
    ADD CONSTRAINT entity_system_fields_entity_name_key_uq UNIQUE (entity_id, name_key);

GRANT SELECT (name_key), INSERT (name_key), UPDATE (name, name_key)
    ON TABLE crm.entity_system_fields TO crm_app;

GRANT SELECT (id, entity_id, code, name, name_key, type, is_required, default_value, is_multiline, created_at),
      INSERT (id, entity_id, code, name, name_key, type, is_required, default_value, is_multiline),
      UPDATE (name, name_key, is_required, default_value, is_multiline), DELETE
    ON TABLE crm.entity_custom_fields TO crm_app;

-- Check the complete effective matrix, including all objects from schema 000008.
DO $field_metadata_permissions$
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
            ('crm.entity_system_fields'::regclass, 'id entity_id system_key name name_key',
             'id entity_id system_key name name_key', 'name name_key', false, false),
            ('crm.entity_custom_fields'::regclass,
             'id entity_id code name name_key type is_required default_value is_multiline created_at',
             'id entity_id code name name_key type is_required default_value is_multiline',
             'name name_key is_required default_value is_multiline', false, true)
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
$field_metadata_permissions$;
