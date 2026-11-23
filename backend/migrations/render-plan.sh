#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C
umask 077

fail() {
    printf 'Migration bundle: %s\n' "$*" >&2
    exit 1
}

[[ $# == 1 ]] || fail 'usage: bash render-plan.sh bootstrap|check|apply'
mode=$1
case "$mode" in
    bootstrap) login=postgres ;;
    check|apply) login=crm_migrator ;;
    *) fail 'expected bootstrap, check or apply' ;;
esac

bundle=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
[[ -d "$bundle/sql" && ! -L "$bundle/sql" ]] || fail 'missing or linked sql directory'
for file in manifest.tsv validate-roles.sql; do
    [[ -f "$bundle/$file" && ! -L "$bundle/$file" ]] || fail "missing or linked $file"
done

scratch=$(mktemp -d)
# All scratch files live in this private directory and have validated names.
cleanup() {
    rm -f -- "$scratch/"*
    rmdir -- "$scratch"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

cp -- "$bundle/manifest.tsv" "$bundle/validate-roles.sql" "$scratch/"
manifest=$scratch/manifest.tsv
cmp -s "$manifest" <(tr -d '\000\r' < "$manifest") || fail 'manifest must use text and LF'
[[ $(tail -c 1 -- "$manifest" | od -An -tu1 | tr -d '[:space:]') == 10 ]] ||
    fail 'manifest must end with LF'

declare -a names=() hashes=()
declare -A listed=()
{
    IFS= read -r header || fail 'missing manifest format'
    [[ $header == $'format\t1' ]] || fail 'unsupported manifest format'
    IFS= read -r last || fail 'missing final ID'
    [[ $last =~ ^last_id$'\t'([0-9]{6})$ ]] || fail 'invalid final ID'
    last_id=${BASH_REMATCH[1]}
    entry_pattern=$'^([0-9]{6})\t([0-9]{6}__[a-z][a-z0-9]*(_[a-z0-9]+)*\\.sql)\t([0-9a-f]{64})$'

    while IFS= read -r entry; do
        [[ $entry =~ $entry_pattern ]] || fail 'invalid migration row'
        id=${BASH_REMATCH[1]} name=${BASH_REMATCH[2]} sha=${BASH_REMATCH[4]}
        printf -v expected '%06d' "${#names[@]}"
        [[ $id == "$expected" && $name == "$id"__* ]] ||
            fail "expected consecutive ID $expected and matching filename"
        [[ $id != 000000 || $name == 000000__prepare_migration_history.sql ]] ||
            fail 'unexpected bootstrap filename'
        [[ -f "$bundle/sql/$name" && ! -L "$bundle/sql/$name" ]] || fail "missing or linked $name"

        # Hash, validate and encode the same captured bytes.
        snapshot=$scratch/$name
        cp -- "$bundle/sql/$name" "$snapshot"
        checksum=$(sha256sum -- "$snapshot")
        [[ ${checksum%% *} == "$sha" ]] || fail "SHA-256 mismatch for $name"
        [[ -s $snapshot ]] || fail "empty SQL file $name"
        cmp -s "$snapshot" <(tr -d '\000\r' < "$snapshot") || fail "non-text bytes or CR in $name"
        [[ $(head -c 3 -- "$snapshot") != $'\xEF\xBB\xBF' ]] || fail "UTF-8 BOM in $name"
        iconv -f UTF-8 -t UTF-8 "$snapshot" >/dev/null || fail "invalid UTF-8 in $name"

        names+=("$name")
        hashes+=("$sha")
        listed[$name]=1
    done
} < "$manifest"

[[ ${#names[@]} -eq $((10#$last_id + 1)) ]] || fail "missing expected last migration $last_id"
shopt -s nullglob dotglob
for file in "$bundle/sql/"*; do
    name=${file##*/}
    [[ -n ${listed[$name]+listed} ]] || fail "unlisted entry in sql/: $name"
done
shopt -u nullglob dotglob

emit_manifest_rows() {
    local index separator=''
    for index in "${!names[@]}"; do
        printf "%s        (%d, '%s', '%s')" "$separator" "$index" "${names[$index]}" "${hashes[$index]}"
        separator=$',\n'
    done
    printf '\n'
}

emit_history_check() {
    cat <<'SQL'
DO $history$
BEGIN
    IF NOT EXISTS (SELECT FROM crm_meta.schema_migrations) OR EXISTS (
        WITH expected(version, filename, sha256) AS (VALUES
SQL
    emit_manifest_rows
    cat <<'SQL'
        ), applied AS (
            SELECT version, filename, sha256, row_number() OVER (ORDER BY applied_order) - 1 AS position
            FROM crm_meta.schema_migrations
        )
        SELECT FROM applied a
        LEFT JOIN expected e ON e.version = a.position
        WHERE a.version IS DISTINCT FROM e.version
           OR a.filename IS DISTINCT FROM e.filename
           OR a.sha256 IS DISTINCT FROM e.sha256
    ) THEN
        RAISE EXCEPTION 'Migration history is not an exact prefix of this bundle (ID, order, filename or SHA-256)';
    END IF;
END;
$history$;
SELECT max(version) AS crm_current FROM crm_meta.schema_migrations \gset
\echo Current version (numeric ID): :crm_current
SQL
    cat <<'SQL'
SELECT lpad(version::text, 6, '0') AS pending_id, filename
FROM (VALUES
SQL
    emit_manifest_rows
    cat <<'SQL'
) AS expected(version, filename, sha256)
WHERE version > :crm_current ORDER BY version;
SQL
}

emit_body() {
    local index=$1 encoded
    encoded=$(base64 -w0 -- "$scratch/${names[$index]}")
    printf '\\echo Applying %s\n' "${names[$index]}"
    cat <<'SQL'
SELECT clock_timestamp() AS crm_started \gset
\set VERBOSITY sqlstate
SQL
    printf 'DO $crm_migration$ BEGIN EXECUTE convert_from(decode('\''%s'\'', '\''base64'\''), '\''UTF8'\''); END; $crm_migration$;\n' "$encoded"
    printf '\\set VERBOSITY terse\n'
}

emit_history_row() {
    local index=$1
    printf "INSERT INTO crm_meta.schema_migrations (version, filename, sha256, applied_at, duration_ms)\n"
    printf "VALUES (%d, '%s', '%s', clock_timestamp(),\n" "$index" "${names[$index]}" "${hashes[$index]}"
    printf "        greatest(0, floor(extract(epoch FROM clock_timestamp() - :'crm_started'::timestamptz) * 1000)::bigint));\n"
}

cat <<'SQL'
\set ON_ERROR_STOP on
\set ON_ERROR_ROLLBACK off
\set ECHO none
\set VERBOSITY terse
\encoding UTF8
SET search_path TO pg_catalog;
SET statement_timeout TO '5min';
SET lock_timeout TO '5s';
SET idle_in_transaction_session_timeout TO '60s';
SQL
printf "SELECT current_database() = :'crm_db' AND session_user = '%s' AND current_user = session_user\n" "$login"
cat <<'SQL'
    AND current_setting('server_version_num')::integer BETWEEN 170000 AND 179999
    AND current_setting('server_encoding') = 'UTF8' AS crm_target_ok \gset
\if :crm_target_ok
\else
DO $$ BEGIN RAISE EXCEPTION 'Wrong target database, login, PostgreSQL major version or database encoding'; END; $$;
\endif
-- The same database-scoped session key is used by all three modes.
SELECT pg_try_advisory_lock(1129467213, 1) AS crm_locked \gset
\if :crm_locked
\else
DO $$ BEGIN RAISE EXCEPTION 'CRM migration lock is held by another session'; END; $$;
\endif
SELECT EXISTS (
    SELECT FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'crm_meta' AND c.relname = 'schema_migrations'
) AS crm_has_history \gset
SQL

if [[ $mode == bootstrap ]]; then
    cat <<'SQL'
\if :crm_has_history
BEGIN READ ONLY;
SQL
    cat "$scratch/validate-roles.sql"
    emit_history_check
    cat <<'SQL'
COMMIT;
\else
BEGIN;
DO $fresh$
BEGIN
    IF EXISTS (SELECT FROM pg_roles WHERE rolname IN ('crm_owner', 'crm_migrator'))
       OR EXISTS (SELECT FROM pg_namespace
                  WHERE nspname NOT IN ('pg_catalog', 'pg_toast', 'information_schema', 'public')
                    AND nspname !~ '^pg_(temp|toast_temp)_[0-9]+$')
       OR EXISTS (SELECT FROM pg_depend
                  WHERE refclassid = 'pg_namespace'::regclass
                    AND refobjid = 'public'::regnamespace)
       OR EXISTS (SELECT FROM pg_extension WHERE extname <> 'plpgsql')
       OR EXISTS (SELECT FROM pg_event_trigger)
       OR EXISTS (SELECT FROM pg_publication)
       OR EXISTS (SELECT FROM pg_subscription WHERE subdbid =
                   (SELECT oid FROM pg_database WHERE datname = current_database()))
       OR EXISTS (SELECT FROM pg_largeobject_metadata) THEN
        RAISE EXCEPTION 'Bootstrap requires a clean database and no pre-existing migration roles';
    END IF;
END;
$fresh$;
SQL
    emit_body 0
    cat "$scratch/validate-roles.sql"
    printf 'SET LOCAL ROLE crm_owner;\n'
    emit_history_row 0
    printf 'COMMIT;\n\\echo Bootstrap committed.\n\\endif\n'
else
    cat <<'SQL'
\if :crm_has_history
\else
DO $$ BEGIN RAISE EXCEPTION 'Migration history is missing. Verify the database and run bootstrap as postgres for a clean installation'; END; $$;
\endif
BEGIN READ ONLY;
SET LOCAL ROLE crm_owner;
SQL
    cat "$scratch/validate-roles.sql"
    emit_history_check
    printf 'COMMIT;\n'

    if [[ $mode == apply ]]; then
        for index in "${!names[@]}"; do
            [[ $index != 0 ]] || continue
            printf 'SELECT :crm_current < %d AS crm_pending \\gset\n\\if :crm_pending\n' "$index"
            printf 'BEGIN;\nSET LOCAL ROLE crm_owner;\n'
            emit_body "$index"
            cat "$scratch/validate-roles.sql"
            emit_history_row "$index"
            printf 'COMMIT;\n\\echo Committed %s\n\\endif\n' "${names[$index]}"
        done
    fi
fi

printf 'SELECT pg_advisory_unlock(1129467213, 1) AS crm_lock_released;\n'
