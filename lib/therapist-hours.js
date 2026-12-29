export function getAssignedTherapistNames(value, therapists) {
  let remaining = String(value || '').trim();
  const names = [...new Set(therapists.map((therapist) => String(therapist.name || '').trim()).filter(Boolean))]
    .sort((left, right) => right.length - left.length);
  const assigned = [];
  while (remaining) {
    const exactName = names.find((name) => name === remaining);
    if (exactName) return [...assigned, exactName];
    const match = names.find((name) => remaining.startsWith(`${name}, `));
    if (!match) return [...assigned, ...remaining.split(',').map((name) => name.trim()).filter(Boolean)];
    assigned.push(match);
    remaining = remaining.slice(match.length + 2).trim();
  }
  return assigned;
}

export function summarizeTherapistHours(bookings, therapists) {
  const byTherapist = new Map();
  bookings.forEach((booking) => {
    const names = getAssignedTherapistNames(booking.therapistName, therapists);
    (names.length ? names : ['Unassigned']).forEach((name) => {
      if (!byTherapist.has(name)) byTherapist.set(name, { name, minutes: 0, count: 0, branches: new Set() });
      const entry = byTherapist.get(name);
      entry.minutes += Number(booking.durationMinutes) || 0;
      entry.count += 1;
      if (booking.branchName) entry.branches.add(booking.branchName);
    });
  });
  return [...byTherapist.values()];
}
