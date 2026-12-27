import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import test from 'node:test';
import vm from 'node:vm';
import { BOOKING_TABLE_FIELDS } from '../lib/booking-schema.js';
import { normalizeBookingTime, staffBooking } from '../lib/booking-edit.js';
import { bookingTaxTreatment, isCashPayment, HST_RATE } from '../lib/booking-tax.js';
import { priceGoldAppointment, goldCoupleIndividualService, goldCouplePriceNote, savedGoldCouplePrice } from '../lib/gold-appointment.js';
import { membershipDateAfterMonths } from '../lib/membership-dates.js';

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

test('Gold membership dates follow the configured number of calendar months', () => {
  assert.equal(membershipDateAfterMonths('2026-12-21', 6), '2027-06-20');
  assert.equal(membershipDateAfterMonths('2024-01-31', 1), '2024-02-28');
  assert.equal(membershipDateAfterMonths('2025-01-31', 1), '2025-02-27');
  assert.equal(membershipDateAfterMonths('2026-02-30', 6), '');
  assert.equal(membershipDateAfterMonths('2026-12-21', 0), '');
});

test('Gold enrollment rejects incomplete and stale plan dates before saving', async () => {
  const source = readFileSync(new URL('../api/booking.js', import.meta.url), 'utf8');
  const start = source.indexOf("      const email = normalizeLoyaltyEmail(req.body?.email);", source.indexOf("    if (req.method === 'POST' && view === 'loyalty-member')"));
  const end = source.indexOf('      await ensureLoyaltyTables();', start);
  assert.ok(start > 0 && end > start);
  const execute = vm.runInNewContext(`(async (req, res) => { ${source.slice(start, end)} return 200; })`, {
    normalizeLoyaltyEmail: (value) => String(value || '').trim().toLowerCase(),
    isValidMembershipDate: (value) => /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value,
    membershipDateAfterMonths,
    getLoyaltySettings: async () => ({ enabled: true, membershipPlans: { gold: { durationMonths: 6 } } }),
  });
  const res = { status(code) { return { json() { return code; } }; } };
  const base = { email: 'member@example.com', name: 'Member', membershipType: 'gold' };
  const call = (extra) => execute({ body: { ...base, ...extra } }, res);
  assert.equal(await call({}), 200);
  assert.equal(await call({ paidFrom: '2026-12-21', paidThrough: '2027-06-20' }), 200);
  assert.equal(await call({ paidThrough: '2027-06-20' }), 409);
  assert.equal(await call({ paidFrom: '2026-12-21', paidThrough: '2027-02-20' }), 409);
});

test('Gold payment rejects an end date that does not match the current plan duration', async () => {
  const source = readFileSync(new URL('../api/booking.js', import.meta.url), 'utf8');
  const start = source.indexOf("      const email = normalizeLoyaltyEmail(req.body?.email);", source.indexOf("    if (req.method === 'POST' && view === 'loyalty-payment')"));
  const end = source.indexOf('      if (organization && matches.length', start);
  assert.ok(start > 0 && end > start);
  const member = ['member@example.com', 'Member', '', '', '', 'gold'];
  const execute = vm.runInNewContext(`(async (req, res) => { ${source.slice(start, end)} return 200; })`, {
    normalizeLoyaltyEmail: (value) => String(value || '').trim().toLowerCase(),
    isValidMembershipDate: (value) => /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value,
    membershipDateAfterMonths, getLoyaltySettings: async () => ({ membershipPlans: { gold: { durationMonths: 6 } } }),
    bqLoyaltyValuesGet: async () => ({ data: { values: [['header'], member] } }),
  });
  const res = { status(code) { return { json() { return code; } }; } };
  assert.equal(await execute({ body: { email: 'member@example.com', paidFrom: '2026-12-21', paidThrough: '2027-06-20' } }, res), 200);
  assert.equal(await execute({ body: { email: 'member@example.com', paidFrom: '2026-12-21', paidThrough: '2027-02-20' } }, res), 409);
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

test('Gold membership lookup requires a staff session', async () => {
  const { default: handler } = await import('../api/booking.js');
  const req = Readable.from([Buffer.from(JSON.stringify({ bookingId: 'MTT-1', action: 'status' }))]);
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

test('Gold couple pricing applies the discount to one individual service only', () => {
  const booking = row();
  Object.assign(booking, { 5: 'Massage - Couple (60 min)', 10: 0, 11: 209.05 });
  const result = pricing(booking, { coupleIndividualPrice: 95 });
  assert.equal(result.membershipDiscountAmount, 9.5);
  assert.equal(result.total, 203.97);
  Object.assign(booking, { 11: result.total, 21: result.membershipType, 22: result.discountPercent, 23: result.membershipDiscountAmount });
  assert.deepEqual(pricing(booking, { coupleIndividualPrice: 95 }), result);
  const free = pricing(row().map((value, i) => i === 5 ? 'Massage - Couple (60 min)' : value), { coupleIndividualPrice: 95, discountPercent: 100 });
  assert.equal(free.total, 107.35, 'The second guest still pays the full individual price');
  const withStone = row();
  Object.assign(withStone, { 5: 'Massage - Couple (60 min) + Hot Stone Add-On', 10: 0, 11: 226 });
  const confirmed = pricing(withStone, { coupleIndividualPrice: 95, redeemHotStone: true });
  assert.equal(confirmed.membershipDiscountAmount, 24.5);
  assert.equal(confirmed.total, 203.97, 'Only the single selected add-on is free');
  assert.throws(() => pricing(booking), /individual service price/);
});

test('Gold couple pricing discounts each enrolled member service separately', () => {
  const booking = row();
  Object.assign(booking, { 5: 'Thai Traditional Massage - Couple (60 min)', 11: 214.7 });
  const result = priceGoldAppointment(booking, {
    discountPercent: 10, hotStone, redeemHotStone: false, previouslyRedeemed: false,
    coupleIndividualPrice: 95, coupleDiscountCount: 2,
  });
  assert.equal(result.membershipDiscountAmount, 19);
});

test('a couple service must have one matching active individual service', () => {
  const couple = { name: 'Thai Massage - Couple (60 min)', duration: 60, taxRate: 0.13 };
  const individual = { name: 'Thai Massage (60 min)', duration: 60, taxRate: 0.13, price: 95, active: true };
  assert.equal(goldCoupleIndividualService(couple, [individual]), individual);
  for (const services of [[], [{ ...individual, active: false }], [{ ...individual, duration: 90 }], [{ ...individual, taxRate: 0 }], [individual, { ...individual }]]) {
    assert.equal(goldCoupleIndividualService(couple, services), null);
  }
});

test('saved couple prices remain stable and malformed pricing is rejected', () => {
  const note = goldCouplePriceNote('Couple Massage', 95);
  assert.equal(savedGoldCouplePrice(note, 'Couple Massage'), 95);
  assert.equal(savedGoldCouplePrice(note, 'Other Couple'), null);
  assert.throws(() => savedGoldCouplePrice('Gold couple pricing: invalid', 'Couple Massage'), /invalid/);
});

test('new Gold couple bookings price two individual services but discount only the member', async () => {
  const source = readFileSync(new URL('../api/booking.js', import.meta.url), 'utf8');
  const start = source.indexOf('    const loyaltySettings = await getLoyaltySettings();', source.indexOf('    let payload = req.body;'));
  const end = source.indexOf('    const historyCollectionEnabled', start);
  assert.ok(start > 0 && end > start);
  const couple = { name: 'Massage - Couple (60 min)', duration: 60, taxRate: 0.13, price: 185, active: true };
  const individual = { name: 'Massage (60 min)', duration: 60, taxRate: 0.13, price: 95, active: true };
  const run = async (payload, benefit, services = [individual, couple]) => {
    const execute = vm.runInNewContext(`(async (payload, res) => {
      let subtotal = Number(payload.subtotalAmount);
      const taxRate = Number(payload.taxRate);
      ${source.slice(start, end)}
      return { payload, coupleIndividualPrice };
    })`, {
      getLoyaltySettings: async () => ({ enabled: true }),
      getMemberBenefit: async () => benefit,
      goldCoupleIndividualService, matchedService: couple, serviceCatalogue: services,
      sheets: {}, BOOKING_DEPOSIT_AMOUNT: 20,
    });
    const res = { status(code) { this.code = code; return this; }, json(data) { return { code: this.code, data }; } };
    return execute({ serviceName: couple.name, email: 'member@example.com', date: '2026-12-20', taxRate: 0.13, paymentOption: 'clinic', ...payload }, res);
  };
  const gold = { type: 'gold', discountPercent: 10 };
  const publicBooking = await run({ subtotalAmount: 190, serviceSubtotalAmount: 190, hotStoneSubtotalAmount: 0, platinumSurchargeAmount: 0, expectedDiscountPercent: 5 }, gold);
  assert.equal(publicBooking.payload.membershipDiscountAmount, '9.50');
  assert.equal(publicBooking.payload.totalAmount, '203.97');
  const manual = await run({ subtotalAmount: 185 }, gold);
  assert.equal(manual.payload.totalAmount, '203.97');
  const regular = await run({ subtotalAmount: 185 }, null);
  assert.equal(regular.payload.totalAmount, '209.05');
  assert.equal((await run({ subtotalAmount: 185, serviceSubtotalAmount: 185, hotStoneSubtotalAmount: 0, platinumSurchargeAmount: 0 }, gold)).code, 409);
  assert.equal((await run({ subtotalAmount: 185 }, gold, [couple])).code, 409);
});

test('booking summary quotes one Gold discount and one full individual price', () => {
  const source = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  const start = source.indexOf('  const goldCoupleService =');
  const end = source.indexOf('  const goldCardEarnsPoints =', start);
  assert.ok(start > 0 && end > start);
  const couple = { name: 'Massage - Couple (60 min)', duration: 60, taxRate: 0.13, price: 185 };
  const individual = { name: 'Massage (60 min)', duration: 60, taxRate: 0.13, price: 95 };
  const calculate = (membershipBenefit, services) => vm.runInNewContext(`(() => { ${source.slice(start, end)} return { financials, goldCouplePriceMissing }; })()`, {
    membershipBenefit, isCoupleService: true, bookingData: { service: couple, hotStoneAddOn: false },
    services, goldCoupleIndividualService, hotStoneAddOnService: null, paymentSkipped: true, BOOKING_DEPOSIT_AMOUNT: 20,
  });
  const gold = calculate({ membershipType: 'gold', discountPercent: 10 }, [couple, individual]);
  assert.equal(gold.financials.base, 190);
  assert.equal(gold.financials.discountAmount, 9.5);
  assert.equal(gold.financials.total.toFixed(2), '203.97');
  assert.equal(calculate(null, [couple, individual]).financials.base, 185);
  assert.equal(calculate({ membershipType: 'gold', discountPercent: 10 }, [couple]).goldCouplePriceMissing, true);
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
  const memberHelpersStart = source.indexOf('function loyaltyMemberId(');
  const memberHelpersEnd = source.indexOf('function isAppointmentCompleteByTime(', memberHelpersStart);
  const memberHelpers = source.slice(memberHelpersStart, memberHelpersEnd);
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const booking = row();
  booking[7] = today;
  const cards = [['header'], ['MTT-CARD', cardToken, '', '2020-01-01', 'member@example.com', 'active']];
  const members = [['header'], ['member@example.com', 'Customer', '', '', '', 'gold', '', '2099-12-31', '', '', '', '2020-01-01']];
  const ledger = [['header']];
  const bookings = [['Booking ID'], booking];
  const services = [hotStone, { name: 'Massage', taxRate: 0.13 }];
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
  const run = vm.runInNewContext(`(async (req, res) => { ${memberHelpers} const view = 'gold-appointment'; ${source.slice(start, end)} })`, {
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
    getServices: async () => services, readPackageUsage: () => false,
    historicalPackageVisit: () => false, priceGoldAppointment, goldCoupleIndividualService, goldCouplePriceNote, savedGoldCouplePrice, BOOKING_TABLE_FIELDS,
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
  return { booking, cards, members, ledger, queries, calendar, services, call };
}

test('scanning an existing couple booking reprices one member and retains that price on subsequent scans', async () => {
  const h = endpointHarness();
  Object.assign(h.booking, { 5: 'Massage - Couple (60 min)', 10: 209.05, 11: 209.05 });
  h.services.push(
    { name: 'Massage - Couple (60 min)', duration: 60, taxRate: 0.13, price: 185, active: true },
    { name: 'Massage (60 min)', duration: 60, taxRate: 0.13, price: 95, active: true },
  );
  const first = await h.call('scan');
  assert.equal(first.code, 200);
  assert.equal(first.data.booking.total, 203.97);
  assert.equal(first.data.booking.membershipDiscountAmount, 9.5);
  assert.equal(first.data.refundDue, 5.08);
  h.services.at(-1).price = 110;
  const second = await h.call('scan');
  assert.equal(second.data.booking.total, 203.97);
  assert.equal((h.booking[25].match(/Gold couple pricing:/g) || []).length, 1);
});

test('membership lookup uses the current member record and enforces booking branch access', async () => {
  const h = endpointHarness();
  h.booking[21] = '';
  assert.equal((await h.call('status', { token: '' })).data.isGoldMember, true);
  h.members[1][5] = 'regular';
  h.booking[21] = 'gold';
  assert.equal((await h.call('status')).data.isGoldMember, false);
  h.members[1][5] = 'gold';
  h.booking[3] = '';
  assert.equal((await h.call('status')).data.isGoldMember, false);
  h.booking[3] = ' MEMBER@example.com ';
  assert.equal((await h.call('status')).data.isGoldMember, true);
  h.booking[4] = 'Another branch';
  assert.equal((await h.call('status')).code, 403);
  assert.equal((await h.call('status', { bookingId: 'missing' })).code, 404);
});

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
  const { isMembershipActive, isRewardVisitOnOrAfterEnrollment } = vm.runInNewContext(
    `${source.slice(start, end)}\n({ isMembershipActive, isRewardVisitOnOrAfterEnrollment })`, { Date },
  );
  const member = ['', '', '', '', '', 'gold', '', '2026-12-31', '', '', '', '2026-12-01'];
  assert.equal(isMembershipActive(member, '2026-12-01'), true);
  assert.equal(isMembershipActive(member, '2026-12-31'), true);
  assert.equal(isMembershipActive(member, '2026-11-30'), false);
  assert.equal(isMembershipActive(member, '2027-01-01'), false);
  member[11] = '';
  assert.equal(isMembershipActive(member, '2026-12-20'), false);
  assert.equal(isRewardVisitOnOrAfterEnrollment('gold', '2026-12-01', '2026-11-30'), false);
  assert.equal(isRewardVisitOnOrAfterEnrollment('gold', '2026-12-01', '2026-12-01'), true);
  assert.equal(isRewardVisitOnOrAfterEnrollment('gold', '2026-12-01', '2026-12-02'), true);
  assert.equal(isRewardVisitOnOrAfterEnrollment('gold', '', '2026-12-20'), false);
  assert.equal(isRewardVisitOnOrAfterEnrollment('regular', '', '2026-11-30'), true);
});

test('Gold cards resolve to distinct members sharing one email', () => {
  const source = readFileSync(new URL('../api/booking.js', import.meta.url), 'utf8');
  const start = source.indexOf('function loyaltyMemberId(');
  const end = source.indexOf('function isAppointmentCompleteByTime(', start);
  const helpers = vm.runInNewContext(
    `${source.slice(start, end)}\n({ loyaltyGoldCardMember, loyaltyLedgerBelongsToMember, loyaltyGoldMembersForCustomer })`,
    { normalizeLoyaltyEmail: (value) => String(value || '').trim().toLowerCase() },
  );
  const first = ['shared@example.com', 'Amit Airi', '', '', '', 'gold', '', '2027-06-20', '', '', '', '2026-12-20', 'shared@example.com'];
  const second = ['shared@example.com', 'Sangeeta Airi', '', '', '', 'gold', '', '2027-06-20', '', '', '', '2026-12-20', 'member-2'];
  const cards = [
    ['CARD-1', 'A'.repeat(43), '', 'now', 'shared@example.com', 'active', 'shared@example.com'],
    ['CARD-2', 'B'.repeat(43), '', 'now', 'shared@example.com', 'active', 'member-2'],
  ];
  assert.equal(helpers.loyaltyGoldCardMember(cards, [first, second], cards[0]), first);
  assert.equal(helpers.loyaltyGoldCardMember(cards, [first, second], cards[1]), second);
  assert.deepEqual(helpers.loyaltyGoldMembersForCustomer([first, second], 'shared@example.com', 'Amit Airi & Sangeeta Airi'), [first, second]);
  assert.equal(helpers.loyaltyLedgerBelongsToMember(['legacy', 'shared@example.com'], first), true);
  assert.equal(helpers.loyaltyLedgerBelongsToMember(['new', 'shared@example.com', '', '', '', '', '', '', '', '', 'member-2'], first), false);
});

test('Gold eligibility exposes both active members for an identified couple', async () => {
  const source = readFileSync(new URL('../api/booking.js', import.meta.url), 'utf8');
  const memberHelpersStart = source.indexOf('function loyaltyMemberId(');
  const memberHelpersEnd = source.indexOf('function isAppointmentCompleteByTime(', memberHelpersStart);
  const benefitStart = source.indexOf('async function getMemberBenefit(');
  const benefitEnd = source.indexOf('\nfunction isRewardEligibleSession(', benefitStart);
  const members = [
    ['shared@example.com', 'Amit Airi', '', '', '', 'gold', '', '2099-12-31', '', '', '', '2020-01-01', 'shared@example.com'],
    ['shared@example.com', 'Sangeeta Airi', '', '', '', 'gold', '', '2099-12-31', '', '', '', '2020-01-01', 'member-2'],
  ];
  const getBenefit = vm.runInNewContext(
    `${source.slice(memberHelpersStart, memberHelpersEnd)}\n${source.slice(benefitStart, benefitEnd)}\ngetMemberBenefit`,
    {
      normalizeLoyaltyEmail: (value) => String(value || '').trim().toLowerCase(),
      bqLoyaltyValuesGet: async (range) => ({ data: { values: [['header'], ...(range.startsWith('LoyaltyMembers') ? members : [])] } }),
      isMembershipActive: () => true,
      loyaltyPlatinumHoursBalance: () => 0,
      loyaltyHoursBalance: () => 0,
      loyaltyHotStoneRedemptions: () => 0,
    },
  );
  const settings = { membershipPlans: { gold: { discountPercent: 10, freeHotStonePerMonth: 1 } } };
  const benefit = await getBenefit({}, 'shared@example.com', settings, '2026-12-20', 'Amit Airi & Sangeeta Airi');
  assert.equal(benefit.memberId, 'shared@example.com');
  assert.equal(benefit.discountCount, 2);
});

test('Gold enrollment creates and then reuses a separate same-email member record', async () => {
  const source = readFileSync(new URL('../api/booking.js', import.meta.url), 'utf8');
  const start = source.indexOf('function normalizeLoyaltyEmail(');
  const end = source.indexOf('\nfunction isValidMembershipDate(', start);
  const first = ['shared@example.com', 'Amit Airi', '', '', '', 'gold', '', '', '', '', '', '', 'shared@example.com'];
  const rows = [['Email'], first];
  const context = {
    crypto: { randomUUID: () => 'member-2' },
    normalizeLoyaltyEmail: (value) => String(value || '').trim().toLowerCase(),
    bqLoyaltyValuesGet: async () => ({ data: { values: rows } }),
    bqLoyaltyValuesAppend: async (_range, values) => rows.push(...values),
    bqLoyaltyValuesUpdate: async (range, values) => {
      const rowNumber = Number(range.match(/(\d+):M\1$/)?.[1]);
      rows[rowNumber - 1].splice(1, values[0].length, ...values[0]);
    },
  };
  const enroll = vm.runInNewContext(
    `(async (payload) => { ${source.slice(start, end)}; return enrollLoyaltyMember({}, payload); })`,
    context,
  );
  const payload = { email: 'shared@example.com', customerName: 'Sangeeta Airi', goldEnrollmentRequested: true };
  const created = await enroll(payload);
  assert.equal(created.created, true);
  assert.equal(rows.length, 3);
  assert.equal(rows[2][12], 'member-2');
  const reused = await enroll(payload);
  assert.equal(reused.created, false);
  assert.equal(rows.length, 3);
  assert.equal(rows[2][12], 'member-2');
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
  const dateHelpersStart = source.indexOf('function isValidMembershipDate(');
  const dateHelpersEnd = source.indexOf('function loyaltyHoursBalance(', dateHelpersStart);
  const dateHelpers = vm.runInNewContext(
    `${source.slice(dateHelpersStart, dateHelpersEnd)}\n({ isValidMembershipDate, isRewardVisitOnOrAfterEnrollment })`, { Date },
  );
  const memberHelpersStart = source.indexOf('function loyaltyMemberId(');
  const memberHelpersEnd = source.indexOf('function isAppointmentCompleteByTime(', memberHelpersStart);
  const memberHelpers = source.slice(memberHelpersStart, memberHelpersEnd);
  const run = vm.runInNewContext(`(async (req, res) => { ${memberHelpers} const view = 'loyalty-award'; ${source.slice(start, end)} })`, {
    getLoyaltySettings: async () => ({ enabled: true, pointsPerSession: 100, membershipPlans: { gold: { freeHotStonePerMonth: 1 } } }),
    getBigQueryClient: () => ({ query: async (query) => { queries.push(query); } }),
    bqLoyaltyValuesGet: async (range) => ({ data: { values: [['header'], ...(range.startsWith('LoyaltyMembers') ? [member] : ledger)] } }),
    bqFetchBookingRows: async () => ({ data: { values: [['Booking ID'], booking] } }),
    normalizeLoyaltyEmail: (value) => String(value || '').trim().toLowerCase(),
    readPackageUsage: () => false, isAppointmentCompleteByTime: () => true,
    isRewardEligibleSession: () => true, pointsForSessionDuration: () => 100,
    ...dateHelpers,
    loyaltyTableRef: (name) => `\`${name}\``, bookingsTableRef: () => '`bookings`',
    getBusinessProfile: async () => ({ businessName: 'Clinic' }),
    createGmailApi: () => ({}), sendFormattedLoyaltyEmail: async () => {},
    sheets: {}, crypto: { randomUUID }, Date, console,
  });
  const req = { method: 'POST', body: { bookingId: 'MTT-1' } };
  const res = { status(code) { this.code = code; return this; }, json(data) { this.data = data; return this; } };
  booking[7] = '2019-12-31';
  await run(req, res);
  assert.equal(res.code, 409);
  assert.match(res.data.message, /on or after their enrollment date/);
  booking[7] = '2020-01-01';
  await run(req, res);
  assert.equal(res.code, 200);
  assert.equal(res.data.points, 100);
  assert.match(queries[0].query, /type IN \('EARN', 'USE'\)/);
  assert.match(queries[0].query, /'EARN'/);
});

test('both Gold members in a shared-email couple visit can earn their own full points', async () => {
  const source = readFileSync(new URL('../api/booking.js', import.meta.url), 'utf8');
  const start = source.indexOf("    if (req.method === 'POST' && view === 'loyalty-award') {");
  const end = source.indexOf("    if (req.method === 'POST' && view === 'loyalty-redeem')", start);
  const memberA = ['shared@example.com', 'Amit Airi', '', '', '', 'gold', '', '2099-12-31', '', '', '', '2020-01-01', 'member-a'];
  const memberB = ['shared@example.com', 'Sangeeta Airi', '', '', '', 'gold', '', '2099-12-31', '', '', '', '2020-01-01', 'member-b'];
  const booking = row();
  Object.assign(booking, { 1: 'Amit Airi & Sangeeta Airi', 3: 'shared@example.com', 5: 'Massage - Couple (60 min)', 7: '2026-12-20' });
  const writes = [];
  const dateHelpersStart = source.indexOf('function isValidMembershipDate(');
  const dateHelpersEnd = source.indexOf('function loyaltyHoursBalance(', dateHelpersStart);
  const dateHelpers = vm.runInNewContext(
    `${source.slice(dateHelpersStart, dateHelpersEnd)}\n({ isValidMembershipDate, isRewardVisitOnOrAfterEnrollment })`, { Date },
  );
  const memberHelpersStart = source.indexOf('function loyaltyMemberId(');
  const memberHelpersEnd = source.indexOf('function isAppointmentCompleteByTime(', memberHelpersStart);
  const memberHelpers = source.slice(memberHelpersStart, memberHelpersEnd);
  const run = vm.runInNewContext(`(async (req, res) => { ${memberHelpers} const view = 'loyalty-award'; ${source.slice(start, end)} })`, {
    getLoyaltySettings: async () => ({ enabled: true, pointsPerSession: 100, membershipPlans: { gold: { freeHotStonePerMonth: 1 } } }),
    getBigQueryClient: () => ({ query: async (request) => { writes.push(request); } }),
    bqLoyaltyValuesGet: async (range) => ({
      data: { values: [['header'], ...(range.startsWith('LoyaltyMembers') ? [memberA, memberB] : [])] },
    }),
    bqFetchBookingRows: async () => ({ data: { values: [['Booking ID'], booking] } }),
    normalizeLoyaltyEmail: (value) => String(value || '').trim().toLowerCase(),
    readPackageUsage: () => false, isAppointmentCompleteByTime: () => true,
    isRewardEligibleSession: () => true, pointsForSessionDuration: () => 100,
    loyaltyLedgerBelongsToMember: (transaction, member) =>
      (transaction[10] || transaction[1]) === (member[12] || member[0]),
    ...dateHelpers,
    loyaltyTableRef: (name) => `\`${name}\``, bookingsTableRef: () => '`bookings`',
    getBusinessProfile: async () => ({ businessName: 'Clinic' }),
    createGmailApi: () => ({}), sendFormattedLoyaltyEmail: async () => {},
    sheets: {}, crypto: { randomUUID }, Date, console,
  });
  const responses = [];
  for (const memberId of ['member-a', 'member-b']) {
    const res = { status(code) { this.code = code; return this; }, json(data) { this.data = data; return this; } };
    await run({ method: 'POST', body: { bookingId: 'MTT-1', memberId } }, res);
    responses.push(res);
  }
  assert.deepEqual(responses.map((response) => response.code), [200, 200]);
  assert.deepEqual(responses.map((response) => response.data.points), [100, 100]);
  assert.deepEqual(writes.map((request) => request.params.memberId), ['member-a', 'member-b']);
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
