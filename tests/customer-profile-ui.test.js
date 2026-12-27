import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';

function harness(file, fetch, confirm = () => true) {
  const source = readFileSync(new URL(`../src/${file}.tsx`, import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const states = [], effects = [], callbacks = [], pending = [], timers = [];
  let stateIndex = 0, effectIndex = 0, callbackIndex = 0;
  const hooks = {
    ...React,
    useState(initial) {
      const index = stateIndex++;
      if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial;
      return [states[index], (value) => { states[index] = typeof value === 'function' ? value(states[index]) : value; }];
    },
    useEffect(callback, deps) {
      const index = effectIndex++;
      if (!effects[index] || deps.some((value, i) => value !== effects[index].deps[i])) pending.push(() => {
        effects[index]?.cleanup?.();
        effects[index] = { deps, cleanup: callback() };
      });
    },
    useCallback(callback, deps) {
      const index = callbackIndex++;
      if (!callbacks[index] || deps.some((value, i) => value !== callbacks[index].deps[i])) callbacks[index] = { callback, deps };
      return callbacks[index].callback;
    },
  };
  const module = { exports: {} };
  vm.runInNewContext(compiled, {
    exports: module.exports, fetch, URLSearchParams, AbortController, Error, Date, Intl, window: { confirm },
    setTimeout(callback) { timers.push(callback); return timers.length; },
    clearTimeout() {},
    require(specifier) {
      if (specifier === 'react') return hooks;
      if (specifier === './localization') return { useTranslation: () => ({ translate: (text, values) => values ? text.replace(/\{(\w+)\}/g, (_, key) => values[key]) : text, locale: 'en-CA', formatTime: (time) => time }) };
      if (specifier === './CustomerVisits') return { __esModule: true, default: () => null };
      if (specifier === './ResponsiveTable') return { __esModule: true, default: ({ children }) => children };
      return createRequire(import.meta.url)(specifier);
    },
  });
  const walk = (node, predicate) => {
    if (!node || typeof node !== 'object') return undefined;
    if (Array.isArray(node)) return node.map((item) => walk(item, predicate)).find(Boolean);
    return predicate(node) ? node : walk(node.props?.children, predicate);
  };
  return {
    render(props) { stateIndex = effectIndex = callbackIndex = 0; const tree = module.exports.default(props); pending.splice(0).forEach((fn) => fn()); return tree; },
    find(tree, predicate) { return walk(tree, predicate); },
    runTimers() { timers.splice(0).forEach((fn) => fn()); },
  };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));
const ok = (body) => ({ ok: true, json: async () => body });

test('visit history bulk controls require confirmation and report partial failures', async () => {
  const requests = [];
  let confirmed = false;
  const visit = { bookingId: 'VISIT-1', date: '2025-01-01', time: '10:00 AM', serviceName: 'Thai', branchName: 'Central', paid: 0, total: 100 };
  const ui = harness('CustomerVisits', async (url, options) => {
    requests.push({ url, options });
    if (options?.method === 'POST') return ok({ updated: 1, skipped: 2, failures: [{ bookingId: 'VISIT-2', message: 'Changed; retry' }] });
    return ok({ statement: { visits: [visit], totalAmount: 100, totalPaid: 0 }, businessProfile: {} });
  }, () => confirmed);
  const props = { email: 'ann@example.com', phone: '', onPrintReceipt() {} };
  ui.render(props);
  await settle();
  let tree = ui.render(props);
  ui.find(tree, (node) => node.type === 'button' && node.props.children === 'Check in all past visits').props.onClick();
  assert.equal(requests.filter((request) => request.options?.method === 'POST').length, 0);
  confirmed = true;
  ui.find(tree, (node) => node.type === 'button' && node.props.children === 'Mark all past visits paid').props.onClick();
  await settle();
  tree = ui.render(props);
  const posted = requests.find((request) => request.options?.method === 'POST');
  assert.deepEqual(JSON.parse(posted.options.body), { email: props.email, phone: '', action: 'mark-paid', confirmed: true, bookingIds: ['VISIT-1'] });
  assert.ok(ui.find(tree, (node) => node.props?.role === 'status' && node.props.children === 'Updated 1 visit(s); skipped 2.'));
  assert.ok(ui.find(tree, (node) => node.props?.role === 'alert' && node.props.children.includes('VISIT-2: Changed; retry')));
  assert.equal(requests.filter((request) => !request.options?.method).length, 2);
});

test('active memo alerts staff; disabled notes and failed lookups do not show the memo', async () => {
  let result = { active: true, note: 'Free hot stone' };
  const ui = harness('CustomerMemoAlert', async () => result instanceof Error
    ? { ok: false, json: async () => ({ message: result.message }) }
    : ok(result));
  const props = { email: 'ann@example.com', phone: '' };
  ui.render(props);
  await settle();
  const alert = ui.render(props);
  assert.equal(alert.props.role, 'alert');
  assert.equal(ui.find(alert, (node) => node.props?.children === 'Free hot stone').type, 'p');
  assert.equal(ui.find(alert, (node) => node.type === 'button'), undefined, 'quick booking does not offer removal');
  result = { active: false, note: 'Free hot stone' };
  ui.render({ ...props, email: 'other@example.com' });
  await settle();
  assert.equal(ui.render({ ...props, email: 'other@example.com' }), null);
  result = new Error('Storage unavailable');
  ui.render({ ...props, email: 'third@example.com' });
  await settle();
  const failure = ui.render({ ...props, email: 'third@example.com' });
  assert.equal(failure.props.role, 'alert');
  assert.ok(ui.find(failure, (node) => node.type === 'p' && node.props.children.includes('Storage unavailable')));
});

test('appointment memo removal confirms, sends its version, handles conflicts and hides after success', async () => {
  const requests = [];
  let confirmed = false, conflict = true;
  const ui = harness('CustomerMemoAlert', async (url, options) => {
    requests.push({ url, options });
    if (options?.method === 'POST') return conflict
      ? { ok: false, json: async () => ({ message: 'The customer memo changed. Reload the profile before saving.' }) }
      : ok({ note: 'Act on this', active: false, version: 'v2' });
    return ok({ active: true, note: 'Act on this', version: 'v1' });
  }, () => confirmed);
  const props = { email: 'ann@example.com', phone: '', allowClear: true };
  ui.render(props); await settle();
  let tree = ui.render(props);
  await ui.find(tree, (node) => node.type === 'button').props.onClick();
  assert.equal(requests.length, 1);
  confirmed = true;
  await ui.find(ui.render(props), (node) => node.type === 'button').props.onClick();
  assert.deepEqual(JSON.parse(requests[1].options.body), { email: props.email, phone: '', note: 'Act on this', active: false, version: 'v1' });
  tree = ui.render(props);
  assert.ok(ui.find(tree, (node) => node.type === 'p' && node.props.children.includes('The customer memo changed. Reload the profile before saving.')));
  ui.find(tree, (node) => node.type === 'button' && node.props.children === 'Reload memo').props.onClick();
  ui.render(props); await settle();
  conflict = false;
  await ui.find(ui.render(props), (node) => node.type === 'button').props.onClick();
  assert.equal(ui.render(props), null);
});

test('profile search, year breakdown and memo activation save use selected customer and version', async () => {
  const requests = [];
  const visit = { date: '2024-03-05', time: '10:00 AM', serviceName: 'Thai', status: 'Completed' };
  const ui = harness('CustomerProfiles', async (url, options) => {
    requests.push({ url, options });
    if (options?.method === 'POST') return ok({ note: 'Free hot stone', active: true, version: 'v2' });
    if (url.includes('customer-search')) return ok({ customers: [{ name: 'Ann', email: 'ann@example.com', phone: '' }] });
    if (url.includes('customer-statement')) return ok({ engagement: { loyalty: 'gold' } });
    return ok({ note: '', active: false, version: 'v1', memoHistory: [{ note: 'Earlier memo', removed_at: '2026-01-01T10:00:00Z', removed_by: 'staff@example.com' }], visits: [visit], currentYear: 2026 });
  });
  const props = { onPrintReceipt() {} };
  let tree = ui.render(props);
  ui.find(tree, (node) => node.type === 'input').props.onChange({ target: { value: 'Ann' } });
  ui.render(props); ui.runTimers(); await settle();
  tree = ui.render(props);
  ui.find(tree, (node) => node.type === 'button').props.onClick();
  ui.render(props); await settle();
  tree = ui.render(props);
  assert.ok(ui.find(tree, (node) => node.type === 'td' && node.props.children === 1), 'March visit appears in the year table');
  assert.ok(ui.find(tree, (node) => node.type === 'strong' && node.props.children === 'gold'));
  assert.ok(ui.find(tree, (node) => node.type === 'p' && node.props.children === 'Earlier memo'));
  ui.find(tree, (node) => node.type === 'textarea').props.onChange({ target: { value: 'Free hot stone' } });
  ui.find(ui.render(props), (node) => node.type === 'input' && node.props.type === 'checkbox').props.onChange({ target: { checked: true } });
  await ui.find(ui.render(props), (node) => node.type === 'form').props.onSubmit({ preventDefault() {} });
  const posted = JSON.parse(requests.find((request) => request.options?.method === 'POST').options.body);
  assert.deepEqual(posted, { email: 'ann@example.com', phone: '', note: 'Free hot stone', active: true, version: 'v1' });
});

test('profile search displays individuals and each past pairing without implying separate contact histories', async () => {
  const requests = [];
  const customers = [
    { name: 'Yullia', email: 'shared@example.com', phone: '4375550101', kind: 'individual', inferred: true },
    { name: 'Yullia & Seshii', email: 'shared@example.com', phone: '4375550101', kind: 'together', inferred: false },
    { name: 'Yullia & Alex', email: 'shared@example.com', phone: '4375550101', kind: 'together', inferred: false },
  ];
  const ui = harness('CustomerProfiles', async (url) => {
    requests.push(url);
    if (url.includes('customer-search')) return ok({ customers });
    if (url.includes('customer-statement')) return ok({ engagement: { loyalty: 'gold' } });
    return ok({ note: '', active: false, version: 'v1', memoHistory: [], visits: [], currentYear: 2026 });
  });
  const props = { onPrintReceipt() {} };
  let tree = ui.render(props);
  ui.find(tree, (node) => node.type === 'input').props.onChange({ target: { value: 'Yullia' } });
  ui.render(props); ui.runTimers(); await settle();
  tree = ui.render(props);
  const search = new URL(requests[0], 'https://test.example');
  assert.equal(search.searchParams.get('includeNameVariants'), 'true');
  const html = renderToStaticMarkup(tree);
  assert.match(html, /lucide-user-round/);
  assert.match(html, /lucide-users-round/);
  assert.match(html, /Individual/);
  assert.match(html, /Name from a shared booking/);
  assert.equal((html.match(/Previously booked together/g) || []).length, 2);
  assert.match(html, /Yullia &amp; Seshii/);
  assert.match(html, /Yullia &amp; Alex/);

  ui.find(tree, (node) => node.type === 'button' && node.key?.endsWith('|Yullia & Alex')).props.onClick();
  ui.render(props); await settle();
  tree = ui.render(props);
  assert.ok(ui.find(tree, (node) => node.type === 'h3' && node.props.children === 'Yullia & Alex'));
  assert.match(renderToStaticMarkup(tree), /may include other people sharing them/);
  const profileRequest = new URL(requests.find((url) => url.includes('customer-profile')), 'https://test.example');
  assert.equal(profileRequest.searchParams.get('email'), 'shared@example.com');
  assert.equal(profileRequest.searchParams.get('phone'), '4375550101');
});
