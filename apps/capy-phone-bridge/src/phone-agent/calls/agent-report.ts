import { plainText, redactCards } from '../text/plain-text';
import type { AgentReport } from './call-state';

const MAX = 600;

const str = (value: unknown, max = MAX): string | undefined => {
  const text = typeof value === 'string' ? redactCards(plainText(value)).slice(0, max) : '';
  return text || undefined;
};

export function parseReport(args: Record<string, unknown>): AgentReport | null {
  const outcome = str(args.outcome, 40);
  const summary = str(args.summary);
  if (!outcome || !summary) return null;
  const price = typeof args.agreed_price === 'string' ? Number(args.agreed_price.replace(',', '.')) : args.agreed_price;
  const currency = str(args.currency, 3)?.toUpperCase();
  const agreedDate = str(args.agreed_date, 60);
  const contactName = str(args.contact_name, 120);
  const reference = str(args.reference, 120);
  return {
    outcome,
    summary,
    ...(typeof price === 'number' && Number.isFinite(price) && args.agreed_price !== '' ? { agreedPrice: price } : {}),
    ...(currency && /^[A-Z]{3}$/.test(currency) ? { currency } : {}),
    ...(agreedDate ? { agreedDate } : {}),
    ...(contactName ? { contactName } : {}),
    ...(reference ? { reference } : {}),
    openPoints: (Array.isArray(args.open_points) ? args.open_points : []).map(p => str(p, 300)).filter((p): p is string => Boolean(p)).slice(0, 10),
  };
}
