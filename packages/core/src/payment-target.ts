import { BIP21, isValidArkAddress, isBtcAddress, isLightningInvoice, isLnurl } from '@arkade-os/sdk';

export type PaymentRail = 'ark' | 'onchain' | 'lightning';

export interface PaymentTarget {
  rail: PaymentRail;
  /** Exactly what the rail's send path should be handed - prefixes stripped. */
  target: string;
  /** Sats carried by a BIP21 URI, when it has an `amount=`. */
  amountSats?: number;
  /** Shown to the user when the input was ambiguous and we picked a rail. */
  note?: string;
}

export type PaymentTargetResult =
  | { ok: true; target: PaymentTarget }
  | { ok: false; reason: string };

function fail(reason: string): PaymentTargetResult {
  return { ok: false, reason };
}

// Picks the send rail from whatever was pasted. Classification only: each
// rail's send path still validates network and amount.
export function classifyPaymentTarget(raw: string): PaymentTargetResult {
  const trimmed = raw.trim();
  if (!trimmed) return fail('Enter an address or invoice');

  if (/^bitcoin:/i.test(trimmed)) return classifyBip21(trimmed);

  if (isValidArkAddress(trimmed)) return { ok: true, target: { rail: 'ark', target: trimmed } };

  if (/^(lightning:)?lno1/i.test(trimmed)) {
    return fail('BOLT12 offers (lno1…) are not supported yet - ask for a BOLT11 invoice (starts with lnbc)');
  }

  if (isLightningInvoice(trimmed)) {
    // The BOLT11 decoder doesn't accept the lightning: prefix.
    return { ok: true, target: { rail: 'lightning', target: trimmed.replace(/^lightning:/i, '') } };
  }

  if (isBtcAddress(trimmed)) return { ok: true, target: { rail: 'onchain', target: trimmed } };

  if (isLnurl(trimmed)) return fail('LNURL and Lightning addresses are not supported yet');

  return fail("Not an Arkade address, Bitcoin address, or Lightning invoice");
}

// The receive screen's one QR for Arkade, in Arkade's own format
// (bitcoin:<boarding>?ark=<ark>): an Ark-aware wallet pays the Ark address,
// any other wallet pays the boarding address onchain.
export function createUnifiedReceiveUri(boardingAddress: string, arkAddress: string): string {
  return BIP21.create({ address: boardingAddress, ark: arkAddress });
}

// A BIP21 URI can carry both; Ark is preferred.
function classifyBip21(uri: string): PaymentTargetResult {
  let parsed: ReturnType<typeof BIP21.parse>;
  try {
    parsed = BIP21.parse(uri);
  } catch {
    return fail('Could not read that payment URI');
  }

  // BIP21.amountSats rounds to whole sats: amount=0.000000015 (1.5 sats)
  // would silently fill the amount field with 1, and a sub-sat amount
  // with 0. Refuse a URI amount that is not a positive whole number of
  // sats instead of paying a different amount than the URI asked for.
  // (An unparseable amount= is dropped by the SDK parser and stays
  // dropped: no amount is filled and the user types their own. An
  // amount=0 is treated the same way, like a missing amount. BIP21's
  // grammar is *digit [ "." *digit ], so ".001" and "1." are valid.)
  let amountSats: number | undefined;
  if (typeof parsed.params.amount === 'number') {
    const rawAmount = new URLSearchParams(uri.slice(uri.indexOf('?') + 1)).get('amount') ?? '';
    const match = /^(\d*)(?:\.(\d*))?$/.exec(rawAmount);
    const int = match?.[1] ?? '';
    const frac = match?.[2] ?? '';
    const exactSats = match
      ? BigInt(int || '0') * 100_000_000n + BigInt((frac + '00000000').slice(0, 8))
      : 0n;
    if (!match || (!int && !frac) || /[^0]/.test(frac.slice(8)) || exactSats > BigInt(Number.MAX_SAFE_INTEGER)) {
      return fail('That payment URI amount is not a positive whole number of sats');
    }
    if (exactSats > 0n) amountSats = Number(exactSats);
  }
  const ark = typeof parsed.params.ark === 'string' ? parsed.params.ark : undefined;
  const address = typeof parsed.params.address === 'string' ? parsed.params.address : undefined;

  if (ark && isValidArkAddress(ark)) {
    return {
      ok: true,
      target: {
        rail: 'ark',
        target: ark,
        amountSats,
        note: address ? 'This request also had an onchain address; using the Ark one.' : undefined,
      },
    };
  }

  if (address && isBtcAddress(address)) {
    return { ok: true, target: { rail: 'onchain', target: address, amountSats } };
  }

  return fail('That payment URI has no usable address');
}
