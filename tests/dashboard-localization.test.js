import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import React from 'react';
import ReactDOM from 'react-dom';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import vm from 'node:vm';
import postcss from 'postcss';
import { createTsLoader } from './helpers/load-ts-module.js';
import { membershipDateAfterMonths } from '../lib/membership-dates.js';

const appPath = new URL('../src/App.tsx', import.meta.url).pathname;
const localizationPath = new URL('../src/localization.tsx', import.meta.url).pathname;
const source = readFileSync(appPath, 'utf8');
const ast = ts.createSourceFile(appPath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const portal = ast.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === 'AdminPortal');
function stateNames(component) {
  return component.body.statements.flatMap((statement) => {
  if (!ts.isVariableStatement(statement)) return [];
  return statement.declarationList.declarations.flatMap((declaration) =>
    ts.isCallExpression(declaration.initializer) && declaration.initializer.expression.getText(ast) === 'useState'
      ? [declaration.name.elements[0].name.text] : []);
  });
}
const states = stateNames(portal);
let activeStates = states;
let fixtures = {};
let stateIndex = 0;
const load = createTsLoader({
  react: {
    ...React,
    useState(initial) {
      const name = activeStates[stateIndex++];
      return React.useState(Object.prototype.hasOwnProperty.call(fixtures, name) ? fixtures[name] : initial);
    },
  },
  'react-dom': {
    ...ReactDOM,
    createPortal: (node) => node,
  },
  './useTherapistAvailability': {
    __esModule: true,
    default: () => ({ therapistIds: new Set(['1', '2', '3', '4', '5']), loading: false, error: '' }),
  },
});
const { AdminPortal, AdminGate, BodyAreaMap } = load(appPath, '\nexport { AdminPortal, AdminGate, BodyAreaMap };\n');
const { LanguageProvider, translateText, localizeTimeLabel, message, createTranslator } = load(localizationPath);
const booking = {
  id: 'MTT-THAI-1', customerName: 'English Customer', phone: '437-555-0101', email: 'client@example.com',
  branchName: 'Central Branch', therapistName: 'Tanya', serviceName: 'Thai Traditional Massage (60 min)',
  date: '2026-10-10', time: '11:00 AM - 12:00 PM', durationMinutes: 60,
  total: 107.35, paidAmount: 107.35, bookingNote: 'Keep this staff note in English',
};
const props = {
  branches: [{ id: 1, name: 'Central Branch', address: 'Toronto', active: true }],
  services: [{ id: 1, name: booking.serviceName, category: 'Thai Traditional', duration: 60, price: 95, taxRate: .13 }],
  therapists: [{ id: 1, name: 'Tanya', branches: [1], schedule: {}, active: true }],
  bookings: [booking], selectedBranchId: 'all', dashboardUser: { role: 'owner', branchIds: [] },
  onBranchesChange() {}, onServicesChange() {}, onTherapistsChange() {}, setBookings() {},
  setSelectedBranchId() {}, setLang() {},
};
function render(tab, language = 'th', overrides = {}, propOverrides = {}) {
  fixtures = { activeTab: tab, hasLoadedBusinessProfile: true, ...overrides };
  activeStates = states;
  stateIndex = 0;
  return renderToStaticMarkup(React.createElement(LanguageProvider, { language },
    React.createElement(AdminPortal, { ...props, lang: language, ...propOverrides })));
}

test('calendar Gold enrollment has an accessible icon on mobile and a desktop label', () => {
  const html = render('calendar', 'en', { compactCalendar: true });
  const button = html.match(/<button[^>]*aria-label="Enroll in Gold program"[\s\S]*?<\/button>/)?.[0];
  assert.ok(button);
  assert.match(button, /<svg[^>]*class="[^"]*shrink-0[^"]*"[^>]*aria-hidden="true"/);
  assert.match(button, /<span class="hidden lg:inline">Enroll Gold<\/span>/);
});

test('owner navigation retains each section once and identifies the current page', () => {
  const html = render('schedule', 'en', { mobileNavOpen: true });
  const shortcuts = html.match(/<nav aria-label="(?:Owner|Staff) dashboard shortcuts"[\s\S]*?<\/nav>/)?.[0];
  assert.ok(shortcuts);
  assert.match(shortcuts, /Home/);
  assert.match(shortcuts, /Booking Calendar/);
  assert.doesNotMatch(shortcuts, /Sales &amp; reports/);
  assert.match(shortcuts, /Loyalty program/);
  assert.match(shortcuts, /Schedule &amp; time off/);
  const shortcutLabels = ['Home', 'Booking Calendar', 'Schedule &amp; time off', 'Loyalty program'];
  assert.ok(shortcutLabels.every((label, index) => shortcuts.indexOf(label) >= 0 && (index === 0 || shortcuts.indexOf(shortcutLabels[index - 1]) < shortcuts.indexOf(label))));
  assert.match(shortcuts, /aria-expanded="true" aria-controls="mobile-dashboard-menu"/);
  const menu = html.match(/<nav id="mobile-dashboard-menu"[\s\S]*?<\/nav>/)?.[0];
  assert.ok(menu);
  for (const section of ['Workspace', 'Manage', 'Grow']) assert.match(menu, new RegExp(`aria-label="${section}"`));
  assert.equal((menu.match(/<button /g) || []).length, 18);
  assert.equal((menu.match(/aria-current="page"/g) || []).length, 1);
  assert.doesNotMatch(menu, /Events &amp; bookings/);
  assert.doesNotMatch(html, /Events &amp; bookings/);
  assert.match(menu, /Alerts/);
  assert.match(menu, /Sales &amp; reports/);
  assert.match(menu, /Dashboard access/);
  assert.match(menu, /Therapist approvals/);
  for (const subsection of ['Operations', 'Customers', 'Administration']) assert.match(menu, new RegExp(`<summary[^>]*>[\\s\\S]*?${subsection}`));
  assert.doesNotMatch(menu, /Wix contacts import|Wix bookings import/);
  const historyTools = html.match(/<details class="rounded-xl border border-slate-200 text-xs text-slate-500">[\s\S]*?<\/details>/)?.[0];
  assert.match(historyTools, /Wix contacts import/);
  assert.match(historyTools, /Wix bookings import/);
  assert.doesNotMatch(render('schedule', 'en'), /<nav id="mobile-dashboard-menu"/);
  const thai = render('schedule', 'th', { mobileNavOpen: true });
  assert.match(thai, /ทางลัดแผงควบคุมเจ้าของ/);
  assert.match(thai, /เมนูทั้งหมด/);
  assert.match(thai, /งานปฏิบัติการ/);
  assert.match(thai, /ลูกค้า/);
  assert.match(thai, /การดูแลระบบ/);
});

test('owner sidebar groups less-used pages and retains approval badges', () => {
  const html = render('schedule', 'en', { therapistAccounts: [{ id: 'pending', status: 'pending' }] });
  const sidebar = html.match(/<nav aria-label="Owner dashboard navigation"[\s\S]*?<\/nav>/)[0];
  assert.equal((sidebar.match(/<details[^>]*class="group mb-2"/g) || []).length, 2);
  assert.doesNotMatch(sidebar.match(/<details[^>]*class="group mb-2"[^>]*>/g).join(''), /\bopen\b/);
  assert.match(sidebar, /<summary[^>]*>[\s\S]*?Manage/);
  assert.match(sidebar, /<summary[^>]*>[\s\S]*?Operations/);
  assert.match(sidebar, /<summary[^>]*>[\s\S]*?Customers/);
  assert.match(sidebar, /<summary[^>]*>[\s\S]*?Administration/);
  assert.match(sidebar, />1<\/span>/);
  assert.match(sidebar, /<summary[^>]*>[\s\S]*?Grow/);
  assert.match(sidebar, /Booking Calendar/);
  const workspace = sidebar.split('<details')[0];
  const labels = ['Home', 'Booking Calendar', 'Schedule &amp; time off', 'Loyalty program'];
  assert.ok(labels.every((label, index) => workspace.indexOf(label) >= 0 && (index === 0 || workspace.indexOf(labels[index - 1]) < workspace.indexOf(label))));
  assert.doesNotMatch(workspace, /Sales &amp; reports/);
  assert.match(workspace, /lucide-calendar-clock/);
  assert.match(sidebar, /Sales &amp; reports/);
  assert.doesNotMatch(sidebar, /Quick actions/);
  const expanded = render('services', 'en', { sidebarOpenSections: { Manage: true } }).match(/<nav aria-label="Owner dashboard navigation"[\s\S]*?<\/nav>/)[0];
  assert.match(expanded, /<details open=""[\s\S]*?Service catalogue/);
  assert.match(expanded, /<details open=""[\s\S]*?Operations/);
  assert.match(expanded, /aria-current="page"/);
  const staff = render('schedule', 'en', {}, { dashboardUser: { role: 'branch_manager', branchIds: ['1'] } }).match(/<nav aria-label="Owner dashboard navigation"[\s\S]*?<\/nav>/)[0];
  assert.doesNotMatch(staff, /<details/);
  assert.doesNotMatch(staff, /Service catalogue|Therapist approvals/);
});

test('owner sidebar groups toggle and open for the current page', () => {
  let index = 0;
  let effects = [];
  const values = { activeTab: 'schedule', hasLoadedBusinessProfile: true };
  const interactionLoad = createTsLoader({
    react: { ...React, useState(initial) { const name = states[index++]; if (!Object.prototype.hasOwnProperty.call(values, name)) values[name] = typeof initial === 'function' ? initial() : initial; return [values[name], (value) => { values[name] = typeof value === 'function' ? value(values[name]) : value; }]; }, useEffect(effect) { effects.push(effect); }, useMemo(compute) { return compute(); }, useRef(current) { return { current }; } },
    'react-dom': { ...ReactDOM, createPortal: (node) => node },
    './useTherapistAvailability': { __esModule: true, default: () => ({ therapistIds: new Set(), loading: false, error: '' }) },
    './localization': { useTranslation: () => ({ translate: createTranslator('en'), locale: 'en-CA', formatTime: (value) => value }), message, createTranslator },
  });
  const { AdminPortal: InteractivePortal } = interactionLoad(appPath, '\nexport { AdminPortal };\n');
  const walk = (node, predicate) => {
    if (!node || typeof node !== 'object') return undefined;
    if (Array.isArray(node)) return node.map((child) => walk(child, predicate)).find(Boolean);
    return predicate(node) ? node : walk(node.props?.children, predicate);
  };
  const tree = () => { index = 0; effects = []; return InteractivePortal({ ...props, lang: 'en' }); };
  const group = (root, name) => walk(root, (node) => {
    const summary = Array.isArray(node.props?.children) ? node.props.children[0] : node.props?.children;
    return node.type === 'details' && walk(summary, (child) => child.type === 'span' && child.props.children === name);
  });
  let root = tree();
  effects.find((effect) => effect.toString().includes('activeNavigationSection'))();
  assert.equal(group(root, 'Manage').props.open, false);
  assert.equal(group(root, 'Operations').props.open, false);
  group(root, 'Operations').props.onToggle({ currentTarget: { open: true } });
  root = tree();
  assert.equal(group(root, 'Operations').props.open, true);
  group(root, 'Operations').props.onToggle({ currentTarget: { open: false } });
  root = tree();
  assert.equal(group(root, 'Operations').props.open, false);
  group(root, 'Manage').props.onToggle({ currentTarget: { open: true } });
  root = tree();
  assert.equal(group(root, 'Manage').props.open, true);
  group(root, 'Manage').props.onToggle({ currentTarget: { open: false } });
  root = tree();
  assert.equal(group(root, 'Manage').props.open, false);
  values.activeTab = 'marketing';
  tree();
  effects.find((effect) => effect.toString().includes('activeNavigationSection'))();
  assert.equal(values.sidebarOpenSections.Grow, true);
  assert.equal(group(tree(), 'Grow').props.open, true);
  values.activeTab = 'services';
  assert.equal(group(tree(), 'Operations').props.open, true);
});

test('weekly schedules and time off open focused dialogs and cancel without changing staff', () => {
  let index = 0;
  const first = { id: 1, name: 'Tanya', active: true, schedule: { mon: 1 }, workingHours: { mon: { startTime: '10:00', endTime: '20:00' } }, repeat: { mode: 'always' } };
  const second = { id: 2, name: 'Alex', active: true, schedule: {}, branches: [1] };
  const values = { activeTab: 'work-schedule', hasLoadedBusinessProfile: true, therapistForm: [first, second] };
  const interactionLoad = createTsLoader({
    react: { ...React, useState(initial) { const name = states[index++]; if (!Object.prototype.hasOwnProperty.call(values, name)) values[name] = typeof initial === 'function' ? initial() : initial; return [values[name], (value) => { values[name] = typeof value === 'function' ? value(values[name]) : value; }]; }, useEffect() {}, useMemo(compute) { return compute(); }, useRef(current) { return { current }; } },
    'react-dom': { ...ReactDOM, createPortal: (node) => node },
    './useTherapistAvailability': { __esModule: true, default: () => ({ therapistIds: new Set(), loading: false, error: '' }) },
    './localization': { useTranslation: () => ({ translate: createTranslator('en'), locale: 'en-CA', formatTime: (value) => value }), message, createTranslator },
  });
  const { AdminPortal: InteractivePortal } = interactionLoad(appPath, '\nexport { AdminPortal };\n');
  const walk = (node, predicate) => {
    if (!node || typeof node !== 'object') return undefined;
    if (Array.isArray(node)) return node.map((child) => walk(child, predicate)).find(Boolean);
    return predicate(node) ? node : walk(node.props?.children, predicate);
  };
  const tree = () => { index = 0; return InteractivePortal({ ...props, therapists: [first, second], lang: 'en' }); };
  let root = tree();
  assert.ok(walk(root, (node) => node.props?.['aria-label'] === 'Edit weekly schedule for Tanya'));
  assert.ok(walk(root, (node) => node.props?.['aria-label'] === 'Edit weekly schedule for Alex'));
  assert.ok(walk(root, (node) => node.props?.children === 'Default schedule'));
  assert.equal(walk(root, (node) => node.props?.['aria-labelledby'] === 'weekly-schedule-title'), undefined);
  walk(root, (node) => node.props?.['aria-label'] === 'Edit weekly schedule for Tanya').props.onClick();
  root = tree();
  const editor = walk(root, (node) => node.props?.['aria-labelledby'] === 'weekly-schedule-title');
  assert.ok(editor);
  assert.equal(walk(editor, (node) => node.props?.['aria-label'] === 'Alex Mon Branch'), undefined);
  walk(editor, (node) => node.props?.['aria-label'] === 'Tanya Mon Branch').props.onChange({ target: { value: '2' } });
  walk(tree(), (node) => node.props?.['aria-label'] === 'Tanya Mon start time').props.onChange({ target: { value: '08:00' } });
  assert.equal(values.therapistForm[0].schedule.mon, 2);
  assert.equal(values.therapistForm[0].workingHours.mon.startTime, '08:00');
  const openEditor = walk(tree(), (node) => node.props?.['aria-labelledby'] === 'weekly-schedule-title');
  walk(openEditor, (node) => node.type === 'button' && node.props.children === 'Cancel').props.onClick();
  assert.equal(values.weeklyScheduleEditing, null);
  assert.equal(values.therapistForm[0].schedule.mon, 1);
  assert.equal(values.therapistForm[0].workingHours.mon.startTime, '10:00');
  assert.equal(values.therapistForm[1], second);
  walk(tree(), (node) => node.props?.['aria-label'] === 'Edit weekly schedule for Alex').props.onClick();
  const secondEditor = walk(tree(), (node) => node.props?.['aria-labelledby'] === 'weekly-schedule-title');
  walk(secondEditor, (node) => node.props?.['aria-label'] === 'Alex Mon Branch').props.onChange({ target: { value: '1' } });
  let escapePrevented = false;
  walk(tree(), (node) => node.props?.['aria-labelledby'] === 'weekly-schedule-title').props.onCancel({ preventDefault() { escapePrevented = true; } });
  assert.equal(escapePrevented, true);
  assert.equal(values.weeklyScheduleEditing, null);
  assert.equal(values.therapistForm[1].schedule.mon, undefined);
  walk(tree(), (node) => node.props?.['aria-label'] === 'Add block').props.onClick();
  const timeOff = walk(tree(), (node) => node.props?.['aria-labelledby'] === 'unavailability-dialog-title');
  assert.ok(timeOff);
  const scope = walk(timeOff, (node) => node.type === 'select' && node.props.value === 'business');
  scope.props.onChange({ target: { value: 'therapist' } });
  assert.equal(values.unavailabilityForm.scope, 'therapist');
  const changedTimeOff = walk(tree(), (node) => node.props?.['aria-labelledby'] === 'unavailability-dialog-title');
  assert.ok(walk(changedTimeOff, (node) => node.type === 'select' && node.props.required));
  walk(changedTimeOff, (node) => node.type === 'button' && node.props.children === 'Cancel').props.onClick();
  assert.equal(values.unavailabilityDialogOpen, false);
  walk(tree(), (node) => node.props?.['aria-label'] === 'Add block').props.onClick();
  values.isSavingUnavailability = true;
  walk(tree(), (node) => node.props?.['aria-labelledby'] === 'unavailability-dialog-title').props.onCancel({ preventDefault() {} });
  assert.equal(values.unavailabilityDialogOpen, true);
  values.isSavingUnavailability = false;
  walk(tree(), (node) => node.props?.['aria-labelledby'] === 'unavailability-dialog-title').props.onCancel({ preventDefault() {} });
  assert.equal(values.unavailabilityDialogOpen, false);
});

test('weekly save reports success or failure without discarding the roster', async () => {
  const start = source.indexOf('  const saveTherapistForm = async () => {', portal.pos);
  const end = source.indexOf('  const WEEKDAYS =', start);
  assert.ok(start >= 0 && end > start);
  for (const success of [true, false]) {
    let request;
    let saved;
    let error = '';
    const roster = [{ id: 1, name: 'Tanya', rating: 4.9, schedule: { mon: 1 } }, { id: 2, name: 'Alex', rating: 5, schedule: { tue: 1 } }];
    const save = vm.runInNewContext(`${source.slice(start, end)}\nsaveTherapistForm`, {
      therapistForm: roster, setIsSavingTherapists() {}, setTherapistSaveError: (value) => { error = value; }, setTherapistSaveMessage() {}, onTherapistsChange: (value) => { saved = value; },
      fetch: async (url, options) => { request = { url, body: JSON.parse(options.body) }; return { ok: success, json: async () => success ? { therapists: roster } : { message: 'Save failed' } }; },
      Number, Error,
    });
    assert.equal(await save(), success);
    assert.equal(request.url, '/api/booking?view=therapists');
    assert.equal(request.body.therapists.length, 2);
    assert.equal(request.body.therapists[1].schedule.tue, 1);
    assert.equal(error, success ? '' : 'Save failed');
    assert.equal(saved, success ? roster : undefined);
  }
});

test('time-off popup closes only after a successful save', async () => {
  const start = source.indexOf('  const createUnavailabilityBlock = async (event) => {', portal.pos);
  const end = source.indexOf('  const deleteUnavailabilityBlock =', start);
  assert.ok(start >= 0 && end > start);
  for (const success of [true, false]) {
    let open = true;
    let error = '';
    let blocks = [];
    let form = { scope: 'therapist', therapistName: 'Tanya', date: '2026-12-20', startTime: '12:00', endTime: '13:00', reason: 'Break' };
    const submit = vm.runInNewContext(`${source.slice(start, end)}\ncreateUnavailabilityBlock`, {
      unavailabilityForm: form, setIsSavingUnavailability() {}, setUnavailabilitySaveError: (value) => { error = value; },
      setUnavailabilityBlocks: (update) => { blocks = update(blocks); }, setUnavailabilityForm: (update) => { form = update(form); }, setUnavailabilityDialogOpen: (value) => { open = value; },
      fetch: async () => ({ ok: success, json: async () => success ? { block: { id: 'BLOCK-1' } } : { message: 'Save failed' } }), Error,
    });
    await submit({ preventDefault() {} });
    assert.equal(open, !success);
    assert.equal(error, success ? '' : 'Save failed');
    assert.equal(blocks.length, success ? 1 : 0);
    assert.equal(form.reason, success ? '' : 'Break');
  }
});

test('calendar Add menu no longer offers package onboarding', () => {
  for (const role of ['owner', 'branch_manager', 'branch_receptionist']) {
    for (const language of ['en', 'th']) {
      for (const compactCalendar of [false, true]) {
        const html = render('calendar', language, { calendarFullscreen: true, compactCalendar }, {
          dashboardUser: { role, branchIds: ['1'] },
        });
        const label = language === 'en' ? 'Package onboarding' : 'ลงทะเบียนแพ็กเกจ';
        assert.equal(html.includes(label), false);
      }
    }
  }
});

test('calendar menus stay above sticky grid headers and scroll within the fullscreen viewport', () => {
  const css = postcss.parse(readFileSync(new URL('../src/index.css', import.meta.url), 'utf8'));
  const rules = [];
  css.walkRules((rule) => rules.push(rule));
  const heading = rules.find((rule) => rule.selector === '.booking-calendar .calendar-heading' && rule.parent.type === 'root');
  assert.ok(heading);
  const declarations = Object.fromEntries(heading.nodes.map((node) => [node.prop, node.value]));
  assert.equal(declarations.position, 'relative');
  assert.ok(Number(declarations['z-index']) > 20);
  const menu = rules.find((rule) => rule.selector === '.booking-calendar .calendar-actions details > div' && rule.parent.type === 'root');
  assert.ok(menu);
  const menuStyles = Object.fromEntries(menu.nodes.map((node) => [node.prop, node.value]));
  assert.equal(menuStyles['overflow-y'], 'auto');
  assert.match(menuStyles['max-height'], /100dvh/);
  assert.equal(menuStyles['overscroll-behavior'], 'contain');
});

test('branch migration button is shown only until BigQuery becomes the source of truth', () => {
  const owner = { dashboardUser: { role: 'owner', branchIds: [] } };
  const beforeImport = render('branches', 'en', {}, { ...owner, branchConfigSource: 'sheets' });
  assert.match(beforeImport, /One-time import to BigQuery/);
  assert.match(beforeImport, /After import, BigQuery becomes the source of truth/);
  const afterImport = render('branches', 'en', {}, { ...owner, branchConfigSource: 'bigquery' });
  assert.match(afterImport, /BigQuery source of truth/);
  assert.doesNotMatch(afterImport, /One-time import to BigQuery/);
});

test('all staff roles get icon-first mobile shortcuts without gaining unauthorized sections', () => {
  for (const [role, sections] of [['owner', 18], ['branch_manager', 6], ['branch_receptionist', 4]]) {
    const html = render('schedule', 'en', { compactCalendar: true, mobileNavOpen: true }, {
      dashboardUser: { role, branchIds: ['1'] },
    });
    const shortcuts = html.match(/<nav aria-label="(?:Owner|Staff) dashboard shortcuts"[\s\S]*?<\/nav>/)?.[0];
    assert.ok(shortcuts);
    const buttons = shortcuts.match(/<button[\s\S]*?<\/button>/g);
    assert.equal(buttons.length, role === 'branch_receptionist' ? 4 : 5);
    for (const button of buttons) {
      assert.match(button, /aria-label="[^"]+"/);
      assert.match(button, /title="[^"]+"/);
      assert.match(button, /<span class="sr-only">/);
    }
    const menu = html.match(/<nav id="mobile-dashboard-menu"[\s\S]*?<\/nav>/)?.[0];
    assert.equal((menu.match(/<button /g) || []).length, sections);
    if (role !== 'owner') assert.doesNotMatch(menu, /Service catalogue|Patient Summary|Email marketing|Therapist approvals/);
    assert.match(html, /<details><summary class="calendar-context-toggle/);
  }
});

test('all dashboard sections retain a current title and usable mobile navigation', () => {
  for (const tab of [
    'schedule', 'calendar', 'alerts', 'reports', 'services', 'staff', 'branches',
    'work-schedule', 'patient-history', 'wix-contacts', 'wix-bookings',
    'packages', 'therapist-approvals', 'dashboard-users', 'business-profile',
    'loyalty', 'marketing', 'google-ads', 'reviews',
  ]) {
    for (const language of ['en', 'th']) {
      const html = render(tab, language, { compactCalendar: true });
      assert.ok(html.includes(`data-section="${tab}"`), tab);
      assert.match(html, /class="dashboard-page-title /);
      assert.match(html, /class="dashboard-shortcuts /);
      assert.doesNotMatch(html, /id="mobile-dashboard-menu"/);
    }
  }
  const service = render('services', 'en', { compactCalendar: true });
  assert.match(service, /mobile-data-table/);
  for (const label of ['Service Name', 'Duration (min)', 'Price ($)', 'Active']) assert.ok(service.includes(label));
  assert.match(render('patient-history', 'en', { compactCalendar: true }), /Confidential health information/);
});

test('Alerts provides a simple mobile guide and labelled actions in both languages for every staff role', () => {
  const candidate = {
    id: 'ALERT-1', customerName: 'English Customer', email: 'client@example.com', phone: '4375550101',
    branchName: 'Central Branch', serviceName: 'Thai Traditional Massage (60 min)', therapistName: 'Tanya',
    time: '11:00 AM', eligible: true, hasEmail: true, isUpcoming: true, reminderSent: false, confirmedOnTime: false,
  };
  const alertsData = { todayDate: '2026-10-19', candidates: [candidate], stats: { upcoming: 1, confirmed: 0, remindersSent: 0, total: 1 } };
  for (const role of ['owner', 'branch_manager', 'branch_receptionist']) {
    const state = { alertsData, alertsSelected: ['ALERT-1'], alertsFilter: 'upcoming', compactCalendar: true };
    const user = { dashboardUser: { role, branchIds: ['1'] } };
    const english = render('alerts', 'en', state, user);
    assert.match(english, /aria-label="How to send reminders"/);
    assert.match(english, /Choose customers/);
    assert.match(english, /Check your selection/);
    assert.match(english, /1 selected/);
    assert.match(english, /Only checked customers will get a reminder email/);
    assert.match(english, /aria-pressed="true"[^>]*>Upcoming today/);
    assert.match(english, />Email history<\/button>/);
    assert.match(english, />Send reminder<\/span>/);
    assert.match(english, /Send reminders \(1\)/);
    const thai = render('alerts', 'th', state, user);
    assert.match(thai, /เลือกลูกค้า/);
    assert.match(thai, /ตรวจสอบรายชื่อที่เลือก/);
    assert.match(thai, /เลือกแล้ว 1 ราย/);
    assert.match(thai, /ประวัติอีเมล/);
    assert.match(thai, /English Customer/);
    assert.match(thai, /client@example.com/);
    assert.doesNotMatch(thai, /Choose customers|Check your selection|How to send reminders|Only checked customers/);
  }
  const empty = render('alerts', 'en', { alertsData: { ...alertsData, candidates: [] } });
  assert.match(empty, /No appointments scheduled for today/);
});

test('Alerts mobile styling uses scoped touch targets, readable inputs and visible keyboard focus', () => {
  const css = postcss.parse(readFileSync(new URL('../src/index.css', import.meta.url), 'utf8'));
  const rules = [];
  css.walkRules((rule) => rules.push(rule));
  const controls = rules.find((rule) => rule.selector === '.alerts-workspace :is(button, select)');
  assert.ok(controls);
  assert.equal(controls.parent.params, '(max-width: 639px)');
  assert.ok(controls.nodes.some((node) => node.prop === 'min-height' && node.value === '44px'));
  const focus = rules.find((rule) => rule.selector === '.alerts-workspace :is(button, select, input):focus-visible');
  assert.ok(focus.nodes.some((node) => node.prop === 'outline' && node.value === '3px solid #0284c7'));
});

test('marketing offers a one-click audience for all opted-in customers in both languages', () => {
  const english = render('marketing', 'en');
  assert.match(english, /Select all opted-in customers/);
  assert.match(english, /Customers with birthdays in the next 30 days/);
  assert.match(english, /Campaigns default to opted-in subscribers/);
  assert.match(english, /Include customers who have not opted in/);
  assert.match(english, /Unsubscribed customers are always excluded/);
  const englishManual = render('marketing', 'en', { campaignAudienceMode: 'manual' });
  assert.match(englishManual, /Returning \(2\+ past bookings\)/);
  const thai = render('marketing', 'th', { campaignAudienceMode: 'manual' });
  assert.match(thai, /เลือกลูกค้าที่สมัครรับอีเมลทั้งหมด/);
  assert.match(thai, /วันเกิด/);
  assert.match(thai, /กลับมาใช้บริการ \(จองแล้ว 2 ครั้งขึ้นไป\)/);
  assert.doesNotMatch(thai, />Select all opted-in customers</);
  const expanded = render('marketing', 'en', { campaignIncludeNonOptedIn: true, campaignAudience: {
    count: 4, matchedOptedInCount: 1, subscriberCount: 1, includeNonOptedIn: true,
    description: 'Customers', sampleNames: [], resolvedFilters: {}, sendReady: true, copyAssistantReady: true,
  } });
  assert.match(expanded, /4 matched: 1 opted in, 3 not opted in/);
  assert.match(expanded, /Select all eligible customers/);
  assert.doesNotMatch(expanded, /4 matched \/ 1 opted in/);
});

test('marketing exposes loyalty tiers and configurable monthly frequency in both languages', () => {
  const filters = {
    membershipType: 'loyalty', branch: '', service: '', weekday: '', recurring: false, days: '', limit: '',
    birthdayWindow: '', customerType: '', frequencyMin: '2', frequencyMode: 'average',
    frequencyPeriod: 'custom', frequencyStart: '2024-01-15', frequencyEnd: '2024-02-20', allOptedIn: false,
  };
  const state = { campaignAudienceMode: 'manual', campaignManualFilters: filters };
  const english = render('marketing', 'en', state);
  assert.match(english, /All loyalty members/);
  assert.match(english, />Gold<\/option>/);
  assert.match(english, />Platinum<\/option>/);
  assert.match(english, /Minimum in any calendar month/);
  assert.match(english, /Average per calendar month/);
  assert.match(english, /2024-01-15/);
  assert.match(english, /2024-02-20/);
  assert.match(english, /including partial months/);
  const thai = render('marketing', 'th', state);
  assert.match(thai, /สมาชิกสะสมคะแนนทั้งหมด/);
  assert.match(thai, /ค่าเฉลี่ยต่อเดือนปฏิทิน/);
  assert.doesNotMatch(thai, />Average per calendar month</);
});

test('expanded mobile calendar retains one permission-filtered navigation and menu inside its panel', () => {
  for (const [role, sections] of [['owner', 18], ['branch_manager', 6], ['branch_receptionist', 4]]) {
    const html = render('calendar', 'en', { compactCalendar: true, calendarFullscreen: true, mobileNavOpen: true }, {
      dashboardUser: { role, branchIds: ['1'] },
    });
    assert.equal((html.match(/id="mobile-dashboard-menu"/g) || []).length, 1);
    assert.equal((html.match(/aria-label="(?:Owner|Staff) dashboard shortcuts"/g) || []).length, 1);
    const panel = html.slice(html.indexOf('booking-calendar calendar-fullscreen'));
    const menu = panel.match(/<nav id="mobile-dashboard-menu"[\s\S]*?<\/nav>/)?.[0];
    assert.ok(menu);
    assert.equal((menu.match(/<button /g) || []).length, sections);
    assert.match(panel, /aria-label="(?:Owner|Staff) dashboard shortcuts"/);
    assert.match(panel, /aria-label="Previous day"/);
    assert.match(panel, /aria-label="Next day"/);
    if (role !== 'owner') assert.doesNotMatch(menu, /Service catalogue|Patient Summary|Email marketing|Therapist approvals/);
    if (role === 'branch_receptionist') assert.doesNotMatch(menu, /Sales &amp; reports/);
  }
});

test('mobile therapist filter is visible without expanding filters and retains its selection', () => {
  const filter = (html) => html.match(/<label class="text-xs font-semibold text-stone-600">Therapist<select[\s\S]*?<\/select>/g) || [];
  const mobile = render('calendar', 'en', { compactCalendar: true, calendarFiltersOpen: false });
  assert.equal(filter(mobile).length, 1);
  assert.match(filter(mobile)[0], /value="all" selected/);
  assert.match(filter(mobile)[0], /<option value="1">Tanya<\/option>/);
  const selected = render('calendar', 'en', { compactCalendar: true, calendarTherapist: '1' });
  assert.match(filter(selected)[0], /value="1" selected/);
  assert.equal(filter(render('calendar', 'en', { compactCalendar: true, calendarFiltersOpen: true })).length, 1);
  assert.equal(filter(render('calendar', 'en', { compactCalendar: false, calendarFiltersOpen: false })).length, 0);
  assert.equal(filter(render('calendar', 'en', { compactCalendar: false, calendarFiltersOpen: true })).length, 1);
});

test('appointment settings migration button disappears after BigQuery takes over', () => {
  const beforeImport = render('branches', 'en', { appointmentConfigSource: 'sheets' });
  assert.match(beforeImport, /Appointment settings storage/);
  assert.match(beforeImport, /One-time import appointment settings/);
  assert.match(beforeImport, /services, therapists, therapist work schedules, unavailability blocks, and saved therapist identity mappings/);
  const afterImport = render('branches', 'en', { appointmentConfigSource: 'bigquery' });
  assert.match(afterImport, /BigQuery source of truth/);
  assert.doesNotMatch(afterImport, /One-time import appointment settings/);
});

test('business profile configures appointment gaps and the calendar offers therapist columns', () => {
  assert.match(source, /const \[calendarViewMode, setCalendarViewMode\] = useState\('auto'\)/);
  assert.match(source, /Therapist gap after appointments \(minutes\)/);
  assert.match(source, /min=\{field\.min\}[\s\S]*max=\{field\.max\}[\s\S]*step=\{field\.step\}/);
  assert.match(source, /resolvedCalendarViewMode === 'therapists'/);
  assert.match(source, /gridTemplateColumns: `56px repeat\(\$\{calendarColumnTherapists\.length/);
  assert.match(source, /minmax\(128px, 220px\)/);
  assert.match(source, /Next available \(60 min\)/);
  assert.match(source, /available-therapists&\$\{query\}/);
  assert.match(source, /calendarNextAvailability\?\.therapistId === 'any'/);
  assert.match(source, /therapistNames\.join\(', '\)/);
  assert.match(source, /No availability in the next 14 days/);
  assert.match(source, /Time reserved between public bookings only/);
});

test('dashboard calendar uses the working-day roster and displays only business hours for every booking role', () => {
  const date = '2026-10-19';
  const therapists = [
    { id: 1, name: 'Extra shift therapist', active: true, branches: [2], schedule: {} },
    { id: 2, name: 'Off today therapist', active: true, branches: [1], schedule: {} },
  ];
  for (const role of ['owner', 'branch_manager', 'branch_receptionist']) {
    const overrides = {
      calendarDate: date, calendarBranch: '1', compactCalendar: false,
      calendarWorkingTherapists: { date, branch: '1', ids: ['1'] },
    };
    const userProps = { therapists, dashboardUser: { role, branchIds: ['1'] } };
    const columns = render('calendar', 'en', { ...overrides, calendarViewMode: 'therapists' }, userProps);
    assert.match(columns, /aria-controls="therapist-next-availability-1"/);
    assert.doesNotMatch(columns, /aria-controls="therapist-next-availability-2"/);
    assert.match(columns, />10:00 AM<\/div>/);
    assert.match(columns, />7:45 PM<\/div>/);
    assert.doesNotMatch(columns, />12:00 AM<\/div>|>8:00 PM<\/div>|>11:45 PM<\/div>/);
    const daily = render('calendar', 'en', { ...overrides, calendarViewMode: 'daily' }, userProps);
    assert.match(daily, /aria-label="Add appointment at 10:00 AM"/);
    assert.match(daily, /aria-label="Add appointment at 07:00 PM"/);
    assert.doesNotMatch(daily, /aria-label="Add appointment at (06:00 AM|09:00 PM|11:00 PM)"/);
  }
});

test('calendar business hours follow the weekday, branch selection, closed days and quarter-hour boundaries', () => {
  const hours = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']
    .map((day) => [day, { open: '10:15', close: '18:30', closed: day === 'tue' }]));
  const branches = [
    { ...props.branches[0], businessHours: hours },
    { id: 2, name: 'Late branch', active: true, businessHours: {
      ...hours, mon: { open: '12:00', close: '23:45', closed: false },
    } },
  ];
  for (const compactCalendar of [false, true]) {
    for (const calendarViewMode of ['therapists', 'daily']) {
      const state = { calendarDate: '2026-10-19', calendarBranch: '1', compactCalendar, calendarViewMode };
      const selected = render('calendar', 'en', state, { branches });
      if (calendarViewMode === 'therapists') {
        assert.match(selected, />10:15 AM<\/div>/);
        assert.match(selected, />6:15 PM<\/div>/);
        assert.doesNotMatch(selected, />10:00 AM<\/div>|>6:30 PM<\/div>/);
      } else {
        assert.match(selected, /aria-label="Add appointment at 10:15 AM"/);
        assert.doesNotMatch(selected, /aria-label="Add appointment at 10:00 AM"/);
      }
      const closed = render('calendar', 'en', { ...state, calendarDate: '2026-10-20' }, { branches });
      assert.match(closed, />Closed<\/p>/);
      assert.doesNotMatch(closed, /aria-label="Add appointment at|>10:15 AM<\/div>/);
    }
  }
  const all = render('calendar', 'en', {
    calendarDate: '2026-10-19', calendarBranch: 'all', calendarViewMode: 'therapists', compactCalendar: false,
  }, { branches });
  assert.match(all, />10:15 AM<\/div>/);
  assert.match(all, />11:30 PM<\/div>/);
  assert.doesNotMatch(all, />11:45 PM<\/div>/);
});

test('dashboard calendar does not reserve the public booking buffer for staff', () => {
  const date = '2026-10-19';
  const event = {
    id: 'buffer-boundary', therapistName: 'Tanya', localTime: '10:00',
    start: `${date}T10:00:00-04:00`, end: `${date}T11:00:00-04:00`, summary: 'Existing appointment',
  };
  const english = render('calendar', 'en', {
    calendarDate: date, calendarViewMode: 'therapists', calendarEvents: [event],
    businessProfile: { therapistBufferMinutes: '30' },
  });
  assert.match(english, /Public booking gaps do not restrict dashboard appointments/);
  assert.doesNotMatch(english, /Buffer · 30 min|reserved automatically/);
  assert.doesNotMatch(source, /const bufferEvent|const calendarGapMinutes/);
});

test('dashboard KPIs are scoped to sales, bookings and calendar context', () => {
  const today = new Date().toISOString().slice(0, 10);
  const tomorrow = new Date(`${today}T12:00:00`);
  tomorrow.setDate(tomorrow.getDate() + 1);
  const tomorrowDate = tomorrow.toISOString().slice(0, 10);
  const bookings = [
    { ...booking, date: today, total: 113, status: 'Confirmed' },
    { ...booking, id: 'MTT-RMT-TODAY', date: today, serviceName: 'Registered Massage Therapy (RMT 60 min)', total: 120, status: 'Confirmed' },
    { ...booking, id: 'MTT-CASH-TODAY', date: today, paymentOption: 'Cash', total: 22, status: 'Confirmed' },
    { ...booking, id: 'MTT-TOMORROW', date: tomorrowDate, total: 120, status: 'Confirmed' },
    { ...booking, id: 'MTT-UNASSIGNED', date: tomorrowDate, therapistName: '', total: 95, status: 'Confirmed' },
    { ...booking, id: 'MTT-CANCELLED', date: tomorrowDate, status: 'Cancelled' },
  ];
  const propsWithBookings = { bookings };

  const home = render('schedule', 'en', {}, propsWithBookings);
  assert.match(home, /Bookings Today/);
  assert.match(home, /Upcoming bookings/);
  assert.match(home, /Bookings Today<\/div>[\s\S]*?text-2xl font-bold tracking-tight text-slate-900">3<\/div>/);
  assert.match(home, /Upcoming bookings<\/div>[\s\S]*?text-2xl font-bold tracking-tight text-slate-900">2<\/div>/);
  assert.doesNotMatch(home, /Revenue Today|HST Tax Collected/);

  const reports = render('reports', 'en', {}, propsWithBookings);
  assert.match(reports, /Revenue Today/);
  assert.match(reports, /HST Tax Collected/);
  assert.match(reports, /Revenue Today<\/div>[\s\S]*?text-2xl font-bold tracking-tight text-emerald-900">\$255\.00<\/div>/);
  assert.match(reports, /HST Tax Collected<\/div>[\s\S]*?text-2xl font-bold tracking-tight text-slate-900">\$13\.00<\/div>/);
  assert.doesNotMatch(reports, /Upcoming bookings/);

  const calendar = render('calendar', 'en', { calendarDate: today }, propsWithBookings);
  assert.match(calendar, /Appointments on selected date/);
  assert.match(calendar, /Therapists booked/);
  assert.match(calendar, /Unassigned appointments/);
  assert.match(calendar, /Set therapist availability today/);
  assert.doesNotMatch(calendar, /Revenue Today|HST Tax Collected/);
});

test('calendar counts only real individual therapists and treats automatic selection as unassigned', () => {
    const date = '2026-10-11';
    const therapists = ['Tanya', 'Sukas', 'Janry', 'Tun', 'Fifth therapist']
      .map((name, index) => ({ id: index + 1, name, active: true, branches: [1], schedule: {} }));
    const bookings = [
      ...therapists.map((therapist, index) => ({ ...booking, id: `named-${index}`, date, therapistName: therapist.name })),
      { ...booking, id: 'automatic', date, therapistName: 'Any Available' },
      { ...booking, id: 'couple', date, therapistName: 'Tanya, Sukas' },
    ];
    const html = render('calendar', 'en', {
      calendarDate: date, calendarViewMode: 'therapists',
      calendarEvents: [{ id: 'automatic-event', therapistName: 'Any Available', localTime: '11:00', summary: 'Unassigned booking' }],
    }, { therapists, bookings });
    assert.match(html, /Therapists booked<\/div>[\s\S]*?text-2xl[^>]*>5<\/div>/);
    assert.match(html, /Unassigned appointments<\/div>[\s\S]*?text-2xl[^>]*>1<\/div>/);
    assert.match(source, /aria-controls="any-therapist-next-availability"/);
});

test('today availability shortcut displays the Work Schedule shift graphic for the selected branch', () => {
  const todayTranslator = createTranslator('en');
  const todayScheduleLoader = createTsLoader({
    react: React,
    './localization': { useTranslation: () => ({ translate: todayTranslator }) },
  });

  test('fullscreen calendar Manage exposes availability and Work schedule shortcuts to all dashboard staff', () => {
    for (const role of ['owner', 'branch_manager', 'branch_receptionist']) {
      const html = render('calendar', 'en', { compactCalendar: true, calendarFullscreen: true }, {
        dashboardUser: { role, branchIds: ['1'] },
      });
      const manage = html.match(/<summary aria-label="Manage ▾"[\s\S]*?<\/details>/)?.[0];
      assert.ok(manage);
      assert.match(manage, /Therapist availability/);
      assert.match(manage, /Work schedule/);
      assert.doesNotMatch(manage, /Work schedule[^<]*disabled/);
    }
  });
  const { default: TodayWorkSchedule } = todayScheduleLoader(new URL('../src/TodayWorkSchedule.tsx', import.meta.url).pathname);
  const html = renderToStaticMarkup(React.createElement(TodayWorkSchedule, {
    branches: [{ id: 1, name: 'Central Branch' }],
    therapists: [
      { id: 1, name: 'Tanya', branches: [1], schedule: {} },
      { id: 2, name: 'Other therapist', branches: [2], schedule: {} },
    ],
    initialBranchId: '1',
    onOpenFullSchedule() {},
  }));
  assert.match(html, /Today(?:&#x27;|')s therapist availability/);
  assert.match(html, /Tanya/);
  assert.match(html, /10:00–20:00/);
  assert.match(html, /Open full Work schedule/);
  assert.doesNotMatch(html, /Other therapist/);
});

test('owners, managers and receptionists can correct completed appointment therapist assignments', () => {
  const selectedCalendarEvent = {
    id: 'completed-event',
    booking: { ...booking, status: 'Completed', therapistName: 'Tanya', receiptNumber: 'RECEIPT-1' },
    localTime: booking.time,
  };
  for (const role of ['owner', 'branch_manager', 'branch_receptionist']) {
    const html = render('calendar', 'en', { selectedCalendarEvent }, {
      dashboardUser: { role, branchIds: ['1'] },
    });
    assert.match(html, /Change therapist/);
    assert.match(html, /Completed appointments can be corrected without checking past therapist availability/);
  }
});

test('appointment details offer localized cancellation to staff only for active appointments', () => {
  for (const role of ['owner', 'branch_manager', 'branch_receptionist']) {
    const selectedCalendarEvent = { id: 'event', booking: { ...booking, email: '', status: 'Confirmed' }, localTime: booking.time };
    const user = { dashboardUser: { role, branchIds: ['1'] } };
    const details = render('calendar', 'en', { selectedCalendarEvent }, user);
    assert.match(details, /aria-label="Cancel appointment" title="Cancel appointment"/);
    assert.match(details, /aria-label="Edit booking" title="Edit booking"/);
    assert.match(details, /aria-label="Book again" title="Book again"/);
    assert.doesNotMatch(details, />Cancel appointment<\/button>|>Edit booking<\/button>|>Book again<\/button>/);
    assert.match(render('calendar', 'th', { selectedCalendarEvent }, user), /aria-label="ยกเลิกนัดหมาย" title="ยกเลิกนัดหมาย"/);
    const busy = render('calendar', 'en', { selectedCalendarEvent, cancellingBookingId: booking.id }, user);
    assert.match(busy, /<button[^>]*aria-label="Cancelling\.\.\."[^>]*disabled=""/);
    for (const status of ['Cancelled', 'Completed', 'No Show']) {
      const event = { ...selectedCalendarEvent, booking: { ...booking, status } };
      assert.doesNotMatch(render('calendar', 'en', { selectedCalendarEvent: event }, user), /aria-label="Cancel appointment"/);
    }
  }
});

test('open mobile calendar menus stack above sticky date controls and appointment cards', () => {
  const css = postcss.parse(readFileSync(new URL('../src/index.css', import.meta.url), 'utf8'));
  const rules = {};
  css.walkRules((rule) => {
    rules[rule.selector] = Object.fromEntries(rule.nodes.filter((node) => node.type === 'decl').map((node) => [node.prop, node.value]));
  });
  const heading = rules['.booking-calendar .calendar-heading:has(.calendar-actions details[open])'];
  const filters = rules['.booking-calendar.calendar-fullscreen .calendar-filters'];
  assert.equal(heading.position, 'relative');
  assert.ok(Number(heading['z-index']) > Number(filters['z-index']));
  assert.ok(Number(heading['z-index']) > 20, 'Calendar grid sticky headers use z-20');
});

test('Wix calendar sync appears below the calendar and appointment list', () => {
  const html = render('calendar', 'en', { calendarViewMode: 'agenda' });
  const calendarContentIndex = html.indexOf('appointment-list');
  const syncSectionIndex = html.indexOf('Append missing imported Wix bookings');
  assert.notEqual(calendarContentIndex, -1);
  assert.notEqual(syncSectionIndex, -1);
  assert.ok(syncSectionIndex > calendarContentIndex);
});

test('schedule shows grouped booking cards with accessible icon actions and searchable references', () => {
  const html = render('schedule', 'en');
  const card = html.match(/<article[^>]*class="appointment-card[\s\S]*?<\/article>/)?.[0];
  assert.ok(card);
  for (const value of [booking.id, booking.customerName, booking.phone, booking.bookingNote, booking.serviceName, booking.therapistName, booking.time, '107.35']) {
    assert.ok(card.includes(value), value);
  }
  for (const action of ['Edit booking', 'Appointment details', `Delete appointment ${booking.id}`]) assert.ok(card.includes(`aria-label="${action}"`));
  assert.doesNotMatch(card, />Edit booking<|>Appointment details<|>Clear</);
  assert.match(html, /type="search"/);
  assert.match(html, /<time dateTime="2026-10-10"/);
  assert.match(render('schedule', 'th'), /aria-label="แก้ไขการจอง"/);
});

test('schedule search covers every date and respects the selected branch', () => {
  const bookings = [
    { ...booking, id: 'past', customerName: 'Past Client', date: '2026-01-01' },
    { ...booking, id: 'future', customerName: 'Future Client', date: '2027-01-01' },
    { ...booking, id: 'other', customerName: 'Other Branch Client', branchName: 'Other Branch' },
  ];
  const search = render('schedule', 'en', { scheduleSearch: 'future' }, { bookings });
  assert.match(search, /Future Client/);
  assert.doesNotMatch(search, /Past Client|Other Branch Client/);
  const branch = render('schedule', 'en', {}, { bookings, selectedBranchId: '1' });
  assert.match(branch, /Past Client|Future Client/);
  assert.doesNotMatch(branch, /Other Branch Client/);
  const empty = render('schedule', 'en', { scheduleSearch: 'no-match' }, { bookings });
  assert.match(empty, /No appointments found/);
});

test('agenda includes all saved dates, groups them chronologically and hides single-day navigation', () => {
  const bookings = [
    { ...booking, id: 'future', customerName: 'Future Client', date: '2027-02-01' },
    { ...booking, id: 'past', customerName: 'Past Client', date: '2026-01-01' },
    { ...booking, id: 'couple', customerName: 'Couple Client', serviceName: 'Couple massage', date: '2026-12-02' },
    { ...booking, id: 'other', customerName: 'Other Therapist', therapistName: 'Second therapist', date: '2027-03-01' },
    { ...booking, id: 'branch', customerName: 'Other Branch', branchName: 'Elsewhere', date: '2027-04-01' },
  ];
  const fixture = { calendarViewMode: 'agenda', calendarDate: '2026-10-10' };
  const html = render('calendar', 'en', fixture, { bookings });
  for (const value of ['Future Client', 'Past Client', 'Couple Client', 'Other Therapist', 'Other Branch']) assert.ok(html.includes(value), value);
  assert.ok(html.indexOf('dateTime="2026-01-01"') < html.indexOf('dateTime="2027-02-01"'));
  assert.match(html, /All dates/);
  assert.doesNotMatch(html, /Appointments on selected date/);
  assert.doesNotMatch(html, /type="date"|aria-label="Previous day"|aria-label="Next day"/);
  assert.match(render('calendar', 'en', { ...fixture, calendarSearch: 'future' }, { bookings }), /Future Client/);
  assert.doesNotMatch(render('calendar', 'en', { ...fixture, calendarSearch: 'future' }, { bookings }), /Past Client|Couple Client/);
  const filtered = render('calendar', 'en', { ...fixture, calendarBranch: '1', calendarTherapist: '1' }, { bookings });
  assert.doesNotMatch(filtered, /Other Therapist|Other Branch/);
  const couples = render('calendar', 'en', { ...fixture, calendarCoupleFilter: 'couple' }, { bookings });
  assert.match(couples, /Couple Client/);
  assert.doesNotMatch(couples, /Past Client|Future Client/);
});

test('responsive staff styles stay below 1024px, with scrollable menus and 44px touch controls', () => {
  const css = postcss.parse(readFileSync(new URL('../src/index.css', import.meta.url), 'utf8'));
  const media = css.nodes.findLast((node) => node.type === 'atrule' && node.name === 'media' && node.params === '(max-width: 1023px)');
  assert.equal(media.params, '(max-width: 1023px)');
  media.walkRules((rule) => {
    for (const selector of rule.selectors) assert.ok(selector.startsWith('.staff-dashboard '), selector);
  });

  test('phone calendars default to daily, retain all appointments and allow explicit view choices', () => {
    const events = [{
      id: 'phone-event', summary: 'Phone appointment', therapistName: 'Tanya',
      localTime: '11:00', start: '2026-10-10T11:00:00-04:00', end: '2026-10-10T12:00:00-04:00',
      booking: { ...booking, bookingNote: 'Important team note' },
    }];
    const mobile = render('calendar', 'en', { compactCalendar: true, calendarEvents: events });
    assert.match(mobile, /value="daily" selected/);
    assert.match(mobile, /calendar-schedule/);
    assert.doesNotMatch(mobile, /calendar-agenda/);
    assert.match(mobile, /Phone appointment/);
    assert.match(mobile, /Important team note/);
    for (const action of ['Calendar settings', 'Calendar filters', 'Add ▾', 'Manage ▾', 'Refresh']) {
      assert.ok(mobile.includes(`aria-label="${action}"`), action);
    }
    assert.doesNotMatch(mobile, /calendar-legend[^>]* open=""/);
    assert.doesNotMatch(mobile, /calendar-hours[^>]* open=""/);
    assert.match(mobile, /<details><summary class="calendar-context-toggle/);
    assert.match(mobile, /class="calendar-stats /);
    assert.match(render('calendar', 'en', { compactCalendar: false }), /value="therapists" selected/);
    assert.match(render('calendar', 'en', { compactCalendar: true, calendarViewMode: 'agenda' }), /value="agenda" selected/);
    assert.match(render('calendar', 'en', { compactCalendar: false, calendarViewMode: 'agenda' }), /value="agenda" selected/);
  });

  test('phone therapist columns page independently of appointment filters, including unassigned', () => {
    const date = '2026-10-10';
    const therapists = [
      { id: 1, name: 'Tanya', branches: [1], schedule: {}, active: true },
      { id: 2, name: 'Second therapist', branches: [1], schedule: {}, active: true },
    ];
    const events = therapists.map((therapist) => ({
      id: `event-${therapist.id}`, therapistName: therapist.name, summary: `${therapist.name} appointment`,
      localTime: '11:00', start: `${date}T11:00:00-04:00`, end: `${date}T12:00:00-04:00`,
    }));
    events.push({ ...events[0], id: 'unassigned', therapistName: 'Any Available', summary: 'Unassigned booking' });
    const fixture = { compactCalendar: true, calendarViewMode: 'therapists', calendarDate: date, calendarEvents: events };
    const first = render('calendar', 'en', fixture, { therapists });
    assert.match(first, /Tanya appointment/);
    assert.doesNotMatch(first, /Second therapist appointment|Unassigned booking/);
    assert.match(first, /<option value="2">Second therapist<\/option>/);
    assert.match(first, /<option value="unassigned">Unassigned appointments<\/option>/);
    const second = render('calendar', 'en', { ...fixture, mobileCalendarColumn: '2' }, { therapists });
    assert.match(second, /Second therapist appointment/);
    assert.doesNotMatch(second, /Tanya appointment|Unassigned booking/);
    const unassigned = render('calendar', 'en', { ...fixture, mobileCalendarColumn: 'unassigned' }, { therapists });
    assert.match(unassigned, /Unassigned booking/);
    assert.doesNotMatch(unassigned, /Tanya appointment|Second therapist appointment/);
    const fallback = render('calendar', 'en', { ...fixture, mobileCalendarColumn: 'removed' }, { therapists });
    assert.match(fallback, /Tanya appointment/);
    const desktop = render('calendar', 'en', { ...fixture, compactCalendar: false }, { therapists });
    for (const event of events) assert.ok(desktop.includes(event.summary));
    const agendaBookings = events.map((event) => ({ ...booking, id: event.id, customerName: event.summary, therapistName: event.therapistName }));
    const agenda = render('calendar', 'en', { ...fixture, calendarViewMode: 'agenda', mobileCalendarColumn: '2' }, { therapists, bookings: agendaBookings });
    for (const event of events) assert.ok(agenda.includes(event.summary), 'Column selection must not filter the agenda');
  });

  test('compact calendar breakpoint subscription updates and cleans up on resize', () => {
    let effect;
    const visit = (node) => {
      if (ts.isCallExpression(node) && node.expression.getText(ast) === 'useEffect' &&
          node.arguments[0]?.getText(ast).includes('const syncCompactCalendar')) effect = node.arguments[0].getText(ast);
      ts.forEachChild(node, visit);
    };
    visit(portal);
    let listener;
    const changes = [];
    const query = {
      matches: true,
      addEventListener(type, callback) { assert.equal(type, 'change'); listener = callback; },
      removeEventListener(type, callback) { assert.equal(type, 'change'); assert.equal(callback, listener); listener = null; },
    };
    const cleanup = vm.runInNewContext(`(${effect})()`, {
      window: { matchMedia(value) { assert.equal(value, '(max-width: 1023px)'); return query; } },
      setCompactCalendar(value) { changes.push(value); },
    });
    query.matches = false;
    listener();
    assert.deepEqual(changes, [true, false]);
    cleanup();
    assert.equal(listener, null);
  });

  test('phone layout fits the grid without altering appointment geometry or hiding warnings', () => {
    const css = postcss.parse(readFileSync(new URL('../src/index.css', import.meta.url), 'utf8'));
    const media = css.nodes.find((node) => node.type === 'atrule' && node.params === '(max-width: 1023px)' &&
      node.nodes.some((rule) => rule.selector === '.calendar-context-toggle'));
    assert.ok(media);
    const declarations = (selector) => {
      const result = {};
      media.walkRules((rule) => {
        if (rule.selectors.includes(selector)) rule.walkDecls((decl) => { result[decl.prop] = decl.value; });
      });
      return result;
    };
    assert.equal(declarations('.booking-calendar .calendar-grid > .grid')['grid-template-columns'], '48px minmax(0, 1fr)');
    assert.equal(declarations('.booking-calendar .calendar-scroll').overflow, 'visible');
    assert.equal(declarations('.booking-calendar .calendar-scroll')['max-height'], 'none');
    assert.equal(declarations('.booking-calendar .calendar-agenda button')['min-height'], '44px');
    assert.deepEqual(declarations('.booking-calendar .calendar-grid button'), {}, 'Duration cards must keep their exact height');
    assert.match(render('calendar', 'en', { compactCalendar: true, calendarWarnings: ['Visible calendar warning'] }), /Visible calendar warning/);
  });
  const declarations = (selector) => {
    const result = {};
    media.walkRules((rule) => {
      if (rule.selectors.includes(selector)) rule.walkDecls((decl) => { result[decl.prop] = decl.value; });
    });
    return result;
  };
  assert.equal(declarations('.staff-dashboard .dashboard-toolbar button')['min-height'], '44px');
  assert.equal(declarations('.staff-dashboard .dashboard-booking-row-actions button')['min-height'], '44px');
  assert.equal(declarations('.staff-dashboard .dashboard-mobile-menu')['max-height'], 'calc(100dvh - 240px)');
  assert.equal(declarations('.staff-dashboard .dashboard-booking-table tbody tr').display, 'grid');
  assert.equal(declarations('.staff-dashboard .dashboard-booking-table td::before').content, 'attr(data-label)');
  for (const role of ['branch_manager', 'branch_receptionist']) {
    const html = render('schedule', 'en', { mobileNavOpen: true }, { dashboardUser: { role, branchIds: ['1'] } });
    assert.doesNotMatch(html, /class="[^"]*\bowner-dashboard\b/);
    assert.match(html, /Staff dashboard shortcuts/);
    assert.match(html, /dashboard-mobile-menu/);
    assert.match(html, /Mobile staff dashboard navigation/);
  }
});

test('owner menu toggles, closes after navigation and supports Escape without booking mutations', () => {
  let index = 0;
  let gestures;
  const values = { activeTab: 'schedule', mobileNavOpen: false, hasLoadedBusinessProfile: true };
  const interactionLoad = createTsLoader({
    './useCalendarGestures': { __esModule: true, default(options) { gestures = options; } },
    react: {
      ...React,
      useState(initial) {
        const name = states[index++];
        if (!Object.prototype.hasOwnProperty.call(values, name)) values[name] = typeof initial === 'function' ? initial() : initial;
        return [values[name], (value) => { values[name] = typeof value === 'function' ? value(values[name]) : value; }];
      },
      useEffect() {},
      useMemo(compute) { return compute(); },
      useRef(current) { return { current }; },
    },
    'react-dom': {
      ...ReactDOM,
      createPortal: (node) => node,
    },
    './useTherapistAvailability': {
      __esModule: true,
      default: () => ({ therapistIds: new Set(['1', '2', '3', '4', '5']), loading: false, error: '' }),
    },
    './localization': {
      useTranslation: () => ({ translate: createTranslator('en'), locale: 'en-CA', formatTime: (value) => value }),
      message,
      createTranslator,
    },
  });
  const { AdminPortal: InteractivePortal } = interactionLoad(appPath, '\nexport { AdminPortal };\n');
  const walk = (node, predicate) => {
    if (!node || typeof node !== 'object') return undefined;
    if (Array.isArray(node)) return node.map((child) => walk(child, predicate)).find(Boolean);
    return predicate(node) ? node : walk(node.props?.children, predicate);
  };
  const tree = () => {
    index = 0;
    return InteractivePortal({ ...props, lang: 'en', setBookings() { assert.fail('Navigation must not mutate bookings'); } });
  };
  const toggle = () => walk(tree(), (node) => node.props?.['aria-label'] === 'Toggle dashboard menu');
  toggle().props.onClick();
  assert.equal(values.mobileNavOpen, true);
  const menu = walk(tree(), (node) => node.props?.id === 'mobile-dashboard-menu');
  const packages = walk(menu, (node) => node.type === 'button' && walk(node, (child) => child.type === 'span' && child.props.children === 'Package tracking'));
  assert.ok(packages);
  packages.props.onClick();
  assert.equal(values.activeTab, 'packages');
  assert.equal(values.mobileNavOpen, false);
  assert.equal(walk(tree(), (node) => node.props?.id === 'mobile-dashboard-menu'), undefined);
  toggle().props.onClick();
  let focused = false;
  walk(tree(), (node) => node.props?.id === 'mobile-dashboard-menu').props.onKeyDown({
    key: 'Escape',
    preventDefault() {},
    currentTarget: { closest: () => ({ querySelector: () => ({ focus() { focused = true; } }) }) },
  });
  assert.equal(values.mobileNavOpen, false);
  assert.equal(focused, true);
  const shortcuts = walk(tree(), (node) => node.props?.['aria-label'] === 'Owner dashboard shortcuts');
  const calendar = walk(shortcuts, (node) => node.type === 'button' && walk(node, (child) => child.type === 'span' && child.props.children === 'Booking Calendar'));
  calendar.props.onClick();
  assert.equal(values.activeTab, 'calendar');
  assert.equal(values.mobileNavOpen, false);
  values.compactCalendar = true;
  const therapistFilter = walk(tree(), (node) => node.type === 'select' && node.props.onChange?.toString().includes('setCalendarTherapist'));
  assert.ok(therapistFilter, 'Mobile therapist filter is available without opening filters');
  therapistFilter.props.onChange({ target: { value: '1' } });
  assert.equal(values.calendarTherapist, '1');
  assert.equal(values.calendarFiltersOpen, false);
  values.calendarFullscreen = true;
  values.calendarDate = '2026-12-31';
  const fullscreenPanel = () => walk(tree(), (node) => node.props?.className?.includes('booking-calendar calendar-fullscreen'));
  assert.ok(walk(fullscreenPanel(), (node) => node.props?.['aria-label'] === 'Owner dashboard shortcuts'),
    'Bottom navigation is inside the expanded calendar');
  const dayButton = (label) => walk(fullscreenPanel(), (node) => node.props?.['aria-label'] === label);
  dayButton('Next day').props.onClick();
  assert.equal(values.calendarDate, '2027-01-01');
  dayButton('Previous day').props.onClick();
  assert.equal(values.calendarDate, '2026-12-31');
  for (const [start, next] of [['2028-02-28', '2028-02-29'], ['2028-02-29', '2028-03-01'], ['2026-03-08', '2026-03-09'], ['2026-11-01', '2026-11-02']]) {
    values.calendarDate = start;
    dayButton('Next day').props.onClick();
    assert.equal(values.calendarDate, next);
    dayButton('Previous day').props.onClick();
    assert.equal(values.calendarDate, start);
  }
  assert.equal(values.calendarTherapist, '1', 'Date navigation preserves therapist filtering');
  tree();
  assert.equal(gestures.enabled, true);
  assert.equal(gestures.fullscreen, true);
  assert.equal(gestures.blocked, false);
  const beforeGesture = values.calendarDate;
  gestures.onNavigate(1);
  assert.notEqual(values.calendarDate, beforeGesture);
  assert.equal(values.calendarTherapist, '1', 'Swipe navigation preserves therapist filtering');
  for (const [key, value] of [
    ['isLoadingCalendar', true], ['calendarLoadError', 'Unable to load'],
    ['mobileNavOpen', true], ['selectedCalendarEvent', {}], ['quickBooking', {}], ['editingBooking', {}],
  ]) {
    const prior = values[key];
    values[key] = value;
    tree();
    assert.equal(gestures.blocked, true, `${key} pauses gestures`);
    values[key] = prior;
  }
  const allSections = walk(fullscreenPanel(), (node) => node.props?.id === 'dashboard-all-sections');
  allSections.props.onClick();
  const fullscreenMenu = walk(fullscreenPanel(), (node) => node.props?.id === 'mobile-dashboard-menu');
  assert.ok(fullscreenMenu, 'All sections opens within fullscreen rather than behind it');
  let preventedEscape = false;
  fullscreenMenu.props.onKeyDown({
    key: 'Escape', preventDefault() { preventedEscape = true; },
    currentTarget: { closest: () => ({ querySelector: () => ({ focus() {} }) }) },
  });
  assert.equal(preventedEscape, true, 'Closing the menu must not also exit fullscreen');
  assert.equal(values.mobileNavOpen, false);
  walk(fullscreenPanel(), (node) => node.props?.id === 'dashboard-all-sections').props.onClick();
  const reopenedMenu = walk(fullscreenPanel(), (node) => node.props?.id === 'mobile-dashboard-menu');
  walk(reopenedMenu, (node) => node.props?.['aria-label'] === 'Home').props.onClick();
  assert.equal(values.activeTab, 'schedule', 'Home remains available in All sections without using Exit fullscreen');
  assert.equal(values.mobileNavOpen, false);
});

test('managers and receptionists can edit bookings and issue receipts without manual discounts or medical access', () => {
  for (const role of ['branch_manager', 'branch_receptionist']) {
    const user = { dashboardUser: { role, branchIds: ['1'] } };
    const schedule = render('schedule', 'en', {}, user);
    assert.match(schedule, /aria-label="Edit booking"/);
    assert.match(schedule, /aria-label="Appointment details"/);
    assert.match(schedule, /\$107\.35/);
    assert.doesNotMatch(schedule, />Clear</);
    const details = render('calendar', 'en', { selectedCalendarEvent: { id: 'event', booking, localTime: booking.time } }, user);
    assert.doesNotMatch(details, /Manual discount|Confirm reconciliation/);
    assert.match(details, /aria-label="Edit booking"/);
    assert.doesNotMatch(details, /Log a quick note about this appointment/);
  }
});

test('Thai is shared by dashboard navigation, booking list and child workflows without translating customer data', () => {
  const thai = render('schedule');
  assert.match(thai, /ตารางงานและการจอง/);
  assert.match(thai, /ปฏิทินการจอง/);
  assert.match(thai, /นำเข้าการจองจาก Wix/);
  assert.match(thai, /ค้นหาการจอง/);
  assert.match(thai, /11:00 น\. - 12:00 น\./);
  assert.match(thai, /นวด(?:ไทยแผนโบราณ|แผนไทย) \(60 นาที\)/);
  assert.match(thai, /English Customer/);
  assert.match(thai, /Keep this staff note in English/);
  assert.match(thai, /Central Branch/);
  assert.doesNotMatch(thai, />Booking Calendar<|>Customer<|>Team note:</);
  const english = render('schedule', 'en');
  assert.match(english, /Schedule &amp; Bookings/);
  assert.match(english, /11:00 AM - 12:00 PM/);
  assert.match(english, /Thai Traditional Massage \(60 min\)/);
});

for (const [tab, expected] of [
  ['calendar', 'มุมมองปฏิทิน'], ['services', 'บันทึกบริการ'], ['staff', 'บันทึกผู้ให้บริการ'],
  ['branches', 'บันทึกสาขา'], ['work-schedule', 'เพิ่มช่วงเวลาปิดรับจอง'], ['reports', 'รายงานรายวัน'],
  ['loyalty', 'สิทธิพิเศษ MY THAI THAI'], ['marketing', 'ผู้ช่วยเลือกกลุ่มผู้รับ'],
  ['business-profile', 'บันทึกข้อมูลธุรกิจ'], ['therapist-approvals', 'อนุมัติบัญชีผู้ให้บริการ'],
  ['dashboard-users', 'สร้างบัญชีแผงควบคุม'], ['patient-history', 'ประวัติลูกค้า'],
  ['google-ads', 'ผลการโฆษณา Google Ads'], ['reviews', 'รีวิวบน Google'],
  ['wix-contacts', 'Wix'], ['wix-bookings', 'Wix'], ['packages', 'แพ็กเกจ'],
  ['alerts', 'การแจ้งเตือน'],
]) {
  test(`dashboard feature ${tab} renders under the Thai language provider`, () => {
    assert.ok(render(tab).includes(expected), `Missing Thai heading/control: ${expected}`);
  });
}

test('localized appointment details include notes, payments and receipt controls without manual discounts', () => {
  const event = { id: 'event-1', booking, summary: 'English Customer', timeRange: booking.time };
  const html = render('calendar', 'th', { selectedCalendarEvent: event, calendarEvents: [event] });
  assert.match(html, /รายละเอียดนัดหมาย/);
  assert.doesNotMatch(html, /ส่วนลดที่พนักงานกำหนด|ยืนยันการกระทบยอด/);
  assert.match(html, /ออกและส่งใบเสร็จทางอีเมล/);
  assert.match(html, /หมายเหตุ/);
  assert.match(html, /11:00 น\. - 12:00 น\./);
  assert.match(html, /client@example\.com/);
});

test('appointment controls retain distinct React identities across dialog updates', () => {
  let index = 0;
  const values = {
    activeTab: 'calendar', hasLoadedBusinessProfile: true,
    selectedCalendarEvent: { id: 'event-1', booking: { ...booking }, localTime: booking.time },
  };
  const interactionLoad = createTsLoader({
    react: {
      ...React,
      useState(initial) {
        const name = states[index++];
        if (!Object.prototype.hasOwnProperty.call(values, name)) values[name] = typeof initial === 'function' ? initial() : initial;
        return [values[name], (value) => { values[name] = typeof value === 'function' ? value(values[name]) : value; }];
      },
      useEffect() {}, useMemo(compute) { return compute(); }, useRef(current) { return { current }; },
    },
    'react-dom': { ...ReactDOM, createPortal: (node) => node },
    './useTherapistAvailability': { __esModule: true, default: () => ({ therapistIds: new Set(), loading: false, error: '' }) },
    './localization': { useTranslation: () => ({ translate: createTranslator('en'), locale: 'en-CA', formatTime: (value) => value }), message, createTranslator },
  });
  const { AdminPortal: InteractivePortal } = interactionLoad(appPath, '\nexport { AdminPortal };\n');
  const findControls = (node) => {
    if (!node || typeof node !== 'object') return undefined;
    if (Array.isArray(node)) {
      if (node.some((child) => child?.type?.name === 'GoldAppointment') && node.some((child) => child?.type?.name === 'BookingNote')) return node;
      return node.map(findControls).find(Boolean);
    }
    return findControls(node.props?.children);
  };
  const identities = () => {
    index = 0;
    const siblings = findControls(InteractivePortal({ ...props, lang: 'en' }));
    assert.ok(siblings, 'Gold check-in and booking note share the appointment dialog');
    const keys = siblings.filter((item) => item?.key != null).map((item) => item.key);
    assert.equal(new Set(keys).size, keys.length, 'Appointment controls must not reuse sibling keys');
    return siblings.filter((item) => ['GoldAppointment', 'BookingNote'].includes(item?.type?.name)).map((item) => item.key);
  };
  const initial = identities();
  values.selectedCalendarEvent = { ...values.selectedCalendarEvent, booking: { ...booking, paidAmount: 25, checkedInAt: '2026-10-10T15:00:00Z' } };
  assert.deepEqual(identities(), initial, 'Payment and check-in updates retain the controls');
  values.selectedCalendarEvent = { ...values.selectedCalendarEvent, booking: { ...booking, id: 'MTT-THAI-2' } };
  assert.notDeepEqual(identities(), initial, 'Opening a different booking resets its controls');
});

test('a fully discounted appointment can issue a receipt without discount entry controls', () => {
  const discounted = { ...booking, total: 0, paidAmount: 0, manualBookingDiscount: 95, autoLinked: true };
  const html = render('calendar', 'en', { selectedCalendarEvent: { id: 'free-event', booking: discounted, localTime: '11:00 AM' } });
  assert.match(html, /Issue &amp; email receipt/);
  assert.doesNotMatch(html, /Receipts are available only after full payment|Manual discount \(\$\)|Confirm reconciliation/);
});

test('catalog covers every static dashboard display call and has no untranslated JSX or accessibility literals', () => {
  const { dashboardThai } = load(new URL('../src/dashboard-th.ts', import.meta.url).pathname);
  const { componentThai } = load(new URL('../src/components-th.ts', import.meta.url).pathname);
  const catalog = { ...dashboardThai, ...componentThai };
  const brands = new Set(['M', 'MT', 'MedBook', 'EN', 'Google Ads', 'MY THAI THAI', 'GOOGLE_PLACES_API_KEY', 'GOOGLE_PLACE_ID', 'CLEAR LEDGER']);
  const missing = new Set();
  function visit(node) {
    if (ts.isCallExpression(node) && ['tr', 'label', 'message'].includes(node.expression.getText(ast)) && ts.isStringLiteral(node.arguments[0])) {
      const key = node.arguments[0].text;
      if (/[A-Za-z]/.test(key) && !brands.has(key) && !Object.prototype.hasOwnProperty.call(catalog, key)) missing.add(key);
    }
    if (ts.isJsxText(node) && /[A-Za-z]/.test(node.text) && !brands.has(node.text.trim())) missing.add(`raw JSX: ${node.text.trim()}`);
    if (ts.isJsxAttribute(node) && ['placeholder', 'aria-label', 'title', 'alt'].includes(node.name.text) &&
        ts.isStringLiteral(node.initializer) && /[A-Za-z]/.test(node.initializer.text)) missing.add(`raw attribute: ${node.initializer.text}`);
    ts.forEachChild(node, visit);
  }
  visit(portal);
  visit(ast.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === 'AdminGate'));
  assert.deepEqual([...missing], []);
});

test('translation interpolates without modifying identifiers, supports server notices and preserves unknown data', () => {
  assert.equal(translateText('Receipt {value0} was emailed to {value1}.', 'th', { value0: 'R-1', value1: 'person@example.com' }),
    'ส่งอีเมลใบเสร็จ R-1 ถึง person@example.com แล้ว');
  assert.equal(translateText('Receipt R-1 was emailed to person@example.com.', 'th'),
    'ส่งอีเมลใบเสร็จ R-1 ถึง person@example.com แล้ว');
  assert.match(translateText('Thai Traditional Massage (90 min)', 'th'), /^นวด(?:ไทยแผนโบราณ|แผนไทย) \(90 นาที\)$/);
  assert.equal(translateText('Custom service by Jane', 'th'), 'Custom service by Jane');
  assert.equal(translateText('constructor', 'th'), 'constructor');
  assert.equal(translateText('Receipt {value0} was emailed to {value1}.', 'en', { value0: 'R-1', value1: 'person@example.com' }),
    'Receipt R-1 was emailed to person@example.com.');
});

test('Thai clock labels preserve appointment ranges, midnight, noon and original submission values', () => {
  assert.equal(localizeTimeLabel('11:00 AM - 12:00 PM', 'th'), '11:00 น. - 12:00 น.');
  assert.equal(localizeTimeLabel('11:00 PM - 12:00 AM', 'th'), '23:00 น. - 00:00 น.');
  assert.equal(localizeTimeLabel('02:15 PM', 'en'), '02:15 PM');
  assert.equal(localizeTimeLabel('10:00', 'en'), '10:00 AM');
  assert.equal(localizeTimeLabel('17:15', 'en'), '5:15 PM');
  assert.equal(localizeTimeLabel('20:00', 'en'), '8:00 PM');
  assert.equal(localizeTimeLabel('17:15', 'th'), '17:15 น.');
  assert.equal(localizeTimeLabel('25:00 PM', 'th'), '25:00 PM');
  assert.equal(localizeTimeLabel(undefined, 'th'), '');
});

test('read-only body map localizes its labels and accessibility text without changing stored medical values', () => {
  fixtures = {};
  stateIndex = 0;
  const html = renderToStaticMarkup(React.createElement(LanguageProvider, { language: 'th' },
    React.createElement(BodyAreaMap, { value: 'Neck, Upper back', gender: 'Female', readOnly: true })));
  assert.match(html, /แผนภาพร่างกายสามมิติ/);
  assert.match(html, /หมุนร่างกาย/);
  assert.match(html, /หลังส่วนบน/);
  assert.match(html, /คอ/);
  assert.doesNotMatch(html, />Reported areas<|>Upper back<|aria-label="Rotate body"/);
});

test('populated reports, loyalty summaries and campaign statuses use Thai rather than English enum labels', () => {
  const loyalty = render('loyalty', 'th', {
    loyaltyDashboard: { summary: { members: 1, availablePoints: 50, pendingVisits: 0 }, members: [], eligibleBookings: [], transactions: [] },
  });
  assert.match(loyalty, /แต้มคงเหลือทั้งหมด/);
  assert.match(loyalty, /บริการที่พร้อมให้แต้ม/);
  const ads = render('google-ads', 'th', {
    googleAdsReport: {
      configured: true, customerId: '123', dateRange: '2026-10-01 - 2026-10-10', currencyCode: 'CAD',
      totals: { impressions: 500, clicks: 10, cost: 25, conversions: 3 },
      campaigns: [{ id: '1', name: 'English campaign name', status: 'ENABLED', impressions: 500, clicks: 10, cost: 25, conversions: 3 }],
    },
  });
  assert.match(ads, /ค่าโฆษณา/);
  assert.match(ads, /เปิดใช้งาน/);
  assert.match(ads, /English campaign name/);
  assert.doesNotMatch(ads, />enabled<|>Ad spend</);
});

test('Platinum member management and enrollment keep payment explicit', () => {
  const member = {
    name: 'Company Contact', email: 'contact@example.com', membershipType: 'platinum',
    organization: 'Example Company', companyContactEmail: 'contact@example.com', isPrimaryContact: true,
    membershipActive: false, prepaidHoursBalance: 0, pointsBalance: 0, lifetimePoints: 0, transactions: [],
  };
  const dashboard = { summary: { members: 1, availablePoints: 0, pendingVisits: 0 }, members: [member], eligibleBookings: [], transactions: [] };
  const form = { name: '', email: '', phone: '', membershipType: 'platinum', organization: '', companyId: '', companyContactEmail: '', paidThrough: '', initialTopUpPaid: false, isPrimaryOwner: false };
  const employeeHtml = render('loyalty', 'en', { loyaltyDashboard: dashboard, loyaltyView: 'members', loyaltyOnboardingType: 'platinum', newLoyaltyMember: form });
  assert.match(employeeHtml, /id="loyalty-members"/);
  assert.match(employeeHtml, /aria-label="Manage Company Contact"/);
  const memberList = employeeHtml.match(/<section id="loyalty-members"[\s\S]*?<\/section>/)[0];
  for (const action of ['Record top-up', 'Open company portal', 'Copy employee signup link', 'Remove member', 'Remove company']) {
    assert.doesNotMatch(memberList, new RegExp(action));
  }
  const managedHtml = render('loyalty', 'en', { loyaltyDashboard: dashboard, managedLoyaltyMember: member });
  for (const action of ['Record top-up', 'Open company portal', 'Copy employee signup link', 'Remove member', 'Remove company']) assert.match(managedHtml, new RegExp(`>${action}</button>`));
  assert.doesNotMatch(employeeHtml, /Payment confirmed:/);
  const primaryHtml = render('loyalty', 'en', { loyaltyDashboard: dashboard, loyaltyOnboardingType: 'platinum', newLoyaltyMember: { ...form, isPrimaryOwner: true } });
  assert.match(primaryHtml, /Payment confirmed:/);
  assert.match(primaryHtml, /Uses the existing company contact, or this member&#x27;s email for a new company\./);
  assert.match(source, /body: JSON\.stringify\(\{ \.\.\.newLoyaltyMember,/);
});

test('member management exposes only actions for the selected plan', () => {
  const base = { name: 'Member One', email: 'member@example.com', pointsBalance: 1200, lifetimePoints: 1400, prepaidHoursBalance: 2, membershipActive: true, membershipDiscountPercent: 10, transactions: [], receiptCandidates: [{ bookingId: 'BOOK-1' }] };
  const dashboard = { summary: { members: 1, availablePoints: 1200, pendingVisits: 0 }, members: [], eligibleBookings: [], transactions: [] };
  const dialogFor = (member) => render('loyalty', 'en', { loyaltyDashboard: { ...dashboard, members: [member] }, managedLoyaltyMember: member }).match(/<dialog[^>]*aria-labelledby="manage-loyalty-title"[\s\S]*?<\/dialog>/)[0];
  const gold = dialogFor({ ...base, membershipType: 'gold', goldCardId: 'MTT-123', goldCardUrl: 'https://example.com/card/123', paidThrough: '2027-01-31' });
  assert.match(gold, /Record payment/);
  assert.match(gold, /MTT-123/);
  assert.match(gold, /Open Gold card/);
  assert.doesNotMatch(gold, /Record top-up|Remove company|Open company portal/);
  const silver = dialogFor({ ...base, membershipType: 'silver', organization: 'Silver Company' });
  assert.match(silver, /Record payment/);
  assert.match(silver, /Remove company/);
  assert.doesNotMatch(silver, /Record top-up|Open Gold card/);
  const platinum = dialogFor({ ...base, membershipType: 'platinum', organization: 'Platinum Company', companyContactEmail: 'contact@example.com', isPrimaryContact: true });
  assert.match(platinum, /Record top-up/);
  assert.match(platinum, /Copy employee signup link/);
  assert.doesNotMatch(platinum, /Record payment|Make primary contact/);
  const employee = dialogFor({ ...base, membershipType: 'platinum', organization: 'Platinum Company', isPrimaryContact: false });
  assert.match(employee, /Make primary contact/);
  assert.doesNotMatch(employee, /Record top-up|Open company portal/);
  const standard = dialogFor({ ...base, membershipType: 'regular', tier: 'Member' });
  assert.match(standard, /Redeem points/);
  assert.match(standard, /Remove member/);
  assert.doesNotMatch(standard, /Record payment|Record top-up|Remove company/);
});

test('loyalty views separate Gold, company management, and visit confirmation', () => {
  const member = (name, email, membershipType, organization = '', extra = {}) => ({ name, email, membershipType, organization, pointsBalance: 0, lifetimePoints: 0, prepaidHoursBalance: 7.5, membershipActive: true, membershipDiscountPercent: 10, transactions: [], ...extra });
  const dashboard = {
    summary: { members: 4, availablePoints: 0, pendingVisits: 1 },
    companies: [{ organization: 'Empty Company', companyId: 'EMPTY', companyContactEmail: 'empty@example.com' }],
    members: [
      member('Primary Contact', 'primary@example.com', 'platinum', 'Example Company', { isPrimaryContact: true, companyContactEmail: 'contact@example.com' }),
      member('Company Employee', 'employee@example.com', 'platinum', ' example company '),
      member('Other Employee', 'other@example.com', 'platinum', 'Example Company Extended', { prepaidHoursBalance: 4 }),
      member('Gold Customer', 'gold@example.com', 'gold'),
    ],
    eligibleBookings: [{ id: 'TEST-VISIT', customerName: 'Gold Customer', email: 'gold@example.com', date: '2026-12-20', serviceName: 'Massage', paidAmount: 100, points: 100 }],
    transactions: [],
  };
  const overview = render('loyalty', 'en', { loyaltyDashboard: dashboard });
  assert.match(overview, /Gold customers/);
  assert.match(overview, /Platinum companies/);
  assert.doesNotMatch(overview, /id="loyalty-members"|TEST-VISIT/);
  const visits = render('loyalty', 'en', { loyaltyDashboard: dashboard, loyaltyView: 'visits' });
  assert.match(visits, /TEST-VISIT/);
  assert.match(visits, /Confirm &amp; award/);
  assert.doesNotMatch(visits, /id="loyalty-members"/);
  const companies = render('loyalty', 'en', { loyaltyDashboard: dashboard, loyaltyView: 'companies' });
  assert.match(companies, /aria-label="Manage Example Company"/);
  assert.match(companies, /aria-label="Open portal for Example Company"/);
  assert.match(companies, /aria-label="Open portal for Empty Company"/);
  assert.match(companies, /aria-label="Manage Empty Company"/);
  assert.match(companies, /aria-label="Manage Example Company" aria-haspopup="dialog" title="Manage company"/);
  assert.doesNotMatch(companies, />Employees<\/button>|>Manage<\/button>/);
  assert.match(companies, /7\.50 hrs shared/);
  assert.doesNotMatch(companies, /15\.00 hrs shared/);
  assert.match(companies, /No primary contact/);
  const employees = render('loyalty', 'en', { loyaltyDashboard: dashboard, loyaltyView: 'members', loyaltyMemberTypeFilter: 'platinum', loyaltyCompanyFilter: 'Example Company' });
  const list = employees.match(/<section id="loyalty-members"[\s\S]*?<\/section>/)[0];
  assert.match(list, /Primary Contact/);
  assert.match(list, /Company Employee/);
  assert.doesNotMatch(list, /Other Employee|Gold Customer/);
  const gold = render('loyalty', 'en', { loyaltyDashboard: dashboard, loyaltyView: 'members', loyaltyMemberTypeFilter: 'gold' });
  const goldList = gold.match(/<section id="loyalty-members"[\s\S]*?<\/section>/)[0];
  assert.match(goldList, /Gold Customer/);
  assert.doesNotMatch(goldList, /Primary Contact/);
  const emptyCompany = render('loyalty', 'en', { loyaltyDashboard: dashboard, loyaltyView: 'companies', managedLoyaltyCompany: { name: 'Empty Company', companyId: 'EMPTY', companyContactEmail: 'empty@example.com', members: [] } });
  const emptyDialog = emptyCompany.match(/<dialog[^>]*aria-labelledby="manage-company-title"[\s\S]*?<\/dialog>/)[0];
  assert.match(emptyDialog, /Add primary contact/);
  assert.match(emptyDialog, /Open company portal/);
  assert.match(emptyDialog, /Remove company/);
});

test('company portal opens immediately and handles blocked tabs and invalid links', async () => {
  const start = source.indexOf('  const requestCompanyPortalLinks = async (member) => {');
  const end = source.indexOf('  const applyGoogleAdsPreset =', start);
  assert.ok(start >= 0 && end > start);
  const portalUrl = 'https://example.com/?companyToken=private-token';
  const member = { organization: 'Example Company', companyId: 'company-id', companyContactEmail: 'contact@example.com' };
  for (const mode of ['new-tab', 'blocked', 'invalid', 'request-failed']) {
    const events = [];
    const popup = { opener: {}, closed: false, location: { replace: (url) => events.push(['navigate-tab', url]) }, close() { this.closed = true; events.push(['close']); } };
    let finishRequest;
    const request = new Promise((resolve) => { finishRequest = resolve; });
    const errors = [];
    const { openCompanyPortal } = vm.runInNewContext(`${source.slice(start, end)}\n({ openCompanyPortal })`, {
      URL, Error,
      window: { open: () => { events.push(['open']); return mode === 'blocked' ? null : popup; }, location: { origin: 'https://example.com', assign: (url) => events.push(['navigate-current', url]) } },
      fetch: async (url, options) => { events.push(['fetch', url, JSON.parse(options.body)]); return request; },
      setLoyaltyError: (value) => { if (value) errors.push(value); }, setLoyaltyNotice() {}, setCopyingPortalFor() {},
    });
    const pending = openCompanyPortal(member);
    assert.equal(events[0][0], 'open');
    assert.equal(events[1][0], 'fetch');
    assert.equal(events[1][1], '/api/booking?view=company-portal-link');
    assert.equal(events[1][2].organization, member.organization);
    finishRequest({ ok: mode !== 'request-failed', json: async () => ({ portalUrl: mode === 'invalid' ? 'https://other.example/?companyToken=private-token' : portalUrl }) });
    await pending;
    if (mode === 'new-tab') { assert.equal(popup.opener, null); assert.deepEqual(events[2], ['navigate-tab', portalUrl]); }
    if (mode === 'blocked') assert.deepEqual(events[2], ['navigate-current', portalUrl]);
    if (mode === 'invalid' || mode === 'request-failed') { assert.equal(popup.closed, true); assert.equal(events[2][0], 'close'); assert.equal(errors.length, 1); }
  }
});

test('employee signup sharing copies the restricted link rather than the private portal link', async () => {
  const start = source.indexOf('  const requestCompanyPortalLinks = async (member) => {');
  const end = source.indexOf('  const applyGoogleAdsPreset =', start);
  assert.ok(start >= 0 && end > start);
  let copied = '';
  let error = '';
  const { copyCompanySignupLink } = vm.runInNewContext(`${source.slice(start, end)}\n({ copyCompanySignupLink })`, {
    fetch: async () => ({ ok: true, json: async () => ({ portalUrl: 'https://example.com/?companyToken=private-token', joinUrl: 'https://example.com/?joinToken=signup-token' }) }),
    navigator: { clipboard: { writeText: async (value) => { copied = value; } } },
    setLoyaltyError: (value) => { error = value; }, setLoyaltyNotice() {}, setCopyingPortalFor() {}, message: (value) => value, Error,
  });
  await copyCompanySignupLink({ organization: 'Example Company', companyId: 'company-id', companyContactEmail: 'contact@example.com' });
  assert.equal(error, '');
  assert.equal(copied, 'https://example.com/?joinToken=signup-token');
});

test('plan filters and member management lead to existing confirmation dialogs', () => {
  let index = 0;
  const platinum = { name: 'Platinum Contact', email: 'platinum@example.com', membershipType: 'platinum', organization: 'Example Company', companyContactEmail: 'contact@example.com', isPrimaryContact: true, membershipActive: false, prepaidHoursBalance: 0, pointsBalance: 0, lifetimePoints: 0, transactions: [] };
  const gold = { name: 'Gold Member', email: 'gold@example.com', membershipType: 'gold', membershipActive: false, pointsBalance: 0, lifetimePoints: 0, transactions: [] };
  const values = { activeTab: 'loyalty', loyaltyView: 'members', hasLoadedBusinessProfile: true, loyaltyDashboard: { summary: { members: 2, availablePoints: 0, pendingVisits: 0 }, companies: [{ organization: 'Empty Company', companyId: 'EMPTY', companyContactEmail: 'empty@example.com' }], members: [platinum, gold], eligibleBookings: [], transactions: [] } };
  const interactionLoad = createTsLoader({
    react: { ...React, useState(initial) { const name = states[index++]; if (!Object.prototype.hasOwnProperty.call(values, name)) values[name] = typeof initial === 'function' ? initial() : initial; return [values[name], (value) => { values[name] = typeof value === 'function' ? value(values[name]) : value; }]; }, useEffect() {}, useMemo(compute) { return compute(); }, useRef(current) { return { current }; } },
    'react-dom': { ...ReactDOM, createPortal: (node) => node },
    './useTherapistAvailability': { __esModule: true, default: () => ({ therapistIds: new Set(), loading: false, error: '' }) },
    './localization': { useTranslation: () => ({ translate: createTranslator('en'), locale: 'en-CA', formatTime: (value) => value }), message, createTranslator },
  });
  const { AdminPortal: InteractivePortal } = interactionLoad(appPath, '\nexport { AdminPortal };\n');
  const walk = (node, predicate) => {
    if (!node || typeof node !== 'object') return undefined;
    if (Array.isArray(node)) return node.map((child) => walk(child, predicate)).find(Boolean);
    return predicate(node) ? node : walk(node.props?.children, predicate);
  };
  const tree = () => { index = 0; return InteractivePortal({ ...props, lang: 'en' }); };
  const filters = () => walk(tree(), (node) => node.props?.['aria-label'] === 'Filter members by membership type');
  walk(filters(), (node) => node.type === 'button' && node.props.children === 'Platinum company').props.onClick();
  assert.equal(values.loyaltyMemberTypeFilter, 'platinum');
  assert.equal(walk(tree(), (node) => node.props?.['aria-label'] === 'Manage Gold Member'), undefined);
  walk(tree(), (node) => node.props?.['aria-label'] === 'Manage Platinum Contact').props.onClick();
  assert.equal(values.managedLoyaltyMember, platinum);
  const dialog = walk(tree(), (node) => node.props?.['aria-labelledby'] === 'manage-loyalty-title');
  walk(dialog, (node) => node.type === 'button' && Array.isArray(node.props.children) && node.props.children.includes('Record top-up')).props.onClick();
  assert.equal(values.managedLoyaltyMember, null);
  assert.equal(values.selectedTopUpMember, platinum);
  assert.ok(walk(tree(), (node) => node.props?.['aria-labelledby'] === 'platinum-topup-title'));
  values.selectedTopUpMember = null;
  walk(tree(), (node) => node.props?.['aria-label'] === 'Manage Platinum Contact').props.onClick();
  const removeDialog = walk(tree(), (node) => node.props?.['aria-labelledby'] === 'manage-loyalty-title');
  walk(removeDialog, (node) => node.type === 'button' && node.props.children === 'Remove company').props.onClick();
  assert.equal(values.managedLoyaltyMember, null);
  assert.equal(values.companyPendingRemoval, 'Example Company');
  assert.ok(walk(tree(), (node) => node.props?.['aria-labelledby'] === 'remove-company-title'));
  values.companyPendingRemoval = '';
  values.loyaltyView = 'overview';
  walk(tree(), (node) => node.type === 'button' && Array.isArray(node.props.children) && node.props.children.includes('Platinum companies')).props.onClick();
  assert.equal(values.loyaltyView, 'companies');
  walk(tree(), (node) => node.props?.['aria-label'] === 'Manage Empty Company').props.onClick();
  assert.equal(values.managedLoyaltyCompany.name, 'Empty Company');
  const companyDialog = walk(tree(), (node) => node.props?.['aria-labelledby'] === 'manage-company-title');
  walk(companyDialog, (node) => node.type === 'button' && Array.isArray(node.props.children) && node.props.children.includes('Add primary contact')).props.onClick();
  assert.equal(values.managedLoyaltyCompany, null);
  assert.equal(values.loyaltyOnboardingType, 'platinum');
  assert.equal(values.newLoyaltyMember.organization, 'Empty Company');
  assert.equal(values.newLoyaltyMember.companyId, 'EMPTY');
  assert.equal(values.newLoyaltyMember.companyContactEmail, 'empty@example.com');
  assert.equal(values.newLoyaltyMember.isPrimaryOwner, true);
  walk(tree(), (node) => node.props?.['aria-label'] === 'Close onboarding').props.onClick();
  walk(tree(), (node) => node.props?.['aria-label'] === 'Manage Example Company').props.onClick();
  const activeCompanyDialog = walk(tree(), (node) => node.props?.['aria-labelledby'] === 'manage-company-title');
  walk(activeCompanyDialog, (node) => node.type === 'button' && Array.isArray(node.props.children) && node.props.children.includes('Manage contact')).props.onClick();
  assert.equal(values.managedLoyaltyMember, platinum);
  walk(tree(), (node) => node.props?.['aria-label'] === 'Close member details').props.onClick();
  walk(tree(), (node) => node.props?.['aria-label'] === 'Manage Example Company').props.onClick();
  const employeesDialog = walk(tree(), (node) => node.props?.['aria-labelledby'] === 'manage-company-title');
  walk(employeesDialog, (node) => node.type === 'button' && Array.isArray(node.props.children) && node.props.children.includes('Employees')).props.onClick();
  assert.equal(values.loyaltyView, 'members');
  assert.equal(values.loyaltyMemberTypeFilter, 'platinum');
  assert.equal(values.loyaltyCompanyFilter, 'Example Company');
  walk(tree(), (node) => node.type === 'button' && Array.isArray(node.props.children) && node.props.children.includes('Back to companies')).props.onClick();
  assert.equal(values.loyaltyView, 'companies');
  assert.equal(values.loyaltyCompanyFilter, '');
  walk(tree(), (node) => node.type === 'button' && Array.isArray(node.props.children) && node.props.children.includes('Back to loyalty')).props.onClick();
  assert.equal(values.loyaltyView, 'overview');
});

test('Gold onboarding explains automatic digital cards in both languages', () => {
  const dashboard = { summary: { members: 0, availablePoints: 0, pendingVisits: 0 }, members: [], eligibleBookings: [], transactions: [] };
  const closed = render('loyalty', 'en', { loyaltyDashboard: dashboard });
  assert.match(closed, /Enroll Gold/);
  assert.match(closed, /Enroll Platinum/);
  assert.doesNotMatch(closed, /aria-labelledby="loyalty-onboarding-title"/);

  const gold = render('loyalty', 'en', { loyaltyDashboard: dashboard, loyaltyOnboardingType: 'gold' });
  assert.match(gold, /<dialog[^>]*aria-labelledby="loyalty-onboarding-title"/);
  assert.match(gold, /A digital Gold card will be assigned automatically; no physical card scan is needed\./);
  assert.match(gold, /The customer is emailed their Gold membership details and digital card\./);
  assert.match(gold, /Benefits remain pending until payment is confirmed/);
  assert.doesNotMatch(gold, /Scan physical Gold card/);
  assert.doesNotMatch(gold, /Company registration\/contact email/);
  assert.doesNotMatch(gold, /<select[^>]*>\s*<option[^>]*>Standard/);

  const thai = render('loyalty', 'th', { loyaltyDashboard: dashboard, loyaltyOnboardingType: 'gold' });
  assert.match(thai, /ระบบจะกำหนดบัตรโกลด์ดิจิทัลให้อัตโนมัติ/);

  const platinum = render('loyalty', 'en', { loyaltyDashboard: dashboard, loyaltyOnboardingType: 'platinum', newLoyaltyMember: { membershipType: 'platinum', name: '', email: '', phone: '', organization: '', companyId: '', companyContactEmail: '', initialTopUpPaid: false, isPrimaryOwner: false } });
  assert.match(platinum, /Company registration\/contact email/);
  assert.doesNotMatch(platinum, /A digital Gold card will be assigned automatically/);
});

test('calendar provides the Gold enrollment shortcut to owner and branch staff', () => {
  for (const role of ['owner', 'branch_manager', 'branch_receptionist']) {
    const html = render('calendar', 'en', {}, { dashboardUser: { role, branchIds: ['1'] } });
    assert.match(html, /aria-label="Enroll in Gold program"/);
  }
});

test('loyalty onboarding requests automatic assignment only for Gold and blocks duplicate submissions', async () => {
  const start = source.indexOf('  const onboardLoyaltyMember = async (event) => {');
  const end = source.indexOf('  const recordPlatinumTopUp = async () => {', start);
  assert.ok(start >= 0 && end > start);
  for (const [membershipType, saving, expectedAutoAssign] of [['gold', false, true], ['platinum', false, undefined], ['gold', true, undefined]]) {
    let request;
    const ignore = () => {};
    const submit = vm.runInNewContext(`${source.slice(start, end)}\nonboardLoyaltyMember`, {
      isOnboardingLoyaltyMember: saving,
      newLoyaltyMember: { membershipType, email: 'member@example.com', initialTopUpPaid: false },
      fetch: async (url, options) => {
        request = { url, body: JSON.parse(options.body) };
        return { ok: true, json: async () => ({ member: { membershipType, email: 'member@example.com' }, emailSent: true }) };
      },
      setIsOnboardingLoyaltyMember: ignore, setLoyaltyOnboardingError: ignore, setLoyaltyError: ignore,
      setLoyaltyNotice: ignore, setNewLoyaltyMember: ignore, setLoyaltyOnboardingSearch: ignore,
      setLoyaltyOnboardingType: ignore,
      loadLoyaltyDashboard: async () => {}, message: (value) => value, Number,
    });
    await submit({ preventDefault() {} });
    if (saving) assert.equal(request, undefined);
    else {
      assert.equal(request.url, '/api/booking?view=loyalty-member');
      assert.equal(request.body.autoAssignGoldCard, expectedAutoAssign);
      assert.equal(request.body.goldCardToken, undefined);
    }
  }
});

test('Gold onboarding records configured dates only when payment is confirmed', async () => {
  const start = source.indexOf('  const onboardLoyaltyMember = async (event) => {');
  const end = source.indexOf('  const recordPlatinumTopUp = async () => {', start);
  for (const paymentConfirmed of [false, true]) {
    let body;
    const ignore = () => {};
    const submit = vm.runInNewContext(`${source.slice(start, end)}\nonboardLoyaltyMember`, {
      isOnboardingLoyaltyMember: false, membershipDateAfterMonths,
      newLoyaltyMember: { membershipType: 'gold', email: 'member@example.com', paidFrom: '2026-12-21', paymentConfirmed },
      loyaltySettings: { membershipPlans: { gold: { durationMonths: 6 } } },
      fetch: async (_url, options) => {
        body = JSON.parse(options.body);
        return { ok: true, json: async () => ({ member: { membershipType: 'gold', email: 'member@example.com' }, emailSent: true }) };
      },
      setIsOnboardingLoyaltyMember: ignore, setLoyaltyOnboardingError: ignore, setLoyaltyError: ignore,
      setLoyaltyNotice: ignore, setNewLoyaltyMember: ignore, setLoyaltyOnboardingSearch: ignore,
      setLoyaltyOnboardingType: ignore, loadLoyaltyDashboard: async () => {}, message: (value) => value, Number,
    });
    await submit({ preventDefault() {} });
    assert.equal(body.paidFrom, paymentConfirmed ? '2026-12-21' : '');
    assert.equal(body.paidThrough, paymentConfirmed ? '2027-06-20' : '');
  }
});

test('Platinum enrollment preserves the existing company contact before defaulting to the owner', () => {
  const api = readFileSync(new URL('../api/booking.js', import.meta.url), 'utf8');
  const start = api.indexOf("      if (membershipType === 'platinum' && !companyContactEmail) {");
  const end = api.indexOf("      if (membershipType === 'platinum' && initialTopUpPaid", start);
  assert.ok(start >= 0 && end > start);
  const resolveContact = (options) => vm.runInNewContext(`${api.slice(start, end)}\ncompanyContactEmail`, {
    membershipType: 'platinum', companyContactEmail: '', organization: 'Example Company',
    rows: [['header'], ['old@example.com', '', '', '', '', 'platinum', 'Example Company', '', '', 'office@example.com']],
    email: 'owner@example.com', isPrimaryOwner: true,
    normalizeLoyaltyEmail: (value) => String(value || '').trim().toLowerCase(),
    ...options,
  });
  assert.equal(resolveContact({}), 'office@example.com');
  assert.equal(resolveContact({ rows: [['header']] }), 'owner@example.com');
  assert.equal(resolveContact({ companyContactEmail: 'different@example.com' }), 'different@example.com');
  assert.equal(resolveContact({ rows: [['header']], isPrimaryOwner: false }), '');
});

test('nested saved notices re-render in either language without translating customer identifiers', () => {
  const notice = message('{value0}{value1}{value2}', {
    value0: message('{value0} points awarded to {value1}', { value0: 50, value1: 'Jane English' }),
    value1: '.',
    value2: message(' Loyalty balance email sent.'),
  });
  assert.equal(translateText(notice, 'en'), '50 points awarded to Jane English. Loyalty balance email sent.');
  assert.equal(translateText(notice, 'th'), 'ให้ 50 แต้มแก่ Jane English. ส่งอีเมลยอดสะสมแต้มแล้ว');
  assert.equal(translateText(notice, 'en'), '50 points awarded to Jane English. Loyalty balance email sent.');
  assert.match(render('loyalty', 'th', { loyaltyNotice: notice }), /ให้ 50 แต้มแก่ Jane English/);
});

test('sign-out and sign-in remain Thai inside the shared dashboard language provider', () => {
  const gate = ast.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === 'AdminGate');
  activeStates = stateNames(gate);
  fixtures = { dashboardUser: { role: 'owner' }, isCheckingSession: false };
  stateIndex = 0;
  const authenticated = renderToStaticMarkup(React.createElement(LanguageProvider, { language: 'th' },
    React.createElement(AdminGate, null, React.createElement('div', null, 'User content'))));
  assert.match(authenticated, /ออกจากระบบ/);
  assert.match(authenticated, /ลืมอุปกรณ์นี้และออกจากระบบ/);
  fixtures = { isCheckingSession: false };
  stateIndex = 0;
  const login = renderToStaticMarkup(React.createElement(LanguageProvider, { language: 'th' },
    React.createElement(AdminGate, null, React.createElement('div'))));
  assert.match(login, /เข้าสู่แผงควบคุม/);
  assert.match(login, /ใส่รหัสผ่านของคุณ/);
});

test('device registration is optional on the OTP step and localized', () => {
  activeStates = stateNames(ast.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === 'AdminGate'));
  for (const language of ['en', 'th']) {
    fixtures = { isCheckingSession: false, challengeId: 'challenge', email: 'staff@example.com' };
    stateIndex = 0;
    const html = renderToStaticMarkup(React.createElement(LanguageProvider, { language },
      React.createElement(AdminGate, null, React.createElement('div'))));
    assert.match(html, /type="checkbox"/);
    assert.doesNotMatch(html, /type="checkbox"[^>]*(?:checked|required)/);
    assert.match(html, language === 'en' ? /Remember this device for 90 days/ : /จดจำอุปกรณ์นี้เป็นเวลา 90 วัน/);
    assert.match(html, language === 'en' ? /Do not use on shared devices/ : /ห้ามใช้กับอุปกรณ์ที่ใช้ร่วมกัน/);
  }
});

test('login submits device consent only during OTP verification and supports both sign-out actions', async () => {
  const gate = ast.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === 'AdminGate');
  let submit;
  function visit(node) {
    if (ts.isJsxAttribute(node) && node.name.text === 'onSubmit') submit = node.initializer.expression;
    ts.forEachChild(node, visit);
  }
  visit(gate);
  const signOut = gate.body.statements.flatMap((statement) =>
    ts.isVariableStatement(statement) ? [...statement.declarationList.declarations] : [])
    .find((node) => node.name.getText(ast) === 'signOut').initializer;
  const requests = [];
  const context = vm.createContext({
    setupMode: false, challengeId: '', email: 'staff@example.com', password: 'password',
    otpCode: '123456', rememberDevice: false,
    fetch: async (url, options) => {
      requests.push({ url, body: JSON.parse(options.body) });
      return { ok: true, json: async () => ({ user: { role: 'owner' } }) };
    },
    setIsSigningIn() {}, setError(value) { assert.equal(value, ''); },
    setSuccessMessage() {}, setDashboardUser() {}, setPassword() {}, setOtpCode() {},
    setChallengeId() {}, setEmail() {}, setSetupMode() {}, setRememberDevice() {},
  });
  vm.runInContext(ts.transpileModule(`const submit = ${submit.getText(ast)}; const signOut = ${signOut.getText(ast)};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText, context);
  await vm.runInContext('submit({ preventDefault() {} })', context);
  assert.deepEqual(requests.at(-1), {
    url: '/api/booking?view=owner-login', body: { email: 'staff@example.com', password: 'password' },
  });
  context.challengeId = 'challenge';
  for (const consent of [false, true]) {
    context.rememberDevice = consent;
    await vm.runInContext('submit({ preventDefault() {} })', context);
    assert.deepEqual(requests.at(-1), {
      url: '/api/booking?view=owner-verify',
      body: { challengeId: 'challenge', code: '123456', rememberDevice: consent },
    });
  }
  await vm.runInContext('signOut()', context);
  assert.deepEqual(requests.at(-1).body, { forgetDevice: false });
  await vm.runInContext('signOut(true)', context);
  assert.deepEqual(requests.at(-1), {
    url: '/api/booking?view=owner-logout', body: { forgetDevice: true },
  });
});

test('printable receipt follows Thai labels, preserves amounts and escapes customer content', () => {
  const declaration = portal.body.statements.flatMap((statement) => ts.isVariableStatement(statement) ? [...statement.declarationList.declarations] : [])
    .find((node) => node.name.getText(ast) === 'printIssuedReceipt');
  let html = '';
  const popup = {
    document: {
      write(value) { html += value; },
      querySelector() { return { insertAdjacentHTML(position, value) { html += value; } }; },
      close() {},
    },
    focus() {},
  };
  const compiled = ts.transpileModule(`const print = ${declaration.initializer.getText(ast)};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const context = vm.createContext({ window: { open: () => popup }, tr: createTranslator('th'), lang: 'th', locale: 'th-TH', setReceiptError() {} });
  vm.runInContext(compiled, context);
  context.receiptData = {
    booking: { ...booking, customerName: '<Jane & English>', paymentOption: 'cash' },
    receipt: { number: 'R-1', issuedAt: '2026-10-10', subtotal: 95, total: 96.05, tax: 11.05,
      taxLabel: 'HST (13%)', manualDiscount: 10, loyaltyDiscount: 0, membershipDiscountAmount: 0, overpaymentAmount: 0 },
    businessProfile: { businessName: 'Original Company', legalName: 'Original Company', address: 'Toronto', phone: '437-555-0101', email: 'clinic@example.com' },
  };
  vm.runInContext('print(receiptData);', context);
  assert.match(html, /lang="th"/);
  assert.match(html, /ใบเสร็จรับเงิน/);
  assert.match(html, /ส่วนลดที่พนักงานกำหนด/);
  assert.match(html, /พิมพ์ใบเสร็จ/);
  assert.match(html, /&lt;Jane &amp; English&gt;/);
  assert.match(html, /\$96\.05/);
  assert.doesNotMatch(html, /<Jane|Keep this staff note/);
});
