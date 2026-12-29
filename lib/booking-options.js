export const BOOKING_DEPOSIT_AMOUNT = 10;
export const AVAILABLE_TIMES = Array.from({ length: 51 }, (_, index) => {
  const minutes = 8 * 60 + 30 + index * 15;
  const hour = Math.floor(minutes / 60);
  return `${String(hour % 12 || 12).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')} ${hour < 12 ? 'AM' : 'PM'}`;
});
export const BUSINESS_WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const invalidHours = (message) => Object.assign(new Error(message), { statusCode: 400 });
const clockMinutes = (value) => {
  if (typeof value !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) return NaN;
  const [hour, minute] = value.split(':').map(Number);
  return hour * 60 + minute;
};
export function defaultBusinessHours() {
  return Object.fromEntries(BUSINESS_WEEKDAYS.map((day) => [day, { closed: false, open: '08:30', close: '21:00' }]));
}
export function validateBusinessHours(hours) {
  if (hours === undefined) return defaultBusinessHours();
  if (!hours || typeof hours !== 'object' || Array.isArray(hours) ||
      Object.keys(hours).length !== 7 || BUSINESS_WEEKDAYS.some((day) => !Object.hasOwn(hours, day))) {
    throw invalidHours('Set business hours for all seven days.');
  }
  return Object.fromEntries(BUSINESS_WEEKDAYS.map((day) => {
    const entry = hours[day];
    const open = clockMinutes(entry?.open), close = clockMinutes(entry?.close);
    if (typeof entry?.closed !== 'boolean' || !Number.isFinite(open) || !Number.isFinite(close) ||
        open % 15 || close % 15 || close <= open) {
      throw invalidHours('Choose valid opening and closing times in 15-minute intervals, with closing after opening.');
    }
    return [day, { closed: entry.closed, open: entry.open, close: entry.close }];
  }));
}
export function businessHoursForDate(branch, date) {
  const parsed = new Date(`${date}T12:00:00Z`);
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      !Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw invalidHours('Choose a valid appointment date.');
  }
  const day = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][parsed.getUTCDay()];
  return validateBusinessHours(branch?.businessHours)[day];
}
export function appointmentTimeMinutes(time) {
  const match = /^(0[1-9]|1[0-2]):([0-5]\d) (AM|PM)$/.exec(time);
  if (!match || Number(match[2]) % 15) throw invalidHours('Choose a valid appointment time in 15-minute intervals.');
  return Number(match[1]) % 12 * 60 + Number(match[2]) + (match[3] === 'PM' ? 720 : 0);
}
export function appointmentTimeLabel(minutes) {
  const hour = Math.floor(minutes / 60);
  return `${String(hour % 12 || 12).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')} ${hour < 12 ? 'AM' : 'PM'}`;
}
export function branchAppointmentTimes(branch, date, duration = 60) {
  const hours = businessHoursForDate(branch, date);
  if (!Number.isInteger(duration) || duration <= 0 || duration > 1440) throw invalidHours('Choose a service with a valid duration.');
  if (hours.closed) return [];
  const open = Math.max(clockMinutes(hours.open), 8 * 60 + 30);
  const close = Math.min(clockMinutes(hours.close), 21 * 60);
  const lastStart = Math.min(close - 60, close - duration);
  return Array.from({ length: Math.max(0, Math.floor((lastStart - open) / 15) + 1) }, (_, index) => appointmentTimeLabel(open + index * 15));
}

export function dashboardAppointmentTimes(duration = 60) {
  if (!Number.isInteger(duration) || duration <= 0 || duration > 1440) throw invalidHours('Choose a service with a valid duration.');
  const firstMinute = 8 * 60 + 30;
  const lastMinute = Math.min(21 * 60, 1440 - duration);
  return Array.from({ length: Math.max(0, Math.floor((lastMinute - firstMinute) / 15) + 1) }, (_, index) => appointmentTimeLabel(firstMinute + index * 15));
}

export function validateDashboardAppointmentTime(time, duration = 60) {
  appointmentTimeMinutes(time);
  if (!dashboardAppointmentTimes(duration).includes(time)) {
    throw invalidHours('Choose an appointment time that finishes within the selected day.');
  }
}

export function branchPaymentOptions(branch) {
  const legacyOnline = branch?.collectsDeposit !== false;
  return {
    clinic: branch?.allowClinicPayment ?? !legacyOnline,
    deposit: branch?.allowDepositPayment ?? legacyOnline,
    full: branch?.allowFullPayment ?? legacyOnline,
  };
}

export function validateBranchPaymentOptions(branch) {
  const options = branchPaymentOptions(branch);
  if (Object.values(options).some((value) => typeof value !== 'boolean')) {
    throw new Error('Branch payment options must be enabled or disabled.');
  }
  if (!Object.values(options).some(Boolean)) {
    throw new Error(`Enable at least one payment option for ${branch?.name || 'each branch'}.`);
  }
  return options;
}

export function isSessionPackageService(name) {
  const text = String(name || '');
  if (/\b(?:(?:[2-9]|[1-9]\d+)\s*(?:sessions?|visits?)\b|\d+\s*x\s*(?:[2-9]|[1-9]\d+)\b)/i.test(text)) return true;
  return /\b(?:package|bundle)\b/i.test(text) &&
    (!/\bcouple\b/i.test(text) || /\b(?:pre[\s-]?paid|\d+\s*(?:x\b|sessions?\b))/i.test(text));
}

export function bookingCategories(services) {
  return ['All', ...new Set(services
    .filter((service) => service.active !== false && !isSessionPackageService(service.name) && !/hot stone add-?on/i.test(service.name || ''))
    .map((service) => String(service.category || '').trim())
    .filter(Boolean))];
}

export function validateAppointmentTime(time, branch, date, duration = 60) {
  if (date !== undefined) {
    appointmentTimeMinutes(time);
    if (!branchAppointmentTimes(branch, date, duration).includes(time)) {
      throw invalidHours('Choose a time during branch business hours. Appointments must start at least one hour before closing and finish by closing.');
    }
  } else if (!AVAILABLE_TIMES.includes(time)) {
    throw new Error('Choose an appointment time from 08:30 AM to 09:00 PM in 15-minute intervals.');
  }
}
