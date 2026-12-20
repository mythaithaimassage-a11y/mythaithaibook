import { useEffect, useRef, useState } from 'react';
import { Award, ScanLine, X } from 'lucide-react';
import GoldCardScanner from './GoldCardScanner';
import { useTranslation } from './localization';

type Props = {
  name: string;
  email: string;
  phone: string;
  durationMonths?: number;
  onEnrolled?: (result: { emailSent: boolean; emailError: string; goldCard?: { cardId: string; url: string } | null }) => void;
};

const membershipDateAfterMonths = (startDate: string, months: number) => {
  const [year, month, day] = startDate.split('-').map(Number);
  const target = new Date(year, month - 1 + months, 1, 12);
  const lastDay = new Date(target.getFullYear(), target.getMonth() + 1, 0, 12).getDate();
  target.setDate(Math.min(day, lastDay));
  target.setDate(target.getDate() - 1);
  return `${target.getFullYear()}-${String(target.getMonth() + 1).padStart(2, '0')}-${String(target.getDate()).padStart(2, '0')}`;
};

const today = () => {
  const date = new Date();
  return date.toLocaleDateString('en-CA');
};

// Shortcut next to "Book again": enrols the appointment's customer in the Gold plan without leaving the calendar.
export default function EnrollGold({ name, email, phone, durationMonths = 2, onEnrolled }: Props) {
  const { translate: tr } = useTranslation();
  const dialog = useRef<HTMLDialogElement>(null);
  const [eligible, setEligible] = useState<boolean | null>(null);
  const [open, setOpen] = useState(false);
  const [paidFrom, setPaidFrom] = useState(today);
  const [paidThrough, setPaidThrough] = useState(() => membershipDateAfterMonths(today(), durationMonths));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);
  const [scannerOpen, setScannerOpen] = useState(false);
  const [selectedCard, setSelectedCard] = useState<{ cardId: string; token: string } | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setEligible(null);
    if (!email) return () => controller.abort();
    fetch(`/api/booking?${new URLSearchParams({ view: 'loyalty-eligibility', email })}`, { signal: controller.signal, cache: 'no-store' })
      .then((response) => response.json()).then((data) => setEligible(Boolean(data.eligible)))
      .catch(() => undefined);
    return () => controller.abort();
  }, [email]);

  useEffect(() => {
    const element = dialog.current;
    if (open) element?.showModal();
    return () => element?.close();
  }, [open]);

  if (!email || eligible !== false) return null;

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (scannerOpen || saving) return;
    setSaving(true);
    setError('');
    try {
      const response = await fetch('/api/booking?view=loyalty-member', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, email, phone, membershipType: 'gold', paidFrom, paidThrough, ...(selectedCard ? { goldCardToken: selectedCard.token } : {}) }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || 'Unable to enroll this customer.');
      onEnrolled?.(data);
      setDone(true);
      setOpen(false);
      setEligible(true);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Unable to enroll this customer.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <button type="button" onClick={() => { setError(''); setSelectedCard(null); setScannerOpen(false); setOpen(true); }} aria-label={tr('Enroll in Gold program')} title={tr('Enroll in Gold program')} className="inline-flex h-11 w-11 items-center justify-center rounded-lg bg-amber-500 text-white hover:bg-amber-600">
        <Award aria-hidden="true" className="h-5 w-5" />
      </button>
      {open && <dialog ref={dialog} onClose={() => setOpen(false)} className="max-h-[calc(100dvh_-_2rem)] w-[calc(100%_-_2rem)] max-w-md overflow-y-auto rounded-2xl bg-white p-0 shadow-xl backdrop:bg-slate-950/55">
        <div className="flex items-center justify-between border-b border-stone-200 p-5">
          <div><h2 className="text-lg font-bold text-stone-900">{tr('Enroll in Gold program')}</h2><p className="mt-1 text-xs text-stone-500">{name} · {email}</p></div>
          <button type="button" disabled={saving} onClick={() => setOpen(false)} aria-label={tr('Close')} className="rounded-lg p-2 hover:bg-stone-100"><X className="h-5 w-5" /></button>
        </div>
        <form onSubmit={(event) => void submit(event)} className="space-y-4 p-5">
          <label className="block text-xs font-bold text-stone-700">{tr('Start date')}
            <input required type="date" value={paidFrom} onChange={(event) => { setPaidFrom(event.target.value); setPaidThrough(membershipDateAfterMonths(event.target.value, durationMonths)); }} className="mt-1 w-full rounded-lg border border-stone-300 px-3 py-2.5 text-sm font-normal" />
          </label>
          <label className="block text-xs font-bold text-stone-700">{tr('End date')}
            <input required type="date" value={paidThrough} onChange={(event) => setPaidThrough(event.target.value)} className="mt-1 w-full rounded-lg border border-stone-300 px-3 py-2.5 text-sm font-normal" />
          </label>
          {scannerOpen ? (
            <GoldCardScanner onSelect={(card) => { setSelectedCard(card); setScannerOpen(false); setError(''); }} onCancel={() => setScannerOpen(false)} />
          ) : selectedCard ? (
            <div className="rounded-lg bg-emerald-50 p-3 text-xs text-emerald-900">
              <p role="status" className="font-bold">{tr('Physical card ready: {value0}', { value0: selectedCard.cardId })}</p>
              <button type="button" onClick={() => { setSelectedCard(null); setScannerOpen(true); }} className="mt-2 underline">{tr('Scan a different card')}</button>
              <button type="button" onClick={() => setSelectedCard(null)} className="ml-4 underline">{tr('Remove card')}</button>
            </div>
          ) : (
            <button type="button" onClick={() => setScannerOpen(true)} className="inline-flex min-h-11 items-center gap-2 rounded-lg border border-amber-600 px-3 py-2 text-xs font-bold text-amber-900"><ScanLine aria-hidden="true" className="h-4 w-4" />{tr('Scan physical Gold card')}</button>
          )}
          <p className="text-xs text-stone-500">{tr('The customer is emailed their Gold membership details and digital card.')}</p>
          {error && <p role="alert" className="rounded-lg bg-red-50 p-3 text-sm text-red-800">{tr(error)}</p>}
          <div className="flex justify-end gap-2">
            <button type="button" disabled={saving} onClick={() => setOpen(false)} className="rounded-lg border border-stone-300 px-4 py-2 text-sm">{tr('Cancel')}</button>
            <button type="submit" disabled={saving || scannerOpen} className="rounded-lg bg-amber-500 px-4 py-2 text-sm font-bold text-white disabled:opacity-50">{saving ? tr('Saving…') : tr('Enroll')}</button>
          </div>
        </form>
      </dialog>}
      {done && <span role="status" className="text-xs font-bold text-emerald-800">{tr('Enrolled in Gold')}</span>}
    </>
  );
}
