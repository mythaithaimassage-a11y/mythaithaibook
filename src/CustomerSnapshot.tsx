import { useEffect, useRef, useState } from 'react';
import { Award, CalendarCheck, ChevronDown, DollarSign, Maximize2, Megaphone, Package, ReceiptText, Star, UserRound, X } from 'lucide-react';
import CustomerVisits, { type Visit } from './CustomerVisits';
import { useTranslation } from './localization';

type Snapshot = {
  statement: { visits: Visit[]; totalAmount: number; totalPaid: number };
  engagement?: { loyalty: string; marketing: string; reviewRequestedAt: string };
};
type Props = {
  customerName: string; email: string; phone: string;
  onPrintReceipt: (receipt: any) => void;
  onBookAgain?: (visit: Visit) => void;
};

const money = (value: number) => `$${value.toFixed(2)}`;

// A glanceable returning-customer card: icons and short values, with the full receipts one tap away.
export default function CustomerSnapshot({ customerName, email, phone, onPrintReceipt, onBookAgain }: Props) {
  const { translate: tr } = useTranslation();
  const [data, setData] = useState<Snapshot | null>(null);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const element = dialog.current;
    if (expanded) element?.showModal();
    return () => element?.close();
  }, [expanded]);

  useEffect(() => {
    const controller = new AbortController();
    setData(null);
    setFailed(false);
    fetch(`/api/booking?${new URLSearchParams({ view: 'customer-statement', email, phone })}`, { signal: controller.signal, cache: 'no-store' })
      .then(async (response) => { if (!response.ok) throw new Error('failed'); setData(await response.json()); })
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [email, phone]);

  const visits = data?.statement.visits || [];
  const last = visits[0];
  const packageVisit = visits.find((visit) => visit.package);
  const engagement = data?.engagement;
  const shortDate = (value: string) => value ? value.slice(0, 10) : '';

  const tiles: Array<{ icon: typeof Star; label: string; value: string; detail?: string; tone: string }> = data ? [
    { icon: CalendarCheck, label: tr('Visits'), value: last ? `${visits.length} · ${last.date}` : '0', detail: last ? `${visits.length} · ${tr('last')} ${last.date}` : '0', tone: 'text-sky-700 bg-sky-100' },
    { icon: UserRound, label: tr('Last therapist'), value: last?.therapistName || tr('Therapist not assigned'), tone: 'text-violet-700 bg-violet-100' },
    { icon: DollarSign, label: tr('Total spent'), value: money(data.statement.totalPaid), tone: 'text-emerald-700 bg-emerald-100' },
    { icon: Package, label: tr('Package'), value: packageVisit?.package ? `${packageVisit.package.balance} ${tr('left')}` : tr('None'), tone: 'text-amber-700 bg-amber-100' },
    { icon: Award, label: tr('Loyalty'), value: engagement?.loyalty ? engagement.loyalty : tr('Not a member'), tone: 'text-rose-700 bg-rose-100' },
    { icon: Megaphone, label: tr('Marketing'), value: engagement?.marketing === 'subscribed' ? tr('Subscribed') : engagement?.marketing === 'unsubscribed' ? tr('Unsubscribed') : tr('No consent'), tone: 'text-indigo-700 bg-indigo-100' },
    { icon: Star, label: tr('Review'), value: engagement?.reviewRequestedAt ? `${tr('Requested')} ${shortDate(engagement.reviewRequestedAt)}` : tr('Not requested'), tone: 'text-yellow-700 bg-yellow-100' },
  ] : [];

  const tileGrid = () => (
    <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,150px),1fr))] gap-2">
      {tiles.map(({ icon: Icon, label, value, detail, tone }) => (
        <div key={label} role="group" aria-label={`${label}: ${detail || value}`} title={`${label}: ${detail || value}`} className="flex min-h-11 items-center gap-2 rounded-lg bg-white px-2 py-1.5 shadow-sm ring-1 ring-slate-100">
          <span className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${tone}`}><Icon aria-hidden="true" className="h-4 w-4" /></span>
          <span className="min-w-0 break-words text-xs font-bold leading-4 text-slate-800">{value}</span>
        </div>
      ))}
    </div>
  );

  return (
    <section aria-label={tr('Returning customer')} className="rounded-xl border border-sky-200 bg-sky-50/60 p-3">
      {!data && !failed && <p role="status" className="text-xs text-slate-500">{tr('Loading visits...')}</p>}
      {failed && <p className="text-xs text-slate-500">{tr('Unable to load visit history.')}</p>}
      {data && tileGrid()}
      <div className="mt-2 flex justify-end gap-2">
        <button type="button" onClick={() => setExpanded(true)} aria-label={tr('Open full customer dashboard')} title={tr('Open full customer dashboard')} className="inline-flex h-11 w-11 items-center justify-center rounded-lg bg-sky-700 text-white hover:bg-sky-800"><Maximize2 aria-hidden="true" className="h-5 w-5" /></button>
        <button type="button" aria-label={tr('Receipt summary & visit history')} title={tr('Receipt summary & visit history')} aria-expanded={open} aria-controls="customer-visit-history" onClick={() => setOpen((value) => !value)} className="inline-flex h-11 items-center justify-center gap-1 rounded-lg border border-sky-700 bg-white px-2.5 text-sky-900 hover:bg-sky-50"><ReceiptText aria-hidden="true" className="h-5 w-5" /><ChevronDown aria-hidden="true" className={`h-3.5 w-3.5 transition ${open ? 'rotate-180' : ''}`} /></button>
      </div>
      <div id="customer-visit-history" hidden={!open}>{open && <div className="mt-3"><CustomerVisits customerName={customerName} email={email} phone={phone} onPrintReceipt={onPrintReceipt} onBookAgain={onBookAgain} /></div>}</div>
      {expanded && <dialog ref={dialog} onClose={() => setExpanded(false)} onClick={(event) => { if (event.target === event.currentTarget) setExpanded(false); }} className="m-auto w-[calc(100%_-_2rem)] max-w-5xl rounded-2xl bg-white p-0 shadow-2xl backdrop:bg-slate-950/60">
        <div className="flex items-center justify-between bg-gradient-to-r from-slate-950 to-emerald-900 px-5 py-4 text-white">
          <div><p className="text-[10px] font-bold uppercase tracking-[0.16em] text-emerald-200">{tr('Returning customer')}</p><h2 className="text-lg font-bold">{customerName || email}</h2></div>
          <button type="button" aria-label={tr('Close')} onClick={() => setExpanded(false)} className="rounded-lg p-2 hover:bg-white/10"><X className="h-5 w-5" /></button>
        </div>
        <div className="max-h-[80vh] space-y-4 overflow-y-auto p-5">
          {data && tileGrid()}
          <CustomerVisits customerName={customerName} email={email} phone={phone} onPrintReceipt={onPrintReceipt} onBookAgain={onBookAgain} />
        </div>
      </dialog>}
    </section>
  );
}
