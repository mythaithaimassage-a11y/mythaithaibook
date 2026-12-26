import { useEffect, useState } from 'react';
import { useTranslation } from './localization';

export default function CustomerMemoAlert({ email, phone }: { email: string; phone: string }) {
  const { translate: tr } = useTranslation();
  const [memo, setMemo] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    setMemo('');
    setError('');
    if (!email && !phone) return;
    const controller = new AbortController();
    fetch(`/api/booking?${new URLSearchParams({ view: 'customer-profile', email, phone })}`, { signal: controller.signal, cache: 'no-store' })
      .then(async (response) => {
        const data = await response.json();
        if (!response.ok) throw new Error(data.message || 'Unable to load customer memo.');
        if (!controller.signal.aborted) setMemo(data.active ? data.note : '');
      })
      .catch((failure) => {
        if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : 'Unable to load customer memo.');
      });
    return () => controller.abort();
  }, [email, phone]);

  if (error) return <p role="alert" className="rounded-lg bg-red-50 p-3 text-xs text-red-800">{tr('Unable to load customer memo.')}: {tr(error)}</p>;
  if (!memo) return null;
  return <section role="alert" className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950">
    <h3 className="font-bold">{tr('Customer memo · staff only')}</h3>
    <p className="mt-1 whitespace-pre-wrap break-words">{memo}</p>
  </section>;
}
