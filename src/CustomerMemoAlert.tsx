import { useEffect, useState } from 'react';
import { useTranslation } from './localization';

export default function CustomerMemoAlert({ email, phone, allowClear = false }: { email: string; phone: string; allowClear?: boolean }) {
  const { translate: tr } = useTranslation();
  const [memo, setMemo] = useState('');
  const [version, setVersion] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    setMemo('');
    setError('');
    if (!email && !phone) return;
    const controller = new AbortController();
    fetch(`/api/booking?${new URLSearchParams({ view: 'customer-profile', email, phone })}`, { signal: controller.signal, cache: 'no-store' })
      .then(async (response) => {
        const data = await response.json();
        if (!response.ok) throw new Error(data.message || 'Unable to load customer memo.');
        if (!controller.signal.aborted) {
          setMemo(data.active ? data.note : '');
          setVersion(data.version);
        }
      })
      .catch((failure) => {
        if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : 'Unable to load customer memo.');
      });
    return () => controller.abort();
  }, [email, phone, refresh]);

  async function clearMemo() {
    if (busy || !window.confirm(tr('Remove this memo from future appointments? It will remain in the customer memo history.'))) return;
    setBusy(true);
    setError('');
    try {
      const response = await fetch('/api/booking?view=customer-profile', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, phone, note: memo, active: false, version }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || 'Unable to remove customer memo.');
      setMemo('');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Unable to remove customer memo.');
    } finally {
      setBusy(false);
    }
  }

  if (!memo && !error) return null;
  return <section role="alert" className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950">
    {memo && <>
      <h3 className="font-bold">{tr('Customer memo · staff only')}</h3>
      <p className="mt-1 whitespace-pre-wrap break-words">{memo}</p>
      {allowClear && <button type="button" disabled={busy} onClick={clearMemo} className="mt-2 rounded-lg border border-amber-700 px-3 py-1 text-xs font-bold disabled:opacity-50">{tr(busy ? 'Removing...' : 'Remove from future appointments')}</button>}
    </>}
    {error && <p role="alert" className="mt-2 text-xs text-red-800">{tr(error)} <button type="button" onClick={() => setRefresh((value) => value + 1)} className="underline">{tr('Reload memo')}</button></p>}
  </section>;
}
