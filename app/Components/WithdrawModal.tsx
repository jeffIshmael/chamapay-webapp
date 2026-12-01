"use client";

import { useEffect, useRef, useState } from "react";
import { Dialog } from "@headlessui/react";
import { FiX, FiCheck } from "react-icons/fi";
import Image from "next/image";
import { showToast } from "./Toast";
import { useAuth } from "@/app/context/AuthContext";
import {
  elementPayOfframp,
  getOfframpQuote,
  pollPretiumPaymentStatus,
  type OfframpQuote,
} from "@/lib/pretiumService";
import {
  formatPhoneDisplay,
  isValidKenyaPhone,
  normalizeKenyaPhoneLocal,
} from "@/lib/phoneUtils";
import MpesaConfirmDialog from "./MpesaConfirmDialog";
import PaymentProgress, { type ProgressStep } from "./PaymentProgress";
import { useUser } from "@/context/UserContext";
import { useRouter } from "next/navigation";
import { withCommas, stripCommas } from "@/utils/amountInputUtils";
import { usdcToKes } from "@/lib/kesMath";
// adjust this path to wherever you put the hook
import { useOfframpQuote, isQuoteFresh } from "@/hooks/useOfframpQuote";

type Step = "idle" | "verifying" | "processing" | "completed" | "failed";

const MIN_KES = 60;
const MAX_KES = 100000;
// Flat platform rate (must match CHAMAPAY_RATE on the backend) and the single withdrawal fee.
// The 2.5% covers Element Pay's exchange-rate spread and our own fee.
const DEFAULT_PLATFORM_RATE = 132; // KES per 1 USDC, used if the Wallet does not pass one
const FEE_PERCENT = 2.5;
const FEE_BPS = 250; // same 2.5%, in basis points (must match WITHDRAWAL_FEE_BPS on the backend)
const NETWORK = "Safaricom";
const KYC_ROUTE = "/Settings/verify";

const fmtKes = (n: number) =>
  n.toLocaleString("en-KE", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

export default function WithdrawModal({
  isOpen,
  onClose,
  balance,
  platformRate,
  onSuccess,
}: {
  isOpen: boolean;
  onClose: () => void;
  balance: number; // USDC
  /** KES per 1 USDC; pass the same value the Wallet uses so both screens agree (must equal CHAMAPAY_RATE on the server) */
  platformRate?: number;
  onSuccess?: () => void;
}) {
  const PLATFORM_RATE =
    platformRate && platformRate > 0 ? platformRate : DEFAULT_PLATFORM_RATE;
  const { token, isAuthenticated } = useAuth();
  const [phone, setPhone] = useState("");
  const [kes, setKes] = useState("");
  const [step, setStep] = useState<Step>("idle");
  // 0 = securing the funds (the request is in flight), 1 = paying out to M-Pesa (polling)
  const [payStage, setPayStage] = useState<0 | 1>(0);
  const [stageSecs, setStageSecs] = useState(0);
  const [showVerify, setShowVerify] = useState(false);
  const [verifyError, setVerifyError] = useState("");
  // identifies the current withdrawal, so a withdrawal the user sent to the background can finish
  // without touching the screen of a later one
  const runRef = useRef(0);
  const detachedRef = useRef<number | null>(null);
  const [receivedKes, setReceivedKes] = useState(0);
  const router = useRouter();
  const { needsKyc } = useUser();

  // USDC balance valued at the platform rate, ROUNDED DOWN to whole cents (same helper as the Wallet
  // and Send screens, so all three always agree and never overstate what can be withdrawn)
  const withdrawableKes = usdcToKes(balance, PLATFORM_RATE, "floor");
  const kesAmt = parseFloat(kes) || 0;
  // largest whole-KES amount that can be withdrawn (what MAX fills in)
  const maxWithdrawKes = Math.min(MAX_KES, Math.floor(withdrawableKes));
  // 2.5% of what the user typed is the transaction fee; the rest is what they receive
  // Computed in whole cents with half-up rounding, exactly like the server (withdrawalFeeCents)
  const kesCents = Math.round(kesAmt * 100);
  const feeCents = Math.floor((kesCents * FEE_BPS + 5000) / 10000);
  const feeKes = feeCents / 100;
  const receiveKes = (kesCents - feeCents) / 100;
  const phoneOk = isValidKenyaPhone(phone);
  const phoneLocal = phoneOk ? `0${normalizeKenyaPhoneLocal(phone)}` : "";

  const amountInRange =
    kesAmt >= MIN_KES &&
    kesAmt <= MAX_KES &&
    kesAmt <= withdrawableKes;

  // Real Element Pay quote for the typed amount. It is still needed to get the binding
  // quoteId / expectedUsdc, but the fee and receive amounts shown here are the flat 2.5%.
  // Fires ~500ms after the user stops typing; a changed phone number re-quotes too,
  // because the server only reuses a quote that was made for the same number. It only runs once the
  // number and amount are valid, so the quote on screen is always one the server can accept as-is.
  const {
    quote,
    setQuote,
    loading: quoteLoading,
    error: quoteError,
  } = useOfframpQuote({
    token,
    // A real provider quote requires approved KYC. Unverified users only see the
    // indicative fallback rate and are sent to verification instead.
    enabled: isOpen && !needsKyc && phoneOk && amountInRange,
    kesAmount: kesAmt,
    phoneLocal,
  });

  const quoteTooBig = !!quote && Number(quote.usdc.gross) > balance;

  const reset = () => {
    setPhone("");
    setKes("");
    setStep("idle");
    setPayStage(0);
    setShowVerify(false);
    setVerifyError("");
    setQuote(null);
    setReceivedKes(0);
  };

  const close = () => {
    if (step === "processing" || step === "verifying") return;
    reset();
    onClose();
  };

  const onKesChange = (v: string) => {
    // whole shillings only, like the deposit screen (no decimals in KES)
    if (v !== "" && !/^\d*$/.test(v)) return;
    setKes(v); // the quote hook clears and re-fetches on its own
  };

  const startWithdraw = async () => {
    if (!isAuthenticated || !token) {
      showToast("Please sign in", "warning");
      return;
    }
    if (kesAmt < MIN_KES) {
      showToast(`Minimum withdrawal is KES ${MIN_KES}`, "warning");
      return;
    }
    if (kesAmt > MAX_KES) {
      showToast(`Maximum is KES ${MAX_KES.toLocaleString()}`, "warning");
      return;
    }
    if (kesAmt > withdrawableKes) {
      showToast("Insufficient balance", "warning");
      return;
    }
    if (!isValidKenyaPhone(phone)) {
      showToast("Enter a valid M-Pesa number", "warning");
      return;
    }

    setVerifyError("");
    // The quote on screen is renewed in the background, so normally it is still fresh and the
    // confirm dialog opens instantly with no network call.
    if (quote && isQuoteFresh(quote)) {
      setShowVerify(true);
      return;
    }

    // Otherwise get a fresh one first (the dialog shows "refreshing" meanwhile)
    setShowVerify(true);
    setStep("verifying");
    try {
      const local = `0${normalizeKenyaPhoneLocal(phone)}`;
      const q = await getOfframpQuote(token, kesAmt.toFixed(2), local);
      if (!q.success) {
        setVerifyError(q.error || "Could not get a quote. Try again.");
        setStep("idle");
        return;
      }
      if (Number(q.usdc.gross) > balance) {
        setVerifyError("Insufficient balance");
        setStep("idle");
        return;
      }
      setQuote(q);
      setStep("idle");
    } catch {
      setVerifyError("Could not get a quote. Try again.");
      setStep("idle");
    }
  };

  const confirmWithdraw = async () => {
    if (!token || !quote) return;
    setShowVerify(false);
    setStep("processing");
    setPayStage(0);
    const myRun = ++runRef.current;
    detachedRef.current = null;
    const detached = () => detachedRef.current === myRun;
    try {
      const local = `0${normalizeKenyaPhoneLocal(phone)}`;
      const res = await elementPayOfframp(token, {
        kesAmount: kesAmt.toFixed(2),
        phoneNo: local,
        quoteId: quote.quoteId,
        expectedUsdc: quote.usdc.gross,
      });

      if (!res.success) {
        // the quote expired and the new price is noticeably higher: let the user re-confirm
        if (res.code === "RATE_CHANGED" && res.kes && res.usdc) {
          setQuote({ ...res, success: true } as OfframpQuote);
          setStep("idle");
          setShowVerify(true);
          showToast("The rate changed. Please review the new amount.", "warning");
          return;
        }
        throw new Error(res.error || "Failed to start withdrawal");
      }

      // funds are secured: from here the user is only waiting for M-Pesa
      if (!detached()) setPayStage(1);
      await pollPretiumPaymentStatus(res.transactionCode, token, () => {}, 90, 2000);

      const paidKes = res.kes?.receive ?? receiveKes;
      if (detached()) {
        // the user already left the screen: tell them here instead
        showToast(`KES ${fmtKes(paidKes)} sent to your M-Pesa`, "success");
        onSuccess?.();
        return;
      }
      setReceivedKes(paidKes);
      setStep("completed");
      onSuccess?.();
    } catch (e: unknown) {
      const err = e as {
        message?: string;
        error?: string;
        status?: string;
        details?: { message?: string };
      };
      if (detached()) {
        // finished (or failed) after the user went to the background: report it here and refresh
        showToast(
          err?.status === "timeout"
            ? "Still processing. Your M-Pesa and balance will update shortly."
            : err?.details?.message || err?.message || err?.error || "Withdrawal failed",
          err?.status === "timeout" ? "warning" : "error"
        );
        onSuccess?.();
        return;
      }
      if (err?.status === "timeout") {
        // Not a failure: the payout is still moving and the server will finish it (webhook, polling
        // fallback, sweeper). Refresh the balance and let the user go instead of showing "failed".
        showToast(
          "Still processing. Your M-Pesa and balance will update shortly.",
          "warning"
        );
        setStep("idle");
        onSuccess?.();
        reset();
        onClose();
        return;
      }
      setStep("failed");
      showToast(
        err?.details?.message ||
          err?.message ||
          err?.error ||
          "Withdrawal failed",
        "error"
      );
      setTimeout(() => setStep("idle"), 1500);
    }
  };

  // Let the user leave while M-Pesa finishes. The server completes the payout on its own (webhook +
  // polling fallback); the poll started above keeps running and reports the result with a toast.
  const continueInBackground = () => {
    detachedRef.current = runRef.current;
    showToast(
      "We'll finish your withdrawal in the background. Your balance will update shortly.",
      "warning"
    );
    onSuccess?.();
    reset();
    onClose();
  };

  // seconds in the current stage, to show a reassuring hint when something is slow
  useEffect(() => {
    setStageSecs(0);
    if (step !== "processing") return;
    const t = setInterval(() => setStageSecs((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [step, payStage]);

  // a reload while the request is in flight could leave a half-started withdrawal
  useEffect(() => {
    if (step !== "processing" || payStage !== 0) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [step, payStage]);

  const withdrawSteps: ProgressStep[] = [
    {
      label: "Securing your funds",
      detail: "Locking your rate and reserving the USDC",
      expectedSeconds: 8,
    },
    {
      label: "Sending to M-Pesa",
      detail: `KES ${fmtKes(receiveKes)} to ${formatPhoneDisplay(phone)}`,
      expectedSeconds: 20,
    },
  ];
  const slowHint =
    payStage === 0 && stageSecs >= 8
      ? "Securing your funds is taking a little longer than usual. Please keep this screen open and don't start another withdrawal."
      : payStage === 1 && stageSecs >= 25
        ? "M-Pesa is taking a little longer than usual. You can leave this screen: we'll finish the payout and update your balance."
        : null;

  const goVerify = () => {
    reset();
    onClose();
    router.push(KYC_ROUTE);
  };

  const busy = step === "processing" || step === "verifying";
  // Continue stays disabled until the real quote has arrived and fits the balance
  const canSubmit =
    !busy && phoneOk && amountInRange && !!quote && !quoteTooBig && !quoteLoading;
  const blockDismiss = () => {};

  return (
    <Dialog open={isOpen} onClose={blockDismiss} className="relative z-[100]">
      <div className="app-modal-layer !pointer-events-auto">
        <div className="app-modal-backdrop" aria-hidden="true" />
        <Dialog.Panel className="app-modal-sheet bg-downy-50 max-h-[92%] flex flex-col overflow-hidden">
          <div
            className="shrink-0 text-white px-4 pt-3 pb-4 rounded-t-3xl"
            style={{ backgroundColor: "#1a6b6b" }}
          >
            <div className="flex items-center justify-between min-h-[40px]">
              <div className="w-8" />
              <Dialog.Title className="text-[15px] font-bold flex items-center gap-2">
                Withdraw to
                <Image
                  src="/static/images/mpesa.png"
                  alt="M-Pesa"
                  width={55}
                  height={55}
                  className="rounded-md bg-white px-1"
                />
              </Dialog.Title>
              <button
                type="button"
                onClick={close}
                className="h-8 w-8 rounded-full bg-white/20 flex items-center justify-center"
                aria-label="Close"
              >
                <FiX size={16} />
              </button>
            </div>
            <div className="flex items-center justify-center gap-2 mt-3">
              <p className="text-[12px] text-white/85 font-medium">
                Cash out to your M-Pesa
              </p>
            </div>
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-4 py-4 space-y-3">
            {step === "completed" ? (
              <div className="bg-white rounded-2xl border border-downy-100 p-5 text-center">
                <div className="h-12 w-12 mx-auto mb-3 rounded-full bg-emerald-50 flex items-center justify-center">
                  <FiCheck className="text-emerald-500" size={26} />
                </div>
                <p className="text-[14px] font-bold text-gray-900">
                  Withdrawal successful
                </p>
                <p className="text-[12px] text-gray-500 mt-1">
                  KES {fmtKes(receivedKes)} sent to {formatPhoneDisplay(phone)}
                </p>
                <button
                  type="button"
                  onClick={() => {
                    reset();
                    onClose();
                  }}
                  className="mt-4 w-full py-3 rounded-xl text-[13px] font-bold text-white bg-downy-600 shadow-md shadow-downy-600/25"
                >
                  Done
                </button>
              </div>
            ) : (
              <>
                <div>
                  <label className="block text-[11px] font-semibold text-gray-600 mb-1.5">
                    M-Pesa number
                  </label>
                  <div className="flex overflow-hidden rounded-xl border border-gray-200 bg-white focus-within:ring-2 focus-within:ring-downy-500">
                    <span className="flex items-center px-3 bg-gray-50 border-r border-gray-200 text-[13px] font-bold text-gray-600">
                      +254
                    </span>
                    <input
                      type="tel"
                      inputMode="numeric"
                      value={phone}
                      onChange={(e) =>
                        setPhone(e.target.value.replace(/\D/g, "").slice(0, 9))
                      }
                      placeholder="7XX XXX XXX"
                      disabled={busy}
                      className="flex-1 min-w-0 px-3 py-2.5 text-[13px] outline-none"
                    />
                  </div>
                  {phone.length > 0 && !phoneOk && (
                    <p className="text-[11px] text-red-600 mt-1 font-medium">
                      Enter a complete M-Pesa number
                    </p>
                  )}
                </div>

                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <label className="text-[11px] font-semibold text-gray-600">
                      Amount (KES)
                    </label>
                    {/* <span className="text-[10px] font-semibold text-gray-400">
                      {`1 USDC = ${PLATFORM_RATE} KES`}
                    </span> */}
                  </div>
                  <div className="relative">
                    <input
                      type="text"
                      inputMode="numeric"
                      value={withCommas(kes)}
                      onChange={(e) => onKesChange(stripCommas(e.target.value))}
                      placeholder="500"
                      disabled={busy}
                      className="w-full rounded-xl border border-gray-200 px-3 py-2.5 pr-14 text-[15px] placeholder:text-gray-400/60 placeholder:font-normal font-bold outline-none focus:ring-2 focus:ring-downy-500"
                    />
                    <button
                      type="button"
                      disabled={busy || withdrawableKes <= 0}
                      onClick={() =>
                        onKesChange(
                          String(Math.min(MAX_KES, Math.floor(withdrawableKes)))
                        )
                      }
                      className="absolute right-2 top-1/2 -translate-y-1/2 text-[10px] font-bold text-downy-700 bg-downy-50 px-2 py-1 rounded-lg disabled:opacity-50"
                    >
                      MAX
                    </button>
                  </div>
                  <div className="flex justify-between items-center mt-1.5 gap-2">
                    <p className="text-[11px] text-gray-500">
                      Balance:{" "}
                      <span className="font-semibold text-gray-700">
                        {fmtKes(withdrawableKes)}
                      </span>{" "}
                      <span className="text-[10px]">KES</span>
                    </p>
                    <p className="text-[11px] text-gray-500">Min: {MIN_KES}</p>
                  </div>
                  {kesAmt > 0 &&
                    (kesAmt < MIN_KES ||
                      kesAmt > MAX_KES ||
                      kesAmt > withdrawableKes) && (
                      <p className="text-[11px] text-red-600 font-medium mt-1">
                        {kesAmt > withdrawableKes
                          ? "Exceeds balance"
                          : kesAmt < MIN_KES
                            ? `Minimum withdrawal is KES ${MIN_KES.toLocaleString()}`
                            : `Maximum per withdrawal is KES ${MAX_KES.toLocaleString()}`}
                      </p>
                    )}
                </div>

                {kesAmt > 0 && (
                  <div className="bg-white rounded-xl border border-downy-100 px-3 py-2.5 text-[11px] space-y-1">
                    <div className="flex justify-between text-amber-600">
                      <span>Transaction fee ({FEE_PERCENT}%)</span>
                      <span className="font-semibold">
                        - KES {fmtKes(feeKes)}
                      </span>
                    </div>
                    <div className="flex justify-between items-center text-gray-900 font-bold">
                      <span>You receive</span>
                      <span>KES {fmtKes(receiveKes)}</span>
                    </div>
                    {quoteError && (
                      <p className="text-[11px] text-red-600 font-medium">
                        {quoteError}
                      </p>
                    )}
                    {quoteTooBig && kesAmt <= withdrawableKes && (
                      <p className="text-[11px] text-red-600 font-medium">
                        Insufficient balance
                      </p>
                    )}
                  </div>
                )}

                {step === "processing" ? (
                  <PaymentProgress
                    title={payStage === 0 ? "Starting your withdrawal…" : "Sending to M-Pesa…"}
                    subtitle={`KES ${fmtKes(receiveKes)} to ${formatPhoneDisplay(phone)}`}
                    steps={withdrawSteps}
                    activeIndex={payStage}
                    hint={slowHint}
                    showTimer
                    footer={
                      payStage === 1 && stageSecs >= 20 ? (
                        <button
                          type="button"
                          onClick={continueInBackground}
                          className="mt-3 w-full rounded-xl border border-downy-200 py-2.5 text-[12px] font-semibold text-downy-700"
                        >
                          Continue in background
                        </button>
                      ) : (
                        <p className="mt-3 text-center text-[11px] text-gray-400">
                          Please keep this screen open while the transfer is processed.
                        </p>
                      )
                    }
                  />
                ) : (
                  <button
                    type="button"
                    onClick={needsKyc ? goVerify : startWithdraw}
                    disabled={needsKyc ? false : !canSubmit}
                    className={`w-full py-3 rounded-xl text-[13px] font-bold transition-all ${
                      needsKyc
                        ? "border border-amber-400 bg-amber-50 text-amber-600 shadow-md shadow-amber-600/10"
                        : !canSubmit
                          ? "bg-gray-300 text-white"
                          : "bg-downy-600 text-white shadow-md shadow-downy-600/25"
                    }`}
                  >
                    {needsKyc ? (
                      <span className="inline-flex items-center justify-center gap-1.5 underline underline-offset-2">
                        Verify details to withdraw
                      </span>
                    ) : quoteLoading && phoneOk && amountInRange ? (
                      <span className="inline-flex items-center justify-center gap-2">
                        <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-white/70 border-t-transparent motion-reduce:animate-none" />
                        Getting your rate…
                      </span>
                    ) : (
                      "Continue"
                    )}
                  </button>
                )}
              </>
            )}
          </div>
        </Dialog.Panel>
      </div>

      <MpesaConfirmDialog
        open={showVerify}
        onClose={() => {
          if (step === "verifying") return;
          setShowVerify(false);
        }}
        verifying={step === "verifying"}
        error={verifyError || undefined}
        title="Confirm Details"
        subtitle="M-Pesa Cashout"
        verifyingTitle="Refreshing your rate…"
        verifyingSubtitle="Getting the latest quote"
        errorTitle="Couldn't confirm"
        phoneDisplay={formatPhoneDisplay(phone)}
        rows={
          quote
            ? [
                {
                  label: "Amount in KES",
                  value: `KES ${fmtKes(kesAmt)}`,
                },
                {
                  label: `Transaction Fee (${FEE_PERCENT}%)`,
                  value: `- KES ${fmtKes(feeKes)}`,
                  tone: "fee",
                },
                {
                  label: "You Receive",
                  value: `KES ${fmtKes(receiveKes)}`,
                  tone: "emphasis",
                },
                // {
                //   label: "Rate",
                //   value: `1 USDC = ${PLATFORM_RATE} KES`,
                //   tone: "muted",
                // },
                {
                  label: "Total USDC Deduction",
                  value: `${Number(quote.usdc.gross).toFixed(4)} USDC`,
                  tone: "muted",
                },
              ]
            : []
        }
        notice="The amount you receive is locked for this confirmation. You'll see a success message once M-Pesa has been paid."
        confirmLabel="Confirm Cashout"
        onConfirm={confirmWithdraw}
        confirmDisabled={Boolean(verifyError) || !quote}
      />
    </Dialog>
  );
}