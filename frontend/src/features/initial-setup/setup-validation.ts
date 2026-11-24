export const inputFields = ['login', 'displayName', 'password', 'companyName', 'language', 'baseCurrency', 'timeZone'] as const;
export type InputField = typeof inputFields[number];
export type SetupInput = Record<InputField, string>;
export type FormField = InputField | 'confirmPassword';
export type Values = Record<FormField, string>;
export type Options = { languages: string[]; currencies: string[]; timeZones: string[] };

export const adminFields = ['login', 'displayName', 'password', 'confirmPassword'] as const;
export const companyFields = ['companyName', 'language', 'baseCurrency', 'timeZone'] as const;
export const fieldCodes = ['required', 'invalid_type', 'invalid_character', 'invalid_format', 'invalid_length', 'unsupported_value'] as const;
export type FieldCode = typeof fieldCodes[number];
export type Errors = Partial<Record<FormField, FieldCode | 'mismatch'>>;

export function emptyValues(): Values {
  return {
    login: '', displayName: '', password: '', confirmPassword: '',
    companyName: '', language: '', baseCurrency: '', timeZone: '',
  };
}

function allowedValues(field: 'language' | 'baseCurrency' | 'timeZone', options: Options) {
  switch (field) {
    case 'language': return options.languages;
    case 'baseCurrency': return options.currencies;
    case 'timeZone': return options.timeZones;
  }
}

export function validate(values: Values, options: Options, fields: readonly FormField[] = [...adminFields, ...companyFields]): Errors {
  const errors: Errors = {};
  for (const field of fields) {
    const raw = values[field];
    if (!raw) {
      errors[field] = 'required';
    } else if (/[\p{Cc}\p{Cs}]/u.test(raw)) {
      errors[field] = 'invalid_character';
    } else {
      switch (field) {
        case 'login':
          if (raw.length < 3 || raw.length > 64) errors[field] = 'invalid_length';
          else if (!/^[a-z0-9][a-z0-9._-]{2,63}$/.test(raw)) errors[field] = 'invalid_format';
          break;
        case 'displayName':
        case 'companyName': {
          const length = [...raw.normalize('NFC').trim()].length;
          if (!length || length > (field === 'displayName' ? 128 : 200)) errors[field] = 'invalid_length';
          break;
        }
        case 'password': {
          const value = raw.normalize('NFC');
          const length = [...value].length;
          if (length < 15 || length > 128 || new TextEncoder().encode(value).length > 512) errors[field] = 'invalid_length';
          break;
        }
        case 'confirmPassword':
          if (raw.normalize('NFC') !== values.password.normalize('NFC')) errors[field] = 'mismatch';
          break;
        default:
          if (!allowedValues(field, options).includes(raw)) errors[field] = 'unsupported_value';
      }
    }
  }
  return errors;
}

export function toInput(values: Values): SetupInput {
  return {
    login: values.login,
    displayName: values.displayName.normalize('NFC').trim(),
    password: values.password.normalize('NFC'),
    companyName: values.companyName.normalize('NFC').trim(),
    language: values.language,
    baseCurrency: values.baseCurrency,
    timeZone: values.timeZone,
  };
}

export function groupZones(zones: string[]) {
  const groups = new Map<string, string[]>();
  for (const zone of zones) {
    const boundary = zone.indexOf('/');
    const region = boundary < 0 ? 'Другие' : zone.slice(0, boundary);
    if (!groups.has(region)) groups.set(region, []);
    groups.get(region)!.push(zone);
  }
  return groups;
}
