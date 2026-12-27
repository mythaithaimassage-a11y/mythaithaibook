import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import jsQR from 'jsqr';
import ts from 'typescript';
import { membershipDateAfterMonths, membershipToday } from '../lib/membership-dates.js';

const require = createRequire(import.meta.url);
const token = 'A'.repeat(43);
const cardUrl = `https://mythaithaibook.vercel.app/card/${token}`;
const compile = (file) => ts.transpileModule(readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8'), {
  fileName: file,
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText;
const parseModule = { exports: {} };
vm.runInNewContext(compile('gold-card-scan.ts'), { exports: parseModule.exports, URL });
const { parseGoldCardLink } = parseModule.exports;

function harness(file, options = {}) {
  let cursor = 0;
  let refCursor = 0;
  const states = new Map(Object.entries(options.states || {}).map(([key, value]) => [Number(key), value]));
  const refs = [];
  const effects = [];
  const hooks = {
    ...React,
    useState(initial) {
      const index = cursor++;
      if (!states.has(index)) states.set(index, typeof initial === 'function' ? initial() : initial);
      return [states.get(index), (value) => states.set(index, typeof value === 'function' ? value(states.get(index)) : value)];
    },
    useRef(initial) {
      const index = refCursor++;
      if (!refs[index]) refs[index] = { current: initial };
      return refs[index];
    },
    useEffect(effect) { effects.push(effect); },
  };
  const module = { exports: {} };
  vm.runInNewContext(compile(file), {
    exports: module.exports,
    require(path) {
      if (path === 'react') return hooks;
      if (path === './localization') return {
        useTranslation: () => ({ translate: (text) => typeof text === 'string' ? text : text.key }),
        message: (key, values) => ({ key, values }),
      };
      if (path === './gold-card-scan') return parseModule.exports;
      if (path === './GoldCardScanner') return { default: () => null };
      if (path === '../lib/membership-dates.js') return { membershipDateAfterMonths, membershipToday };
      if (path === 'jsqr') return { default: options.decode || (() => null) };
      return require(path);
    },
    fetch: options.fetch || (() => { throw new Error('Unexpected request'); }),
    window: options.window || { location: { origin: 'https://mythaithaibook.vercel.app' } },
    navigator: options.navigator || {},
    document: options.document || {},
    URL, URLSearchParams, AbortController, DOMException, Error, setTimeout, clearTimeout,
    setInterval: options.setInterval || setInterval, clearInterval: options.clearInterval || clearInterval,
  });
  return {
    states, refs, effects,
    render(props = {}) {
      cursor = 0;
      refCursor = 0;
      effects.length = 0;
      return module.exports.default(props);
    },
  };
}

function find(element, predicate) {
  if (!element || typeof element !== 'object') return undefined;
  if (Array.isArray(element)) return element.map((child) => find(child, predicate)).find(Boolean);
  return predicate(element) ? element : find(element.props?.children, predicate);
}

function button(element, text) {
  return find(element, (item) => item.type === 'button' && item.props.children === text);
}

test('only app card links and Canva QR links are accepted', () => {
  assert.equal(parseGoldCardLink(cardUrl, 'https://mythaithaibook.vercel.app').token, token);
  assert.equal(parseGoldCardLink(`https://preview.example/card/${token}`, 'https://preview.example').token, token);
  assert.equal(parseGoldCardLink('https://www.canvaqr.com/example', 'https://mythaithaibook.vercel.app').kind, 'canva');
  for (const value of [
    'MTT-12345', `https://evil.example/card/${token}`, `https://mythaithaibook.vercel.app.evil.example/card/${token}`,
    'https://www.canvaqr.com.evil.example/example', 'http://www.canvaqr.com/example',
    `https://user@mythaithaibook.vercel.app/card/${token}`, 'https://mythaithaibook.vercel.app/card/invalid',
  ]) assert.throws(() => parseGoldCardLink(value, 'https://mythaithaibook.vercel.app'));
});

test('Gold enrollment shortcut is an accessible icon button', () => {
  const h = harness('EnrollGold.tsx', { states: { 0: false } });
  const tree = h.render({ name: 'Member', email: 'member@example.com', phone: '' });
  const shortcut = find(tree, (item) => item.type === 'button' && item.props['aria-label'] === 'Enroll in Gold program');
  assert.ok(shortcut);
  assert.equal(shortcut.props.title, 'Enroll in Gold program');
  assert.notEqual(typeof shortcut.props.children, 'string');
  shortcut.props.onClick();
  assert.equal(h.states.get(1), true);
});

test('calendar enrollment requests an automatically assigned card without scanning', async () => {
  let request;
  let enrolled;
  const h = harness('EnrollGold.tsx', {
    states: { 0: false, 1: true, 11: { durationMonths: 6, monthlyFee: 99 } },
    fetch: async (url, options) => {
      request = { url, body: JSON.parse(options.body) };
      return { ok: true, json: async () => ({ emailSent: true }) };
    },
  });
  const props = { name: 'Member', email: 'member@example.com', phone: '123', onEnrolled: (data) => { enrolled = data; } };
  const tree = h.render(props);
  assert.equal(find(tree, (item) => typeof item.type === 'function' && item.props.onSelect), undefined);
  const form = find(tree, (item) => item.type === 'form');
  await form.props.onSubmit({ preventDefault() {} });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(request.url, '/api/booking?view=loyalty-member');
  assert.equal(request.body.autoAssignGoldCard, true);
  assert.equal(request.body.goldCardToken, undefined);
  assert.equal(request.body.email, 'member@example.com');
  assert.equal(request.body.paidFrom, undefined);
  assert.equal(request.body.paidThrough, undefined);
  assert.equal(enrolled.emailSent, true);
});

test('calendar enrollment records dates only after payment confirmation using the loaded plan', async () => {
  let request;
  const h = harness('EnrollGold.tsx', {
    states: { 0: false, 1: true, 2: '2026-12-21', 10: true, 11: { durationMonths: 6, monthlyFee: 99 } },
    fetch: async (_url, options) => {
      request = JSON.parse(options.body);
      return { ok: true, json: async () => ({ emailSent: true }) };
    },
  });
  const tree = h.render({ name: 'Member', email: 'member@example.com', phone: '' });
  await find(tree, (item) => item.type === 'form').props.onSubmit({ preventDefault() {} });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(request.paidFrom, '2026-12-21');
  assert.equal(request.paidThrough, '2027-06-20');
});

test('calendar enrollment loads the configured plan and reports loading failures', async () => {
  for (const fail of [false, true]) {
    const h = harness('EnrollGold.tsx', {
      states: { 1: true },
      fetch: async () => ({ ok: !fail, json: async () => ({ enabled: true, membershipPlans: { gold: { durationMonths: 6, monthlyFee: 99 } } }) }),
    });
    const props = { standalone: true };
    h.render(props);
    h.effects[1]();
    await new Promise((resolve) => setImmediate(resolve));
    const tree = h.render(props);
    assert.equal(h.states.get(11)?.durationMonths, fail ? undefined : 6);
    assert.equal(Boolean(find(tree, (item) => item.props?.role === 'alert')), fail);
  }
});

test('scanned-card enrollment includes a configured date range only for confirmed payment', async () => {
  const source = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  const start = source.indexOf('  const onboardMember = async (event) => {');
  const end = source.indexOf('  const bookAgain = async () => {', start);
  assert.ok(start > 0 && end > start);
  for (const confirmed of [false, true]) {
    let body;
    const ignore = () => {};
    const submit = vm.runInNewContext(`${source.slice(start, end)}\nonboardMember`, {
      form: { name: 'Member', email: 'member@example.com', phone: '', paidFrom: '2026-12-21' },
      goldPaymentConfirmed: confirmed, cardData: { goldPlan: { durationMonths: 6 }, card: { cardId: 'MTT-1' } },
      token, membershipDateAfterMonths, setIsSaving: ignore, setError: ignore, setNotice: ignore, setCardData: ignore,
      loadCard: async () => ({}),
      fetch: async (_url, options) => {
        body = JSON.parse(options.body);
        return { ok: true, json: async () => ({ emailSent: true, member: { name: 'Member' } }) };
      },
    });
    await submit({ preventDefault() {} });
    assert.equal(body.goldCardToken, token);
    assert.equal(body.paidFrom, confirmed ? '2026-12-21' : undefined);
    assert.equal(body.paidThrough, confirmed ? '2027-06-20' : undefined);
  }
});

test('automatic assignment skips unavailable cards and retries a concurrent claim', async () => {
  const api = readFileSync(new URL('../api/booking.js', import.meta.url), 'utf8');
  const start = api.indexOf('async function assignAvailableGoldCard(');
  const end = api.indexOf('function createUniqueGoldCard(', start);
  const claimed = [];
  const assign = vm.runInNewContext(`${api.slice(start, end)}\nassignAvailableGoldCard`, {
    claimUnassignedGoldCard: async (value) => { claimed.push(value); return value === 'C'.repeat(43); },
  });
  const rows = [
    ['lost', 'L'.repeat(43), '', '', '', 'lost'],
    ['claimed', 'X'.repeat(43), '', 'yesterday', 'x@example.com', 'active'],
    ['invalid', 'bad', '', '', '', 'unassigned'],
    ['race', 'B'.repeat(43), '', '', '', 'unassigned'],
    ['available', 'C'.repeat(43), '', '', '', 'unassigned'],
  ];
  const result = await assign(rows, 'member@example.com', 'now');
  assert.equal(result.cardId, 'available');
  assert.deepEqual(claimed, ['B'.repeat(43), 'C'.repeat(43)]);
  assert.equal(await assign(rows.slice(0, 3), 'member@example.com', 'now'), null);
});

test('unassigned card claim checks current status atomically', async () => {
  const api = readFileSync(new URL('../api/booking.js', import.meta.url), 'utf8');
  const start = api.indexOf('async function claimUnassignedGoldCard(');
  const end = api.indexOf('async function assignAvailableGoldCard(', start);
  let query;
  const claim = vm.runInNewContext(`${api.slice(start, end)}\nclaimUnassignedGoldCard`, {
    loyaltyTableRef: () => '`cards`',
    getBigQueryClient: () => ({ createQueryJob: async (options) => {
      query = options;
      return [{ getQueryResults: async () => {}, getMetadata: async () => [{ statistics: { query: { numDmlAffectedRows: '0' } } }] }];
    } }),
  });
  assert.equal(await claim(token, 'member@example.com', 'now'), false);
  assert.match(query.query, /claimed_at = '' AND member_email = ''/);
  assert.match(query.query, /status = 'unassigned' OR status = ''/);
  assert.equal(query.params.token, token);
});

test('automatic Gold assignment requires an authorized staff session', () => {
  const api = readFileSync(new URL('../api/booking.js', import.meta.url), 'utf8');
  const start = api.indexOf("    if (view === 'loyalty-member' && req.method === 'POST') {");
  const end = api.indexOf("    if (\n      view === 'dashboard-users'", start);
  const gate = api.slice(start, end);
  for (const [role, membershipType, expected] of [
    [null, 'gold', 401], ['therapist', 'gold', 403], ['branch_manager', 'gold', 200],
    ['branch_receptionist', 'gold', 200], ['branch_manager', 'platinum', 403], ['owner', 'gold', 200],
  ]) {
    const run = vm.runInNewContext(`(() => { ${gate} return 200; })`, {
      view: 'loyalty-member', req: { method: 'POST', body: { membershipType, autoAssignGoldCard: true } },
      dashboardSession: role ? { role } : null,
      res: { setHeader() {}, status(code) { return { json() { return code; } }; } },
    });
    assert.equal(run(), expected);
  }
});

test('automatic enrollment uses an available card, reuses an existing card, or creates one', async () => {
  const api = readFileSync(new URL('../api/booking.js', import.meta.url), 'utf8');
  const start = api.indexOf('      let assignedGoldCard = null;');
  const end = api.indexOf("      if (membershipType === 'platinum' && isPrimaryOwner)", start);
  for (const scenario of ['available', 'existing', 'empty']) {
    const calls = [];
    const rows = scenario === 'existing' ? [['existing', token, '', 'now', 'member@example.com', 'active']] : [];
    const assign = vm.runInNewContext(`(async () => { ${api.slice(start, end)} return assignedGoldCard; })`, {
      membershipType: 'gold', goldCardToken: '', autoAssignGoldCard: true,
      goldCardRows: [['header'], ...rows], email: 'member@example.com', now: 'now', member: {}, req: {},
      memberId: 'member@example.com',
      normalizeLoyaltyEmail: (value) => value || '',
      assignAvailableGoldCard: async () => { calls.push('claim'); return scenario === 'available' ? { cardId: 'available', token } : null; },
      createUniqueGoldCard: () => { calls.push('generate'); return { cardId: 'new', token }; },
      bqLoyaltyValuesAppend: async () => { calls.push('append'); },
      getGoldCardUrl: (_req, value) => `https://example.com/card/${value}`,
    });
    const result = await assign();
    assert.equal(result.cardId, { available: 'available', existing: 'existing', empty: 'new' }[scenario]);
    assert.deepEqual(calls, { available: ['claim'], existing: [], empty: ['claim', 'generate', 'append'] }[scenario]);
  }
});

test('digital card QR decodes to its own card URL', () => {
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  const qr = app.match(/<QRCodeSVG value=\{`[^`]+`\} size=\{192\} marginSize=\{4\} title="Gold card QR code" \/>/);
  assert.ok(qr);
  const source = `export default function CardQr({ token }) { return (${qr[0]}); }`;
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(compiled, {
    exports: module.exports, require, QRCodeSVG: require('qrcode.react').QRCodeSVG,
    window: { location: { origin: 'https://example.com' } }, encodeURIComponent,
  });
  const html = renderToStaticMarkup(React.createElement(module.exports.default, { token }));
  const size = Number(html.match(/viewBox="0 0 (\d+) \d+"/)[1]);
  const path = html.match(/fill="#000000" d="([^"]+)"/)[1];
  const scale = 5;
  const width = size * scale;
  const pixels = new Uint8ClampedArray(width * width * 4).fill(255);
  for (const match of path.matchAll(/M(\d+)[ ,](\d+)\s*h(\d+)v1H\d+z/g)) {
    const [, x, y, length] = match.map(Number);
    for (let py = y * scale; py < (y + 1) * scale; py += 1) {
      for (let px = x * scale; px < (x + length) * scale; px += 1) {
        const index = (py * width + px) * 4;
        pixels[index] = pixels[index + 1] = pixels[index + 2] = 0;
      }
    }
  }
  assert.equal(jsQR(pixels, width, width)?.data, `https://example.com/card/${token}`);
});

test('card lookup accepts only an unassigned card for signed-in staff', async () => {
  for (const [access, status, expected] of [['staff', 'unassigned', true], ['public', 'unassigned', false], ['staff', 'active', false]]) {
    let selected;
    const h = harness('GoldCardScanner.tsx', {
      states: { 0: false, 2: cardUrl },
      fetch: async (url) => {
        assert.match(url, /view=loyalty-card/);
        return { ok: true, json: async () => ({ access, card: { status, cardId: 'MTT-123' } }) };
      },
    });
    const props = { onSelect: (card) => { selected = card; }, onCancel() {} };
    const tree = h.render(props);
    await button(tree, 'Use card link').props.onClick();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(Boolean(selected), expected);
    if (expected) assert.equal(selected.token, token);
    else assert.ok(h.states.get(5));
  }
});

test('appointment scanning accepts active cards only for signed-in staff', async () => {
  for (const [access, status, expected] of [['staff', 'active', true], ['public', 'active', false], ['staff', 'lost', false], ['staff', 'unassigned', false]]) {
    let selected;
    const h = harness('GoldCardScanner.tsx', {
      states: { 0: false, 2: cardUrl },
      fetch: async () => ({ ok: true, json: async () => ({ access, card: { status, cardId: 'MTT-123' } }) }),
    });
    const tree = h.render({ purpose: 'appointment', onSelect: (card) => { selected = card; }, onCancel() {} });
    await button(tree, 'Use card link').props.onClick();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(Boolean(selected), expected, `${access} ${status}`);
  }
});

test('appointment scan checks in without using Hot Stone until the customer confirms', async () => {
  const actions = [];
  let confirmed = false;
  let updated;
  const details = {
    member: { name: 'Member', email: 'member@example.com', paidFrom: '2026-01-01', paidThrough: '2026-12-31', active: true },
    points: 100, hotStone: { used: 0, allowance: 1, alreadyRedeemed: false },
    booking: { id: 'MTT-1', checkedInAt: '', paidAmount: 0, total: 100 },
    visits: [], history: [],
  };
  const h = harness('GoldAppointment.tsx', {
    states: { 6: 'gold' },
    window: { location: { origin: 'https://mythaithaibook.vercel.app' }, confirm: () => confirmed },
    fetch: async (_url, options) => {
      const body = JSON.parse(options.body);
      actions.push(body.action);
      assert.equal(body.bookingId, 'MTT-1');
      assert.equal(body.token, token);
      if (body.action === 'scan') details.booking.checkedInAt = '2026-12-20T12:00:00Z';
      if (body.action === 'redeem') details.hotStone = { used: 1, allowance: 1, alreadyRedeemed: true };
      return { ok: true, json: async () => structuredClone(details) };
    },
  });
  const props = { bookingId: 'MTT-1', onChanged: async (booking) => { updated = booking; } };
  button(h.render(props), 'Scan Gold card').props.onClick();
  const scanner = find(h.render(props), (item) => typeof item.type === 'function' && item.props.purpose === 'appointment');
  scanner.props.onSelect({ cardId: 'MTT-123', token });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(actions, ['inspect', 'scan', 'inspect']);
  assert.ok(updated.checkedInAt);
  button(h.render(props), 'Confirm free Hot Stone with customer').props.onClick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(actions, ['inspect', 'scan', 'inspect']);
  confirmed = true;
  button(h.render(props), 'Confirm free Hot Stone with customer').props.onClick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(actions, ['inspect', 'scan', 'inspect', 'redeem', 'inspect']);
  assert.equal(h.states.get(2).hotStone.used, 1);
});

test('appointment check-in is shown only after the current customer is identified as a Gold member', async () => {
  for (const isGoldMember of [true, false]) {
    let request;
    const h = harness('GoldAppointment.tsx', {
      fetch: async (_url, options) => {
        request = JSON.parse(options.body);
        return { ok: true, json: async () => ({ isGoldMember }) };
      },
    });
    const props = { bookingId: 'MTT-1', onChanged: async () => {} };
    assert.equal(h.render(props), null);
    h.effects[1]();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(request, { bookingId: 'MTT-1', action: 'status' });
    const tree = h.render(props);
    assert.equal(Boolean(button(tree, 'Scan Gold card')), isGoldMember);
    if (isGoldMember) assert.equal((renderToStaticMarkup(tree).match(/Gold card check-in/g) || []).length, 1);
    if (!isGoldMember) assert.equal(tree, null);
  }
});

test('a late membership lookup cannot update a closed appointment', async () => {
  let resolve;
  const h = harness('GoldAppointment.tsx', {
    fetch: () => new Promise((done) => { resolve = done; }),
  });
  const props = { bookingId: 'MTT-1', onChanged: async () => {} };
  h.render(props);
  const cleanup = h.effects[1]();
  cleanup();
  resolve({ ok: true, json: async () => ({ isGoldMember: true }) });
  await new Promise((done) => setImmediate(done));
  assert.equal(h.render(props), null);
});

test('membership lookup failures show a retry instead of a Gold scanner', async () => {
  const h = harness('GoldAppointment.tsx', {
    fetch: async () => ({ ok: false, json: async () => ({ message: 'Unavailable' }) }),
  });
  const props = { bookingId: 'MTT-1', onChanged: async () => {} };
  h.render(props);
  h.effects[1]();
  await new Promise((resolve) => setImmediate(resolve));
  const tree = h.render(props);
  assert.ok(find(tree, (item) => item.props?.role === 'alert'));
  assert.equal(button(tree, 'Scan Gold card'), undefined);
  button(tree, 'Retry').props.onClick();
  assert.equal(h.states.get(7), 1);
});

test('camera scan stops camera tracks after a card is found or the scanner is closed', async () => {
  let stopped = 0;
  let selected;
  const stream = { getTracks: () => [{ stop: () => { stopped += 1; } }] };
  const video = { srcObject: null, play: async () => {}, readyState: 2, videoWidth: 640, videoHeight: 480 };
  const canvas = { width: 0, height: 0, getContext: () => ({ drawImage() {}, getImageData: () => ({ data: new Uint8ClampedArray(4), width: 1, height: 1 }) }) };
  const h = harness('GoldCardScanner.tsx', {
    navigator: { mediaDevices: { getUserMedia: async () => stream } },
    document: { createElement: () => canvas },
    decode: () => ({ data: cardUrl }),
    fetch: async () => ({ ok: true, json: async () => ({ access: 'staff', card: { status: 'unassigned', cardId: 'MTT-123' } }) }),
  });
  const tree = h.render({ onSelect: (card) => { selected = card; }, onCancel() {} });
  find(tree, (item) => item.type === 'video').ref.current = video;
  const cleanup = h.effects[1]();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(selected.cardId, 'MTT-123');
  cleanup();
  assert.equal(stopped, 1);
});

test('a late camera permission grant is stopped after closing the scanner', async () => {
  let grant;
  let stopped = 0;
  const h = harness('GoldCardScanner.tsx', {
    navigator: { mediaDevices: { getUserMedia: () => new Promise((resolve) => { grant = resolve; }) } },
  });
  h.render({ onSelect() {}, onCancel() {} });
  const cleanup = h.effects[1]();
  await new Promise((resolve) => setImmediate(resolve));
  cleanup();
  grant({ getTracks: () => [{ stop: () => { stopped += 1; } }] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stopped, 1);
});

test('denied camera access is reported and leaves manual entry available', async () => {
  const h = harness('GoldCardScanner.tsx', {
    navigator: { mediaDevices: { getUserMedia: async () => { throw Object.assign(new Error('Denied'), { name: 'NotAllowedError' }); } } },
  });
  const props = { onSelect() {}, onCancel() {} };
  h.render(props);
  h.effects[1]();
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(h.states.get(5), /Camera permission was denied/);
  assert.ok(find(h.render(props), (item) => item.type === 'input' && item.props.type === 'url'));
});

test('Canva card links return through a separate window before card validation', async () => {
  let tick;
  let selected;
  const popup = {
    closed: false,
    opener: {},
    location: { href: 'about:blank', origin: 'null', pathname: '', replace(url) { this.href = url; } },
    close() { this.closed = true; },
  };
  const h = harness('GoldCardScanner.tsx', {
    states: { 0: false, 2: 'https://www.canvaqr.com/example' },
    window: { location: { origin: 'https://mythaithaibook.vercel.app' }, open: () => popup },
    setInterval: (callback) => { tick = callback; return 1; },
    clearInterval() {},
    fetch: async () => ({ ok: true, json: async () => ({ access: 'staff', card: { status: 'unassigned', cardId: 'MTT-123' } }) }),
  });
  const props = { onSelect: (card) => { selected = card; }, onCancel() {} };
  let tree = h.render(props);
  button(tree, 'Use card link').props.onClick();
  tree = h.render(props);
  button(tree, 'Open Canva card link').props.onClick();
  assert.equal(popup.opener, null);
  assert.equal(popup.location.href, 'https://www.canvaqr.com/example');
  h.render(props);
  const cleanup = h.effects[2]();
  popup.location = { get href() { throw new DOMException('Cross-origin', 'SecurityError'); } };
  tick();
  assert.equal(h.states.get(4), true);
  popup.location = { href: cardUrl, origin: 'https://mythaithaibook.vercel.app', pathname: `/card/${token}` };
  tick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(selected.cardId, 'MTT-123');
  assert.equal(popup.closed, true);
  cleanup();
});
