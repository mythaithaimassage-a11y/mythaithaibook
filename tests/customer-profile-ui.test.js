import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';
import React from 'react';
import ts from 'typescript';

function harness(file, fetch) {
  const source = readFileSync(new URL(`../src/${file}.tsx`, import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const states = [], effects = [], pending = [], timers = [];
  let stateIndex = 0, effectIndex = 0;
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
  };
  const module = { exports: {} };
  vm.runInNewContext(compiled, {
    exports: module.exports, fetch, URLSearchParams, AbortController, Error, Date, Intl,
    setTimeout(callback) { timers.push(callback); return timers.length; },
    clearTimeout() {},
    require(specifier) {
      if (specifier === 'react') return hooks;
      if (specifier === './localization') return { useTranslation: () => ({ translate: (text) => text, locale: 'en-CA' }) };
      if (specifier === './CustomerVisits') return { __esModule: true, default: () => null };
      return createRequire(import.meta.url)(specifier);
    },
  });
  const walk = (node, predicate) => {
    if (!node || typeof node !== 'object') return undefined;
    if (Array.isArray(node)) return node.map((item) => walk(item, predicate)).find(Boolean);
    return predicate(node) ? node : walk(node.props?.children, predicate);
  };
  return {
    render(props) { stateIndex = effectIndex = 0; const tree = module.exports.default(props); pending.splice(0).forEach((fn) => fn()); return tree; },
    find(tree, predicate) { return walk(tree, predicate); },
    runTimers() { timers.splice(0).forEach((fn) => fn()); },
  };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));
const ok = (body) => ({ ok: true, json: async () => body });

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
  result = { active: false, note: 'Free hot stone' };
  ui.render({ ...props, email: 'other@example.com' });
  await settle();
  assert.equal(ui.render({ ...props, email: 'other@example.com' }), null);
  result = new Error('Storage unavailable');
  ui.render({ ...props, email: 'third@example.com' });
  await settle();
  const failure = ui.render({ ...props, email: 'third@example.com' });
  assert.equal(failure.props.role, 'alert');
  assert.ok(failure.props.children.includes('Storage unavailable'));
});

test('profile search, year breakdown and memo activation save use selected customer and version', async () => {
  const requests = [];
  const visit = { date: '2024-03-05', time: '10:00 AM', serviceName: 'Thai', status: 'Completed' };
  const ui = harness('CustomerProfiles', async (url, options) => {
    requests.push({ url, options });
    if (options?.method === 'POST') return ok({ note: 'Free hot stone', active: true, version: 'v2' });
    if (url.includes('customer-search')) return ok({ customers: [{ name: 'Ann', email: 'ann@example.com', phone: '' }] });
    if (url.includes('customer-statement')) return ok({ engagement: { loyalty: 'gold' } });
    return ok({ note: '', active: false, version: 'v1', visits: [visit], currentYear: 2026 });
  });
  const props = { onPrintReceipt() {} };
  let tree = ui.render(props);
  ui.find(tree, (node) => node.type === 'input').props.onChange({ target: { value: 'Ann' } });
  ui.render(props); ui.runTimers(); await settle();
  tree = ui.render(props);
  ui.find(tree, (node) => node.type === 'button' && node.props.children?.[0]?.props?.children === 'Ann').props.onClick();
  ui.render(props); await settle();
  tree = ui.render(props);
  assert.ok(ui.find(tree, (node) => node.type === 'td' && node.props.children === 1), 'March visit appears in the year table');
  assert.ok(ui.find(tree, (node) => node.type === 'strong' && node.props.children === 'gold'));
  ui.find(tree, (node) => node.type === 'textarea').props.onChange({ target: { value: 'Free hot stone' } });
  ui.find(ui.render(props), (node) => node.type === 'input' && node.props.type === 'checkbox').props.onChange({ target: { checked: true } });
  await ui.find(ui.render(props), (node) => node.type === 'form').props.onSubmit({ preventDefault() {} });
  const posted = JSON.parse(requests.find((request) => request.options?.method === 'POST').options.body);
  assert.deepEqual(posted, { email: 'ann@example.com', phone: '', note: 'Free hot stone', active: true, version: 'v1' });
});
