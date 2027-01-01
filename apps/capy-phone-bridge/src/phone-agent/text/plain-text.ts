const CARD = /(?:\d[ .-]?){12,18}\d/g;

const passesLuhn = (digits: string): boolean =>
  [...digits].reverse().reduce((sum, d, i) => {
    const n = Number(d) * (i % 2 ? 2 : 1);
    return sum + (n > 9 ? n - 9 : n);
  }, 0) % 10 === 0;

export const hasCardNumber = (text: string): boolean => (text.match(CARD) ?? []).some(m => passesLuhn(m.replace(/\D/g, '')));

export const redactCards = (text: string): string => text.replace(CARD, m => (passesLuhn(m.replace(/\D/g, '')) ? '[card number removed]' : m));

// Telnyx expands {{...}} in everything it speaks or reads, including stored secrets.
export const plainText = (text: string, keepLines = false): string => {
  const safe = text.replace(/\{{2,}|\}{2,}/g, ' ');
  return (keepLines ? safe : safe.replace(/\s+/g, ' ')).trim();
};
