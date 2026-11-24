import { FormField } from '../../ui/FormField';
import type { StepProps } from './AdminStep';
import { fieldMessage, hints, labels } from './messages.ru';
import { companyFields, groupZones } from './setup-validation';
import type { Options } from './setup-validation';

const regionNames: Record<string, string> = {
  Africa: 'Африка', America: 'Америка', Antarctica: 'Антарктида', Arctic: 'Арктика',
  Asia: 'Азия', Atlantic: 'Атлантика', Australia: 'Австралия', Europe: 'Европа',
  Indian: 'Индийский океан', Pacific: 'Тихий океан',
};
const currencyNames = new Intl.DisplayNames(['ru'], { type: 'currency' });

export function CompanyStep({ values, errors, change, options }: StepProps & { options: Options }) {
  return companyFields.map((field) => {
    const error = errors[field];
    return (
      <FormField key={field} id={field} label={labels[field]} hint={hints[field]} error={error && fieldMessage(field, error)}>
        {(attributes) => field === 'companyName' ? (
          <input {...attributes} required autoComplete="organization" value={values[field]}
            onChange={(event) => change(field, event.currentTarget.value)} />
        ) : (
          <select {...attributes} required value={values[field]} onChange={(event) => change(field, event.currentTarget.value)}>
            <option value="">Выберите из списка</option>
            {field === 'language' && options.languages.map((language) => <option key={language} value={language}>{language === 'ru' ? 'Русский' : language}</option>)}
            {field === 'baseCurrency' && options.currencies.map((currency) => {
              const name = /^[A-Z]{3}$/.test(currency) ? currencyNames.of(currency) : undefined;
              return <option key={currency} value={currency}>{name && name !== currency ? `${currency} — ${name}` : currency}</option>;
            })}
            {field === 'timeZone' && [...groupZones(options.timeZones)].map(([region, zones]) => (
              <optgroup key={region} label={regionNames[region] ?? region}>
                {zones.map((zone) => <option key={zone}>{zone}</option>)}
              </optgroup>
            ))}
          </select>
        )}
      </FormField>
    );
  });
}
