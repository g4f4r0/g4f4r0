import coreEn from './texts/core.en.md';
import coreEs from './texts/core.es.md';
import customerServiceEn from './texts/customer-service.en.md';
import customerServiceEs from './texts/customer-service.es.md';
import hotelEn from './texts/hotel.en.md';
import hotelEs from './texts/hotel.es.md';
import type { Language } from '../brief/call-brief';
import { textVersion, type InstructionName, type InstructionSource } from './instruction-source';

const TEXTS: Record<InstructionName, Record<Language, string>> = {
  core: { en: coreEn, es: coreEs },
  hotel: { en: hotelEn, es: hotelEs },
  'customer-service': { en: customerServiceEn, es: customerServiceEs },
};

export const repoSource: InstructionSource = {
  load: async (name, language) => {
    const text = TEXTS[name][language];
    return { name, language, text, version: await textVersion(text), source: 'repo' };
  },
};
