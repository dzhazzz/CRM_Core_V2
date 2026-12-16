import { unicode17CaseFolding } from '../../../../backend/src/entities/unicode-17-case-folding';
import { isEntityCode, normalizeEntityName, validateEntityDraft } from './entities-model';
import { normalizeNfc17, normalizeNfd17 } from './unicode-17-nfc';

export const systemCodes = ['id', 'created_at', 'updated_at', 'created_by', 'updated_by', 'assignees'] as const;
export const fieldTypeLabels = {
  integer: 'Целое число', timestamptz: 'Дата и время', user_uuid: 'Пользователь',
  user_uuid_list: 'Список пользователей', string: 'Строка',
} as const;

export type SystemFieldSummary = {
  id: string; name: string; code: typeof systemCodes[number];
  type: Exclude<keyof typeof fieldTypeLabels, 'string'>; isRequired: true;
};
export type CustomFieldSummary = { id: string; name: string; code: string; type: 'string'; isRequired: boolean };
export type FieldList = { systemFields: SystemFieldSummary[]; customFields: CustomFieldSummary[] };
type Settings = { defaultValue: string | null; isMultiline: boolean };
export type FieldDetail = (SystemFieldSummary & { isSystem: true }) | (CustomFieldSummary & Settings & { isSystem: false });
export type FieldDraft = { name: string; code: string; isRequired: boolean; defaultValue: string; isMultiline: boolean };
export type FieldChange = Partial<Omit<FieldDraft, 'code' | 'defaultValue'> & { defaultValue: string | null }>;
export type FieldInput = Required<FieldChange> & { code: string; type: 'string' };
export type FieldParameter = keyof FieldDraft | 'type';
export type FieldErrors = Partial<Record<FieldParameter, string>>;
export const emptyFieldDraft: FieldDraft = { name: '', code: '', isRequired: false, defaultValue: '', isMultiline: false };

const space = /[\u0009-\u000d\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/u;
const controls = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\ud800-\udfff]/u;
export const lineBreak = /[\r\n\u2028\u2029]/u;

function trimSpaces(value: string) {
  let first = 0, last = value.length;
  while (first < last && space.test(value[first])) first++;
  while (last > first && space.test(value[last - 1])) last--;
  return value.slice(first, last);
}

export function foldFieldSearch(value: string): string {
  let folded = '';
  for (const scalar of normalizeNfd17(value)) {
    folded += unicode17CaseFolding.get(scalar.codePointAt(0)!) ?? scalar;
  }
  return normalizeNfc17(folded);
}

export function filterFields(list: FieldList, query: string): FieldList {
  const key = foldFieldSearch(trimSpaces(query));
  if (!key) return list;
  const matches = (field: SystemFieldSummary | CustomFieldSummary) =>
    foldFieldSearch(field.name).includes(key) || field.code.includes(key);
  return { systemFields: list.systemFields.filter(matches), customFields: list.customFields.filter(matches) };
}

export function isCustomFieldCode(value: string): boolean {
  return isEntityCode(value) && !systemCodes.some(code => code === value);
}

export function normalizeFieldDefault(value: string, multiline: boolean):
  { value: string | null } | { error: 'line_break' | 'invalid_characters' | 'too_long' } {
  if (!multiline && lineBreak.test(value)) return { error: 'line_break' };
  const lines = multiline ? value.replace(/\r\n|[\r\u2028\u2029]/gu, '\n') : value;
  if (controls.test(lines)) return { error: 'invalid_characters' };
  const normalized = trimSpaces(lines);
  if ([...normalized].length > 10_000) return { error: 'too_long' };
  return { value: normalized || null };
}

export function fieldDraftFrom(detail: FieldDetail): FieldDraft {
  const { name, code, isRequired } = detail;
  return { name, code, isRequired, defaultValue: detail.isSystem ? '' : detail.defaultValue ?? '',
    isMultiline: !detail.isSystem && detail.isMultiline };
}

export function validateFieldDraft(draft: FieldDraft, creating: boolean, system: boolean): FieldErrors {
  const { name, code } = validateEntityDraft({ ...draft, description: '' }, creating);
  const errors: FieldErrors = {};
  if (name) errors.name = name;
  if (code) errors.code = code;
  else if (creating && !isCustomFieldCode(draft.code)) errors.code = 'reserved';
  if (!system) {
    const result = normalizeFieldDefault(draft.defaultValue, draft.isMultiline);
    if ('error' in result) errors.defaultValue = result.error;
  }
  return errors;
}

export function changedFieldSettings(draft: FieldDraft, baseline: FieldDetail): FieldChange {
  const changes: FieldChange = {};
  if (normalizeEntityName(draft.name) !== baseline.name) changes.name = draft.name;
  if (baseline.isSystem) return changes;
  if (draft.isRequired !== baseline.isRequired) changes.isRequired = draft.isRequired;
  if (draft.isMultiline !== baseline.isMultiline) changes.isMultiline = draft.isMultiline;
  const normalized = normalizeFieldDefault(draft.defaultValue, draft.isMultiline);
  if ('value' in normalized && normalized.value !== baseline.defaultValue) changes.defaultValue = normalized.value;
  else if ('error' in normalized && draft.defaultValue !== (baseline.defaultValue ?? '')) changes.defaultValue = draft.defaultValue;
  return changes;
}
