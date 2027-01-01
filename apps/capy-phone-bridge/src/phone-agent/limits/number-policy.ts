import { parsePhoneNumberFromString, type CountryCode, type NumberType } from 'libphonenumber-js/max';
import type { CallerOrigin, CallLimits, Rate } from './call-limits';

export type NumberCheck = { ok: true; country: CountryCode; line: keyof Rate } | { ok: false; error: string };

const LANDLINE = new Set<NumberType>(['FIXED_LINE', 'FIXED_LINE_OR_MOBILE']);
const COMPANY_NUMBERS: Partial<Record<CountryCode, NumberType[]>> = { GB: ['UAN'], NL: ['UAN', 'VOIP'] };
const EEA = new Set<CountryCode>(['BE', 'DE', 'ES', 'FR', 'IE', 'IT', 'NL', 'PT']);
const EMERGENCY = new Set(['000', '061', '062', '080', '085', '091', '092', '100', '101', '110', '111', '112', '911', '933', '999']);

export function checkNumber(number: string): NumberCheck {
  const parsed = parsePhoneNumberFromString(number);
  const national = parsed?.nationalNumber ?? '';
  if (EMERGENCY.has(national) || EMERGENCY.has(`0${national}`)) return { ok: false, error: 'emergency numbers are never called' };
  if (!parsed?.isValid() || !parsed.country) return { ok: false, error: 'the number is not a valid phone number, or it is a short or special number' };
  const type = parsed.getType();
  if (type === 'MOBILE') return { ok: true, country: parsed.country, line: 'mobile' };
  if (LANDLINE.has(type)) return { ok: true, country: parsed.country, line: 'landline' };
  if (COMPANY_NUMBERS[parsed.country]?.includes(type)) return { ok: true, country: parsed.country, line: 'company' };
  return { ok: false, error: `${(type ?? 'special').toLowerCase().replace(/_/g, ' ')} numbers are blocked because their price is special` };
}

const originOf = (callerId: string): CallerOrigin | null => {
  const country = parsePhoneNumberFromString(callerId)?.country;
  if (country === 'US') return 'US';
  return country && EEA.has(country) ? 'EEA' : null;
};

export type RateCheck = { ok: true; usdPerMinute: number } | { ok: false; error: string };

export function rateFor(number: string, callerId: string, limits: CallLimits): RateCheck {
  const check = checkNumber(number);
  if (!check.ok) return check;
  const origin = originOf(callerId);
  if (!origin) return { ok: false, error: 'no prices are known for this caller ID' };
  const usdPerMinute = limits.ratesUsdPerMinute[origin][check.country]?.[check.line];
  if (usdPerMinute === undefined) return { ok: false, error: `calls to ${check.country} are not allowed` };
  return { ok: true, usdPerMinute };
}
