import { adminFields, companyFields, emptyValues } from './setup-validation';
import type { Errors, FormField, Options, Values } from './setup-validation';
import type { ErrorCode } from './setup-api';

type Phase = 'status' | 'options' | 'editing' | 'validating' | 'posting' | 'error' |
  'reconciling' | 'unconfirmed' | 'resume' | 'success' | 'completed' | 'offline';
type Step = 'admin' | 'company';
type Focus = { target: FormField | 'heading' | 'notice' };
export type State = {
  phase: Phase; step: Step; values: Values; options?: Options; errors: Errors;
  message?: ErrorCode; focus?: Focus;
};

type Action =
  | { type: 'phase'; phase: 'options' | 'validating' | 'posting' | 'reconciling' }
  | { type: 'reset' }
  | { type: 'ready'; options: Options; deviceZone: string }
  | { type: 'change'; field: FormField; value: string }
  | { type: 'step'; step: Step }
  | { type: 'error'; errors: Errors; message?: ErrorCode }
  | { type: 'uncertain' }
  | { type: 'reconciled'; canResume: boolean }
  | { type: 'resume' }
  | { type: 'finish'; phase: 'success' | 'completed' }
  | { type: 'offline'; message: ErrorCode };

export function initialState(): State {
  return { phase: 'status', step: 'admin', values: emptyValues(), errors: {} };
}

export function reducer(state: State, action: Action): State {
  switch (action.type) {
    case 'reset': return initialState();
    case 'phase': return { ...state, phase: action.phase, message: undefined };
    case 'ready': {
      const { options, deviceZone } = action;
      return {
        ...initialState(), phase: 'editing', options, focus: { target: 'heading' },
        values: {
          ...emptyValues(),
          language: options.languages.length === 1 && options.languages[0] === 'ru' ? 'ru' : '',
          timeZone: options.timeZones.includes(deviceZone) ? deviceZone : '',
        },
      };
    }
    case 'change': return {
      ...state, values: { ...state.values, [action.field]: action.value },
      errors: { ...state.errors, [action.field]: undefined,
        ...(action.field === 'password' && { confirmPassword: undefined }) },
    };
    case 'step': return { ...state, step: action.step, phase: 'editing', message: undefined, focus: { target: 'heading' } };
    case 'error': {
      const target = [...adminFields, ...companyFields].find((field) => action.errors[field]);
      return {
        ...state, phase: 'error', errors: action.errors, message: action.message,
        step: target ? (adminFields.some((field) => field === target) ? 'admin' : 'company') : state.step,
        focus: { target: target ?? 'notice' },
      };
    }
    case 'uncertain': return {
      ...state, phase: 'reconciling', errors: {}, message: undefined,
      values: { ...state.values, password: '', confirmPassword: '' }, focus: { target: 'heading' },
    };
    case 'reconciled': return {
      ...state, phase: action.canResume ? 'resume' : 'unconfirmed', focus: { target: 'heading' },
    };
    case 'resume': return state.phase === 'resume' ? {
      ...state, step: 'admin', phase: 'editing', focus: { target: 'password' },
    } : state;
    case 'finish': return { ...initialState(), phase: action.phase, focus: { target: 'heading' } };
    case 'offline': return { ...initialState(), phase: 'offline', message: action.message, focus: { target: 'heading' } };
  }
}
