const invalidCharacters = /[\p{Cc}\p{Cs}]/u;
type Code = 'invalid_character' | 'invalid_format' | 'invalid_length';

export function normalizeUserText(
  field: string, raw: string, maxLength?: number,
): { value: string } | { code: Code } {
  if (invalidCharacters.test(raw)) return { code: 'invalid_character' };
  const value = field === 'email' ? raw.trim() : raw.normalize('NFC').trim();
  if (value) {
    if (field === 'email' && !/^[^\s@]+@[^\s@]+$/u.test(value)) return { code: 'invalid_format' };
    if (field === 'phone' && !/^\+[1-9][0-9]{1,14}$/.test(value)) return { code: 'invalid_format' };
    if (maxLength !== undefined && [...value].length > maxLength) return { code: 'invalid_length' };
  }
  return { value };
}
