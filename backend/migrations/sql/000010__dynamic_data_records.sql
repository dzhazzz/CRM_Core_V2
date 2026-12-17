ALTER TABLE crm.entities
    ADD COLUMN last_record_id integer NOT NULL DEFAULT 0,
    ADD CONSTRAINT entities_last_record_id_nonnegative_ck CHECK (last_record_id >= 0);

CREATE TABLE crm.entity_records (
    entity_id uuid NOT NULL REFERENCES crm.entities(id) ON DELETE RESTRICT,
    id integer NOT NULL,
    state text NOT NULL,
    created_at timestamptz,
    updated_at timestamptz,
    created_by uuid REFERENCES crm.users(id) ON DELETE RESTRICT,
    updated_by uuid REFERENCES crm.users(id) ON DELETE RESTRICT,
    deleted_at timestamptz,
    deleted_by uuid REFERENCES crm.users(id) ON DELETE RESTRICT,
    field_values jsonb,

    PRIMARY KEY (entity_id, id),
    CONSTRAINT entity_records_positive_id_ck CHECK (id > 0),
    CONSTRAINT entity_records_state_ck CHECK (
        CASE
            WHEN state IN ('live', 'deleted') THEN
                created_at IS NOT NULL AND updated_at IS NOT NULL
                AND created_by IS NOT NULL AND updated_by IS NOT NULL
                AND field_values IS NOT NULL AND jsonb_typeof(field_values) = 'object'
                AND CASE state
                    WHEN 'live' THEN deleted_at IS NULL AND deleted_by IS NULL
                    ELSE deleted_at IS NOT NULL AND deleted_by IS NOT NULL
                END
            WHEN state = 'purged' THEN
                created_at IS NULL AND updated_at IS NULL
                AND created_by IS NULL AND updated_by IS NULL
                AND deleted_at IS NULL AND deleted_by IS NULL
                AND field_values IS NULL
            ELSE false
        END
    )
);

CREATE TABLE crm.entity_record_assignees (
    entity_id uuid NOT NULL,
    record_id integer NOT NULL,
    user_id uuid NOT NULL REFERENCES crm.users(id) ON DELETE RESTRICT,

    PRIMARY KEY (entity_id, record_id, user_id),
    FOREIGN KEY (entity_id, record_id)
        REFERENCES crm.entity_records(entity_id, id) ON DELETE CASCADE
);

CREATE INDEX entity_record_assignees_user_entity_record_idx
    ON crm.entity_record_assignees USING btree (user_id, entity_id, record_id);

GRANT SELECT (last_record_id), UPDATE (last_record_id)
    ON TABLE crm.entities TO crm_app;

GRANT SELECT (entity_id, id, state, created_at, updated_at, created_by, updated_by,
              deleted_at, deleted_by, field_values),
      INSERT (entity_id, id, state, created_at, updated_at, created_by, updated_by,
              deleted_at, deleted_by, field_values),
      UPDATE (state, updated_at, updated_by, deleted_at, deleted_by, field_values), DELETE
    ON TABLE crm.entity_records TO crm_app;

GRANT SELECT (entity_id, record_id, user_id),
      INSERT (entity_id, record_id, user_id), DELETE
    ON TABLE crm.entity_record_assignees TO crm_app;

-- Check the complete effective matrix, preserving all schema 000009 privileges except the declared additions.
DO $dynamic_data_permissions$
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
            ('crm.entities'::regclass, 'id code name name_key description last_record_id',
             'id code name name_key description', 'name name_key description last_record_id', false, true),
            ('crm.entity_system_fields'::regclass, 'id entity_id system_key name name_key',
             'id entity_id system_key name name_key', 'name name_key', false, false),
            ('crm.entity_custom_fields'::regclass,
             'id entity_id code name name_key type is_required default_value is_multiline created_at',
             'id entity_id code name name_key type is_required default_value is_multiline',
             'name name_key is_required default_value is_multiline', false, true),
            ('crm.entity_records'::regclass,
             'entity_id id state created_at updated_at created_by updated_by deleted_at deleted_by field_values',
             'entity_id id state created_at updated_at created_by updated_by deleted_at deleted_by field_values',
             'state updated_at updated_by deleted_at deleted_by field_values', false, true),
            ('crm.entity_record_assignees'::regclass, 'entity_id record_id user_id',
             'entity_id record_id user_id', '', false, true)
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
$dynamic_data_permissions$;
