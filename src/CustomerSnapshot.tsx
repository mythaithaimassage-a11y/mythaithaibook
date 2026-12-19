import { useEffect, useState } from 'react';
import { Award, CalendarCheck, ChevronDown, DollarSign, Megaphone, Package, Star, UserRound } from 'lucide-react';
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

  const tiles: Array<{ icon: typeof Star; label: string; value: string; tone: string }> = data ? [
    { icon: CalendarCheck, label: tr('Visits'), value: last ? `${visits.length} · ${tr('last')} ${last.date}` : '0', tone: 'text-sky-700 bg-sky-100' },
    { icon: UserRound, label: tr('Last therapist'), value: last?.therapistName || tr('Therapist not assigned'), tone: 'text-violet-700 bg-violet-100' },
    { icon: DollarSign, label: tr('Total spent'), value: money(data.statement.totalPaid), tone: 'text-emerald-700 bg-emerald-100' },
    { icon: Package, label: tr('Package'), value: packageVisit?.package ? `${packageVisit.package.balance} ${tr('left')}` : tr('None'), tone: 'text-amber-700 bg-amber-100' },
    { icon: Award, label: tr('Loyalty'), value: engagement?.loyalty ? engagement.loyalty : tr('Not a member'), tone: 'text-rose-700 bg-rose-100' },
    { icon: Megaphone, label: tr('Marketing'), value: engagement?.marketing === 'subscribed' ? tr('Subscribed') : engagement?.marketing === 'unsubscribed' ? tr('Unsubscribed') : tr('No consent'), tone: 'text-indigo-700 bg-indigo-100' },
    { icon: Star, label: tr('Review'), value: engagement?.reviewRequestedAt ? `${tr('Requested')} ${shortDate(engagement.reviewRequestedAt)}` : tr('Not requested'), tone: 'text-yellow-700 bg-yellow-100' },
  ] : [];

  return (
    <section aria-label={tr('Returning customer')} className="rounded-xl border border-sky-200 bg-sky-50/60 p-3">
      {!data && !failed && <p role="status" className="text-xs text-slate-500">{tr('Loading visits...')}</p>}
      {failed && <p className="text-xs text-slate-500">{tr('Unable to load visit history.')}</p>}
      {data && <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {tiles.map(({ icon: Icon, label, value, tone }) => (
          <div key={label} className="flex items-center gap-2 rounded-lg bg-white px-2.5 py-2 shadow-sm ring-1 ring-slate-100">
            <span className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${tone}`}><Icon aria-hidden="true" className="h-4 w-4" /></span>
            <span className="min-w-0"><span className="block text-[10px] font-bold uppercase tracking-wide text-slate-400">{label}</span><span className="block truncate text-xs font-bold text-slate-800" title={value}>{value}</span></span>
          </div>
        ))}
      </div>}
      <button type="button" aria-expanded={open} onClick={() => setOpen((value) => !value)} className="mt-3 flex w-full items-center justify-between rounded-lg border border-sky-700 bg-white px-3 py-2 text-xs font-bold text-sky-900 hover:bg-sky-50">
        <span>{tr('Receipt summary & visit history')}</span><ChevronDown aria-hidden="true" className={`h-4 w-4 transition ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && <div className="mt-3"><CustomerVisits customerName={customerName} email={email} phone={phone} onPrintReceipt={onPrintReceipt} onBookAgain={onBookAgain} /></div>}
    </section>
  );
}
