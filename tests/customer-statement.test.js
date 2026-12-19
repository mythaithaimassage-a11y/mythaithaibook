import assert from 'node:assert/strict';
import test from 'node:test';
import { customerStatement, statementEmail } from '../lib/customer-statement.js';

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
