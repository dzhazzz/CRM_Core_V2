import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { FormField } from '../../ui/FormField';
import { callingCodes } from './phone-codes';
import flagSheet from './phone-flags.svg';

const names = new Intl.DisplayNames(['ru'], { type: 'region' });
const countries = Object.entries(callingCodes)
  .map(([id, code]) => ({ id, code: `+${code}`, name: names.of(id) ?? id }))
  .sort((a, b) => a.name.localeCompare(b.name, 'ru'));
const searchText = (value: string) => value.trim().toLocaleLowerCase('ru').replaceAll('ё', 'е');

function Flag({ region }: { region: string }) {
  return <svg className="setup-phone-flag" aria-hidden="true" viewBox="0 0 512 512">
    <use href={`${flagSheet}#${region.toLowerCase()}`} />
  </svg>;
}

type Props = { number: string; region: string; error?: string; countryName?: boolean; onNumber: (value: string) => void; onRegion: (id: string) => void };

export function PhoneField({ number, region, error, countryName, onNumber, onRegion }: Props) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const current = countries.find(country => country.id === region);
  const codeDescription = current && !countryName ? 'setup-phone-code' : undefined;
  const term = searchText(query);
  const matches = countries.filter(country => searchText(country.name).includes(term) ||
    country.code.startsWith(term) || country.code.slice(1).startsWith(term));
  const optionId = matches[active] && `setup-country-${matches[active].id}`;

  useEffect(() => {
    if (!open) return;
    search.current?.focus();
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [open]);

  useEffect(() => {
    if (open && optionId) document.getElementById(optionId)?.scrollIntoView({ block: 'nearest' });
  }, [open, optionId]);

  function close() {
    setOpen(false);
    trigger.current?.focus();
  }

  function select(id: string) {
    onRegion(id);
    close();
  }

  function navigate(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (matches.length) setActive((active + (event.key === 'ArrowDown' ? 1 : matches.length - 1)) % matches.length);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (matches[active]) select(matches[active].id);
    }
  }

  return <FormField id="phone" label="Телефон" error={error} required={false}>
    {attributes => (
      <div className="setup-phone" ref={root}
        onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}>
        <div className="setup-phone-control" data-invalid={Boolean(error)}>
          <button type="button" className="setup-phone-trigger" ref={trigger}
            aria-label={current ? `Выбрать страну: ${current.name} (${current.code})` : 'Выбрать страну'}
            aria-expanded={open} aria-controls={open ? 'setup-country-search' : undefined}
            onClick={() => {
              if (open) return close();
              setQuery('');
              setActive(current ? countries.indexOf(current) : 0);
              setOpen(true);
            }}>
            {current && !countryName ? <Flag region={current.id} />
              : <span className="setup-phone-country">{current ? `${current.name} ${current.code}` : 'Страна'}</span>}
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none">
              <path d="m4 6 4 4 4-4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
          {codeDescription && <span className="setup-phone-code" id={codeDescription}>{current?.code}</span>}
          <input {...attributes} aria-describedby={[codeDescription, attributes['aria-describedby']].filter(Boolean).join(' ') || undefined}
            type="tel" autoComplete={current ? 'tel-national' : 'tel'}
            placeholder={current ? (countryName ? 'Номер' : undefined) : 'Международный номер'} value={number}
            onChange={event => onNumber(event.currentTarget.value)} />
        </div>
        {open && <div className="setup-country-menu">
          <input id="setup-country-search" ref={search} type="text" role="combobox"
            aria-label="Поиск по названию страны или телефонному коду" aria-autocomplete="list" aria-expanded="true"
            aria-controls="setup-country-list" aria-activedescendant={optionId}
            placeholder="Название страны или код" value={query} onKeyDown={navigate}
            onChange={event => { setQuery(event.currentTarget.value); setActive(0); }} />
          <ul id="setup-country-list" role="listbox" aria-label="Страны и телефонные коды">
            {matches.map((country, index) => <li key={country.id} id={`setup-country-${country.id}`}
              role="option" aria-selected={country.id === region} data-active={index === active}
              onMouseDown={event => event.preventDefault()} onClick={() => select(country.id)}>
              <Flag region={country.id} />
              <span>{country.name}</span>
              <span className="setup-country-code">{country.code}</span>
            </li>)}
          </ul>
          {!matches.length && <p role="status">Страны не найдены.</p>}
        </div>}
      </div>
    )}
  </FormField>;
}
