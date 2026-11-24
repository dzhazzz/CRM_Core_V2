export const setupOptions = {
  languages: ['ru'],
  currencies: ['EUR', 'RUB', 'USD'],
  timeZones: [...new Set([...Intl.supportedValuesOf('timeZone'), 'UTC'])].sort(),
} as const;
