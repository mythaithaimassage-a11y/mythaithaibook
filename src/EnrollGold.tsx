import { useEffect, useRef, useState } from 'react';
import { Award, X } from 'lucide-react';
import { useTranslation } from './localization';

type Props = { name: string; email: string; phone: string };

const oneMonthFromToday = () => {
  const date = new Date();
  date.setMonth(date.getMonth() + 1);
  return date.toLocaleDateString('en-CA');
};

// Shortcut next to "Book again": enrols the appointment's customer in the Gold plan without leaving the calendar.
export default function EnrollGold({ name, email, phone }: Props) {
  const { translate: tr } = useTranslation();
  const dialog = useRef<HTMLDialogElement>(null);
  const [eligible, setEligible] = useState<boolean | null>(null);
  const [open, setOpen] = useState(false);
  const [paidThrough, setPaidThrough] = useState(oneMonthFromToday);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);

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
    setSaving(true);
    setError('');
    try {
      const response = await fetch('/api/booking?view=loyalty-member', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, email, phone, membershipType: 'gold', paidThrough }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || 'Unable to enroll this customer.');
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
      <button type="button" onClick={() => { setError(''); setOpen(true); }} className="inline-flex min-h-11 items-center gap-2 rounded-lg bg-amber-500 px-3 py-2 text-xs font-bold text-white hover:bg-amber-600">
        <Award aria-hidden="true" className="h-4 w-4" />{tr('Enroll in Gold program')}
      </button>
      {open && <dialog ref={dialog} onClose={() => setOpen(false)} className="w-[calc(100%_-_2rem)] max-w-md rounded-2xl bg-white p-0 shadow-xl backdrop:bg-slate-950/55">
        <div className="flex items-center justify-between border-b border-stone-200 p-5">
          <div><h2 className="text-lg font-bold text-stone-900">{tr('Enroll in Gold program')}</h2><p className="mt-1 text-xs text-stone-500">{name} · {email}</p></div>
          <button type="button" disabled={saving} onClick={() => setOpen(false)} aria-label={tr('Close')} className="rounded-lg p-2 hover:bg-stone-100"><X className="h-5 w-5" /></button>
        </div>
        <form onSubmit={(event) => void submit(event)} className="space-y-4 p-5">
          <label className="block text-xs font-bold text-stone-700">{tr('Paid through')}
            <input required type="date" value={paidThrough} onChange={(event) => setPaidThrough(event.target.value)} className="mt-1 w-full rounded-lg border border-stone-300 px-3 py-2.5 text-sm font-normal" />
          </label>
          <p className="text-xs text-stone-500">{tr('The customer is emailed their Gold membership details.')}</p>
          {error && <p role="alert" className="rounded-lg bg-red-50 p-3 text-sm text-red-800">{tr(error)}</p>}
          <div className="flex justify-end gap-2">
            <button type="button" disabled={saving} onClick={() => setOpen(false)} className="rounded-lg border border-stone-300 px-4 py-2 text-sm">{tr('Cancel')}</button>
            <button type="submit" disabled={saving} className="rounded-lg bg-amber-500 px-4 py-2 text-sm font-bold text-white disabled:opacity-50">{saving ? tr('Saving…') : tr('Enroll')}</button>
          </div>
        </form>
      </dialog>}
      {done && <span role="status" className="text-xs font-bold text-emerald-800">{tr('Enrolled in Gold')}</span>}
    </>
  );
}
