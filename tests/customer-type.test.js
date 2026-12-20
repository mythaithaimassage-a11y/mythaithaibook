import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import React from 'react';
import { customerTypeForBooking } from '../lib/customer-type.js';
import { createTsLoader } from './helpers/load-ts-module.js';

test('marks a customer as new when no matching email or phone exists', () => {
  const booking = { id: 'new', email: 'person@example.com', phone: '416-555-0192' };
  assert.equal(customerTypeForBooking(booking, []), 'new');
});

test('marks matching email addresses as returning, case-insensitively', () => {
  const booking = { id: 'current', email: 'PERSON@example.com', phone: '' };
  const existing = [{ id: 'past', email: 'person@example.com', phone: '' }];
  assert.equal(customerTypeForBooking(booking, existing), 'returning');
});

test('marks matching phone numbers as returning despite formatting differences', () => {
  const booking = { id: 'current', email: '', phone: '+1 (416) 555-0192' };
  const existing = [{ id: 'past', email: '', phone: '416.555.0192' }];
  assert.equal(customerTypeForBooking(booking, existing), 'returning');
});

test('does not classify a booking without contact details or match it to itself', () => {
  assert.equal(customerTypeForBooking({ id: 'current', email: '', phone: '' }, []), null);
  assert.equal(customerTypeForBooking(
    { id: 'current', email: 'person@example.com', phone: '' },
    [{ id: 'current', email: 'person@example.com', phone: '' }],
  ), 'new');
});

test('appointment details display the customer type returned by the calendar API', () => {
  const api = readFileSync(new URL('../api/booking.js', import.meta.url), 'utf8');
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  assert.match(api, /customerType: customerTypeForBooking\(booking, customerIdentityBookings\)/);
  assert.match(app, /selectedCalendarEvent\.booking\?\.customerType/);
  assert.match(app, /"Returning customer" : "New customer"/);
});

test('returning customer snapshot keeps values accessible and opens history and dashboard', () => {
  const data = {
    statement: { visits: [{ date: '2026-12-20', therapistName: 'TUN', package: { balance: 3 } }, { date: '2026-11-07' }], totalAmount: 310.75, totalPaid: 610.20 },
    engagement: { loyalty: '', marketing: '', reviewRequestedAt: '' },
  };
  const values = [data, false, false, false];
  let index = 0;
  const Visits = () => null;
  const load = createTsLoader({
    react: { ...React, useState(initial) { const stateIndex = index++; if (values[stateIndex] === undefined) values[stateIndex] = initial; return [values[stateIndex], (value) => { values[stateIndex] = typeof value === 'function' ? value(values[stateIndex]) : value; }]; }, useEffect() {}, useRef: (current) => ({ current }) },
    './localization': { useTranslation: () => ({ translate: (text) => text }) },
    './CustomerVisits': { __esModule: true, default: Visits },
  });
  const { default: CustomerSnapshot } = load(new URL('../src/CustomerSnapshot.tsx', import.meta.url).pathname);
  const walk = (node, predicate) => {
    if (!node || typeof node !== 'object') return undefined;
    if (Array.isArray(node)) return node.map((child) => walk(child, predicate)).find(Boolean);
    return predicate(node) ? node : walk(node.props?.children, predicate);
  };
  const tree = () => { index = 0; return CustomerSnapshot({ customerName: 'Customer', email: 'member@example.com', phone: '', onPrintReceipt() {} }); };
  let root = tree();
  for (const label of ['Visits: 2 · last 2026-12-20', 'Last therapist: TUN', 'Total spent: $610.20', 'Package: 3 left', 'Loyalty: Not a member', 'Marketing: No consent', 'Review: Not requested']) {
    const tile = walk(root, (node) => node.props?.['aria-label'] === label);
    assert.ok(tile, label);
    assert.equal(tile.props.title, label);
  }
  let history = walk(root, (node) => node.props?.['aria-label'] === 'Receipt summary & visit history');
  assert.equal(history.props['aria-expanded'], false);
  assert.equal(history.props.title, 'Receipt summary & visit history');
  history.props.onClick();
  root = tree();
  history = walk(root, (node) => node.props?.['aria-label'] === 'Receipt summary & visit history');
  assert.equal(history.props['aria-expanded'], true);
  assert.ok(walk(root, (node) => node.type === Visits));
  walk(root, (node) => node.props?.['aria-label'] === 'Open full customer dashboard').props.onClick();
  root = tree();
  const dialog = walk(root, (node) => node.type === 'dialog');
  assert.ok(dialog);
  dialog.props.onClose();
  assert.equal(values[3], false);
});
