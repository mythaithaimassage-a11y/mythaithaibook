import { useCallback, useEffect, useState } from 'react';
import { CalendarPlus, Download, FileDown, Mail, PackagePlus, PackageCheck, RotateCcw } from 'lucide-react';
import { useTranslation } from './localization';
import QuickPackage, { type CustomerPackage } from './QuickPackage';
import ResponsiveTable from './ResponsiveTable';

export type Visit = {
  bookingId: string; branchName: string; serviceName: string; therapistName: string; date: string; time: string;
  total: number; paid: number; receiptNumber: string; status: string; durationMinutes: number;
  package?: { number: number; sessions: number; balance: number } | null;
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
  const rows = statement.visits.map((visit) => {
    const pkg = visit.package;
    return `<tr><td class="nw">${escapeHtml(visit.date)}<small>${escapeHtml(visit.time)}</small></td><td>${escapeHtml(visit.serviceName)}${pkg ? `<span class="tag">Session ${pkg.number}/${pkg.sessions} &middot; ${pkg.balance} left</span>` : ''}</td><td>${escapeHtml(visit.therapistName || '-')}</td><td>${escapeHtml(visit.branchName)}</td><td>${escapeHtml(visit.receiptNumber || '-')}</td><td class="r">${money(visit.total)}</td><td class="r">${money(visit.paid)}</td></tr>`;
  }).join('');
  const contact = [profile.address, profile.phone, profile.email].filter(Boolean).map(escapeHtml).join(' &middot; ');
  const css = '@page{size:A4;margin:14mm}*{box-sizing:border-box}body{font:13px/1.45 "Helvetica Neue",Arial,sans-serif;color:#17231e;max-width:900px;margin:0 auto;padding:32px 28px}.head{display:flex;justify-content:space-between;align-items:flex-end;border-bottom:3px solid #087765;padding-bottom:14px}h1{margin:0;font-size:22px;letter-spacing:.02em;text-transform:uppercase;color:#064e43}.contact{margin:4px 0 0;color:#65716b;font-size:12px}.title{text-align:right}.title h2{margin:0;font-size:16px;color:#087765}.title p{margin:2px 0 0;color:#65716b;font-size:12px}.cust{margin:18px 0 6px;padding:12px 16px;background:#f2f8f5;border-radius:8px}.cust strong{display:block;font-size:15px}table{width:100%;border-collapse:collapse;margin-top:14px}th{background:#087765;color:#fff;text-align:left;padding:9px 8px;font-size:11px;text-transform:uppercase;letter-spacing:.04em}td{padding:8px;border-bottom:1px solid #e5ebe7;vertical-align:top}tbody tr:nth-child(even){background:#f8fbf9}tr{page-break-inside:avoid}thead{display:table-header-group}small{display:block;color:#65716b}.nw{white-space:nowrap}.r{text-align:right;white-space:nowrap}th.r{text-align:right}.tag{display:block;margin-top:2px;color:#087765;font-size:11px;font-weight:bold}.total{margin-top:18px;display:flex;justify-content:flex-end;gap:28px;padding:14px 16px;background:#064e43;color:#fff;border-radius:8px;font-size:14px}.total b{font-size:16px}.foot{margin-top:18px;color:#65716b;font-size:11px;text-align:center}@media print{body{padding:0}th,.total,.cust,tbody tr:nth-child(even){-webkit-print-color-adjust:exact;print-color-adjust:exact}}';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Visit receipt summary</title><style>${css}</style></head><body><div class="head"><div><h1>${escapeHtml(profile.businessName)}</h1><p class="contact">${contact}</p></div><div class="title"><h2>Visit receipt summary</h2><p>Generated ${new Date().toLocaleDateString('en-CA')}</p></div></div><div class="cust"><strong>${escapeHtml(statement.customerName || 'Customer')}</strong>${escapeHtml(statement.email)}</div><table><thead><tr><th>Date</th><th>Service</th><th>Therapist</th><th>Branch</th><th>Receipt</th><th class="r">Amount</th><th class="r">Paid</th></tr></thead><tbody>${rows}</tbody></table><div class="total"><span>${statement.visits.length} visit(s)</span><span>Total <b>${money(statement.totalAmount)}</b></span><span>Paid <b>${money(statement.totalPaid)}</b></span></div><p class="foot">Thank you for choosing ${escapeHtml(profile.businessName)}.</p></body></html>`;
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
  const downloadPdf = () => {
    if (!data) return;
    const frame = document.createElement('iframe');
    frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0';
    frame.srcdoc = statementHtml(data.statement, data.businessProfile);
    frame.onload = () => {
      frame.contentWindow?.focus();
      frame.contentWindow?.print();
      setTimeout(() => frame.remove(), 60000);
    };
    document.body.appendChild(frame);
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
  const button = 'inline-flex min-h-10 min-w-10 items-center justify-center rounded-lg border border-stone-300 bg-white p-2 text-stone-700 shadow-sm hover:bg-stone-50 disabled:opacity-50';
  const primary = 'inline-flex min-h-10 min-w-10 items-center justify-center rounded-lg bg-emerald-800 p-2 text-white shadow-sm hover:bg-emerald-900 disabled:opacity-50';
  const packageVisits = visits.filter((visit) => visit.package).length;

  return (
    <section className="space-y-4 rounded-2xl border border-emerald-200 bg-white p-4 shadow-sm" aria-label={tr('Visit history')}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h4 className="text-base font-extrabold text-emerald-950">{tr('Visit history & receipts')}</h4>
          {last && <p className="mt-1 text-xs text-stone-600">{tr('Last visit')}: <strong>{last.date}</strong> {formatTime(last.time)} · {tr(last.serviceName)} · {last.therapistName || tr('Therapist not assigned')}</p>}
        </div>
        <div className="flex flex-wrap gap-2">
          {onBookAgain && last && <button type="button" className={primary} title={tr('Book again')} aria-label={tr('Book again')} onClick={() => onBookAgain(last)}><CalendarPlus className="h-4 w-4" /></button>}
          <button type="button" className={button} title={tr('Download all visits')} aria-label={tr('Download all visits')} disabled={!visits.length || Boolean(busy)} onClick={downloadAll}><Download className="h-4 w-4" /></button>
          <button type="button" className={button} title={tr('Download PDF')} aria-label={tr('Download PDF')} disabled={!visits.length || Boolean(busy)} onClick={downloadPdf}><FileDown className="h-4 w-4" /></button>
          <button type="button" className={button} disabled={!email} title={tr(email ? 'Add package' : 'An email is required to add a package')} aria-label={tr('Add package')} onClick={() => setAddingPackage(true)}><PackagePlus className="h-4 w-4" /></button>
          <button type="button" className={button} disabled={!visits.length || !email || Boolean(busy)} title={tr(email ? 'Email all visits' : 'No email on file')} aria-label={tr(busy === 'all' ? 'Sending...' : 'Email all visits')} onClick={() => void emailAll()}><Mail className="h-4 w-4" /></button>
        </div>
      </div>
      {packages.length > 0 && <div className="flex flex-wrap gap-2 text-[11px]">{packages.map((item) => <span key={item.package_id} className="rounded-full bg-white px-2.5 py-1 font-semibold text-emerald-900 ring-1 ring-emerald-200">{tr(item.package_name)} · {item.remaining_minutes} {tr('min left')}</span>)}</div>}
      {loading && <p role="status" className="text-xs text-stone-500">{tr('Loading visits...')}</p>}
      {error && <p role="alert" className="rounded-lg bg-red-50 p-2 text-xs text-red-800">{tr(error)}</p>}
      {notice && <p role="status" className="rounded-lg bg-emerald-100 p-2 text-xs text-emerald-900">{tr(notice)}</p>}
      {!loading && data && !visits.length && <p className="text-xs text-stone-500">{tr('No previous visits found for this customer.')}</p>}
      {visits.length > 0 && <>
        <div className="max-h-80 overflow-auto rounded-xl border border-stone-200 bg-white">
          <ResponsiveTable className="w-full text-left text-xs">
            <thead className="sticky top-0 bg-emerald-800 text-[10px] uppercase tracking-wide text-white"><tr>{['Date', 'Service', 'Therapist', 'Amount', 'Paid', 'Receipt'].map((label) => <th key={label} className="p-2">{tr(label)}</th>)}</tr></thead>
            <tbody>{visits.map((visit) => (
              <tr key={visit.bookingId} className={`border-t border-stone-100 align-top odd:bg-white even:bg-stone-50/70 ${visit.package ? 'border-l-4 border-l-emerald-500' : ''}`}>
                <td className="p-2 whitespace-nowrap">{visit.date}<span className="block text-stone-500">{formatTime(visit.time)}</span></td>
                <td className="p-2">{tr(visit.serviceName)}<span className="block text-stone-500">{visit.branchName}</span>{visit.package && <span className="block font-semibold text-emerald-800">{tr('Session')} {visit.package.number}/{visit.package.sessions} · {visit.package.balance} {tr('left')}</span>}</td>
                <td className="p-2">{visit.therapistName || '-'}</td>
                <td className="p-2 whitespace-nowrap font-semibold">{money(visit.total)}</td>
                <td className={`p-2 whitespace-nowrap font-semibold ${visit.paid > 0 ? 'text-emerald-800' : 'text-stone-400'}`}>{money(visit.paid)}</td>
                <td className="p-2"><div className="flex flex-wrap gap-1">
                  {onBookAgain && <button type="button" className={button} title={tr('Book again')} aria-label={tr('Book again')} onClick={() => onBookAgain(visit)}><RotateCcw className="h-4 w-4" /></button>}
                  <button type="button" className={button} title={tr(visit.receiptNumber ? 'Download' : 'Issue & download')} aria-label={tr(visit.receiptNumber ? 'Download' : 'Issue & download')} disabled={Boolean(busy)} onClick={() => void individual(visit, false)}><FileDown className="h-4 w-4" /></button>
                  <button type="button" className={button} title={tr('Email')} aria-label={tr('Email')} disabled={Boolean(busy) || !email} onClick={() => void individual(visit, true)}><Mail className="h-4 w-4" /></button>
                  {!visit.receiptNumber && /confirmed|completed/i.test(visit.status) && usablePackages.length > 0 && <button type="button" className={button} title={tr('Use package')} aria-label={tr('Use package')} disabled={Boolean(busy)} onClick={() => setLinking({ bookingId: visit.bookingId, packageId: usablePackages[0].package_id })}><PackageCheck className="h-4 w-4" /></button>}
                </div>
                {linking?.bookingId === visit.bookingId && <div className="mt-2 flex flex-wrap items-center gap-1">
                  <select value={linking.packageId} onChange={(event) => setLinking({ bookingId: visit.bookingId, packageId: event.target.value })} className="rounded-lg border border-stone-300 px-2 py-1 text-[11px]">{usablePackages.map((item) => <option key={item.package_id} value={item.package_id}>{tr(item.package_name)} ({item.remaining_minutes} {tr('min left')})</option>)}</select>
                  <button type="button" className="rounded-lg bg-emerald-800 px-2.5 py-1.5 text-[11px] font-bold text-white disabled:opacity-50" disabled={Boolean(busy)} onClick={() => void usePackage(visit, linking.packageId)}>{tr('Deduct')} {visit.durationMinutes} {tr('min')}</button>
                  <button type="button" className="rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-[11px] font-bold text-stone-700" onClick={() => setLinking(null)}>{tr('Cancel')}</button>
                </div>}</td>
              </tr>))}</tbody>
          </ResponsiveTable>
        </div>
        <div className="grid grid-cols-2 gap-2 text-center sm:grid-cols-4">
          {[[tr('Visits'), String(visits.length)], [tr('Package sessions'), String(packageVisits)], [tr('Total'), money(data!.statement.totalAmount)], [tr('Paid'), money(data!.statement.totalPaid)]].map(([label, value]) => <div key={label} className="rounded-xl bg-emerald-50 px-2 py-2"><div className="text-[10px] font-bold uppercase tracking-wide text-emerald-800">{label}</div><div className="text-sm font-extrabold text-emerald-950">{value}</div></div>)}
        </div>
      </>}
      {addingPackage && <QuickPackage customerName={customerName || data?.statement.customerName || ''} email={email} phone={phone} onClose={() => setAddingPackage(false)} onRegistered={() => {
        setAddingPackage(false);
        setNotice('Package added. Use "Use package" on a visit to deduct it.');
        void loadPackages();
      }} />}
    </section>
  );
}
