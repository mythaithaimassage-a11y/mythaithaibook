import assert from 'node:assert/strict';
import test from 'node:test';
import { customerIdentity, customerProfileAccess, pastProfileVisits, ensureCustomerProfileTable } from '../lib/customer-profile.js';

test('customer identities follow email-first matching and require usable contact details', () => {
  assert.equal(customerIdentity({ email: ' ANN@Example.com ', phone: '1234567890' }), 'email:ann@example.com');
  assert.equal(customerIdentity({ phone: '+1 (437) 555-0100' }), 'phone:14375550100');
  for (const value of [null, {}, { email: 'invalid' }, { phone: '123' }]) {
    assert.throws(() => customerIdentity(value), { statusCode: 400 });
  }
});

test('branch staff can access only customers with a matching booking in an assigned branch', () => {
  const rows = [['Booking ID'], ['1', 'Ann', '437-555-0100', 'ann@example.com', 'Central']];
  assert.equal(customerProfileAccess(rows, 'email:ann@example.com', null), true);
  assert.equal(customerProfileAccess(rows, 'email:ann@example.com', new Set(['central'])), true);
  assert.equal(customerProfileAccess(rows, 'email:other@example.com', new Set(['central'])), false);
  assert.equal(customerProfileAccess(rows, 'phone:4375550100', new Set(['west'])), false);
  assert.equal(customerProfileAccess(rows, 'phone:4375550100', new Set(['central'])), true);
});

test('past visits use the clinic timezone, exclude no-shows and future times, and handle noon and midnight', () => {
  const visits = [
    { date: '2026-01-31', time: '11:59 PM', status: 'Confirmed' },
    { date: '2026-02-01', time: '12:00 AM', status: 'Completed' },
    { date: '2026-02-01', time: '10:29 AM', status: '' },
    { date: '2026-02-01', time: '10:30 AM', status: '' },
    { date: '2026-02-01', time: '12:00 PM', status: '' },
    { date: '2026-01-31', time: '9:00 AM', status: 'No Show' },
    { date: '2026-01-31', time: '9:00 AM', status: 'Cancelled' },
    { date: '2026-02-02', time: '9:00 AM', status: '' },
    { date: 'invalid', time: '9:00 AM', status: '' },
    { date: '2025-02-30', time: '9:00 AM', status: '' },
  ];
  assert.deepEqual(pastProfileVisits(visits, 'America/Toronto', new Date('2026-02-01T15:30:00Z')), visits.slice(0, 3));
});

test('table creation handles concurrent creation but surfaces real storage failures', async () => {
  let exists = false;
  const dataset = { table: () => ({ exists: async () => [exists] }), createTable: async () => { exists = true; throw new Error('Already exists'); } };
  await ensureCustomerProfileTable({ dataset: () => dataset }, 'data', 'profiles');
  exists = false;
  dataset.createTable = async () => { throw new Error('Permission denied'); };
  await assert.rejects(ensureCustomerProfileTable({ dataset: () => dataset }, 'data', 'profiles'), /Permission denied/);
});

test('profile and memo history tables are created independently', async () => {
  const created = [];
  const dataset = {
    table: (id) => ({ exists: async () => [id === 'profiles'] }),
    createTable: async (id, options) => { created.push({ id, fields: options.schema.map((field) => field.name) }); },
  };
  await ensureCustomerProfileTable({ dataset: () => dataset }, 'data', 'profiles', 'history');
  assert.deepEqual(created, [{ id: 'history', fields: ['identity', 'note', 'removed_at', 'removed_by'] }]);
});
