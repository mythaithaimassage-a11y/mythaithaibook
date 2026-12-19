import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { useTranslation } from './localization';

export type CustomerPackage = {
  package_id: string; package_name: string; purchase_date: string; duration_minutes: number; remaining_minutes: number; remaining_sessions: number;
};
type Props = {
  customerName: string;
  email: string;
  phone: string;
  onClose: () => void;
  onRegistered: (pkg: CustomerPackage) => void;
};

type CataloguePackage = { name: string; duration: number; price: number; hotStonePrice: number };
const fallbackPresets: CataloguePackage[] = [
  { name: 'Package: 60 min x 4 Sessions', duration: 60, price: 360, hotStonePrice: 40 },
  { name: 'Package: 90 min x 4 Sessions', duration: 90, price: 540, hotStonePrice: 40 },
];

export default function QuickPackage({ customerName, email, phone, onClose, onRegistered }: Props) {
  const { translate: tr } = useTranslation();
  const dialog = useRef<HTMLDialogElement>(null);
  const [presets, setPresets] = useState(fallbackPresets);
  const [preset, setPreset] = useState('0');
  const [hotStone, setHotStone] = useState(false);
  const [price, setPrice] = useState(String(fallbackPresets[0].price));
  const [remaining, setRemaining] = useState('4');
  const [date, setDate] = useState(new Date().toLocaleDateString('en-CA'));
  const [confirmed, setConfirmed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  useEffect(() => {
    fetch('/api/booking?view=business-profile').then((response) => response.json()).then((data) => {
      const list = JSON.parse(data.profile?.packageCatalogue || '[]') as CataloguePackage[];
      if (list.length) { setPresets(list); setPreset('0'); setHotStone(false); setPrice(String(list[0].price)); }
    }).catch(() => undefined);
  }, []);

  const recalc = (value: string, withHotStone: boolean) => {
    const item = presets[Number(value)];
    if (item) setPrice(String(Math.round((item.price + (withHotStone ? item.hotStonePrice : 0)) * 100) / 100));
  };
  const choosePreset = (value: string) => { setPreset(value); recalc(value, hotStone); };
  const toggleHotStone = (checked: boolean) => { setHotStone(checked); recalc(preset, checked); };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setError('');
    try {
      const selected = presets[Number(preset)];
      const response = await fetch('/api/booking?view=package-register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email, customerName, customerPhone: phone, packageName: hotStone ? `${selected.name} + Hot Stone` : selected.name,
          purchaseReference: `${date}-${selected.duration}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`,
          purchaseDate: date, durationMinutes: selected.duration, remainingSessions: Number(remaining),
          subtotal: Number(price), taxRate: 0.13, confirmed,
        }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || 'Unable to register this package.');
      onRegistered(data.package);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Unable to register this package.');
    } finally {
      setSaving(false);
    }
  };
  const inputClass = 'mt-1 w-full rounded-lg border border-stone-300 bg-white px-3 py-2.5 text-sm font-normal text-stone-900';

  return (
    <dialog ref={dialog} onCancel={(event) => { event.preventDefault(); if (!saving) onClose(); }} className="w-[calc(100%_-_2rem)] max-w-md rounded-2xl bg-white p-0 shadow-xl backdrop:bg-slate-950/55">
      <div className="flex items-center justify-between border-b border-stone-200 p-5">
        <div><h2 className="text-lg font-bold text-stone-900">{tr('Add package')}</h2><p className="mt-1 text-xs text-stone-500">{customerName} · {email}</p></div>
        <button type="button" disabled={saving} onClick={onClose} aria-label={tr('Close')} className="rounded-lg p-2 hover:bg-stone-100"><X className="h-5 w-5" /></button>
      </div>
      <form onSubmit={(event) => void submit(event)} className="space-y-4 p-5">
        <label className="block text-xs font-bold text-stone-700">{tr('Package')}<select value={preset} onChange={(event) => choosePreset(event.target.value)} className={inputClass}>{presets.map((item, index) => <option key={item.name} value={index}>{tr(item.name)}</option>)}</select></label>
        {(presets[Number(preset)]?.hotStonePrice ?? 0) > 0 && <label className="flex items-center gap-2 text-xs font-bold text-stone-700"><input type="checkbox" checked={hotStone} onChange={(event) => toggleHotStone(event.target.checked)} />{tr('Hot Stone add-on')} (+${presets[Number(preset)].hotStonePrice})</label>}
        <div className="grid grid-cols-2 gap-3">
          <label className="text-xs font-bold text-stone-700">{tr('Price before tax ($)')}<input required type="number" min="1" step="0.01" value={price} onChange={(event) => setPrice(event.target.value)} className={inputClass} /></label>
          <label className="text-xs font-bold text-stone-700">{tr('Sessions remaining')}<input required type="number" min="0" max="4" step="1" value={remaining} onChange={(event) => setRemaining(event.target.value)} className={inputClass} /></label>
          <label className="col-span-2 text-xs font-bold text-stone-700">{tr('Purchase date')}<input required type="date" value={date} onChange={(event) => setDate(event.target.value)} className={inputClass} /></label>
        </div>
        <label className="flex items-start gap-2 text-xs text-stone-700"><input type="checkbox" required checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} className="mt-0.5" /><span>{tr('I have verified the payment and remaining sessions. The customer is not charged or emailed.')}</span></label>
        {error && <p role="alert" className="rounded-lg bg-red-50 p-3 text-sm text-red-800">{tr(error)}</p>}
        <div className="flex justify-end gap-2"><button type="button" disabled={saving} onClick={onClose} className="rounded-lg border border-stone-300 px-4 py-2 text-sm">{tr('Cancel')}</button><button type="submit" disabled={saving || !confirmed} className="rounded-lg bg-emerald-800 px-4 py-2 text-sm font-bold text-white disabled:opacity-50">{tr(saving ? 'Saving...' : 'Save package')}</button></div>
      </form>
    </dialog>
  );
}
