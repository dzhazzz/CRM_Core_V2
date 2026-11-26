export function validateLogin(value: string): 'invalid_character' | 'invalid_length' | 'invalid_format' | undefined {
  if (/[\p{Cc}\p{Cs}]/u.test(value)) return 'invalid_character';
  if (value.length < 3 || value.length > 64) return 'invalid_length';
  if (!/^[a-z0-9][a-z0-9._-]{2,63}$/.test(value)) return 'invalid_format';
}

export function normalizePassword(value: string): { value: string } | { code: 'invalid_character' | 'invalid_length' } {
  if (/[\p{Cc}\p{Cs}]/u.test(value)) return { code: 'invalid_character' };
  const normalized = value.normalize('NFC');
  const length = [...normalized].length;
  if (length < 15 || length > 128 || Buffer.byteLength(normalized, 'utf8') > 512) {
    return { code: 'invalid_length' };
  }
  return { value: normalized };
}
