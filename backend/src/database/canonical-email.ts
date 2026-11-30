import type { QueryExecutor } from './database.service.js';

export async function canonicalEmail(database: QueryExecutor, raw: string) {
  const { rows: [row] } = await database.query<{ email: string; length: number; valid: boolean }>(
    String.raw`
    SELECT email, char_length(email) AS length,
           (email ~ '^[^@]+@[^@]+$'
            AND email !~ U&'[[:space:]\0085\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]') AS valid
    FROM (
      SELECT normalize(lower(normalize($1::text, NFC) COLLATE pg_catalog."und-x-icu"), NFC)
        COLLATE pg_catalog."C" AS email
    ) AS canonical`, [raw]);
  return row;
}
