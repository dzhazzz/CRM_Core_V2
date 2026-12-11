import { HttpException } from '@nestjs/common';

const statuses = {
  invalid_request: 400,
  invalid_json: 400,
  duplicate_field: 400,
  permission_denied: 403,
  entity_not_found: 404,
  method_not_allowed: 405,
  request_timeout: 408,
  entity_code_conflict: 409,
  entity_name_conflict: 409,
  entity_has_records: 409,
  entity_has_dependencies: 409,
  payload_too_large: 413,
  unsupported_media_type: 415,
  validation_failed: 422,
  entity_operation_failed: 500,
  permission_unavailable: 503,
  entities_unavailable: 503,
  entity_outcome_unknown: 503,
} as const;

export type FieldError = {
  field: 'name' | 'code' | 'description';
  code: 'required' | 'invalid_type' | 'invalid_characters' | 'invalid_format' | 'too_long' | 'immutable';
};

export class EntityFailure extends HttpException {
  constructor(readonly code: keyof typeof statuses, fields?: readonly FieldError[]) {
    super({ error: fields ? { code, fields } : { code } }, statuses[code]);
  }
}
