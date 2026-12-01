"use client";

import Image from "next/image";
import React, { useEffect, useState } from "react";
import { FiArrowLeft, FiCheck } from "react-icons/fi";
import { showToast } from "./Toast";
import { useAuth } from "@/app/context/AuthContext";
import {
  getExchangeRate,
  pollPretiumPaymentStatus,
  pretiumOnramp,
  extractTransactionCode,
} from "@/lib/pretiumService";
import { isValidKenyaPhone, toKenyaE164 } from "@/lib/phoneUtils";
import { useCurrencyStore } from "@/store/useCurrencyStore";
import { useFormattedBalance } from "@/lib/useFormattedBalance";
import { useUser } from "@/context/UserContext";
import { useRouter } from "next/navigation";
import { withCommas, stripCommas } from "@/utils/amountInputUtils";
import { useOnrampQuote, isOnrampQuoteFresh } from "@/hooks/useOnrampQuote";
import PaymentProgress, { type ProgressStep } from "./PaymentProgress";

type Step =
  | "idle"
  | "initiating"
  | "waiting_for_pin"
  | "processing"
  | "completed"
  | "failed";

const FALLBACK_RATE = 132;
const MIN_KES = 50;
const MAX_KES = 250000;
const KYC_ROUTE = "/Settings/verify";

/**
 * The +254 is fixed on the left, so the field only holds the 9 digits after it.
 * Accepts whatever the user types or pastes and reduces it to those 9 digits:
 *   0712 345 678      -> 712345678   (typed 0 despite the +254)
 *   +254 712 345 678  -> 712345678   (pasted full international number)
 *   254712345678      -> 712345678
 *   2540712345678     -> 712345678   (both prefixes)
 */
const sanitizePhone = (raw: string) => {
  let d = raw.replace(/\D/g, "");
  if (d.startsWith("254")) d = d.slice(3);
  if (d.startsWith("0")) d = d.slice(1);
  return d.slice(0, 9);
};

export default function ChamaMpesaPay({
  chamaId,
  chamaName,
  remainingAmount = 0,
  contributionAmount = 0,
  memberForId,
  recipientName,
  onBack,
  onClose,
  isLoading,
  setIsLoading,
  isMoonwellDeposit = false,
  goalId,
}: {
  chamaId: number;
  chamaName: string;
  remainingAmount?: number;
  contributionAmount?: number;
  memberForId?: number;
  recipientName?: string;
  onBack: () => void;
  onClose: () => void;
  isLoading: boolean;
  setIsLoading: (v: boolean) => void;
  isMoonwellDeposit?: boolean;
  /** When set, this Save-for-Goal pool is credited after release */
  goalId?: number;
}) {
  const { token, isAuthenticated } = useAuth();
  const { currency, platformRate: storeRate } = useCurrencyStore();
  const { formatBalance } = useFormattedBalance();
  const [phone, setPhone] = useState("");
  const [kes, setKes] = useState("");
  const [usdc, setUsdc] = useState("");
  const [kesMode, setKesMode] = useState(currency === "KES");
  const [rate, setRate] = useState(storeRate > 0 ? storeRate : FALLBACK_RATE);
  const [step, setStep] = useState<Step>("idle");
  const router = useRouter();
  const { needsKyc } = useUser();

  useEffect(() => {
    getExchangeRate("KES").then((res) => {
      const r =
        Number(res?.data?.buying) ||
        Number(res?.data?.rate) ||
        Number(res?.buying) ||
        Number(res?.rate) ||
        storeRate;
      if (r > 0) setRate(r);
    });
  }, [storeRate]);

  useEffect(() => {
    setKesMode(currency === "KES");
  }, [currency]);

  // Do not auto-fill remaining / contribution — only Pay Full fills the amount.

  const onKesChange = (v: string) => {
    if (v !== "" && !/^\d*\.?\d*$/.test(v)) return;
    setKes(v);
    const n = parseFloat(v);
    setUsdc(n > 0 && rate > 0 ? (n / rate).toFixed(3) : "");
  };

  const onUsdcChange = (v: string) => {
    if (v !== "" && !/^\d*\.?\d*$/.test(v)) return;
    setUsdc(v);
    const n = parseFloat(v);
    // M-Pesa KES is always whole shillings
    setKes(n > 0 && rate > 0 ? String(Math.ceil(n * rate)) : "");
  };

  const kesAmt = parseFloat(kes) || 0;
  const usdcAmt = parseFloat(usdc) || 0;
  const processing =
    step === "initiating" ||
    step === "waiting_for_pin" ||
    step === "processing";
  const busy = processing || step === "completed";
  const kesCharged = Math.ceil(kesAmt); // what M-Pesa actually charges (whole shillings)
  const phoneOk = isValidKenyaPhone(phone);
  const amountOk = kesAmt >= MIN_KES && kesAmt <= MAX_KES;
  const canPay = phoneOk && amountOk && !busy && !isLoading;

  // Pre-fetch the real quote while the user fills the form. Tapping Pay then accepts it straight away
  // instead of quoting (and waiting ~2s) first, which is what makes the M-Pesa prompt arrive sooner.
  const { quote: onrampQuote } = useOnrampQuote({
    token,
    enabled: !!token && !needsKyc && phoneOk && amountOk && !busy && !isLoading,
    kesAmount: kesCharged,
    phoneLocal: phoneOk ? toKenyaE164(phone) : "",
  });

  // seconds spent in the current step, used to show a reassuring hint when something is slow
  const [stepSecs, setStepSecs] = useState(0);
  useEffect(() => {
    setStepSecs(0);
    if (!processing) return;
    const t = setInterval(() => setStepSecs((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [step, processing]);

  // a reload while the request is being sent could leave an orphan M-Pesa prompt behind
  useEffect(() => {
    if (step !== "initiating") return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [step]);

  const depositSteps: ProgressStep[] = [
    {
      label: "Sending M-Pesa prompt",
      detail: `Contacting M-Pesa for ${phoneOk ? toKenyaE164(phone) : "your number"}`,
      expectedSeconds: 3,
    },
    {
      label: "Approve on your phone",
      detail: "Enter your M-Pesa PIN when the prompt appears",
      expectedSeconds: 25,
    },
    {
      label: "Confirming payment",
      detail: "Payment received. We're crediting it now.",
      expectedSeconds: 12,
    },
  ];
  const progressIndex =
    step === "initiating" ? 0 : step === "waiting_for_pin" ? 1 : step === "processing" ? 2 : 3;
  const slowHint =
    step === "initiating" && stepSecs >= 6
      ? "Taking a little longer than usual. Please keep this screen open and don't tap Pay again."
      : step === "waiting_for_pin" && stepSecs >= 25
        ? "Haven't seen the prompt yet? Make sure your phone is on and has network. Please don't pay again until this finishes."
        : step === "processing" && stepSecs >= 20
          ? "Your payment was received. Confirmation can take a little longer, so please keep this screen open."
          : null;

  const goVerify = () => {
    onClose();
    router.push(KYC_ROUTE);
  };

  const handlePay = async () => {
    if (!isAuthenticated || !token) {
      showToast("Please sign in", "warning");
      return;
    }
    if (!kesAmt || !usdcAmt) {
      showToast("Enter an amount", "warning");
      return;
    }
    if (!isValidKenyaPhone(phone)) {
      showToast("Enter a valid M-Pesa number", "warning");
      return;
    }
    if (kesAmt < MIN_KES) {
      showToast(`Minimum is KES ${MIN_KES}`, "warning");
      return;
    }
    if (kesAmt > MAX_KES) {
      showToast(`Maximum is KES ${MAX_KES.toLocaleString()}`, "warning");
      return;
    }

    setIsLoading(true);
    setStep("initiating");
    try {
      const kesWhole = Math.ceil(kesAmt);
      // reuse the pre-fetched quote only if it is for exactly this amount and still has time left
      const quoteId =
        onrampQuote &&
        onrampQuote.amountKes === kesWhole &&
        isOnrampQuoteFresh(onrampQuote)
          ? onrampQuote.quoteId
          : undefined;
      const result = await pretiumOnramp(
        toKenyaE164(phone),
        kesWhole,
        rate,
        usdcAmt,
        isMoonwellDeposit || Boolean(goalId) ? true : false,
        token,
        isMoonwellDeposit || goalId ? undefined : chamaId,
        memberForId,
        isMoonwellDeposit,
        goalId,
        quoteId,
      );
      if (!result.success) {
        if (result.code === "KYC_REQUIRED") {
          setStep("idle");
          showToast(
            result.error || "Verify your identity to continue",
            "warning",
          );
          return;
        }
        throw new Error(result.error || "Failed to start M-Pesa payment");
      }

      setStep("waiting_for_pin");
      const code = extractTransactionCode(result);
      if (!code) throw new Error("No transaction code received");
      await pollPretiumPaymentStatus(code, token, (status) => {
        if (status === "pending") setStep("waiting_for_pin");
        else if (["pending_transfer", "processing"].includes(status))
          setStep("processing");
        else if (["completed", "complete"].includes(status))
          setStep("completed");
      });
      setStep("completed");
      showToast(
        `${formatBalance(usdcAmt)} paid to ${chamaName}${
          recipientName ? ` for ${recipientName}` : ""
        }`,
        "success",
      );
      setTimeout(() => onClose(), 1200);
    } catch (e: unknown) {
      setStep("failed");
      const err = e as {
        status?: string;
        details?: { status?: string; message?: string };
        message?: string;
        error?: string;
      };
      // the poller rejects with the server result, so the status can live in details
      const failStatus = err?.status || err?.details?.status;
      const timedOut = failStatus === "timeout";
      showToast(
        failStatus === "cancelled"
          ? "M-Pesa payment was cancelled"
          : timedOut
            ? "Still confirming. Check your balance before trying again."
            : err?.details?.message ||
              err?.message ||
              err?.error ||
              "Payment failed",
        timedOut ? "warning" : "error",
      );
      setTimeout(() => setStep("idle"), 1500);
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2 mb-1">
        <button
          type="button"
          onClick={onBack}
          disabled={busy || isLoading}
          className="h-8 w-8 rounded-full bg-gray-100 flex items-center justify-center"
          aria-label="Back"
        >
          <FiArrowLeft size={16} />
        </button>
        <div className="flex items-center gap-2 flex-1 min-w-0">
          <Image
            src="/static/images/mpesa.png"
            alt="M-Pesa"
            width={36}
            height={36}
            className="rounded-lg"
          />
          <div className="min-w-0">
            <h3 className="text-[15px] font-semibold text-gray-800">
              Pay via M-Pesa
            </h3>
            <p className="text-[11px] text-gray-500 truncate">
              {recipientName ? `For ${recipientName}` : chamaName}
            </p>
          </div>
        </div>
      </div>

      {remainingAmount > 0 && (
        <div className="bg-amber-50 border border-amber-200 rounded-xl p-3 flex items-center justify-between gap-2">
          <div className="min-w-0">
            <p className="text-[11px] font-semibold text-amber-800 mb-0.5">
              Contribution Due
            </p>
            <p className="text-[13px] font-bold text-amber-900">
              {currency === "KES"
                ? `${Math.ceil(remainingAmount * rate).toLocaleString()} KES remaining`
                : `${remainingAmount.toFixed(3)} USDC remaining`}
            </p>
            <p className="text-[11px] text-amber-700 mt-0.5">
              ≈{" "}
              {currency === "KES"
                ? `${remainingAmount.toFixed(3)} USDC`
                : `${Math.ceil(remainingAmount * rate).toLocaleString()} KES`}
            </p>
          </div>
          <button
            type="button"
            disabled={busy || isLoading}
            onClick={() => {
              // M-Pesa KES must be whole shillings (no decimals)
              const kesFull = Math.ceil(remainingAmount * rate);
              setKes(String(kesFull));
              setUsdc(remainingAmount.toFixed(3));
            }}
            className="shrink-0 bg-amber-600 text-white text-[11px] font-bold px-3 py-2 rounded-lg disabled:opacity-50"
          >
            Pay Full
          </button>
        </div>
      )}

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
            autoComplete="tel-national"
            value={phone}
            onChange={(e) => setPhone(sanitizePhone(e.target.value))}
            placeholder="7XX XXX XXX"
            disabled={busy || isLoading}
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
            Amount ({kesMode ? "KES" : "USDC"})
          </label>
          <div className="flex bg-gray-100 rounded-lg p-0.5">
            <button
              type="button"
              onClick={() => setKesMode(true)}
              disabled={busy || isLoading}
              className={`px-2 py-0.5 rounded-md text-[10px] font-bold ${
                kesMode ? "bg-downy-600 text-white" : "text-gray-500"
              }`}
            >
              KES
            </button>
            <button
              type="button"
              onClick={() => setKesMode(false)}
              disabled={busy || isLoading}
              className={`px-2 py-0.5 rounded-md text-[10px] font-bold ${
                !kesMode ? "bg-downy-600 text-white" : "text-gray-500"
              }`}
            >
              USDC
            </button>
          </div>
        </div>
        <input
          type="text"
          inputMode="decimal"
          value={withCommas(kesMode ? kes : usdc)}
          onChange={(e) => {
            const raw = stripCommas(e.target.value);
            if (kesMode) onKesChange(raw);
            else onUsdcChange(raw);
          }}
          placeholder={kesMode ? "1000" : "5"}
          disabled={busy || isLoading}
          className="w-full rounded-xl border border-gray-200 px-3 py-2.5 text-[15px] placeholder:text-gray-400/60 placeholder:font-normal font-bold outline-none focus:ring-2 focus:ring-downy-500"
        />
        <p className="text-[11px] flex justify-end text-gray-500 mt-1">
          {kesMode ? `≈ ${usdc || "0.000"} USDC` : `≈ ${kes || "0.00"} KES`}
        </p>
        <div className="flex justify-between items-center mt-1.5">
          <p className="text-[11px] text-gray-500">
            Min:{" "}
            {kesMode
              ? `${MIN_KES.toLocaleString()} KES`
              : `${(Math.ceil((MIN_KES / rate) * 100) / 100).toFixed(2)} USDC`}
          </p>
          <p className="text-[11px] text-gray-500">
            Max:{" "}
            {kesMode
              ? `${MAX_KES.toLocaleString()} KES`
              : `${(Math.floor((MAX_KES / rate) * 1000) / 1000).toFixed(3)} USDC`}
          </p>
        </div>
        {kesAmt > 0 && (kesAmt < MIN_KES || kesAmt > MAX_KES) && (
          <p className="text-[11px] text-red-600 font-medium mt-1">
            {kesAmt < MIN_KES ? "Below minimum" : "Above maximum"}
          </p>
        )}
      </div>

      {step === "completed" ? (
        <div className="bg-white rounded-2xl border border-downy-100 p-5 text-center">
          <div className="h-12 w-12 mx-auto mb-3 rounded-full bg-emerald-50 flex items-center justify-center">
            <FiCheck className="text-emerald-500" size={26} />
          </div>
          <p className="text-[14px] font-bold text-gray-900">Payment complete</p>
          <p className="text-[12px] text-gray-500 mt-1">
            {formatBalance(usdcAmt)} paid to {chamaName}
            {recipientName ? ` for ${recipientName}` : ""}
          </p>
        </div>
      ) : processing ? (
        <PaymentProgress
          title={
            step === "initiating"
              ? "Sending M-Pesa prompt…"
              : step === "waiting_for_pin"
                ? "Check your phone"
                : "Confirming payment…"
          }
          subtitle={`${kesCharged.toLocaleString("en-KE")} KES`}
          steps={depositSteps}
          activeIndex={progressIndex}
          hint={slowHint}
          showTimer={step === "waiting_for_pin"}
        />
      ) : (
        <button
          type="button"
          onClick={needsKyc ? goVerify : handlePay}
          disabled={needsKyc ? false : !canPay}
          className={`w-full py-3 rounded-xl text-[13px] font-bold transition-all ${
            needsKyc
              ? "border border-amber-400 bg-amber-50 text-amber-600 shadow-md shadow-amber-600/10"
              : !canPay
                ? "bg-gray-300 text-white"
                : "bg-downy-600 text-white shadow-md shadow-downy-600/25"
          }`}
        >
          {needsKyc ? (
            <span className="inline-flex items-center justify-center gap-1.5 underline underline-offset-2">
              Verify details to pay
            </span>
          ) : isLoading ? (
            "Processing…"
          ) : (
            "Pay with M-Pesa"
          )}
        </button>
      )}
    </div>
  );
}