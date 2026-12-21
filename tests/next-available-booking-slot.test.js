import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import React from 'react';
import { createTsLoader } from './helpers/load-ts-module.js';

function loadAvailabilityHook(fetch) {
  let state;
  let initialized = false;
  let effectDependencies;
  let cleanup;
  const react = {
    useState(initial) {
      if (!initialized) {
        state = typeof initial === 'function' ? initial() : initial;
        initialized = true;
      }
      return [state, (next) => { state = typeof next === 'function' ? next(state) : next; }];
    },
    useEffect(callback, dependencies) {
      if (!effectDependencies || dependencies.some((value, index) => value !== effectDependencies[index])) {
        cleanup?.();
        effectDependencies = dependencies;
        cleanup = callback();
      }
    },
  };
  const source = readFileSync(new URL('../src/useTherapistAvailability.ts', import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, {
    fileName: 'useTherapistAvailability.ts',
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(compiled, {
    exports: module.exports,
    require(specifier) {
      if (specifier === 'react') return react;
      if (specifier === '../lib/booking-options.js') {
        return { branchAppointmentTimes: (_branch, date) => date === '2026-10-12' ? [] : ['10:00 AM', '10:15 AM'] };
      }
      if (specifier === '../lib/work-schedule.js') return { isTherapistScheduledAtBranch: () => true };
      throw new Error(`Unexpected import: ${specifier}`);
    },
    fetch,
    URLSearchParams,
    AbortController,
  });
  return { useNextAvailableBookingSlot: module.exports.useNextAvailableBookingSlot };
}

test('next available search skips closed dates and returns the earliest eligible slot', async () => {
  const requests = [];
  const { useNextAvailableBookingSlot } = loadAvailabilityHook(async (url) => {
    const query = new URL(url, 'https://booking.example').searchParams;
    requests.push({ date: query.get('date'), times: JSON.parse(query.get('times')) });
    return {
      ok: true,
      json: async () => ({
        therapistIdsByTime: {
          '10:00 AM': [],
          '10:15 AM': ['therapist-1'],
        },
        unassignedTherapistCountByTime: {
          '10:00 AM': 0,
          '10:15 AM': 0,
        },
      }),
    };
  });

  test('next available search accepts anonymous therapist capacity without disclosing a therapist ID', async () => {
    const { useNextAvailableBookingSlot } = loadAvailabilityHook(async () => ({
      ok: true,
      json: async () => ({
        therapistIdsByTime: { '10:00 AM': [] },
        unassignedTherapistCountByTime: { '10:00 AM': 1 },
      }),
    }));
    const request = {
      branch: { id: 1 },
      date: '2026-10-11',
      durationMinutes: 60,
      isRmt: false,
      therapistCount: 1,
      enabled: true,
      therapists: [{ id: 'therapist-1', branches: [1] }],
    };
    useNextAvailableBookingSlot(request);
    await new Promise((resolve) => setImmediate(resolve));
    const result = useNextAvailableBookingSlot(request);
    assert.equal(result.slot.date, '2026-10-13');
    assert.equal(result.slot.time, '10:00 AM');
  });
  const request = {
    branch: { id: 1 },
    date: '2026-10-11',
    durationMinutes: 60,
    isRmt: false,
    therapistCount: 1,
    enabled: true,
    therapists: [{ id: 'therapist-1', branches: [1] }],
  };
  useNextAvailableBookingSlot(request);
  await new Promise((resolve) => setImmediate(resolve));
  const result = useNextAvailableBookingSlot(request);
  assert.deepEqual(requests, [{ date: '2026-10-13', times: ['10:00 AM', '10:15 AM'] }]);
  assert.equal(result.slot.date, '2026-10-13');
  assert.equal(result.slot.time, '10:15 AM');
  assert.equal(result.loading, false);
  assert.equal(result.error, '');
});

test('the next available date lets customers choose a different time before continuing', () => {
  const appPath = new URL('../src/App.tsx', import.meta.url).pathname;
  const source = readFileSync(appPath, 'utf8');
  const ast = ts.createSourceFile(appPath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const portal = ast.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === 'CustomerPortal');
  const names = portal.body.statements.flatMap((statement) => {
    if (!ts.isVariableStatement(statement)) return [];
    return statement.declarationList.declarations.flatMap((declaration) => {
      if (!ts.isCallExpression(declaration.initializer)) return [];
      if (declaration.initializer.expression.getText(ast) === 'useBusinessBranding') {
        return ['brandingName', 'brandingPhoto', 'brandingHistory', 'brandingError'];
      }
      return declaration.initializer.expression.getText(ast) === 'useState' ? [declaration.name.elements[0].name.text] : [];
    });
  });
  const branch = { id: 1, name: 'Branch' };
  const service = { id: 1, name: 'Massage', duration: 60, price: 95 };
  const values = { step: 2 };
  let index = 0;
  const load = createTsLoader({
    react: {
      ...React,
      useState(initial) {
        const name = names[index++];
        if (!Object.hasOwn(values, name)) {
          values[name] = typeof initial === 'function' ? initial() : initial;
          if (name === 'bookingData') values[name] = {
            ...values[name], service, date: '2026-12-21', time: '10:00 AM',
            therapist: { id: 1 }, therapist2: { id: 2 },
          };
        }
        return [values[name], (next) => { values[name] = typeof next === 'function' ? next(values[name]) : next; }];
      },
      useEffect() {}, useMemo: (compute) => compute(), useRef: (current) => ({ current }),
    },
    './localization': { useTranslation: () => ({ translate: (text) => text, locale: 'en-CA' }) },
    './useTherapistAvailability': {
      __esModule: true,
      default: () => ({}),
      useBookingSlotAvailability: ({ date }) => ({
        loading: false, error: '', therapistIdsByTime: {},
        unassignedTherapistCountByTime: date === '2026-12-22' ? { '10:00 AM': 1, '10:15 AM': 1 } : {},
      }),
      useNextAvailableBookingSlot: () => ({ loading: false, error: '', slot: { date: '2026-12-22', time: '10:00 AM' } }),
    },
  });
  const { CustomerPortal } = load(appPath, '\nexport { CustomerPortal };\n');
  const render = () => {
    index = 0;
    return CustomerPortal({ branches: [branch], services: [service], therapists: [], onNewBooking() {} });
  };
  const find = (node, predicate) => {
    if (!node || typeof node !== 'object') return undefined;
    if (Array.isArray(node)) return node.map((child) => find(child, predicate)).find(Boolean);
    if (predicate(node)) return node;
    return find(node.props?.children, predicate);
  };
  const button = (tree, text) => find(tree, (node) => node.type === 'button' && node.props.children === text);
  const suggestion = button(render(), 'See available times');
  assert.ok(suggestion, 'Customers can browse the suggested date');
  suggestion.props.onClick();
  assert.equal(values.bookingData.date, '2026-12-22');
  assert.equal(values.bookingData.time, null);
  assert.equal(values.bookingData.therapist, null);
  assert.equal(values.bookingData.therapist2, null);
  assert.equal(values.step, 2, 'The booking does not advance automatically');
  const options = render();
  assert.ok(button(options, '10:00 AM'));
  const laterTime = button(options, '10:15 AM');
  assert.ok(laterTime, 'Other available times on that date are offered');
  laterTime.props.onClick();
  assert.equal(values.bookingData.time, '10:15 AM');
  assert.equal(values.step, 2);
});
