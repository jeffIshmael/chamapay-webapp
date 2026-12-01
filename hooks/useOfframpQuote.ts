"use client";

import { useEffect, useRef, useState } from "react";
import { getOfframpQuote, type OfframpQuote } from "@/lib/pretiumService";

/**
 * True while the quote has more than `marginMs` left before it expires,
 * so it is still safe to show and to send back to /elementpay/offramp.
 *
 * NOTE: OfframpQuote needs `expiresAt: string` (the backend already sends it).
 */
export const isQuoteFresh = (q: OfframpQuote | null, marginMs = 8_000) =>
  !!q && Date.parse(q.expiresAt) - Date.now() > marginMs;

interface Options {
  token: string | null | undefined;
  /** false = do not quote (modal closed, amount out of range, over balance, phone not valid...) */
  enabled: boolean;
  /** KES the user typed */
  kesAmount: number;
  /** "07XXXXXXXX" once the number is valid, otherwise "" */
  phoneLocal: string;
  debounceMs?: number;
  /** how many times an unused quote is silently renewed before it is left to expire */
  maxRenewals?: number;
}

/** A renewed quote may cost at most this much more USDC than the one the user was shown. */
const MAX_SILENT_INCREASE = 1.005;

/**
 * Real, binding Element Pay quote for the typed amount.
 * - waits `debounceMs` after the last change before calling the API
 * - clears the previous quote immediately, so a stale number is never shown
 * - ignores responses that arrive after the inputs changed
 * - renews an unused quote ~10s before it expires, so a user who reads the confirm dialog for a
 *   while still confirms against a fresh quote (fast path on the server) instead of a re-price.
 *   A renewal that would cost the user more than 0.5% extra USDC is NOT swapped in silently: the
 *   old quote is left to expire and the server's RATE_CHANGED flow asks the user to re-confirm.
 */
export function useOfframpQuote({
  token,
  enabled,
  kesAmount,
  phoneLocal,
  debounceMs = 500,
  maxRenewals = 4,
}: Options) {
  const [quote, setQuote] = useState<OfframpQuote | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const quoteRef = useRef<OfframpQuote | null>(null);
  const renewals = useRef(0);

  useEffect(() => {
    quoteRef.current = quote;
  }, [quote]);

  // 1) Quote for the typed amount + number
  useEffect(() => {
    setQuote(null);
    quoteRef.current = null;
    setError("");
    renewals.current = 0;

    if (!enabled || !token || !(kesAmount > 0)) {
      setLoading(false);
      return;
    }

    let cancelled = false;
    setLoading(true);

    const timer = setTimeout(async () => {
      try {
        const q = await getOfframpQuote(token, kesAmount.toFixed(2), phoneLocal);
        if (cancelled) return;
        if (!q.success) setError(q.error || "Could not get a quote. Try again.");
        else setQuote(q);
      } catch {
        if (!cancelled) setError("Could not get a quote. Try again.");
      } finally {
        if (!cancelled) setLoading(false);
      }
    }, debounceMs);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [enabled, token, kesAmount, phoneLocal, debounceMs]);

  // 2) Silent renewal of an unused quote
  useEffect(() => {
    if (!quote || !enabled || !token || renewals.current >= maxRenewals) return;

    let cancelled = false;
    const ms = Date.parse(quote.expiresAt) - Date.now() - 10_000;
    const timer = setTimeout(async () => {
      renewals.current += 1;
      try {
        const q = await getOfframpQuote(token, kesAmount.toFixed(2), phoneLocal);
        if (cancelled || !q.success) return;
        const old = quoteRef.current;
        const oldGross = Number(old?.usdc?.gross);
        const newGross = Number(q.usdc?.gross);
        const acceptable =
          !old ||
          !Number.isFinite(oldGross) ||
          !Number.isFinite(newGross) ||
          newGross <= oldGross * MAX_SILENT_INCREASE;
        if (acceptable) setQuote(q);
      } catch {
        /* keep the current quote; the server re-prices if it expires */
      }
    }, Math.max(ms, 1_000));

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [quote, enabled, token, kesAmount, phoneLocal, maxRenewals]);

  // setQuote is exposed so the modal can replace the quote after a RATE_CHANGED response
  return { quote, setQuote, loading, error };
}