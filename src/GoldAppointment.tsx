import { useEffect, useRef, useState } from 'react';
import GoldCardScanner from './GoldCardScanner';
import { message, useTranslation, type TranslationMessage } from './localization';

type Booking = {
  id: string;
  checkedInAt?: string;
  checkedInBy?: string;
  total?: number;
  paidAmount?: number;
  receiptNumber?: string;
  membershipDiscountAmount?: number;
  [key: string]: unknown;
};
type Details = {
  member: { name: string; email: string; paidFrom: string; paidThrough: string; active: boolean };
  points: number;
  hotStone: { used: number; allowance: number; alreadyRedeemed: boolean };
  booking: Booking;
  visits: Array<{ id: string; date: string; time: string; service: string; therapist: string; branch: string; status: string; checkedInAt: string; total: number; paidAmount: number; paymentOption: string; receiptNumber: string; membershipDiscount: number; statusNotes: string }>;
  history: Array<{ id: string; bookingId: string; type: string; points: number; value: number; description: string; createdAt: string; receiptNumber: string }>;
};
type Result = Details & { refundDue?: number; balanceDue?: number; calendarWarning?: string };

export default function GoldAppointment({ bookingId, onChanged }: {
  bookingId: string;
  onChanged: (booking: Booking) => Promise<void>;
}) {
  const { translate: tr, locale } = useTranslation();
  const [scanning, setScanning] = useState(false);
  const [token, setToken] = useState('');
  const [details, setDetails] = useState<Details | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState<string | TranslationMessage>('');
  const [membershipStatus, setMembershipStatus] = useState<'loading' | 'gold' | 'other' | 'error'>('loading');
  const [statusAttempt, setStatusAttempt] = useState(0);
  const controller = useRef(new AbortController());
  const busyRef = useRef(false);

  useEffect(() => {
    const requestController = new AbortController();
    controller.current = requestController;
    return () => requestController.abort();
  }, []);

  useEffect(() => {
    const requestController = new AbortController();
    setMembershipStatus('loading');
    fetch('/api/booking?view=gold-appointment', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bookingId, action: 'status' }),
      signal: requestController.signal,
      cache: 'no-store',
    }).then(async (response) => {
      const data = await response.json();
      if (!response.ok || typeof data.isGoldMember !== 'boolean') throw new Error('Unable to check Gold membership.');
      if (!requestController.signal.aborted) setMembershipStatus(data.isGoldMember ? 'gold' : 'other');
    }).catch(() => {
      if (!requestController.signal.aborted) setMembershipStatus('error');
    });
    return () => requestController.abort();
  }, [bookingId, statusAttempt]);

  async function request(cardToken: string, action: 'inspect' | 'scan' | 'redeem' | 'record-refund'): Promise<Result> {
    const response = await fetch('/api/booking?view=gold-appointment', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: cardToken, bookingId, action }),
      signal: controller.current.signal,
      cache: 'no-store',
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.message || 'Unable to process this Gold card.');
    return data;
  }

  async function scan(cardToken: string) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    setScanning(false);
    setToken('');
    setDetails(null);
    try {
      const inspected = await request(cardToken, 'inspect');
      setDetails(inspected);
      setToken(cardToken);
      if (!inspected.member.active) throw new Error('Gold benefits are not active for this appointment.');
      const result = await request(cardToken, 'scan');
      setDetails(result);
      setNotice(result.refundDue
        ? message('Gold benefits applied. Manual refund owed: ${amount}; no refund has been issued.', { amount: result.refundDue.toFixed(2) })
        : message('Gold benefits applied and client checked in.'));
      if (result.calendarWarning) setError(result.calendarWarning);
      await onChanged(result.booking);
      setDetails(await request(cardToken, 'inspect'));
    } catch (failure) {
      if (!controller.current.signal.aborted) setError((current) => [current, failure instanceof Error ? failure.message : 'Unable to process this Gold card.'].filter(Boolean).join(' '));
    } finally {
      busyRef.current = false;
      if (!controller.current.signal.aborted) setBusy(false);
    }
  }

  async function redeem() {
    if (busyRef.current || !token || !window.confirm(tr('Has the customer confirmed they want to use their free monthly Hot Stone add-on?'))) return;
    busyRef.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await request(token, 'redeem');
      setDetails(result);
      setNotice(result.refundDue
        ? message('Free Hot Stone recorded. Manual refund owed: ${amount}; no refund has been issued.', { amount: result.refundDue.toFixed(2) })
        : message('Free Hot Stone recorded for this month.'));
      if (result.calendarWarning) setError(result.calendarWarning);
      await onChanged(result.booking);
      const refreshed = await request(token, 'inspect');
      setDetails(refreshed);
    } catch (failure) {
      if (!controller.current.signal.aborted) setError((current) => [current, failure instanceof Error ? failure.message : 'Unable to record the Hot Stone benefit.'].filter(Boolean).join(' '));
    } finally {
      busyRef.current = false;
      if (!controller.current.signal.aborted) setBusy(false);
    }
  }

  async function recordRefund() {
    if (busyRef.current || !token || !window.confirm(tr('Confirm only after the excess payment has been refunded manually. Has the refund been completed?'))) return;
    busyRef.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await request(token, 'record-refund');
      setDetails(result);
      setNotice(message('Manual refund recorded. No payment was sent by this app.'));
      if (result.calendarWarning) setError(result.calendarWarning);
      await onChanged(result.booking);
      setDetails(await request(token, 'inspect'));
    } catch (failure) {
      if (!controller.current.signal.aborted) setError((current) => [current, failure instanceof Error ? failure.message : 'Unable to record the manual refund.'].filter(Boolean).join(' '));
    } finally {
      busyRef.current = false;
      if (!controller.current.signal.aborted) setBusy(false);
    }
  }

  const lastVisit = details?.visits.find((visit) => visit.id !== bookingId && (visit.checkedInAt || visit.status === 'Completed'));
  const refundDue = details ? Math.max(0, Math.round(((details.booking.paidAmount || 0) - (details.booking.total || 0)) * 100) / 100) : 0;
  const balanceDue = details ? Math.max(0, Math.round(((details.booking.total || 0) - (details.booking.paidAmount || 0)) * 100) / 100) : 0;
  const formatDate = (value: string) => {
    const date = new Date(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T12:00:00` : value);
    return Number.isNaN(date.getTime()) ? value : date.toLocaleDateString(locale, { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric' });
  };
  const entryLabels: Record<string, string> = { EARN: 'Points earned', REDEEM: 'Points redeemed', HOTSTONE: 'Free Hot Stone', USE: 'Prepaid hours used' };
  if (membershipStatus === 'loading' || membershipStatus === 'other') return null;
  if (membershipStatus === 'error') return (
    <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 p-4 text-xs text-rose-800">
      {tr('Unable to check Gold membership.')} <button type="button" className="font-bold underline" onClick={() => setStatusAttempt((attempt) => attempt + 1)}>{tr('Retry')}</button>
    </div>
  );
  return (
    <section className="space-y-3 rounded-xl border border-amber-200 bg-amber-50 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-bold text-amber-950">{tr('Gold card check-in')}</h3>
        {!scanning && <button type="button" disabled={busy} onClick={() => setScanning(true)} className="rounded-lg bg-amber-800 px-3 py-2 text-xs font-bold text-white disabled:opacity-50">{tr('Scan Gold card')}</button>}
      </div>
      {scanning && <GoldCardScanner purpose="appointment" onSelect={(card) => void scan(card.token)} onCancel={() => setScanning(false)} />}
      {busy && <p role="status" className="text-xs text-stone-700">{tr('Checking Gold appointment…')}</p>}
      {notice && <p role="status" className="text-xs text-emerald-900">{tr(notice)}</p>}
      {error && <p role="alert" className="text-xs text-red-800">{tr(error)}</p>}
      {details && <>
        <p className="text-sm font-semibold text-stone-900">{details.member.name} · {details.member.email}</p>
        <p className="text-xs text-stone-700">{tr('Gold membership')}: {details.member.paidFrom || '—'} – {details.member.paidThrough || '—'} · {tr(details.member.active ? 'Active' : 'Inactive')}</p>
        <p className="text-xs text-stone-700">{tr('Visits are unlimited while the Gold plan is active.')}</p>
        <p className="text-xs text-stone-700">{tr('Standard Rewards points')}: {details.points.toLocaleString()}</p>
        <p className="text-xs text-stone-600">{tr('Scanning does not redeem points.')}</p>
        <p className="text-xs text-stone-700">{tr('Free Hot Stone this month')}: {details.hotStone.used} / {details.hotStone.allowance} {tr('used')}{details.hotStone.alreadyRedeemed ? ` · ${tr('Used for this appointment')}` : ''}</p>
        {lastVisit && <p className="text-xs text-stone-700">{tr('Last therapist')}: {lastVisit.therapist || '—'} · {lastVisit.date}</p>}
        <div className="rounded-lg border border-amber-200 bg-white p-3 text-xs text-stone-800">
          <p className="font-bold">{tr('Current appointment')}</p>
          <p className="mt-1">{tr('Total')}: ${Number(details.booking.total || 0).toFixed(2)} · {tr('Paid')}: ${Number(details.booking.paidAmount || 0).toFixed(2)} · {tr('Membership discount')}: ${Number(details.booking.membershipDiscountAmount || 0).toFixed(2)}</p>
          {balanceDue > 0 && <p className="mt-1 font-semibold">{tr('Balance due: ${amount}', { amount: balanceDue.toFixed(2) })}</p>}
        </div>
        {refundDue > 0 && <div className="space-y-2 rounded-lg border border-amber-300 bg-white p-3">
          <p role="status" className="text-xs text-amber-950">{tr('Excess recorded payment: ${amount}. No refund has been issued by the app.', { amount: refundDue.toFixed(2) })}</p>
          {!details.booking.receiptNumber && <button type="button" disabled={busy} onClick={() => void recordRefund()} className="rounded-lg border border-amber-700 px-3 py-2 text-xs font-bold text-amber-900 disabled:opacity-50">{tr('Record completed manual refund')}</button>}
        </div>}
        {!details.hotStone.alreadyRedeemed && details.member.active && Boolean(details.booking.checkedInAt) && details.hotStone.used < details.hotStone.allowance &&
          <button type="button" disabled={busy} onClick={() => void redeem()} className="rounded-lg bg-amber-800 px-3 py-2 text-xs font-bold text-white disabled:opacity-50">{tr('Confirm free Hot Stone with customer')}</button>}
        <details className="rounded-lg border border-amber-200 bg-white p-3">
          <summary className="cursor-pointer text-sm font-bold text-stone-800">{tr('Appointment history')} ({details.visits.length})</summary>
          <ul className="mt-3 max-h-96 space-y-2 overflow-y-auto">{details.visits.map((visit) => {
            const paid = visit.total > 0 && visit.paidAmount + 0.005 >= visit.total;
            return <li key={visit.id} className={`rounded-lg border p-3 ${visit.id === bookingId ? 'border-amber-400 bg-amber-50' : 'border-stone-200'}`}>
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-sm font-bold text-stone-900">{formatDate(visit.date)} · {visit.time}</p>
                  <p className="mt-0.5 text-sm text-stone-800">{tr(visit.service)}</p>
                  <p className="mt-0.5 text-xs text-stone-500">{visit.therapist || '—'} · {visit.branch || '—'}</p>
                </div>
                <div className="text-right">
                  <p className="text-sm font-bold text-stone-900">${visit.total.toFixed(2)}</p>
                  <span className={`mt-1 inline-block rounded-full px-2 py-0.5 text-[11px] font-semibold ${paid ? 'bg-emerald-100 text-emerald-900' : 'bg-rose-100 text-rose-800'}`}>{paid ? tr('Paid') : `${tr('Paid')}: $${visit.paidAmount.toFixed(2)}`}</span>
                </div>
              </div>
              <p className="mt-2 text-xs text-stone-600">
                {[visit.id === bookingId ? tr('Current appointment') : '', visit.status ? tr(visit.status) : '', visit.paymentOption ? tr(visit.paymentOption) : '',
                  visit.membershipDiscount > 0 ? `${tr('Membership discount')}: $${visit.membershipDiscount.toFixed(2)}` : '',
                  visit.receiptNumber].filter(Boolean).join(' · ')}
              </p>
              <details className="mt-1 text-xs text-stone-500">
                <summary className="cursor-pointer">{tr('Booking details')}</summary>
                <p className="mt-1 break-all">{visit.id}</p>
                {visit.statusNotes && <p className="mt-1 whitespace-pre-wrap break-words">{visit.statusNotes}</p>}
              </details>
            </li>;
          })}</ul>
        </details>
        <details className="rounded-lg border border-amber-200 bg-white p-3">
          <summary className="cursor-pointer text-sm font-bold text-stone-800">{tr('Rewards transaction history')} ({details.history.length})</summary>
          {details.history.length ? <ul className="mt-3 max-h-80 space-y-2 overflow-y-auto">{details.history.map((entry) =>
            <li key={entry.id} className="flex items-start justify-between gap-3 rounded-lg border border-stone-200 p-3">
              <div className="min-w-0">
                <p className="text-sm font-bold text-stone-900">{tr(entryLabels[entry.type] || entry.type)}</p>
                <p className="mt-0.5 text-xs text-stone-700">{entry.description}</p>
                <p className="mt-0.5 text-xs text-stone-500">{formatDate(entry.createdAt)}{entry.receiptNumber ? ` · ${entry.receiptNumber}` : ''}</p>
              </div>
              <div className="shrink-0 text-right">
                {entry.points !== 0 && <p className={`text-sm font-extrabold tabular-nums ${entry.points > 0 ? 'text-emerald-800' : 'text-rose-700'}`}>{entry.points > 0 ? '+' : ''}{entry.points.toLocaleString(locale)} {tr('points')}</p>}
                {entry.value > 0 && <p className="text-xs text-stone-600">${entry.value.toFixed(2)}</p>}
              </div>
            </li>)}</ul>
            : <p className="mt-2 text-xs text-stone-600">{tr('No rewards transactions recorded.')}</p>}
        </details>
      </>}
    </section>
  );
}
