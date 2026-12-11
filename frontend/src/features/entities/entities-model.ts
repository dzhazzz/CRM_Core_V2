import { entityLetter, entityMark, entityNameSeparator } from './unicode-17-name';
import { normalizeNfc17 } from './unicode-17-nfc';

export type EntityDraft = { name: string; code: string; description: string };
export type EntityField = keyof EntityDraft;
export type FieldErrors = Partial<Record<EntityField, string>>;
export type EntityInput = { name: string; code: string; description: string | null };
export type EntityChange = Partial<Pick<EntityInput, 'name' | 'description'>>;

export const pageSizes = [10, 25, 50, 100] as const;
export type PageSize = (typeof pageSizes)[number];

const horizontalSpace = /[\u0020\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]+/gu;
const blankDescription = /^[\u0020\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\n\t]*$/u;
const disallowedDescription = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\uD800-\uDFFF]/u;
const russian = 'абвгдеёжзийклмнопрстуфхцчшщъыьэюя';
const transliteration = [
  'a', 'b', 'v', 'g', 'd', 'e', 'yo', 'zh', 'z', 'i', 'y', 'k', 'l', 'm', 'n', 'o', 'p',
  'r', 's', 't', 'u', 'f', 'kh', 'ts', 'ch', 'sh', 'shch', '', 'y', '', 'e', 'yu', 'ya',
];
const russianMapping = new Map(
  [...russian].flatMap((char, index) => [[char, transliteration[index]], [char.toUpperCase(), transliteration[index]]]),
);

export function isEntityCode(code: string): boolean {
  return code.length <= 64 && /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$(?![\s\S])/.test(code);
}

export function suggestEntityCode(name: string): string {
  const suggested = [...normalizeNfc17(name)]
    .map(char => russianMapping.get(char) ?? (/^[a-z0-9]$/i.test(char) ? char.toLowerCase() : '_'))
    .join('').replace(/_+/g, '_').replace(/^_|_$/g, '');
  return (/^[0-9]/.test(suggested) ? 'e_' + suggested : suggested).slice(0, 64).replace(/_$/, '');
}

export function normalizeEntityName(name: string): string {
  return normalizeNfc17(name.replace(horizontalSpace, ' ').replace(/^ | $/g, ''));
}

export function normalizeEntityDescription(description: string): string | null {
  const lines = description.replace(/\r\n?/g, '\n');
  return blankDescription.test(lines) ? null : lines;
}

function validNameCharacters(value: string): boolean {
  let followsLetter = false;
  for (const char of value) {
    if (entityLetter.test(char)) followsLetter = true;
    else if (entityNameSeparator.test(char)) followsLetter = false;
    else if (!followsLetter || !entityMark.test(char)) return false;
  }
  return true;
}

export function validateEntityDraft(draft: EntityDraft, creating: boolean): FieldErrors {
  const errors: FieldErrors = {};
  const name = normalizeEntityName(draft.name);
  const description = normalizeEntityDescription(draft.description);
  if (!validNameCharacters(draft.name)) errors.name = 'invalid_characters';
  else if (!name) errors.name = 'required';
  else if ([...name].length > 128) errors.name = 'too_long';

  if (creating && !isEntityCode(draft.code)) {
    errors.code = !draft.code ? 'required' : draft.code.length > 64 ? 'too_long' : 'invalid_format';
  }
  if (description && disallowedDescription.test(description)) errors.description = 'invalid_characters';
  else if (description && [...description].length > 2_000) errors.description = 'too_long';
  return errors;
}

export function changedEntityFields(draft: EntityDraft, baseline: EntityInput): EntityChange {
  const changes: EntityChange = {};
  if (normalizeEntityName(draft.name) !== baseline.name) changes.name = draft.name;
  const description = normalizeEntityDescription(draft.description);
  if (description !== baseline.description) changes.description = description;
  return changes;
}
