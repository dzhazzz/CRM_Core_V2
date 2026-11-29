LOCK TABLE crm.installation_state, crm.users, crm.company,
    crm.settings, crm.auth_sessions IN ACCESS EXCLUSIVE MODE;

DO $preflight$
BEGIN
    IF (SELECT count(*) FROM crm.installation_state) <> 1
       OR NOT EXISTS (
           SELECT 1
           FROM crm.installation_state
           WHERE id = 1
             AND completed_at IS NULL
             AND first_admin_user_id IS NULL
             AND company_id IS NULL
       )
       OR EXISTS (SELECT 1 FROM crm.users)
       OR EXISTS (SELECT 1 FROM crm.company)
       OR EXISTS (SELECT 1 FROM crm.settings)
       OR EXISTS (SELECT 1 FROM crm.auth_sessions) THEN
        RAISE EXCEPTION 'Migration 000003 requires a clean, unconfigured installation';
    END IF;
END;
$preflight$;

-- To canonicalize a raw parameter for insertion or lookup, use the same
-- PostgreSQL expression as users_email_check with $1::text in place of email.
ALTER TABLE crm.users
    DROP COLUMN display_name RESTRICT,
    ADD COLUMN last_name text NOT NULL,
    ADD COLUMN first_name text NOT NULL,
    ADD COLUMN middle_name text,
    ADD COLUMN email text COLLATE pg_catalog."C" NOT NULL,
    ADD COLUMN position text,
    ADD COLUMN phone text COLLATE pg_catalog."C",
    ADD COLUMN telegram text,
    ADD COLUMN whatsapp text,
    ADD COLUMN max text,
    ADD COLUMN role text COLLATE pg_catalog."C" NOT NULL,
    ADD COLUMN last_login_at timestamptz,
    ADD CONSTRAINT users_last_name_check
        CHECK (btrim(last_name) <> '' AND char_length(last_name) <= 100),
    ADD CONSTRAINT users_first_name_check
        CHECK (btrim(first_name) <> '' AND char_length(first_name) <= 100),
    ADD CONSTRAINT users_middle_name_check
        CHECK (btrim(middle_name) <> '' AND char_length(middle_name) <= 100),
    ADD CONSTRAINT users_email_check CHECK (
        char_length(email) BETWEEN 3 AND 254
        AND email ~ '^[^@]+@[^@]+$'
        AND email !~ U&'[[:space:]\0085\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]'
        AND email = (
            normalize(lower(normalize(email, NFC) COLLATE pg_catalog."und-x-icu"), NFC)
            COLLATE pg_catalog."C"
        )
    ),
    ADD CONSTRAINT users_position_check
        CHECK (btrim(position) <> '' AND char_length(position) <= 100),
    ADD CONSTRAINT users_phone_check
        CHECK (phone ~ '^[+][1-9][0-9]{1,14}$'),
    ADD CONSTRAINT users_telegram_check CHECK (btrim(telegram) <> ''),
    ADD CONSTRAINT users_whatsapp_check CHECK (btrim(whatsapp) <> ''),
    ADD CONSTRAINT users_max_check CHECK (btrim(max) <> ''),
    ADD CONSTRAINT users_role_check CHECK (role IN ('client_admin', 'user'));

CREATE UNIQUE INDEX users_email_uidx ON crm.users (email COLLATE pg_catalog."C");

GRANT SELECT (last_name, first_name, middle_name),
      INSERT (last_name, first_name, middle_name, email, position,
              phone, telegram, whatsapp, max, role),
      UPDATE (last_login_at)
ON TABLE crm.users TO crm_app;

REVOKE SELECT, INSERT ON TABLE crm.auth_sessions FROM crm_app;

GRANT SELECT (user_id, auth_version, token_digest, expires_at),
      INSERT (user_id, auth_version, token_digest, expires_at)
ON TABLE crm.auth_sessions TO crm_app;

CREATE TABLE crm.files (
    id uuid PRIMARY KEY,
    avatar_user_id uuid NOT NULL,
    media_type text NOT NULL DEFAULT 'image/webp',
    size_bytes integer NOT NULL,
    sha256 bytea NOT NULL,
    created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT files_avatar_user_unique UNIQUE (avatar_user_id),
    CONSTRAINT files_avatar_user_fk
        FOREIGN KEY (avatar_user_id) REFERENCES crm.users (id)
        ON UPDATE RESTRICT ON DELETE RESTRICT,
    CONSTRAINT files_media_type_check CHECK (media_type = 'image/webp'),
    CONSTRAINT files_size_check CHECK (size_bytes BETWEEN 1 AND 1048576),
    CONSTRAINT files_sha256_check CHECK (octet_length(sha256) = 32)
);

REVOKE ALL PRIVILEGES ON TABLE crm.files FROM PUBLIC, crm_app;

GRANT SELECT (id, avatar_user_id, media_type, size_bytes, sha256),
      INSERT (id, avatar_user_id, size_bytes, sha256)
ON TABLE crm.files TO crm_app;

-- Assert DEC-053 before the migration plan records version 3.
-- The plan also runs validate-roles.sql in this transaction.
DO $permissions$
DECLARE
    app oid := 'crm_app'::regrole;
    owner_role oid := 'crm_owner'::regrole;
    expected record;
    operation record;
BEGIN
    IF NOT has_schema_privilege(app, 'crm', 'USAGE')
       OR has_schema_privilege(app, 'crm', 'USAGE WITH GRANT OPTION')
       OR has_schema_privilege(app, 'crm_meta', 'USAGE')
       OR has_database_privilege(app, current_database(), 'CONNECT WITH GRANT OPTION')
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
                     -- A global default row may retain stock PUBLIC privileges.
                     SELECT 1
                     FROM aclexplode(acldefault(
                         CASE WHEN d.defaclobjtype = 'S' THEN 's'::"char" ELSE d.defaclobjtype END,
                         owner_role
                     )) stock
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
            ('crm.users'::regclass, 'id login last_name first_name middle_name status password_hash auth_version',
             'id login last_name first_name middle_name email position phone telegram whatsapp max password_hash role',
             'auth_version last_login_at', false, false),
            ('crm.company'::regclass, '', 'id name', '', false, false),
            ('crm.settings'::regclass, '', 'company_id language_tag base_currency time_zone', '', false, false),
            ('crm.installation_state'::regclass, 'id first_admin_user_id company_id completed_at',
             '', 'first_admin_user_id company_id', false, false),
            ('crm.auth_sessions'::regclass, 'user_id auth_version token_digest expires_at',
             'user_id auth_version token_digest expires_at', 'auth_version token_digest expires_at', false, true),
            ('crm.files'::regclass, 'id avatar_user_id media_type size_bytes sha256',
             'id avatar_user_id size_bytes sha256', '', false, false),
            ('crm.schema_version'::regclass, 'version', '', '', true, false),
            ('crm_meta.schema_migrations'::regclass, '', '', '', false, false)
        ) AS matrix(relation, readable, insertable, writable, select_table, delete_table)
    LOOP
        IF NOT EXISTS (
               SELECT 1 FROM pg_class
               WHERE oid = expected.relation AND relowner = owner_role
           ) OR EXISTS (
               SELECT 1 FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
               WHERE c.oid = expected.relation AND a.grantee = 0
           ) OR EXISTS (
               SELECT 1 FROM pg_attribute c CROSS JOIN LATERAL aclexplode(c.attacl) a
               WHERE c.attrelid = expected.relation AND a.grantee = 0
           ) THEN
            RAISE EXCEPTION 'Unexpected owner or PUBLIC privileges on %', expected.relation;
        END IF;

        FOR operation IN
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
            IF has_table_privilege(app, expected.relation, operation.privilege) <> operation.table_allowed
               OR has_table_privilege(app, expected.relation, operation.privilege || ' WITH GRANT OPTION')
               OR (operation.columns IS NOT NULL AND EXISTS (
                   SELECT 1
                   FROM pg_attribute c
                   WHERE c.attrelid = expected.relation AND c.attnum > 0 AND NOT c.attisdropped
                     AND (
                         has_column_privilege(app, expected.relation, c.attnum, operation.privilege)
                             <> (c.attname::text = ANY(string_to_array(operation.columns, ' ')))
                         OR has_column_privilege(app, expected.relation, c.attnum,
                                                 operation.privilege || ' WITH GRANT OPTION')
                     )
               )) THEN
                RAISE EXCEPTION 'Unexpected crm_app privilege % on %', operation.privilege, expected.relation;
            END IF;
        END LOOP;
    END LOOP;
END;
$permissions$;
