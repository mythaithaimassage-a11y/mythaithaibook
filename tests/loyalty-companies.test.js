import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { loyaltyCompanyDirectory, groupPlatinumCompanies } from '../lib/loyalty-companies.js';

test('company directory excludes portal tokens and groups members by company', () => {
  const directory = loyaltyCompanyDirectory([
    ['Example Company', 'ID-1', 'contact@example.com', 'private-token', 'created', 'updated', 'join-token'],
    ['Empty Company', 'ID-2', 'empty@example.com', 'other-token'],
    ['', '', '', 'invalid-token'],
  ]);
  assert.deepEqual(directory, [
    { organization: 'Example Company', companyId: 'ID-1', companyContactEmail: 'contact@example.com' },
    { organization: 'Empty Company', companyId: 'ID-2', companyContactEmail: 'empty@example.com' },
  ]);
  const members = [
    { email: 'primary@example.com', membershipType: 'platinum', organization: 'Example Company', prepaidHoursBalance: 7.5 },
    { email: 'employee@example.com', membershipType: 'platinum', organization: ' example company ', prepaidHoursBalance: 7.5 },
    { email: 'legacy@example.com', membershipType: 'platinum', organization: 'Legacy Company', prepaidHoursBalance: 2 },
    { email: 'gold@example.com', membershipType: 'gold', organization: 'Example Company' },
  ];
  const companies = groupPlatinumCompanies(directory, members);
  assert.deepEqual(companies.map((company) => company.name), ['Empty Company', 'Example Company', 'Legacy Company']);
  assert.equal(companies[0].members.length, 0);
  assert.equal(companies[1].members.length, 2);
  assert.equal(companies[1].members[0].prepaidHoursBalance, 7.5);
  assert.equal(companies[1].companyContactEmail, 'contact@example.com');
  assert.doesNotMatch(JSON.stringify(companies), /private-token|join-token|other-token/);
});

test('loyalty dashboard returns registered companies without private portal tokens', async () => {
  const api = readFileSync(new URL('../api/booking.js', import.meta.url), 'utf8');
  const start = api.indexOf("    if (req.method === 'GET' && view === 'loyalty-dashboard') {");
  const end = api.indexOf("    if (req.method === 'GET' && view === 'loyalty-gold-cards') {", start);
  assert.ok(start >= 0 && end > start);
  const ranges = [];
  const response = { setHeader() {}, status(code) { this.code = code; return this; }, json(data) { this.data = data; return this; } };
  const run = vm.runInNewContext(`(async () => { ${api.slice(start, end)} })`, {
    req: { method: 'GET' }, view: 'loyalty-dashboard', res: response,
    ensureLoyaltyTables: async () => {}, getLoyaltySettings: async () => ({ tiers: [{ name: 'Member', threshold: 0 }] }),
    getBigQueryClient: () => ({}), bqFetchBookingRows: async () => ({ data: { values: [] } }),
    bqLoyaltyValuesGet: async (range) => {
      ranges.push(range);
      return { data: { values: range === 'LoyaltyCompanies!A:C' ? [['Organization', 'Company ID', 'Contact Email'], ['Empty Company', 'ID-2', 'empty@example.com', 'private-token', '', '', 'join-token']] : [['header']] } };
    },
    loyaltyCompanyDirectory, Map, Set, Number, String,
  });
  await run();
  assert.equal(response.code, 200);
  assert.ok(ranges.includes('LoyaltyCompanies!A:C'));
  assert.deepEqual(response.data.companies, [{ organization: 'Empty Company', companyId: 'ID-2', companyContactEmail: 'empty@example.com' }]);
  assert.doesNotMatch(JSON.stringify(response.data), /private-token|join-token/);
});

test('company removal handles empty, missing, and populated companies', async () => {
  const api = readFileSync(new URL('../api/booking.js', import.meta.url), 'utf8');
  const start = api.indexOf("    if (req.method === 'POST' && view === 'loyalty-remove-company') {");
  const end = api.indexOf("    if (req.method === 'POST' && view === 'loyalty-clear-ledger') {", start);
  assert.ok(start >= 0 && end > start);
  for (const mode of ['empty', 'missing', 'populated']) {
    const deletes = [];
    const response = { status(code) { this.code = code; return this; }, json(data) { this.data = data; return this; } };
    const member = ['member@example.com', 'Member', '', '', '', 'platinum', 'Example Company', '', '', 'contact@example.com'];
    const run = vm.runInNewContext(`(async () => { ${api.slice(start, end)} })`, {
      req: { method: 'POST', body: { organization: 'Example Company' } }, view: 'loyalty-remove-company', res: response, sheets: {},
      ensureLoyaltyTables: async () => {},
      bqLoyaltyValuesGet: async () => ({ data: { values: mode === 'populated' ? [['header'], member] : [['header']] } }),
      getCompanyPortalRows: async () => mode === 'missing' ? [['header']] : [['header'], ['Example Company']],
      normalizeOrganizationKey: (value) => String(value || '').trim().toLowerCase(),
      normalizeLoyaltyEmail: (value) => String(value || '').trim().toLowerCase(),
      bqLoyaltyDeleteRows: async (table, rows) => { deletes.push([table, Array.from(rows)]); },
      getBusinessProfile: async () => ({ businessName: 'Clinic' }), createGmailApi: () => ({}), sendFormattedLoyaltyEmail: async () => {},
      Promise, String, Number,
    });
    await run();
    if (mode === 'missing') { assert.equal(response.code, 404); assert.equal(deletes.length, 0); }
    else {
      assert.equal(response.code, 200);
      assert.equal(response.data.removedCount, mode === 'populated' ? 1 : 0);
      assert.deepEqual(deletes, mode === 'populated' ? [['LoyaltyMembers', [2]], ['LoyaltyCompanies', [2]]] : [['LoyaltyCompanies', [2]]]);
      assert.equal(response.data.emailsSent, mode === 'populated' ? 1 : 0);
    }
  }
});