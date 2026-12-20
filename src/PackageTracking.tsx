import { useEffect, useState } from 'react';
import ResponsiveTable from './ResponsiveTable';
import { readWixResponse } from './wixImportApi';
import { useTranslation } from './localization';

type Usage = {
  bookingId: string; remainingSessions: number; allocatedTotal: number;
  minutesDeducted?: number; remainingMinutes?: number; sessionNumber?: number;
};
type Package = {
  package_id: string; email: string; customer_name: string; customer_phone?: string; package_name: string;
  purchase_reference: string; purchase_date: string; duration_minutes: number;
  initial_remaining: number; remaining_sessions: number; remaining_minutes: number; subtotal: number; tax_rate: number; usages: Usage[];
};

export default function PackageTracking({ onViewBookings }: { onViewBookings: () => void }) {
  const { translate: tr } = useTranslation();
  const [packages, setPackages] = useState<Package[]>([]);
  const [total, setTotal] = useState(0);
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [offset, setOffset] = useState(0);
  const [refresh, setRefresh] = useState(0);
  const [selectedId, setSelectedId] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const selected = packages.find((pkg) => pkg.package_id === selectedId);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    const params = new URLSearchParams({ view: 'packages', search: query, offset: String(offset) });
    fetch(`/api/booking?${params}`, { signal: controller.signal, cache: 'no-store' })
      .then((response) => readWixResponse<{ packages: Package[]; total: number }>(response))
      .then((data) => { setPackages(data.packages); setTotal(data.total); })
      .catch((failure: unknown) => {
        if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : 'Unable to load packages.');
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [query, offset, refresh]);

  return <section className="space-y-5 rounded-2xl border border-slate-200 bg-white p-6 shadow-sm">
    <h2 className="text-lg font-bold">{tr('Package tracking')}</h2>
    <p className="rounded-lg bg-amber-50 p-3 text-xs text-amber-900">{tr('Packages are discontinued. Existing records are read-only; new registrations and deductions are unavailable.')}</p>
    {error && <p role="alert" className="text-sm text-red-700">{tr(error)}</p>}
    <form className="flex gap-2" onSubmit={(event) => { event.preventDefault(); setQuery(search); setOffset(0); setSelectedId(''); setRefresh((value) => value + 1); }}>
      <input aria-label={tr('Search packages by customer, email or purchase reference')} value={search} maxLength={200} onChange={(event) => setSearch(event.target.value)} placeholder={tr('Find customer / email / purchase reference')} className="min-w-0 flex-1 rounded-lg border px-3 py-2 text-sm" />
      <button className="rounded-lg border px-3 text-sm font-semibold">{tr('Search / refresh')}</button>
    </form>
    {loading ? <p role="status">{tr('Loading packages...')}</p> : <div className="overflow-x-auto"><ResponsiveTable className="w-full text-left text-xs">
      <thead><tr>{['Customer', 'Package / purchase', 'Balance', 'Tracked visits', 'Action'].map((label) => <th key={label} className="p-3">{tr(label)}</th>)}</tr></thead>
      <tbody>{packages.map((pkg) => <tr key={pkg.package_id} className="border-t">
        <td className="p-3">{pkg.customer_name}<span className="block">{pkg.email}</span>{pkg.customer_phone && <span className="block">{pkg.customer_phone}</span>}</td>
        <td className="p-3">{tr(pkg.package_name)} | {tr('{minutes} min', { minutes: pkg.duration_minutes })}<span className="block">{pkg.purchase_reference} | {pkg.purchase_date}</span><span className="block font-mono">{pkg.package_id}</span><span className="block">{tr('Price ($)')}: ${Number(pkg.subtotal).toFixed(2)} · {tr('Tax rate')}: {Number(pkg.tax_rate) * 100}%</span></td>
        <td className="p-3 font-semibold">{tr('{minutes} prepaid minutes remaining', { minutes: pkg.remaining_minutes })}<span className="block font-normal">{tr('{remaining} session-equivalents remaining', { remaining: pkg.remaining_sessions })}</span><span className="block font-normal">{tr('Starting verified balance: {balance}', { balance: pkg.initial_remaining })}</span></td>
        <td className="p-3">{tr('{count} linked visits', { count: pkg.usages.length })}</td>
        <td className="p-3"><button type="button" className="rounded border px-3 py-2" onClick={() => setSelectedId(pkg.package_id)}>{tr('View history')}</button></td>
      </tr>)}</tbody>
    </ResponsiveTable>{!packages.length && <p className="p-3 text-sm">{tr('No matching packages.')}</p>}</div>}
    <div className="flex items-center gap-3 text-sm"><button disabled={offset === 0} onClick={() => { setOffset(Math.max(0, offset - 50)); setSelectedId(''); }} className="rounded border p-2 disabled:opacity-40">{tr('Previous')}</button><span>{tr('{count} packages', { count: total })}</span><button disabled={offset + 50 >= total} onClick={() => { setOffset(offset + 50); setSelectedId(''); }} className="rounded border p-2 disabled:opacity-40">{tr('Next')}</button></div>
    {selected && <div className="space-y-3 rounded-xl border p-4">
      <h3 className="font-semibold">{tr('{package} - {remaining} sessions remaining', { package: tr(selected.package_name), remaining: selected.remaining_sessions })}</h3>
      <ul className="space-y-2 text-xs">{selected.usages.map((usage) => <li key={usage.bookingId}>{usage.minutesDeducted !== undefined
        ? tr('{minutes} prepaid minutes used | {id} | {remainingMinutes} minutes ({remaining} session-equivalents) remained | allocated ${total}', { minutes: usage.minutesDeducted, id: usage.bookingId, remainingMinutes: usage.remainingMinutes ?? '', remaining: usage.remainingSessions, total: usage.allocatedTotal.toFixed(2) })
        : tr('Session {session} of 4 | {id} | 1 deducted | {remaining} remained after visit | allocated ${total}', { session: usage.sessionNumber ?? 4 - usage.remainingSessions, id: usage.bookingId, remaining: usage.remainingSessions, total: usage.allocatedTotal.toFixed(2) })}</li>)}</ul>
    </div>}
    <button type="button" onClick={onViewBookings} className="rounded border px-4 py-2 text-sm">{tr('View bookings / issue receipt')}</button>
  </section>;
}
