import { useEffect, useRef, useState } from 'react';
import { Award, X } from 'lucide-react';
import { useTranslation } from './localization';
import { membershipDateAfterMonths, membershipToday } from '../lib/membership-dates.js';

type Props = {
  name?: string;
  email?: string;
  phone?: string;
  standalone?: boolean;
  onEnrolled?: (result: { emailSent: boolean; emailError: string; goldCard?: { cardId: string; url: string } | null }) => void;
};

export default function EnrollGold({ name = '', email = '', phone = '', standalone = false, onEnrolled }: Props) {
  const { translate: tr } = useTranslation();
  const dialog = useRef<HTMLDialogElement>(null);
  const [eligible, setEligible] = useState<boolean | null>(null);
  const [open, setOpen] = useState(false);
  const [paidFrom, setPaidFrom] = useState(membershipToday);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);
  const [resultMessage, setResultMessage] = useState('');
  const [memberName, setMemberName] = useState(name);
  const [memberEmail, setMemberEmail] = useState(email);
  const [memberPhone, setMemberPhone] = useState(phone);
  const [paymentConfirmed, setPaymentConfirmed] = useState(false);
  const [plan, setPlan] = useState<{ durationMonths: number; monthlyFee: number } | null>(null);
  const [planError, setPlanError] = useState('');
  const [planAttempt, setPlanAttempt] = useState(0);
  const [eligibilityError, setEligibilityError] = useState('');
  const [eligibilityAttempt, setEligibilityAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setEligible(null);
    setEligibilityError('');
    if (!email || standalone) return () => controller.abort();
    fetch(`/api/booking?${new URLSearchParams({ view: 'loyalty-eligibility', email })}`, { signal: controller.signal, cache: 'no-store' })
      .then(async (response) => {
        const data = await response.json();
        if (!response.ok || typeof data.eligible !== 'boolean') throw new Error('Unable to check membership eligibility.');
        if (!controller.signal.aborted) setEligible(data.eligible);
      })
      .catch(() => { if (!controller.signal.aborted) setEligibilityError('Unable to check membership eligibility.'); });
    return () => controller.abort();
  }, [email, standalone, eligibilityAttempt]);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setPlan(null);
    setPlanError('');
    fetch('/api/booking?view=loyalty-program', { signal: controller.signal, cache: 'no-store' })
      .then(async (response) => {
        const data = await response.json();
        const gold = data.membershipPlans?.gold;
        if (!response.ok || !data.enabled || !Number.isInteger(Number(gold?.durationMonths)) ||
            Number(gold.durationMonths) < 1 || Number(gold.durationMonths) > 36 ||
            !Number.isFinite(Number(gold.monthlyFee))) throw new Error('Unable to load the Gold plan. Please retry.');
        if (!controller.signal.aborted) setPlan({ durationMonths: Number(gold.durationMonths), monthlyFee: Number(gold.monthlyFee) });
      })
      .catch(() => { if (!controller.signal.aborted) setPlanError('Unable to load the Gold plan. Please retry.'); });
    return () => controller.abort();
  }, [open, planAttempt]);

  useEffect(() => {
    const element = dialog.current;
    if (open) element?.showModal();
    return () => element?.close();
  }, [open]);

  if (!standalone && eligibilityError) return <span role="alert" className="text-xs text-red-800">{tr(eligibilityError)} <button type="button" className="font-bold underline" onClick={() => setEligibilityAttempt((value) => value + 1)}>{tr('Retry')}</button></span>;
  if (!standalone && (!email || eligible !== false)) return null;

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (saving || !plan) return;
    setSaving(true);
    setError('');
    try {
      const response = await fetch('/api/booking?view=loyalty-member', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: memberName, email: memberEmail, phone: memberPhone, membershipType: 'gold',
          ...(paymentConfirmed ? { paidFrom, paidThrough: membershipDateAfterMonths(paidFrom, plan.durationMonths) } : {}),
          autoAssignGoldCard: true,
        }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || 'Unable to enroll this customer.');
      onEnrolled?.(data);
      setResultMessage(data.emailSent ? 'Gold member saved and digital card emailed.' : `Gold member saved, but the card email failed: ${data.emailError || 'check email settings.'}`);
      setDone(true);
      setOpen(false);
      if (!standalone) setEligible(true);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Unable to enroll this customer.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <button type="button" onClick={() => { setError(''); setDone(false); if (standalone) { setMemberName(''); setMemberEmail(''); setMemberPhone(''); setPaidFrom(membershipToday()); setPaymentConfirmed(false); } setOpen(true); }} aria-label={tr('Enroll in Gold program')} title={tr('Enroll in Gold program')} className={`inline-flex h-11 items-center justify-center gap-2 rounded-lg bg-amber-500 text-white hover:bg-amber-600 ${standalone ? 'px-3 text-xs font-bold' : 'w-11'}`}>
        <Award aria-hidden="true" className="h-5 w-5 shrink-0" />
        {standalone && <span className="hidden lg:inline">{tr('Enroll Gold')}</span>}
      </button>
      {open && <dialog ref={dialog} onClose={() => setOpen(false)} className="max-h-[calc(100dvh_-_2rem)] w-[calc(100%_-_2rem)] max-w-md overflow-y-auto rounded-2xl bg-white p-0 shadow-xl backdrop:bg-slate-950/55">
        <div className="flex items-center justify-between border-b border-stone-200 p-5">
          <div><h2 className="text-lg font-bold text-stone-900">{tr('Enroll in Gold program')}</h2>{!standalone && <p className="mt-1 text-xs text-stone-500">{name} · {email}</p>}</div>
          <button type="button" disabled={saving} onClick={() => setOpen(false)} aria-label={tr('Close')} className="rounded-lg p-2 hover:bg-stone-100"><X className="h-5 w-5" /></button>
        </div>
        <form onSubmit={(event) => void submit(event)} className="space-y-4 p-5">
          {standalone && <>
            <label className="block text-xs font-bold text-stone-700">{tr('Member name')}<input required maxLength={120} value={memberName} onChange={(event) => setMemberName(event.target.value)} className="mt-1 w-full rounded-lg border border-stone-300 px-3 py-2.5 text-sm font-normal" /></label>
            <label className="block text-xs font-bold text-stone-700">{tr('Email')}<input required type="email" value={memberEmail} onChange={(event) => setMemberEmail(event.target.value)} className="mt-1 w-full rounded-lg border border-stone-300 px-3 py-2.5 text-sm font-normal" /></label>
            <label className="block text-xs font-bold text-stone-700">{tr('Phone (optional)')}<input type="tel" value={memberPhone} onChange={(event) => setMemberPhone(event.target.value)} className="mt-1 w-full rounded-lg border border-stone-300 px-3 py-2.5 text-sm font-normal" /></label>
          </>}
          {planError ? <p role="alert" className="text-xs text-red-800">{tr(planError)} <button type="button" className="font-bold underline" onClick={() => setPlanAttempt((value) => value + 1)}>{tr('Retry')}</button></p> : !plan ? <p role="status" className="text-xs text-stone-500">{tr('Loading Gold plan…')}</p> : <>
            <label className="flex items-start gap-2 rounded-lg bg-amber-50 p-3 text-xs text-amber-950">
              <input type="checkbox" checked={paymentConfirmed} onChange={(event) => setPaymentConfirmed(event.target.checked)} />
              <span>{tr('Payment confirmed:')} ${plan.monthlyFee.toFixed(2)} · {tr('{value0} months', { value0: plan.durationMonths })}</span>
            </label>
            {paymentConfirmed ? <>
              <label className="block text-xs font-bold text-stone-700">{tr('Start date')}<input required type="date" value={paidFrom} onChange={(event) => setPaidFrom(event.target.value)} className="mt-1 w-full rounded-lg border border-stone-300 px-3 py-2.5 text-sm font-normal" /></label>
              <p className="text-xs text-stone-700">{tr('End date')}: <strong>{membershipDateAfterMonths(paidFrom, plan.durationMonths) || '—'}</strong></p>
            </> : <p className="text-xs text-stone-600">{tr('Benefits remain pending until payment is confirmed.')}</p>}
          </>}
          <p className="text-xs text-stone-600">{tr('A digital Gold card will be assigned automatically; no physical card scan is needed.')}</p>
          <p className="text-xs text-stone-500">{tr('The customer is emailed their Gold membership details and digital card.')}</p>
          {error && <p role="alert" className="rounded-lg bg-red-50 p-3 text-sm text-red-800">{tr(error)}</p>}
          <div className="flex justify-end gap-2">
            <button type="button" disabled={saving} onClick={() => setOpen(false)} className="rounded-lg border border-stone-300 px-4 py-2 text-sm">{tr('Cancel')}</button>
            <button type="submit" disabled={saving || !plan || (paymentConfirmed && !membershipDateAfterMonths(paidFrom, plan.durationMonths))} className="rounded-lg bg-amber-500 px-4 py-2 text-sm font-bold text-white disabled:opacity-50">{saving ? tr('Saving…') : tr('Enroll')}</button>
          </div>
        </form>
      </dialog>}
      {done && <span role="status" className="text-xs font-bold text-emerald-800">{tr(resultMessage)}</span>}
    </>
  );
}
