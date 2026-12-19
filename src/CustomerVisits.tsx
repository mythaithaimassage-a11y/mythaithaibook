import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from './localization';
import QuickPackage, { type CustomerPackage } from './QuickPackage';

export type Visit = {
  bookingId: string; branchName: string; serviceName: string; therapistName: string; date: string; time: string;
  total: number; paid: number; receiptNumber: string; status: string; durationMinutes: number;
};
type Statement = { customerName: string; email: string; visits: Visit[]; totalAmount: number; totalPaid: number };
type Profile = { businessName?: string; address?: string; phone?: string; email?: string };
type Props = {
  customerName?: string;
  email: string;
  phone: string;
  onPrintReceipt: (data: unknown) => void;
  onBookAgain?: (visit: Visit) => void;
};

const money = (value: number) => `$${value.toFixed(2)}`;
const escapeHtml = (value: unknown) => String(value ?? '').replace(/[&<>"']/g, (char) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char] as string));

function statementHtml(statement: Statement, profile: Profile) {
  const rows = statement.visits.map((visit) => `<tr><td>${escapeHtml(visit.date)} ${escapeHtml(visit.time)}</td><td>${escapeHtml(visit.serviceName)}</td><td>${escapeHtml(visit.therapistName || '-')}</td><td>${escapeHtml(visit.branchName)}</td><td>${escapeHtml(visit.receiptNumber || '-')}</td><td style="text-align:right">${money(visit.total)}</td></tr>`).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Visit receipt summary</title><style>body{font:14px Arial,sans-serif;color:#17231e;max-width:860px;margin:32px auto;padding:0 24px}h1{margin:0}table{width:100%;border-collapse:collapse;margin-top:20px}th,td{text-align:left;padding:8px;border-bottom:1px solid #e5ebe7}th{background:#eff6f3}.total{margin-top:18px;border-top:2px solid #087765;padding-top:12px;font-weight:bold;font-size:16px}.muted{color:#65716b}</style></head><body><h1>${escapeHtml(profile.businessName)}</h1><p class="muted">${escapeHtml(profile.address)} ${escapeHtml(profile.phone)} ${escapeHtml(profile.email)}</p><h2>Visit receipt summary</h2><p>${escapeHtml(statement.customerName)} ${escapeHtml(statement.email)}</p><table><thead><tr><th>Date</th><th>Service</th><th>Therapist</th><th>Branch</th><th>Receipt</th><th style="text-align:right">Amount</th></tr></thead><tbody>${rows}</tbody></table><p class="total">${statement.visits.length} visit(s) · Total ${money(statement.totalAmount)} · Paid ${money(statement.totalPaid)}</p></body></html>`;
}

export default function CustomerVisits({ customerName = '', email, phone, onPrintReceipt, onBookAgain }: Props) {
  const { translate: tr, formatTime } = useTranslation();
  const [data, setData] = useState<{ statement: Statement; businessProfile: Profile } | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [packages, setPackages] = useState<CustomerPackage[]>([]);
  const [addingPackage, setAddingPackage] = useState(false);
  const [linking, setLinking] = useState<{ bookingId: string; packageId: string } | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    if (!email && !phone) return;
    setLoading(true);
    setError('');
    try {
      const response = await fetch(`/api/booking?${new URLSearchParams({ view: 'customer-statement', email, phone })}`, { signal, cache: 'no-store' });
      const body = await response.json();
      if (!response.ok) throw new Error(body.message || 'Unable to load visit history.');
      setData(body);
    } catch (failure) {
      if (!signal?.aborted) setError(failure instanceof Error ? failure.message : 'Unable to load visit history.');
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [email, phone]);

  const loadPackages = useCallback(async (signal?: AbortSignal) => {
    if (!email) { setPackages([]); return; }
    try {
      const response = await fetch(`/api/booking?${new URLSearchParams({ view: 'packages', search: email })}`, { signal, cache: 'no-store' });
      const body = await response.json();
      if (response.ok) setPackages((body.packages as Array<CustomerPackage & { email: string }>).filter((item) => item.email === email.toLowerCase()));
    } catch { /* packages are optional here */ }
  }, [email]);

  useEffect(() => {
    const controller = new AbortController();
    void loadPackages(controller.signal);
    return () => controller.abort();
  }, [loadPackages]);

  useEffect(() => {
    setData(null);
    setNotice('');
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const post = async (view: string, body: unknown) => {
    const response = await fetch(`/api/booking?view=${view}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.message || 'Request failed.');
    return result;
  };
  const run = async (key: string, action: () => Promise<void>) => {
    setBusy(key); setError(''); setNotice('');
    try { await action(); } catch (failure) { setError(failure instanceof Error ? failure.message : 'Request failed.'); } finally { setBusy(''); }
  };

  const downloadAll = () => {
    if (!data) return;
    const url = URL.createObjectURL(new Blob([statementHtml(data.statement, data.businessProfile)], { type: 'text/html' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `visit-summary-${(data.statement.customerName || 'customer').replace(/[^\w-]+/g, '-')}.html`;
    link.click();
    URL.revokeObjectURL(url);
  };
  const emailAll = () => run('all', async () => {
    await post('customer-statement-email', { email, phone });
    setNotice(`Visit summary emailed to ${email}.`);
  });
  const individual = (visit: Visit, resend: boolean) => run(`${visit.bookingId}${resend}`, async () => {
    const receipt = await post('issue-receipt', { bookingId: visit.bookingId, ...(resend ? { resend: true } : {}) });
    if (resend) setNotice(`Receipt ${receipt.receipt.number} emailed.`);
    else onPrintReceipt(receipt);
    await load();
  });

  const usePackage = (visit: Visit, packageId: string) => run(`pkg-${visit.bookingId}`, async () => {
    const result = await post('package-redeem', { packageId, bookingId: visit.bookingId });
    setNotice(`${result.usage?.minutesDeducted ?? visit.durationMinutes} prepaid minutes deducted for ${visit.date}.`);
    setLinking(null);
    await Promise.all([load(), loadPackages()]);
  });

  const visits = data?.statement.visits || [];
  const usablePackages = packages.filter((item) => item.remaining_minutes > 0);
  const last = visits[0];
  const button = 'rounded-lg border border-stone-300 px-2.5 py-1.5 text-[11px] font-bold text-stone-700 hover:bg-stone-50 disabled:opacity-50';

  return (
    <section className="space-y-3 rounded-xl border border-emerald-200 bg-emerald-50/40 p-4" aria-label={tr('Visit history')}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h4 className="text-sm font-bold text-stone-900">{tr('Visit history & receipts')}</h4>
          {last && <p className="mt-1 text-xs text-stone-600">{tr('Last visit')}: <strong>{last.date}</strong> {formatTime(last.time)} · {tr(last.serviceName)} · {last.therapistName || tr('Therapist not assigned')}</p>}
        </div>
        <div className="flex flex-wrap gap-2">
          {onBookAgain && last && <button type="button" className="rounded-lg bg-emerald-800 px-2.5 py-1.5 text-[11px] font-bold text-white hover:bg-emerald-900" onClick={() => onBookAgain(last)}>{tr('Book again')}</button>}
          <button type="button" className={button} disabled={!visits.length || Boolean(busy)} onClick={downloadAll}>{tr('Download all visits')}</button>
          <button type="button" className={button} disabled={!email} title={email ? undefined : tr('An email is required to add a package')} onClick={() => setAddingPackage(true)}>{tr('Add package')}</button>
          <button type="button" className={button} disabled={!visits.length || !email || Boolean(busy)} title={email ? undefined : tr('No email on file')} onClick={() => void emailAll()}>{busy === 'all' ? tr('Sending...') : tr('Email all visits')}</button>
        </div>
      </div>
      {packages.length > 0 && <div className="flex flex-wrap gap-2 text-[11px]">{packages.map((item) => <span key={item.package_id} className="rounded-full bg-white px-2.5 py-1 font-semibold text-emerald-900 ring-1 ring-emerald-200">{tr(item.package_name)} · {item.remaining_minutes} {tr('min left')}</span>)}</div>}
      {loading && <p role="status" className="text-xs text-stone-500">{tr('Loading visits...')}</p>}
      {error && <p role="alert" className="rounded-lg bg-red-50 p-2 text-xs text-red-800">{tr(error)}</p>}
      {notice && <p role="status" className="rounded-lg bg-emerald-100 p-2 text-xs text-emerald-900">{tr(notice)}</p>}
      {!loading && data && !visits.length && <p className="text-xs text-stone-500">{tr('No previous visits found for this customer.')}</p>}
      {visits.length > 0 && <>
        <div className="max-h-72 overflow-auto rounded-lg border border-stone-200 bg-white">
          <table className="w-full text-left text-xs">
            <thead className="sticky top-0 bg-stone-100"><tr>{['Date', 'Service', 'Therapist', 'Amount', 'Receipt'].map((label) => <th key={label} className="p-2">{tr(label)}</th>)}</tr></thead>
            <tbody>{visits.map((visit) => (
              <tr key={visit.bookingId} className="border-t border-stone-100 align-top">
                <td className="p-2 whitespace-nowrap">{visit.date}<span className="block text-stone-500">{formatTime(visit.time)}</span></td>
                <td className="p-2">{tr(visit.serviceName)}<span className="block text-stone-500">{visit.branchName}</span></td>
                <td className="p-2">{visit.therapistName || '-'}</td>
                <td className="p-2 whitespace-nowrap">{money(visit.total)}</td>
                <td className="p-2"><div className="flex flex-wrap gap-1">
                  {onBookAgain && <button type="button" className={button} onClick={() => onBookAgain(visit)}>{tr('Book again')}</button>}
                  <button type="button" className={button} disabled={Boolean(busy)} onClick={() => void individual(visit, false)}>{visit.receiptNumber ? tr('Download') : tr('Issue & download')}</button>
                  <button type="button" className={button} disabled={Boolean(busy) || !email} onClick={() => void individual(visit, true)}>{tr('Email')}</button>
                  {!visit.receiptNumber && /confirmed|completed/i.test(visit.status) && usablePackages.length > 0 && <button type="button" className={button} disabled={Boolean(busy)} onClick={() => setLinking({ bookingId: visit.bookingId, packageId: usablePackages[0].package_id })}>{tr('Use package')}</button>}
                </div>
                {linking?.bookingId === visit.bookingId && <div className="mt-2 flex flex-wrap items-center gap-1">
                  <select value={linking.packageId} onChange={(event) => setLinking({ bookingId: visit.bookingId, packageId: event.target.value })} className="rounded-lg border border-stone-300 px-2 py-1 text-[11px]">{usablePackages.map((item) => <option key={item.package_id} value={item.package_id}>{tr(item.package_name)} ({item.remaining_minutes} {tr('min left')})</option>)}</select>
                  <button type="button" className="rounded-lg bg-emerald-800 px-2.5 py-1.5 text-[11px] font-bold text-white disabled:opacity-50" disabled={Boolean(busy)} onClick={() => void usePackage(visit, linking.packageId)}>{tr('Deduct')} {visit.durationMinutes} {tr('min')}</button>
                  <button type="button" className={button} onClick={() => setLinking(null)}>{tr('Cancel')}</button>
                </div>}</td>
              </tr>))}</tbody>
          </table>
        </div>
        <p className="text-xs font-semibold text-stone-700">{visits.length} {tr('visit(s)')} · {tr('Total')} {money(data!.statement.totalAmount)} · {tr('Paid')} {money(data!.statement.totalPaid)}</p>
      </>}
      {addingPackage && <QuickPackage customerName={customerName || data?.statement.customerName || ''} email={email} phone={phone} onClose={() => setAddingPackage(false)} onRegistered={() => {
        setAddingPackage(false);
        setNotice('Package added. Use "Use package" on a visit to deduct it.');
        void loadPackages();
      }} />}
    </section>
  );
}
