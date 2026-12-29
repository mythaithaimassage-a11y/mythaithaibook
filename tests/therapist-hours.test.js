import assert from 'node:assert/strict';
import test from 'node:test';
import { getAssignedTherapistNames, summarizeTherapistHours } from '../lib/therapist-hours.js';

const therapists = [{ name: 'Noi' }, { name: 'Tanya' }, { name: 'Smith, Alex' }];

test('resolves multiple assigned therapists without splitting commas inside therapist names', () => {
  assert.deepEqual(getAssignedTherapistNames('Noi, Tanya', therapists), ['Noi', 'Tanya']);
  assert.deepEqual(getAssignedTherapistNames('Smith, Alex', therapists), ['Smith, Alex']);
});

test('credits the full appointment duration separately to each assigned therapist', () => {
  const summary = summarizeTherapistHours([{
    therapistName: 'Noi, Tanya',
    durationMinutes: 90,
    branchName: 'Mississauga Central',
  }], therapists);

  assert.deepEqual(summary.map(({ name, minutes, count, branches }) => ({
    name,
    minutes,
    count,
    branches: [...branches],
  })), [
    { name: 'Noi', minutes: 90, count: 1, branches: ['Mississauga Central'] },
    { name: 'Tanya', minutes: 90, count: 1, branches: ['Mississauga Central'] },
  ]);
});

test('keeps unassigned bookings in the summary', () => {
  const summary = summarizeTherapistHours([{ therapistName: '', durationMinutes: 60 }], therapists);
  assert.deepEqual(summary.map(({ name, minutes, count }) => ({ name, minutes, count })), [
    { name: 'Unassigned', minutes: 60, count: 1 },
  ]);
});
