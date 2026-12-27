import { useEffect, useState } from 'react';
import { BarChart3, CalendarDays, ChevronRight, ClipboardList, Search, UserRound, UsersRound } from 'lucide-react';
import CustomerVisits, { type Visit } from './CustomerVisits';
import { useTranslation } from './localization';

type Customer = { name: string; email: string; phone: string; kind: 'individual' | 'together'; inferred: boolean };
type MemoHistory = { note: string; removed_at: string; removed_by: string };
type Profile = { note: string; active: boolean; version: string; memoHistory: MemoHistory[]; visits: Visit[]; currentYear: number };
type Engagement = { loyalty: string };

export default function CustomerProfiles({ onPrintReceipt }: { onPrintReceipt: (data: unknown) => void }) {
  const { translate: tr, locale } = useTranslation();
  const [search, setSearch] = useState('');
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [selected, setSelected] = useState<Customer | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [engagement, setEngagement] = useState<Engagement | null>(null);
  const [note, setNote] = useState('');
  const [active, setActive] = useState(false);
  const [busy, setBusy] = useState(false);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [refresh, setRefresh] = useState(0);
  const currentYear = new Date().getFullYear();
  const [fromYear, setFromYear] = useState(currentYear);
  const [toYear, setToYear] = useState(currentYear);

  useEffect(() => {
    setCustomers([]);
    if (!search.trim() || selected) {
      setSearching(false);
      return;
    }
    const controller = new AbortController();
    setSearching(true);
    const timer = setTimeout(async () => {
      setError('');
      try {
        const response = await fetch(`/api/booking?${new URLSearchParams({ view: 'customer-search', search: search.trim(), includeNameVariants: 'true' })}`, { signal: controller.signal });
        const data = await response.json();
        if (!response.ok) throw new Error(data.message || 'Unable to search customers.');
        if (!controller.signal.aborted) setCustomers(data.customers);
      } catch (failure) {
        if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : 'Unable to search customers.');
      } finally {
        if (!controller.signal.aborted) setSearching(false);
      }
    }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [search, selected]);

  useEffect(() => {
    setProfile(null);
    setEngagement(null);
    setError('');
    setNotice('');
    if (!selected) return;
    const controller = new AbortController();
    const params = { email: selected.email, phone: selected.phone };
    const get = async (view: string) => {
      const response = await fetch(`/api/booking?${new URLSearchParams({ view, ...params, ...(view === 'customer-profile' ? { includeMemoHistory: 'true' } : {}) })}`, { signal: controller.signal, cache: 'no-store' });
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || 'Unable to load customer profile.');
      return data;
    };
    get('customer-profile').then((data: Profile) => {
      if (controller.signal.aborted) return;
      setProfile(data);
      setNote(data.note);
      setActive(data.active);
      const years = data.visits.map((visit) => Number(visit.date.slice(0, 4))).filter((year) => Number.isInteger(year) && year >= 1900 && year <= data.currentYear);
      setFromYear(Math.min(data.currentYear, ...years));
      setToYear(data.currentYear);
    }).catch((failure) => { if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : 'Unable to load customer profile.'); });
    get('customer-statement').then((data) => {
      if (!controller.signal.aborted) setEngagement(data.engagement);
    }).catch(() => { if (!controller.signal.aborted) setEngagement(null); });
    return () => controller.abort();
  }, [selected, refresh]);

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (!selected || !profile || busy) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const response = await fetch('/api/booking?view=customer-profile', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: selected.email, phone: selected.phone, note, active, version: profile.version }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || 'Unable to save customer memo.');
      setProfile({ ...profile, note: data.note, active: data.active, version: data.version });
      setNote(data.note); setActive(data.active);
      setNotice('Customer memo saved.');
      if (profile.active && !data.active) setRefresh((value) => value + 1);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Unable to save customer memo.');
    } finally { setBusy(false); }
  }

  const visits = profile?.visits || [];
  const clinicYear = profile?.currentYear || currentYear;
  const years = Array.from(new Set([clinicYear, ...visits.map((visit) => Number(visit.date.slice(0, 4)))]))
    .filter((year) => Number.isInteger(year) && year >= 1900 && year <= clinicYear).sort((a, b) => a - b);
  const rangeVisits = visits.filter((visit) => Number(visit.date.slice(0, 4)) >= fromYear && Number(visit.date.slice(0, 4)) <= toYear);
  const services = new Map<string, number>();
  rangeVisits.forEach((visit) => services.set(visit.serviceName, (services.get(visit.serviceName) || 0) + 1));
  const favorite = [...services.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  const input = 'mt-1 w-full rounded-xl border border-slate-300 bg-white px-3 py-2.5 text-sm text-slate-900 shadow-sm outline-none transition focus:border-emerald-600 focus:ring-4 focus:ring-emerald-100';

  return <section className="space-y-5">
    <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
      <div className="border-b border-emerald-100 bg-gradient-to-r from-emerald-50 via-white to-white px-5 py-5 sm:px-6">
        <div className="flex items-center gap-3">
          <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-emerald-800 text-white shadow-sm"><UsersRound aria-hidden="true" className="h-5 w-5" /></span>
          <h2 className="text-xl font-bold tracking-tight text-slate-950">{tr('Customer profiles')}</h2>
        </div>
      </div>
      <div className="p-5 sm:p-6">
        <label className="block text-xs font-bold text-slate-700">{tr('Search existing customers by name, email or phone')}
          <span className="relative mt-2 block">
            <Search aria-hidden="true" className="pointer-events-none absolute left-4 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <input value={search} maxLength={150} onChange={(event) => { setSearch(event.target.value); setSelected(null); setProfile(null); }} className={`${input} mt-0 py-3 pl-11`} />
          </span>
        </label>
      {searching && <p role="status" className="mt-3 text-xs text-slate-500">{tr('Searching customers...')}</p>}
      {!selected && customers.length > 0 && <div className="mt-3 space-y-2">{customers.map((customer) =>
        <button type="button" key={`${customer.email}|${customer.phone}|${customer.name}`} onClick={() => { setProfile(null); setSelected(customer); setSearch(customer.name || customer.email || customer.phone); setCustomers([]); }}
          className="group flex w-full items-center gap-3 rounded-xl border border-slate-200 bg-white p-3 text-left text-sm transition hover:border-emerald-200 hover:bg-emerald-50/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-600 sm:p-4">
          <span className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${customer.kind === 'together' ? 'bg-violet-100 text-violet-700' : 'bg-emerald-100 text-emerald-700'}`}>
            {customer.kind === 'together' ? <UsersRound aria-hidden="true" className="h-5 w-5" /> : <UserRound aria-hidden="true" className="h-5 w-5" />}
          </span>
          <span className="min-w-0 flex-1">
            <span className="block break-words font-bold text-slate-900">{customer.name || customer.email || customer.phone}</span>
            <span className={`mt-1 inline-block rounded-full px-2 py-0.5 text-[10px] font-bold ${customer.kind === 'together' ? 'bg-violet-100 text-violet-900' : 'bg-emerald-100 text-emerald-900'}`}>{tr(customer.kind === 'together' ? 'Previously booked together' : 'Individual')}</span>
            {customer.inferred && <span className="ml-2 text-[11px] text-slate-600">{tr('Name from a shared booking · confirm details')}</span>}
            <span className="mt-1 block break-words text-xs text-slate-500">{[customer.email, customer.phone].filter(Boolean).join(' / ')}</span>
          </span>
          <ChevronRight aria-hidden="true" className="h-4 w-4 shrink-0 text-slate-400 transition group-hover:text-emerald-700" />
        </button>)}</div>}
      {!selected && search.trim() && !searching && !customers.length && !error && <p className="mt-3 rounded-xl bg-slate-50 p-4 text-sm text-slate-500">{tr('No matching customers.')}</p>}
      </div>
    </div>
    {error && <div role="alert" className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-800">{tr(error)} {selected && <button type="button" onClick={() => setRefresh((value) => value + 1)} className="font-semibold underline">{tr('Reload profile')}</button>}</div>}
    {selected && !profile && !error && <p role="status" className="rounded-xl border border-slate-200 bg-white p-4 text-sm text-slate-600">{tr('Loading customer profile...')}</p>}
    {selected && profile && <>
      <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
        <div className="flex items-start gap-4 bg-gradient-to-r from-slate-950 to-emerald-900 px-5 py-6 text-white sm:px-6">
          <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl border border-white/20 bg-white/10">
            {selected.kind === 'together' ? <UsersRound aria-hidden="true" className="h-6 w-6" /> : <UserRound aria-hidden="true" className="h-6 w-6" />}
          </span>
          <div className="min-w-0">
            <h3 className="break-words text-xl font-bold">{selected.name || selected.email || selected.phone}</h3>
            <p className="mt-1 break-words text-sm text-emerald-100">{[selected.email, selected.phone].filter(Boolean).join(' / ')}</p>
            <p className="mt-3 max-w-3xl text-xs leading-relaxed text-emerald-100">{tr('Visit history, memos and membership use the contact details and may include other people sharing them.')}</p>
          </div>
        </div>
        <div className="grid gap-5 p-5 sm:p-6 lg:grid-cols-2">
        <form onSubmit={save} className="space-y-3 rounded-2xl border border-amber-200 bg-amber-50/60 p-4 sm:p-5">
          <label className="block text-sm font-bold text-slate-900">{tr('Customer memo · staff only')}
            <textarea rows={3} maxLength={2000} value={note} onChange={(event) => setNote(event.target.value)} className={input} />
          </label>
          <p className="text-xs leading-relaxed text-slate-600">{tr('Active memos appear to staff when booking and opening appointments. Do not include medical information.')}</p>
          <label className="flex items-center gap-2 text-sm font-semibold text-slate-700"><input type="checkbox" checked={active} onChange={(event) => setActive(event.target.checked)} className="h-4 w-4 accent-emerald-800" />{tr('Show this memo on appointments')}</label>
          <button type="submit" disabled={busy || (note === profile.note && active === profile.active)} className="rounded-xl bg-emerald-800 px-4 py-2.5 text-sm font-bold text-white shadow-sm transition hover:bg-emerald-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-600 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50">{tr(busy ? 'Saving...' : 'Save customer memo')}</button>
          {notice && <p role="status" className="text-xs text-emerald-800">{tr(notice)}</p>}
        </form>
        <div className="rounded-2xl border border-slate-200 bg-slate-50/70 p-4 sm:p-5">
          <h4 className="flex items-center gap-2 text-sm font-bold text-slate-900"><ClipboardList aria-hidden="true" className="h-4 w-4 text-emerald-700" />{tr('Removed memo history')}</h4>
          {profile.memoHistory.length === 0 ? <p className="mt-3 text-xs text-slate-500">{tr('No removed memos yet.')}</p> :
            <ul className="mt-3 space-y-2">{profile.memoHistory.map((entry, index) => <li key={`${entry.removed_at}|${index}`} className="rounded-xl border border-slate-200 bg-white p-3 text-sm">
              <p className="whitespace-pre-wrap break-words">{entry.note}</p>
              <p className="mt-1 text-xs text-slate-500">{tr('Removed')}: {new Date(entry.removed_at).toLocaleString(locale)}{entry.removed_by ? ` · ${entry.removed_by}` : ''}</p>
            </li>)}</ul>}
        </div>
        </div>
      </div>
      <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
        <div className="flex items-start gap-3">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-emerald-100 text-emerald-800"><BarChart3 aria-hidden="true" className="h-5 w-5" /></span>
          <div>
            <h3 className="text-lg font-bold text-slate-950">{tr('Visit frequency')}</h3>
            <p className="mt-1 text-xs leading-relaxed text-slate-500">{tr('Past appointments only; cancelled and no-show appointments are excluded.')}</p>
          </div>
        </div>
        <div className="mt-5 flex flex-wrap gap-3">
          <label className="text-xs font-bold text-slate-700">{tr('From year')}<select value={fromYear} onChange={(event) => { const year = Number(event.target.value); setFromYear(year); if (year > toYear) setToYear(year); }} className={input}>{years.map((year) => <option key={year}>{year}</option>)}</select></label>
          <label className="text-xs font-bold text-slate-700">{tr('To year')}<select value={toYear} onChange={(event) => { const year = Number(event.target.value); setToYear(year); if (year < fromYear) setFromYear(year); }} className={input}>{years.map((year) => <option key={year}>{year}</option>)}</select></label>
        </div>
        <div className="mt-5 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          {[[tr('Visits in selected years'), String(rangeVisits.length)], [tr('Last visit'), visits[0]?.date || '—'], [tr('Most booked service'), favorite ? tr(favorite) : '—'], [tr('Loyalty'), engagement?.loyalty || tr('Not found or unavailable')]].map(([label, value]) => <div key={label} className="rounded-2xl border border-emerald-100 bg-gradient-to-br from-emerald-50 to-white p-4"><span className="block text-xs font-semibold text-slate-600">{label}</span><strong className="mt-2 block break-words text-base text-emerald-950">{value}</strong></div>)}
        </div>
        <div className="mt-5 overflow-x-auto rounded-xl border border-slate-200"><table className="w-full min-w-[700px] text-center text-xs">
          <thead className="bg-slate-50 text-slate-600"><tr><th className="p-3 text-left"><span className="inline-flex items-center gap-1"><CalendarDays aria-hidden="true" className="h-3.5 w-3.5" />{tr('Year')}</span></th>{Array.from({ length: 12 }, (_, month) => <th key={month} className="p-3">{new Intl.DateTimeFormat(locale, { month: 'short', timeZone: 'UTC' }).format(new Date(Date.UTC(2020, month, 1)))}</th>)}</tr></thead>
          <tbody>{Array.from({ length: toYear - fromYear + 1 }, (_, index) => fromYear + index).map((year) => <tr key={year} className="border-t border-slate-100"><th className="p-3 text-left text-slate-800">{year}</th>{Array.from({ length: 12 }, (_, month) => {
            const key = `${year}-${String(month + 1).padStart(2, '0')}`;
            return <td key={key} className="p-3 text-slate-600">{rangeVisits.filter((visit) => visit.date.startsWith(key)).length}</td>;
          })}</tr>)}</tbody>
        </table></div>
      </div>
      <CustomerVisits customerName={selected.name} email={selected.email} phone={selected.phone} onPrintReceipt={onPrintReceipt} />
    </>}
  </section>;
}
