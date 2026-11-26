ALTER TABLE crm.users
    ADD COLUMN auth_version bigint NOT NULL DEFAULT 1,
    ADD CONSTRAINT users_auth_version_check CHECK (auth_version > 0);

CREATE TABLE crm.auth_sessions (
    user_id uuid PRIMARY KEY,
    auth_version bigint NOT NULL,
    token_digest bytea NOT NULL UNIQUE,
    expires_at timestamptz NOT NULL,
    CONSTRAINT auth_sessions_user_fk FOREIGN KEY (user_id)
        REFERENCES crm.users (id) ON UPDATE RESTRICT ON DELETE RESTRICT,
    CONSTRAINT auth_sessions_auth_version_check CHECK (auth_version > 0),
    CONSTRAINT auth_sessions_token_digest_length_check CHECK (octet_length(token_digest) = 32)
);

CREATE INDEX auth_sessions_expires_at_idx ON crm.auth_sessions (expires_at);

GRANT SELECT (id, login, display_name, status, password_hash, auth_version),
    UPDATE (auth_version) ON crm.users TO crm_app;

GRANT SELECT, INSERT, DELETE,
    UPDATE (auth_version, token_digest, expires_at) ON crm.auth_sessions TO crm_app;
