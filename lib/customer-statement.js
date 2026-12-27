import { normalizeBookingTime, zonedBookingInstant } from './booking-edit.js';

const digits = (value) => String(value || '').replace(/\D/g, '');
const money = (value) => `$${(Math.round((Number(value) || 0) * 100) / 100).toFixed(2)}`;
const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[char]));

const round = (value) => Math.round((Number(value) || 0) * 100) / 100;

export function isPastStatementVisit(visit, timeZone, now = new Date()) {
  if (/cancel|no[\s-]*show/i.test(visit.status || '') || !/^\d{4}-\d{2}-\d{2}$/.test(visit.date || '')) return false;
  const date = new Date(`${visit.date}T00:00:00Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== visit.date) return false;
  const match = /^(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec(normalizeBookingTime(String(visit.time || '').trim()));
  const duration = Number(visit.durationMinutes);
  if (!match || Number(match[1]) < 1 || Number(match[1]) > 12 || Number(match[2]) > 59 || !Number.isFinite(duration) || duration <= 0) return false;
  const hour = Number(match[1]) % 12 + (match[3].toUpperCase() === 'PM' ? 12 : 0);
  const localStart = `${visit.date}T${String(hour).padStart(2, '0')}:${match[2]}:00`;
  try {
    return Date.parse(zonedBookingInstant(localStart, timeZone)) + duration * 60000 <= now.getTime();
  } catch (error) {
    if (error.statusCode === 400) return false;
    throw error;
  }
}

// A package purchase is shown as session 1 of N (a share of the package price, full payment recorded),
// and visits linked to a package show the session they used with nothing further to pay.
function packageView(row) {
  const service = String(row[5] || '');
  const total = Number(row[11]) || 0;
  const paid = Number(row[10]) || 0;
  let usage = null;
  try {
    const notes = String(row[14] || '');
    usage = notes.trim().startsWith('{') ? JSON.parse(notes).packageUsage : null;
  } catch { usage = null; }
  if (usage && Number.isFinite(Number(usage.remainingSessions))) {
    const sessions = Number(usage.totalSessions) || 4;
    const balance = Math.max(0, Number(usage.remainingSessions));
    return { number: Math.min(sessions, Math.max(1, Math.round(sessions - balance))), sessions, balance, total: Number(usage.allocatedTotal) || total, paid: 0 };
  }
  const purchase = /^Package:\s*\d+\s*min\s*x\s*(\d+)\s*Sessions/i.exec(service);
  if (purchase) {
    const sessions = Number(purchase[1]) || 4;
    return { number: 1, sessions, balance: sessions - 1, total: round(total / sessions), paid: paid > 0 ? paid : total };
  }
  return null;
}

// Booking columns: 0 id, 1 name, 2 phone, 3 email, 4 branch, 5 service, 6 therapist, 7 date, 8 time,
// 9 payment option, 10 paid, 11 total, 12 duration, 14 notes, 18 receipt number, 24 status.
export function customerStatement(rows, { email = '', phone = '' } = {}, branchNames = null) {
  const wantedEmail = String(email).trim().toLowerCase();
  const wantedPhone = digits(phone);
  if (!wantedEmail && wantedPhone.length < 7) throw Object.assign(new Error('An email address or phone number is required.'), { statusCode: 400 });
  const visits = rows
    .filter((row) => row[0] && row[0] !== 'Booking ID')
    .filter((row) => wantedEmail
      ? String(row[3] || '').trim().toLowerCase() === wantedEmail
      : digits(row[2]) === wantedPhone)
    .filter((row) => !branchNames || branchNames.has(String(row[4] || '').trim().toLowerCase()))
    .filter((row) => !/cancel/i.test(row[24] || ''))
    .map((row) => {
      const pkg = packageView(row);
      return {
      bookingId: row[0], customerName: row[1] || '', branchName: row[4] || '', serviceName: row[5] || '',
      therapistName: row[6] || '', date: row[7] || '', time: row[8] || '', paymentOption: row[9] || '',
      paid: pkg ? pkg.paid : Number(row[10]) || 0, total: pkg ? pkg.total : Number(row[11]) || 0, durationMinutes: Number(row[12]) || 0,
      receiptNumber: row[18] || '', status: row[24] || '',
      package: pkg ? { number: pkg.number, sessions: pkg.sessions, balance: pkg.balance } : null,
      };
    })
    .sort((a, b) => `${b.date} ${b.time}`.localeCompare(`${a.date} ${a.time}`));
  return {
    customerName: visits.find((visit) => visit.customerName)?.customerName || '',
    email: wantedEmail,
    visits,
    totalAmount: Math.round(visits.reduce((sum, visit) => sum + visit.total, 0) * 100) / 100,
    totalPaid: Math.round(visits.reduce((sum, visit) => sum + visit.paid, 0) * 100) / 100,
  };
}

export function statementEmail(statement, profile) {
  const business = profile.businessName || 'MY THAI THAI';
  const subject = `Your visit receipt summary - ${business}`;
  const text = [
    `Hello${statement.customerName ? ` ${statement.customerName}` : ''},`,
    '',
    `Here is a summary of your visits to ${business}:`,
    '',
    ...statement.visits.map((visit) => `${visit.date} ${visit.time} | ${visit.serviceName} | ${visit.therapistName || 'Therapist TBC'} | ${visit.package ? `Package session ${visit.package.number}/${visit.package.sessions} (${visit.package.balance} left) | ` : ''}${money(visit.total)} | Paid ${money(visit.paid)}${visit.receiptNumber ? ` | Receipt ${visit.receiptNumber}` : ''}`),
    '',
    `Total of ${statement.visits.length} visit(s): ${money(statement.totalAmount)} (paid ${money(statement.totalPaid)})`,
    '',
    'Thank you for choosing us.',
  ].join('\n');
  const rows = statement.visits.map((visit) => `<tr><td style="padding:8px;border-bottom:1px solid #e5ebe7">${escape(visit.date)}<br><small>${escape(visit.time)}</small></td><td style="padding:8px;border-bottom:1px solid #e5ebe7">${escape(visit.serviceName)}<br><small>${escape(visit.branchName)}${visit.package ? ` &middot; Session ${visit.package.number}/${visit.package.sessions} &middot; ${visit.package.balance} left` : ''}</small></td><td style="padding:8px;border-bottom:1px solid #e5ebe7">${escape(visit.therapistName || '-')}</td><td align="right" style="padding:8px;border-bottom:1px solid #e5ebe7">${money(visit.total)}<br><small>${escape(visit.receiptNumber)}</small></td><td align="right" style="padding:8px;border-bottom:1px solid #e5ebe7">${money(visit.paid)}</td></tr>`).join('');
  const html = `<!doctype html><html lang="en"><head><meta charset="UTF-8"><title>${escape(subject)}</title></head><body style="font-family:Arial,sans-serif;color:#17231e;max-width:680px;margin:0 auto;padding:24px"><h1 style="font-size:22px;margin:0">${escape(business)}</h1><p style="color:#65716b;margin:4px 0 20px">${escape(profile.address || '')} ${escape(profile.phone || '')}</p><h2 style="font-size:18px">Visit receipt summary</h2><p>Hello${statement.customerName ? ` ${escape(statement.customerName)}` : ''}, here is a summary of your visits.</p><table width="100%" cellspacing="0" cellpadding="0" style="font-size:14px;border-collapse:collapse"><thead><tr style="text-align:left;background:#eff6f3"><th style="padding:8px">Date</th><th style="padding:8px">Service</th><th style="padding:8px">Therapist</th><th align="right" style="padding:8px">Amount</th><th align="right" style="padding:8px">Paid</th></tr></thead><tbody>${rows}</tbody></table><p style="font-size:16px;font-weight:bold;border-top:2px solid #087765;padding-top:12px">${statement.visits.length} visit(s) &middot; Total ${money(statement.totalAmount)} &middot; Paid ${money(statement.totalPaid)}</p><p style="color:#65716b">Thank you for choosing us.</p></body></html>`;
  return { subject, text, html };
}

export function statementMimeMessage({ from, to, subject, text, html, boundary }) {
  const encode = (value) => Buffer.from(value).toString('base64').match(/.{1,76}/g).join('\r\n');
  return [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: =?UTF-8?B?${Buffer.from(subject).toString('base64')}?=`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    encode(text),
    `--${boundary}`,
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    encode(html),
    `--${boundary}--`,
  ].join('\r\n');
}
