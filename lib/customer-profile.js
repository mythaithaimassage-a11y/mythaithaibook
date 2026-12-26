export function customerIdentity(input = {}) {
  const { email = '', phone = '' } = input || {};
  const normalizedEmail = String(email).trim().toLowerCase();
  const normalizedPhone = String(phone).replace(/\D/g, '');
  if (normalizedEmail) {
    if (normalizedEmail.length > 254 || !/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(normalizedEmail)) {
      throw Object.assign(new Error('Enter a valid customer email address.'), { statusCode: 400 });
    }
    return `email:${normalizedEmail}`;
  }
  if (normalizedPhone.length < 7 || normalizedPhone.length > 40) {
    throw Object.assign(new Error('An email address or phone number is required.'), { statusCode: 400 });
  }
  return `phone:${normalizedPhone}`;
}

export function customerProfileAccess(rows, identity, branches) {
  if (branches === null) return true;
  return rows.some((row) => {
    if (!row[0] || row[0] === 'Booking ID' || !branches.has(String(row[4] || '').trim().toLowerCase())) return false;
    if (identity.startsWith('email:')) return String(row[3] || '').trim().toLowerCase() === identity.slice(6);
    return String(row[2] || '').replace(/\D/g, '') === identity.slice(6);
  });
}

export function pastProfileVisits(visits, timeZone, now = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(now).map(({ type, value }) => [type, value]));
  const today = `${parts.year}-${parts.month}-${parts.day}`;
  const currentMinutes = Number(parts.hour) * 60 + Number(parts.minute);
  return visits.filter((visit) => {
    if (/cancel|no[\s-]*show/i.test(visit.status || '') || !/^\d{4}-\d{2}-\d{2}$/.test(visit.date)) return false;
    const date = new Date(`${visit.date}T00:00:00Z`);
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== visit.date) return false;
    if (visit.date < today) return true;
    if (visit.date !== today) return false;
    const match = /^(\d{1,2}):(\d{2})\s*(AM|PM)?$/i.exec(String(visit.time || '').trim());
    if (!match) return false;
    let hours = Number(match[1]);
    const minutes = Number(match[2]);
    if (minutes > 59 || (match[3] ? hours < 1 || hours > 12 : hours > 23)) return false;
    if (match[3]) hours = hours % 12 + (match[3].toUpperCase() === 'PM' ? 12 : 0);
    return hours * 60 + minutes < currentMinutes;
  });
}

export async function ensureCustomerProfileTable(bigquery, datasetId, tableId, historyTableId) {
  const dataset = bigquery.dataset(datasetId);
  const tables = [[tableId, [
      { name: 'identity', type: 'STRING' },
      { name: 'note', type: 'STRING' },
      { name: 'active', type: 'BOOL' },
      { name: 'version', type: 'STRING' },
      { name: 'updated_at', type: 'STRING' },
      { name: 'updated_by', type: 'STRING' },
    ]], [historyTableId, [
      { name: 'identity', type: 'STRING' },
      { name: 'note', type: 'STRING' },
      { name: 'removed_at', type: 'STRING' },
      { name: 'removed_by', type: 'STRING' },
    ]]];
  for (const [id, schema] of tables) {
    if (!id) continue;
    const table = dataset.table(id);
    const [exists] = await table.exists();
    if (exists) continue;
    try {
      await dataset.createTable(id, { schema });
    } catch (error) {
      const [existsNow] = await table.exists();
      if (!existsNow) throw error;
    }
  }
}
