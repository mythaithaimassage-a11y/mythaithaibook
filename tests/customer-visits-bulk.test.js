import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import test from 'node:test';
import { BigQuery } from '@google-cloud/bigquery';
import { google } from 'googleapis';
import { BOOKING_TABLE_FIELDS } from '../lib/booking-schema.js';

test('bulk historical actions require confirmation and preserve ineligible or conflicting visits', async (t) => {
  const secret = 'synthetic-session-secret-over-thirty-two-characters';
  Object.assign(process.env, {
    OWNER_ADMIN_EMAIL: 'owner@example.com', OWNER_ADMIN_SESSION_SECRET: secret,
    GOOGLE_SERVICE_ACCOUNT_EMAIL: 'test@example.com', GOOGLE_PRIVATE_KEY: 'synthetic-key',
    GOOGLE_SPREADSHEET_ID: 'test-sheet', BIGQUERY_PROJECT_ID: 'test-project',
    BIGQUERY_DATASET: 'booking_system', BIGQUERY_BOOKINGS_TABLE: 'bookings',
    GOOGLE_OAUTH_CLIENT_ID: 'test', GOOGLE_OAUTH_CLIENT_SECRET: 'test',
    GOOGLE_OAUTH_REFRESH_TOKEN: 'test', GOOGLE_GMAIL_SENDER_EMAIL: 'test@example.com',
  });
  t.mock.method(google, 'sheets', () => ({}));
  t.mock.method(BigQuery.prototype, 'dataset', () => ({
    exists: async () => [true],
    table: () => ({ exists: async () => [true], getMetadata: async () => [{ schema: { fields: BOOKING_TABLE_FIELDS } }] }),
  }));
  const records = new Map();
  const historical = (id, changes = {}) => {
    const record = {
      booking_id: id, email: 'bulk@example.com', branch_name: 'Central', date: '2025-01-10',
      time: '10:00 AM', duration_minutes: 60, status: 'Confirmed', service_name: 'Thai',
      total: 100, paid_amount: 20, ...changes,
    };
    records.set(id, record);
    return record;
  };
  const ordinary = historical('BULK-1');
  const alreadyPaid = historical('BULK-2', { paid_amount: 100 });
  const future = historical('BULK-FUTURE', { date: '2099-01-01' });
  const noShow = historical('BULK-NOSHOW', { status: 'No Show' });
  const cancelled = historical('BULK-CANCELLED', { status: 'Cancelled' });
  const packageVisit = historical('BULK-PACKAGE', { intake_notes: JSON.stringify({ packageUsage: { remainingSessions: 2, totalSessions: 4, allocatedTotal: 25 } }), paid_amount: 0 });
  const wixPackage = historical('WIX-PACKAGE', { service_name: 'Thai', intake_notes: JSON.stringify({ sourceFields: { 'Service name': 'Thai package' } }) });
  const issued = historical('BULK-ISSUED', { receipt_number: 'RECEIPT-1' });
  const conflict = historical('BULK-CONFLICT');
  const other = historical('OTHER', { email: 'other@example.com' });
  const unselected = historical('UNSELECTED');
  const displayedIds = [...records.keys()].filter((id) => id !== unselected.booking_id);
  let failingBooking = conflict.booking_id;
  const checkInLookups = [];
  t.mock.method(BigQuery.prototype, 'query', async ({ query, params }) => {
    if (query.startsWith('SELECT * FROM `test-project.booking_system.bookings`')) {
      if (params?.id) {
        assert.match(query, /WHERE booking_id = @id/);
        checkInLookups.push(params.id);
        return [[records.get(params.id)].filter(Boolean)];
      }
      return [[...records.values()]];
    }
    if (query.startsWith('BEGIN TRANSACTION') && 'expectedCheckIn' in params) {
      const record = records.get(params.bookingId);
      assert.equal(record.checked_in_at || '', params.expectedCheckIn);
      Object.assign(record, { checked_in_at: params.checkedInAt, checked_in_by: params.checkedInBy, status_notes: params.statusNotes });
      return [[]];
    }
    if (query.startsWith('BEGIN TRANSACTION') && params.where_booking_id) {
      if (params.where_booking_id === failingBooking) throw new Error('Simulated concurrent update');
      const record = records.get(params.where_booking_id);
      for (const field of BOOKING_TABLE_FIELDS) {
        const value = field.type === 'STRING' ? String(record[field.name] || '') : Number(record[field.name]) || 0;
        assert.equal(value, params[`expected_${field.name}`]);
      }
      for (const [name, value] of Object.entries(params)) if (name.startsWith('set_')) record[name.slice(4)] = value;
      return [[]];
    }
    throw new Error(`Unexpected query: ${query}`);
  });
  const { default: handler } = await import('../api/booking.js');
  const payload = Buffer.from(JSON.stringify({
    userId: 'env-owner', email: 'owner@example.com', name: 'Owner', role: 'owner', branchIds: [],
    expiresAt: Date.now() + 60000,
  })).toString('base64url');
  const signature = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  const request = async (body, authenticated = true, view = 'customer-visits-bulk') => {
    const req = Readable.from([Buffer.from(JSON.stringify({ bookingIds: displayedIds, ...body }))]);
    Object.assign(req, { method: 'POST', query: { view }, headers: {
      host: 'test.example', origin: 'https://test.example', 'content-type': 'application/json',
      cookie: authenticated ? `mtt_owner_session=${payload}.${signature}` : '',
    } });
    const res = {
      setHeader() {},
      status(code) { this.code = code; return this; },
      json(data) { this.data = data; return this; },
    };
    await handler(req, res);
    return res;
  };
  assert.equal((await request({ email: 'bulk@example.com', action: 'mark-paid' })).code, 400);
  assert.equal((await request({ email: 'bulk@example.com', action: 'mark-paid', confirmed: true }, false)).code, 401);
  const paymentResult = await request({ email: 'bulk@example.com', action: 'mark-paid', confirmed: true });
  assert.equal(paymentResult.code, 200);
  assert.equal(paymentResult.data.updated, 1);
  assert.equal(paymentResult.data.failures.length, 1);
  assert.equal(paymentResult.data.failures[0].bookingId, conflict.booking_id);
  assert.equal(ordinary.paid_amount, 100);
  assert.match(ordinary.status_notes, /Historical payment in full confirmed by/);
  assert.equal(alreadyPaid.paid_amount, 100);
  for (const record of [future, noShow, cancelled, issued, conflict, other, wixPackage, unselected]) assert.equal(record.paid_amount, 20);
  assert.equal(packageVisit.paid_amount, 0);
  failingBooking = '';
  const checkInResult = await request({ email: 'bulk@example.com', action: 'check-in', confirmed: true });
  assert.equal(checkInResult.code, 200);
  assert.equal(checkInResult.data.updated, 5);
  assert.ok(ordinary.checked_in_at);
  assert.ok(packageVisit.checked_in_at);
  assert.match(ordinary.status_notes, /Historical check-in confirmed by/);
  for (const record of [future, noShow, cancelled, issued, other, unselected]) assert.ok(!record.checked_in_at);
  const retry = await request({ email: 'bulk@example.com', action: 'check-in', confirmed: true });
  assert.equal(retry.data.updated, 0);

  const checkIn = (bookingId, checkedIn) => request({ bookingId, checkedIn }, true, 'check-in');
  const saved = await checkIn(unselected.booking_id, true);
  assert.equal(saved.code, 200);
  assert.equal(unselected.checked_in_at, saved.data.checkedInAt);
  assert.match(unselected.status_notes, /Checked in by/);
  assert.equal((await checkIn(unselected.booking_id, true)).data.alreadyCheckedIn, true);
  assert.equal((await checkIn(cancelled.booking_id, true)).code, 409);
  assert.equal((await checkIn('missing', true)).code, 404);
  assert.equal((await checkIn(unselected.booking_id, false)).code, 200);
  assert.equal(unselected.checked_in_at, '');
  assert.deepEqual(checkInLookups, [unselected.booking_id, unselected.booking_id, cancelled.booking_id, 'missing', unselected.booking_id]);
});
