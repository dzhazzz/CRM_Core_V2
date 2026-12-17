import { once } from 'node:events';
import type { ServerResponse } from 'node:http';
import { DatabaseFailure } from '../database/database.service.js';
import type { QueryExecutor } from '../database/database.service.js';
import type { RawRequestOperation } from '../security/raw-http.js';
import { EntityFailure } from './entities-errors.js';
import type { RecordPart } from './records.sql.js';
import { invalidRecordQuery } from './records-validation.js';

const listLimit = 16_777_216;
type WriteChunk = (chunk: string) => Promise<void>;

export async function serializeRecordResult(client: QueryExecutor, operation: RawRequestOperation,
  pageSize: number | undefined, write: WriteChunk) {
  let first = true;
  let recordId: number | undefined;
  let hasAssignee = false;
  let hasField = false;
  let page = 1;
  let total = 0;
  for (;;) {
    const { rows } = await client.query<RecordPart>('FETCH FORWARD 16 FROM dde_result');
    const chunks: string[] = [];
    for (const row of rows) {
      if (first) {
        first = false;
        if (!row.entity_exists) throw new EntityFailure('entity_not_found');
        if (!row.valid_fields) invalidRecordQuery();
        if (row.id === null && pageSize === undefined) throw new EntityFailure('record_not_found');
        page = row.page;
        total = Number(row.total);
        if (pageSize !== undefined) chunks.push('{"items":[');
      }
      if (row.id === null) continue;
      if (row.kind === 1) {
        if (recordId !== undefined) {
          if (!hasAssignee) throw new DatabaseFailure('query_failed');
          chunks.push(hasField ? '}},' : '],"fieldValues":{}},');
        }
        recordId = row.id;
        hasAssignee = hasField = false;
        const summary = row.data;
        summary.createdAt = new Date(summary.createdAt).toISOString();
        summary.updatedAt = new Date(summary.updatedAt).toISOString();
        chunks.push(JSON.stringify(summary).slice(0, -1), ',"assignees":[');
      } else if (row.kind === 2) {
        if (hasAssignee) chunks.push(',');
        chunks.push(JSON.stringify(row.data));
        hasAssignee = true;
      } else if (row.kind === 3) {
        chunks.push(hasField ? ',' : '],"fieldValues":{', JSON.stringify(row.key), ':', JSON.stringify(row.data));
        hasField = true;
      } else {
        throw new DatabaseFailure('query_failed');
      }
    }
    operation.check();
    if (chunks.length) await write(chunks.join(''));
    if (rows.length < 16) break;
  }
  if (first || (recordId !== undefined && !hasAssignee)) throw new DatabaseFailure('query_failed');
  await client.query('CLOSE dde_result');
  const endRecord = recordId === undefined ? '' : hasField ? '}}' : '],"fieldValues":{}}';
  const endPage = pageSize === undefined ? '' : '],' + JSON.stringify({ page, pageSize, total }).slice(1);
  await write(endRecord + endPage);
}

export async function bufferRecordList(client: QueryExecutor, operation: RawRequestOperation, pageSize: number) {
  const chunks: string[] = [];
  let size = 0;
  await serializeRecordResult(client, operation, pageSize, async chunk => {
    size += Buffer.byteLength(chunk, 'utf8');
    if (size > listLimit) throw new EntityFailure('record_list_limit_exceeded');
    chunks.push(chunk);
  });
  return chunks;
}

export function writeRecordChunk(response: ServerResponse, operation: RawRequestOperation): WriteChunk {
  return async chunk => {
    operation.check();
    if (!response.headersSent) response.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (!response.write(chunk)) await once(response, 'drain', { signal: operation.signal });
    operation.check();
  };
}
