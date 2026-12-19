import MobileHelp from './MobileHelp';
import ResponsiveTable from './ResponsiveTable';
import { useEffect, useMemo, useState } from 'react';
import { CalendarDays, CalendarX, Save, Trash2, Users } from 'lucide-react';
import { defaultTherapistShift, defaultTherapistWorkingHours, type TherapistWorkShift } from '../lib/work-schedule.js';
import { useTranslation } from './localization';

type Branch = { id: number; name: string };
type Therapist = {
  id: number | string; name: string; branches?: number[];
  schedule?: Record<string, number | null>;
  workingHours?: Record<string, { startTime: string; endTime: string }>;
};
type TimeOffBlock = { id: string; scope: string; therapistName: string; date: string; startTime: string; endTime: string; reason: string };
type Props = {
  branches: Branch[];
  therapists: Therapist[];
  initialBranchId: string;
  initialDate?: string;
  canManageTimeOff?: boolean;
  onBusyChange?: (busy: boolean) => void;
  onSaved?: () => void;
  onOpenFullSchedule: (branchId: string, date: string) => void;
};

function localDateKey(date: Date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function shiftKey(therapistId: number | string) {
  return String(therapistId);
}

export default function TodayWorkSchedule({ branches, therapists, initialBranchId, initialDate, canManageTimeOff = false, onBusyChange, onSaved, onOpenFullSchedule }: Props) {
  const { translate: tr, locale } = useTranslation();
  const [date, setDate] = useState(() => initialDate || localDateKey(new Date()));
  const [branchId, setBranchId] = useState(() =>
    branches.some((branch) => String(branch.id) === initialBranchId)
      ? initialBranchId
      : String(branches[0]?.id || ''),
  );
  const [overrides, setOverrides] = useState<Record<string, TherapistWorkShift>>({});
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [editingTherapist, setEditingTherapist] = useState<Therapist | null>(null);
  const [editShift, setEditShift] = useState<TherapistWorkShift | null>(null);
  const [blocks, setBlocks] = useState<TimeOffBlock[]>([]);
  const [offTherapist, setOffTherapist] = useState<Therapist | null>(null);
  const [offForm, setOffForm] = useState({ allDay: true, startTime: '12:00', endTime: '13:00', untilDate: '', reason: '' });

  const branchTherapists = useMemo(() => therapists.filter((therapist) =>
    (therapist.branches || []).some((id) => Number(id) === Number(branchId)) ||
    Object.values(therapist.schedule || {}).some((id) => Number(id) === Number(branchId)),
  ), [therapists, branchId]);
  const selectedBranch = branches.find((branch) => String(branch.id) === branchId);
  const selectedDateLabel = new Date(`${date}T12:00:00`).toLocaleDateString(locale, {
    weekday: 'long', month: 'long', day: 'numeric',
  });
  useEffect(() => { onBusyChange?.(saving); }, [saving, onBusyChange]);

  useEffect(() => {
    if (initialBranchId !== 'all' && branches.some((branch) => String(branch.id) === initialBranchId)) {
      setBranchId(initialBranchId);
    }
  }, [branches, initialBranchId]);

  useEffect(() => {
    if (branches.some((branch) => String(branch.id) === branchId)) return;
    setBranchId(String(branches[0]?.id || ''));
  }, [branches, branchId]);

  useEffect(() => {
    if (!date || !branchId) return;
    const controller = new AbortController();
    const month = date.slice(0, 7);
    setLoading(true);
    setError('');
    setOverrides({});
    fetch(`/api/booking?${new URLSearchParams({ view: 'staff-work-schedule', month, branchId })}`, {
      signal: controller.signal, cache: 'no-store',
    }).then(async (response) => {
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || `Server returned status ${response.status}`);
      if (!Array.isArray(data.overrides)) throw new Error('Saved work schedule could not be loaded. Refresh and try again.');
      if (!controller.signal.aborted) {
        setOverrides(Object.fromEntries(data.overrides
          .filter((entry: TherapistWorkShift) => entry.date === date)
          .map((entry: TherapistWorkShift) => [shiftKey(entry.therapistId), { ...entry, isOverride: true }])));
      }
    }).catch((failure: unknown) => {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : 'Saved work schedule could not be loaded.');
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [date, branchId]);

  const loadBlocks = async () => {
    try {
      const response = await fetch('/api/booking?view=unavailability', { cache: 'no-store' });
      const data = await response.json();
      if (response.ok && Array.isArray(data.blocks)) setBlocks(data.blocks);
    } catch { /* time off is optional here; the schedule still works */ }
  };
  useEffect(() => { if (canManageTimeOff) void loadBlocks(); }, [canManageTimeOff]);

  const blocksFor = (therapist: Therapist) => blocks.filter((block) =>
    block.scope === 'therapist' && block.date === date && block.therapistName.trim().toLowerCase() === therapist.name.trim().toLowerCase());

  const openTimeOff = (therapist: Therapist) => {
    setOffTherapist(therapist);
    setOffForm({ allDay: true, startTime: '12:00', endTime: '13:00', untilDate: '', reason: '' });
    setError('');
    setNotice('');
  };

  const saveTimeOff = async () => {
    if (!offTherapist) return;
    const until = offForm.untilDate && offForm.untilDate > date ? offForm.untilDate : date;
    const days: string[] = [];
    for (let cursor = new Date(`${date}T12:00:00`); localDateKey(cursor) <= until && days.length < 31; cursor.setDate(cursor.getDate() + 1)) days.push(localDateKey(cursor));
    const startTime = offForm.allDay ? '00:00' : offForm.startTime;
    const endTime = offForm.allDay ? '23:59' : offForm.endTime;
    if (!offForm.allDay && (!startTime || !endTime || startTime >= endTime)) {
      setError('Choose a valid start and end time. The end must be after the start.');
      return;
    }
    setSaving(true);
    setError('');
    try {
      const created: TimeOffBlock[] = [];
      for (const day of days) {
        const response = await fetch('/api/booking?view=unavailability', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ scope: 'therapist', therapistName: offTherapist.name, date: day, startTime, endTime, reason: offForm.reason }),
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.message || `Server returned status ${response.status}`);
        created.push(data.block);
      }
      setBlocks((current) => [...created, ...current]);
      setNotice('Time off was saved. New bookings are blocked for this time.');
      setOffTherapist(null);
      onSaved?.();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Unable to save time off.');
    } finally {
      setSaving(false);
    }
  };

  const removeTimeOff = async (id: string) => {
    setSaving(true);
    setError('');
    try {
      const response = await fetch('/api/booking?view=unavailability-delete', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || `Server returned status ${response.status}`);
      setBlocks((current) => current.filter((block) => block.id !== id));
      onSaved?.();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Unable to remove this time off.');
    } finally {
      setSaving(false);
    }
  };

  const openEditor = (therapist: Therapist) => {
    const saved = overrides[shiftKey(therapist.id)];
    setEditingTherapist(therapist);
    setEditShift(saved || defaultTherapistShift(therapist, branchId, date));
    setError('');
    setNotice('');
  };

  const saveShift = async (override: TherapistWorkShift | null) => {
    if (!editingTherapist) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const response = await fetch('/api/booking?view=staff-work-schedule', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          date,
          branchId: Number(branchId),
          therapistId: Number(editingTherapist.id),
          override,
        }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || `Server returned status ${response.status}`);
      setOverrides((current) => {
        const next = { ...current };
        if (data.override) next[shiftKey(editingTherapist.id)] = { ...data.override, isOverride: true };
        else delete next[shiftKey(editingTherapist.id)];
        return next;
      });
      setNotice(initialDate ? 'Therapist availability was saved for this date.' : 'Today’s therapist availability was saved to the work schedule.');
      setEditingTherapist(null);
      setEditShift(null);
      onSaved?.();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Unable to save therapist availability.');
    } finally {
      setSaving(false);
    }
  };

  const savePublicVisibility = async (therapist: Therapist, shift: TherapistWorkShift, showToPublic: boolean) => {
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const response = await fetch('/api/booking?view=staff-work-schedule', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          date,
          branchId: Number(branchId),
          therapistId: Number(therapist.id),
          override: { ...shift, therapistId: Number(therapist.id), date, branchId: Number(branchId), showToPublic },
        }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || `Server returned status ${response.status}`);
      if (!data.override) throw new Error('Public visibility could not be saved. Refresh and try again.');
      setOverrides((current) => ({ ...current, [shiftKey(therapist.id)]: { ...data.override, isOverride: true } }));
      setNotice('Therapist public visibility was saved for this date.');
      onSaved?.();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Unable to save therapist public visibility.');
    } finally {
      setSaving(false);
    }
  };

  const saveEditedShift = () => {
    if (!editingTherapist || !editShift) return;
    if (editShift.isWorking && (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(editShift.startTime) ||
        !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(editShift.endTime) || editShift.startTime >= editShift.endTime)) {
      setError('Choose a valid start and end time. The end must be after the start.');
      return;
    }
    void saveShift({ ...editShift, isOverride: true });
  };

  const resetToWeeklySchedule = () => {
    if (!editingTherapist) return;
    void saveShift(null);
  };

  return <>
    <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="font-bold text-slate-900">{tr(initialDate ? 'Therapist availability' : "Today's therapist availability")}</h3>
          <MobileHelp><p className="mt-1 text-xs text-slate-500">{tr(initialDate ? 'Changes affect the selected date only and are saved to Work schedule.' : 'Changes are saved to Work schedule and affect appointment availability for today.')}</p></MobileHelp>
          <p className="mt-1 text-xs text-slate-500">{tr('Saved hours and public visibility apply to online booking. Dashboard staff can book any time on a working day; conflicts and time off still apply.')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {initialDate && <label className="text-xs font-semibold text-slate-600">{tr('Date')}
            <input type="date" required value={date} disabled={saving || Boolean(editingTherapist)} onChange={(event) => {
              if (!event.target.value) return;
              setDate(event.target.value);
              setNotice('');
            }} className="ml-2 min-h-11 rounded-lg border border-slate-300 px-3 py-2" />
          </label>}
          <label className="text-xs font-semibold text-slate-600">{tr('Branch')}
            <select value={branchId} disabled={saving || Boolean(editingTherapist)} onChange={(event) => setBranchId(event.target.value)} className="ml-2 rounded-lg border border-slate-300 bg-white px-3 py-2">
              {branches.map((branch) => <option key={branch.id} value={branch.id}>{branch.name}</option>)}
            </select>
          </label>
          <button type="button" disabled={saving} onClick={() => onOpenFullSchedule(branchId, date)} className="rounded-lg border border-slate-300 px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50">{tr('Open full Work schedule')}</button>
        </div>
      </div>
      {error && <p role="alert" className="mt-3 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800">{tr(error)}</p>}
      {notice && <p role="status" className="mt-3 rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-900">{tr(notice)}</p>}
      {!branchId ? <p className="py-5 text-center text-sm text-slate-500">{tr('No active branches are available.')}</p>
        : loading ? <p role="status" className="py-5 text-center text-sm text-slate-500">{tr('Loading work schedule…')}</p>
          : branchTherapists.length === 0 ? <p className="py-5 text-center text-sm text-slate-500">{tr('No active therapists are assigned to this branch.')}</p>
            : <div className="mt-4 overflow-x-auto rounded-lg border border-slate-200">
              <ResponsiveTable className="min-w-full border-collapse text-left text-xs">
                <thead className="bg-slate-50 text-slate-600"><tr>
                  <th className="min-w-40 border-b border-r p-3">{tr('Staff member')}</th>
                  <th className="min-w-44 border-b p-3 text-center"><span className="inline-flex items-center justify-center gap-1.5"><CalendarDays className="h-3.5 w-3.5" />{selectedDateLabel}</span></th>
                  {canManageTimeOff && <th className="min-w-48 border-b p-3 text-center">{tr('Time off')}</th>}
                  <th className="min-w-48 border-b p-3 text-center">{tr('Public visibility')}</th>
                </tr></thead>
                <tbody className="divide-y divide-slate-100">
                  {branchTherapists.map((therapist) => {
                    const shift = overrides[shiftKey(therapist.id)] || defaultTherapistShift(therapist, branchId, date);
                    return <tr key={therapist.id}>
                      <th scope="row" className="border-r bg-white p-3 font-semibold text-slate-800">{therapist.name}</th>
                      <td className="p-1.5">
                        <button type="button" disabled={saving} onClick={() => openEditor(therapist)} aria-label={tr('Set availability for {value0}', { value0: therapist.name })} className={`min-h-11 w-full rounded-md px-3 py-2 text-left transition hover:ring-2 hover:ring-blue-300 ${shift.isWorking ? 'bg-blue-50 text-blue-900' : 'text-slate-400 hover:bg-slate-50'}`}>
                          <span className="block font-semibold">{shift.isWorking ? `${shift.startTime}–${shift.endTime}` : tr('Off')}</span>
                          {shift.isOverride && <span className="mt-0.5 block text-[10px] text-blue-600">{tr('Custom')}</span>}
                        </button>
                      </td>
                      {canManageTimeOff && <td className="p-2 text-center">
                        {blocksFor(therapist).map((block) => <p key={block.id} className="mb-1 inline-flex items-center gap-1 rounded-full bg-amber-100 px-2 py-1 text-[11px] font-semibold text-amber-900">
                          {block.startTime === '00:00' && block.endTime === '23:59' ? tr('Off all day') : `${block.startTime}–${block.endTime}`}{block.reason ? ` · ${block.reason}` : ''}
                          <button type="button" disabled={saving} onClick={() => void removeTimeOff(block.id)} aria-label={tr('Remove time off')} className="ml-1 text-amber-800 hover:text-red-700"><Trash2 className="h-3 w-3" /></button>
                        </p>)}
                        <button type="button" disabled={saving} onClick={() => openTimeOff(therapist)} className="inline-flex min-h-9 items-center gap-1 rounded-lg border border-amber-300 px-2.5 py-1.5 text-xs font-semibold text-amber-800 hover:bg-amber-50"><CalendarX className="h-3.5 w-3.5" />{tr('Mark unavailable / off')}</button>
                      </td>}
                      <td className="p-2 text-center">
                        <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-700">
                          <input type="checkbox" checked={shift.showToPublic === true}
                            disabled={!shift.isWorking || saving || loading}
                            aria-label={tr('Show {value0} to customers (with consent)', { value0: therapist.name })}
                            onChange={(event) => void savePublicVisibility(therapist, shift, event.target.checked)} />
                          {tr(shift.showToPublic ? 'Name visible to customers' : 'Availability kept anonymous')}
                        </label>
                      </td>
                    </tr>;
                  })}
                </tbody>
              </ResponsiveTable>
            </div>}
      <p className="mt-3 flex items-center gap-1.5 text-xs text-slate-500"><Users className="h-3.5 w-3.5" />{selectedBranch ? tr('{value0} · changes affect this date only', { value0: selectedBranch.name }) : ''}</p>
    </section>
    {offTherapist && <div role="dialog" aria-modal="true" aria-labelledby="time-off-title" className="fixed inset-0 z-50 flex items-center justify-center overflow-y-auto bg-slate-950/50 p-4" onKeyDown={(event) => { if (event.key === 'Escape' && !saving) setOffTherapist(null); }} onClick={(event) => { if (event.target === event.currentTarget && !saving) setOffTherapist(null); }}>
      <section className="w-full max-w-md rounded-xl bg-white p-5 shadow-xl">
        <h3 id="time-off-title" className="font-bold text-slate-900">{tr('Mark unavailable / off')}</h3>
        <p className="mt-1 text-sm text-slate-600">{offTherapist.name} · {selectedDateLabel}</p>
        <div className="mt-4 flex gap-2" role="radiogroup" aria-label={tr('Time off type')}>
          {[true, false].map((allDay) => <button key={String(allDay)} type="button" role="radio" aria-checked={offForm.allDay === allDay} onClick={() => setOffForm({ ...offForm, allDay })} className={`flex-1 rounded-lg border px-3 py-2 text-sm font-semibold ${offForm.allDay === allDay ? 'border-amber-500 bg-amber-50 text-amber-900' : 'border-slate-300 text-slate-700'}`}>{tr(allDay ? 'Whole day off' : 'Specific hours')}</button>)}
        </div>
        {!offForm.allDay && <div className="mt-3 grid grid-cols-2 gap-3">
          <label className="text-xs font-semibold text-slate-600">{tr('Starts')}<input type="time" value={offForm.startTime} onChange={(event) => setOffForm({ ...offForm, startTime: event.target.value })} className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" /></label>
          <label className="text-xs font-semibold text-slate-600">{tr('Ends')}<input type="time" value={offForm.endTime} onChange={(event) => setOffForm({ ...offForm, endTime: event.target.value })} className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" /></label>
        </div>}
        <label className="mt-3 block text-xs font-semibold text-slate-600">{tr('Through date (optional, for multi-day leave)')}<input type="date" min={date} value={offForm.untilDate} onChange={(event) => setOffForm({ ...offForm, untilDate: event.target.value })} className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" /></label>
        <label className="mt-3 block text-xs font-semibold text-slate-600">{tr('Reason (optional)')}<input type="text" maxLength={200} value={offForm.reason} onChange={(event) => setOffForm({ ...offForm, reason: event.target.value })} placeholder={tr('Sick leave, break, training…')} className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" /></label>
        <div className="mt-5 flex justify-end gap-2">
          <button type="button" onClick={() => setOffTherapist(null)} disabled={saving} className="rounded-lg border border-slate-300 px-3 py-2 text-sm disabled:opacity-50">{tr('Cancel')}</button>
          <button type="button" onClick={() => void saveTimeOff()} disabled={saving} className="inline-flex items-center gap-2 rounded-lg bg-amber-600 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"><Save className="h-4 w-4" />{tr(saving ? 'Saving…' : 'Save time off')}</button>
        </div>
      </section>
    </div>}
    {editingTherapist && editShift && <div role="dialog" aria-modal="true" aria-labelledby="today-work-schedule-editor-title" className="fixed inset-0 z-50 flex items-center justify-center overflow-y-auto bg-slate-950/50 p-4" onKeyDown={(event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        if (!saving) setEditingTherapist(null);
      }
    }} onClick={(event) => { if (event.target === event.currentTarget && !saving) setEditingTherapist(null); }}>
      <section className="w-full max-w-md rounded-xl bg-white p-5 shadow-xl">
        <h3 id="today-work-schedule-editor-title" className="font-bold text-slate-900">{tr('Edit work hours')}</h3>
        <p className="mt-1 text-sm text-slate-600">{editingTherapist.name} · {selectedDateLabel} · {selectedBranch?.name}</p>
        <label className="mt-4 flex items-center gap-2 text-sm font-semibold text-slate-700"><input type="checkbox" checked={editShift.isWorking} onChange={(event) => {
          const defaultHours = defaultTherapistWorkingHours(editingTherapist, date);
          setEditShift({
            ...editShift,
            isWorking: event.target.checked,
            startTime: event.target.checked && !editShift.startTime ? defaultHours.startTime : editShift.startTime,
            endTime: event.target.checked && !editShift.endTime ? defaultHours.endTime : editShift.endTime,
          });
        }} />{tr('Working this day')}</label>
        <label className="mt-3 flex items-start gap-2 text-sm font-semibold text-slate-700">
          <input type="checkbox" checked={editShift.showToPublic === true} disabled={!editShift.isWorking || saving}
            onChange={(event) => setEditShift({ ...editShift, showToPublic: event.target.checked })} />
          <span>{tr('Show this therapist’s name to customers (with consent)')}
            <span className="mt-0.5 block text-xs font-normal text-slate-500">{tr('If unchecked, customers may book the available time without seeing the therapist’s name; staff can assign the therapist.')}</span>
          </span>
        </label>
        <div className="mt-3 grid grid-cols-2 gap-3">
          <label className="text-xs font-semibold text-slate-600">{tr('Starts')}<input type="time" disabled={!editShift.isWorking || saving} value={editShift.startTime} onChange={(event) => setEditShift({ ...editShift, startTime: event.target.value })} className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2 text-sm disabled:bg-slate-100" /></label>
          <label className="text-xs font-semibold text-slate-600">{tr('Ends')}<input type="time" disabled={!editShift.isWorking || saving} value={editShift.endTime} onChange={(event) => setEditShift({ ...editShift, endTime: event.target.value })} className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2 text-sm disabled:bg-slate-100" /></label>
        </div>
        <div className="mt-5 flex flex-wrap justify-between gap-2">
          <button type="button" onClick={resetToWeeklySchedule} disabled={saving} className="rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-700 disabled:opacity-50">{tr('Reset to weekly schedule')}</button>
          <div className="flex gap-2"><button type="button" onClick={() => setEditingTherapist(null)} disabled={saving} className="rounded-lg border border-slate-300 px-3 py-2 text-sm disabled:opacity-50">{tr('Cancel')}</button><button type="button" onClick={saveEditedShift} disabled={saving} className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"><Save className="h-4 w-4" />{tr(saving ? 'Saving…' : initialDate ? 'Save availability' : 'Save today')}</button></div>
        </div>
      </section>
    </div>}
  </>;
}
