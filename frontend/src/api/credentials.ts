const invalidCharacter = /[\p{Cc}\p{Cs}]/u;

export function loginError(login: string) {
  if (!login) return 'required';
  if (invalidCharacter.test(login)) return 'invalid_character';
  if (login.length < 3 || login.length > 64) return 'invalid_length';
  if (!/^[a-z0-9][a-z0-9._-]{2,63}$/.test(login)) return 'invalid_format';
}

export function passwordError(password: string) {
  if (!password) return 'required';
  if (invalidCharacter.test(password)) return 'invalid_character';
  const normalized = password.normalize('NFC');
  const length = [...normalized].length;
  if (length < 15 || length > 128 || new TextEncoder().encode(normalized).length > 512) return 'invalid_length';
}
