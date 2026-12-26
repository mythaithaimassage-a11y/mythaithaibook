import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const source = readFileSync(new URL('../api/booking.js', import.meta.url), 'utf8');
const ast = ts.createSourceFile('booking.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const functionNames = [
  'audienceFilterOptions',
  'audienceFrequencyCriteria',
  'finalizeAudienceCriteria',
  'parseAudienceQuery',
  'matchAudienceOption',
  'buildManualAudienceCriteria',
  'parseBookingDate',
  'isBirthdayInAudienceWindow',
  'resolveMarketingAudience',
  'sendMarketingEmail',
  'escapeHtml',
  'isValidMembershipDate',
];
const constantNames = new Set([
  'WEEKDAYS',
  'AUDIENCE_MEMBERSHIP_TYPES',
  'AUDIENCE_BIRTHDAY_WINDOWS',
  'AUDIENCE_CUSTOMER_TYPES',
  'AUDIENCE_HELP_MESSAGE',
]);
const declarations = [];
let sendBlock;
function collect(node) {
  if (ts.isIfStatement(node) && node.expression.getText(ast) === "req.method === 'POST' && view === 'campaign-send'") {
    sendBlock = node.thenStatement.getText(ast);
  }
  if (ts.isFunctionDeclaration(node) && functionNames.includes(node.name?.text)) {
    declarations.push(node.getText(ast));
  } else if (ts.isVariableStatement(node)) {
    for (const declaration of node.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && constantNames.has(declaration.name.text)) {
        declarations.push(node.getText(ast));
        break;
      }
    }
  }
  ts.forEachChild(node, collect);
}
collect(ast);
const helpers = vm.runInNewContext(`${declarations.join('\n')}\n({ ${
  functionNames.join(', ')
} })`, { CALENDAR_TIME_ZONE: 'America/Toronto' });

function utcDate(value) {
  return Date.parse(`${value}T00:00:00Z`);
}

test('birthday windows support upcoming days, current and next month, and reject malformed dates', () => {
  const today = utcDate('2026-10-19');
  assert.equal(helpers.isBirthdayInAudienceWindow('1990-10-19', '7', today), true);
  assert.equal(helpers.isBirthdayInAudienceWindow('1990-10-25', '7', today), true);
  assert.equal(helpers.isBirthdayInAudienceWindow('1990-10-26', '7', today), false);
  assert.equal(helpers.isBirthdayInAudienceWindow('10/25/1990', '7', today), true);
  assert.equal(helpers.isBirthdayInAudienceWindow('1990-10-31', 'month', today), true);
  assert.equal(helpers.isBirthdayInAudienceWindow('1990-11-01', 'month', today), false);
  assert.equal(helpers.isBirthdayInAudienceWindow('1990-11-01', 'nextMonth', today), true);
  assert.equal(helpers.isBirthdayInAudienceWindow('1990-02-30', '30', today), false);
  assert.equal(helpers.isBirthdayInAudienceWindow('not-a-date', '30', today), false);
});

test('audience parsing and manual filters support birthday and first-time or returning customers', () => {
  const fromText = helpers.parseAudienceQuery('customers with birthdays next month', []);
  assert.equal(fromText.birthdayWindow, 'nextMonth');
  const returning = helpers.parseAudienceQuery('returning customers', []);
  assert.equal(returning.customerType, 'returning');
  const manual = helpers.buildManualAudienceCriteria({
    birthdayWindow: '30',
    customerType: 'new',
  }, []);
  assert.equal(manual.birthdayWindow, '30');
  assert.equal(manual.customerType, 'new');
  assert.match(manual.description, /birthday in the next 30 days/);
  assert.match(manual.description, /one past booking/);
});

test('recent customer filters accept counts above 50 and reject invalid counts', () => {
  assert.equal(helpers.parseAudienceQuery('most recent 125 customers', []).limit, 125);
  assert.equal(helpers.buildManualAudienceCriteria({ limit: '125' }, []).limit, 125);
  for (const limit of ['0', '-1', '1.5', 'not-a-number']) {
    assert.throws(() => helpers.buildManualAudienceCriteria({ limit }, []), /positive whole number/);
  }
});

test('birthday audience queries only birthday fields and still requires active marketing consent', async () => {
  const clinicToday = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Toronto', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
  const day = (offset) => new Date(Date.parse(`${clinicToday}T00:00:00Z`) + offset * 86400000)
    .toISOString().slice(5, 10);
  const closeDate = `1990-${day(5)}`;
  const laterDate = `1990-${day(10)}`;
  const makeContact = (email, status = 'subscribed') => [
    email, email.split('@')[0], status, '', '', 'a'.repeat(64),
  ];
  const contacts = [
    makeContact('soon@example.com'),
    makeContact('later@example.com'),
    makeContact('unsubscribed@example.com', 'unsubscribed'),
  ];
  const bookingRows = contacts.map(([email], index) => [
    `booking-${index}`, '', email.split('@')[0], email, 'Central', 'Massage', '',
    new Date(Date.parse(`${clinicToday}T00:00:00Z`) - 86400000).toISOString().slice(0, 10),
    '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', 'Confirmed',
  ]);
  let birthdayQueryCount = 0;
  const context = {
    CALENDAR_TIME_ZONE: 'America/Toronto',
    getMarketingContactRows: async () => contacts,
    bqFetchBookingRows: async () => ({ data: { values: bookingRows } }),
    bqLoyaltyValuesGet: async () => ({ data: { values: [['Email'], ['']] } }),
    pruneDeletedMarketingContacts: async (_sheets, rows) => ({ contacts: rows, removed: [] }),
    bqMarketingBirthdayRowsGet: async () => {
      birthdayQueryCount++;
      return [
        { email: 'soon@example.com', date_of_birth: closeDate },
        { email: 'later@example.com', date_of_birth: laterDate },
        { email: 'unsubscribed@example.com', date_of_birth: closeDate },
      ];
    },
    normalizeLoyaltyEmail: (email) => String(email || '').trim().toLowerCase(),
  };
  const runtime = vm.runInNewContext(`${declarations.join('\n')}\n({ resolveMarketingAudience })`, context);
  const result = await runtime.resolveMarketingAudience({}, {}, {
    mode: 'manual',
    filters: { birthdayWindow: '7' },
  });
  assert.deepEqual(Array.from(result.recipients, (recipient) => recipient.email), ['soon@example.com']);
  assert.equal(birthdayQueryCount, 1);

  await runtime.resolveMarketingAudience({}, {}, {
    mode: 'manual',
    filters: { allOptedIn: true },
  });
  assert.equal(birthdayQueryCount, 1);
});

test('campaign emails personalize first names in both MIME parts and escape HTML', async () => {
    const runtime = vm.runInNewContext(`${declarations.join('\n')}\n({ sendMarketingEmail })`, {
      GOOGLE_GMAIL_SENDER_EMAIL: 'clinic@example.com',
      MARKETING_SENDER_EMAIL: 'clinic@example.com',
      crypto, Buffer,
    });
    let raw;
    const gmail = { users: { messages: { send: async ({ requestBody }) => { raw = Buffer.from(requestBody.raw, 'base64url').toString(); } } } };
    const campaign = { subject: 'Hello', preview: '', message: 'Dear {{first_name}},\nHello {{name}}' };
    const profile = { businessName: 'Clinic', address: '123 Main St', phone: '', email: '' };
    for (const [name, expected] of [['  Alice <Smith>  ', 'Alice'], ['', 'customer'], ['$& Person', '$&']]) {
      await runtime.sendMarketingEmail(gmail, campaign, { name, email: 'client@example.com' }, profile, 'https://example.com/unsubscribe');
      const parts = [...raw.matchAll(/Content-Transfer-Encoding: base64\r\n\r\n([\s\S]*?)\r\n--campaign_/g)]
        .map((match) => Buffer.from(match[1].replace(/\s/g, ''), 'base64').toString());
      assert.equal(parts.length, 2);
      assert.ok(parts[0].includes(`Dear ${expected},`));
      assert.ok(parts[1].includes(`Dear ${expected.replace('&', '&amp;')},`));
      if (name.includes('<')) assert.ok(parts[1].includes('&lt;Smith&gt;'));
    }
    await runtime.sendMarketingEmail(gmail, { ...campaign, message: `{{first_name}}${'x'.repeat(4986)}` }, {
      name: 'AlexandriaSuperlong Customer', email: 'client@example.com',
    }, profile, 'https://example.com/unsubscribe');
});

test('campaign batches handle more than 50 selected recipients and recheck live eligibility', async () => {
    const recipients = Array.from({ length: 65 }, (_, index) => ({
      email: `client${index}@example.com`, name: `Client ${index}`, token: 'token',
    }));
    const delivered = [];
    const logs = [];
    const run = async (emails, liveRecipients, failEmail = '') => {
      const res = { statusCode: 0, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
      await vm.runInNewContext(`(async () => ${sendBlock})()`, {
        req: { body: { subject: 'Hello', message: 'Dear {{first_name}},', recipientEmails: emails } }, res, sheets: {},
        getBigQueryClient: () => ({}), readAudienceRequest: () => ({}),
        resolveMarketingAudience: async () => ({ recipients: liveRecipients, criteria: { query: '', description: 'Customers' } }),
        getBusinessProfile: async () => ({}), getCampaignSendBlockReason: () => '',
        createGmailApi: () => ({}), getCampaignUnsubscribeUrl: () => 'https://example.com/unsubscribe',
        sendMarketingEmail: async (_gmail, _campaign, recipient) => {
          if (recipient.email === failEmail) throw new Error('quota');
          delivered.push(recipient.email);
        },
        bqLogCampaignSend: async () => {}, bqLogCampaignRecipients: async (_bq, _id, rows) => logs.push(rows),
        MARKETING_SENDER_EMAIL: 'clinic@example.com', crypto, console: { error() {} },
      });

      return res;
    };
    const emails = recipients.map((recipient) => recipient.email);
    const liveRecipients = recipients.filter((recipient) => recipient.email !== emails[22]);
    let sent = 0, skipped = 0;
    for (let offset = 0; offset < emails.length; offset += 20) {
      const res = await run(emails.slice(offset, offset + 20), liveRecipients);
      assert.equal(res.statusCode, 200);
      sent += res.body.sent;
      skipped += res.body.skipped;
    }
    assert.equal(sent, 64);
    assert.equal(skipped, 1);
    assert.equal(new Set(delivered).size, 64);
    assert.equal(delivered.includes(emails[22]), false);
    assert.equal(logs.length, 4);
    const failure = await run(emails.slice(0, 5), recipients, emails[1]);
    assert.equal(failure.body.sent, 1);
    assert.equal(failure.body.failed, 1);
    assert.equal(failure.body.unattempted, 3);
    assert.equal((await run(emails.slice(0, 21), recipients)).statusCode, 400);
});

test('dashboard sends a fixed audience in batches and stops on an uncertain response', async () => {
  const appSource = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  const appAst = ts.createSourceFile('App.tsx', appSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let sendCampaign;
  function find(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(appAst) === 'sendCampaign') {
      sendCampaign = node.initializer.getText(appAst);
    }
    ts.forEachChild(node, find);
  }
  find(appAst);
  const emails = Array.from({ length: 65 }, (_, index) => `client${index}@example.com`);
  const batches = [], errors = [], notices = [];
  let fail = false;
  const context = {
    isBuildingCampaignAudience: false, isSendingCampaign: false,
    campaignAudience: { sendReady: true, count: emails.length, recipientEmails: emails, resolvedFilters: { allOptedIn: true } },
    campaignSubject: 'Hello', campaignMessage: 'Dear {{first_name}},', campaignPreview: '', campaignGoal: '',
    window: { confirm: () => true }, tr: (text) => text, message: (text) => text,
    setIsSendingCampaign: () => {}, setCampaignError: (value) => errors.push(value),
    setCampaignNotice: (value) => notices.push(value), setCampaignAudience: () => {},
    setCampaignConversation: () => {}, loadCampaignHistory: () => {},
    fetch: async (_url, options) => {
      const body = JSON.parse(options.body);
      batches.push(body);
      if (fail && batches.length === 2) throw new Error('connection lost');
      return { ok: true, json: async () => ({ sent: body.recipientEmails.length, skipped: 0, failed: 0 }) };
    },
  };
  await vm.runInNewContext(`(${sendCampaign})()`, context);
  assert.deepEqual(batches.map((batch) => batch.recipientEmails.length), [20, 20, 20, 5]);
  assert.deepEqual(batches.flatMap((batch) => batch.recipientEmails), emails);
  assert.ok(batches.every((batch) => batch.mode === 'manual' && batch.filters.allOptedIn));
  assert.ok(notices.at(-1).startsWith('Campaign complete'));
  batches.length = 0;
  fail = true;
  await vm.runInNewContext(`(${sendCampaign})()`, context);
  assert.equal(batches.length, 2);
  assert.match(errors.at(-1), /last batch may have been partly delivered/i);
});

test('monthly frequency validates ranges and freezes preset dates for delivery', () => {
  const criteria = helpers.buildManualAudienceCriteria({ frequencyMin: '2', frequencyMode: 'average', frequencyPeriod: 'thisMonth' }, []);
  assert.equal(criteria.frequencyPeriod, 'custom');
  assert.equal(criteria.frequencyMin, 2);
  assert.match(criteria.frequencyStart, /^\d{4}-\d{2}-01$/);
  assert.equal(helpers.buildManualAudienceCriteria(criteria, []).frequencyEnd, criteria.frequencyEnd);
  for (const filters of [
    { frequencyMin: '0' },
    { frequencyMin: '1.5' },
    { frequencyMin: '2', frequencyMode: 'invalid' },
    { frequencyMin: '2', frequencyPeriod: 'custom', frequencyStart: '2024-02-30', frequencyEnd: '2024-03-01' },
    { frequencyMin: '2', frequencyPeriod: 'custom', frequencyStart: '2024-03-01', frequencyEnd: '2024-02-01' },
    { frequencyMin: '2', frequencyPeriod: 'custom', frequencyStart: '2024-01-01', frequencyEnd: '9999-12-31' },
  ]) assert.throws(() => helpers.buildManualAudienceCriteria(filters, []));
});

test('loyalty and monthly frequency filters honor consent, range, status, tier and branch', async () => {
  const contacts = ['a', 'b', 'c', 'd'].map((name) =>
    [`${name}@example.com`, name, name === 'c' ? 'unsubscribed' : 'subscribed', '', '', 'a'.repeat(64)]);
  const members = [
    ['Email'],
    ['a@example.com', 'A', '', '', '', 'gold'],
    ['b@example.com', 'B', '', '', '', 'regular'],
    ['c@example.com', 'C', '', '', '', 'platinum'],
  ];
  const makeBooking = (id, name, date, status = 'Completed', branch = 'Central') => {
    const row = [id, name, '', `${name}@example.com`, branch, 'Massage', '', date];
    row[24] = status;
    return row;
  };
  const bookings = [
    makeBooking('a1', 'a', '2024-01-15'),
    makeBooking('a2', 'a', '2024-01-20'),
    makeBooking('a3', 'a', '2024-01-31'),
    makeBooking('a3', 'a', '2024-01-31'),
    makeBooking('a4', 'a', '2024-02-20'),
    makeBooking('a5', 'a', '2024-02-21'),
    makeBooking('a6', 'a', '2024-01-19', 'Cancelled'),
    makeBooking('a7', 'a', '2024-01-19', 'No Show'),
    makeBooking('b1', 'b', '2024-01-20'),
    makeBooking('b2', 'b', '2024-02-01'),
    makeBooking('b3', 'b', '2024-01-25', 'Completed', 'Other'),
    makeBooking('c1', 'c', '2024-01-20'),
    makeBooking('c2', 'c', '2024-01-21'),
    makeBooking('d1', 'd', '2024-01-20'),
    makeBooking('d2', 'd', '2024-01-21'),
  ];
  const runtime = vm.runInNewContext(`${declarations.join('\n')}\n({ resolveMarketingAudience })`, {
    CALENDAR_TIME_ZONE: 'America/Toronto',
    getMarketingContactRows: async () => contacts,
    bqFetchBookingRows: async () => ({ data: { values: bookings } }),
    bqLoyaltyValuesGet: async () => ({ data: { values: members } }),
    pruneDeletedMarketingContacts: async (_sheets, rows) => ({ contacts: rows, removed: [] }),
    normalizeLoyaltyEmail: (email) => String(email || '').trim().toLowerCase(),
    isAppointmentCompleteByTime: (_date, time) => time === '08:00',
  });
  const find = (filters) => runtime.resolveMarketingAudience({}, {}, { mode: 'manual', filters });
  const emails = (result) => Array.from(result.recipients, (recipient) => recipient.email).sort();
  const base = { frequencyMin: '2', frequencyMode: 'anyMonth', frequencyPeriod: 'custom', frequencyStart: '2024-01-15', frequencyEnd: '2024-02-20', branch: 'Central' };
  const result = await find({ ...base, membershipType: 'loyalty' });
  assert.deepEqual(emails(result), ['a@example.com']);
  assert.equal(result.loyaltyMemberCount, 3);
  assert.equal(result.loyaltySubscriberCount, 2);
  assert.deepEqual(emails(await find(base)), ['a@example.com', 'd@example.com']);
  assert.deepEqual(emails(await find({ ...base, frequencyMin: '1' })), ['a@example.com', 'b@example.com', 'd@example.com']);
  assert.deepEqual(emails(await find({ ...base, frequencyMin: '3' })), ['a@example.com']);
  assert.deepEqual(emails(await find({ ...base, frequencyMode: 'average' })), ['a@example.com']);
  assert.deepEqual(emails(await find({ ...base, frequencyMin: '4' })), []);
  assert.deepEqual(emails(await find({ membershipType: 'regular' })), ['b@example.com']);
  assert.deepEqual(emails(await find({ membershipType: 'gold' })), ['a@example.com']);
  assert.deepEqual(emails(await find({ membershipType: 'platinum' })), []);
  assert.deepEqual(emails(await find({ ...result.criteria })), ['a@example.com']);
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Toronto', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
  const ended = makeBooking('today-ended', 'd', today);
  ended[8] = '08:00';
  const upcoming = makeBooking('today-upcoming', 'b', today);
  upcoming[8] = '23:00';
  bookings.push(ended, upcoming);
  assert.deepEqual(emails(await find({
    frequencyMin: '1', frequencyPeriod: 'custom', frequencyStart: today, frequencyEnd: today,
  })), ['d@example.com']);
});
