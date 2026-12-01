"use client";

import { useEffect, useRef, useState } from "react";

export type ProgressStep = {
  label: string;
  /** shown under the label while this step is the active one */
  detail?: string;
  /**
   * How long this step usually takes, in seconds. The bar eases towards the end of the step and
   * slows down as it gets close, so it keeps moving without ever claiming the step is finished.
   */
  expectedSeconds?: number;
};

type Props = {
  steps: ProgressStep[];
  /** index of the step in progress. Pass steps.length when everything is done. */
  activeIndex: number;
  /** mark the active step as failed (stops the bar) */
  failed?: boolean;
  title: string;
  subtitle?: string;
  /** shown when something is slower than usual; the caller decides when */
  hint?: string | null;
  /** show a running m:ss timer under the bar */
  showTimer?: boolean;
  /** optional action under the hint (e.g. "Continue in background") */
  footer?: React.ReactNode;
};

const fmt = (s: number) =>
  `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;

export default function PaymentProgress({
  steps,
  activeIndex,
  failed,
  title,
  subtitle,
  hint,
  showTimer,
  footer,
}: Props) {
  const done = activeIndex >= steps.length;
  const [now, setNow] = useState(() => Date.now());
  const mountedAt = useRef(Date.now());
  const stepStartedAt = useRef(Date.now());

  // restart the within-step easing whenever the active step changes
  useEffect(() => {
    stepStartedAt.current = Date.now();
  }, [activeIndex]);

  useEffect(() => {
    if (done || failed) return;
    const t = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(t);
  }, [done, failed]);

  const perStep = 100 / steps.length;
  let pct = 100;
  if (!done) {
    const step = steps[Math.min(activeIndex, steps.length - 1)];
    const tau = Math.max(step.expectedSeconds ?? 4, 1) * 1000;
    const elapsed = now - stepStartedAt.current;
    // 1 - e^(-t/tau): quick at first, then slows down; capped so a step never looks finished early
    const within = Math.min(1 - Math.exp(-elapsed / tau), 0.92);
    pct = Math.round((activeIndex + within) * perStep);
    pct = Math.max(pct, Math.round(activeIndex * perStep) + 2);
  }
  const totalSeconds = Math.floor((now - mountedAt.current) / 1000);

  return (
    <div
      className="w-full rounded-3xl border border-downy-100 bg-white p-5 shadow-sm"
      role="status"
      aria-live="polite"
    >
      <div className="text-center">
        <p className="text-base font-bold text-downy-900">{title}</p>
        {subtitle && <p className="mt-0.5 text-xs text-gray-500">{subtitle}</p>}
      </div>

      {/* progress bar */}
      <div
        className="mt-4 h-2 w-full overflow-hidden rounded-full bg-downy-50"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={failed ? undefined : pct}
      >
        <div
          className={`h-full rounded-full transition-[width] duration-500 ease-out ${
            failed ? "bg-red-400" : "bg-downy-600"
          }`}
          style={{ width: `${failed ? Math.max(pct, 8) : pct}%` }}
        />
      </div>
      {showTimer && !done && !failed && (
        <p className="mt-1.5 text-right text-[11px] tabular-nums text-gray-400">
          {fmt(totalSeconds)}
        </p>
      )}

      {/* steps */}
      <ol className="mt-3 space-y-3">
        {steps.map((step, i) => {
          const isDone = i < activeIndex || done;
          const isActive = i === activeIndex && !done;
          return (
            <li key={step.label} className="flex items-start gap-3">
              <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center">
                {isDone ? (
                  <span className="flex h-5 w-5 items-center justify-center rounded-full bg-downy-600">
                    <svg
                      viewBox="0 0 20 20"
                      className="h-3 w-3 text-white"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth={3}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      aria-hidden
                    >
                      <path d="M4 10.5l4 4 8-9" />
                    </svg>
                  </span>
                ) : isActive && failed ? (
                  <span className="flex h-5 w-5 items-center justify-center rounded-full bg-red-500 text-[11px] font-bold text-white">
                    !
                  </span>
                ) : isActive ? (
                  <span className="h-5 w-5 animate-spin rounded-full border-2 border-downy-600 border-t-transparent motion-reduce:animate-none" />
                ) : (
                  <span className="h-2.5 w-2.5 rounded-full bg-gray-200" />
                )}
              </span>
              <div className="min-w-0 flex-1">
                <p
                  className={`text-[13px] leading-5 ${
                    isActive
                      ? "font-semibold text-gray-900"
                      : isDone
                        ? "font-medium text-gray-600"
                        : "text-gray-400"
                  }`}
                >
                  {step.label}
                </p>
                {isActive && step.detail && (
                  <p className="text-[11px] leading-4 text-gray-500">
                    {step.detail}
                  </p>
                )}
              </div>
            </li>
          );
        })}
      </ol>

      {hint && !done && !failed && (
        <p className="mt-4 rounded-2xl bg-amber-50 px-3.5 py-2.5 text-[11px] leading-4 text-amber-800">
          {hint}
        </p>
      )}
      {footer}
    </div>
  );
}