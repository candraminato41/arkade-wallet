import { decode } from 'light-bolt11-decoder';
import type { InvoiceFacts } from '@arkade-os/swap';

// Facts the swap SDK checks against the solver's claims. The decoder reports
// millisatoshis, converted to sats here.
export function decodeInvoice(raw: string): InvoiceFacts {
  const decoded = decode(raw);
  const amountSection = decoded.sections.find((s) => s.name === 'amount');
  const paymentHashSection = decoded.sections.find((s) => s.name === 'payment_hash');
  const timestampSection = decoded.sections.find((s) => s.name === 'timestamp');

  if (!amountSection || typeof amountSection.value !== 'string') {
    throw new Error('Lightning invoice has no amount - zero-amount invoices are not supported');
  }
  if (!paymentHashSection || typeof paymentHashSection.value !== 'string') {
    throw new Error('Lightning invoice has no payment hash');
  }
  if (!timestampSection || typeof timestampSection.value !== 'number') {
    throw new Error('Lightning invoice has no timestamp');
  }

  // Everything downstream (quote, fee, the swap SDK's check) counts whole
  // sats, so an amount with a millisat remainder must be refused here
  // rather than floored into a smaller invoice than the payer was shown.
  let amountMsat: bigint;
  try {
    amountMsat = BigInt(amountSection.value);
  } catch {
    throw new Error('Lightning invoice amount is invalid');
  }
  if (amountMsat % 1000n !== 0n) {
    throw new Error('Lightning invoice amount is not a whole number of sats - not supported');
  }
  const amountSats = Number(amountMsat / 1000n);
  if (!Number.isSafeInteger(amountSats) || amountSats <= 0) {
    throw new Error('Lightning invoice amount is invalid');
  }

  return {
    raw,
    paymentHash: paymentHashSection.value.toLowerCase(),
    amountSats,
    expiresAt: timestampSection.value + decoded.expiry,
  };
}
