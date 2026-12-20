import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';
import React from 'react';
import ts from 'typescript';
import {
  defaultTherapistShift,
  defaultTherapistWorkingHours,
  intervalsOverlap,
  isTherapistScheduledAtBranch,
  shiftCoversAppointment,
  validDate,
  validMonth,
} from '../lib/work-schedule.js';

const schedulePath = new URL('../src/WorkSchedule.tsx', import.meta.url).pathname;
const scheduleSource = readFileSync(schedulePath, 'utf8');
const scheduleAst = ts.createSourceFile(schedulePath, scheduleSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const scheduleComponent = scheduleAst.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === 'WorkSchedule');
const scheduleStates = scheduleComponent.body.statements.flatMap((statement) => !ts.isVariableStatement(statement) ? [] : statement.declarationList.declarations.flatMap((declaration) =>
  ts.isCallExpression(declaration.initializer) && declaration.initializer.expression.getText(scheduleAst) === 'useState' ? [declaration.name.elements[0].name.getText(scheduleAst)] : []));

function scheduleHarness(fetch, overrides = {}) {
  let index = 0;
  let effects = [];
  const values = {};
  const require = createRequire(import.meta.url);
  const module = { exports: {} };
  const hooks = { ...React, useState(initial) { const name = scheduleStates[index++]; if (!Object.hasOwn(values, name)) values[name] = typeof initial === 'function' ? initial() : initial; return [values[name], (value) => { values[name] = typeof value === 'function' ? value(values[name]) : value; }]; }, useEffect(effect) { effects.push(effect); }, useMemo(compute) { return compute(); }, useRef(current) { return { current }; } };
  const compiled = ts.transpileModule(scheduleSource, { fileName: schedulePath, compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText;
  vm.runInNewContext(compiled, { exports: module.exports, require(path) {
    if (path === 'react') return hooks;
    if (path === './localization') return { useTranslation: () => ({ translate: (text) => text }) };
    if (path === './ResponsiveTable') return { __esModule: true, default: () => null };
    if (path === '../lib/work-schedule.js') return { defaultTherapistShift, defaultTherapistWorkingHours };
    return require(path);
  }, fetch, URLSearchParams, AbortController, Date, Error });
  const props = { branches: [{ id: 2, name: 'Branch' }], therapists: [{ id: 7, name: 'Tanya', branches: [2], schedule: {} }], initialDate: '2026-11-02', ...overrides };
  return { values, render() { index = 0; effects = []; return module.exports.default(props); }, load() { const effect = effects.find((item) => item.toString().includes('staff-work-schedule')); assert.ok(effect); effect(); } };
}

function find(node, predicate) {
  if (!node || typeof node !== 'object') return undefined;
  if (Array.isArray(node)) return node.map((child) => find(child, predicate)).find(Boolean);
  return predicate(node) ? node : find(node.props?.children, predicate);
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test('weekly branch schedules fall back to a default ten-to-eight shift', () => {
  const therapist = { id: 7, branches: [2], schedule: {} };
  const shift = defaultTherapistShift(therapist, 2, '2026-11-02');
  assert.deepEqual(shift, {
    therapistId: 7, branchId: 2, date: '2026-11-02', isWorking: true,
    startTime: '10:00', endTime: '20:00', showToPublic: true, isOverride: false,
  });
  assert.equal(isTherapistScheduledAtBranch(therapist, 2, '2026-11-02'), true);
  assert.equal(isTherapistScheduledAtBranch(therapist, 3, '2026-11-02'), false);
  assert.equal(defaultTherapistShift(therapist, 2, 'invalid').isWorking, false);
});

test('weekly default hours use each therapist weekday setting and retain legacy defaults', () => {
  const therapist = {
    id: 9,
    branches: [2],
    workingHours: { mon: { startTime: '08:30', endTime: '16:00' } },
  };
  assert.equal(defaultTherapistShift(therapist, 2, '2026-11-02').startTime, '08:30');
  assert.equal(defaultTherapistShift(therapist, 2, '2026-11-02').endTime, '16:00');
  assert.equal(defaultTherapistShift(therapist, 2, '2026-11-03').startTime, '10:00');
  assert.deepEqual(defaultTherapistWorkingHours(therapist, '2026-11-02'), { startTime: '08:30', endTime: '16:00' });
  assert.deepEqual(defaultTherapistWorkingHours(therapist, '2026-11-03'), { startTime: '10:00', endTime: '20:00' });
  assert.equal(defaultTherapistShift({ ...therapist, workingHours: { mon: { startTime: '18:00', endTime: '09:00' } } }, 2, '2026-11-02').endTime, '20:00');
});

test('public visibility defaults to on and can be managed from both schedule screens', () => {
  const todaySchedule = readFileSync(new URL('../src/TodayWorkSchedule.tsx', import.meta.url), 'utf8');
  const monthSchedule = readFileSync(new URL('../src/WorkSchedule.tsx', import.meta.url), 'utf8');
  assert.equal(defaultTherapistShift({ id: 7, branches: [2] }, 2, '2026-11-02').showToPublic, true);
  assert.match(todaySchedule, /checked=\{shift\.showToPublic === true\}/);
  assert.match(todaySchedule, /savePublicVisibility\(therapist, shift, event\.target\.checked\)/);
  assert.match(monthSchedule, /Show this therapist’s name to customers \(with consent\)/);
});

test('monthly schedule cannot save unloaded data and can retry a failed load', async () => {
  const requests = [];
  let fail = true;
  const harness = scheduleHarness(async (url, options) => {
    requests.push({ url, options });
    return fail ? { ok: false, json: async () => ({ message: 'Load failed' }) } : { ok: true, json: async () => ({ overrides: [] }) };
  }, { branches: [{ id: 2, name: 'Branch' }, { id: 3, name: 'Other branch' }], therapists: [{ id: 7, name: 'Tanya', branches: [2, 3], schedule: {} }] });
  let root = harness.render();
  let save = find(root, (node) => node.props?.['aria-label'] === 'Save month');
  assert.equal(save.props.disabled, true);
  await save.props.onClick();
  assert.equal(requests.length, 0);
  harness.load();
  await settle();
  root = harness.render();
  save = find(root, (node) => node.props?.['aria-label'] === 'Save month');
  assert.equal(save.props.disabled, true);
  assert.ok(find(root, (node) => node.props?.role === 'alert'));
  const retry = find(root, (node) => node.type === 'button' && node.props.children === 'Retry');
  assert.ok(retry);
  fail = false;
  retry.props.onClick();
  harness.render();
  harness.load();
  await settle();
  root = harness.render();
  assert.equal(find(root, (node) => node.props?.['aria-label'] === 'Save month').props.disabled, false);
  const branch = find(root, (node) => node.type === 'select' && find(node, (child) => child.type === 'option' && child.props.value === 3));
  branch.props.onChange({ target: { value: '3' } });
  root = harness.render();
  save = find(root, (node) => node.props?.['aria-label'] === 'Save month');
  assert.equal(save.props.disabled, true);
  await save.props.onClick();
  assert.equal(requests.length, 2);
});

test('monthly shift popup validates edits and saves the selected branch and month', async () => {
  const requests = [];
  let finishSave;
  const harness = scheduleHarness(async (url, options) => {
    requests.push({ url, options });
    if (options?.method === 'POST') return new Promise((resolve) => { finishSave = resolve; });
    return { ok: true, json: async () => ({ overrides: [] }) };
  });
  harness.render();
  harness.load();
  await settle();
  let root = harness.render();
  find(root, (node) => node.type === 'button' && node.props?.['aria-label']?.startsWith('Tanya · 2026-11-02')).props.onClick();
  root = harness.render();
  let dialog = find(root, (node) => node.type === 'dialog' && node.props['aria-labelledby'] === 'work-schedule-editor-title');
  assert.ok(dialog);
  find(dialog, (node) => node.type === 'input' && node.props.type === 'time' && node.props.value === '10:00').props.onChange({ target: { value: '22:00' } });
  dialog = find(harness.render(), (node) => node.type === 'dialog');
  find(dialog, (node) => node.type === 'button' && node.props.children === 'Apply').props.onClick();
  dialog = find(harness.render(), (node) => node.type === 'dialog');
  assert.ok(find(dialog, (node) => node.props?.role === 'alert'));
  find(dialog, (node) => node.type === 'input' && node.props.type === 'time' && node.props.value === '22:00').props.onChange({ target: { value: '09:00' } });
  dialog = find(harness.render(), (node) => node.type === 'dialog');
  find(dialog, (node) => node.type === 'button' && node.props.children === 'Apply').props.onClick();
  root = harness.render();
  assert.equal(find(root, (node) => node.type === 'dialog'), undefined);
  assert.equal(harness.values.error, '');
  const save = find(root, (node) => node.props?.['aria-label'] === 'Save month');
  const pending = save.props.onClick();
  root = harness.render();
  assert.equal(find(root, (node) => node.type === 'input' && node.props.type === 'month').props.disabled, true);
  assert.equal(find(root, (node) => node.type === 'select').props.disabled, true);
  const payload = JSON.parse(requests.at(-1).options.body);
  assert.equal(payload.month, '2026-11');
  assert.equal(payload.branchId, 2);
  assert.equal(payload.overrides[0].startTime, '09:00');
  assert.equal(payload.overrides[0].date, '2026-11-02');
  finishSave({ ok: true, json: async () => ({ overrides: payload.overrides }) });
  await pending;
  assert.equal(harness.values.notice, 'Monthly work schedule saved.');
});

test('filtering one staff member preserves other staff overrides when saving', async () => {
  const savedShift = { therapistId: 8, branchId: 2, date: '2026-11-02', isWorking: true, startTime: '11:00', endTime: '18:00', showToPublic: true, isOverride: true };
  let payload;
  const harness = scheduleHarness(async (url, options) => {
    if (options?.method === 'POST') { payload = JSON.parse(options.body); return { ok: true, json: async () => ({ overrides: payload.overrides }) }; }
    return { ok: true, json: async () => ({ overrides: [savedShift] }) };
  }, { therapists: [{ id: 7, name: 'Tanya', branches: [2], schedule: {} }, { id: 8, name: 'Alex', branches: [2], schedule: {} }] });
  harness.render();
  harness.load();
  await settle();
  let root = harness.render();
  assert.ok(find(root, (node) => node.type === 'button' && node.props?.['aria-label']?.startsWith('Alex · 2026-11-02')));
  const filter = find(root, (node) => node.type === 'select' && find(node, (child) => child.type === 'option' && child.props.children === 'All staff'));
  filter.props.onChange({ target: { value: '7' } });
  root = harness.render();
  assert.ok(find(root, (node) => node.type === 'button' && node.props?.['aria-label']?.startsWith('Tanya · 2026-11-02')));
  assert.equal(find(root, (node) => node.type === 'button' && node.props?.['aria-label']?.startsWith('Alex · 2026-11-02')), undefined);
  await find(root, (node) => node.props?.['aria-label'] === 'Save month').props.onClick();
  assert.equal(payload.overrides.length, 1);
  assert.equal(payload.overrides[0].therapistId, 8);
  assert.equal(payload.overrides[0].startTime, '11:00');
});

test('an explicit weekly rotation takes precedence over static branch assignments', () => {
  const therapist = { id: 8, branches: [2], schedule: { mon: 3, tue: null } };
  assert.equal(isTherapistScheduledAtBranch(therapist, 2, '2026-11-02'), false);
  assert.equal(isTherapistScheduledAtBranch(therapist, 3, '2026-11-02'), true);
  assert.equal(isTherapistScheduledAtBranch(therapist, 2, '2026-11-03'), false);
});

test('date-specific shifts enforce working state, exact coverage and valid month/date inputs', () => {
  const shift = { date: '2026-11-02', isWorking: true, startTime: '12:00', endTime: '18:00' };
  assert.equal(shiftCoversAppointment(shift, '2026-11-02', '12:00', 60), true);
  assert.equal(shiftCoversAppointment(shift, '2026-11-02', '17:00', 60), true);
  assert.equal(shiftCoversAppointment(shift, '2026-11-02', '17:15', 60), false);
  assert.equal(shiftCoversAppointment({ ...shift, isWorking: false }, '2026-11-02', '13:00', 60), false);
  assert.equal(validMonth('2026-11'), true);
  assert.equal(validMonth('2026-13'), false);
  assert.equal(validDate('2026-11-30'), true);
  assert.equal(validDate('2026-02-30'), false);
});

test('appointment intervals use half-open overlap boundaries', () => {
  assert.equal(intervalsOverlap(600, 660, 660, 720), false);
  assert.equal(intervalsOverlap(600, 660, 645, 720), true);
});
