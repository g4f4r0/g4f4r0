import type { CountryCode } from 'libphonenumber-js/max';

export interface Rate {
  landline: number;
  mobile: number;
  company?: number;
}

export type CallerOrigin = 'US' | 'EEA';

export interface CallLimits {
  ratesUsdPerMinute: Record<CallerOrigin, Partial<Record<CountryCode, Rate>>>;
  maxConcurrentCalls: number;
  maxCallsPerDay: number;
  maxMinutesPerCall: number;
  maxSpendPerDayUsd: number;
}

export const CALL_LIMITS: CallLimits = {
  // Highest ordinary row per cell of Telnyx's public elastic-sip-outbound price list, read on 1 January 2027.
  // Telnyx charges by caller ID as well as destination. A country missing here cannot be called.
  ratesUsdPerMinute: {
    US: {
      ES: { landline: 0.4001, mobile: 0.0433 },
      GB: { landline: 0.0043, mobile: 0.0731, company: 0.4856 },
      NL: { landline: 0.0421, mobile: 0.0251, company: 0.4939 },
      BE: { landline: 0.0772, mobile: 0.4282 },
      US: { landline: 0.07, mobile: 0.07 },
    },
    EEA: {
      ES: { landline: 0.0118, mobile: 0.0392 },
      GB: { landline: 0.0043, mobile: 0.0731, company: 0.4856 },
      NL: { landline: 0.0046, mobile: 0.0156, company: 0.0901 },
      BE: { landline: 0.0554, mobile: 0.0554 },
      US: { landline: 0.07, mobile: 0.07 },
    },
  },
  maxConcurrentCalls: 4,
  maxCallsPerDay: 20,
  maxMinutesPerCall: 45,
  maxSpendPerDayUsd: 10,
};
