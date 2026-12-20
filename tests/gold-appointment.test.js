import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import test from 'node:test';
import vm from 'node:vm';
import { BOOKING_TABLE_FIELDS } from '../lib/booking-schema.js';
import { normalizeBookingTime, staffBooking } from '../lib/booking-edit.js';
import { bookingTaxTreatment, isCashPayment, HST_RATE } from '../lib/booking-tax.js';
import { priceGoldAppointment } from '../lib/gold-appointment.js';

const cardToken = 'A'.repeat(43);
const hotStone = { name: 'Hot Stone Add-On', price: 15, active: true };
const row = () => {
  const result = BOOKING_TABLE_FIELDS.map((field) => field.type === 'STRING' ? '' : 0);
  Object.assign(result, {
    0: 'MTT-1', 1: 'Customer', 3: 'member@example.com', 4: 'Branch',
    5: 'Massage', 6: 'Therapist', 7: '2026-12-20', 8: '10:00 AM',
    9: 'Card', 10: 113, 11: 113, 12: 60, 24: 'Confirmed',
  });
  return result;
};
const pricing = (booking, options = {}) => priceGoldAppointment(booking, {
  discountPercent: 10, hotStone, redeemHotStone: false, previouslyRedeemed: false, ...options,
});

test('Gold appointment scanning requires a staff session', async () => {
  const { default: handler } = await import('../api/booking.js');
  const req = Readable.from([Buffer.from(JSON.stringify({ token: cardToken, bookingId: 'MTT-1', action: 'inspect' }))]);
  Object.assign(req, { method: 'POST', query: { view: 'gold-appointment' },
    headers: { host: 'test.example', origin: 'https://test.example', 'content-type': 'application/json' } });
  const res = { setHeader() {}, status(code) { this.code = code; return this; }, json(data) { this.data = data; return this; } };
  await handler(req, res);
  assert.equal(res.code, 401);
});

test('Gold discount adjusts the price without pretending an overpayment was refunded', () => {
  const booking = row();
  const result = pricing(booking);
  assert.equal(result.total, 101.7);
  assert.equal(result.membershipDiscountAmount, 10);
  assert.equal(result.paidAmount, 113);
  assert.equal(result.refundDue, 11.3);
  Object.assign(booking, { 11: result.total, 21: result.membershipType, 22: result.discountPercent, 23: result.membershipDiscountAmount });
  assert.deepEqual(pricing(booking), result, 'Repeated scans must not compound the discount');
});

test('a fully discounted Gold appointment can still be checked in and repriced', () => {
  const booking = row();
  Object.assign(booking, { 10: 0, 11: 0, 21: 'gold', 22: 100, 23: 100 });
  assert.equal(pricing(booking, { discountPercent: 100 }).total, 0);
  const result = pricing(booking);
  assert.equal(result.total, 101.7);
  assert.equal(result.balanceDue, 101.7);
});

test('a provisional Hot Stone is charged unless confirmed, then discounted once', () => {
  const booking = row();
  Object.assign(booking, { 5: 'Massage + Hot Stone Add-On', 10: 101.7, 11: 101.7, 21: 'gold', 23: 25 });
  const declined = pricing(booking);
  assert.equal(declined.total, 116.96);
  assert.equal(declined.balanceDue, 15.26);
  Object.assign(booking, { 11: declined.total, 22: declined.discountPercent, 23: declined.membershipDiscountAmount });
  const confirmed = pricing(booking, { redeemHotStone: true });
  assert.equal(confirmed.total, 101.7);
  assert.equal(confirmed.membershipDiscountAmount, 25);
  Object.assign(booking, { 11: confirmed.total, 22: confirmed.discountPercent, 23: confirmed.membershipDiscountAmount });
  assert.deepEqual(pricing(booking, { previouslyRedeemed: true }), confirmed);
});

test('a confirmed free Hot Stone can be added to an existing booking', () => {
  const result = pricing(row(), { redeemHotStone: true });
  assert.equal(result.serviceName, 'Massage + Hot Stone Add-On');
  assert.equal(result.total, 101.7);
  assert.equal(result.membershipDiscountAmount, 25);
  assert.equal(result.refundDue, 11.3);
});

test('unreliable or protected pricing is rejected rather than silently reconciled', () => {
  for (const change of [{ 11: 0 }, { 21: 'platinum' }, { 27: '{"source":"booking-edit"}' }, { 26: 10 }]) {
    const booking = row();
    Object.assign(booking, change);
    assert.throws(() => pricing(booking), (error) => error.statusCode === 409);
  }
  assert.throws(() => pricing(row(), { redeemHotStone: true, hotStone: null }), /active Hot Stone/);
});

function endpointHarness() {
  const source = readFileSync(new URL('../api/booking.js', import.meta.url), 'utf8');
  const start = source.indexOf("    if (view === 'gold-appointment') {");
  const end = source.indexOf("    if (req.method === 'GET' && view === 'loyalty-card')", start);
  assert.ok(start > 0 && end > start);
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const booking = row();
  booking[7] = today;
  const cards = [['header'], ['MTT-CARD', cardToken, '', '2020-01-01', 'member@example.com', 'active']];
  const members = [['header'], ['member@example.com', 'Customer', '', '', '', 'gold', '', '2099-12-31', '', '', '', '2020-01-01']];
  const ledger = [['header']];
  const bookings = [['Booking ID'], booking];
  const queries = [];
  const calendar = { calls: [], fail: false };
  calendar.events = {
    get: async () => ({ data: { etag: 'etag', description: 'Service: Massage\nPaid: $113.00\nTotal: $113.00' } }),
    patch: async (request) => {
      if (calendar.fail) throw new Error('Calendar unavailable');
      calendar.calls.push(request);
    },
  };
  const bigquery = { query: async ({ query, params }) => {
    queries.push({ query, params });
    Object.assign(booking, { 5: params.serviceName, 11: params.total, 21: 'gold',
      22: params.discountPercent, 23: params.discountAmount, 25: params.statusNotes,
      29: params.checkedInAt, 30: params.checkedInBy });
    if (query.includes("SELECT COALESCE(MAX(row_index), 1) + 1, @transactionId")) {
      ledger.push([params.transactionId, params.email, params.bookingId, 'HOTSTONE', '0', '0', 'Gold monthly free Hot Stone add-on', params.now, '0', '']);
    }
  } };
  const values = { LoyaltyGoldCards: cards, LoyaltyMembers: members, LoyaltyLedger: ledger };
  const run = vm.runInNewContext(`(async (req, res) => { const view = 'gold-appointment'; ${source.slice(start, end)} })`, {
    getBigQueryClient: () => bigquery, ensureLoyaltyTables: async () => {},
    bqLoyaltyValuesGet: async (range) => ({ data: { values: values[range.split('!')[0]] } }),
    bqFetchBookingRows: async () => ({ data: { values: bookings } }),
    getLoyaltySettings: async () => ({ enabled: true, membershipPlans: { gold: { discountPercent: 10, freeHotStonePerMonth: 1 } } }),
    getDashboardBranchNames: async () => new Set(['branch']),
    bqUpdateBookingFields: async (_client, _id, fields) => {
      booking[10] = fields.paidAmount;
      booking[25] = fields.statusNotes;
    },
    normalizeLoyaltyEmail: (email) => String(email || '').trim().toLowerCase(),
    loyaltyHotStoneRedemptions: (entries, email, month) => entries.filter((entry) => entry[3] === 'HOTSTONE' &&
      entry[1] === email && entry[7].slice(0, 7) === month).length,
    isMembershipActive: (member, date) => Boolean(member[11] && member[11] <= date && member[7] >= date),
    staffBooking, normalizeBookingTime, bookingTaxTreatment, isCashPayment, HST_RATE,
    getServices: async () => [hotStone, { name: 'Massage', taxRate: 0.13 }], readPackageUsage: () => false,
    historicalPackageVisit: () => false, priceGoldAppointment, BOOKING_TABLE_FIELDS,
    loyaltyTableRef: (name) => `\`${name}\``, bookingsTableRef: () => '`bookings`',
    crypto: { randomUUID }, CALENDAR_TIME_ZONE: 'America/Toronto', PRIMARY_CALENDAR_ID: 'calendar',
    dashboardSession: { role: 'branch_manager', name: 'Staff', email: 'staff@example.com' },
    sheets: {}, calendarApi: calendar, Intl, Date, Set, console,
  });
  const call = async (action, changes = {}) => {
    const req = { method: 'POST', body: { token: cardToken, bookingId: 'MTT-1', action, ...changes } };
    const res = { status(code) { this.code = code; return this; }, json(data) { this.data = data; return this; } };
    await run(req, res);
    return res;
  };
  return { booking, cards, members, ledger, queries, calendar, call };
}

test('scanning checks in and applies Gold; confirmed Hot Stone is recorded only once', async () => {
  const h = endpointHarness();
  const scanned = await h.call('scan');
  assert.equal(scanned.code, 200);
  assert.ok(scanned.data.booking.checkedInAt);
  assert.equal(scanned.data.booking.total, 101.7);
  assert.equal(scanned.data.refundDue, 11.3);
  assert.equal(h.ledger.length, 1, 'Scan alone does not consume Hot Stone');
  const redeemed = await h.call('redeem');
  assert.equal(redeemed.code, 200);
  assert.equal(redeemed.data.hotStone.used, 1);
  assert.equal(h.ledger.length, 2);
  assert.match(h.queries[1].query, /UPDATE `LoyaltyMembers` SET updated_at/);
  assert.match(h.queries[1].query, /Monthly Hot Stone allowance already used/);
  assert.match(h.queries[1].query, /Hot Stone already recorded/);
  assert.equal((await h.call('redeem')).code, 200);
  assert.equal(h.ledger.length, 2, 'Retry cannot add a second redemption');
  assert.equal((await h.call('inspect')).data.history[0].type, 'HOTSTONE');
  Object.assign(h.booking, { 0: 'MTT-2', 5: 'Massage', 10: 0, 11: 113, 21: '', 22: 0, 23: 0, 25: '', 29: '', 30: '' });
  assert.equal((await h.call('scan', { bookingId: 'MTT-2' })).code, 200);
  assert.equal((await h.call('redeem', { bookingId: 'MTT-2' })).code, 409);
  assert.equal(h.ledger.length, 2, 'Another appointment cannot consume the same monthly benefit');
  h.ledger[1][7] = '2000-01-01T12:00:00.000Z';
  assert.equal((await h.call('redeem', { bookingId: 'MTT-2' })).code, 200);
  assert.equal(h.ledger.length, 3, 'A prior month does not use this month’s allowance');
});

test('mismatched cards, inactive plans, issued receipts and exhausted months cannot alter a booking', async () => {
  for (const scenario of ['wrong-card', 'inactive', 'receipt', 'used']) {
    const h = endpointHarness();
    if (scenario === 'wrong-card') h.cards[1][4] = 'other@example.com';
    if (scenario === 'inactive') h.members[1][7] = '2021-01-01';
    if (scenario === 'receipt') h.booking[18] = 'RECEIPT-1';
    if (scenario === 'used') {
      h.booking[29] = new Date().toISOString();
      h.ledger.push(['prior', 'member@example.com', 'MTT-OTHER', 'HOTSTONE', '0', '0', '', new Date().toISOString(), '0', '']);
    }
    const result = await h.call(scenario === 'used' ? 'redeem' : 'scan');
    assert.ok([404, 409].includes(result.code), scenario);
    assert.equal(h.queries.length, 0, scenario);
  }
});

test('a manually completed refund is recorded once without initiating a payment', async () => {
  const h = endpointHarness();
  await h.call('scan');
  const refund = await h.call('record-refund');
  assert.equal(refund.code, 200);
  assert.equal(refund.data.refundRecorded, 11.3);
  assert.equal(h.booking[10], 101.7);
  assert.match(h.booking[25], /Manual Gold refund of \$11\.30 confirmed/);
  assert.equal((await h.call('record-refund')).code, 409);
});

test('calendar totals are synchronized and a calendar failure does not hide a saved redemption', async () => {
  const h = endpointHarness();
  h.booking[16] = 'event-id';
  const scanned = await h.call('scan');
  assert.equal(scanned.code, 200);
  assert.match(h.calendar.calls[0].requestBody.description, /Paid: \$113\.00/);
  assert.match(h.calendar.calls[0].requestBody.description, /Total: \$101\.70/);
  h.calendar.fail = true;
  const redeemed = await h.call('redeem');
  assert.equal(redeemed.code, 200);
  assert.match(redeemed.data.calendarWarning, /calendar could not be updated/);
  assert.equal(h.ledger.length, 2);
});

test('Gold membership must have valid start and end dates containing the appointment date', () => {
  const source = readFileSync(new URL('../api/booking.js', import.meta.url), 'utf8');
  const start = source.indexOf('function isValidMembershipDate(');
  const end = source.indexOf('function loyaltyHoursBalance(', start);
  const active = vm.runInNewContext(`${source.slice(start, end)}\nisMembershipActive`, { Date });
  const member = ['', '', '', '', '', 'gold', '', '2026-12-31', '', '', '', '2026-12-01'];
  assert.equal(active(member, '2026-12-01'), true);
  assert.equal(active(member, '2026-12-31'), true);
  assert.equal(active(member, '2026-11-30'), false);
  assert.equal(active(member, '2027-01-01'), false);
  member[11] = '';
  assert.equal(active(member, '2026-12-20'), false);
});

test('a visit with an earlier Hot Stone redemption can still earn points once completed and paid', async () => {
  const source = readFileSync(new URL('../api/booking.js', import.meta.url), 'utf8');
  const start = source.indexOf("    if (req.method === 'POST' && view === 'loyalty-award') {");
  const end = source.indexOf("    if (req.method === 'POST' && view === 'loyalty-redeem')", start);
  const booking = row();
  Object.assign(booking, { 5: 'Massage + Hot Stone Add-On', 10: 101.7, 11: 101.7, 25: 'Gold card scanned by staff.' });
  const member = ['member@example.com', 'Customer', '', '', '', 'gold', '', '2099-12-31', '', '', '', '2020-01-01'];
  const ledger = [['stone', 'member@example.com', 'MTT-1', 'HOTSTONE', '0', '0', '', new Date().toISOString(), '0', '']];
  const queries = [];
  const run = vm.runInNewContext(`(async (req, res) => { const view = 'loyalty-award'; ${source.slice(start, end)} })`, {
    getLoyaltySettings: async () => ({ enabled: true, pointsPerSession: 100, membershipPlans: { gold: { freeHotStonePerMonth: 1 } } }),
    getBigQueryClient: () => ({ query: async (query) => { queries.push(query); } }),
    bqLoyaltyValuesGet: async (range) => ({ data: { values: [['header'], ...(range.startsWith('LoyaltyMembers') ? [member] : ledger)] } }),
    bqFetchBookingRows: async () => ({ data: { values: [['Booking ID'], booking] } }),
    normalizeLoyaltyEmail: (value) => String(value || '').trim().toLowerCase(),
    readPackageUsage: () => false, isAppointmentCompleteByTime: () => true,
    isRewardEligibleSession: () => true, pointsForSessionDuration: () => 100,
    loyaltyTableRef: (name) => `\`${name}\``, bookingsTableRef: () => '`bookings`',
    getBusinessProfile: async () => ({ businessName: 'Clinic' }),
    createGmailApi: () => ({}), sendFormattedLoyaltyEmail: async () => {},
    sheets: {}, crypto: { randomUUID }, Date, console,
  });
  const req = { method: 'POST', body: { bookingId: 'MTT-1' } };
  const res = { status(code) { this.code = code; return this; }, json(data) { this.data = data; return this; } };
  await run(req, res);
  assert.equal(res.code, 200);
  assert.equal(res.data.points, 100);
  assert.match(queries[0].query, /type IN \('EARN', 'USE'\)/);
  assert.match(queries[0].query, /'EARN'/);
});

test('ordinary loyalty ledger writes share the scan lock and allocate rows inside the transaction', async () => {
  const source = readFileSync(new URL('../api/booking.js', import.meta.url), 'utf8');
  const start = source.indexOf('async function bqLoyaltyValuesAppend(');
  const end = source.indexOf('async function claimLoyaltyGoldCard(', start);
  const columns = ['transaction_id', 'email', 'booking_id', 'type', 'points', 'reward_value', 'description', 'created_at', 'hours', 'receipt_no'];
  let written;
  const append = vm.runInNewContext(`${source.slice(start, end)}\nbqLoyaltyValuesAppend`, {
    getBigQueryClient: () => ({ query: async (request) => { written = request; } }),
    ensureLoyaltyTables: async () => {},
    parseLoyaltyRange: () => ({ title: 'LoyaltyLedger', startColumn: 0, endColumn: 9 }),
    LOYALTY_TABLE_COLUMNS: { LoyaltyLedger: columns },
    loyaltyTableRef: (name) => `\`${name}\``,
    bqLoyaltyFetchRows: () => { throw new Error('Ledger allocation must not occur outside the transaction'); },
  });
  await append('LoyaltyLedger!A:J', [['id', 'member@example.com', 'MTT-1', 'EARN', 100, 0, 'visit', 'now', 0, '']]);
  assert.match(written.query, /UPDATE `LoyaltyMembers` SET updated_at = updated_at/);
  assert.match(written.query, /COALESCE\(MAX\(row_index\), 1\) \+ 1/);
  assert.equal(written.params.points_0, '100');
});
