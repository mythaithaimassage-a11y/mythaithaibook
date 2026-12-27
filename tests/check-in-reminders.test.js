import assert from 'node:assert/strict';
import test from 'node:test';
import { createTsLoader } from './helpers/load-ts-module.js';

const load = createTsLoader({});
const { overdueCheckIns, checkInOverdueBookings } = load(new URL('../src/CheckInReminders.tsx', import.meta.url).pathname);
const booking = {
  id: 'reminder', date: '2026-10-11', time: '04:30 PM',
  customerName: 'Client', branchName: 'Central', status: 'Confirmed',
};

test('check-in reminder starts exactly ten minutes after the appointment in clinic time', () => {
  assert.equal(overdueCheckIns([booking], new Date('2026-10-11T20:39:59Z')).length, 0);
  assert.equal(overdueCheckIns([booking], new Date('2026-10-11T20:40:00Z')).length, 1);
  assert.equal(overdueCheckIns([{ ...booking, time: '16:30 - 17:30' }], new Date('2026-10-11T20:40:00Z')).length, 1);
  assert.equal(overdueCheckIns([booking], new Date('2026-10-12T04:00:00Z')).length, 0);
});

test('checked-in, completed, cancelled, no-show, future and invalid appointments do not trigger reminders', () => {
  const now = new Date('2026-10-11T20:40:00Z');
  for (const change of [
    { checkedInAt: '2026-10-11T20:35:00Z' }, { status: 'Completed' },
    { status: 'Cancelled' }, { status: 'No Show' }, { date: '2026-10-12' },
    { time: '05:00 PM' }, { time: 'invalid' }, { time: '25:00' },
  ]) assert.equal(overdueCheckIns([{ ...booking, ...change }], now).length, 0);
});

test('winter clinic time and appointment ordering are respected', () => {
  const winter = { ...booking, date: '2026-12-01' };
  assert.equal(overdueCheckIns([winter], new Date('2026-12-01T21:39:00Z')).length, 0);
  assert.equal(overdueCheckIns([winter], new Date('2026-12-01T21:40:00Z')).length, 1);
  assert.deepEqual(overdueCheckIns([booking, { ...booking, id: 'earlier', time: '04:00 PM' }],
    new Date('2026-10-11T20:40:00Z')).map(({ booking }) => booking.id), ['earlier', 'reminder']);
});

test('bulk confirmation checks in only today’s overdue appointments and stops at midnight', async () => {
  const sent = [];
  const saved = [];
  let refreshes = 0;
  const refresh = async () => { refreshes++; };
  const send = async (_url, options) => {
    sent.push(JSON.parse(options.body));
    return { ok: true, json: async () => ({ checkedInAt: '2026-10-11T20:40:00Z', checkedInBy: 'Staff' }) };
  };
  await checkInOverdueBookings([
    booking, { ...booking, id: 'future', time: '06:00 PM' },
    { ...booking, id: 'yesterday', date: '2026-10-10' },
  ], async (id) => { saved.push(id); }, refresh, () => new Date('2026-10-11T20:40:00Z'), send);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].bookingId, booking.id);
  assert.equal(sent[0].checkedIn, true);
  assert.deepEqual(saved, [booking.id]);
  assert.equal(refreshes, 1);
  sent.length = 0;
  await checkInOverdueBookings([booking], async () => {}, refresh, () => new Date('2026-10-12T04:00:00Z'), send);
  assert.equal(sent.length, 0);
  assert.equal(refreshes, 1);
});

test('multiple successful check-ins refresh bookings once after all saves', async () => {
  const events = [];
  await checkInOverdueBookings([booking, { ...booking, id: 'second' }],
    async (id) => { events.push(`saved:${id}`); },
    async () => { events.push('refresh'); },
    () => new Date('2026-10-11T20:40:00Z'),
    async (_url, options) => {
      events.push(`request:${JSON.parse(options.body).bookingId}`);
      return { ok: true, json: async () => ({ checkedInAt: '2026-10-11T20:40:00Z' }) };
    });
  assert.deepEqual(events, ['request:reminder', 'saved:reminder', 'request:second', 'saved:second', 'refresh']);
});

test('bulk check-in preserves successes and explicitly stops on a failed appointment', async () => {
  const saved = [];
  let calls = 0;
  let refreshes = 0;
  await assert.rejects(checkInOverdueBookings([
    booking, { ...booking, id: 'failed' }, { ...booking, id: 'not-attempted' },
  ], async (id) => { saved.push(id); }, async () => { refreshes++; }, () => new Date('2026-10-11T20:40:00Z'),
  async () => {
    calls++;
    return calls === 1
      ? { ok: true, json: async () => ({ checkedInAt: '2026-10-11T20:40:00Z' }) }
      : { ok: false, json: async () => ({ message: 'Booking was cancelled' }) };
  }), /Booking was cancelled/);
  assert.deepEqual(saved, [booking.id]);
  assert.equal(calls, 2);
  assert.equal(refreshes, 1);
});

test('a failure before any check-in does not reload bookings', async () => {
  let refreshes = 0;
  await assert.rejects(checkInOverdueBookings([booking], async () => {},
    async () => { refreshes++; }, () => new Date('2026-10-11T20:40:00Z'),
    async () => ({ ok: false, json: async () => ({ message: 'Booking was cancelled' }) })),
  /Booking was cancelled/);
  assert.equal(refreshes, 0);
});

test('bulk check-in rechecks the clinic date before each appointment', async () => {
  const sent = [];
  let clockReads = 0;
  await checkInOverdueBookings([booking, { ...booking, id: 'second' }], async () => {}, async () => {},
    () => new Date(++clockReads === 1 ? '2026-10-12T03:59:00Z' : '2026-10-12T04:00:00Z'),
    async (_url, options) => {
      sent.push(JSON.parse(options.body).bookingId);
      return { ok: true, json: async () => ({ checkedInAt: '2026-10-12T03:59:00Z' }) };
    });
  assert.deepEqual(sent, [booking.id]);
});
