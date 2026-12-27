import assert from 'node:assert/strict';
import test from 'node:test';
import { customerStatement, isPastStatementVisit, statementEmail } from '../lib/customer-statement.js';

const row = (id, email, date, status = 'Completed', branch = 'Central', total = 100) => {
  const values = new Array(32).fill('');
  Object.assign(values, { 0: id, 1: 'Ann', 2: '(437) 555-0100', 3: email, 4: branch, 5: 'Thai', 6: 'Noi', 7: date, 8: '10:00 AM', 11: total, 10: total, 12: 60, 24: status });
  return values;
};
const rows = [['Booking ID'], row('A', 'Ann@x.com', '2026-01-01'), row('B', 'ann@x.com', '2026-02-01'), row('C', 'ann@x.com', '2026-03-01', 'Cancelled'), row('D', 'ann@x.com', '2026-04-01', 'Completed', 'West'), row('E', 'o@x.com', '2026-01-01')];

test('statement lists non-cancelled visits newest first and respects branch access', () => {
  const all = customerStatement(rows, { email: 'ANN@x.com' });
  assert.deepEqual(all.visits.map((visit) => visit.bookingId), ['D', 'B', 'A']);
  assert.equal(all.totalAmount, 300);
  assert.deepEqual(customerStatement(rows, { email: 'ann@x.com' }, new Set(['central'])).visits.map((visit) => visit.bookingId), ['B', 'A']);
  assert.equal(customerStatement(rows, { phone: '437-555-0100' }).visits.length, 4);
});

test('statement email escapes customer content', () => {
  const statement = customerStatement(rows, { email: 'ann@x.com' });
  statement.customerName = '<b>Ann</b>';
  assert.ok(!statementEmail(statement, { businessName: 'Clinic' }).html.includes('<b>Ann'));
});

test('bulk historical actions only include valid appointments whose treatment has ended', () => {
  const now = new Date('2026-07-01T15:00:00Z');
  const visit = { date: '2026-07-01', time: '10:00 AM', durationMinutes: 60, status: 'Confirmed' };
  const past = (changes) => isPastStatementVisit({ ...visit, ...changes }, 'America/Toronto', now);
  assert.equal(past({}), true);
  assert.equal(past({ time: '10:01 AM' }), false);
  assert.equal(past({ time: '11:00' }), false);
  assert.equal(past({ date: '2026-07-02' }), false);
  assert.equal(past({ date: '2026-02-30' }), false);
  assert.equal(past({ time: '25:00' }), false);
  assert.equal(past({ durationMinutes: 0 }), false);
  assert.equal(past({ status: 'No Show' }), false);
  assert.equal(past({ status: 'Cancelled' }), false);
});

test('package purchases show session 1 of N with full payment and linked visits show balance with nothing due', async () => {
  const { customerStatement } = await import('../lib/customer-statement.js');
  const row = (id, service, paid, total, notes = '') => {
    const cells = Array(25).fill('');
    Object.assign(cells, { 0: id, 3: 'a@b.c', 5: service, 7: '2026-10-20', 8: '12:00', 10: paid, 11: total, 14: notes, 24: 'Confirmed' });
    return cells;
  };
  const { visits } = customerStatement([
    row('1', 'Package: 90 min x 4 Sessions', 610.2, 610.2),
    row('2', 'Thai', 0, 158.2, JSON.stringify({ packageUsage: { remainingSessions: 2, totalSessions: 4, allocatedTotal: 152.55 } })),
    row('3', 'Thai', 0, 1, '{bad'),
  ], { email: 'a@b.c' });
  assert.deepEqual([visits[0].total, visits[0].paid, visits[0].package], [152.55, 610.2, { number: 1, sessions: 4, balance: 3 }]);
  assert.deepEqual([visits[1].total, visits[1].paid, visits[1].package.balance], [152.55, 0, 2]);
  assert.equal(visits[2].package, null);
});

test('a date-limited weekly pattern only schedules therapists inside its range', async () => {
  const { isTherapistScheduledAtBranch } = await import('../lib/work-schedule.js');
  const therapist = { schedule: { mon: 1 }, branches: [1], repeat: { mode: 'range', startDate: '2026-10-05', endDate: '2026-10-19' } };
  assert.equal(isTherapistScheduledAtBranch(therapist, 1, '2026-10-12'), true);
  assert.equal(isTherapistScheduledAtBranch(therapist, 1, '2026-10-26'), false);
  assert.equal(isTherapistScheduledAtBranch({ ...therapist, repeat: { mode: 'always' } }, 1, '2026-10-26'), true);
});
