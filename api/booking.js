import { google } from 'googleapis';
import { BigQuery } from '@google-cloud/bigquery';
import crypto from 'node:crypto';
import { createWixContactStore, prepareWixContacts } from '../lib/wix-contacts.js';
import { applyWixCataloguePrices, applyWixTherapistMappings, importWixBookings, prepareWixBookings } from '../lib/wix-bookings.js';
import { BOOKING_TABLE_FIELDS, LATER_BOOKING_COLUMNS } from '../lib/booking-schema.js';
import { bookingTaxTreatment, HST_RATE, isCashPayment, preTaxSubtotal, taxOn } from '../lib/booking-tax.js';
import { validateBookingNote } from '../lib/booking-note.js';
import { applyBookingDiscount, bookingDiscount, bookingEditVersion, normalizeBookingTime, staffBooking, validateBookingEdit, zonedBookingInstant } from '../lib/booking-edit.js';
import { priceGoldAppointment, goldCoupleIndividualService, goldCouplePriceNote, savedGoldCouplePrice } from '../lib/gold-appointment.js';
import { membershipDateAfterMonths } from '../lib/membership-dates.js';
import { createPackageStore, historicalPackageVisit, readPackageUsage, packageReceiptDetails } from '../lib/packages.js';
import { createBookingHistoryStore } from '../lib/booking-history.js';
import { syncWixCalendarBatch } from '../lib/wix-calendar.js';
import { searchBookingCustomers } from '../lib/customer-search.js';
import { customerIdentity, customerProfileAccess, pastProfileVisits, ensureCustomerProfileTable } from '../lib/customer-profile.js';
import { customerStatement, isPastStatementVisit, statementEmail, statementMimeMessage } from '../lib/customer-statement.js';
import { customerTypeForBooking } from '../lib/customer-type.js';
import { loyaltyCompanyDirectory } from '../lib/loyalty-companies.js';
import { isCoupleCandidate, branchesMatch } from '../lib/couple-pairing.js';
import { applySavedTherapistAliases, parseTherapistAliases, planTherapistRename, readTherapistAliases, renameTherapistBookingBatch, renameTherapistLabel, saveTherapistAlias } from '../lib/therapist-rename.js';
import { sendGmailMessage } from '../lib/gmail.js';
import { createCustomerEmailStore, createEmailTracking, createReminderTracking, customerCommunicationAccess, readCustomerEmails } from '../lib/customer-communications.js';
import { readReviewRequestReply, reviewEngagementForCustomer } from '../lib/review-requests.js';
import { validateBookingContact } from '../lib/booking-contact.js';
import { bookingAlertRecipients, deliverBookingAlerts, readBookingNotifications } from '../lib/booking-notifications.js';
import { bookingActivityRecord, ensureBookingActivityTable, insertBookingActivity, readBookingActivity } from '../lib/booking-activity.js';
import {
  collectAppointmentAlertCandidates,
  formatAppointmentReminderEmail,
  buildConfirmedOnTimeNotes,
  buildReminderSentNotes,
  isConfirmedOnTime,
  isReminderSent,
  isValidEmail,
} from '../lib/appointment-alerts.js';
import { BOOKING_DEPOSIT_AMOUNT, validateBranchPaymentOptions, validateAppointmentTime, validateDashboardAppointmentTime, validateBusinessHours, appointmentTimeMinutes, isSessionPackageService } from '../lib/booking-options.js';
import { validatePatientHistory, patientHistoryValues } from '../lib/patient-history.js';
import {
  DEFAULT_THERAPIST_END,
  DEFAULT_THERAPIST_START,
  defaultTherapistShift,
  intervalsOverlap,
  minutesOfDay,
  shiftCoversAppointment,
  validDate,
  validMonth,
} from '../lib/work-schedule.js';

// Body parsing is done manually (see readRawBody/parseRequestBody below) so the Square
// webhook handler can verify its HMAC signature against the exact raw request bytes;
// every other view still gets the same parsed `req.body` object it always has.
export const config = { api: { bodyParser: false }, maxDuration: 60 };

async function readRawBody(req, maxBytes = Infinity) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw Object.assign(new Error('Import request is too large. Split the CSV into smaller files.'), { statusCode: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const CALENDAR_TIME_ZONE = process.env.GOOGLE_CALENDAR_TIME_ZONE || 'America/Toronto';
const CALENDAR_OWNER_EMAIL = process.env.GOOGLE_CALENDAR_OWNER_EMAIL || 'mythaithaimassage@gmail.com';
const PRIMARY_CALENDAR_ID = process.env.GOOGLE_PRIMARY_CALENDAR_ID || CALENDAR_OWNER_EMAIL;
const GOOGLE_GMAIL_SENDER_EMAIL = process.env.GOOGLE_GMAIL_SENDER_EMAIL || '';
const GOOGLE_OAUTH_CLIENT_ID = process.env.GOOGLE_OAUTH_CLIENT_ID || '';
const GOOGLE_OAUTH_CLIENT_SECRET = process.env.GOOGLE_OAUTH_CLIENT_SECRET || '';
const GOOGLE_OAUTH_REFRESH_TOKEN = process.env.GOOGLE_OAUTH_REFRESH_TOKEN || '';
const GOOGLE_ADS_DEVELOPER_TOKEN = process.env.GOOGLE_ADS_DEVELOPER_TOKEN || '';
const GOOGLE_ADS_CUSTOMER_ID = process.env.GOOGLE_ADS_CUSTOMER_ID || '';
const GOOGLE_ADS_LOGIN_CUSTOMER_ID = process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID || '';
const GOOGLE_ADS_CLIENT_ID = process.env.GOOGLE_ADS_CLIENT_ID || '';
const GOOGLE_ADS_CLIENT_SECRET = process.env.GOOGLE_ADS_CLIENT_SECRET || '';
const GOOGLE_ADS_REFRESH_TOKEN = process.env.GOOGLE_ADS_REFRESH_TOKEN || '';
const GOOGLE_ADS_API_VERSION = process.env.GOOGLE_ADS_API_VERSION || 'v25';
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
const PATIENT_HISTORY_SPREADSHEET_ID = process.env.PATIENT_HISTORY_SPREADSHEET_ID || '1tNrhigAWrvAc6DiLi-W_NwG04bPiTZZEs6KwfYDUclA';
const THERAPIST_SESSION_SECRET = process.env.THERAPIST_SESSION_SECRET || '';
const THERAPIST_ACCOUNTS = process.env.THERAPIST_ACCOUNTS || '[]';
const OWNER_ADMIN_PASSWORD = process.env.OWNER_ADMIN_PASSWORD || '';
const OWNER_ADMIN_EMAIL = (process.env.OWNER_ADMIN_EMAIL || '').trim().toLowerCase();
const OWNER_ADMIN_SESSION_SECRET = process.env.OWNER_ADMIN_SESSION_SECRET || '';
const OWNER_INITIAL_SETUP_SECRET = process.env.OWNER_INITIAL_SETUP_SECRET || '';
const DASHBOARD_USERS_TABLE = 'dashboard_users';
const DASHBOARD_LOGIN_CHALLENGES_TABLE = 'dashboard_login_challenges';
const BRANCH_CONFIG_TABLE = 'branch_config';
const APPOINTMENT_CONFIG_TABLE = 'appointment_config';
const APPOINTMENT_CONFIG_TYPES = ['business_profile', 'services', 'therapists', 'work_schedule', 'unavailability', 'therapist_aliases'];
const APPOINTMENT_CONFIG_MIGRATION_KEY = 'migration_status';
const SQUARE_ACCESS_TOKEN = process.env.SQUARE_ACCESS_TOKEN || '';
const SQUARE_LOCATION_ID = process.env.SQUARE_LOCATION_ID || '';
const SQUARE_ENVIRONMENT = (process.env.SQUARE_ENVIRONMENT || 'production').toLowerCase() === 'sandbox' ? 'sandbox' : 'production';
const SQUARE_WEBHOOK_SIGNATURE_KEY = process.env.SQUARE_WEBHOOK_SIGNATURE_KEY || '';
const SQUARE_WEBHOOK_NOTIFICATION_URL = process.env.SQUARE_WEBHOOK_NOTIFICATION_URL || '';
const SQUARE_API_VERSION = '2024-08-21';
const GOOGLE_PLACES_API_KEY = process.env.GOOGLE_PLACES_API_KEY || '';
const GOOGLE_PLACE_ID = process.env.GOOGLE_PLACE_ID || '';
const BUSINESS_PROFILE_FIELDS = ['businessName', 'legalName', 'tagline', 'email', 'phone', 'website', 'address', 'taxRegistrationNumber', 'photoUrl', 'therapistBufferMinutes', 'minimumBookingNoticeMinutes', 'collectPatientHistoryOnBooking', 'packageCatalogue'];
const LEGACY_BUSINESS_PROFILE_FIELDS = ['businessName', 'tagline', 'email', 'phone', 'website', 'address'];
const DEFAULT_BUSINESS_PROFILE = {
  businessName: 'MY THAI THAI',
  legalName: '',
  tagline: 'Traditional Thai massage & wellness',
  email: 'mythaithaimassage@gmail.com',
  phone: '+1 437 848 4436',
  website: 'https://mythaithaimassage.com',
  address: 'Ontario, Canada',
  taxRegistrationNumber: '',
  photoUrl: '',
  therapistBufferMinutes: '15',
  minimumBookingNoticeMinutes: '15',
  collectPatientHistoryOnBooking: 'false',
  packageCatalogue: JSON.stringify([
    { name: 'Package: 60 min x 4 Sessions', duration: 60, price: 360, hotStonePrice: 40 },
    { name: 'Package: 90 min x 4 Sessions', duration: 90, price: 540, hotStonePrice: 40 },
  ]),
};

function normalizePackageCatalogue(value) {
  let list;
  try { list = typeof value === 'string' ? JSON.parse(value || '[]') : value; } catch { throw new Error('Package catalogue is not valid.'); }
  if (!Array.isArray(list) || list.length > 20) throw new Error('Package catalogue must list up to 20 packages.');
  return list.map((item) => {
    const name = String(item?.name || '').trim();
    const duration = Number(item?.duration);
    const price = Number(item?.price);
    const hotStonePrice = Number(item?.hotStonePrice ?? 0);
    if (!name || name.length > 120 || !Number.isInteger(duration) || duration < 15 || duration > 240 ||
        !Number.isFinite(price) || price <= 0 || price > 100000 || !Number.isFinite(hotStonePrice) || hotStonePrice < 0 || hotStonePrice > 10000) {
      throw new Error('Each package needs a name, a duration of 15-240 minutes, a price above 0 and a Hot Stone price of 0 or more.');
    }
    return { name, duration, price: Math.round(price * 100) / 100, hotStonePrice: Math.round(hotStonePrice * 100) / 100 };
  });
}
const BRANCH_FIELDS = ['ID', 'Name', 'Address', 'City', 'Phone', 'Active', 'Updated At', 'Collects Deposit', 'Allow Clinic Payment', 'Allow Deposit Payment', 'Allow Full Payment', 'Business Hours'];
const DEFAULT_BRANCHES = [
  { id: 1, name: 'Mississauga Central', address: '4310 Sherwoodtowne Blvd', city: 'Mississauga, ON', phone: '+1 437 848 4436', active: true },
];
const SERVICE_FIELDS = ['ID', 'Name', 'Category', 'Duration', 'Price', 'Deposit', 'Is RMT', 'Tax Rate', 'Description', 'Active', 'Updated At'];
const DEFAULT_SERVICES = [
  { id: 1, name: "Thai Traditional Massage (30 min)", category: "Thai Traditional", duration: 30, price: 60, deposit: 15, isRmt: false, taxRate: 0.13, description: "Deep Tissue Massage (No oil)", active: true },
  { id: 2, name: "Thai Traditional Massage (60 min)", category: "Thai Traditional", duration: 60, price: 95, deposit: 20, isRmt: false, taxRate: 0.13, description: "Deep Tissue Massage (No oil)", active: true },
  { id: 3, name: "Thai Traditional Massage (90 min)", category: "Thai Traditional", duration: 90, price: 140, deposit: 30, isRmt: false, taxRate: 0.13, description: "Deep Tissue Massage (No oil)", active: true },
  { id: 4, name: "Thai Traditional Massage - Couple (60 min)", category: "Thai Traditional", duration: 60, price: 185, deposit: 40, isRmt: false, taxRate: 0.13, description: "Deep Tissue Massage (No oil) for 2 people", active: true },
  { id: 5, name: "Thai Traditional Massage - Couple (90 min)", category: "Thai Traditional", duration: 90, price: 275, deposit: 50, isRmt: false, taxRate: 0.13, description: "Deep Tissue Massage (No oil) for 2 people", active: true },
  { id: 6, name: "Thai Combination Swedish (30 min)", category: "Thai Combo Swedish", duration: 30, price: 60, deposit: 15, isRmt: false, taxRate: 0.13, description: "Thai Massage + Swedish Massage", active: true },
  { id: 7, name: "Thai Combination Swedish (60 min)", category: "Thai Combo Swedish", duration: 60, price: 95, deposit: 20, isRmt: false, taxRate: 0.13, description: "Thai Massage + Swedish Massage", active: true },
  { id: 8, name: "Thai Combination Swedish (90 min)", category: "Thai Combo Swedish", duration: 90, price: 140, deposit: 30, isRmt: false, taxRate: 0.13, description: "Thai Massage + Swedish Massage", active: true },
  { id: 9, name: "Thai Combination Swedish - Couple (60 min)", category: "Thai Combo Swedish", duration: 60, price: 185, deposit: 40, isRmt: false, taxRate: 0.13, description: "Thai Massage + Swedish Massage for 2 people", active: true },
  { id: 10, name: "Thai Combination Swedish - Couple (90 min)", category: "Thai Combo Swedish", duration: 90, price: 275, deposit: 50, isRmt: false, taxRate: 0.13, description: "Thai Massage + Swedish Massage for 2 people", active: true },
  { id: 11, name: "Thai Combo Swedish + Hot Stone (60 min)", category: "Hot Stone Combo", duration: 60, price: 105, deposit: 25, isRmt: false, taxRate: 0.13, description: "Thai + Swedish + Hot Stone Massage", active: true },
  { id: 12, name: "Thai Combo Swedish + Hot Stone (90 min)", category: "Hot Stone Combo", duration: 90, price: 150, deposit: 35, isRmt: false, taxRate: 0.13, description: "Thai + Swedish + Hot Stone Massage", active: true },
  { id: 13, name: "Thai Combo Swedish + Hot Stone - Couple (60 min)", category: "Hot Stone Combo", duration: 60, price: 205, deposit: 45, isRmt: false, taxRate: 0.13, description: "Hot Stone Combo for 2 people", active: true },
  { id: 14, name: "Thai Combo Swedish + Hot Stone - Couple (90 min)", category: "Hot Stone Combo", duration: 90, price: 295, deposit: 60, isRmt: false, taxRate: 0.13, description: "Hot Stone Combo for 2 people", active: true },
  { id: 15, name: "Hot Stone Add-On", category: "Add-On & Packages", duration: 15, price: 15, deposit: 0, isRmt: false, taxRate: 0.13, description: "Add warm volcanic stones to any treatment", active: true },
  { id: 18, name: "Registered Massage Therapy (RMT 60 min)", category: "RMT Healthcare", duration: 60, price: 120, deposit: 30, isRmt: true, taxRate: 0.00, description: "Regulated Healthcare with Insurance Receipt", active: true },
  { id: 19, name: "Registered Massage Therapy (RMT 90 min)", category: "RMT Healthcare", duration: 90, price: 170, deposit: 40, isRmt: true, taxRate: 0.00, description: "Regulated Healthcare with Insurance Receipt", active: true },
  { id: 20, name: "Traditional Thai Acupuncture (60 min)", category: "RMT Healthcare", duration: 60, price: 110, deposit: 25, isRmt: true, taxRate: 0.00, description: "Certified Medical Acupuncture", active: true },
];
const THERAPIST_FIELDS = ['ID', 'Name', 'Bio', 'Rating', 'Thai Certified', 'RMT Certified', 'Branch IDs', 'Schedule', 'Active', 'Updated At'];
const WEEKDAY_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const DEFAULT_THERAPISTS = [
  { id: 1, name: 'TATA', bio: '10+ years traditional Wat Pho Thai technique experience', rating: 5, thaiCertified: true, rmtCertified: false, branches: [1, 2], schedule: {}, active: true },
  { id: 2, name: 'Tanya', bio: '10+ years traditional Thai Massage Therapist & Deep Tissue specialist', rating: 5, thaiCertified: true, rmtCertified: true, branches: [1, 3], schedule: {}, active: true },
  { id: 3, name: 'Noi', bio: 'Hot stone specialist and body stretch master', rating: 5, thaiCertified: true, rmtCertified: false, branches: [2, 4], schedule: {}, active: true },
  { id: 4, name: 'TUN', bio: 'Acupuncture practitioner and sports rehabilitation', rating: 5.0, thaiCertified: true, rmtCertified: true, branches: [1, 4], schedule: {}, active: true },
];

// Returns the weekday key ('sun'..'sat') for a YYYY-MM-DD date string, avoiding timezone shifts.
function weekdayKeyForDate(dateStr) {
  const parsed = new Date(`${String(dateStr || '').slice(0, 10)}T12:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return null;
  return WEEKDAY_KEYS[parsed.getUTCDay()];
}

// Determines whether a therapist works at a given branch on a given date, honouring a
// per-weekday rotation schedule when configured and falling back to their static branch list.
function isTherapistScheduledAtBranch(therapist, branchId, dateStr) {
  const targetBranchId = Number(branchId);
  const dayKey = weekdayKeyForDate(dateStr);
  if (therapist?.repeat?.mode === 'range' && WEEKDAY_KEYS.some((key) => therapist.schedule?.[key]) &&
      ((therapist.repeat.startDate && dateStr < therapist.repeat.startDate) || (therapist.repeat.endDate && dateStr > therapist.repeat.endDate))) return false;
  const scheduledBranch = dayKey ? therapist?.schedule?.[dayKey] : undefined;
  if (scheduledBranch !== undefined && scheduledBranch !== null && scheduledBranch !== '') {
    return Number(scheduledBranch) === targetBranchId;
  }
  const hasAnySchedule = therapist?.schedule && WEEKDAY_KEYS.some((key) => {
    const value = therapist.schedule[key];
    return value !== undefined && value !== null && value !== '';
  });
  if (hasAnySchedule) return false;
  return (therapist?.branches || []).map(Number).includes(targetBranchId);
}

const DEFAULT_LOYALTY_SETTINGS = {
  enabled: true,
  pointsPerSession: 100,
  redemptionPoints: 1000,
  redemptionDiscountPercent: 5,
  membershipPlans: {
    gold: { monthlyFee: 100, durationMonths: 2, discountPercent: 10, freeHotStonePerMonth: 1 },
    platinum: { topUpPrice: 1500, includedHours: 50, discountPercent: 30, hotStoneDiscount: 10, hotStoneSurcharge: 5 },
    silver: { monthlyFee: 250, discountPercent: 5, maxEmployees: 50 },
  },
  tiers: [
    { name: 'Member', threshold: 0 },
    { name: 'Silver', threshold: 500 },
    { name: 'Gold', threshold: 1500 },
  ],
};
const LOYALTY_SHEETS = {
  LoyaltySettings: ['Settings JSON', 'Updated At'],
  LoyaltyMembers: ['Email', 'Name', 'Phone', 'Enrolled At', 'Updated At', 'Membership Type', 'Organization', 'Paid Through', 'Company ID', 'Company Contact Email', 'Is Primary Contact', 'Paid From', 'Member ID'],
  LoyaltyLedger: ['Transaction ID', 'Email', 'Booking ID', 'Type', 'Points', 'Reward Value', 'Description', 'Created At', 'Hours', 'Receipt No.', 'Member ID'],
  LoyaltyCompanies: ['Organization', 'Company ID', 'Contact Email', 'Access Token', 'Created At', 'Updated At', 'Join Token'],
  LoyaltyGoldCards: ['Card ID', 'Token', 'Created At', 'Claimed At', 'Member Email', 'Status', 'Member ID'],
};
const MARKETING_CONTACT_HEADERS = [
  'Email',
  'Customer Name',
  'Status',
  'Consent At',
  'Consent Source',
  'Unsubscribe Token',
  'Unsubscribed At',
];
const MARKETING_SENDER_EMAIL = 'mythaithaimassage@gmail.com';

// --- BigQuery-backed booking records --------------------------------------
// Booking records (formerly rows in the Sheet1 tab) are stored in a proper,
// typed BigQuery table instead of an untyped spreadsheet. Every other data
// set (branches, services, therapists, loyalty, patient history, Square
// payments, marketing contacts) remains in Google Sheets and is unaffected.
//
// Date/time/timestamp fields are intentionally kept as STRING columns (not
// BigQuery DATE/TIMESTAMP types) because the rest of this file parses and
// formats them itself (parseBookingDateTime, ISO strings, "h:mm AM/PM", …).
// Storing them as plain strings preserves exact byte-for-byte compatibility
// with the existing parsing/formatting code and avoids the BigQuery client
// library's wrapper objects for temporal types leaking into the app.
const BIGQUERY_PROJECT_ID = process.env.BIGQUERY_PROJECT_ID || process.env.GOOGLE_CLOUD_PROJECT || '';
const BIGQUERY_DATASET_ID = process.env.BIGQUERY_DATASET || 'booking_system';
const BIGQUERY_BOOKINGS_TABLE = process.env.BIGQUERY_BOOKINGS_TABLE || 'bookings';
const BIGQUERY_CUSTOMER_PROFILES_TABLE = 'customer_profiles';
const BIGQUERY_CUSTOMER_MEMO_HISTORY_TABLE = 'customer_memo_history';

let customerProfilesTablePromise;
async function ensureCustomerProfiles(bigquery) {
  await ensureBookingsTable(bigquery);
  if (!customerProfilesTablePromise) {
    customerProfilesTablePromise = ensureCustomerProfileTable(bigquery, BIGQUERY_DATASET_ID, BIGQUERY_CUSTOMER_PROFILES_TABLE, BIGQUERY_CUSTOMER_MEMO_HISTORY_TABLE)
      .catch((error) => { customerProfilesTablePromise = null; throw error; });
  }
  await customerProfilesTablePromise;
}

function customerProfilesTableRef() {
  return `\`${BIGQUERY_PROJECT_ID}.${BIGQUERY_DATASET_ID}.${BIGQUERY_CUSTOMER_PROFILES_TABLE}\``;
}

function customerMemoHistoryTableRef() {
  return `\`${BIGQUERY_PROJECT_ID}.${BIGQUERY_DATASET_ID}.${BIGQUERY_CUSTOMER_MEMO_HISTORY_TABLE}\``;
}

// Sentinel first row so every existing `rows[0]?.[0] === 'Booking ID' ? rows.slice(1) : rows`
// header-detection check throughout this file keeps working unchanged.
const BOOKING_ROW_SENTINEL_HEADER = ['Booking ID'];

let bigQueryClientSingleton = null;
function getBigQueryClient() {
  if (!bigQueryClientSingleton) {
    if (!process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL || !process.env.GOOGLE_PRIVATE_KEY) {
      throw new Error('GOOGLE_SERVICE_ACCOUNT_EMAIL and GOOGLE_PRIVATE_KEY must be configured for BigQuery access');
    }
    if (!BIGQUERY_PROJECT_ID) {
      throw new Error('BIGQUERY_PROJECT_ID (or GOOGLE_CLOUD_PROJECT) must be configured with your Google Cloud project ID, e.g. "my-thai-thai-booking-system"');
    }
    bigQueryClientSingleton = new BigQuery({
      projectId: BIGQUERY_PROJECT_ID,
      credentials: {
        client_email: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
        private_key: process.env.GOOGLE_PRIVATE_KEY?.replace(/\\n/g, '\n'),
      },
    });
  }
  return bigQueryClientSingleton;
}

function bookingsTableRef() {
  return `\`${BIGQUERY_PROJECT_ID}.${BIGQUERY_DATASET_ID}.${BIGQUERY_BOOKINGS_TABLE}\``;
}

let customerEmailStore;
function getCustomerEmailStore() {
  if (!customerEmailStore) customerEmailStore = createCustomerEmailStore(getBigQueryClient(), BIGQUERY_PROJECT_ID, BIGQUERY_DATASET_ID);
  return customerEmailStore;
}

const BIGQUERY_BOOKING_ACTIVITY_TABLE = process.env.BIGQUERY_BOOKING_ACTIVITY_TABLE || 'booking_activity';
function bookingActivityTableRef() {
  return `\`${BIGQUERY_PROJECT_ID}.${BIGQUERY_DATASET_ID}.${BIGQUERY_BOOKING_ACTIVITY_TABLE}\``;
}

let ensureBookingActivityTablePromise = null;
async function ensureBookingActivityTableReady(bigquery) {
  await ensureBookingsTable(bigquery);
  if (!ensureBookingActivityTablePromise) {
    ensureBookingActivityTablePromise = ensureBookingActivityTable(bigquery, BIGQUERY_DATASET_ID, BIGQUERY_BOOKING_ACTIVITY_TABLE)
      .catch((error) => {
        ensureBookingActivityTablePromise = null;
        throw error;
      });
  }
  return ensureBookingActivityTablePromise;
}

// Activity logging must never undo or block the booking change it describes.
async function logBookingActivity(bigquery, type, row, options = {}) {
  try {
    await ensureBookingActivityTableReady(bigquery);
    await insertBookingActivity(bigquery, bookingActivityTableRef(), bookingActivityRecord(type, row, options));
  } catch (error) {
    console.error(`Booking activity log (${type}) failed:`, error.message || error);
  }
}

async function notifyStaffOfBookingChange(sheets, bigquery, row, { heading, intro, details }) {
  try {
    const [businessProfile, branches, [users]] = await Promise.all([
      getBusinessProfile(sheets),
      getBranches(sheets),
      (async () => {
        await ensureDashboardAuthTables(bigquery);
        return bigquery.query({ query: `SELECT email, role, branch_ids, status, receives_alerts FROM ${dashboardUsersTableRef()} WHERE status = 'active'` });
      })(),
    ]);
    const branch = branches.find((item) => item.name === row[4] || item.address === row[4]);
    const recipients = bookingAlertRecipients(users, branch?.id ?? '', isOwnerAuthConfigured() ? OWNER_ADMIN_EMAIL : '');
    const gmail = createGmailApi();
    return await deliverBookingAlerts(recipients, (email) => sendFormattedLoyaltyEmail(gmail, {
      email, name: 'Clinic team', subject: heading,
      businessName: businessProfile.businessName, heading, intro, details,
      note: 'Open the Alerts tab to review booking activity.',
    }));
  } catch (error) {
    console.error(`Staff ${heading} alert failed:`, error.message || error);
    return { sent: 0, failures: [{ email: '', message: error.message || 'Staff alert failed.' }] };
  }
}

function branchConfigTableRef() {
  return `\`${BIGQUERY_PROJECT_ID}.${BIGQUERY_DATASET_ID}.${BRANCH_CONFIG_TABLE}\``;
}

function appointmentConfigTableRef() {
  return `\`${BIGQUERY_PROJECT_ID}.${BIGQUERY_DATASET_ID}.${APPOINTMENT_CONFIG_TABLE}\``;
}

let ensureAppointmentConfigTablePromise = null;
async function ensureAppointmentConfigTable(bigquery) {
  if (!ensureAppointmentConfigTablePromise) {
    ensureAppointmentConfigTablePromise = (async () => {
      const dataset = bigquery.dataset(BIGQUERY_DATASET_ID);
      const [datasetExists] = await dataset.exists();
      if (!datasetExists) {
        try {
          await bigquery.createDataset(BIGQUERY_DATASET_ID, { location: process.env.BIGQUERY_LOCATION || 'US' });
        } catch (error) {
          const [existsNow] = await dataset.exists();
          if (!existsNow) throw error;
        }
      }
      const table = dataset.table(APPOINTMENT_CONFIG_TABLE);
      const [tableExists] = await table.exists();
      if (!tableExists) {
        try {
          await dataset.createTable(APPOINTMENT_CONFIG_TABLE, {
            schema: [
              { name: 'config_type', type: 'STRING', mode: 'REQUIRED' },
              { name: 'payload', type: 'STRING', mode: 'REQUIRED' },
              { name: 'updated_at', type: 'TIMESTAMP', mode: 'REQUIRED' },
            ],
          });
        } catch (error) {
          const [existsNow] = await table.exists();
          if (!existsNow) throw error;
        }
      }
    })().catch((error) => {
      ensureAppointmentConfigTablePromise = null;
      throw error;
    });
  }
  return ensureAppointmentConfigTablePromise;
}

async function readAppointmentConfig(bigquery, configType) {
  await ensureAppointmentConfigTable(bigquery);
  const [rows] = await bigquery.query({
    query: `SELECT config_type, payload FROM ${appointmentConfigTableRef()} WHERE config_type IN (@config_type, @migration_key)`,
    params: { config_type: configType, migration_key: APPOINTMENT_CONFIG_MIGRATION_KEY },
  });
  const migration = rows.find((row) => row.config_type === APPOINTMENT_CONFIG_MIGRATION_KEY);
  if (!migration) return { migrated: false, value: null };
  const config = rows.find((row) => row.config_type === configType);
  if (!config) throw new Error(`Appointment configuration "${configType}" is missing from BigQuery after migration.`);
  return { migrated: true, value: JSON.parse(config.payload) };
}

async function readAppointmentConfigStatus(bigquery) {
  return (await readAppointmentConfig(bigquery, 'business_profile')).migrated;
}

async function getAppointmentConfigOrSheets(sheets, configType, readSheetValue) {
  const { migrated, value } = await readAppointmentConfig(getBigQueryClient(), configType);
  return migrated ? value : readSheetValue();
}

async function getTherapistAliases(sheets) {
  return getAppointmentConfigOrSheets(sheets, 'therapist_aliases', () =>
    readTherapistAliases(sheets, process.env.GOOGLE_SPREADSHEET_ID));
}

async function writeAppointmentConfig(bigquery, configType, value) {
  await ensureAppointmentConfigTable(bigquery);
  await bigquery.query({
    query: `MERGE ${appointmentConfigTableRef()} AS target
      USING (SELECT @config_type AS config_type, @payload AS payload) AS source
      ON target.config_type = source.config_type
      WHEN MATCHED THEN UPDATE SET payload = source.payload, updated_at = CURRENT_TIMESTAMP()
      WHEN NOT MATCHED THEN INSERT (config_type, payload, updated_at) VALUES (source.config_type, source.payload, CURRENT_TIMESTAMP())`,
    params: { config_type: configType, payload: JSON.stringify(value) },
  });
}

async function saveAppointmentConfigOrSheets(sheets, configType, value, saveSheetValue) {
  const bigquery = getBigQueryClient();
  const { migrated } = await readAppointmentConfig(bigquery, configType);
  if (migrated) {
    await writeAppointmentConfig(bigquery, configType, value);
    return value;
  }
  return saveSheetValue();
}

async function writeAppointmentConfigMigration(bigquery, values) {
  await ensureAppointmentConfigTable(bigquery);
  const entries = [...Object.entries(values), [APPOINTMENT_CONFIG_MIGRATION_KEY, { version: 1, importedAt: new Date().toISOString() }]];
  const params = {};
  const rows = entries.map(([configType, value], index) => {
    params[`type_${index}`] = configType;
    params[`payload_${index}`] = JSON.stringify(value);
    return `(@type_${index}, @payload_${index}, CURRENT_TIMESTAMP())`;
  });
  await bigquery.query({
    query: `BEGIN TRANSACTION;
      ASSERT NOT EXISTS (SELECT 1 FROM ${appointmentConfigTableRef()} WHERE config_type = '${APPOINTMENT_CONFIG_MIGRATION_KEY}') AS 'Appointment configuration has already been imported';
      INSERT INTO ${appointmentConfigTableRef()} (config_type, payload, updated_at) VALUES ${rows.join(', ')};
      COMMIT TRANSACTION;`,
    params,
  });
}

async function saveAppointmentTherapistAlias(sheets, plan, ownerEmail) {
  const bigquery = getBigQueryClient();
  const { migrated, value } = await readAppointmentConfig(bigquery, 'therapist_aliases');
  if (!migrated) {
    return saveTherapistAlias(sheets, process.env.GOOGLE_SPREADSHEET_ID, plan, ownerEmail);
  }
  if (plan.existing) return;
  await writeAppointmentConfig(bigquery, 'therapist_aliases', [
    ...value,
    { sourceName: plan.sourceName, targetId: plan.target.id, targetName: plan.target.name },
  ]);
}

let ensureBranchConfigTablePromise = null;
async function ensureBranchConfigTable(bigquery) {
  if (!ensureBranchConfigTablePromise) {
    ensureBranchConfigTablePromise = (async () => {
      const dataset = bigquery.dataset(BIGQUERY_DATASET_ID);
      const [datasetExists] = await dataset.exists();
      if (!datasetExists) {
        try {
          await bigquery.createDataset(BIGQUERY_DATASET_ID, { location: process.env.BIGQUERY_LOCATION || 'US' });
        } catch (error) {
          const [existsNow] = await dataset.exists();
          if (!existsNow) throw error;
        }
      }
      const table = dataset.table(BRANCH_CONFIG_TABLE);
      const [tableExists] = await table.exists();
      if (!tableExists) {
        try {
          await dataset.createTable(BRANCH_CONFIG_TABLE, {
            schema: [
              { name: 'id', type: 'STRING', mode: 'REQUIRED' },
              { name: 'name', type: 'STRING', mode: 'REQUIRED' },
              { name: 'address', type: 'STRING', mode: 'NULLABLE' },
              { name: 'city', type: 'STRING', mode: 'NULLABLE' },
              { name: 'phone', type: 'STRING', mode: 'NULLABLE' },
              { name: 'active', type: 'BOOL', mode: 'REQUIRED' },
              { name: 'collects_deposit', type: 'BOOL', mode: 'REQUIRED' },
              { name: 'allow_clinic_payment', type: 'BOOL', mode: 'REQUIRED' },
              { name: 'allow_deposit_payment', type: 'BOOL', mode: 'REQUIRED' },
              { name: 'allow_full_payment', type: 'BOOL', mode: 'REQUIRED' },
              { name: 'business_hours', type: 'STRING', mode: 'REQUIRED' },
            ],
          });
        } catch (error) {
          const [existsNow] = await table.exists();
          if (!existsNow) throw error;
        }
      }
    })().catch((error) => {
      ensureBranchConfigTablePromise = null;
      throw error;
    });
  }
  return ensureBranchConfigTablePromise;
}

async function writeBranchConfigToBigQuery(bigquery, branches) {
  await ensureBranchConfigTable(bigquery);
  if (!branches.length) throw new Error('At least one branch is required to update BigQuery branch settings.');
  const params = {};
  const values = branches.map((branch, index) => {
    const prefix = `branch_${index}_`;
    params[`${prefix}id`] = String(branch.id);
    params[`${prefix}name`] = branch.name;
    params[`${prefix}address`] = branch.address;
    params[`${prefix}city`] = branch.city;
    params[`${prefix}phone`] = branch.phone;
    params[`${prefix}active`] = branch.active !== false;
    params[`${prefix}collects_deposit`] = branch.collectsDeposit !== false;
    params[`${prefix}allow_clinic_payment`] = branch.allowClinicPayment === true;
    params[`${prefix}allow_deposit_payment`] = branch.allowDepositPayment === true;
    params[`${prefix}allow_full_payment`] = branch.allowFullPayment === true;
    params[`${prefix}business_hours`] = JSON.stringify(validateBusinessHours(branch.businessHours));
    return `(@${prefix}id, @${prefix}name, @${prefix}address, @${prefix}city, @${prefix}phone, @${prefix}active, @${prefix}collects_deposit, @${prefix}allow_clinic_payment, @${prefix}allow_deposit_payment, @${prefix}allow_full_payment, @${prefix}business_hours)`;
  });
  await bigquery.query({
    query: `BEGIN TRANSACTION;
      DELETE FROM ${branchConfigTableRef()} WHERE TRUE;
      INSERT INTO ${branchConfigTableRef()} (
        id, name, address, city, phone, active, collects_deposit,
        allow_clinic_payment, allow_deposit_payment, allow_full_payment, business_hours
      ) VALUES ${values.join(', ')};
      COMMIT TRANSACTION;`,
    params,
  });
}

async function readBranchConfigFromBigQuery(bigquery) {
  await ensureBranchConfigTable(bigquery);
  const [rows] = await bigquery.query({
    query: `SELECT id, name, address, city, phone, active, collects_deposit, allow_clinic_payment, allow_deposit_payment, allow_full_payment, business_hours FROM ${branchConfigTableRef()} ORDER BY id`,
  });
  return rows.map((row) => ({
    id: Number(row.id),
    name: String(row.name || ''),
    address: String(row.address || ''),
    city: String(row.city || ''),
    phone: String(row.phone || ''),
    active: row.active === true,
    collectsDeposit: row.collects_deposit === true,
    allowClinicPayment: row.allow_clinic_payment === true,
    allowDepositPayment: row.allow_deposit_payment === true,
    allowFullPayment: row.allow_full_payment === true,
    businessHours: validateBusinessHours(row.business_hours ? JSON.parse(row.business_hours) : undefined),
  }));
}

async function getBranchConfiguration(sheets, bigquery = getBigQueryClient()) {
  const bigQueryBranches = await readBranchConfigFromBigQuery(bigquery);
  if (bigQueryBranches.length) return { branches: bigQueryBranches, source: 'bigquery' };
  return { branches: await getBranchesFromSheets(sheets), source: 'sheets' };
}

async function getBranches(sheets) {
  return (await getBranchConfiguration(sheets)).branches;
}

async function getBranchesForRescheduling(sheets, bigquery) {
  return (await getBranchConfiguration(sheets, bigquery)).branches;
}

let ensureBookingsTablePromise = null;
async function ensureBookingsTable(bigquery) {
  if (!ensureBookingsTablePromise) {
    ensureBookingsTablePromise = (async () => {
      const dataset = bigquery.dataset(BIGQUERY_DATASET_ID);
      const [datasetExists] = await dataset.exists();
      if (!datasetExists) {
        try {
          await bigquery.createDataset(BIGQUERY_DATASET_ID, { location: process.env.BIGQUERY_LOCATION || 'US' });
        } catch (error) {
          const [existsNow] = await dataset.exists();
          if (!existsNow) throw error;
        }
      }
      const table = dataset.table(BIGQUERY_BOOKINGS_TABLE);
      const [tableExists] = await table.exists();
      if (!tableExists) {
        const schema = BOOKING_TABLE_FIELDS.map(({ name, type, mode }) => ({ name, type, mode: mode || 'NULLABLE' }));
        try {
          await dataset.createTable(BIGQUERY_BOOKINGS_TABLE, { schema });
        } catch (error) {
          const [existsNow] = await table.exists();
          if (!existsNow) throw error;
        }
      } else {
        const [metadata] = await table.getMetadata();
        const fields = metadata.schema?.fields || [];
        const receiptFields = BOOKING_TABLE_FIELDS
          .filter((field) => LATER_BOOKING_COLUMNS.includes(field.name))
          .map(({ name, type }) => ({ name, type, mode: 'NULLABLE' }));
        for (const field of receiptFields) {
          const existing = fields.find((candidate) => candidate.name === field.name);
          if (existing && ((existing.type === 'FLOAT' ? 'FLOAT64' : existing.type) !== field.type || ['REPEATED', 'REQUIRED'].includes(existing.mode))) {
            throw new Error(`The ${field.name} booking column must be a nullable ${field.type}.`);
          }
        }
        const missing = receiptFields.filter((field) => !fields.some((candidate) => candidate.name === field.name));
        if (missing.length) await table.setMetadata({ schema: { fields: [...fields, ...missing] } });
      }
    })().catch((error) => {
      ensureBookingsTablePromise = null;
      throw error;
    });
  }
  return ensureBookingsTablePromise;
}

// Converts a BigQuery result row (a plain object keyed by column name) into
// the positional array format, preserving the original booking column indices.
// existing booking-reading code path in this file already expects.
function bookingRowArrayFromRecord(record) {
  return BOOKING_TABLE_FIELDS.map(({ name, type }) => {
    const value = record?.[name];
    if (value === null || value === undefined) return type === 'FLOAT64' || type === 'INT64' ? 0 : '';
    return value;
  });
}

// Maps a positional booking row array back into
// a { column_name: value } object suitable for a parameterized BigQuery query.
function bookingParamsFromRowArray(rowArray) {
  const params = {};
  BOOKING_TABLE_FIELDS.forEach(({ name, type }, index) => {
    const raw = rowArray[index];
    if (type === 'FLOAT64') params[name] = raw === '' || raw === null || raw === undefined ? 0 : Number(raw) || 0;
    else if (type === 'INT64') params[name] = raw === '' || raw === null || raw === undefined ? 0 : Math.trunc(Number(raw) || 0);
    else params[name] = raw === null || raw === undefined ? '' : String(raw);
  });
  return params;
}

async function bqFetchBookingRows(bigquery) {
  await ensureBookingsTable(bigquery);
  const [rows] = await bigquery.query({
    query: `SELECT * FROM ${bookingsTableRef()} ORDER BY created_at ASC`,
  });
  return { data: { values: [BOOKING_ROW_SENTINEL_HEADER, ...rows.map(bookingRowArrayFromRecord)] } };
}

async function bqInsertBookingRow(bigquery, rowArray) {
  await ensureBookingsTable(bigquery);
  const params = bookingParamsFromRowArray(rowArray);
  const columnNames = BOOKING_TABLE_FIELDS.map(({ name }) => name);
  const placeholders = columnNames.map((name) => `@${name}`);
  await bigquery.query({
    query: `INSERT INTO ${bookingsTableRef()} (${columnNames.join(', ')}) VALUES (${placeholders.join(', ')})`,
    params,
  });
}

async function bqAppendBookingRows(bigquery, rowArrays) {
  for (const rowArray of rowArrays) {
    await bqInsertBookingRow(bigquery, rowArray);
  }
}

// fields uses the same camelCase property names as the row-array mapping
// (e.g. { paidAmount: 50 }, { status: 'Cancelled', statusNotes: '...' }).
async function bqUpdateBookingFields(bigquery, bookingId, fields, receiptSnapshot = null, expectedRow = null) {
  await ensureBookingsTable(bigquery);
  const entries = Object.entries(fields).map(([prop, value]) => {
    const field = BOOKING_TABLE_FIELDS.find((candidate) => candidate.prop === prop);
    if (!field) throw new Error(`Unknown booking field: ${prop}`);
    return { field, value };
  });
  if (!entries.length) return;
  const setClauses = entries.map(({ field }) => `${field.name} = @set_${field.name}`);
  const params = { where_booking_id: bookingId };
  entries.forEach(({ field, value }) => {
    if (field.type === 'FLOAT64') params[`set_${field.name}`] = value === '' || value === null || value === undefined ? 0 : Number(value) || 0;
    else if (field.type === 'INT64') params[`set_${field.name}`] = value === '' || value === null || value === undefined ? 0 : Math.trunc(Number(value) || 0);
    else params[`set_${field.name}`] = value === null || value === undefined ? '' : String(value);
  });
  if (expectedRow) {
    const conditions = BOOKING_TABLE_FIELDS.map((field, index) => {
      params[`expected_${field.name}`] = field.type === 'STRING' ? String(expectedRow[index] || '') : Number(expectedRow[index]) || 0;
      return `COALESCE(${field.name}, ${field.type === 'STRING' ? "''" : '0'}) = @expected_${field.name}`;
    });
    await bigquery.query({
      query: `BEGIN TRANSACTION;
        ASSERT (SELECT COUNT(*) FROM ${bookingsTableRef()} WHERE booking_id = @where_booking_id AND ${conditions.join(' AND ')}) = 1 AS 'Booking changed during editing; refresh and retry';
        UPDATE ${bookingsTableRef()} SET ${setClauses.join(', ')} WHERE booking_id = @where_booking_id;
        COMMIT TRANSACTION;`,
      params,
    });
    return;
  }
  if (receiptSnapshot) {
    Object.assign(params, {
      expected_notes: String(receiptSnapshot.notes || ''),
      expected_total: receiptSnapshot.total, expected_paid: receiptSnapshot.paid,
      expected_receipt: String(receiptSnapshot.receipt || ''),
    });
    await bigquery.query({
      query: `BEGIN TRANSACTION;
        ASSERT (SELECT COUNT(*) FROM ${bookingsTableRef()} WHERE booking_id = @where_booking_id AND COALESCE(intake_notes, '') = @expected_notes AND total = @expected_total AND paid_amount = @expected_paid AND COALESCE(receipt_number, '') = @expected_receipt) = 1 AS 'Booking changed during receipt issuance; refresh and retry';
        UPDATE ${bookingsTableRef()} SET ${setClauses.join(', ')} WHERE booking_id = @where_booking_id;
        COMMIT TRANSACTION;`,
      params,
    });
    return;
  }
  await bigquery.query({
    query: `UPDATE ${bookingsTableRef()} SET ${setClauses.join(', ')} WHERE booking_id = @where_booking_id`,
    params,
  });
}

async function bqDeleteBookingRow(bigquery, bookingId) {
  await ensureBookingsTable(bigquery);
  await bigquery.query({
    query: `DELETE FROM ${bookingsTableRef()} WHERE booking_id = @booking_id`,
    params: { booking_id: bookingId },
  });
}

const BIGQUERY_PATIENT_HISTORY_TABLE = process.env.BIGQUERY_PATIENT_HISTORY_TABLE || 'patient_history';
const BIGQUERY_PATIENT_HISTORY_MIGRATIONS_TABLE = `${BIGQUERY_PATIENT_HISTORY_TABLE}_migrations`;
const PATIENT_HISTORY_TABLE_FIELDS = [
  { name: 'booking_id', type: 'STRING' },
  { name: 'created_at', type: 'STRING' },
  { name: 'patient_name', type: 'STRING' },
  { name: 'date_of_birth', type: 'STRING' },
  { name: 'gender', type: 'STRING' },
  { name: 'phone', type: 'STRING' },
  { name: 'email', type: 'STRING' },
  { name: 'address', type: 'STRING' },
  { name: 'city', type: 'STRING' },
  { name: 'postal_code', type: 'STRING' },
  { name: 'heard_about', type: 'STRING' },
  { name: 'condition_heart', type: 'STRING' },
  { name: 'condition_blood_pressure', type: 'STRING' },
  { name: 'condition_diabetes', type: 'STRING' },
  { name: 'condition_cancer', type: 'STRING' },
  { name: 'condition_headaches', type: 'STRING' },
  { name: 'condition_bone_joint', type: 'STRING' },
  { name: 'condition_broken_bones', type: 'STRING' },
  { name: 'condition_osteoporosis', type: 'STRING' },
  { name: 'condition_allergies', type: 'STRING' },
  { name: 'condition_surgeries', type: 'STRING' },
  { name: 'condition_numbness', type: 'STRING' },
  { name: 'condition_skin_sensitivity', type: 'STRING' },
  { name: 'condition_pregnant', type: 'STRING' },
  { name: 'condition_medications', type: 'STRING' },
  { name: 'details', type: 'STRING' },
  { name: 'pain_areas', type: 'STRING' },
  { name: 'body_areas', type: 'STRING' },
  { name: 'pressure', type: 'STRING' },
  { name: 'consent', type: 'STRING' },
  { name: 'signature', type: 'STRING' },
  { name: 'signature_date', type: 'STRING' },
  { name: 'pre_collection_consent', type: 'STRING' },
  { name: 'consent_timestamp', type: 'STRING' },
];
const PATIENT_HISTORY_TABLE_COLUMNS = ['record_id', ...PATIENT_HISTORY_TABLE_FIELDS.map(({ name }) => name)];
const PATIENT_HISTORY_SHEET_HEADERS = [
  'Booking ID', 'Created At', 'Patient Name', 'Date of Birth', 'Gender', 'Phone', 'Email',
  'Address', 'City', 'Postal Code', 'How Heard About Us', 'Heart Condition', 'Blood Pressure',
  'Diabetes', 'Cancer', 'Headaches or Migraines', 'Bone or Joint Disorder',
  'Broken Bones or Implants', 'Osteoporosis or Arthritis', 'Allergies to Oil', 'Surgeries',
  'Numbness or Loss of Sensation', 'Skin Sensitivity or Easy Bruising',
  'Pregnant or Recently Gave Birth', 'Medications or Supplements', 'Additional Health Details',
  'Pain or Discomfort Areas', 'Body Areas', 'Preferred Pressure', 'Consent', 'Typed Signature',
  'Signature Date', 'Pre-collection Consent', 'Consent Timestamp',
];

function patientHistoryTableRef() {
  return `\`${BIGQUERY_PROJECT_ID}.${BIGQUERY_DATASET_ID}.${BIGQUERY_PATIENT_HISTORY_TABLE}\``;
}

let ensurePatientHistoryTablePromise = null;
async function ensurePatientHistoryTable(bigquery) {
  if (!ensurePatientHistoryTablePromise) {
    ensurePatientHistoryTablePromise = (async () => {
      const dataset = bigquery.dataset(BIGQUERY_DATASET_ID);
      const [datasetExists] = await dataset.exists();
      if (!datasetExists) {
        try {
          await bigquery.createDataset(BIGQUERY_DATASET_ID, { location: process.env.BIGQUERY_LOCATION || 'US' });
        } catch (error) {
          const [existsNow] = await dataset.exists();
          if (!existsNow) throw error;
        }
      }
      const table = dataset.table(BIGQUERY_PATIENT_HISTORY_TABLE);
      const [tableExists] = await table.exists();
      if (!tableExists) {
        const schema = [
          { name: 'record_id', type: 'STRING', mode: 'REQUIRED' },
          ...PATIENT_HISTORY_TABLE_FIELDS.map(({ name, type }) => ({ name, type, mode: 'NULLABLE' })),
        ];
        try {
          await dataset.createTable(BIGQUERY_PATIENT_HISTORY_TABLE, { schema });
        } catch (error) {
          const [existsNow] = await table.exists();
          if (!existsNow) throw error;
        }
      }
      const migrationsTable = dataset.table(BIGQUERY_PATIENT_HISTORY_MIGRATIONS_TABLE);
      const [migrationsTableExists] = await migrationsTable.exists();
      if (!migrationsTableExists) {
        try {
          await dataset.createTable(BIGQUERY_PATIENT_HISTORY_MIGRATIONS_TABLE, {
            schema: [
              { name: 'migration_id', type: 'STRING', mode: 'REQUIRED' },
              { name: 'completed_at', type: 'STRING', mode: 'REQUIRED' },
              { name: 'imported_rows', type: 'INT64', mode: 'REQUIRED' },
            ],
          });
        } catch (error) {
          const [existsNow] = await migrationsTable.exists();
          if (!existsNow) throw error;
        }
      }
    })().catch((error) => {
      ensurePatientHistoryTablePromise = null;
      throw error;
    });
  }
  return ensurePatientHistoryTablePromise;
}

function patientHistoryValuesFromSheetRow(row) {
  return PATIENT_HISTORY_TABLE_FIELDS.map((_, index) =>
    row[index] === null || row[index] === undefined ? '' : String(row[index]),
  );
}

function patientHistoryRecordId(row, suffix) {
  return `legacy:${String(row[0] || '')}:${String(row[1] || '')}:${suffix}`;
}

async function migratePatientHistorySpreadsheet(bigquery, sheets) {
  const [migrationRows] = await bigquery.query({
    query: `SELECT migration_id FROM \`${BIGQUERY_PROJECT_ID}.${BIGQUERY_DATASET_ID}.${BIGQUERY_PATIENT_HISTORY_MIGRATIONS_TABLE}\` WHERE migration_id = @migration_id LIMIT 1`,
    params: { migration_id: 'legacy_patient_history_spreadsheet_v1' },
  });
  if (migrationRows.length) return 0;
  let rows = [];
  try {
    const result = await sheets.spreadsheets.values.get({
      spreadsheetId: PATIENT_HISTORY_SPREADSHEET_ID,
      range: 'PatientHistory!A:AH',
    });
    rows = result.data.values || [];
  } catch (error) {
    // A missing legacy tab means there is nothing to migrate.
    if (!/Unable to parse range/i.test(String(error?.message || ''))) throw error;
  }
  const dataRows = rows[0]?.[0] === 'Booking ID' ? rows.slice(1) : rows;
  const legacyRows = dataRows
    .map((row, index) => ({ row, index }))
    .filter(({ row }) => row[0])
    .map(({ row, index }) => ({
      record_id: patientHistoryRecordId(row, index),
      values: patientHistoryValuesFromSheetRow(row),
    }));
  const insertColumns = PATIENT_HISTORY_TABLE_COLUMNS.join(', ');
  const insertValues = PATIENT_HISTORY_TABLE_COLUMNS.map((column) => `source.${column}`).join(', ');
  for (let offset = 0; offset < legacyRows.length; offset += 100) {
    const batch = legacyRows.slice(offset, offset + 100);
    const params = {};
    const valuesSql = batch.map(({ record_id, values }, batchIndex) => {
      params[`record_id_${batchIndex}`] = record_id;
      PATIENT_HISTORY_TABLE_FIELDS.forEach(({ name }, fieldIndex) => {
        params[`${name}_${batchIndex}`] = values[fieldIndex];
      });
      return `SELECT @record_id_${batchIndex} AS record_id, ${PATIENT_HISTORY_TABLE_FIELDS.map(({ name }) => `@${name}_${batchIndex} AS ${name}`).join(', ')}`;
    }).join(', ');
    await bigquery.query({
      query: `MERGE ${patientHistoryTableRef()} AS target USING (${valuesSql}) AS source ON target.record_id = source.record_id WHEN NOT MATCHED THEN INSERT (${insertColumns}) VALUES (${insertValues})`,
      params,
    });
  }
  await bigquery.query({
    query: `MERGE \`${BIGQUERY_PROJECT_ID}.${BIGQUERY_DATASET_ID}.${BIGQUERY_PATIENT_HISTORY_MIGRATIONS_TABLE}\` AS target USING (SELECT @migration_id AS migration_id, @completed_at AS completed_at, @imported_rows AS imported_rows) AS source ON target.migration_id = source.migration_id WHEN NOT MATCHED THEN INSERT (migration_id, completed_at, imported_rows) VALUES (source.migration_id, source.completed_at, source.imported_rows)`,
    params: {
      migration_id: 'legacy_patient_history_spreadsheet_v1',
      completed_at: new Date().toISOString(),
      imported_rows: legacyRows.length,
    },
  });
  return legacyRows.length;
}

let patientHistoryMigrationPromise = null;
async function ensurePatientHistoryStorage(bigquery, sheets) {
  await ensurePatientHistoryTable(bigquery);
  if (!patientHistoryMigrationPromise) {
    patientHistoryMigrationPromise = migratePatientHistorySpreadsheet(bigquery, sheets)
      .catch((error) => {
        patientHistoryMigrationPromise = null;
        throw error;
      });
  }
  await patientHistoryMigrationPromise;
}

async function bqPatientHistoryValuesGet(bigquery, sheets) {
  await ensurePatientHistoryStorage(bigquery, sheets);
  const [records] = await bigquery.query({
    query: `SELECT ${PATIENT_HISTORY_TABLE_COLUMNS.join(', ')} FROM ${patientHistoryTableRef()} ORDER BY created_at ASC, record_id ASC`,
  });
  return {
    data: {
      values: [
        PATIENT_HISTORY_SHEET_HEADERS,
        ...records.map((record) => PATIENT_HISTORY_TABLE_FIELDS.map(({ name }) => record[name] ?? '')),
      ],
    },
  };
}

async function bqMarketingBirthdayRowsGet(bigquery, sheets) {
  await ensurePatientHistoryStorage(bigquery, sheets);
  const [records] = await bigquery.query({
    query: `SELECT email, date_of_birth FROM ${patientHistoryTableRef()} WHERE TRIM(COALESCE(email, '')) != '' AND TRIM(COALESCE(date_of_birth, '')) != ''`,
  });
  return records;
}

async function bqAppendPatientHistory(bigquery, sheets, values) {
  await ensurePatientHistoryStorage(bigquery, sheets);
  const params = { record_id: crypto.randomUUID() };
  PATIENT_HISTORY_TABLE_FIELDS.forEach(({ name }, index) => {
    params[name] = values[index] === null || values[index] === undefined ? '' : String(values[index]);
  });
  await bigquery.query({
    query: `INSERT INTO ${patientHistoryTableRef()} (${PATIENT_HISTORY_TABLE_COLUMNS.join(', ')}) VALUES (@record_id, ${PATIENT_HISTORY_TABLE_FIELDS.map(({ name }) => `@${name}`).join(', ')})`,
    params,
  });
}

async function bqDeletePatientHistory(bigquery, sheets, bookingId, createdAt) {
  await ensurePatientHistoryStorage(bigquery, sheets);
  const [records] = await bigquery.query({
    query: `SELECT record_id FROM ${patientHistoryTableRef()} WHERE booking_id = @booking_id AND (@created_at = '' OR created_at = @created_at) ORDER BY created_at ASC, record_id ASC`,
    params: { booking_id: bookingId, created_at: createdAt },
  });
  const recordIds = records.slice(0, 1).map((record) => record.record_id);
  if (!recordIds.length) return 0;
  await bigquery.query({
    query: `DELETE FROM ${patientHistoryTableRef()} WHERE record_id IN UNNEST(@record_ids)`,
    params: { record_ids: recordIds },
  });
  return recordIds.length;
}
// --- end BigQuery-backed booking records ----------------------------------

// --- BigQuery-backed Square payment records ---------------------------------
// Square payment link/checkout records (formerly the SquarePayments sheet tab)
// are stored in a typed BigQuery table since payment volume is expected to
// grow much larger than the booking table. Same design conventions as the
// bookings table above (query-based INSERT to avoid the streaming buffer,
// STRING-typed timestamps).
const BIGQUERY_SQUARE_PAYMENTS_TABLE = process.env.BIGQUERY_SQUARE_PAYMENTS_TABLE || 'square_payments';
const SQUARE_PAYMENT_TABLE_FIELDS = [
  { name: 'payment_link_id', type: 'STRING', mode: 'REQUIRED' },
  { name: 'order_id', type: 'STRING' },
  { name: 'booking_id', type: 'STRING' },
  { name: 'amount', type: 'FLOAT64' },
  { name: 'status', type: 'STRING' },
  { name: 'email', type: 'STRING' },
  { name: 'created_at', type: 'STRING' },
  { name: 'purpose', type: 'STRING' },
  { name: 'square_payment_id', type: 'STRING' },
];

function squarePaymentsTableRef() {
  return `\`${BIGQUERY_PROJECT_ID}.${BIGQUERY_DATASET_ID}.${BIGQUERY_SQUARE_PAYMENTS_TABLE}\``;
}

let ensureSquarePaymentsTablePromise = null;
async function ensureSquarePaymentsTable(bigquery) {
  if (!ensureSquarePaymentsTablePromise) {
    ensureSquarePaymentsTablePromise = (async () => {
      const dataset = bigquery.dataset(BIGQUERY_DATASET_ID);
      const [datasetExists] = await dataset.exists();
      if (!datasetExists) {
        try {
          await bigquery.createDataset(BIGQUERY_DATASET_ID, { location: process.env.BIGQUERY_LOCATION || 'US' });
        } catch (error) {
          const [existsNow] = await dataset.exists();
          if (!existsNow) throw error;
        }
      }
      const table = dataset.table(BIGQUERY_SQUARE_PAYMENTS_TABLE);
      const [tableExists] = await table.exists();
      if (!tableExists) {
        const schema = SQUARE_PAYMENT_TABLE_FIELDS.map(({ name, type, mode }) => ({ name, type, mode: mode || 'NULLABLE' }));
        try {
          await dataset.createTable(BIGQUERY_SQUARE_PAYMENTS_TABLE, { schema });
        } catch (error) {
          const [existsNow] = await table.exists();
          if (!existsNow) throw error;
        }
      }
    })().catch((error) => {
      ensureSquarePaymentsTablePromise = null;
      throw error;
    });
  }
  return ensureSquarePaymentsTablePromise;
}

function squarePaymentRecordFromRow(record) {
  return {
    paymentLinkId: record.payment_link_id || '',
    orderId: record.order_id || '',
    bookingId: record.booking_id || '',
    amount: Number(record.amount) || 0,
    status: record.status || '',
    email: record.email || '',
    createdAt: record.created_at || '',
    purpose: record.purpose || '',
    squarePaymentId: record.square_payment_id || '',
  };
}

async function bqInsertSquarePayment(bigquery, payment) {
  await ensureSquarePaymentsTable(bigquery);
  const params = {
    payment_link_id: payment.paymentLinkId || '',
    order_id: payment.orderId || '',
    booking_id: payment.bookingId || '',
    amount: Number(payment.amount) || 0,
    status: payment.status || '',
    email: payment.email || '',
    created_at: payment.createdAt || new Date().toISOString(),
    purpose: payment.purpose || '',
    square_payment_id: payment.squarePaymentId || '',
  };
  const columnNames = Object.keys(params);
  await bigquery.query({
    query: `INSERT INTO ${squarePaymentsTableRef()} (${columnNames.join(', ')}) VALUES (${columnNames.map((name) => `@${name}`).join(', ')})`,
    params,
  });
}

async function bqFindSquarePaymentByOrderId(bigquery, orderId) {
  await ensureSquarePaymentsTable(bigquery);
  const [rows] = await bigquery.query({
    query: `SELECT * FROM ${squarePaymentsTableRef()} WHERE order_id = @order_id ORDER BY created_at DESC LIMIT 1`,
    params: { order_id: orderId },
  });
  return rows[0] ? squarePaymentRecordFromRow(rows[0]) : null;
}

async function bqFindCompletedSquarePaymentsByBookingId(bigquery, bookingId) {
  await ensureSquarePaymentsTable(bigquery);
  const [rows] = await bigquery.query({
    query: `SELECT * FROM ${squarePaymentsTableRef()} WHERE booking_id = @booking_id AND status = 'COMPLETED' AND square_payment_id IS NOT NULL AND square_payment_id != ''`,
    params: { booking_id: bookingId },
  });
  return rows.map(squarePaymentRecordFromRow);
}

// fields uses the same camelCase keys as squarePaymentRecordFromRow.
async function bqUpdateSquarePaymentByOrderId(bigquery, orderId, fields) {
  await ensureSquarePaymentsTable(bigquery);
  const fieldNameMap = {
    status: 'status', email: 'email', createdAt: 'created_at', purpose: 'purpose', squarePaymentId: 'square_payment_id',
  };
  const entries = Object.entries(fields).map(([prop, value]) => {
    const column = fieldNameMap[prop];
    if (!column) throw new Error(`Unknown square payment field: ${prop}`);
    return { column, value };
  });
  if (!entries.length) return;
  const setClauses = entries.map(({ column }) => `${column} = @set_${column}`);
  const params = { where_order_id: orderId };
  entries.forEach(({ column, value }) => { params[`set_${column}`] = value === null || value === undefined ? '' : String(value); });
  await bigquery.query({
    query: `UPDATE ${squarePaymentsTableRef()} SET ${setClauses.join(', ')} WHERE order_id = @where_order_id`,
    params,
  });
}
// --- end BigQuery-backed Square payment records -----------------------------

// --- BigQuery-backed marketing campaign log ---------------------------------
// Every targeted email campaign send is logged here (one row per send) along
// with the individual recipients it reached, so campaigns can be audited or
// analyzed later even though the audience itself is resolved live from Sheets
// at send time. Same design conventions as the tables above.
const BIGQUERY_CAMPAIGN_LOG_TABLE = process.env.BIGQUERY_CAMPAIGN_LOG_TABLE || 'campaign_log';
const BIGQUERY_CAMPAIGN_RECIPIENTS_TABLE = process.env.BIGQUERY_CAMPAIGN_RECIPIENTS_TABLE || 'campaign_recipients';
const CAMPAIGN_LOG_TABLE_FIELDS = [
  { name: 'campaign_id', type: 'STRING', mode: 'REQUIRED' },
  { name: 'sent_at', type: 'STRING' },
  { name: 'sender_email', type: 'STRING' },
  { name: 'subject', type: 'STRING' },
  { name: 'preview', type: 'STRING' },
  { name: 'message', type: 'STRING' },
  { name: 'goal', type: 'STRING' },
  { name: 'audience_query', type: 'STRING' },
  { name: 'audience_description', type: 'STRING' },
  { name: 'recipient_count', type: 'INT64' },
  { name: 'sent_count', type: 'INT64' },
  { name: 'failed_count', type: 'INT64' },
  { name: 'status', type: 'STRING' },
];
const CAMPAIGN_RECIPIENTS_TABLE_FIELDS = [
  { name: 'campaign_id', type: 'STRING', mode: 'REQUIRED' },
  { name: 'email', type: 'STRING' },
  { name: 'name', type: 'STRING' },
  { name: 'delivery_status', type: 'STRING' },
  { name: 'sent_at', type: 'STRING' },
];

function campaignLogTableRef() {
  return `\`${BIGQUERY_PROJECT_ID}.${BIGQUERY_DATASET_ID}.${BIGQUERY_CAMPAIGN_LOG_TABLE}\``;
}
function campaignRecipientsTableRef() {
  return `\`${BIGQUERY_PROJECT_ID}.${BIGQUERY_DATASET_ID}.${BIGQUERY_CAMPAIGN_RECIPIENTS_TABLE}\``;
}

let ensureCampaignTablesPromise = null;
async function ensureCampaignTables(bigquery) {
  if (!ensureCampaignTablesPromise) {
    ensureCampaignTablesPromise = (async () => {
      const dataset = bigquery.dataset(BIGQUERY_DATASET_ID);
      const [datasetExists] = await dataset.exists();
      if (!datasetExists) {
        try {
          await bigquery.createDataset(BIGQUERY_DATASET_ID, { location: process.env.BIGQUERY_LOCATION || 'US' });
        } catch (error) {
          const [existsNow] = await dataset.exists();
          if (!existsNow) throw error;
        }
      }
      for (const [tableName, fields] of [
        [BIGQUERY_CAMPAIGN_LOG_TABLE, CAMPAIGN_LOG_TABLE_FIELDS],
        [BIGQUERY_CAMPAIGN_RECIPIENTS_TABLE, CAMPAIGN_RECIPIENTS_TABLE_FIELDS],
      ]) {
        const table = dataset.table(tableName);
        const [tableExists] = await table.exists();
        if (!tableExists) {
          const schema = fields.map(({ name, type, mode }) => ({ name, type, mode: mode || 'NULLABLE' }));
          try {
            await dataset.createTable(tableName, { schema });
          } catch (error) {
            const [existsNow] = await table.exists();
            if (!existsNow) throw error;
          }
        }
      }
    })().catch((error) => {
      ensureCampaignTablesPromise = null;
      throw error;
    });
  }
  return ensureCampaignTablesPromise;
}

async function bqLogCampaignSend(bigquery, campaignId, entry) {
  await ensureCampaignTables(bigquery);
  const params = {
    campaign_id: campaignId,
    sent_at: entry.sentAt || new Date().toISOString(),
    sender_email: entry.senderEmail || '',
    subject: entry.subject || '',
    preview: entry.preview || '',
    message: entry.message || '',
    goal: entry.goal || '',
    audience_query: entry.audienceQuery || '',
    audience_description: entry.audienceDescription || '',
    recipient_count: Math.trunc(Number(entry.recipientCount) || 0),
    sent_count: Math.trunc(Number(entry.sentCount) || 0),
    failed_count: Math.trunc(Number(entry.failedCount) || 0),
    status: entry.status || '',
  };
  const columnNames = Object.keys(params);
  await bigquery.query({
    query: `INSERT INTO ${campaignLogTableRef()} (${columnNames.join(', ')}) VALUES (${columnNames.map((name) => `@${name}`).join(', ')})`,
    params,
  });
}

async function bqLogCampaignRecipients(bigquery, campaignId, recipients) {
  if (!recipients.length) return;
  await ensureCampaignTables(bigquery);
  const rows = recipients.map((recipient) => ({
    campaign_id: campaignId,
    email: recipient.email || '',
    name: recipient.name || '',
    delivery_status: recipient.deliveryStatus || '',
    sent_at: recipient.sentAt || new Date().toISOString(),
  }));
  const valuesSql = rows.map((_, index) =>
    `(@campaign_id_${index}, @email_${index}, @name_${index}, @delivery_status_${index}, @sent_at_${index})`).join(', ');
  const params = {};
  rows.forEach((row, index) => {
    params[`campaign_id_${index}`] = row.campaign_id;
    params[`email_${index}`] = row.email;
    params[`name_${index}`] = row.name;
    params[`delivery_status_${index}`] = row.delivery_status;
    params[`sent_at_${index}`] = row.sent_at;
  });
  await bigquery.query({
    query: `INSERT INTO ${campaignRecipientsTableRef()} (campaign_id, email, name, delivery_status, sent_at) VALUES ${valuesSql}`,
    params,
  });
}

async function bqFetchRecentCampaigns(bigquery, limit) {
  await ensureCampaignTables(bigquery);
  const [rows] = await bigquery.query({
    query: `SELECT * FROM ${campaignLogTableRef()} ORDER BY sent_at DESC LIMIT @limit`,
    params: { limit: Math.trunc(Number(limit) || 25) },
  });
  return rows.map((record) => ({
    campaignId: record.campaign_id || '',
    sentAt: record.sent_at || '',
    senderEmail: record.sender_email || '',
    subject: record.subject || '',
    preview: record.preview || '',
    goal: record.goal || '',
    audienceQuery: record.audience_query || '',
    audienceDescription: record.audience_description || '',
    recipientCount: Number(record.recipient_count) || 0,
    sentCount: Number(record.sent_count) || 0,
    failedCount: Number(record.failed_count) || 0,
    status: record.status || '',
  }));
}
// --- end BigQuery-backed marketing campaign log -----------------------------

// --- BigQuery-backed loyalty program tables ---------------------------------
// The loyalty settings, member directory, points/hours ledger and company
// portal registry now live in BigQuery instead of the spreadsheet. The column
// layout mirrors the historical LOYALTY_SHEETS headers one-for-one (plus an
// internal row_index bookkeeping column) so every existing positional `row[N]`
// access keeps working unchanged.
//
// Values are stored as STRING for the same reason the bookings table does:
// the rest of this file already formats and parses these fields itself
// (ISO timestamps, `Number(row[4]) || 0`, "Y" flags, …).
//
// `row_index` keeps the spreadsheet row numbering contract alive: row 1 is the
// header and data rows are numbered from 2 upwards with no gaps, so callers
// that derive a row number as `arrayIndex + 1` / `arrayIndex + 2` still address
// the right record. Deletes renumber the survivors to preserve that invariant.
const LOYALTY_TABLE_NAMES = {
  LoyaltySettings: process.env.BIGQUERY_LOYALTY_SETTINGS_TABLE || 'loyalty_settings',
  LoyaltyMembers: process.env.BIGQUERY_LOYALTY_MEMBERS_TABLE || 'loyalty_members',
  LoyaltyLedger: process.env.BIGQUERY_LOYALTY_LEDGER_TABLE || 'loyalty_ledger',
  LoyaltyCompanies: process.env.BIGQUERY_LOYALTY_COMPANIES_TABLE || 'loyalty_companies',
  LoyaltyGoldCards: process.env.BIGQUERY_LOYALTY_GOLD_CARDS_TABLE || 'loyalty_gold_cards',
};
// Typed verbatim by the owner before the whole ledger can be wiped.
const LOYALTY_LEDGER_RESET_PHRASE = 'CLEAR LEDGER';
const LOYALTY_TABLE_COLUMNS = {
  LoyaltySettings: ['settings_json', 'updated_at'],
  LoyaltyMembers: [
    'email', 'name', 'phone', 'enrolled_at', 'updated_at', 'membership_type',
    'organization', 'paid_through', 'company_id', 'company_contact_email', 'is_primary_contact', 'paid_from', 'member_id',
  ],
  LoyaltyLedger: [
    'transaction_id', 'email', 'booking_id', 'type', 'points', 'reward_value',
    'description', 'created_at', 'hours', 'receipt_no', 'member_id',
  ],
  LoyaltyCompanies: ['organization', 'company_id', 'contact_email', 'access_token', 'created_at', 'updated_at', 'join_token'],
  LoyaltyGoldCards: ['card_id', 'token', 'created_at', 'claimed_at', 'member_email', 'status', 'member_id'],
};
const LOYALTY_ROW_INDEX_COLUMN = 'row_index';
const LOYALTY_FIRST_DATA_ROW = 2;

function loyaltyTableRef(title) {
  const tableName = LOYALTY_TABLE_NAMES[title];
  if (!tableName) throw new Error(`Unknown loyalty table: ${title}`);
  return `\`${BIGQUERY_PROJECT_ID}.${BIGQUERY_DATASET_ID}.${tableName}\``;
}

// Translates an A1 range such as "LoyaltyMembers!A:L", "LoyaltySettings!A1:B2",
// "LoyaltyMembers!B7:J7" or "LoyaltyMembers!K4" into table/row/column bounds.
function parseLoyaltyRange(range) {
  const match = /^([A-Za-z]+)!([A-Z]+)(\d+)?(?::([A-Z]+)(\d+)?)?$/.exec(String(range || '').trim());
  if (!match) throw new Error(`Unsupported loyalty range: ${range}`);
  const [, title, startColumnLetters, startRowText, endColumnLetters, endRowText] = match;
  if (!LOYALTY_TABLE_COLUMNS[title]) throw new Error(`Unknown loyalty table: ${title}`);
  const columnIndex = (letters) => letters.split('').reduce((total, letter) => total * 26 + (letter.charCodeAt(0) - 64), 0) - 1;
  const startColumn = columnIndex(startColumnLetters);
  const endColumn = endColumnLetters ? columnIndex(endColumnLetters) : startColumn;
  return {
    title,
    startColumn,
    endColumn: Math.min(endColumn, LOYALTY_TABLE_COLUMNS[title].length - 1),
    startRow: startRowText ? Number(startRowText) : null,
    endRow: endRowText ? Number(endRowText) : (startRowText && !endColumnLetters ? Number(startRowText) : null),
  };
}

let ensureLoyaltyTablesPromise = null;
async function ensureLoyaltyTables(bigquery = getBigQueryClient()) {
  if (!ensureLoyaltyTablesPromise) {
    ensureLoyaltyTablesPromise = (async () => {
      const dataset = bigquery.dataset(BIGQUERY_DATASET_ID);
      const [datasetExists] = await dataset.exists();
      if (!datasetExists) {
        try {
          await bigquery.createDataset(BIGQUERY_DATASET_ID, { location: process.env.BIGQUERY_LOCATION || 'US' });
        } catch (error) {
          const [existsNow] = await dataset.exists();
          if (!existsNow) throw error;
        }
      }
      const createdTitles = [];
      for (const [title, columns] of Object.entries(LOYALTY_TABLE_COLUMNS)) {
        const tableName = LOYALTY_TABLE_NAMES[title];
        const table = dataset.table(tableName);
        const [tableExists] = await table.exists();
        if (tableExists) {
          // Tables created by an earlier release can be missing columns added since.
          // BigQuery only allows appending NULLABLE columns, which is all we ever do.
          const [metadata] = await table.getMetadata();
          const existing = new Set((metadata.schema?.fields || []).map((field) => field.name));
          const missing = columns.filter((name) => !existing.has(name));
          if (missing.length) {
            try {
              await table.setMetadata({
                schema: {
                  fields: [
                    ...(metadata.schema?.fields || []),
                    ...missing.map((name) => ({ name, type: 'STRING', mode: 'NULLABLE' })),
                  ],
                },
              });
            } catch (error) {
              console.error(`Loyalty table ${tableName} column migration failed:`, error.message || error);
            }
          }
          continue;
        }
        const schema = [
          { name: LOYALTY_ROW_INDEX_COLUMN, type: 'INT64', mode: 'REQUIRED' },
          ...columns.map((name) => ({ name, type: 'STRING', mode: 'NULLABLE' })),
        ];
        try {
          await dataset.createTable(tableName, { schema });
          createdTitles.push(title);
        } catch (error) {
          const [existsNow] = await table.exists();
          if (!existsNow) throw error;
        }
      }
      if (createdTitles.length) {
        // One-time migration: copy whatever the spreadsheet already holds into the
        // freshly created tables. Never fatal — a missing/empty spreadsheet simply
        // means the program starts out empty in BigQuery.
        try {
          await importLoyaltySheetData(bigquery, createdTitles);
        } catch (error) {
          console.error('Loyalty spreadsheet migration skipped:', error.message || error);
        }
      }
    })().catch((error) => {
      ensureLoyaltyTablesPromise = null;
      throw error;
    });
  }
  return ensureLoyaltyTablesPromise;
}

function createSheetsClient() {
  const auth = new google.auth.GoogleAuth({
    credentials: {
      client_email: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
      private_key: process.env.GOOGLE_PRIVATE_KEY?.replace(/\\n/g, '\n'),
    },
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  });
  return google.sheets({ version: 'v4', auth });
}

// Reads the legacy Loyalty* spreadsheet tabs and copies their rows into the
// BigQuery tables. Only tables that are currently empty are filled, so running
// this twice never duplicates data.
async function importLoyaltySheetData(bigquery, titles = Object.keys(LOYALTY_TABLE_COLUMNS)) {
  const spreadsheetId = process.env.GOOGLE_SPREADSHEET_ID;
  if (!spreadsheetId) return {};
  const sheetsClient = createSheetsClient();
  const spreadsheet = await sheetsClient.spreadsheets.get({ spreadsheetId, fields: 'sheets.properties' });
  const existingTitles = new Set((spreadsheet.data.sheets || []).map((sheet) => sheet.properties?.title));
  const imported = {};
  for (const title of titles) {
    imported[title] = 0;
    if (!existingTitles.has(title)) continue;
    const columns = LOYALTY_TABLE_COLUMNS[title];
    const [alreadyStored] = await bigquery.query({
      query: `SELECT COUNT(*) AS total FROM ${loyaltyTableRef(title)}`,
    });
    if (Number(alreadyStored[0]?.total || 0) > 0) continue;
    const endColumn = String.fromCharCode(64 + columns.length);
    const result = await sheetsClient.spreadsheets.values.get({
      spreadsheetId,
      range: `${title}!A:${endColumn}`,
    });
    const dataRows = (result.data.values || []).slice(1)
      .map((row) => columns.map((_, index) => (row[index] === null || row[index] === undefined ? '' : String(row[index]))))
      .filter((row) => row.some((cell) => cell !== ''));
    if (!dataRows.length) continue;
    await bqLoyaltyInsertRows(bigquery, title, dataRows.map((row, index) => ({ rowNumber: LOYALTY_FIRST_DATA_ROW + index, values: row })));
    imported[title] = dataRows.length;
  }
  return imported;
}

async function bqLoyaltyInsertRows(bigquery, title, entries) {
  if (!entries.length) return;
  const columns = LOYALTY_TABLE_COLUMNS[title];
  const params = {};
  const valuesSql = entries.map(({ rowNumber, values }, index) => {
    params[`row_index_${index}`] = rowNumber;
    columns.forEach((column, columnIndex) => {
      const cell = values[columnIndex];
      params[`${column}_${index}`] = cell === null || cell === undefined ? '' : String(cell);
    });
    return `(@row_index_${index}, ${columns.map((column) => `@${column}_${index}`).join(', ')})`;
  }).join(', ');
  await bigquery.query({
    query: `INSERT INTO ${loyaltyTableRef(title)} (${LOYALTY_ROW_INDEX_COLUMN}, ${columns.join(', ')}) VALUES ${valuesSql}`,
    params,
  });
}

// Returns every stored data row as a full-width positional array, ordered by
// the spreadsheet row number it occupies.
async function bqLoyaltyFetchRows(bigquery, title) {
  await ensureLoyaltyTables(bigquery);
  const columns = LOYALTY_TABLE_COLUMNS[title];
  const [records] = await bigquery.query({
    query: `SELECT ${LOYALTY_ROW_INDEX_COLUMN}, ${columns.join(', ')} FROM ${loyaltyTableRef(title)} ORDER BY ${LOYALTY_ROW_INDEX_COLUMN} ASC`,
  });
  return records.map((record) => ({
    rowNumber: Number(record[LOYALTY_ROW_INDEX_COLUMN]),
    values: columns.map((column) => (record[column] === null || record[column] === undefined ? '' : String(record[column]))),
  }));
}

// Drop-in replacement for `sheets.spreadsheets.values.get({ range })` on the
// loyalty tabs: returns `{ data: { values } }` with the header row first, just
// like the Sheets API did.
async function bqLoyaltyValuesGet(range) {
  const bigquery = getBigQueryClient();
  const { title, startColumn, endColumn, startRow, endRow } = parseLoyaltyRange(range);
  const stored = await bqLoyaltyFetchRows(bigquery, title);
  const width = LOYALTY_TABLE_COLUMNS[title].length;
  const lastRow = stored.length ? stored[stored.length - 1].rowNumber : 1;
  const grid = [LOYALTY_SHEETS[title].slice()];
  for (let rowNumber = LOYALTY_FIRST_DATA_ROW; rowNumber <= lastRow; rowNumber += 1) {
    grid[rowNumber - 1] = stored.find((entry) => entry.rowNumber === rowNumber)?.values || new Array(width).fill('');
  }
  const firstRow = startRow || 1;
  const lastRequestedRow = endRow || grid.length;
  const values = grid.slice(firstRow - 1, lastRequestedRow)
    .map((row) => (row || []).slice(startColumn, endColumn + 1));
  // Sheets omits trailing empty rows; mirror that so existing emptiness checks behave.
  while (values.length && values[values.length - 1].every((cell) => cell === '')) values.pop();
  return { data: { values } };
}

// Drop-in replacement for `sheets.spreadsheets.values.update({ range, values })`.
// Writes are addressed by spreadsheet row number and only touch the columns the
// range covers; rows that do not exist yet are created (as Sheets would).
async function bqLoyaltyValuesUpdate(range, values) {
  const bigquery = getBigQueryClient();
  const { title, startColumn, endColumn, startRow } = parseLoyaltyRange(range);
  const columns = LOYALTY_TABLE_COLUMNS[title];
  const stored = await bqLoyaltyFetchRows(bigquery, title);
  const storedByRow = new Map(stored.map((entry) => [entry.rowNumber, entry.values]));
  const inserts = [];
  for (const [offset, rowValues] of (values || []).entries()) {
    const rowNumber = (startRow || 1) + offset;
    if (rowNumber < LOYALTY_FIRST_DATA_ROW) continue;
    const current = storedByRow.get(rowNumber) || new Array(columns.length).fill('');
    const next = current.slice();
    for (let column = startColumn; column <= endColumn; column += 1) {
      const cell = rowValues?.[column - startColumn];
      next[column] = cell === null || cell === undefined ? '' : String(cell);
    }
    if (storedByRow.has(rowNumber)) {
      const params = { where_row_index: rowNumber };
      columns.forEach((column, index) => { params[`set_${column}`] = next[index]; });
      await bigquery.query({
        query: `UPDATE ${loyaltyTableRef(title)} SET ${columns.map((column) => `${column} = @set_${column}`).join(', ')} WHERE ${LOYALTY_ROW_INDEX_COLUMN} = @where_row_index`,
        params,
      });
    } else {
      inserts.push({ rowNumber, values: next });
    }
  }
  if (inserts.length) await bqLoyaltyInsertRows(bigquery, title, inserts);
}

// Drop-in replacement for `sheets.spreadsheets.values.append({ range, values })`.
async function bqLoyaltyValuesAppend(range, values) {
  const bigquery = getBigQueryClient();
  const { title, startColumn, endColumn } = parseLoyaltyRange(range);
  const columns = LOYALTY_TABLE_COLUMNS[title];
  if (title === 'LoyaltyLedger' && values?.length) {
    await ensureLoyaltyTables(bigquery);
    const params = {};
    const inserts = values.map((rowValues, index) => {
      columns.forEach((column, columnIndex) => {
        const cell = columnIndex >= startColumn && columnIndex <= endColumn ? rowValues?.[columnIndex - startColumn] : '';
        params[`${column}_${index}`] = cell === null || cell === undefined ? '' : String(cell);
      });
      return `INSERT INTO ${loyaltyTableRef(title)} (row_index, ${columns.join(', ')})
        SELECT COALESCE(MAX(row_index), 1) + 1, ${columns.map((column) => `@${column}_${index}`).join(', ')} FROM ${loyaltyTableRef(title)};`;
    });
    await bigquery.query({
      query: `BEGIN TRANSACTION;
        UPDATE ${loyaltyTableRef('LoyaltyMembers')} SET updated_at = updated_at
          WHERE row_index = (SELECT MIN(row_index) FROM ${loyaltyTableRef('LoyaltyMembers')});
        ASSERT @@row_count = 1 AS 'Loyalty ledger lock unavailable';
        ${inserts.join('\n')}
        COMMIT TRANSACTION;`,
      params,
    });
    return;
  }
  const stored = await bqLoyaltyFetchRows(bigquery, title);
  let nextRowNumber = stored.length
    ? stored[stored.length - 1].rowNumber + 1
    : LOYALTY_FIRST_DATA_ROW;
  const entries = (values || []).map((rowValues) => {
    const next = new Array(columns.length).fill('');
    for (let column = startColumn; column <= endColumn; column += 1) {
      const cell = rowValues?.[column - startColumn];
      next[column] = cell === null || cell === undefined ? '' : String(cell);
    }
    return { rowNumber: nextRowNumber++, values: next };
  });
  await bqLoyaltyInsertRows(bigquery, title, entries);
}

async function claimLoyaltyGoldCard(token, email, claimedAt, memberId) {
  const bigquery = getBigQueryClient();
  const [job] = await bigquery.createQueryJob({
    query: `UPDATE ${loyaltyTableRef('LoyaltyGoldCards')}
      SET claimed_at = IF(claimed_at = '', @claimed_at, claimed_at), member_email = @email, status = 'active', member_id = @memberId
      WHERE token = @token AND (claimed_at = '' OR member_email = @email)`,
    params: { token, email, claimed_at: claimedAt, memberId },
  });
  await job.getQueryResults();
  const [metadata] = await job.getMetadata();
  return Number(metadata.statistics?.query?.numDmlAffectedRows) === 1;
}

async function claimUnassignedGoldCard(token, email, claimedAt, memberId) {
  const bigquery = getBigQueryClient();
  const [job] = await bigquery.createQueryJob({
    query: `UPDATE ${loyaltyTableRef('LoyaltyGoldCards')}
      SET claimed_at = @claimed_at, member_email = @email, status = 'active', member_id = @memberId
      WHERE token = @token AND claimed_at = '' AND member_email = ''
        AND (status = 'unassigned' OR status = '')`,
    params: { token, email, claimed_at: claimedAt, memberId },
  });
  await job.getQueryResults();
  const [metadata] = await job.getMetadata();
  return Number(metadata.statistics?.query?.numDmlAffectedRows) === 1;
}

async function assignAvailableGoldCard(rows, email, claimedAt, memberId) {
  for (const row of rows) {
    if (!row[0] || !/^[A-Za-z0-9_-]{43}$/.test(row[1] || '') || row[3] || row[4] ||
        !['', 'unassigned'].includes(row[5] || '')) continue;
    if (await claimUnassignedGoldCard(row[1], email, claimedAt, memberId)) {
      return { cardId: row[0], token: row[1] };
    }
  }
  return null;
}

function createUniqueGoldCard(existingIds, existingTokens, createdAt) {
  let cardId = '';
  do {
    cardId = `MTT-${crypto.randomBytes(6).readUIntBE(0, 6).toString().padStart(15, '0')}`;
  } while (existingIds.has(cardId));
  existingIds.add(cardId);

  let token = '';
  do {
    token = crypto.randomBytes(32).toString('base64url');
  } while (existingTokens.has(token));
  existingTokens.add(token);
  return { cardId, token, createdAt };
}

function getGoldCardUrl(req, token) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(String(token || ''))) {
    throw new Error('Unable to create a valid Gold card link.');
  }
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  if (!host || /[\r\n/]/.test(host)) throw new Error('Unable to determine the public app address for the Gold card link.');
  const protocol = req.headers['x-forwarded-proto'] === 'http' ? 'http' : 'https';
  return `${protocol}://${host}/card/${token}`;
}

// Removes rows by spreadsheet row number and closes the resulting gaps so the
// "array position + 1 === row number" contract holds for later reads.
async function bqLoyaltyDeleteRows(title, rowNumbers) {
  const unique = [...new Set((rowNumbers || []).map((rowNumber) => Number(rowNumber)))]
    .filter((rowNumber) => Number.isFinite(rowNumber) && rowNumber >= LOYALTY_FIRST_DATA_ROW);
  if (!unique.length) return;
  const bigquery = getBigQueryClient();
  await ensureLoyaltyTables(bigquery);
  await bigquery.query({
    query: `DELETE FROM ${loyaltyTableRef(title)} WHERE ${LOYALTY_ROW_INDEX_COLUMN} IN UNNEST(@row_indexes)`,
    params: { row_indexes: unique },
  });
  const stored = await bqLoyaltyFetchRows(bigquery, title);
  const renumbered = stored
    .map((entry, index) => ({ entry, nextRowNumber: LOYALTY_FIRST_DATA_ROW + index }))
    .filter(({ entry, nextRowNumber }) => entry.rowNumber !== nextRowNumber);
  for (const { entry, nextRowNumber } of renumbered) {
    await bigquery.query({
      query: `UPDATE ${loyaltyTableRef(title)} SET ${LOYALTY_ROW_INDEX_COLUMN} = @next WHERE ${LOYALTY_ROW_INDEX_COLUMN} = @current`,
      params: { next: nextRowNumber, current: entry.rowNumber },
    });
  }
}
// --- end BigQuery-backed loyalty program tables -----------------------------

function parseCookies(req) {
  return Object.fromEntries((req.headers.cookie || '').split(';').filter(Boolean).map((part) => {
    const index = part.indexOf('=');
    const value = part.slice(index + 1);
    try {
      return [part.slice(0, index).trim(), decodeURIComponent(value)];
    } catch {
      return [part.slice(0, index).trim(), ''];
    }
  }));
}

function signTherapistSession(therapistId) {
  const payload = Buffer.from(JSON.stringify({ therapistId, expiresAt: Date.now() + 8 * 60 * 60 * 1000 })).toString('base64url');
  const signature = crypto.createHmac('sha256', THERAPIST_SESSION_SECRET).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

function getTherapistSession(req) {
  if (!THERAPIST_SESSION_SECRET) return null;
  const value = parseCookies(req).mtt_therapist_session || '';
  const [payload, signature] = value.split('.');
  if (!payload || !signature) return null;
  const expected = crypto.createHmac('sha256', THERAPIST_SESSION_SECRET).update(payload).digest('base64url');
  if (signature.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return null;
  try {
    const session = JSON.parse(Buffer.from(payload, 'base64url').toString());
    return session.expiresAt > Date.now() ? session : null;
  } catch {
    return null;
  }
}

function getTherapistAccounts() {
  try {
    const accounts = JSON.parse(THERAPIST_ACCOUNTS);
    return Array.isArray(accounts) ? accounts : [];
  } catch {
    throw new Error('THERAPIST_ACCOUNTS must be valid JSON');
  }
}

function verifyPassword(password, storedHash) {
  const [algorithm, salt, digest] = String(storedHash || '').split('$');
  if (algorithm !== 'scrypt' || !salt || !digest) return false;
  const actual = crypto.scryptSync(password, salt, 64).toString('hex');
  return actual.length === digest.length && crypto.timingSafeEqual(Buffer.from(actual), Buffer.from(digest));
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  return `scrypt$${salt}$${crypto.scryptSync(password, salt, 64).toString('hex')}`;
}

function therapistCookie(value, maxAge) {
  return `mtt_therapist_session=${encodeURIComponent(value)}; Max-Age=${maxAge}; Path=/; HttpOnly; SameSite=Strict; Secure`;
}

function signOwnerSession(account) {
  const payload = Buffer.from(JSON.stringify({
    userId: account.id,
    email: account.email,
    name: account.name || '',
    role: account.role,
    branchIds: account.branchIds || [],
    expiresAt: Date.now() + 8 * 60 * 60 * 1000,
  })).toString('base64url');
  const signature = crypto.createHmac('sha256', OWNER_ADMIN_SESSION_SECRET).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

function dashboardOtpConfigurationIssues() {
  const issues = [];
  if (OWNER_ADMIN_SESSION_SECRET.length < 32) issues.push('OWNER_ADMIN_SESSION_SECRET (at least 32 characters)');
  if (!GOOGLE_OAUTH_CLIENT_ID) issues.push('GOOGLE_OAUTH_CLIENT_ID');
  if (!GOOGLE_OAUTH_CLIENT_SECRET) issues.push('GOOGLE_OAUTH_CLIENT_SECRET');
  if (!GOOGLE_OAUTH_REFRESH_TOKEN) issues.push('GOOGLE_OAUTH_REFRESH_TOKEN');
  if (!/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(GOOGLE_GMAIL_SENDER_EMAIL)) issues.push('GOOGLE_GMAIL_SENDER_EMAIL (a valid email address)');
  return issues;
}

function isDashboardOtpConfigured() {
  return dashboardOtpConfigurationIssues().length === 0;
}

function isOwnerAuthConfigured() {
  return /^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(OWNER_ADMIN_EMAIL)
    && OWNER_ADMIN_PASSWORD.length >= 16
    && isDashboardOtpConfigured();
}

async function getOwnerSession(req) {
  if (!isDashboardOtpConfigured()) return null;
  const value = parseCookies(req).mtt_owner_session || '';
  const [payload, signature] = value.split('.');
  if (!payload || !signature) return null;
  const expected = crypto.createHmac('sha256', OWNER_ADMIN_SESSION_SECRET).update(payload).digest('base64url');
  if (signature.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return null;
  let session;
  try {
    session = JSON.parse(Buffer.from(payload, 'base64url').toString());
  } catch {
    return null;
  }
  if (!session.userId || !session.email || !['owner', 'branch_manager', 'branch_receptionist'].includes(session.role)
    || !Array.isArray(session.branchIds) || session.expiresAt <= Date.now()) return null;
  if (session.userId === 'env-owner' && session.email === OWNER_ADMIN_EMAIL) return session;
  const account = await findDashboardUser(session.email);
  return account && account.id === session.userId
    ? { ...session, name: account.name, role: account.role, branchIds: account.branchIds }
    : null;
}

function ownerCookie(value, maxAge) {
  return `mtt_owner_session=${encodeURIComponent(value)}; Max-Age=${maxAge}; Path=/; HttpOnly; SameSite=Strict; Secure`;
}

const DASHBOARD_DEVICE_MAX_AGE = 90 * 24 * 60 * 60;

function dashboardDeviceCookie(value, maxAge = DASHBOARD_DEVICE_MAX_AGE) {
  return `mtt_dashboard_device=${encodeURIComponent(value)}; Max-Age=${maxAge}; Path=/; HttpOnly; SameSite=Strict; Secure`;
}

function dashboardDeviceSignature(payload, account) {
  const credential = account.id === 'env-owner' ? OWNER_ADMIN_PASSWORD : account.passwordHash;
  return crypto.createHmac('sha256', OWNER_ADMIN_SESSION_SECRET)
    .update(JSON.stringify(['dashboard-device-v1', payload, account.id, account.email, credential]))
    .digest('base64url');
}

function signDashboardDevice(account) {
  const payload = Buffer.from(JSON.stringify({
    expiresAt: Date.now() + DASHBOARD_DEVICE_MAX_AGE * 1000,
  })).toString('base64url');
  return `${payload}.${dashboardDeviceSignature(payload, account)}`;
}

function isRegisteredDashboardDevice(req, account) {
  const value = parseCookies(req).mtt_dashboard_device || '';
  if (value.length > 512) return false;
  const [payload, signature, extra] = value.split('.');
  if (!payload || !signature || extra !== undefined) return false;
  const expected = Buffer.from(dashboardDeviceSignature(payload, account));
  const provided = Buffer.from(signature);
  if (provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) return false;
  try {
    const { expiresAt } = JSON.parse(Buffer.from(payload, 'base64url').toString());
    return Number.isFinite(expiresAt) && expiresAt > Date.now()
      && expiresAt <= Date.now() + DASHBOARD_DEVICE_MAX_AGE * 1000;
  } catch {
    return false;
  }
}

function dashboardUsersTableRef() {
  return `\`${BIGQUERY_PROJECT_ID}.${BIGQUERY_DATASET_ID}.${DASHBOARD_USERS_TABLE}\``;
}

function dashboardLoginChallengesTableRef() {
  return `\`${BIGQUERY_PROJECT_ID}.${BIGQUERY_DATASET_ID}.${DASHBOARD_LOGIN_CHALLENGES_TABLE}\``;
}

let dashboardAuthTablesPromise = null;
async function ensureDashboardAuthTables(bigquery = getBigQueryClient()) {
  if (!dashboardAuthTablesPromise) {
    dashboardAuthTablesPromise = (async () => {
      const dataset = bigquery.dataset(BIGQUERY_DATASET_ID);
      const [datasetExists] = await dataset.exists();
      if (!datasetExists) throw new Error(`BigQuery dataset ${BIGQUERY_DATASET_ID} does not exist`);
      for (const [tableName, fields] of [
        [DASHBOARD_USERS_TABLE, [
          { name: 'id', type: 'STRING' }, { name: 'email', type: 'STRING' },
          { name: 'name', type: 'STRING' }, { name: 'password_hash', type: 'STRING' },
          { name: 'role', type: 'STRING' }, { name: 'branch_ids', type: 'STRING' },
          { name: 'status', type: 'STRING' }, { name: 'receives_alerts', type: 'BOOLEAN' },
          { name: 'created_at', type: 'STRING' },
          { name: 'updated_at', type: 'STRING' },
        ]],
        [DASHBOARD_LOGIN_CHALLENGES_TABLE, [
          { name: 'id', type: 'STRING' }, { name: 'email', type: 'STRING' },
          { name: 'otp_hash', type: 'STRING' }, { name: 'expires_at', type: 'STRING' },
          { name: 'attempts', type: 'INTEGER' }, { name: 'consumed', type: 'BOOLEAN' },
        ]],
      ]) {
        const table = dataset.table(tableName);
        const [exists] = await table.exists();
        if (!exists) {
          try {
            await dataset.createTable(tableName, {
              schema: fields.map((field) => ({ ...field, mode: 'NULLABLE' })),
            });
          } catch (error) {
            if (error.code !== 409 && error.status !== 409) throw error;
          }
        }
        if (tableName === DASHBOARD_USERS_TABLE) {
          const [metadata] = await table.getMetadata();
          const existingFields = metadata.schema?.fields || [];
          if (!existingFields.some((field) => field.name === 'receives_alerts')) {
            await table.setMetadata({
              schema: { fields: [...existingFields, { name: 'receives_alerts', type: 'BOOLEAN', mode: 'NULLABLE' }] },
            });
          }
        }
      }
    })().catch((error) => {
      dashboardAuthTablesPromise = null;
      throw error;
    });
  }
  await dashboardAuthTablesPromise;
}

async function hasStoredDashboardOwner(bigquery = getBigQueryClient()) {
  await ensureDashboardAuthTables(bigquery);
  const [owners] = await bigquery.query({
    query: `SELECT id FROM ${dashboardUsersTableRef()} WHERE role = 'owner' LIMIT 1`,
  });
  return owners.length > 0;
}

async function isInitialOwnerSetupAvailable(bigquery = getBigQueryClient()) {
  if (OWNER_INITIAL_SETUP_SECRET.length < 32 || !isDashboardOtpConfigured() || isOwnerAuthConfigured()) return false;
  return !await hasStoredDashboardOwner(bigquery);
}

async function findDashboardUser(email) {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  if (isOwnerAuthConfigured() && normalizedEmail === OWNER_ADMIN_EMAIL) {
    return {
      id: 'env-owner',
      email: OWNER_ADMIN_EMAIL,
      name: 'Practice owner',
      role: 'owner',
      branchIds: [],
      passwordHash: '',
    };
  }
  const bigquery = getBigQueryClient();
  await ensureDashboardAuthTables(bigquery);
  const [rows] = await bigquery.query({
    query: `SELECT id, email, name, password_hash, role, branch_ids, status FROM ${dashboardUsersTableRef()} WHERE LOWER(email) = @email AND status = 'active' LIMIT 1`,
    params: { email: normalizedEmail },
  });
  const row = rows[0];
  if (!row) return null;
  let branchIds;
  try {
    branchIds = JSON.parse(row.branch_ids || '[]');
  } catch {
    throw new Error(`Dashboard account ${normalizedEmail} has invalid branch assignments`);
  }
  return {
    id: row.id,
    email: String(row.email).toLowerCase(),
    name: row.name || '',
    role: row.role,
    branchIds: Array.isArray(branchIds) ? branchIds.map(String) : [],
    passwordHash: row.password_hash,
  };
}

async function getDashboardBranchNames(sheets, session) {
  if (!session || session.role === 'owner') return null;
  const ids = new Set(session.branchIds.map(String));
  return new Set((await getBranches(sheets))
    .filter((branch) => ids.has(String(branch.id)))
    .map((branch) => String(branch.name).trim().toLowerCase()));
}

function verifyDashboardPassword(password, account) {
  if (account.id === 'env-owner') {
    const provided = Buffer.from(String(password || ''));
    const expected = Buffer.from(OWNER_ADMIN_PASSWORD);
    return provided.length === expected.length && crypto.timingSafeEqual(provided, expected);
  }
  return verifyPassword(password, account.passwordHash);
}

function dashboardOtpHash(challengeId, code) {
  return crypto.createHmac('sha256', OWNER_ADMIN_SESSION_SECRET)
    .update(`${challengeId}:${code}`)
    .digest('hex');
}

async function sendDashboardOtp(email, code) {
  const raw = [
    `From: ${GOOGLE_GMAIL_SENDER_EMAIL}`,
    `To: ${email}`,
    `Subject: Your MY THAI THAI dashboard sign-in code`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    '',
    `Your dashboard verification code is ${code}. It expires in 10 minutes. If you did not request this code, you can ignore this email.`,
  ].join('\r\n');
  await sendGmailMessage(createGmailApi(), {
    userId: 'me',
    requestBody: { raw: Buffer.from(raw).toString('base64url') },
  });
}

function isSameOriginRequest(req) {
  const origin = req.headers.origin;
  if (!origin) return false;
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  const protocol = req.headers['x-forwarded-proto'] || 'https';
  return origin === `${protocol}://${host}`;
}

function parseBookingDateTime(date, time) {
  const match = /^(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec(normalizeBookingTime(time || ''));
  if (!date || !match) {
    throw new Error('Booking date and time must be provided as YYYY-MM-DD and h:mm AM/PM');
  }

  let hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour < 1 || hour > 12 || minute > 59) {
    throw new Error('Booking time is invalid');
  }
  if (match[3].toUpperCase() === 'PM' && hour !== 12) hour += 12;
  if (match[3].toUpperCase() === 'AM' && hour === 12) hour = 0;

  return `${date}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00`;
}

function addMinutes(dateTime, minutes) {
  const [date, time] = dateTime.split('T');
  const [hours, mins, seconds] = time.split(':').map(Number);
  const value = new Date(Date.UTC(
    Number(date.slice(0, 4)),
    Number(date.slice(5, 7)) - 1,
    Number(date.slice(8, 10)),
    hours,
    mins,
    seconds,
  ));
  value.setUTCMinutes(value.getUTCMinutes() + minutes);
  return `${value.getUTCFullYear()}-${String(value.getUTCMonth() + 1).padStart(2, '0')}-${String(value.getUTCDate()).padStart(2, '0')}T${String(value.getUTCHours()).padStart(2, '0')}:${String(value.getUTCMinutes()).padStart(2, '0')}:${String(value.getUTCSeconds()).padStart(2, '0')}`;
}

// Reused by find-booking/cancel-booking to decide whether a cancellation
// still qualifies for a refund under the 24-hour cancellation policy.
const BOOKING_CANCELLATION_WINDOW_HOURS = 24;
function computeBookingRefundEligibility(date, time) {
  try {
    const startDateTime = parseBookingDateTime(date, time);
    const startInstant = new Date(`${startDateTime}-04:00`).getTime();
    if (Number.isNaN(startInstant)) return { hoursUntil: null, eligible: false };
    const hoursUntil = (startInstant - Date.now()) / (1000 * 60 * 60);
    return { hoursUntil, eligible: hoursUntil >= BOOKING_CANCELLATION_WINDOW_HOURS };
  } catch {
    return { hoursUntil: null, eligible: false };
  }
}


function getTherapistFromDescription(description = '') {
  return description.match(/^Therapist:\s*(.+)$/m)?.[1]?.trim() || '';
}

function calendarBookingReference(event) {
  return event.extendedProperties?.private?.bookingId ||
    event.extendedProperties?.private?.wixBookingId ||
    parseBookingFieldsFromDescription(event.description || '').bookingId;
}

function isBlockingCalendarEvent(event, bookingRows) {
  if (event.status === 'cancelled') return false;
  const bookingId = calendarBookingReference(event);
  const linked = bookingRows.find((row) => (event.id && row[16] === event.id) ||
    (bookingId && row[0] === bookingId));
  if (linked && ['Cancelled', 'No Show'].includes(String(linked[24] || ''))) return false;
  return !bookingId || Boolean(linked);
}

function therapistAssignmentNames(value, roster = []) {
  let remaining = String(value || '').trim();
  if (!remaining) return [];
  const names = [...new Set(roster.map((name) => String(name || '').trim()).filter(Boolean))]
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

function findBookingService(serviceName, services) {
  const exactMatch = services.find((service) => service.name === serviceName);
  if (exactMatch) return exactMatch;
  const hotStoneService = services.find((service) => /hot stone add-?on/i.test(service.name || ''));
  const addOnSuffix = hotStoneService ? ` + ${hotStoneService.name}` : '';
  if (!addOnSuffix || !String(serviceName || '').endsWith(addOnSuffix)) return null;
  const baseServiceName = String(serviceName).slice(0, -addOnSuffix.length);
  return services.find((service) => service.name === baseServiceName) || null;
}

function parseBookingFieldsFromDescription(description = '') {
  const field = (label) => description.match(new RegExp(`^${label}:\\s*(.+)$`, 'm'))?.[1]?.trim() || '';
  const paid = field('Paid').replace(/^\$/, '');
  const total = field('Total').replace(/^\$/, '');
  return {
    bookingId: field('Booking'),
    customerName: field('Customer'),
    phone: field('Phone'),
    email: field('Email'),
    serviceName: field('Service'),
    therapistName: field('Therapist'),
    paymentOption: field('Payment'),
    paidAmount: Number(paid) || 0,
    total: Number(total) || 0,
  };
}

function getLocalDateTime(value) {
  const date = new Date(value);
  return {
    date: new Intl.DateTimeFormat('en-CA', {
      timeZone: CALENDAR_TIME_ZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(date),
    time: new Intl.DateTimeFormat('en-US', {
      timeZone: CALENDAR_TIME_ZONE,
      hour: 'numeric',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(date),
  };
}

function getCalendarTimeRange(start, end) {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: CALENDAR_TIME_ZONE,
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  });
  const startLabel = start ? formatter.format(new Date(start)) : '';
  const endLabel = end ? formatter.format(new Date(end)) : '';
  return endLabel ? `${startLabel} - ${endLabel}` : startLabel;
}

function shiftDate(dateString, days) {
  const date = new Date(`${dateString}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function hasTimeOverlap(startA, endA, startB, endB) {
  return new Date(startA).getTime() < new Date(endB).getTime() &&
    new Date(endA).getTime() > new Date(startB).getTime();
}

function hasTimeOverlapWithTherapistBuffer(startA, endA, startB, endB, bufferMinutes) {
  const bufferMs = bufferMinutes * 60000;
  const firstStart = new Date(startA).getTime();
  const firstEnd = new Date(endA).getTime();
  const secondStart = new Date(startB).getTime();
  const secondEnd = new Date(endB).getTime();
  return firstStart < secondEnd + bufferMs && firstEnd + bufferMs > secondStart;
}

async function findExistingPatientHistory(bigquery, sheets, payload) {
  const result = await bqPatientHistoryValuesGet(bigquery, sheets);
  const rows = result.data.values || [];
  const email = String(payload.email || '').trim().toLowerCase();
  const phone = String(payload.phone || '').replace(/\D/g, '');
  const row = rows.slice(1).reverse().find((candidate) => {
    const rowEmail = String(candidate[6] || '').trim().toLowerCase();
    const rowPhone = String(candidate[5] || '').replace(/\D/g, '');
    return (email && rowEmail === email) || (phone && rowPhone === phone);
  });
  if (!row) return null;

  return {
    dateOfBirth: row[3] || '',
    gender: row[4] || '',
    address: row[7] || '',
    city: row[8] || '',
    postalCode: row[9] || '',
    heardAbout: row[10] || '',
    conditions: {
      heart: row[11] || '', bloodPressure: row[12] || '', diabetes: row[13] || '',
      cancer: row[14] || '', headaches: row[15] || '', boneJoint: row[16] || '',
      brokenBones: row[17] || '', osteoporosis: row[18] || '', allergies: row[19] || '',
      surgeries: row[20] || '', numbness: row[21] || '', skinSensitivity: row[22] || '',
      pregnant: row[23] || '', medications: row[24] || '',
    },
    details: row[25] || '',
    painAreas: row[26] || '',
    bodyAreas: row[27] || '',
    pressure: row[28] || '',
    consent: true,
    signature: row[30] || '',
    signatureDate: row[31] || '',
  };
}

async function ensurePatientHistorySheet(sheets) {
  const spreadsheet = await sheets.spreadsheets.get({
    spreadsheetId: PATIENT_HISTORY_SPREADSHEET_ID,
    fields: 'sheets.properties',
  });
  const existingTitles = new Set((spreadsheet.data.sheets || []).map((sheet) => sheet.properties?.title));
  const requests = [];
  if (!existingTitles.has('PatientHistory')) {
    requests.push({ addSheet: { properties: { title: 'PatientHistory' } } });
  }
  if (!existingTitles.has('TherapistAccounts')) {
    requests.push({ addSheet: { properties: { title: 'TherapistAccounts' } } });
  }
  if (!requests.length) return;

  await sheets.spreadsheets.batchUpdate({
    spreadsheetId: PATIENT_HISTORY_SPREADSHEET_ID,
    requestBody: { requests },
  });
}

async function ensureTherapistProfilesSheet(sheets) {
  const spreadsheet = await sheets.spreadsheets.get({
    spreadsheetId: PATIENT_HISTORY_SPREADSHEET_ID,
    fields: 'sheets.properties',
  });
  const exists = (spreadsheet.data.sheets || [])
    .some((sheet) => sheet.properties?.title === 'TherapistProfiles');
  if (!exists) {
    try {
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId: PATIENT_HISTORY_SPREADSHEET_ID,
        requestBody: { requests: [{ addSheet: { properties: { title: 'TherapistProfiles' } } }] },
      });
    } catch (error) {
      const refreshed = await sheets.spreadsheets.get({
        spreadsheetId: PATIENT_HISTORY_SPREADSHEET_ID,
        fields: 'sheets.properties',
      });
      const createdByConcurrentRequest = (refreshed.data.sheets || [])
        .some((sheet) => sheet.properties?.title === 'TherapistProfiles');
      if (!createdByConcurrentRequest) throw error;
    }
  }

  const headers = ['Therapist ID', 'Email', 'Phone', 'Specialties', 'Certifications', 'Bio', 'Updated At'];
  const headerResult = await sheets.spreadsheets.values.get({
    spreadsheetId: PATIENT_HISTORY_SPREADSHEET_ID,
    range: 'TherapistProfiles!A1:G1',
  });
  if (!headerResult.data.values?.[0]?.length) {
    await sheets.spreadsheets.values.update({
      spreadsheetId: PATIENT_HISTORY_SPREADSHEET_ID,
      range: 'TherapistProfiles!A1:G1',
      valueInputOption: 'RAW',
      requestBody: { values: [headers] },
    });
  } else if (headers.some((header, index) => headerResult.data.values[0][index] !== header)) {
    throw new Error('TherapistProfiles sheet has an unexpected header format');
  }
}

async function ensureTherapistNotesSheet(sheets) {
  const spreadsheet = await sheets.spreadsheets.get({
    spreadsheetId: PATIENT_HISTORY_SPREADSHEET_ID,
    fields: 'sheets.properties',
  });
  const exists = (spreadsheet.data.sheets || [])
    .some((sheet) => sheet.properties?.title === 'TherapistNotes');
  if (!exists) {
    try {
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId: PATIENT_HISTORY_SPREADSHEET_ID,
        requestBody: { requests: [{ addSheet: { properties: { title: 'TherapistNotes' } } }] },
      });
    } catch (error) {
      const refreshed = await sheets.spreadsheets.get({
        spreadsheetId: PATIENT_HISTORY_SPREADSHEET_ID,
        fields: 'sheets.properties',
      });
      const createdByConcurrentRequest = (refreshed.data.sheets || [])
        .some((sheet) => sheet.properties?.title === 'TherapistNotes');
      if (!createdByConcurrentRequest) throw error;
    }
  }

  const headers = ['Note ID', 'Therapist ID', 'Booking ID', 'Patient Name', 'Category', 'Note', 'Created At'];
  const headerResult = await sheets.spreadsheets.values.get({
    spreadsheetId: PATIENT_HISTORY_SPREADSHEET_ID,
    range: 'TherapistNotes!A1:G1',
  });
  if (!headerResult.data.values?.[0]?.length) {
    await sheets.spreadsheets.values.update({
      spreadsheetId: PATIENT_HISTORY_SPREADSHEET_ID,
      range: 'TherapistNotes!A1:G1',
      valueInputOption: 'RAW',
      requestBody: { values: [headers] },
    });
  } else if (headers.some((header, index) => headerResult.data.values[0][index] !== header)) {
    throw new Error('TherapistNotes sheet has an unexpected header format');
  }
}

async function ensureAppointmentNotesSheet(sheets) {
  const spreadsheet = await sheets.spreadsheets.get({
    spreadsheetId: PATIENT_HISTORY_SPREADSHEET_ID,
    fields: 'sheets.properties',
  });
  const exists = (spreadsheet.data.sheets || [])
    .some((sheet) => sheet.properties?.title === 'AppointmentNotes');
  if (!exists) {
    try {
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId: PATIENT_HISTORY_SPREADSHEET_ID,
        requestBody: { requests: [{ addSheet: { properties: { title: 'AppointmentNotes' } } }] },
      });
    } catch (error) {
      const refreshed = await sheets.spreadsheets.get({
        spreadsheetId: PATIENT_HISTORY_SPREADSHEET_ID,
        fields: 'sheets.properties',
      });
      const createdByConcurrentRequest = (refreshed.data.sheets || [])
        .some((sheet) => sheet.properties?.title === 'AppointmentNotes');
      if (!createdByConcurrentRequest) throw error;
    }
  }

  const headers = ['Note ID', 'Booking ID', 'Note', 'Created By', 'Created At'];
  const headerResult = await sheets.spreadsheets.values.get({
    spreadsheetId: PATIENT_HISTORY_SPREADSHEET_ID,
    range: 'AppointmentNotes!A1:E1',
  });
  if (!headerResult.data.values?.[0]?.length) {
    await sheets.spreadsheets.values.update({
      spreadsheetId: PATIENT_HISTORY_SPREADSHEET_ID,
      range: 'AppointmentNotes!A1:E1',
      valueInputOption: 'RAW',
      requestBody: { values: [headers] },
    });
  } else if (headers.some((header, index) => headerResult.data.values[0][index] !== header)) {
    throw new Error('AppointmentNotes sheet has an unexpected header format');
  }
}

async function ensureBusinessProfileSheet(sheets) {
  const spreadsheetId = process.env.GOOGLE_SPREADSHEET_ID;
  if (!spreadsheetId) throw new Error('GOOGLE_SPREADSHEET_ID is not configured');
  const spreadsheet = await sheets.spreadsheets.get({
    spreadsheetId,
    fields: 'sheets.properties',
  });
  const exists = (spreadsheet.data.sheets || [])
    .some((sheet) => sheet.properties?.title === 'BusinessProfile');
  if (!exists) {
    try {
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: { requests: [{ addSheet: { properties: { title: 'BusinessProfile' } } }] },
      });
    } catch (error) {
      const refreshed = await sheets.spreadsheets.get({
        spreadsheetId,
        fields: 'sheets.properties',
      });
      const createdByConcurrentRequest = (refreshed.data.sheets || [])
        .some((sheet) => sheet.properties?.title === 'BusinessProfile');
      if (!createdByConcurrentRequest) throw error;
    }
  }
  const header = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range: 'BusinessProfile!A1:M1',
  });
  const headerRow = header.data.values?.[0] || [];
  if (BUSINESS_PROFILE_FIELDS.some((field, index) => headerRow[index] !== field) || headerRow.length !== BUSINESS_PROFILE_FIELDS.length) {
    const previousValues = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range: 'BusinessProfile!A2:M2',
    });
    const previousRow = previousValues.data.values?.[0] || [];
    const previousProfile = Object.fromEntries(headerRow.map((field, index) => [field, previousRow[index]]));
    const hasKnownProfileHeader = [...LEGACY_BUSINESS_PROFILE_FIELDS, ...BUSINESS_PROFILE_FIELDS]
      .some((field) => Object.hasOwn(previousProfile, field));
    const migratedProfile = BUSINESS_PROFILE_FIELDS.map((field) => (
      previousProfile[field] === undefined
        ? DEFAULT_BUSINESS_PROFILE[field] ?? ''
        : previousProfile[field]
    ));
    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range: 'BusinessProfile!A1:M1',
      valueInputOption: 'RAW',
      requestBody: { values: [BUSINESS_PROFILE_FIELDS] },
    });
    if (hasKnownProfileHeader || previousRow.some((value) => value !== undefined && value !== '')) {
      await sheets.spreadsheets.values.update({
        spreadsheetId,
        range: 'BusinessProfile!A2:M2',
        valueInputOption: 'RAW',
        requestBody: { values: [migratedProfile] },
      });
    }
  }
}

async function getBusinessProfile(sheets) {
  const profile = await getAppointmentConfigOrSheets(sheets, 'business_profile', async () => {
    await ensureBusinessProfileSheet(sheets);
    const result = await sheets.spreadsheets.values.get({
      spreadsheetId: process.env.GOOGLE_SPREADSHEET_ID,
      range: 'BusinessProfile!A1:M2',
    });
    const row = result.data.values?.[1] || [];
    return Object.fromEntries(BUSINESS_PROFILE_FIELDS.map((field, index) => [
      field,
      row[index] === undefined ? DEFAULT_BUSINESS_PROFILE[field] : row[index],
    ]));
  });
  return { ...DEFAULT_BUSINESS_PROFILE, ...profile };
}

function therapistBufferMinutes(profile) {
  const minutes = Number(profile?.therapistBufferMinutes ?? DEFAULT_BUSINESS_PROFILE.therapistBufferMinutes);
  if (!Number.isInteger(minutes) || minutes < 0 || minutes > 120 || minutes % 15 !== 0) {
    throw new Error('Configured therapist appointment gap must be from 0 to 120 minutes in 15-minute increments.');
  }
  return minutes;
}

function minimumBookingNoticeMinutes(profile) {
  const value = profile?.minimumBookingNoticeMinutes ?? DEFAULT_BUSINESS_PROFILE.minimumBookingNoticeMinutes;
  const minutes = Number(value);
  if (!['number', 'string'].includes(typeof value) || String(value).trim() === '' ||
      !Number.isInteger(minutes) || minutes < 0 || minutes > 1440) {
    throw Object.assign(new Error('Minimum booking notice must be a whole number from 0 to 1440 minutes.'), { statusCode: 400 });
  }
  return minutes;
}

function validateBookingNotice(startInstant, profile) {
  const minutes = minimumBookingNoticeMinutes(profile);
  if (Date.parse(startInstant) < Date.now() + minutes * 60000) {
    throw Object.assign(new Error(`Choose an appointment at least ${minutes} minutes from now.`), { statusCode: 409 });
  }
}

// --- Therapist / business unavailability blocks ----------------------------
// Owner-configurable "Availability" tab (business-wide closures/holidays) and
// therapist self-service breaks/day-off blocks, stored in an Unavailability
// sheet alongside Branches/Services/Therapists. These are checked against
// new bookings (server-side) and surfaced in the owner Booking Calendar.
const UNAVAILABILITY_HEADERS = ['Block ID', 'Scope', 'Branch', 'Therapist', 'Date', 'Start Time', 'End Time', 'Reason', 'Created By', 'Created At'];
async function ensureUnavailabilitySheet(sheets) {
  const spreadsheetId = process.env.GOOGLE_SPREADSHEET_ID;
  if (!spreadsheetId) throw new Error('GOOGLE_SPREADSHEET_ID is not configured');
  const spreadsheet = await sheets.spreadsheets.get({
    spreadsheetId,
    fields: 'sheets.properties',
  });
  const exists = (spreadsheet.data.sheets || [])
    .some((sheet) => sheet.properties?.title === 'Unavailability');
  if (!exists) {
    try {
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: { requests: [{ addSheet: { properties: { title: 'Unavailability' } } }] },
      });
    } catch (error) {
      const refreshed = await sheets.spreadsheets.get({
        spreadsheetId,
        fields: 'sheets.properties',
      });
      const createdByConcurrentRequest = (refreshed.data.sheets || [])
        .some((sheet) => sheet.properties?.title === 'Unavailability');
      if (!createdByConcurrentRequest) throw error;
    }
  }
  const header = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range: 'Unavailability!A1:J1',
  });
  if (!header.data.values?.[0]?.length) {
    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range: 'Unavailability!A1:J1',
      valueInputOption: 'RAW',
      requestBody: { values: [UNAVAILABILITY_HEADERS] },
    });
  }
}

async function getUnavailabilityBlocks(sheets) {
  return getAppointmentConfigOrSheets(sheets, 'unavailability', async () => {
    await ensureUnavailabilitySheet(sheets);
    const result = await sheets.spreadsheets.values.get({
      spreadsheetId: process.env.GOOGLE_SPREADSHEET_ID,
      range: 'Unavailability!A:J',
    });
    const rows = result.data.values || [];
    const startIndex = rows[0]?.[0] === 'Block ID' ? 1 : 0;
    return rows.slice(startIndex).filter((row) => row[0]).map((row) => ({
      id: row[0] || '',
      scope: row[1] || 'business',
      branchName: row[2] || '',
      therapistName: row[3] || '',
      date: row[4] || '',
      startTime: row[5] || '',
      endTime: row[6] || '',
      reason: row[7] || '',
      createdBy: row[8] || '',
      createdAt: row[9] || '',
    }));
  });
}

async function saveUnavailabilityBlocksIfMigrated(blocks) {
  const bigquery = getBigQueryClient();
  const { migrated } = await readAppointmentConfig(bigquery, 'unavailability');
  if (!migrated) return false;
  await writeAppointmentConfig(bigquery, 'unavailability', blocks);
  return true;
}

// True when a block's [date startTime, date endTime) window overlaps the
// given ISO-with-offset instant window (matching hasTimeOverlap's format).
function blockOverlapsWindow(block, date, startInstant, endInstant) {
  if (block.date !== date) return false;
  if (!/^\d{2}:\d{2}$/.test(block.startTime) || !/^\d{2}:\d{2}$/.test(block.endTime)) return false;
  const blockStart = zonedBookingInstant(`${block.date}T${block.startTime}:00`, CALENDAR_TIME_ZONE);
  const blockEnd = zonedBookingInstant(`${block.date}T${block.endTime}:00`, CALENDAR_TIME_ZONE);
  return hasTimeOverlap(startInstant, endInstant, blockStart, blockEnd);
}

const STAFF_WORK_SCHEDULE_HEADERS = ['Therapist ID', 'Date', 'Branch ID', 'Working', 'Start Time', 'End Time', 'Updated By', 'Updated At', 'Public Visibility'];

async function ensureStaffWorkScheduleSheet(sheets) {
  const spreadsheetId = process.env.GOOGLE_SPREADSHEET_ID;
  if (!spreadsheetId) throw new Error('GOOGLE_SPREADSHEET_ID is not configured');
  const spreadsheet = await sheets.spreadsheets.get({ spreadsheetId, fields: 'sheets.properties' });
  const exists = (spreadsheet.data.sheets || []).some((sheet) => sheet.properties?.title === 'StaffWorkSchedule');
  if (!exists) {
    try {
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: { requests: [{ addSheet: { properties: { title: 'StaffWorkSchedule' } } }] },
      });
    } catch (error) {
      const refreshed = await sheets.spreadsheets.get({ spreadsheetId, fields: 'sheets.properties' });
      if (!(refreshed.data.sheets || []).some((sheet) => sheet.properties?.title === 'StaffWorkSchedule')) throw error;
    }
  }
  const header = await sheets.spreadsheets.values.get({ spreadsheetId, range: 'StaffWorkSchedule!A1:I1' });
  if (!header.data.values?.[0]?.length) {
    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range: 'StaffWorkSchedule!A1:I1',
      valueInputOption: 'RAW',
      requestBody: { values: [STAFF_WORK_SCHEDULE_HEADERS] },
    });
  } else if (header.data.values[0][8] !== 'Public Visibility') {
    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range: 'StaffWorkSchedule!I1',
      valueInputOption: 'RAW',
      requestBody: { values: [['Public Visibility']] },
    });
  }
}

async function getStaffWorkScheduleRows(sheets) {
  const schedules = await getAppointmentConfigOrSheets(sheets, 'work_schedule', async () => {
    await ensureStaffWorkScheduleSheet(sheets);
    const result = await sheets.spreadsheets.values.get({
      spreadsheetId: process.env.GOOGLE_SPREADSHEET_ID,
      range: 'StaffWorkSchedule!A:I',
    });
    const rows = result.data.values || [];
    const startIndex = rows[0]?.[0] === 'Therapist ID' ? 1 : 0;
    return rows.slice(startIndex).filter((row) => row[0]).map((row) => {
      const therapistId = Number(row[0]);
      const branchId = Number(row[2]);
      const date = String(row[1] || '');
      const isWorking = String(row[3] || '').toUpperCase() === 'TRUE';
      const startTime = String(row[4] || '');
      const endTime = String(row[5] || '');
      if (!Number.isInteger(therapistId) || therapistId <= 0 || !Number.isInteger(branchId) || branchId <= 0 || !validDate(date) ||
          (isWorking && (minutesOfDay(startTime) === null || minutesOfDay(endTime) === null || minutesOfDay(startTime) >= minutesOfDay(endTime)))) {
        throw new Error('A saved therapist work schedule entry is invalid. Correct the StaffWorkSchedule sheet before continuing.');
      }
      return {
        therapistId, date, branchId, isWorking, startTime, endTime,
        updatedBy: String(row[6] || ''), updatedAt: String(row[7] || ''),
        showToPublic: String(row[8] || 'TRUE').toUpperCase() !== 'FALSE',
      };
    });
  });
  return schedules.map((shift) => ({ ...shift, showToPublic: shift.showToPublic ?? true }));
}

function therapistShiftForDate(therapist, branchId, date, overrides) {
  const override = overrides.find((item) => item.therapistId === Number(therapist.id) &&
    item.date === date && item.branchId === Number(branchId));
  return override
    ? { ...override, showToPublic: override.showToPublic ?? true, isOverride: true }
    : defaultTherapistShift(therapist, branchId, date);
}

function time24FromMinutes(minutes) {
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

function workScheduleRowValues(entry) {
  return [entry.therapistId, entry.date, entry.branchId, entry.isWorking ? 'TRUE' : 'FALSE',
    entry.isWorking ? entry.startTime : '', entry.isWorking ? entry.endTime : '', entry.updatedBy, entry.updatedAt,
    entry.isWorking && entry.showToPublic === true ? 'TRUE' : 'FALSE'];
}

async function writeStaffWorkScheduleRows(sheets, currentRows, nextRows) {
  const bigquery = getBigQueryClient();
  const { migrated } = await readAppointmentConfig(bigquery, 'work_schedule');
  if (migrated) {
    await writeAppointmentConfig(bigquery, 'work_schedule', nextRows);
    return;
  }
  const spreadsheetId = process.env.GOOGLE_SPREADSHEET_ID;
  const scheduleSpreadsheet = await sheets.spreadsheets.get({ spreadsheetId, fields: 'sheets.properties' });
  const scheduleSheetId = (scheduleSpreadsheet.data.sheets || [])
    .find((sheet) => sheet.properties?.title === 'StaffWorkSchedule')?.properties?.sheetId;
  if (scheduleSheetId === undefined) throw new Error('StaffWorkSchedule sheet could not be found after initialization.');
  const rowCount = Math.max(currentRows.length, nextRows.length);
  if (!rowCount) return;
  const rows = Array.from({ length: rowCount }, (_, index) => {
    const values = nextRows[index] ? workScheduleRowValues(nextRows[index]) : Array(9).fill('');
    return { values: values.map((value) => value === '' ? {} : typeof value === 'number'
      ? { userEnteredValue: { numberValue: value } }
      : { userEnteredValue: { stringValue: String(value) } }) };
  });
  await sheets.spreadsheets.batchUpdate({
    spreadsheetId,
    requestBody: { requests: [{
      updateCells: {
        range: { sheetId: scheduleSheetId, startRowIndex: 1, startColumnIndex: 0, endRowIndex: rowCount + 1, endColumnIndex: 9 },
        rows,
        fields: 'userEnteredValue',
      },
    }] },
  });
}

async function ensureBranchesSheet(sheets) {
  const spreadsheetId = process.env.GOOGLE_SPREADSHEET_ID;
  if (!spreadsheetId) throw new Error('GOOGLE_SPREADSHEET_ID is not configured');
  const spreadsheet = await sheets.spreadsheets.get({
    spreadsheetId,
    fields: 'sheets.properties',
  });
  const exists = (spreadsheet.data.sheets || [])
    .some((sheet) => sheet.properties?.title === 'Branches');
  if (!exists) {
    try {
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: { requests: [{ addSheet: { properties: { title: 'Branches' } } }] },
      });
    } catch (error) {
      const refreshed = await sheets.spreadsheets.get({
        spreadsheetId,
        fields: 'sheets.properties',
      });
      const createdByConcurrentRequest = (refreshed.data.sheets || [])
        .some((sheet) => sheet.properties?.title === 'Branches');
      if (!createdByConcurrentRequest) throw error;
    }
    const seedRows = DEFAULT_BRANCHES.map((branch) => [
      branch.id, branch.name, branch.address, branch.city, branch.phone, branch.active ? 'TRUE' : 'FALSE', new Date().toISOString(), branch.collectsDeposit === false ? 'FALSE' : 'TRUE',
    ]);
    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range: 'Branches!A1:L1',
      valueInputOption: 'RAW',
      requestBody: { values: [BRANCH_FIELDS] },
    });
    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `Branches!A2:L${seedRows.length + 1}`,
      valueInputOption: 'RAW',
      requestBody: { values: seedRows },
    });
  }
}

function validateBranches(input) {
  if (!Array.isArray(input) || input.length === 0) {
    throw new Error('At least one branch is required');
  }
  const seenIds = new Set();
  return input.map((branch) => {
    const name = String(branch?.name || '').trim();
    if (!name) throw new Error('Every branch requires a name');
    let id = Number(branch?.id);
    if (!Number.isFinite(id) || id <= 0) id = Date.now() + Math.floor(Math.random() * 1000);
    if (seenIds.has(id)) id = Date.now() + Math.floor(Math.random() * 1000) + seenIds.size;
    seenIds.add(id);
    const paymentOptions = validateBranchPaymentOptions(branch);
    return {
      id,
      name,
      address: String(branch?.address || '').trim(),
      city: String(branch?.city || '').trim(),
      phone: String(branch?.phone || '').trim(),
      active: branch?.active !== false,
      // Branches collect a deposit unless explicitly opted out, so existing
      // branches keep their current behaviour.
      collectsDeposit: branch?.collectsDeposit !== false,
      allowClinicPayment: paymentOptions.clinic,
      allowDepositPayment: paymentOptions.deposit,
      allowFullPayment: paymentOptions.full,
      businessHours: validateBusinessHours(branch?.businessHours),
    };
  });
}

async function getBranchesFromSheets(sheets) {
  await ensureBranchesSheet(sheets);
  const result = await sheets.spreadsheets.values.get({
    spreadsheetId: process.env.GOOGLE_SPREADSHEET_ID,
    range: 'Branches!A2:L',
  });
  const rows = result.data.values || [];
  if (rows.length === 0) return DEFAULT_BRANCHES;
  return rows
    .filter((row) => row[0] !== undefined && row[0] !== '')
    .map((row) => ({
      id: Number(row[0]) || row[0],
      name: row[1] || '',
      address: row[2] || '',
      city: row[3] || '',
      phone: row[4] || '',
      active: String(row[5] || 'TRUE').toUpperCase() !== 'FALSE',
      collectsDeposit: String(row[7] ?? 'TRUE').toUpperCase() !== 'FALSE',
      allowClinicPayment: row[8] === undefined || row[8] === '' ? String(row[7] ?? 'TRUE').toUpperCase() === 'FALSE' : String(row[8]).toUpperCase() === 'TRUE',
      allowDepositPayment: row[9] === undefined || row[9] === '' ? String(row[7] ?? 'TRUE').toUpperCase() !== 'FALSE' : String(row[9]).toUpperCase() === 'TRUE',
      allowFullPayment: row[10] === undefined || row[10] === '' ? String(row[7] ?? 'TRUE').toUpperCase() !== 'FALSE' : String(row[10]).toUpperCase() === 'TRUE',
      businessHours: validateBusinessHours(row[11] ? JSON.parse(row[11]) : undefined),
    }));
}

async function saveBranches(sheets, branches) {
  const validated = validateBranches(branches);
  await ensureBranchesSheet(sheets);
  const spreadsheetId = process.env.GOOGLE_SPREADSHEET_ID;
  const rows = validated.map((branch) => [
    branch.id, branch.name, branch.address, branch.city, branch.phone, branch.active ? 'TRUE' : 'FALSE', new Date().toISOString(), branch.collectsDeposit === false ? 'FALSE' : 'TRUE',
    branch.allowClinicPayment ? 'TRUE' : 'FALSE', branch.allowDepositPayment ? 'TRUE' : 'FALSE', branch.allowFullPayment ? 'TRUE' : 'FALSE',
    JSON.stringify(branch.businessHours),
  ]);
  await sheets.spreadsheets.values.update({
    spreadsheetId, range: 'Branches!A1:L1', valueInputOption: 'RAW',
    requestBody: { values: [BRANCH_FIELDS] },
  });
  await sheets.spreadsheets.values.clear({
    spreadsheetId,
    range: 'Branches!A2:L',
  });
  await sheets.spreadsheets.values.update({
    spreadsheetId,
    range: `Branches!A2:L${rows.length + 1}`,
    valueInputOption: 'RAW',
    requestBody: { values: rows },
  });
  return validated;
}

async function ensureServicesSheet(sheets) {
  const spreadsheetId = process.env.GOOGLE_SPREADSHEET_ID;
  if (!spreadsheetId) throw new Error('GOOGLE_SPREADSHEET_ID is not configured');
  const spreadsheet = await sheets.spreadsheets.get({
    spreadsheetId,
    fields: 'sheets.properties',
  });
  const exists = (spreadsheet.data.sheets || [])
    .some((sheet) => sheet.properties?.title === 'Services');
  if (!exists) {
    try {
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: { requests: [{ addSheet: { properties: { title: 'Services' } } }] },
      });
    } catch (error) {
      const refreshed = await sheets.spreadsheets.get({
        spreadsheetId,
        fields: 'sheets.properties',
      });
      const createdByConcurrentRequest = (refreshed.data.sheets || [])
        .some((sheet) => sheet.properties?.title === 'Services');
      if (!createdByConcurrentRequest) throw error;
    }
    const seedRows = DEFAULT_SERVICES.map((service) => [
      service.id, service.name, service.category, service.duration, service.price, service.deposit,
      service.isRmt ? 'TRUE' : 'FALSE', service.taxRate, service.description, service.active ? 'TRUE' : 'FALSE', new Date().toISOString(),
    ]);
    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range: 'Services!A1:K1',
      valueInputOption: 'RAW',
      requestBody: { values: [SERVICE_FIELDS] },
    });
    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `Services!A2:K${seedRows.length + 1}`,
      valueInputOption: 'RAW',
      requestBody: { values: seedRows },
    });
  }
}

function validateServices(input) {
  if (!Array.isArray(input) || input.length === 0) {
    throw new Error('At least one service is required');
  }
  const seenIds = new Set();
  return input.map((service) => {
    const name = String(service?.name || '').trim();
    if (!name) throw new Error('Every service requires a name');
    const price = Number(service?.price);
    if (!Number.isFinite(price) || price < 0) throw new Error(`Service "${name}" requires a valid price`);
    const duration = Number(service?.duration);
    if (!Number.isFinite(duration) || duration <= 0) throw new Error(`Service "${name}" requires a valid duration in minutes`);
    const deposit = Number(service?.deposit);
    const taxRate = Number(service?.taxRate);
    let id = Number(service?.id);
    if (!Number.isFinite(id) || id <= 0) id = Date.now() + Math.floor(Math.random() * 1000);
    if (seenIds.has(id)) id = Date.now() + Math.floor(Math.random() * 1000) + seenIds.size;
    seenIds.add(id);
    return {
      id,
      name,
      category: String(service?.category || '').trim() || 'Uncategorized',
      duration,
      price,
      deposit: Number.isFinite(deposit) && deposit >= 0 ? deposit : 0,
      isRmt: service?.isRmt === true,
      taxRate: Number.isFinite(taxRate) && taxRate >= 0 && taxRate <= 1 ? taxRate : 0.13,
      description: String(service?.description || '').trim(),
      active: service?.active !== false,
    };
  });
}

async function getServices(sheets) {
  return getAppointmentConfigOrSheets(sheets, 'services', async () => {
    await ensureServicesSheet(sheets);
    const result = await sheets.spreadsheets.values.get({
      spreadsheetId: process.env.GOOGLE_SPREADSHEET_ID,
      range: 'Services!A2:K',
    });
    const rows = result.data.values || [];
    if (rows.length === 0) return DEFAULT_SERVICES;
    return rows
      .filter((row) => row[0] !== undefined && row[0] !== '')
      .map((row) => ({
        id: Number(row[0]) || row[0],
        name: row[1] || '',
        category: row[2] || '',
        duration: Number(row[3]) || 0,
        price: Number(row[4]) || 0,
        deposit: Number(row[5]) || 0,
        isRmt: String(row[6] || 'FALSE').toUpperCase() === 'TRUE',
        taxRate: Number(row[7]) || 0,
        description: row[8] || '',
        active: String(row[9] || 'TRUE').toUpperCase() !== 'FALSE',
      }));
  });
}

async function saveServices(sheets, services) {
  const validated = validateServices(services);
  return saveAppointmentConfigOrSheets(sheets, 'services', validated, async () => {
    await ensureServicesSheet(sheets);
    const spreadsheetId = process.env.GOOGLE_SPREADSHEET_ID;
    const rows = validated.map((service) => [
      service.id, service.name, service.category, service.duration, service.price, service.deposit,
      service.isRmt ? 'TRUE' : 'FALSE', service.taxRate, service.description, service.active ? 'TRUE' : 'FALSE', new Date().toISOString(),
    ]);
    await sheets.spreadsheets.values.clear({
      spreadsheetId,
      range: 'Services!A2:K',
    });
    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `Services!A2:K${rows.length + 1}`,
      valueInputOption: 'RAW',
      requestBody: { values: rows },
    });
    return validated;
  });
}

async function ensureTherapistsSheet(sheets) {
  const spreadsheetId = process.env.GOOGLE_SPREADSHEET_ID;
  if (!spreadsheetId) throw new Error('GOOGLE_SPREADSHEET_ID is not configured');
  const spreadsheet = await sheets.spreadsheets.get({
    spreadsheetId,
    fields: 'sheets.properties',
  });
  const exists = (spreadsheet.data.sheets || [])
    .some((sheet) => sheet.properties?.title === 'Therapists');
  if (!exists) {
    try {
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: { requests: [{ addSheet: { properties: { title: 'Therapists' } } }] },
      });
    } catch (error) {
      const refreshed = await sheets.spreadsheets.get({
        spreadsheetId,
        fields: 'sheets.properties',
      });
      const createdByConcurrentRequest = (refreshed.data.sheets || [])
        .some((sheet) => sheet.properties?.title === 'Therapists');
      if (!createdByConcurrentRequest) throw error;
    }
    const seedRows = DEFAULT_THERAPISTS.map((therapist) => [
      therapist.id, therapist.name, therapist.bio, therapist.rating,
      therapist.thaiCertified ? 'TRUE' : 'FALSE', therapist.rmtCertified ? 'TRUE' : 'FALSE',
      (therapist.branches || []).join(','), JSON.stringify(therapist.schedule || {}),
      therapist.active ? 'TRUE' : 'FALSE', new Date().toISOString(),
    ]);
    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range: 'Therapists!A1:J1',
      valueInputOption: 'RAW',
      requestBody: { values: [THERAPIST_FIELDS] },
    });
    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `Therapists!A2:J${seedRows.length + 1}`,
      valueInputOption: 'RAW',
      requestBody: { values: seedRows },
    });
  }
}

function validateTherapists(input) {
  if (!Array.isArray(input) || input.length === 0) {
    throw new Error('At least one therapist is required');
  }
  const seenIds = new Set();
  return input.map((therapist) => {
    const name = String(therapist?.name || '').trim();
    if (!name) throw new Error('Every therapist requires a name');
    let id = Number(therapist?.id);
    if (!Number.isFinite(id) || id <= 0) id = Date.now() + Math.floor(Math.random() * 1000);
    if (seenIds.has(id)) id = Date.now() + Math.floor(Math.random() * 1000) + seenIds.size;
    seenIds.add(id);
    let rating = Number(therapist?.rating);
    if (!Number.isFinite(rating)) rating = 4.8;
    rating = Math.min(5, Math.max(1, rating));
    const branches = Array.isArray(therapist?.branches)
      ? therapist.branches.map(Number).filter((value) => Number.isFinite(value) && value > 0)
      : [];
    const schedule = {};
    WEEKDAY_KEYS.forEach((key) => {
      const value = therapist?.schedule?.[key];
      const branchId = Number(value);
      schedule[key] = Number.isFinite(branchId) && branchId > 0 ? branchId : null;
    });
    const workingHours = {};
    WEEKDAY_KEYS.forEach((key) => {
      const savedHours = therapist?.workingHours?.[key];
      const startTime = savedHours?.startTime === undefined ? DEFAULT_THERAPIST_START : String(savedHours.startTime || '');
      const endTime = savedHours?.endTime === undefined ? DEFAULT_THERAPIST_END : String(savedHours.endTime || '');
      if (minutesOfDay(startTime) === null || minutesOfDay(endTime) === null || minutesOfDay(startTime) >= minutesOfDay(endTime)) {
        throw new Error(`Default working hours for ${name} on ${key} are invalid. Choose a valid start and end time.`);
      }
      workingHours[key] = { startTime, endTime };
    });
    const repeatMode = therapist?.repeat?.mode === 'range' ? 'range' : 'always';
    const repeatStart = repeatMode === 'range' ? String(therapist.repeat.startDate || '') : '';
    const repeatEnd = repeatMode === 'range' ? String(therapist.repeat.endDate || '') : '';
    if (repeatMode === 'range' && (!repeatStart || !repeatEnd || !validDate(repeatStart) || !validDate(repeatEnd) || repeatStart > repeatEnd)) {
      throw new Error(`Choose a valid start and end date for ${name}'s weekly schedule, or set it to repeat every week.`);
    }
    return {
      id,
      name,
      bio: String(therapist?.bio || '').trim(),
      rating,
      thaiCertified: therapist?.thaiCertified === true,
      rmtCertified: therapist?.rmtCertified === true,
      branches,
      schedule,
      workingHours,
      repeat: { mode: repeatMode, startDate: repeatStart, endDate: repeatEnd },
      active: therapist?.active !== false,
    };
  });
}

function parseTherapistSchedule(value) {
  let storedSchedule = {};
  try { storedSchedule = JSON.parse(value || '{}') || {}; } catch { storedSchedule = {}; }
  const { workingHours, repeat, ...schedule } = storedSchedule;
  return {
    schedule,
    workingHours: workingHours && typeof workingHours === 'object' ? workingHours : {},
    repeat: repeat?.mode === 'range' ? { mode: 'range', startDate: String(repeat.startDate || ''), endDate: String(repeat.endDate || '') } : { mode: 'always', startDate: '', endDate: '' },
  };
}

async function getTherapists(sheets) {
  return getAppointmentConfigOrSheets(sheets, 'therapists', async () => {
    await ensureTherapistsSheet(sheets);
    const result = await sheets.spreadsheets.values.get({
      spreadsheetId: process.env.GOOGLE_SPREADSHEET_ID,
      range: 'Therapists!A2:J',
    });
    const rows = result.data.values || [];
    if (rows.length === 0) return DEFAULT_THERAPISTS;
    return rows
      .filter((row) => row[0] !== undefined && row[0] !== '')
      .map((row) => {
        const { schedule, workingHours, repeat } = parseTherapistSchedule(row[7]);
        return {
          id: Number(row[0]) || row[0],
          name: row[1] || '',
          bio: row[2] || '',
          rating: Number(row[3]) || 4.8,
          thaiCertified: String(row[4] || 'FALSE').toUpperCase() === 'TRUE',
          rmtCertified: String(row[5] || 'FALSE').toUpperCase() === 'TRUE',
          branches: String(row[6] || '').split(',').map((value) => Number(value)).filter((value) => Number.isFinite(value) && value > 0),
          schedule,
          workingHours,
          repeat,
          active: String(row[8] || 'TRUE').toUpperCase() !== 'FALSE',
        };
      });
  });
}

async function saveTherapists(sheets, therapists) {
  const validated = validateTherapists(therapists);
  const aliases = await getTherapistAliases(sheets);
  for (const alias of aliases) {
    const destination = validated.find((therapist) => String(therapist.id) === String(alias.targetId));
    if (!destination || destination.name !== alias.targetName) {
      throw new Error('A therapist with saved historical name merges cannot be renamed or removed. Review the saved aliases before changing its identity.');
    }
    if (validated.some((therapist) => therapist.active && therapist.name.trim().toLowerCase() === alias.sourceName.trim().toLowerCase())) {
      throw new Error('A merged historical therapist name cannot be reactivated. Use the existing destination therapist.');
    }
  }
  return saveAppointmentConfigOrSheets(sheets, 'therapists', validated, async () => {
    await ensureTherapistsSheet(sheets);
    const spreadsheetId = process.env.GOOGLE_SPREADSHEET_ID;
    const rows = validated.map((therapist) => [
      therapist.id, therapist.name, therapist.bio, therapist.rating,
      therapist.thaiCertified ? 'TRUE' : 'FALSE', therapist.rmtCertified ? 'TRUE' : 'FALSE',
      therapist.branches.join(','), JSON.stringify({ ...therapist.schedule, workingHours: therapist.workingHours, repeat: therapist.repeat }),
      therapist.active ? 'TRUE' : 'FALSE', new Date().toISOString(),
    ]);
    await sheets.spreadsheets.values.clear({
      spreadsheetId,
      range: 'Therapists!A2:J',
    });
    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `Therapists!A2:J${rows.length + 1}`,
      valueInputOption: 'RAW',
      requestBody: { values: rows },
    });
    return validated;
  });
}

async function readAppointmentConfigFromSheets(sheets) {
  const spreadsheetId = process.env.GOOGLE_SPREADSHEET_ID;
  const metadata = await sheets.spreadsheets.get({
    spreadsheetId,
    fields: 'sheets.properties',
  });
  const hasTherapistAliases = (metadata.data.sheets || [])
    .some((sheet) => sheet.properties?.title === 'TherapistAliases');
  const ranges = [
    'BusinessProfile!A1:M2',
    'Services!A2:K',
    'Therapists!A2:J',
    'StaffWorkSchedule!A:I',
    'Unavailability!A:J',
    ...(hasTherapistAliases ? ['TherapistAliases!A:E'] : []),
  ];
  const result = await sheets.spreadsheets.values.batchGet({
    spreadsheetId,
    ranges,
    majorDimension: 'ROWS',
  });
  const valueRanges = result.data.valueRanges || [];
  if (valueRanges.length !== ranges.length) {
    throw new Error('Google Sheets returned an incomplete appointment settings import. No settings were imported.');
  }
  const [profileRows, serviceRows, therapistRows, scheduleRows, unavailabilityRows, aliasRows = []] =
    valueRanges.map((valueRange) => valueRange.values || []);
  const profileValues = Object.fromEntries((profileRows[0] || []).map((field, index) => [
    field, profileRows[1]?.[index],
  ]));
  const businessProfile = Object.fromEntries(BUSINESS_PROFILE_FIELDS.map((field) => [
    field, profileValues[field] === undefined ? DEFAULT_BUSINESS_PROFILE[field] : profileValues[field],
  ]));
  const services = serviceRows.length
    ? serviceRows.filter((row) => row[0] !== undefined && row[0] !== '').map((row) => ({
      id: Number(row[0]) || row[0],
      name: row[1] || '',
      category: row[2] || '',
      duration: Number(row[3]) || 0,
      price: Number(row[4]) || 0,
      deposit: Number(row[5]) || 0,
      isRmt: String(row[6] || 'FALSE').toUpperCase() === 'TRUE',
      taxRate: Number(row[7]) || 0,
      description: row[8] || '',
      active: String(row[9] || 'TRUE').toUpperCase() !== 'FALSE',
    }))
    : DEFAULT_SERVICES;
  const therapists = therapistRows.length
    ? therapistRows.filter((row) => row[0] !== undefined && row[0] !== '').map((row) => {
      const { schedule, workingHours, repeat } = parseTherapistSchedule(row[7]);
      return {
        id: Number(row[0]) || row[0],
        name: row[1] || '',
        bio: row[2] || '',
        rating: Number(row[3]) || 4.8,
        thaiCertified: String(row[4] || 'FALSE').toUpperCase() === 'TRUE',
        rmtCertified: String(row[5] || 'FALSE').toUpperCase() === 'TRUE',
        branches: String(row[6] || '').split(',').map(Number).filter((value) => Number.isFinite(value) && value > 0),
        schedule,
        workingHours,
        repeat,
        active: String(row[8] || 'TRUE').toUpperCase() !== 'FALSE',
      };
    })
    : DEFAULT_THERAPISTS;
  const scheduleStartIndex = scheduleRows[0]?.[0] === 'Therapist ID' ? 1 : 0;
  const workSchedule = scheduleRows.slice(scheduleStartIndex).filter((row) => row[0]).map((row) => {
    const therapistId = Number(row[0]);
    const branchId = Number(row[2]);
    const date = String(row[1] || '');
    const isWorking = String(row[3] || '').toUpperCase() === 'TRUE';
    const startTime = String(row[4] || '');
    const endTime = String(row[5] || '');
    if (!Number.isInteger(therapistId) || therapistId <= 0 || !Number.isInteger(branchId) || branchId <= 0 || !validDate(date) ||
        (isWorking && (minutesOfDay(startTime) === null || minutesOfDay(endTime) === null || minutesOfDay(startTime) >= minutesOfDay(endTime)))) {
      throw new Error('A saved therapist work schedule entry is invalid. Correct the StaffWorkSchedule sheet before continuing.');
    }
    return {
      therapistId, date, branchId, isWorking, startTime, endTime,
      updatedBy: String(row[6] || ''), updatedAt: String(row[7] || ''),
      showToPublic: String(row[8] || 'TRUE').toUpperCase() !== 'FALSE',
    };
  });
  const unavailabilityStartIndex = unavailabilityRows[0]?.[0] === 'Block ID' ? 1 : 0;
  const unavailability = unavailabilityRows.slice(unavailabilityStartIndex).filter((row) => row[0]).map((row) => ({
    id: row[0] || '',
    scope: row[1] || 'business',
    branchName: row[2] || '',
    therapistName: row[3] || '',
    date: row[4] || '',
    startTime: row[5] || '',
    endTime: row[6] || '',
    reason: row[7] || '',
    createdBy: row[8] || '',
    createdAt: row[9] || '',
  }));
  const therapistAliases = hasTherapistAliases ? parseTherapistAliases(aliasRows) : [];
  return {
    business_profile: validateBusinessProfile(businessProfile),
    services: validateServices(services),
    therapists: validateTherapists(therapists),
    work_schedule: workSchedule,
    unavailability,
    therapist_aliases: therapistAliases,
  };
}

async function deleteSheetRows(sheets, title, rowNumbers, spreadsheetId = process.env.GOOGLE_SPREADSHEET_ID) {
  if (!rowNumbers.length) return;
  const spreadsheet = await sheets.spreadsheets.get({
    spreadsheetId,
    fields: 'sheets.properties',
  });
  const sheetId = (spreadsheet.data.sheets || [])
    .find((sheet) => sheet.properties?.title === title)?.properties?.sheetId;
  if (sheetId === undefined) throw new Error(`Sheet "${title}" was not found`);
  // Delete from the bottom up so earlier row indexes stay valid as rows are removed.
  const requests = [...new Set(rowNumbers)]
    .sort((a, b) => b - a)
    .map((rowNumber) => ({
      deleteDimension: {
        range: {
          sheetId,
          dimension: 'ROWS',
          startIndex: rowNumber - 1,
          endIndex: rowNumber,
        },
      },
    }));
  await sheets.spreadsheets.batchUpdate({
    spreadsheetId,
    requestBody: { requests },
  });
}

function normalizeOrganizationKey(organization) {
  return String(organization || '').trim().toLowerCase();
}

async function getCompanyPortalRows(sheets) {
  const result = await bqLoyaltyValuesGet('LoyaltyCompanies!A:G');
  return result.data.values || [];
}

// Finds (or creates) the magic-link access token a Platinum company's primary contact
// uses to reach the self-service company portal. Idempotent: calling this again for the
// same organization keeps the existing token and simply refreshes the company ID/contact
// email on file if either changed.
async function ensureCompanyPortalAccess(sheets, organization, companyId, contactEmail) {
  const orgKey = normalizeOrganizationKey(organization);
  if (!orgKey) throw new Error('A company name is required to set up the company portal.');
  await ensureLoyaltyTables();
  const rows = await getCompanyPortalRows(sheets);
  const rowIndex = rows.findIndex((row, index) => index > 0 && normalizeOrganizationKey(row[0]) === orgKey);
  const now = new Date().toISOString();
  if (rowIndex >= 1) {
    const row = rows[rowIndex];
    const existingCompanyId = String(row[1] || '');
    const existingContactEmail = normalizeLoyaltyEmail(row[2]);
    const nextCompanyId = companyId || existingCompanyId;
    const nextContactEmail = contactEmail || existingContactEmail;
    // Companies enrolled before employee self-signup existed have no join token yet.
    const joinToken = row[6] || crypto.randomBytes(24).toString('hex');
    if (nextCompanyId !== existingCompanyId || nextContactEmail !== existingContactEmail || joinToken !== row[6]) {
      await bqLoyaltyValuesUpdate(`LoyaltyCompanies!B${rowIndex + 1}:G${rowIndex + 1}`, [[nextCompanyId, nextContactEmail, row[3] || '', row[4] || now, now, joinToken]]);
    }
    return { token: row[3] || '', joinToken, isNew: false, contactEmail: nextContactEmail };
  }
  const token = crypto.randomBytes(24).toString('hex');
  const joinToken = crypto.randomBytes(24).toString('hex');
  await bqLoyaltyValuesAppend('LoyaltyCompanies!A:G', [[organization.trim(), companyId || '', contactEmail || '', token, now, now, joinToken]]);
  return { token, joinToken, isNew: true, contactEmail: contactEmail || '' };
}

// Ensures at most one primary owner/contact per company: clears the "Is Primary Contact"
// flag on every other Platinum row in the same organization when promoting `keepEmail`.
// `memberRows` must be header-stripped data rows (e.g. `rows.slice(1)`); sheet row numbers
// are derived as `index + 2` (row 1 is the header, data starts at row 2).
async function demoteOtherPrimaryContacts(sheets, memberRows, organization, keepEmail) {
  const orgKey = normalizeOrganizationKey(organization);
  const keep = normalizeLoyaltyEmail(keepEmail);
  const toDemote = memberRows
    .map((row, index) => ({ row, rowNumber: index + 2 }))
    .filter(({ row }) =>
      String(row[5] || '').toLowerCase() === 'platinum' &&
      normalizeOrganizationKey(row[6]) === orgKey &&
      normalizeLoyaltyEmail(row[0]) !== keep &&
      isPrimaryContactFlag(row[10]),
    );
  for (const { rowNumber } of toDemote) {
    await bqLoyaltyValuesUpdate(`LoyaltyMembers!K${rowNumber}`, [['']]);
  }
}

async function findCompanyPortalByToken(sheets, token) {
  const rows = await getCompanyPortalRows(sheets);
  const rowIndex = rows.findIndex((row, index) => index > 0 && row[3] === token);
  if (rowIndex < 1) return null;
  const row = rows[rowIndex];
  return { organization: row[0] || '', companyId: row[1] || '', contactEmail: normalizeLoyaltyEmail(row[2]), joinToken: row[6] || '' };
}

// The join token is the employee-facing counterpart of the admin access token: it only
// ever authorises self-enrolment, never reading the employee roster or usage history.
async function findCompanyByJoinToken(sheets, joinToken) {
  const rows = await getCompanyPortalRows(sheets);
  const rowIndex = rows.findIndex((row, index) => index > 0 && row[6] && row[6] === joinToken);
  if (rowIndex < 1) return null;
  const row = rows[rowIndex];
  return { organization: row[0] || '', companyId: row[1] || '', contactEmail: normalizeLoyaltyEmail(row[2]) };
}

function getManageBookingUrl(req, bookingId) {
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  if (!host || /[\r\n/]/.test(host)) return '';
  const protocol = req.headers['x-forwarded-proto'] === 'http' ? 'http' : 'https';
  return `${protocol}://${host}/?manage=1&ref=${encodeURIComponent(bookingId)}`;
}

function getConfirmAttendanceUrl(req, bookingId) {
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  if (!host || /[\r\n/]/.test(host)) return '';
  const protocol = req.headers['x-forwarded-proto'] === 'http' ? 'http' : 'https';
  return `${protocol}://${host}/api/booking?view=confirm-attendance&ref=${encodeURIComponent(bookingId)}`;
}

// Shared enrolment path for both the admin company portal and the restricted employee join link.
// Organization, company ID, and contact email are forced from the token record (not client-supplied) so a
// link cannot be used to enroll an employee under a different company. The new employee is never marked as
// the primary contact (column K left blank) - only staff can designate a primary owner/contact, and only
// that person's top-ups fund the company's shared prepaid-hour pool.
async function enrollCompanyEmployee(sheets, res, company, payload) {
  const settings = await getLoyaltySettings();
  if (!settings.enabled) return res.status(409).json({ message: 'The loyalty program is currently paused.' });
  const email = normalizeLoyaltyEmail(payload?.email);
  const name = String(payload?.name || '').trim().slice(0, 120);
  const phone = String(payload?.phone || '').trim().slice(0, 50);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !name) {
    return res.status(400).json({ message: 'Enter a valid employee email and name.' });
  }
  const membersResult = await bqLoyaltyValuesGet('LoyaltyMembers!A:K');
  const rows = membersResult.data.values || [];
  const existingIndex = rows.findIndex((row, index) => index > 0 && normalizeLoyaltyEmail(row[0]) === email);
  if (existingIndex >= 1) {
    const existingType = String(rows[existingIndex][5] || 'regular').toLowerCase();
    const existingOrganization = String(rows[existingIndex][6] || '').trim();
    if (existingType === 'platinum' && normalizeOrganizationKey(existingOrganization) === normalizeOrganizationKey(company.organization)) {
      return res.status(409).json({ message: 'This employee is already signed up for your company\'s Platinum membership.' });
    }
    return res.status(409).json({ message: 'This email is already enrolled under a different membership. Contact the clinic to update it.' });
  }
  const now = new Date().toISOString();
  await bqLoyaltyValuesAppend('LoyaltyMembers!A:K', [[email, name, phone, now, now, 'platinum', company.organization, '', company.companyId, company.contactEmail, '']]);
  const ledgerRows = (await bqLoyaltyValuesGet('LoyaltyLedger!A:J')).data.values?.slice(1) || [];
  const hoursBalance = loyaltyPlatinumHoursBalance(rows.slice(1), ledgerRows, company.organization, email);
  const member = {
    email, name, phone, membershipType: 'platinum', organization: company.organization, companyId: company.companyId, hoursBalance,
  };
  let emailSent = false;
  let emailError = '';
  try {
    await sendMembershipEmail(createGmailApi(), member, settings, await getBusinessProfile(sheets), 'welcome', company.contactEmail);
    emailSent = true;
  } catch (error) {
    emailError = error.message || 'Membership email could not be sent.';
    console.error('Company portal signup email error:', emailError);
  }
  return res.status(200).json({ member, emailSent, emailError });
}

function getCompanyPortalUrl(req, token) {
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  if (!host || /[\r\n/]/.test(host)) throw new Error('Unable to determine the public app address for the company portal link');
  const protocol = req.headers['x-forwarded-proto'] === 'http' ? 'http' : 'https';
  return `${protocol}://${host}/?companyToken=${encodeURIComponent(token)}`;
}

function getCompanyJoinUrl(req, joinToken) {
  if (!joinToken) return '';
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  if (!host || /[\r\n/]/.test(host)) return '';
  const protocol = req.headers['x-forwarded-proto'] === 'http' ? 'http' : 'https';
  return `${protocol}://${host}/?joinToken=${encodeURIComponent(joinToken)}`;
}

function validateLoyaltySettings(input) {
  const membershipPlansInput = input?.membershipPlans || DEFAULT_LOYALTY_SETTINGS.membershipPlans;
  const goldInput = membershipPlansInput.gold || DEFAULT_LOYALTY_SETTINGS.membershipPlans.gold;
  const platinumInput = membershipPlansInput.platinum || DEFAULT_LOYALTY_SETTINGS.membershipPlans.platinum;
  const silverInput = membershipPlansInput.silver || DEFAULT_LOYALTY_SETTINGS.membershipPlans.silver;
  const legacyRedemptionPercent = input?.redemptionDiscountPercent ?? input?.redemptionValue;
  const legacyRedemptionPoints = Number(input?.redemptionPoints);
  const hasLegacyLowPointReward = legacyRedemptionPoints > 0 &&
    legacyRedemptionPoints < DEFAULT_LOYALTY_SETTINGS.redemptionPoints &&
    (
      legacyRedemptionPercent == null ||
      String(legacyRedemptionPercent).trim() === '' ||
      Number(legacyRedemptionPercent) === 5
    );
  const hasLegacyDefaults = (
    Number(input?.pointsPerDollar) === 10 &&
    Number(input?.firstSessionMultiplier) === 5 &&
    Number(input?.redemptionPoints) === 10000 &&
    Number(input?.redemptionValue) === 10
  ) || (
    Number(input?.pointsPerDollar) === 1 &&
    Number(input?.redemptionPoints) === 100 &&
    Number(input?.redemptionValue) === 5
  ) || hasLegacyLowPointReward;
  const hasLegacyGoldFee = Number(goldInput.monthlyFee) === 39 && goldInput.durationMonths == null;
  const settings = {
    enabled: input?.enabled !== false,
    pointsPerSession: Number(input?.pointsPerSession ?? DEFAULT_LOYALTY_SETTINGS.pointsPerSession),
    redemptionPoints: hasLegacyDefaults ? DEFAULT_LOYALTY_SETTINGS.redemptionPoints : Number(input?.redemptionPoints),
    redemptionDiscountPercent: Number(input?.redemptionDiscountPercent ?? DEFAULT_LOYALTY_SETTINGS.redemptionDiscountPercent),
    membershipPlans: {
      gold: {
        monthlyFee: hasLegacyGoldFee ? DEFAULT_LOYALTY_SETTINGS.membershipPlans.gold.monthlyFee : Number(goldInput.monthlyFee),
        durationMonths: Number(goldInput.durationMonths ?? DEFAULT_LOYALTY_SETTINGS.membershipPlans.gold.durationMonths),
        discountPercent: Number(goldInput.discountPercent),
        freeHotStonePerMonth: Number(goldInput.freeHotStonePerMonth ?? DEFAULT_LOYALTY_SETTINGS.membershipPlans.gold.freeHotStonePerMonth),
      },
      platinum: {
        topUpPrice: Number(platinumInput.topUpPrice),
        includedHours: Number(platinumInput.includedHours),
        discountPercent: Number(platinumInput.discountPercent),
        hotStoneDiscount: Number(platinumInput.hotStoneDiscount),
        // Surcharge added to a Platinum member's bill whenever the Hot Stone add-on is used.
        // Defaulted so loyalty settings saved before this field existed stay valid.
        hotStoneSurcharge: Number(platinumInput.hotStoneSurcharge ?? DEFAULT_LOYALTY_SETTINGS.membershipPlans.platinum.hotStoneSurcharge),
      },
      silver: {
        monthlyFee: Number(silverInput.monthlyFee),
        discountPercent: Number(silverInput.discountPercent),
        maxEmployees: Number(silverInput.maxEmployees),
      },
    },
    tiers: Array.isArray(input?.tiers) ? input.tiers.map((tier) => ({
      name: String(tier?.name || '').trim(),
      threshold: Number(tier?.threshold),
    })) : [],
  };
  if (
    !Number.isInteger(settings.pointsPerSession) || settings.pointsPerSession < 1 || settings.pointsPerSession > 10000 ||
    !Number.isInteger(settings.redemptionPoints) || settings.redemptionPoints < 1 || settings.redemptionPoints > 1000000 ||
    !Number.isFinite(settings.redemptionDiscountPercent) || settings.redemptionDiscountPercent <= 0 || settings.redemptionDiscountPercent > 100 ||
    !Number.isFinite(settings.membershipPlans.gold.monthlyFee) || settings.membershipPlans.gold.monthlyFee < 0 || settings.membershipPlans.gold.monthlyFee > 100000 ||
    !Number.isInteger(settings.membershipPlans.gold.durationMonths) || settings.membershipPlans.gold.durationMonths < 1 || settings.membershipPlans.gold.durationMonths > 36 ||
    !Number.isFinite(settings.membershipPlans.gold.discountPercent) || settings.membershipPlans.gold.discountPercent < 0 || settings.membershipPlans.gold.discountPercent > 100 ||
    !Number.isInteger(settings.membershipPlans.gold.freeHotStonePerMonth) || settings.membershipPlans.gold.freeHotStonePerMonth < 0 || settings.membershipPlans.gold.freeHotStonePerMonth > 100 ||
    !Number.isFinite(settings.membershipPlans.platinum.topUpPrice) || settings.membershipPlans.platinum.topUpPrice < 0 || settings.membershipPlans.platinum.topUpPrice > 100000 ||
    !Number.isFinite(settings.membershipPlans.platinum.includedHours) || settings.membershipPlans.platinum.includedHours <= 0 || settings.membershipPlans.platinum.includedHours > 10000 ||
    !Number.isFinite(settings.membershipPlans.platinum.discountPercent) || settings.membershipPlans.platinum.discountPercent < 0 || settings.membershipPlans.platinum.discountPercent > 100 ||
    !Number.isFinite(settings.membershipPlans.platinum.hotStoneDiscount) || settings.membershipPlans.platinum.hotStoneDiscount < 0 || settings.membershipPlans.platinum.hotStoneDiscount > 10000 ||
    !Number.isFinite(settings.membershipPlans.platinum.hotStoneSurcharge) || settings.membershipPlans.platinum.hotStoneSurcharge < 0 || settings.membershipPlans.platinum.hotStoneSurcharge > 10000 ||
    !Number.isFinite(settings.membershipPlans.silver.monthlyFee) || settings.membershipPlans.silver.monthlyFee < 0 || settings.membershipPlans.silver.monthlyFee > 100000 ||
    !Number.isFinite(settings.membershipPlans.silver.discountPercent) || settings.membershipPlans.silver.discountPercent < 0 || settings.membershipPlans.silver.discountPercent > 100 ||
    !Number.isInteger(settings.membershipPlans.silver.maxEmployees) || settings.membershipPlans.silver.maxEmployees < 1 || settings.membershipPlans.silver.maxEmployees > 5000 ||
    settings.tiers.length < 1 || settings.tiers.length > 6
  ) {
    throw new Error('Enter valid earning and redemption values, and configure between one and six loyalty tiers.');
  }
  const names = new Set();
  let previousThreshold = -1;
  settings.tiers.forEach((tier, index) => {
    const normalizedName = tier.name.toLowerCase();
    if (
      !tier.name || tier.name.length > 40 || names.has(normalizedName) ||
      !Number.isInteger(tier.threshold) || tier.threshold < 0 ||
      (index === 0 && tier.threshold !== 0) || tier.threshold <= previousThreshold
    ) {
      throw new Error('Tier names must be unique. Set the first tier to zero points and later thresholds to increasing whole numbers.');
    }
    names.add(normalizedName);
    previousThreshold = tier.threshold;
  });
  return settings;
}

async function getLoyaltySettings() {
  await ensureLoyaltyTables();
  const result = await bqLoyaltyValuesGet('LoyaltySettings!A1:B2');
  const settingsValue = result.data.values?.[1]?.[0];
  if (!settingsValue) return DEFAULT_LOYALTY_SETTINGS;
  let settings;
  try {
    settings = JSON.parse(settingsValue);
  } catch {
    throw new Error('LoyaltySettings contains invalid settings data; please save the loyalty settings again.');
  }
  const validated = validateLoyaltySettings(settings);
  validated.membershipPlans.gold.freeHotStonePerMonth = Math.min(1, validated.membershipPlans.gold.freeHotStonePerMonth);
  return validated;
}

async function getPublicLoyaltySettings() {
  const result = await bqLoyaltyValuesGet('LoyaltySettings!A1:B2');
  const settingsValue = result.data.values?.[1]?.[0];
  if (!settingsValue) return DEFAULT_LOYALTY_SETTINGS;
  let settings;
  try {
    settings = JSON.parse(settingsValue);
  } catch {
    throw new Error('Loyalty program settings are temporarily unavailable.');
  }
  const validated = validateLoyaltySettings(settings);
  validated.membershipPlans.gold.freeHotStonePerMonth = Math.min(1, validated.membershipPlans.gold.freeHotStonePerMonth);
  return validated;
}

function normalizeLoyaltyEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function loyaltyMemberId(member) {
  return String(member?.memberId || member?.[12] ||
    normalizeLoyaltyEmail(member?.email || member?.[0]));
}

function loyaltyLedgerBelongsToMember(transaction, member) {
  const memberId = String(transaction?.memberId || transaction?.[10] || '');
  const email = normalizeLoyaltyEmail(member?.email || member?.[0]);
  return memberId
    ? memberId === loyaltyMemberId(member)
    : loyaltyMemberId(member) === email &&
      normalizeLoyaltyEmail(transaction?.email || transaction?.[1]) === email;
}

function loyaltyMemberNameMatchesCustomer(memberName, customerName) {
  const normalize = (value) => String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');
  const normalizedMember = normalize(memberName);
  if (!normalizedMember) return false;
  const participants = String(customerName || '')
    .split(/\s*(?:&|\+|\band\b)\s*/i)
    .map(normalize);
  return participants.includes(normalizedMember);
}

function loyaltyGoldMembersForCustomer(members, email, customerName) {
  const goldMembers = members.filter((member) =>
    normalizeLoyaltyEmail(member.email || member[0]) === normalizeLoyaltyEmail(email) &&
    String(member.membershipType || member[5] || '').trim().toLowerCase() === 'gold',
  );
  if (goldMembers.length <= 1) return goldMembers;
  return goldMembers.filter((member) =>
    loyaltyMemberNameMatchesCustomer(member.name || member[1], customerName),
  );
}

function loyaltyGoldCardMember(cards, members, card) {
  const memberId = String(card?.[6] || '');
  if (memberId) return members.find((member) => loyaltyMemberId(member) === memberId) || null;
  const email = normalizeLoyaltyEmail(card?.[4]);
  const legacyMember = members.find((member) =>
    normalizeLoyaltyEmail(member[0]) === email &&
    String(member[5] || '').trim().toLowerCase() === 'gold' &&
    loyaltyMemberId(member) === email,
  );
  if (legacyMember) return legacyMember;
  const goldMembers = loyaltyGoldMembersForCustomer(members, email, '');
  if (goldMembers.length === 1) return goldMembers[0];
  const relatedCards = cards.filter((candidate) =>
    normalizeLoyaltyEmail(candidate[4]) === email &&
    (candidate[5] || (candidate[3] ? 'active' : 'unassigned')) === 'active',
  );
  if (relatedCards.length <= 1) return members.find((member) =>
    normalizeLoyaltyEmail(member[0]) === email &&
    String(member[5] || '').trim().toLowerCase() === 'gold',
  ) || null;
  return null;
}

function isAppointmentCompleteByTime(date, time, durationMinutes = 60) {
  try {
    const localParts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
      timeZone: CALENDAR_TIME_ZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date()).map((part) => [part.type, part.value]));
    const currentLocalDateTime = `${localParts.year}-${localParts.month}-${localParts.day}T${localParts.hour}:${localParts.minute}:00`;
    const appointmentEnd = addMinutes(parseBookingDateTime(date, time), Number(durationMinutes) || 60);
    return appointmentEnd <= currentLocalDateTime;
  } catch {
    return false;
  }
}

async function enrollLoyaltyMember(sheets, payload) {
  const email = normalizeLoyaltyEmail(payload.email);
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error('A valid email is required to enroll in the loyalty program.');
  }
  const memberName = String(payload.customerName || '').trim().slice(0, 120);
  const phone = String(payload.phone || '').trim().slice(0, 50);
  const platinumEnrollment = payload.platinumEnrollment === true;
  const goldEnrollmentRequested = payload.goldEnrollmentRequested === true;
  const organization = String(payload.companyName || '').trim().slice(0, 120);
  const companyId = String(payload.companyId || '').trim().slice(0, 120);
  let companyContactEmail = '';
  if (platinumEnrollment && !organization) {
    throw new Error('Enter the company name to request Platinum enrollment.');
  }
  const result = await bqLoyaltyValuesGet('LoyaltyMembers!A:M');
  const rows = result.data.values || [];
  if (platinumEnrollment && !companyContactEmail) {
    companyContactEmail = normalizeLoyaltyEmail(rows.slice(1).find((row) =>
      String(row[5] || '').toLowerCase() === 'platinum' &&
      String(row[6] || '').trim().toLowerCase() === organization.toLowerCase() &&
      row[9],
    )?.[9]);
  }
  const sameEmailRows = rows.slice(1).map((row, index) => ({ row, index: index + 1 }))
    .filter(({ row }) => normalizeLoyaltyEmail(row[0]) === email);
  let existingIndex = -1;
  if (goldEnrollmentRequested) {
    const sameEmailGoldRows = sameEmailRows.filter(({ row }) => String(row[5] || '').toLowerCase() === 'gold');
    if (sameEmailGoldRows.length && !memberName) {
      throw new Error('Enter the Gold member name so the correct same-email account can be selected.');
    }
    const namedGold = sameEmailRows.find(({ row }) =>
      String(row[5] || '').toLowerCase() === 'gold' &&
      loyaltyMemberNameMatchesCustomer(row[1], memberName),
    );
    if (namedGold) existingIndex = namedGold.index;
    if (existingIndex < 1) {
      const regular = sameEmailRows.filter(({ row }) => String(row[5] || '').toLowerCase() === 'regular');
      if (regular.length === 1 && (!String(regular[0].row[1] || '').trim() ||
          loyaltyMemberNameMatchesCustomer(regular[0].row[1], memberName) ||
          loyaltyMemberNameMatchesCustomer(memberName, regular[0].row[1]))) {
        existingIndex = regular[0].index;
      }
    }
  } else {
    existingIndex = sameEmailRows[0]?.index ?? -1;
  }
  const now = new Date().toISOString();
  if (existingIndex >= 0) {
    const rowNumber = existingIndex + 1;
    const row = rows[existingIndex];
    const existingType = String(row[5] || 'regular').toLowerCase();
    const existingOrganization = String(row[6] || '').trim();
    if (platinumEnrollment && !['regular', 'platinum'].includes(existingType)) {
      throw new Error(`This email is already enrolled in the ${existingType} plan. Contact the clinic to change memberships.`);
    }
    if (platinumEnrollment && existingType === 'platinum' && existingOrganization &&
        existingOrganization.toLowerCase() !== organization.toLowerCase()) {
      throw new Error('This email is already linked to a different company. Contact the clinic to update it.');
    }
    if (goldEnrollmentRequested && !['regular', 'gold'].includes(existingType)) {
      throw new Error(`This email is already enrolled in the ${existingType} plan. Contact the clinic to change memberships.`);
    }
    const membershipType = platinumEnrollment ? 'platinum' : goldEnrollmentRequested ? 'gold' : existingType;
    const memberId = goldEnrollmentRequested
      ? String(row[12] || email)
      : String(row[12] || '');
    await bqLoyaltyValuesUpdate(`LoyaltyMembers!B${rowNumber}:M${rowNumber}`, [[
        memberName || row[1] || '',
        phone || row[2] || '',
        row[3] || now,
        now,
        membershipType,
        platinumEnrollment ? organization : row[6] || '',
        row[7] || '',
        platinumEnrollment ? companyId || row[8] || '' : row[8] || '',
        platinumEnrollment ? companyContactEmail || row[9] || '' : row[9] || '',
        row[10] || '',
        row[11] || '',
        memberId,
      ]]);
    const resultOrganization = platinumEnrollment ? organization : row[6] || '';
    const ledgerRows = platinumEnrollment
      ? (await bqLoyaltyValuesGet('LoyaltyLedger!A:J')).data.values?.slice(1) || []
      : [];
    return {
      created: false,
      membershipType,
      companyContactEmail: platinumEnrollment ? companyContactEmail || row[9] || '' : '',
      hoursBalance: platinumEnrollment ? loyaltyPlatinumHoursBalance(rows.slice(1), ledgerRows, resultOrganization, email) : 0,
    };
  }
  const membershipType = platinumEnrollment ? 'platinum' : goldEnrollmentRequested ? 'gold' : 'regular';
  const memberId = membershipType === 'gold' && sameEmailRows.length > 0 ? crypto.randomUUID() : membershipType === 'gold' ? email : '';
  await bqLoyaltyValuesAppend('LoyaltyMembers!A:M', [[email, memberName, phone, now, now, membershipType, platinumEnrollment ? organization : '', '', platinumEnrollment ? companyId : '', platinumEnrollment ? companyContactEmail : '', '', '', memberId]]);
  return {
    created: true,
    membershipType,
    companyContactEmail: platinumEnrollment ? companyContactEmail : '',
    hoursBalance: 0,
  };
}

function isValidMembershipDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function isRewardVisitOnOrAfterEnrollment(membershipType, paidFrom, visitDate) {
  if (String(membershipType || '').trim().toLowerCase() !== 'gold') return true;
  const enrollmentDate = String(paidFrom || '');
  const date = String(visitDate || '');
  return isValidMembershipDate(enrollmentDate) && isValidMembershipDate(date) && date >= enrollmentDate;
}

function isMembershipActive(member, today = new Date().toISOString().slice(0, 10)) {
  const type = String(member?.[5] || 'regular').toLowerCase();
  const paidFrom = String(member?.[11] || '');
  return ['gold', 'silver'].includes(type) &&
    isValidMembershipDate(String(member?.[7] || '')) &&
    member[7] >= today &&
    ((!paidFrom && type !== 'gold') || (isValidMembershipDate(paidFrom) && paidFrom <= today));
}

function loyaltyHoursBalance(transactions, email) {
  return transactions
    .filter((transaction) => normalizeLoyaltyEmail(transaction[1]) === email)
    .reduce((sum, transaction) => sum + (Number(transaction[8]) || 0), 0);
}

function isPrimaryContactFlag(value) {
  return String(value || '').trim().toUpperCase() === 'Y';
}

function loyaltyOrgMemberEmails(members, organization) {
  const orgKey = normalizeOrganizationKey(organization);
  if (!orgKey) return new Set();
  return new Set(
    members
      .filter((row) => String(row[5] || '').toLowerCase() === 'platinum' && normalizeOrganizationKey(row[6]) === orgKey)
      .map((row) => normalizeLoyaltyEmail(row[0])),
  );
}

// Platinum prepaid hours are pooled per company: only the company's designated primary
// owner/contact can pay for a top-up, and every employee enrolled under that same
// organization draws from that one shared balance instead of needing their own top-up.
function loyaltyPlatinumHoursBalance(members, transactions, organization, email) {
  const orgEmails = loyaltyOrgMemberEmails(members, organization);
  if (!orgEmails.size) return loyaltyHoursBalance(transactions, email);
  return transactions
    .filter((transaction) => orgEmails.has(normalizeLoyaltyEmail(transaction[1])))
    .reduce((sum, transaction) => sum + (Number(transaction[8]) || 0), 0);
}

function currentLoyaltyMonth() {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: CALENDAR_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(new Date()).map((part) => [part.type, part.value]));
  return `${parts.year}-${parts.month}`;
}

function loyaltyMonthForDate(value) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: CALENDAR_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(date).map((part) => [part.type, part.value]));
  return `${parts.year}-${parts.month}`;
}

function loyaltyHotStoneRedemptions(transactions, email, month = currentLoyaltyMonth()) {
  return transactions.filter((transaction) =>
    transaction[3] === 'HOTSTONE' &&
    normalizeLoyaltyEmail(transaction[1]) === email &&
    loyaltyMonthForDate(transaction[7]) === month,
  ).length;
}

async function getMemberBenefit(sheets, email, settings, appointmentDate = new Date().toISOString().slice(0, 10), customerName = '') {
  const normalizedEmail = normalizeLoyaltyEmail(email);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) return null;
  const [membersResult, ledgerResult] = await Promise.all([
    bqLoyaltyValuesGet('LoyaltyMembers!A:M'),
    bqLoyaltyValuesGet('LoyaltyLedger!A:K'),
  ]);
  const memberRows = (membersResult.data.values || []).slice(1);
  const goldMembers = loyaltyGoldMembersForCustomer(memberRows, normalizedEmail, customerName);
  const activeGoldMembers = goldMembers.filter((goldMember) => isMembershipActive(goldMember, appointmentDate));
  const member = activeGoldMembers[0] || goldMembers[0] || memberRows.find((row) =>
    normalizeLoyaltyEmail(row[0]) === normalizedEmail &&
    String(row[5] || '').toLowerCase() !== 'gold',
  );
  if (!member) return null;
  const type = String(member[5] || 'regular').toLowerCase();
  const transactions = (ledgerResult.data.values || []).slice(1);
  const hoursBalance = type === 'platinum'
    ? loyaltyPlatinumHoursBalance(memberRows, transactions, member[6], normalizedEmail)
    : loyaltyHoursBalance(transactions.filter((transaction) => loyaltyLedgerBelongsToMember(transaction, member)), normalizedEmail);
  const active = type === 'platinum' ? hoursBalance > 0
    : type === 'gold' ? activeGoldMembers.length > 0
      : isMembershipActive(member, appointmentDate);
  if (!active) return null;
  const plan = settings.membershipPlans[type];
  if (!plan) return null;
  const memberTransactions = transactions.filter((transaction) => loyaltyLedgerBelongsToMember(transaction, member));
  return {
    type,
    discountPercent: plan.discountPercent,
    discountCount: type === 'gold' ? activeGoldMembers.length : 1,
    memberId: loyaltyMemberId(member),
    paidFrom: member[11] || '',
    paidThrough: member[7],
    freeHotStonePerMonth: type === 'gold' ? plan.freeHotStonePerMonth : 0,
    freeHotStoneAvailable: type === 'gold' &&
      loyaltyHotStoneRedemptions(memberTransactions, normalizedEmail, appointmentDate.slice(0, 7)) < plan.freeHotStonePerMonth,
    hotStoneDiscount: type === 'platinum' ? plan.hotStoneDiscount : 0,
    hotStoneSurcharge: type === 'platinum' ? (Number(plan.hotStoneSurcharge) || 0) : 0,
    hoursBalance,
  };
}

function isRewardEligibleSession(serviceName) {
  return !/(package|bundle|gift\s*card|top[\s-]?up)/i.test(String(serviceName || ''));
}

function pointsForSessionDuration(pointsPerHour, durationMinutes) {
  const minutes = Number(durationMinutes);
  if (!Number.isFinite(minutes) || minutes <= 0) return 0;
  return Math.round(pointsPerHour * minutes / 60);
}

async function ensureMarketingContactsSheet(sheets) {
  const spreadsheetId = process.env.GOOGLE_SPREADSHEET_ID;
  if (!spreadsheetId) throw new Error('GOOGLE_SPREADSHEET_ID is not configured');
  let spreadsheet = await sheets.spreadsheets.get({
    spreadsheetId,
    fields: 'sheets.properties',
  });
  let exists = (spreadsheet.data.sheets || [])
    .some((sheet) => sheet.properties?.title === 'MarketingContacts');
  if (!exists) {
    try {
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: { requests: [{ addSheet: { properties: { title: 'MarketingContacts' } } }] },
      });
    } catch (error) {
      spreadsheet = await sheets.spreadsheets.get({
        spreadsheetId,
        fields: 'sheets.properties',
      });
      exists = (spreadsheet.data.sheets || [])
        .some((sheet) => sheet.properties?.title === 'MarketingContacts');
      if (!exists) throw error;
    }
  }
  const header = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range: 'MarketingContacts!A1:G1',
  });
  const values = header.data.values?.[0] || [];
  if (!values.length) {
    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range: 'MarketingContacts!A1:G1',
      valueInputOption: 'RAW',
      requestBody: { values: [MARKETING_CONTACT_HEADERS] },
    });
  } else if (MARKETING_CONTACT_HEADERS.some((field, index) => values[index] !== field)) {
    throw new Error('MarketingContacts sheet has an unexpected header. Preserve its data and restore the required Email through Unsubscribed At columns before retrying.');
  }
}

async function getMarketingContactRows(sheets) {
  await ensureMarketingContactsSheet(sheets);
  const result = await sheets.spreadsheets.values.get({
    spreadsheetId: process.env.GOOGLE_SPREADSHEET_ID,
    range: 'MarketingContacts!A:G',
  });
  return (result.data.values || []).slice(1);
}

async function recordMarketingConsent(sheets, payload) {
  const email = String(payload.email || '').trim().toLowerCase();
  if (!/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(email)) {
    throw new Error('A valid customer email is required to record marketing consent');
  }
  const rows = await getMarketingContactRows(sheets);
  const rowIndex = rows.findIndex((row) => String(row[0] || '').trim().toLowerCase() === email);
  const now = new Date().toISOString();
  const name = String(payload.customerName || '').trim().slice(0, 200);
  if (rowIndex >= 0 && String(rows[rowIndex][2] || '').toLowerCase() === 'subscribed') {
    return;
  }
  const previous = rows[rowIndex];
  const token = String(previous?.[2] || '').trim().toLowerCase() === 'not_opted_in' &&
    /^[a-f0-9]{64}$/.test(String(previous?.[5] || ''))
    ? previous[5] : crypto.randomBytes(32).toString('hex');
  const values = [[email, name, 'subscribed', now, 'booking form opt-in', token, '']];
  if (rowIndex >= 0) {
    await sheets.spreadsheets.values.update({
      spreadsheetId: process.env.GOOGLE_SPREADSHEET_ID,
      range: `MarketingContacts!A${rowIndex + 2}:G${rowIndex + 2}`,
      valueInputOption: 'RAW',
      requestBody: { values },
    });
    return;
  }
  await sheets.spreadsheets.values.append({
    spreadsheetId: process.env.GOOGLE_SPREADSHEET_ID,
    range: 'MarketingContacts!A:G',
    valueInputOption: 'RAW',
    requestBody: { values },
  });
}

async function prepareCampaignRecipients(sheets, recipients, includeNonOptedIn) {
  const indexRows = (rows) => {
    const indexed = new Map();
    for (const row of rows) {
      const email = String(row[0] || '').trim().toLowerCase();
      const existing = indexed.get(email) || [];
      existing.push(row);
      indexed.set(email, existing);
    }
    return indexed;
  };
  let contacts = indexRows(await getMarketingContactRows(sheets));
  const newRows = [];
  for (const recipient of recipients) {
    const rows = contacts.get(recipient.email) || [];
    if (rows.some((row) => String(row[2] || '').trim().toLowerCase() === 'unsubscribed')) continue;
    if (!rows.length && includeNonOptedIn) {
      newRows.push([recipient.email, recipient.name, 'not_opted_in', '', '', crypto.randomBytes(32).toString('hex'), '']);
    }
  }
  if (newRows.length) {
    await sheets.spreadsheets.values.append({
      spreadsheetId: process.env.GOOGLE_SPREADSHEET_ID,
      range: 'MarketingContacts!A:G',
      valueInputOption: 'RAW',
      requestBody: { values: newRows },
    });
    contacts = indexRows(await getMarketingContactRows(sheets));
  }
  const tokens = new Map();
  for (const recipient of recipients) {
    const rows = contacts.get(recipient.email) || [];
    if (rows.some((row) => String(row[2] || '').trim().toLowerCase() === 'unsubscribed')) continue;
    const contact = rows.find((row) => String(row[2] || '').trim().toLowerCase() === 'subscribed')
      || (includeNonOptedIn && rows.find((row) => String(row[2] || '').trim().toLowerCase() === 'not_opted_in'));
    if (!contact) {
      if (includeNonOptedIn) throw new Error('Could not verify the recipient marketing status. Check MarketingContacts before sending.');
      continue;
    }
    if (!/^[a-f0-9]{64}$/.test(String(contact[5] || ''))) {
      throw new Error('A campaign recipient has an invalid unsubscribe token. Check MarketingContacts before sending.');
    }
    tokens.set(recipient.email, String(contact[5]));
  }
  return tokens;
}

// --- Google review requests -----------------------------------------------
// Owners can email past visitors a link to the clinic's Google review form.
// Every send is logged in a ReviewRequests tab so the same customer is not
// asked repeatedly.
const REVIEW_REQUEST_HEADERS = ['Email', 'Customer Name', 'Booking ID', 'Requested At'];
const REVIEW_REQUEST_COOLDOWN_DAYS = 180;
const REVIEW_REQUEST_LOOKBACK_DAYS = 730;

async function ensureReviewRequestsSheet(sheets) {
  const spreadsheetId = process.env.GOOGLE_SPREADSHEET_ID;
  let spreadsheet = await sheets.spreadsheets.get({ spreadsheetId, fields: 'sheets.properties' });
  let exists = (spreadsheet.data.sheets || []).some((sheet) => sheet.properties?.title === 'ReviewRequests');
  if (!exists) {
    try {
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: { requests: [{ addSheet: { properties: { title: 'ReviewRequests' } } }] },
      });
    } catch (error) {
      spreadsheet = await sheets.spreadsheets.get({ spreadsheetId, fields: 'sheets.properties' });
      exists = (spreadsheet.data.sheets || []).some((sheet) => sheet.properties?.title === 'ReviewRequests');
      if (!exists) throw error;
    }
  }
  const header = await sheets.spreadsheets.values.get({ spreadsheetId, range: 'ReviewRequests!A1:D1' });
  const values = header.data.values?.[0] || [];
  if (!values.length) {
    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range: 'ReviewRequests!A1:D1',
      valueInputOption: 'RAW',
      requestBody: { values: [REVIEW_REQUEST_HEADERS] },
    });
  } else if (REVIEW_REQUEST_HEADERS.some((field, index) => values[index] !== field)) {
    throw new Error('ReviewRequests sheet has an unexpected header. Restore the Email, Customer Name, Booking ID and Requested At columns before retrying.');
  }
}

async function getReviewRequestRows(sheets) {
  await ensureReviewRequestsSheet(sheets);
  const result = await sheets.spreadsheets.values.get({
    spreadsheetId: process.env.GOOGLE_SPREADSHEET_ID,
    range: 'ReviewRequests!A:D',
  });
  return (result.data.values || []).slice(1);
}

async function recordReviewRequests(sheets, entries) {
  if (!entries.length) return;
  await ensureReviewRequestsSheet(sheets);
  await sheets.spreadsheets.values.append({
    spreadsheetId: process.env.GOOGLE_SPREADSHEET_ID,
    range: 'ReviewRequests!A:D',
    valueInputOption: 'RAW',
    requestBody: {
      values: entries.map((entry) => [entry.email, entry.name || '', entry.bookingId || '', entry.requestedAt]),
    },
  });
}

// One entry per customer who has actually attended an appointment (past date,
// not cancelled), carrying their most recent visit so the email can reference it.
async function collectReviewRequestCandidates(sheets, bigquery) {
  const [bookingResult, requestRows, contactRows] = await Promise.all([
    bqFetchBookingRows(bigquery),
    getReviewRequestRows(sheets),
    getMarketingContactRows(sheets),
  ]);
  const allRows = bookingResult.data.values || [];
  const bookingRows = allRows[0]?.[0] === 'Booking ID' ? allRows.slice(1) : allRows;
  const unsubscribed = new Set(
    contactRows
      .filter((row) => String(row[2] || '').trim().toLowerCase() === 'unsubscribed')
      .map((row) => String(row[0] || '').trim().toLowerCase()),
  );
  const lastRequestedAt = new Map();
  for (const row of requestRows) {
    const email = String(row[0] || '').trim().toLowerCase();
    const requestedAt = String(row[3] || '').trim();
    if (!email || !requestedAt) continue;
    const previous = lastRequestedAt.get(email);
    if (!previous || requestedAt > previous) lastRequestedAt.set(email, requestedAt);
  }
  const today = new Date();
  const cooldownCutoff = new Date(today.getTime() - REVIEW_REQUEST_COOLDOWN_DAYS * 86400000).toISOString();
  const earliestVisit = new Date(today.getTime() - REVIEW_REQUEST_LOOKBACK_DAYS * 86400000);
  const localDateParts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: CALENDAR_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(today).map((part) => [part.type, part.value]));
  const startOfClinicToday = new Date(Date.UTC(
    Number(localDateParts.year), Number(localDateParts.month) - 1, Number(localDateParts.day), 12,
  ));
  const stats = { totalBookings: bookingRows.length, missingEmail: 0, notVisitedYet: 0, cancelled: 0, tooOld: 0 };
  const byEmail = new Map();
  for (const row of bookingRows) {
    const email = String(row[3] || '').trim().toLowerCase();
    const date = String(row[7] || '').trim();
    if (!/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(email)) { stats.missingEmail += 1; continue; }
    if (String(row[24] || '').trim() === 'Cancelled') { stats.cancelled += 1; continue; }
    const visitedAt = parseBookingDate(date);
    if (!visitedAt) { stats.notVisitedYet += 1; continue; }
    // Prefer the clinic-timezone appointment-end check so a session that
    // finished earlier today already counts. Legacy/migrated rows with a
    // missing or unparseable time fall back to "the date is before today".
    const visited = isAppointmentCompleteByTime(date, row[8], row[12]) || visitedAt < startOfClinicToday;
    if (!visited) { stats.notVisitedYet += 1; continue; }
    if (visitedAt < earliestVisit) { stats.tooOld += 1; continue; }
    const existing = byEmail.get(email);
    if (existing && existing.visitDate >= date) continue;
    byEmail.set(email, {
      email,
      name: String(row[1] || '').trim(),
      bookingId: String(row[0] || '').trim(),
      serviceName: String(row[5] || '').trim(),
      branchName: String(row[4] || '').trim(),
      visitDate: date,
    });
  }
  const candidates = [...byEmail.values()]
    .map((candidate) => {
      const requestedAt = lastRequestedAt.get(candidate.email) || '';
      return {
        ...candidate,
        lastRequestedAt: requestedAt,
        unsubscribed: unsubscribed.has(candidate.email),
        // Pre-select only customers who have never been asked, or who were
        // asked long enough ago that a fresh nudge is reasonable.
        eligible: !unsubscribed.has(candidate.email) && (!requestedAt || requestedAt < cooldownCutoff),
      };
    })
    .sort((a, b) => (a.visitDate < b.visitDate ? 1 : a.visitDate > b.visitDate ? -1 : 0));
  return { candidates, stats };
}

async function sendReviewRequestEmail(gmail, { candidate, reviewUrl, businessProfile, trackingUrl = '' }) {
  const recipient = String(candidate.email || '').trim().toLowerCase();
  if (!/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(recipient)) {
    throw new Error('A valid customer email is required to send a review request.');
  }
  const safeBusinessName = String(businessProfile.businessName || 'MY THAI THAI').replace(/[\r\n"]/g, '');
  const greeting = candidate.name ? `Hello ${candidate.name},` : 'Hello,';
  const visitLine = candidate.serviceName
    ? `We hope you enjoyed your ${candidate.serviceName}${candidate.visitDate ? ` on ${candidate.visitDate}` : ''}.`
    : 'We hope you enjoyed your recent visit.';
  const subject = `How was your visit to ${safeBusinessName}?`;
  const text = [
    greeting,
    '',
    visitLine,
    '',
    'Would you take a moment to leave us a Google review? It only takes a minute and helps other people find us.',
    '',
    reviewUrl,
    '',
    'Thank you,',
    safeBusinessName,
    trackingUrl ? 'This email includes a small image to estimate opens. Privacy tools may load or block images; this is not a read receipt.' : '',
  ].join('\n');
  const html = `<!doctype html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>${escapeHtml(subject)}</title></head><body style="margin:0;background:#f3f5f4;padding:28px 12px;font-family:Arial,Helvetica,sans-serif;color:#18251f"><div style="display:none;max-height:0;overflow:hidden">${escapeHtml(visitLine)}</div><table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td align="center"><table role="presentation" width="600" cellspacing="0" cellpadding="0" style="max-width:600px;width:100%;background:#fff;border:1px solid #e2e9e5;border-radius:14px;overflow:hidden"><tr><td style="padding:26px 32px;background:#073d32;color:#fff"><p style="margin:0 0 8px;font-size:12px;letter-spacing:2px">${escapeHtml(safeBusinessName).toUpperCase()}</p><h1 style="margin:0;font-size:24px">How was your visit?</h1></td></tr><tr><td style="padding:28px 32px"><p style="margin:0 0 14px">${escapeHtml(greeting)}</p><p style="margin:0 0 18px;line-height:1.6">${escapeHtml(visitLine)}</p><p style="margin:0 0 24px;line-height:1.6">Would you take a moment to leave us a Google review? It only takes a minute and helps other people find us.</p><p style="margin:0 0 24px"><a href="${escapeHtml(reviewUrl)}" style="display:inline-block;padding:13px 24px;background:#087765;color:#fff;border-radius:9px;text-decoration:none;font-weight:bold">Leave a Google review</a></p><p style="margin:0;color:#5f6d66;font-size:13px;line-height:1.5">If the button does not work, paste this link into your browser:<br><a href="${escapeHtml(reviewUrl)}" style="color:#087765">${escapeHtml(reviewUrl)}</a></p></td></tr><tr><td style="padding:16px 32px;background:#f8faf9;color:#718078;font-size:12px">${escapeHtml(safeBusinessName)}${businessProfile.address ? ` · ${escapeHtml(businessProfile.address)}` : ''}<br>${escapeHtml(businessProfile.phone || '')}${businessProfile.phone && businessProfile.email ? ' · ' : ''}${escapeHtml(businessProfile.email || '')}</td></tr></table></td></tr></table></body></html>`;
  const boundary = `review_${crypto.randomBytes(12).toString('hex')}`;
  const trackedHtml = trackingUrl ? html.replace('</body>', `<p style="font:12px Arial;color:#718078">This email includes a small image to estimate opens. Privacy tools may load or block images; this is not a read receipt.</p><img src="${escapeHtml(trackingUrl)}" width="1" height="1" alt="" /></body>`) : html;
  const encode = (value) => Buffer.from(value).toString('base64').match(/.{1,76}/g).join('\r\n');
  const raw = [
    `From: "${safeBusinessName}" <${GOOGLE_GMAIL_SENDER_EMAIL}>`,
    `To: ${recipient}`,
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
    encode(trackedHtml),
    `--${boundary}--`,
  ].join('\r\n');
  const delivery = await sendGmailMessage(gmail, { userId: 'me', requestBody: { raw: Buffer.from(raw).toString('base64url') } });
  return { messageId: delivery.data?.id, subject };
}

const WEEKDAYS = [
  ['sunday', 0], ['monday', 1], ['tuesday', 2], ['wednesday', 3],
  ['thursday', 4], ['friday', 5], ['saturday', 6],
];
const AUDIENCE_MEMBERSHIP_TYPES = ['regular', 'silver', 'gold', 'platinum'];
const AUDIENCE_BIRTHDAY_WINDOWS = ['7', '30', 'month', 'nextMonth'];
const AUDIENCE_CUSTOMER_TYPES = ['new', 'returning'];
const AUDIENCE_HELP_MESSAGE = 'I can find opted-in customers by birthday, booking history, membership, weekday, recent visit, branch, service, or most recent customer count. Try “customers with birthdays in the next 30 days” or “returning Gold members”.';

// The branch and service names that actually occur in booking history; used to
// validate both assistant-parsed and manually chosen filters.
function audienceFilterOptions(bookingRows) {
  return {
    branches: [...new Set(bookingRows.map((row) => String(row[4] || '').trim()).filter(Boolean))].sort(),
    services: [...new Set(bookingRows.map((row) => String(row[5] || '').trim()).filter(Boolean))].sort(),
    membershipTypes: AUDIENCE_MEMBERSHIP_TYPES,
    weekdays: WEEKDAYS.map(([name]) => name),
  };
}

function audienceFrequencyCriteria(input) {
  if (input.frequencyMin === '' || input.frequencyMin === null || input.frequencyMin === undefined) return null;
  const minimum = Number(input.frequencyMin);
  if (!Number.isSafeInteger(minimum) || minimum < 1) {
    throw new Error('Choose a positive whole number for minimum monthly bookings.');
  }
  const mode = String(input.frequencyMode || 'anyMonth');
  if (!['anyMonth', 'average'].includes(mode)) throw new Error('Choose a valid monthly frequency calculation.');
  const period = String(input.frequencyPeriod || 'custom');
  let start = String(input.frequencyStart || '');
  let end = String(input.frequencyEnd || '');
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: CALENDAR_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date()).map((part) => [part.type, part.value]));
  const today = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day));
  const dateString = (value) => new Date(value).toISOString().slice(0, 10);
  if (period !== 'custom') {
    if (period === 'last30') {
      start = dateString(today - 29 * 86400000);
      end = dateString(today);
    } else if (period === 'thisMonth' || period === 'lastMonth') {
      const month = Number(parts.month) - 1 - (period === 'lastMonth' ? 1 : 0);
      start = dateString(Date.UTC(Number(parts.year), month, 1));
      end = period === 'thisMonth' ? dateString(today) : dateString(Date.UTC(Number(parts.year), month + 1, 0));
    } else {
      throw new Error('Choose a valid monthly frequency date range.');
    }
  }
  if (!isValidMembershipDate(start) || !isValidMembershipDate(end) || start > end || end > dateString(today)) {
    throw new Error('Choose valid monthly booking dates ending no later than today.');
  }
  return { minimum, mode, start, end };
}

// Shared validation + human-readable summary for every audience source
// (keyword parsing, Gemini matching and manual filters) so they all produce
// exactly the same criteria shape.
function finalizeAudienceCriteria(input) {
  const weekdayEntry = input.weekday === null || input.weekday === undefined
    ? null
    : WEEKDAYS.find(([, index]) => index === input.weekday) || null;
  const days = input.days || null;
  if (days !== null && (!Number.isFinite(days) || days < 1 || days > 365)) {
    throw new Error('Choose a recent-visit window between 1 and 365 days.');
  }
  const limit = input.limit ?? null;
  if (limit !== null && (!Number.isSafeInteger(limit) || limit < 1)) {
    throw new Error('Choose a positive whole number of most recent customers.');
  }
  const membershipType = input.membershipType === 'points' ? 'regular' : (input.membershipType || '');
  if (membershipType && membershipType !== 'loyalty' && !AUDIENCE_MEMBERSHIP_TYPES.includes(membershipType)) {
    throw new Error(`Choose one of these membership types: ${AUDIENCE_MEMBERSHIP_TYPES.join(', ')}.`);
  }
  const branch = input.branch || '';
  const service = input.service || '';
  const birthdayWindow = String(input.birthdayWindow || '');
  if (birthdayWindow && !AUDIENCE_BIRTHDAY_WINDOWS.includes(birthdayWindow)) {
    throw new Error('Choose a valid birthday date range.');
  }
  const customerType = String(input.customerType || '');
  if (customerType && !AUDIENCE_CUSTOMER_TYPES.includes(customerType)) {
    throw new Error('Choose new or returning customers.');
  }
  const allOptedIn = Boolean(input.allOptedIn);
  const frequency = audienceFrequencyCriteria(input);
  if (!weekdayEntry && !days && !branch && !service && !limit && !allOptedIn && !membershipType && !birthdayWindow && !customerType && !frequency) {
    throw new Error(input.emptyMessage || AUDIENCE_HELP_MESSAGE);
  }
  const recurring = Boolean(weekdayEntry && input.recurring);
  const descriptions = [];
  if (weekdayEntry) descriptions.push(`${recurring ? 'at least two past bookings on' : 'a past booking on'} ${weekdayEntry[0].charAt(0).toUpperCase()}${weekdayEntry[0].slice(1)}s`);
  if (days) descriptions.push(`a booking in the last ${days} days`);
  if (branch) descriptions.push(`the ${branch} branch`);
  if (service) descriptions.push(`${service} appointments`);
  if (membershipType) descriptions.push(membershipType === 'loyalty' ? 'any loyalty membership' : `${membershipType} members`);
  if (birthdayWindow) descriptions.push(
    birthdayWindow === 'month' ? 'a birthday this month'
      : birthdayWindow === 'nextMonth' ? 'a birthday next month'
        : `a birthday in the next ${birthdayWindow} days`,
  );
  if (customerType) descriptions.push(customerType === 'new' ? 'one past booking' : 'two or more past bookings');
  if (frequency) descriptions.push(
    `${frequency.mode === 'average' ? 'an average of at least' : 'at least'} ${frequency.minimum} past bookings per calendar month${frequency.mode === 'anyMonth' ? ' in any month' : ''} from ${frequency.start} to ${frequency.end}`,
  );
  if (allOptedIn && descriptions.length === 0) descriptions.push('all active opted-in subscribers');
  if (limit) descriptions.push(`the ${limit} most recently active customers`);
  return {
    query: input.query || '',
    source: input.source || 'keyword',
    weekday: weekdayEntry?.[1] ?? null,
    recurring,
    days,
    branch,
    service,
    membershipType,
    birthdayWindow,
    customerType,
    frequencyMin: frequency?.minimum ?? null,
    frequencyMode: frequency?.mode || '',
    frequencyPeriod: frequency ? 'custom' : '',
    frequencyStart: frequency?.start || '',
    frequencyEnd: frequency?.end || '',
    limit,
    allOptedIn,
    description: `Opted-in customers with ${descriptions.join(' and ')}.`,
  };
}

function parseAudienceQuery(query, bookingRows) {
  const text = String(query || '').trim();
  if (!text || text.length > 300) {
    throw new Error('Describe the audience in 1-300 characters.');
  }
  const normalized = text.toLowerCase();
  const weekday = WEEKDAYS.find(([name]) => new RegExp(`\\b${name}\\b`).test(normalized));
  const recurring = Boolean(weekday && /\b(every|regular|regularly|recurring|frequent|often)\b/.test(normalized));
  const rangeMatch = normalized.match(/\b(?:last|past|within)\s+(\d{1,3})\s+(day|week|month)s?\b/);
  const recent = /\b(recent|latest|newest|most recent)\b/.test(normalized) || Boolean(rangeMatch);
  const days = rangeMatch
    ? Number(rangeMatch[1]) * ({ day: 1, week: 7, month: 30 }[rangeMatch[2]])
    : recent ? 30 : null;
  const { branches, services } = audienceFilterOptions(bookingRows);
  const matchingBranches = branches.filter((branch) => normalized.includes(branch.toLowerCase()));
  if (/\b(branch|location)\b/.test(normalized) && matchingBranches.length > 1) {
    throw new Error('Please name one branch so I can build a precise audience.');
  }
  const branch = matchingBranches.length === 1 ? matchingBranches[0] : '';
  const matchingServices = services.filter((service) => normalized.includes(service.toLowerCase()));
  if (matchingServices.length > 1) {
    throw new Error('Please name one service so I can build a precise audience.');
  }
  const service = matchingServices[0] || '';
  const countMatch = normalized.match(/\b(?:last|latest|most recent)\s+(\d+)\s+(?:customers|clients|patients)\b/);
  const limit = countMatch ? Number(countMatch[1]) : null;
  const allOptedIn = /\b(all|everyone|everybody)\b/.test(normalized) &&
    /\b(subscribers|opted[ -]?in|customers|clients|patients|contacts)\b/.test(normalized);
  const membershipType = /\b(gold|silver|platinum|regular|points|loyalty)\s+(?:membership\s+)?(?:members?|customers?)\b/.exec(normalized)?.[1] || '';
  const birthdayWindow = /\bbirthdays?\b/.test(normalized)
    ? /\bthis month\b/.test(normalized) ? 'month'
      : /\bnext month\b/.test(normalized) ? 'nextMonth'
      : /\b(?:next|coming)\s+(?:30|thirty)\s+days?\b/.test(normalized) ? '30' : '7'
    : '';
  const customerType = /\b(?:new|first[- ]time)\s+(?:customers?|clients?|patients?)\b/.test(normalized) ? 'new'
    : /\b(?:returning|repeat)\s+(?:customers?|clients?|patients?)\b/.test(normalized) ? 'returning' : '';
  return finalizeAudienceCriteria({
    query: text,
    source: 'keyword',
    weekday: weekday?.[1] ?? null,
    recurring,
    days,
    branch,
    service,
    membershipType,
    birthdayWindow,
    customerType,
    limit,
    allOptedIn,
  });
}

function matchAudienceOption(value, options) {
  const text = String(value || '').trim();
  if (!text) return '';
  return options.find((option) => option.toLowerCase() === text.toLowerCase()) || '';
}

// Builds criteria from filters the owner picked by hand in the dashboard, with
// no AI involved at all.
function buildManualAudienceCriteria(filters, bookingRows) {
  const input = filters || {};
  const { branches, services } = audienceFilterOptions(bookingRows);
  const weekdayName = String(input.weekday || '').trim().toLowerCase();
  const weekdayEntry = weekdayName ? WEEKDAYS.find(([name]) => name === weekdayName) : null;
  if (weekdayName && !weekdayEntry) throw new Error('Choose a valid weekday.');
  const branchInput = String(input.branch || '').trim();
  const branch = matchAudienceOption(branchInput, branches);
  if (branchInput && !branch) throw new Error(`No booking history exists for the branch “${branchInput}”.`);
  const serviceInput = String(input.service || '').trim();
  const service = matchAudienceOption(serviceInput, services);
  if (serviceInput && !service) throw new Error(`No booking history exists for the service “${serviceInput}”.`);
  const days = input.days === '' || input.days === null || input.days === undefined ? null : Number(input.days);
  const limit = input.limit === '' || input.limit === null || input.limit === undefined ? null : Number(input.limit);
  const membershipType = String(input.membershipType || '').trim().toLowerCase();
  const birthdayWindow = String(input.birthdayWindow || '');
  const customerType = String(input.customerType || '');
  const summaryParts = [
    weekdayEntry ? `${input.recurring ? 'every ' : ''}${weekdayEntry[0]}` : '',
    days ? `last ${days} days` : '',
    branch,
    service,
    membershipType ? `${membershipType} members` : '',
    birthdayWindow ? (birthdayWindow === 'month' ? 'birthday this month'
      : birthdayWindow === 'nextMonth' ? 'birthday next month'
        : `birthday in next ${birthdayWindow} days`) : '',
    customerType ? (customerType === 'new' ? 'new customers with one past booking' : 'returning customers with two or more past bookings') : '',
    input.frequencyMin ? `minimum ${input.frequencyMin} bookings per month` : '',
    limit ? `${limit} most recent` : '',
    input.allOptedIn ? 'all opted-in subscribers' : '',
  ].filter(Boolean);
  return finalizeAudienceCriteria({
    query: summaryParts.join(', '),
    source: 'manual',
    weekday: weekdayEntry?.[1] ?? null,
    recurring: Boolean(input.recurring),
    days,
    branch,
    service,
    membershipType,
    birthdayWindow,
    customerType,
    frequencyMin: input.frequencyMin,
    frequencyMode: input.frequencyMode,
    frequencyPeriod: input.frequencyPeriod,
    frequencyStart: input.frequencyStart,
    frequencyEnd: input.frequencyEnd,
    limit,
    allOptedIn: Boolean(input.allOptedIn),
    emptyMessage: 'Choose at least one filter, or select “All active opted-in subscribers”.',
  });
}

// Asks Gemini to turn a free-text audience description into structured filter
// values. Only the description plus the branch/service/membership vocabulary is
// sent — never customer, patient or booking data.
async function buildGeminiAudienceCriteria(query, bookingRows) {
  const { branches, services } = audienceFilterOptions(bookingRows);
  const response = await fetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': GEMINI_API_KEY,
    },
    body: JSON.stringify({
      model: 'gemini-3.8-flash',
      store: false,
      system_instruction: 'You convert a marketing audience description for a Thai massage clinic into structured filter values. Only use the branch and service names supplied in the vocabulary; leave a field empty when the description does not clearly ask for it. weekday must be empty or one of sunday, monday, tuesday, wednesday, thursday, friday, saturday. recurring is true only when the description implies repeat visits on that weekday. days is a recent-visit window between 1 and 365, or 0 when not requested. limit is the requested number of most recent customers, or 0 when not requested. membershipType must be empty or one of loyalty (all loyalty members), regular, silver, gold, platinum. birthdayWindow must be empty, "7", "30", "month", or "nextMonth"; use month or nextMonth for birthdays in that calendar month and 7 or 30 for birthdays in the next stated number of days. customerType must be empty, "new", or "returning", based only on past booking count. allOptedIn is true only when the description asks for everyone or all subscribers. Set unsupported to true when the description asks for something these filters cannot express, including monthly booking frequency. Never invent branch or service names.',
      input: JSON.stringify({
        audienceDescription: String(query || '').slice(0, 300),
        vocabulary: { branches, services, membershipTypes: AUDIENCE_MEMBERSHIP_TYPES },
      }),
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: {
          type: 'object',
          properties: {
            weekday: { type: 'string' },
            recurring: { type: 'boolean' },
            days: { type: 'integer' },
            branch: { type: 'string' },
            service: { type: 'string' },
            membershipType: { type: 'string' },
            birthdayWindow: { type: 'string', enum: ['', '7', '30', 'month', 'nextMonth'] },
            customerType: { type: 'string', enum: ['', 'new', 'returning'] },
            limit: { type: 'integer' },
            allOptedIn: { type: 'boolean' },
            unsupported: { type: 'boolean' },
          },
          required: ['weekday', 'recurring', 'days', 'branch', 'service', 'membershipType', 'birthdayWindow', 'customerType', 'limit', 'allOptedIn', 'unsupported'],
        },
      },
    }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error?.message || `Gemini returned status ${response.status}`);
  }
  const text = data.steps
    ?.filter((step) => step.type === 'model_output')
    .flatMap((step) => step.content || [])
    .filter((part) => part.type === 'text')
    .map((part) => part.text || '')
    .join('')
    .trim();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('Gemini returned an audience result that could not be read.');
  }
  if (parsed.unsupported === true) {
    const error = new Error(AUDIENCE_HELP_MESSAGE);
    error.audienceFatal = true;
    throw error;
  }
  const weekdayEntry = WEEKDAYS.find(([name]) => name === String(parsed.weekday || '').trim().toLowerCase());
  return finalizeAudienceCriteria({
    query: String(query || '').trim(),
    source: 'gemini',
    weekday: weekdayEntry?.[1] ?? null,
    recurring: parsed.recurring === true,
    days: Number(parsed.days) > 0 ? Math.trunc(Number(parsed.days)) : null,
    branch: matchAudienceOption(parsed.branch, branches),
    service: matchAudienceOption(parsed.service, services),
    membershipType: String(parsed.membershipType || '').trim().toLowerCase(),
    birthdayWindow: String(parsed.birthdayWindow || ''),
    customerType: String(parsed.customerType || ''),
    limit: Number(parsed.limit) > 0 ? Math.trunc(Number(parsed.limit)) : null,
    allOptedIn: parsed.allOptedIn === true,
  });
}

// Assistant mode: Gemini does the matching when it is configured, and the
// original keyword parser stays available as a fallback (and as an explicit
// "keyword" mode) so the assistant keeps working without an API key.
async function buildAssistantAudienceCriteria(query, bookingRows, mode) {
  const text = String(query || '').trim();
  if (!text || text.length > 300) {
    throw new Error('Describe the audience in 1-300 characters.');
  }
  if (mode === 'keyword' || !GEMINI_API_KEY) return parseAudienceQuery(text, bookingRows);
  try {
    return await buildGeminiAudienceCriteria(text, bookingRows);
  } catch (error) {
    if (error.audienceFatal) throw error;
    console.error('Gemini audience matching failed; falling back to keyword matching:', error.message || error);
    return parseAudienceQuery(text, bookingRows);
  }
}

function parseBookingDate(value) {
  const text = String(value || '').trim();
  const iso = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) {
    return new Date(Date.UTC(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]), 12));
  }
  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function isBirthdayInAudienceWindow(dateOfBirth, window, today) {
  const text = String(dateOfBirth || '').trim();
  const match = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  const monthDay = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if ((!match && !monthDay) || !AUDIENCE_BIRTHDAY_WINDOWS.includes(String(window))) return false;
  const year = Number(match?.[1] || monthDay?.[3]);
  const month = Number(match?.[2] || monthDay?.[1]);
  const day = Number(match?.[3] || monthDay?.[2]);
  const birthDate = new Date(Date.UTC(year, month - 1, day));
  if (birthDate.getUTCFullYear() !== year ||
      birthDate.getUTCMonth() !== month - 1 || birthDate.getUTCDate() !== day) return false;
  const currentDate = new Date(today);
  if (window === 'month') return month - 1 === currentDate.getUTCMonth();
  if (window === 'nextMonth') return month - 1 === (currentDate.getUTCMonth() + 1) % 12;
  const windowDays = Number(window);
  for (let offset = 0; offset < windowDays; offset++) {
    const candidate = new Date(today + offset * 86400000);
    if (candidate.getUTCMonth() === month - 1 && candidate.getUTCDate() === day) return true;
  }
  return false;
}

// Every email address the business still holds a customer/patient record for.
// A marketing contact that is not in this set no longer has any record in the
// system and must not appear in an audience or campaign.
function collectKnownCustomerEmails(bookingRows, memberRows) {
  const emails = new Set();
  for (const row of bookingRows) {
    const email = String(row[3] || '').trim().toLowerCase();
    if (email) emails.add(email);
  }
  for (const row of memberRows) {
    const email = normalizeLoyaltyEmail(row[0]);
    if (email) emails.add(email);
  }
  return emails;
}

// Keeps the marketing list in step with the live database: any contact whose
// customer/patient records have all been deleted is removed from the list, so
// they immediately drop out of every audience and future campaign.
// `contacts` must be header-stripped rows (sheet row number === index + 2).
async function pruneDeletedMarketingContacts(sheets, contacts, bookingRows, memberRows) {
  // A completely empty database almost always means a failed read rather than a
  // real deletion, so never prune the whole list on that basis.
  if (!bookingRows.length && !memberRows.length) return { contacts, removed: [] };
  const known = collectKnownCustomerEmails(bookingRows, memberRows);
  const stale = [];
  const surviving = [];
  contacts.forEach((row, index) => {
    const email = String(row[0] || '').trim().toLowerCase();
    if (email && !known.has(email)) stale.push({ rowNumber: index + 2, email });
    else surviving.push(row);
  });
  if (!stale.length) return { contacts, removed: [] };
  try {
    await deleteSheetRows(sheets, 'MarketingContacts', stale.map(({ rowNumber }) => rowNumber));
  } catch (error) {
    console.error('Marketing contact cleanup failed:', error.message || error);
    return { contacts, removed: [] };
  }
  return { contacts: surviving, removed: stale.map(({ email }) => email) };
}

// Standalone entry point used after a deletion (booking, patient history or
// loyalty member) so the marketing list is refreshed right away instead of
// waiting for the next audience lookup.
async function syncMarketingContactsWithDatabase(sheets, bigquery) {
  try {
    const [contacts, bookingResult, membersResult] = await Promise.all([
      getMarketingContactRows(sheets),
      bqFetchBookingRows(bigquery),
      bqLoyaltyValuesGet('LoyaltyMembers!A:J'),
    ]);
    const allRows = bookingResult.data.values || [];
    const bookingRows = allRows[0]?.[0] === 'Booking ID' ? allRows.slice(1) : allRows;
    const memberRows = (membersResult.data.values || []).slice(1);
    const { removed } = await pruneDeletedMarketingContacts(sheets, contacts, bookingRows, memberRows);
    return removed;
  } catch (error) {
    console.error('Marketing contact sync failed:', error.message || error);
    return [];
  }
}

// Normalizes the audience selection sent by the dashboard: either an assistant
// query ("assistant" = Gemini when configured, "keyword" = offline matching)
// or the explicit filters picked in manual mode.
function readAudienceRequest(body) {
  const mode = String(body?.mode || 'assistant').trim().toLowerCase();
  return {
    query: String(body?.query || ''),
    mode: ['assistant', 'keyword', 'manual'].includes(mode) ? mode : 'assistant',
    filters: body?.filters && typeof body.filters === 'object' ? body.filters : null,
    includeNonOptedIn: body?.includeNonOptedIn === true,
  };
}

async function resolveMarketingAudience(sheets, bigquery, request) {
  const { query = '', mode = 'assistant', filters = null, includeNonOptedIn = false } = typeof request === 'string'
    ? { query: request }
    : (request || {});
  const [rawContacts, bookingResult, membersResult] = await Promise.all([
    getMarketingContactRows(sheets),
    bqFetchBookingRows(bigquery),
    bqLoyaltyValuesGet('LoyaltyMembers!A:J'),
  ]);
  const allRows = bookingResult.data.values || [];
  const bookingRows = allRows[0]?.[0] === 'Booking ID' ? allRows.slice(1) : allRows;
  const memberRows = (membersResult.data.values || []).slice(1);
  // The audience is always built from the live database: contacts whose records
  // have been deleted are dropped from the list before anyone is selected.
  const { contacts, removed: removedContacts } = await pruneDeletedMarketingContacts(
    sheets, rawContacts, bookingRows, memberRows,
  );
  const criteria = mode === 'manual'
    ? buildManualAudienceCriteria(filters, bookingRows)
    : await buildAssistantAudienceCriteria(query, bookingRows, mode);
  if (includeNonOptedIn) {
    criteria.description = criteria.description
      .replace('Opted-in customers with ', 'Customers, including those not opted in, with ')
      .replace('all active opted-in subscribers', 'all eligible customers');
    if (criteria.source === 'manual') criteria.query = criteria.query.replace('all opted-in subscribers', 'all eligible customers');
  }
  const birthdayRows = criteria.birthdayWindow
    ? await bqMarketingBirthdayRowsGet(bigquery, sheets)
    : [];
  const membershipByEmail = new Map(memberRows.filter((row) => normalizeLoyaltyEmail(row[0])).map((row) => [
    normalizeLoyaltyEmail(row[0]),
    String(row[5] || 'regular').trim().toLowerCase(),
  ]));
  const now = new Date();
  const localDateParts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: CALENDAR_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now).map((part) => [part.type, part.value]));
  const today = Date.UTC(Number(localDateParts.year), Number(localDateParts.month) - 1, Number(localDateParts.day));
  const birthdayEmails = new Set(
    birthdayRows
      .filter((row) => isBirthdayInAudienceWindow(row.date_of_birth, criteria.birthdayWindow, today))
      .map((row) => String(row.email || '').trim().toLowerCase())
      .filter(Boolean),
  );
  const cutoff = criteria.days
    ? today - (criteria.days - 1) * 24 * 60 * 60 * 1000
    : null;
  const bookingsByEmail = new Map();
  const frequencyBookingsByEmail = new Map();
  const bookingCountByEmail = new Map();
  for (const row of bookingRows) {
    const email = String(row[3] || '').trim().toLowerCase();
    const date = parseBookingDate(row[7]);
    if (criteria.frequencyMin && email && date && !['cancelled', 'no show'].includes(String(row[24] || '').trim().toLowerCase())) {
      const dateString = date.toISOString().slice(0, 10);
      const bookingDay = Date.parse(`${dateString}T00:00:00Z`);
      if (dateString >= criteria.frequencyStart && dateString <= criteria.frequencyEnd &&
          (bookingDay < today || (bookingDay === today && isAppointmentCompleteByTime(row[7], row[8], row[12])))) {
        const history = frequencyBookingsByEmail.get(email) || [];
        history.push({ id: String(row[0] || ''), month: dateString.slice(0, 7), branch: String(row[4] || '').trim(), service: String(row[5] || '').trim() });
        frequencyBookingsByEmail.set(email, history);
      }
    }
    if (!email || !date || date.getTime() > today) continue;
    const booking = {
      timestamp: date.getTime(),
      weekday: date.getUTCDay(),
      branch: String(row[4] || '').trim(),
      service: String(row[5] || '').trim(),
    };
    const history = bookingsByEmail.get(email) || [];
    history.push(booking);
    bookingsByEmail.set(email, history);
    if (!['Cancelled', 'No Show'].includes(String(row[24] || '').trim())) {
      bookingCountByEmail.set(email, (bookingCountByEmail.get(email) || 0) + 1);
    }
  }
  const unsubscribedEmails = new Set(contacts.filter((row) =>
    String(row[2] || '').trim().toLowerCase() === 'unsubscribed')
    .map((row) => String(row[0] || '').trim().toLowerCase()));
  const activeContacts = contacts.filter((row) =>
    String(row[2] || '').trim().toLowerCase() === 'subscribed' &&
    !unsubscribedEmails.has(String(row[0] || '').trim().toLowerCase()) &&
    /^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(String(row[0] || '').trim()) &&
    /^[a-f0-9]{64}$/.test(String(row[5] || '')));
  const candidates = [...activeContacts];
  if (includeNonOptedIn) {
    const contactEmails = new Set(contacts.map((row) => String(row[0] || '').trim().toLowerCase()));
    candidates.push(...contacts.filter((row) =>
      String(row[2] || '').trim().toLowerCase() === 'not_opted_in' &&
      !unsubscribedEmails.has(String(row[0] || '').trim().toLowerCase()) &&
      /^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(String(row[0] || '').trim()) &&
      /^[a-f0-9]{64}$/.test(String(row[5] || ''))));
    for (const [email, name] of [
      ...bookingRows.map((row) => [String(row[3] || '').trim().toLowerCase(), String(row[1] || '').trim()]),
      ...memberRows.map((row) => [normalizeLoyaltyEmail(row[0]), String(row[1] || '').trim()]),
    ]) {
      if (!/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(email) || contactEmails.has(email)) continue;
      contactEmails.add(email);
      candidates.push([email, name, 'not_opted_in', '', '', '']);
    }
  }
  let recipients = candidates
    .map((row) => {
      const email = String(row[0] || '').trim().toLowerCase();
      if (criteria.membershipType === 'loyalty' ? !membershipByEmail.has(email) :
          criteria.membershipType && membershipByEmail.get(email) !== criteria.membershipType) return null;
      if (criteria.birthdayWindow && !birthdayEmails.has(email)) return null;
      const bookingCount = bookingCountByEmail.get(email) || 0;
      if (criteria.customerType === 'new' && bookingCount !== 1) return null;
      if (criteria.customerType === 'returning' && bookingCount < 2) return null;
      const history = bookingsByEmail.get(email) || [];
      const matchedHistory = history.filter((booking) =>
        (!criteria.branch || booking.branch.toLowerCase() === criteria.branch.toLowerCase()) &&
        (!criteria.service || booking.service.toLowerCase() === criteria.service.toLowerCase()));
      if (criteria.frequencyMin) {
        const monthCounts = new Map();
        const seen = new Set();
        for (const booking of frequencyBookingsByEmail.get(email) || []) {
          if ((criteria.branch && booking.branch.toLowerCase() !== criteria.branch.toLowerCase()) ||
              (criteria.service && booking.service.toLowerCase() !== criteria.service.toLowerCase()) ||
              (booking.id && seen.has(booking.id))) continue;
          if (booking.id) seen.add(booking.id);
          monthCounts.set(booking.month, (monthCounts.get(booking.month) || 0) + 1);
        }
        const startMonth = Number(criteria.frequencyStart.slice(0, 4)) * 12 + Number(criteria.frequencyStart.slice(5, 7));
        const endMonth = Number(criteria.frequencyEnd.slice(0, 4)) * 12 + Number(criteria.frequencyEnd.slice(5, 7));
        const counts = [...monthCounts.values()];
        const matches = criteria.frequencyMode === 'average'
          ? counts.reduce((sum, count) => sum + count, 0) >= criteria.frequencyMin * (endMonth - startMonth + 1)
          : counts.some((count) => count >= criteria.frequencyMin);
        if (!matches) return null;
      }
      if (criteria.weekday !== null) {
        const visits = matchedHistory.filter((booking) => booking.weekday === criteria.weekday);
        if (visits.length < (criteria.recurring ? 2 : 1)) return null;
      }
      if (cutoff !== null && !matchedHistory.some((booking) => booking.timestamp >= cutoff)) return null;
      if ((criteria.branch || criteria.service) && !matchedHistory.length && !criteria.frequencyMin) return null;
      return {
        email,
        name: String(row[1] || '').trim(),
        optedIn: String(row[2] || '').trim().toLowerCase() === 'subscribed',
        token: String(row[5] || ''),
        lastVisit: matchedHistory.reduce((latest, booking) => Math.max(latest, booking.timestamp), 0),
        consentAt: String(row[3] || ''),
      };
    })
    .filter(Boolean);
  const uniqueRecipients = new Map();
  for (const recipient of recipients) {
    if (!uniqueRecipients.has(recipient.email)) uniqueRecipients.set(recipient.email, recipient);
  }
  recipients = [...uniqueRecipients.values()];
  recipients.sort((a, b) => b.lastVisit - a.lastVisit || b.consentAt.localeCompare(a.consentAt));
  if (criteria.limit) recipients = recipients.slice(0, criteria.limit);
  return {
    criteria,
    recipients,
    subscriberCount: new Set(activeContacts.map((row) => String(row[0] || '').trim().toLowerCase())).size,
    loyaltyMemberCount: membershipByEmail.size,
    loyaltySubscriberCount: new Set(activeContacts.map((row) => String(row[0] || '').trim().toLowerCase()).filter((email) => membershipByEmail.has(email))).size,
    removedContacts,
  };
}

function getCampaignUnsubscribeUrl(req, token) {
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  if (!host || /[\r\n/]/.test(host)) throw new Error('Unable to determine the public app address for unsubscribe links');
  const protocol = req.headers['x-forwarded-proto'] === 'http' ? 'http' : 'https';
  return `${protocol}://${host}/api/booking?view=unsubscribe&token=${encodeURIComponent(token)}`;
}

function getCampaignSendBlockReason(businessProfile) {
  if (
    GOOGLE_GMAIL_SENDER_EMAIL.trim().toLowerCase() !== MARKETING_SENDER_EMAIL ||
    !GOOGLE_OAUTH_CLIENT_ID ||
    !GOOGLE_OAUTH_CLIENT_SECRET ||
    !GOOGLE_OAUTH_REFRESH_TOKEN
  ) {
    return `Configure Gmail OAuth for ${MARKETING_SENDER_EMAIL} in Vercel before sending campaigns.`;
  }
  if (
    !businessProfile.address ||
    businessProfile.address.trim().length < 10 ||
    businessProfile.address.trim().toLowerCase() === 'ontario, canada' ||
    !/\d/.test(businessProfile.address)
  ) {
    return 'Add the full street mailing address, including street number, in Business profile before sending campaigns.';
  }
  if (!businessProfile.phone && !businessProfile.email) {
    return 'Add a business email or phone number in Business profile before sending campaigns.';
  }
  return '';
}

async function generateCampaignCopy(goal, audienceDescription, audienceCount) {
  if (!GEMINI_API_KEY) {
    throw new Error('Campaign writing assistant is not configured. Add GEMINI_API_KEY to Vercel Environment Variables and redeploy.');
  }
  const cleanGoal = String(goal || '').trim();
  if (!cleanGoal || cleanGoal.length > 500) {
    throw new Error('Describe the campaign goal in 1-500 characters.');
  }
  const response = await fetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': GEMINI_API_KEY,
    },
    body: JSON.stringify({
      model: 'gemini-3.8-flash',
      store: false,
      system_instruction: 'You write warm, concise, professional promotional emails for a Thai massage and wellness clinic in Ontario, Canada. Return a JSON object with string keys subject, preview, and message. Subject must be at most 100 characters, preview at most 140 characters, and message at most 2500 characters. Use plain text in message, no HTML. Never invent prices, discounts, offers, availability, medical outcomes, or facts. Do not give medical advice or imply a guaranteed health benefit. Do not include customer names, email addresses, or other personal data. Make the email relevant to the aggregate audience description while avoiding language that reveals sensitive health information. Mention the booking website only when a website is supplied in the business context.',
      input: JSON.stringify({
        campaignGoal: cleanGoal,
        audience: String(audienceDescription || '').slice(0, 300),
        recipientCount: Number(audienceCount) || 0,
      }),
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: {
          type: 'object',
          properties: {
            subject: { type: 'string' },
            preview: { type: 'string' },
            message: { type: 'string' },
          },
          required: ['subject', 'preview', 'message'],
        },
      },
    }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const providerMessage = data.error?.message || `Gemini returned status ${response.status}`;
    console.error('Campaign copy generation failed:', providerMessage);
    const hint = response.status === 429
      ? 'The Gemini quota or rate limit has been reached. Wait a minute, or check the quota and billing for this API key in Google AI Studio.'
      : [400, 401, 403].includes(response.status)
        ? 'Check that GEMINI_API_KEY in Vercel is a valid Gemini API key with the Generative Language API enabled.'
        : 'Gemini is temporarily unavailable. Please try again shortly.';
    throw new Error(`The campaign writing assistant could not generate copy (Gemini ${response.status}: ${String(providerMessage).slice(0, 200)}). ${hint}`);
  }
  const text = data.steps
    ?.filter((step) => step.type === 'model_output')
    .flatMap((step) => step.content || [])
    .filter((part) => part.type === 'text')
    .map((part) => part.text || '')
    .join('')
    .trim();
  if (!text) {
    throw new Error('Gemini returned an empty campaign draft. Please try again.');
  }
  let draft;
  try {
    draft = JSON.parse(text);
  } catch {
    throw new Error('The campaign writing assistant returned an invalid draft. Please try again.');
  }
  const subject = String(draft.subject || '').trim();
  const preview = String(draft.preview || '').trim();
  const message = String(draft.message || '').trim();
  if (
    !subject || subject.length > 180 || /[\r\n]/.test(subject) ||
    preview.length > 200 ||
    !message || message.length > 5000
  ) {
    throw new Error('The generated campaign draft did not meet the required format. Please try again.');
  }
  return { subject, preview, message };
}

async function sendMarketingEmail(gmail, campaign, recipient, businessProfile, unsubscribeUrl) {
  const sender = GOOGLE_GMAIL_SENDER_EMAIL;
  if (sender.trim().toLowerCase() !== MARKETING_SENDER_EMAIL) {
    throw new Error(`Campaign sender must be configured as ${MARKETING_SENDER_EMAIL}`);
  }
  const subject = String(campaign.subject || '').trim();
  const preview = String(campaign.preview || '').trim();
  const template = String(campaign.message || '').trim();
  const message = template
    .replace(/{{\s*first_name\s*}}/gi, () => String(recipient.name || '').trim().split(/\s+/)[0] || 'customer')
    .replace(/{{\s*name\s*}}/gi, recipient.name || 'there');
  if (!subject || subject.length > 180 || /[\r\n]/.test(subject)) throw new Error('Enter a subject line of 1-180 characters');
  if (preview.length > 200) throw new Error('Preview text must be 200 characters or fewer');
  if (!template || template.length > 5000) throw new Error('Enter a campaign message of 1-5000 characters');
  const safeSubject = `=?UTF-8?B?${Buffer.from(subject).toString('base64')}?=`;
  const safeName = String(businessProfile.businessName || 'MY THAI THAI').replace(/[\r\n"]/g, '');
  const text = [
    message,
    '',
    businessProfile.businessName,
    businessProfile.address,
    businessProfile.phone,
    businessProfile.email,
    '',
    `Unsubscribe: ${unsubscribeUrl}`,
  ].filter(Boolean).join('\n');
  const htmlMessage = escapeHtml(message).replace(/\r?\n/g, '<br>');
  const html = `<!doctype html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(subject)}</title></head><body style="margin:0;background:#f3f5f4;padding:24px 12px;font-family:Arial,Helvetica,sans-serif;color:#18251f"><span style="display:none!important;visibility:hidden;opacity:0;height:0;width:0;overflow:hidden">${escapeHtml(preview)}</span><table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td align="center"><table role="presentation" width="600" cellspacing="0" cellpadding="0" style="max-width:600px;width:100%;background:#fff;border:1px solid #e2e9e5;border-radius:14px"><tr><td style="padding:26px 30px;background:#073d32;color:#fff"><p style="margin:0;font-size:12px;letter-spacing:2px">${escapeHtml(safeName).toUpperCase()}</p></td></tr><tr><td style="padding:28px 30px;font-size:15px;line-height:1.7">${htmlMessage}<hr style="border:0;border-top:1px solid #e5ebe7;margin:28px 0 18px"><p style="margin:0;color:#64716b;font-size:12px">${escapeHtml(businessProfile.businessName)} · ${escapeHtml(businessProfile.address)}<br>${escapeHtml(businessProfile.phone)} · ${escapeHtml(businessProfile.email)}</p><p style="margin:12px 0 0;font-size:12px"><a href="${escapeHtml(unsubscribeUrl)}" style="color:#087765">Unsubscribe from marketing emails</a></p></td></tr></table></td></tr></table></body></html>`;
  const boundary = `campaign_${crypto.randomBytes(12).toString('hex')}`;
  const encode = (value) => Buffer.from(value).toString('base64').match(/.{1,76}/g).join('\r\n');
  const rawMessage = [
    `From: "${safeName}" <${sender}>`,
    `To: ${recipient.email}`,
    `Subject: ${safeSubject}`,
    'MIME-Version: 1.0',
    `List-Unsubscribe: <${unsubscribeUrl}>`,
    'List-Unsubscribe-Post: List-Unsubscribe=One-Click',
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
  await gmail.users.messages.send({
    userId: 'me',
    requestBody: { raw: Buffer.from(rawMessage).toString('base64url') },
  });
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function sendFormattedLoyaltyEmail(gmail, { email, ccEmail, name, subject, businessName, heading, intro, details, note, actionUrl = '', actionLabel = '' }) {
  const recipient = normalizeLoyaltyEmail(email);
  if (!/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(recipient)) {
    throw new Error('A valid loyalty member email is required for notifications.');
  }
  const ccRecipient = normalizeLoyaltyEmail(ccEmail);
  if (ccRecipient && !/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(ccRecipient)) {
    throw new Error('A valid company contact email is required for notifications.');
  }
  const safeBusinessName = String(businessName || 'MY THAI THAI').replace(/[\r\n"]/g, '');
  const greeting = name ? `Hello ${name},` : 'Hello,';
  const text = [greeting, '', intro, ...details.map(({ label, value }) => `${label}: ${value}`), ...(actionUrl ? ['', `${actionLabel || 'Open your membership'}: ${actionUrl}`] : []), '', note, '', safeBusinessName].join('\n');
  const detailRows = details.map(({ label, value }) =>
    `<tr><td style="padding:10px 0;border-bottom:1px solid #e8eeeb;color:#64716b">${escapeHtml(label)}</td><td align="right" style="padding:10px 0;border-bottom:1px solid #e8eeeb;color:#18251f;font-weight:600">${escapeHtml(value)}</td></tr>`,
  ).join('');
  const action = actionUrl
    ? `<p style="margin:22px 0 0"><a href="${escapeHtml(actionUrl)}" style="display:inline-block;padding:12px 18px;border-radius:8px;background:#073d32;color:#fff;text-decoration:none;font-weight:700">${escapeHtml(actionLabel || 'Open your membership')}</a></p>`
    : '';
  const html = `<!doctype html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>${escapeHtml(heading)}</title></head><body style="margin:0;background:#f3f5f4;padding:28px 12px;font-family:Arial,Helvetica,sans-serif;color:#18251f"><div style="display:none;max-height:0;overflow:hidden">${escapeHtml(intro)}</div><table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td align="center"><table role="presentation" width="600" cellspacing="0" cellpadding="0" style="max-width:600px;width:100%;background:#fff;border:1px solid #e2e9e5;border-radius:14px;overflow:hidden"><tr><td style="padding:26px 32px;background:#073d32;color:#fff"><p style="margin:0 0 8px;font-size:12px;letter-spacing:2px">${escapeHtml(safeBusinessName).toUpperCase()}</p><h1 style="margin:0;font-size:24px">${escapeHtml(heading)}</h1></td></tr><tr><td style="padding:28px 32px"><p style="margin:0 0 14px">${escapeHtml(greeting)}</p><p style="margin:0 0 20px;line-height:1.6">${escapeHtml(intro)}</p><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse">${detailRows}</table>${action}<p style="margin:22px 0 0;padding:14px;background:#f3f7f5;border-radius:8px;color:#5f6d66;font-size:13px;line-height:1.5">${escapeHtml(note)}</p></td></tr><tr><td style="padding:16px 32px;background:#f8faf9;color:#718078;font-size:12px">${escapeHtml(safeBusinessName)}</td></tr></table></td></tr></table></body></html>`;
  const boundary = `loyalty_${crypto.randomBytes(12).toString('hex')}`;
  const encode = (value) => Buffer.from(value).toString('base64').match(/.{1,76}/g).join('\r\n');
  const raw = [
    `From: "${safeBusinessName}" <${GOOGLE_GMAIL_SENDER_EMAIL}>`,
    `To: ${recipient}`,
    ...(ccRecipient && ccRecipient !== recipient ? [`Cc: ${ccRecipient}`] : []),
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
  await gmail.users.messages.send({ userId: 'me', requestBody: { raw: Buffer.from(raw).toString('base64url') } });
}

async function sendMembershipEmail(gmail, member, settings, businessProfile, event, companyContactEmail = '') {
  const recipient = normalizeLoyaltyEmail(member.email);
  if (!/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(recipient)) {
    throw new Error('A valid member email is required for membership notifications.');
  }
  const type = String(member.membershipType || 'regular').toLowerCase();
  const plan = settings.membershipPlans[type];
  const title = type === 'gold' ? 'Gold membership' : type === 'platinum' ? 'Platinum company top-up' : type === 'silver' ? 'Silver corporate membership' : 'Points rewards membership';
  const planFee = plan?.monthlyFee || 0;
  const discountPercent = plan?.discountPercent || 0;
  const businessName = businessProfile.businessName || 'MY THAI THAI';
  const goldDatesRecorded = isValidMembershipDate(member.paidFrom || '') && isValidMembershipDate(member.paidThrough || '') && member.paidFrom <= member.paidThrough;
  const details = event === 'topup'
    ? `Your Platinum top-up payment has been recorded. Your prepaid-hour balance is now ${Number(member.hoursBalance || 0).toFixed(2)} hours.`
    : event === 'payment'
    ? `Your ${title} payment has been recorded from ${member.paidFrom || 'the selected start date'} through ${member.paidThrough}. You are eligible for ${discountPercent}% off eligible services while your membership is active.`
    : type === 'regular'
      ? `You are enrolled in the points rewards program. Earn ${settings.pointsPerSession} points per completed, fully paid 60-minute session, prorated by session length. Redeem ${settings.redemptionPoints} points for ${settings.redemptionDiscountPercent}% off a paid booking.`
      : type === 'platinum'
        ? `Your Platinum company membership has been recorded for ${member.organization || 'your company'}${member.companyId ? ` (company ID ${member.companyId})` : ''}. Each confirmed $${settings.membershipPlans.platinum.topUpPrice} top-up adds ${settings.membershipPlans.platinum.includedHours} prepaid hours. Active benefits include ${settings.membershipPlans.platinum.discountPercent}% off services and $${settings.membershipPlans.platinum.hotStoneDiscount} off each Hot Stone add-on. The owner must confirm each top-up payment before hours are added.`
        : type === 'gold'
          ? goldDatesRecorded
            ? `Your Gold membership is recorded from ${member.paidFrom} through ${member.paidThrough}. The plan is $${planFee.toFixed(2)} for ${plan.durationMonths} months and includes unlimited sessions at ${discountPercent}% off each while active, plus Standard rewards.`
            : `Your Gold program request has been recorded. There is no charge now. The standard plan is $${planFee.toFixed(2)} for ${plan.durationMonths} months and includes unlimited sessions at ${discountPercent}% off each while active, plus Standard rewards. Your Gold dates and activation will be managed by the clinic.`
          : `Your ${title} has been recorded. The monthly fee is $${planFee.toFixed(2)} and the benefit is ${discountPercent}% off services for up to ${settings.membershipPlans.silver.maxEmployees} employees at ${member.organization || 'your organization'}. Eligibility is active through ${member.paidThrough || 'only after an owner records payment'}.`;
  const isTopUp = event === 'topup';
  const isPayment = event === 'payment';
  const intro = event === 'welcome' && type === 'platinum'
    ? `Your Platinum company request is recorded for ${member.organization || 'your company'}${member.companyId ? ` (employee/company ID ${member.companyId})` : ''}. The clinic will verify the company and confirm payment before activating hours and booking benefits.`
    : event === 'welcome' && type === 'gold'
      ? goldDatesRecorded
        ? `Your Gold membership is recorded from ${member.paidFrom} through ${member.paidThrough}. Benefits apply during those dates.`
        : `Your Gold program request is recorded. The clinic will confirm the start and end dates and payment before activating your Gold benefits.`
    : details;
  const emailDetails = isTopUp
    ? [
      { label: 'Top-up payment', value: `$${settings.membershipPlans.platinum.topUpPrice.toFixed(2)}` },
      { label: 'Hours added', value: `${settings.membershipPlans.platinum.includedHours} hours` },
      { label: 'Prepaid-hour balance', value: `${Number(member.hoursBalance || 0).toFixed(2)} hours` },
    ]
    : type === 'platinum'
      ? [
        { label: 'Company', value: member.organization || 'Pending verification' },
        ...(member.companyId ? [{ label: 'Employee/company ID', value: member.companyId }] : []),
        { label: 'Prepaid-hour balance', value: `${Number(member.hoursBalance || 0).toFixed(2)} hours` },
        { label: 'Top-up', value: `$${settings.membershipPlans.platinum.topUpPrice.toFixed(2)} adds ${settings.membershipPlans.platinum.includedHours} hours` },
        { label: 'Benefits after verification/payment', value: `${settings.membershipPlans.platinum.discountPercent}% off services and $${settings.membershipPlans.platinum.hotStoneDiscount.toFixed(2)} off Hot Stone add-ons` },
      ]
      : [{ label: title, value: details }];
  if (type === 'gold' && member.goldCardId) {
    emailDetails.push({ label: 'Gold card ID', value: member.goldCardId });
  }
  await sendFormattedLoyaltyEmail(gmail, {
    email: member.email,
    ccEmail: ['welcome', 'topup'].includes(event) && type === 'platinum' ? companyContactEmail : '',
    name: member.name,
    subject: isTopUp ? `${businessName} Platinum balance updated` : isPayment ? `${businessName} membership payment recorded` : `${businessName} rewards membership details`,
    businessName,
    heading: isTopUp ? 'Platinum balance updated' : isPayment ? 'Membership payment recorded' : 'Rewards membership details',
    intro,
    details: emailDetails,
    note: 'Membership and top-up payments are recorded by the business and are not automatically charged. Contact the clinic if any details need correction.',
    actionUrl: type === 'gold' ? member.goldCardUrl || '' : '',
    actionLabel: type === 'gold' ? 'Open your digital Gold card' : '',
  });
}

async function sendCompanyPortalInviteEmail(gmail, { contactEmail, organization, businessProfile, portalUrl }) {
  const recipient = normalizeLoyaltyEmail(contactEmail);
  if (!/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(recipient)) {
    throw new Error('A valid company contact email is required for the company portal invite.');
  }
  const businessName = businessProfile.businessName || 'MY THAI THAI';
  await sendFormattedLoyaltyEmail(gmail, {
    email: recipient,
    name: organization || 'there',
    subject: `${businessName} Platinum company portal for ${organization}`,
    businessName,
    heading: 'Your company portal is ready',
    intro: `As the primary contact for ${organization}, you can use your company portal to view prepaid-hour balances, see which employees are using their Platinum benefit, and sign up new employees.`,
    details: [{ label: 'Company portal link', value: portalUrl }],
    note: 'Keep this link private — anyone with it can view and manage your company\'s Platinum membership. Contact the clinic if you need a new link.',
  });
}

async function sendCompanyUsageNotificationEmail(gmail, { contactEmail, organization, employeeName, employeeEmail, serviceName, hoursUsed, hoursRemaining, businessProfile, portalUrl }) {
  const recipient = normalizeLoyaltyEmail(contactEmail);
  if (!/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(recipient)) {
    throw new Error('A valid company contact email is required for the usage notification.');
  }
  const businessName = businessProfile.businessName || 'MY THAI THAI';
  await sendFormattedLoyaltyEmail(gmail, {
    email: recipient,
    name: organization || 'there',
    subject: `${businessName} Platinum usage: ${employeeName || employeeEmail}`,
    businessName,
    heading: 'Platinum hours used',
    intro: `${employeeName || employeeEmail} just used prepaid Platinum hours at ${businessName} under ${organization}.`,
    details: [
      { label: 'Employee', value: `${employeeName || 'Employee'} (${employeeEmail})` },
      { label: 'Service', value: serviceName || 'Massage service' },
      { label: 'Hours used', value: `${hoursUsed.toFixed(2)} hours` },
      { label: 'Employee remaining balance', value: `${hoursRemaining.toFixed(2)} hours` },
      ...(portalUrl ? [{ label: 'Company portal link', value: portalUrl }] : []),
    ],
    note: 'You are receiving this because you are the primary contact on file for this company\'s Platinum membership.',
  });
}

function formatReceiptCheckIn(receipt) {
  if (!receipt.checkedInAt) return '';
  const time = new Date(receipt.checkedInAt);
  const when = Number.isNaN(time.getTime()) ? receipt.checkedInAt : new Intl.DateTimeFormat('en-CA', {
    timeZone: CALENDAR_TIME_ZONE, dateStyle: 'medium', timeStyle: 'short',
  }).format(time);
  return receipt.checkedInBy ? `${when} by ${receipt.checkedInBy}` : when;
}

async function sendReceiptEmail(gmail, booking, receipt, businessProfile) {
  const recipient = String(booking.email || '').trim();
  if (!/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(recipient)) {
    throw new Error('A valid patient email is required to email this receipt');
  }
  const subject = `Receipt ${receipt.number} - ${businessProfile.businessName}`;
  const text = [
    `Receipt ${receipt.number}`,
    businessProfile.businessName,
    '',
    `Client: ${booking.customerName}`,
    `Service: ${booking.serviceName}`,
    `Service date: ${booking.date}`,
    `Payment method: ${booking.paymentOption}`,
    ...(receipt.checkedInAt ? [`Checked in: ${formatReceiptCheckIn(receipt)}`] : []),
    `Subtotal: $${receipt.subtotal.toFixed(2)}`,
    ...(receipt.membershipDiscountAmount > 0
      ? [`${receipt.membershipDiscountLabel} (${receipt.membershipDiscountPercent}%): -$${receipt.membershipDiscountAmount.toFixed(2)}`]
      : []),
    ...(receipt.loyaltyDiscount > 0 ? [`Loyalty discount: -$${receipt.loyaltyDiscount.toFixed(2)}`, `Points redeemed: ${receipt.pointsRedeemed.toLocaleString()}`] : []),
    ...(receipt.manualDiscount > 0 ? [`Manual discount: -$${receipt.manualDiscount.toFixed(2)}`] : []),
    `${receipt.taxLabel}: $${receipt.tax.toFixed(2)}`,
    `Total paid: $${receipt.total.toFixed(2)}`,
    ...(receipt.overpaymentAmount > 0 ? [`Recorded payment: $${receipt.recordedPaidAmount.toFixed(2)}`, `Excess recorded payment: $${receipt.overpaymentAmount.toFixed(2)}. Reconcile with the clinic; no automatic refund has been issued.`] : []),
    ...(receipt.packageUsage ? [receipt.packageUsage.description, `Allocated prepaid session value: $${receipt.packageUsage.allocatedTotal.toFixed(2)}; new payment collected: $0.00.`] : []),
    ...(receipt.loyaltyMember ? [`Loyalty points balance: ${receipt.pointsBalance.toLocaleString()} points`] : []),
    '',
    'Thank you for choosing us.',
  ].join('\n');
  const loyaltyRows = (receipt.loyaltyDiscount > 0
    ? `<tr><td style="padding:8px 0;color:#64716b">Loyalty discount · ${receipt.pointsRedeemed.toLocaleString()} points</td><td align="right" style="padding:8px 0">-$${receipt.loyaltyDiscount.toFixed(2)}</td></tr>`
    : '') + (receipt.manualDiscount > 0
      ? `<tr><td style="padding:8px 0;color:#64716b">Manual discount</td><td align="right" style="padding:8px 0">-$${receipt.manualDiscount.toFixed(2)}</td></tr>`
      : '');
  const membershipDiscountRow = receipt.membershipDiscountAmount > 0
    ? `<tr><td style="padding:8px 0;color:#64716b">${escapeHtml(receipt.membershipDiscountLabel)} (${receipt.membershipDiscountPercent}%)</td><td align="right" style="padding:8px 0">-$${receipt.membershipDiscountAmount.toFixed(2)}</td></tr>`
    : '';
  const packageBalance = receipt.packageUsage
    ? `<p style="margin:18px 0 0;padding:12px;background:#eff6f3;border-radius:8px;font-size:13px"><strong>Package usage:</strong> ${escapeHtml(receipt.packageUsage.description)}<br>Allocated prepaid session value: $${receipt.packageUsage.allocatedTotal.toFixed(2)}. New payment collected: $0.00.</p>`
    : '';
  const loyaltyBalance = (receipt.loyaltyMember
    ? `<p style="margin:18px 0 0;padding:12px;background:#eff6f3;border-radius:8px;font-size:13px"><strong>Loyalty balance:</strong> ${receipt.pointsBalance.toLocaleString()} points</p>`
    : '') + packageBalance + (receipt.overpaymentAmount > 0
      ? `<p style="margin:18px 0 0;padding:12px;background:#fff7ed;border-radius:8px;font-size:13px">Recorded payment: $${receipt.recordedPaidAmount.toFixed(2)}. Excess recorded payment: $${receipt.overpaymentAmount.toFixed(2)}. Reconcile with the clinic; no automatic refund has been issued.</p>`
      : '');
  if (businessProfile.photoUrl) {
    validateBusinessProfile({ businessName: businessProfile.businessName, photoUrl: businessProfile.photoUrl });
  }
  const initials = String(businessProfile.businessName).split(/\s+/).filter(Boolean).slice(0, 2).map((word) => word[0]).join('').toUpperCase() || 'MT';
  const businessIcon = businessProfile.photoUrl
    ? `<img src="${escapeHtml(businessProfile.photoUrl)}" alt="${escapeHtml(businessProfile.businessName)} logo" width="64" height="64" style="display:block;width:64px;height:64px;object-fit:contain;border:0;border-radius:12px;background:#fff">`
    : `<table role="presentation" width="64" height="64" cellspacing="0" cellpadding="0" style="width:64px;height:64px;background:#fff;border-radius:12px"><tr><td align="center" valign="middle" style="color:#073d32;font-size:22px;font-weight:bold">${escapeHtml(initials)}</td></tr></table>`;
  const receiptHeader = `<table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td width="80" valign="middle" style="width:80px;padding-right:16px">${businessIcon}</td><td valign="middle"><p style="margin:0 0 8px;font-size:12px;letter-spacing:2px">${escapeHtml(businessProfile.businessName).toUpperCase()}</p><h1 style="margin:0;font-size:25px">Payment receipt</h1></td></tr></table>`;
  const html = `<!doctype html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>Receipt ${escapeHtml(receipt.number)}</title></head><body style="margin:0;background:#f3f5f4;padding:28px 12px;font-family:Arial,Helvetica,sans-serif;color:#18251f"><table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td align="center"><table role="presentation" width="600" cellspacing="0" cellpadding="0" style="max-width:600px;width:100%;background:#fff;border:1px solid #e2e9e5;border-radius:14px;overflow:hidden"><tr><td style="padding:28px 32px;background:#073d32;color:#fff">${receiptHeader}</td></tr><tr><td style="padding:26px 32px"><p style="margin:0 0 6px;font-weight:bold">${escapeHtml(businessProfile.legalName || businessProfile.businessName)}</p><p style="margin:0 0 4px;color:#66736d">${escapeHtml(businessProfile.address)}</p><p style="margin:0 0 4px;color:#66736d">${escapeHtml(businessProfile.phone)} · ${escapeHtml(businessProfile.email)}</p>${businessProfile.taxRegistrationNumber ? `<p style="margin:0 0 20px;color:#66736d">GST/HST No.: ${escapeHtml(businessProfile.taxRegistrationNumber)}</p>` : '<div style="height:20px"></div>'}<p style="margin:0 0 6px"><strong>Receipt No.</strong> ${escapeHtml(receipt.number)}</p><p style="margin:0 0 22px;color:#66736d">Issued ${escapeHtml(receipt.issuedAt.slice(0, 10))}</p><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse"><tr><td style="padding:10px 0;border-bottom:1px solid #e6ebe8;color:#64716b">Client</td><td align="right" style="padding:10px 0;border-bottom:1px solid #e6ebe8;font-weight:bold">${escapeHtml(booking.customerName)}</td></tr><tr><td style="padding:10px 0;border-bottom:1px solid #e6ebe8;color:#64716b">Email</td><td align="right" style="padding:10px 0;border-bottom:1px solid #e6ebe8">${escapeHtml(booking.email)}</td></tr><tr><td style="padding:10px 0;border-bottom:1px solid #e6ebe8;color:#64716b">Service</td><td align="right" style="padding:10px 0;border-bottom:1px solid #e6ebe8">${escapeHtml(booking.serviceName)}</td></tr><tr><td style="padding:10px 0;border-bottom:1px solid #e6ebe8;color:#64716b">Service date</td><td align="right" style="padding:10px 0;border-bottom:1px solid #e6ebe8">${escapeHtml(booking.date)}</td></tr><tr><td style="padding:10px 0;color:#64716b">Payment method</td><td align="right" style="padding:10px 0">${escapeHtml(booking.paymentOption)}</td></tr>${receipt.checkedInAt ? `<tr><td style="padding:10px 0;border-top:1px solid #e6ebe8;color:#64716b">Checked in</td><td align="right" style="padding:10px 0;border-top:1px solid #e6ebe8">${escapeHtml(formatReceiptCheckIn(receipt))}</td></tr>` : ''}</table><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin-top:24px;border-top:2px solid #087765"><tr><td style="padding:10px 0;color:#64716b">Subtotal</td><td align="right" style="padding:10px 0">$${receipt.subtotal.toFixed(2)}</td></tr>${membershipDiscountRow}${loyaltyRows}<tr><td style="padding:8px 0;color:#64716b">${escapeHtml(receipt.taxLabel)}</td><td align="right" style="padding:8px 0">$${receipt.tax.toFixed(2)}</td></tr><tr><td style="padding:14px 0;border-top:1px solid #d8e2dc;font-size:18px;font-weight:bold">Total paid</td><td align="right" style="padding:14px 0;border-top:1px solid #d8e2dc;font-size:18px;font-weight:bold">$${receipt.total.toFixed(2)}</td></tr></table>${loyaltyBalance}<p style="margin:24px 0 0;text-align:center;color:#64716b">Thank you for choosing ${escapeHtml(businessProfile.businessName)}.</p></td></tr></table></td></tr></table></body></html>`;
  const boundary = `receipt_${crypto.randomBytes(12).toString('hex')}`;
  const encode = (value) => Buffer.from(value).toString('base64').match(/.{1,76}/g).join('\r\n');
  const message = [
    `From: ${GOOGLE_GMAIL_SENDER_EMAIL}`,
    `To: ${recipient}`,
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
  await gmail.users.messages.send({ userId: 'me', requestBody: { raw: Buffer.from(message).toString('base64url') } });
}

async function sendLoyaltyRedemptionEmail(gmail, member, redemption, businessProfile) {
  await sendFormattedLoyaltyEmail(gmail, {
    email: member.email,
    name: member.name,
    subject: `${businessProfile.businessName} rewards redemption confirmation`,
    businessName: businessProfile.businessName,
    heading: 'Rewards redemption confirmed',
    intro: `You redeemed ${redemption.points.toLocaleString()} points for $${redemption.rewardValue.toFixed(2)} off your purchase.`,
    details: [
      { label: 'Booking', value: redemption.bookingId },
      { label: 'Points remaining', value: redemption.pointsBalance.toLocaleString() },
      { label: 'Receipt number', value: 'Pending receipt issuance' },
    ],
    note: 'The discount is linked to this booking and will appear on the receipt when the clinic issues it.',
  });
}

function validateBusinessProfile(input) {
  const profile = Object.fromEntries(BUSINESS_PROFILE_FIELDS.map((field) => [
    field,
    String(input?.[field] || '').trim(),
  ]));
  if (!profile.businessName || profile.businessName.length > 100) {
    throw new Error('Business name is required and must be 100 characters or fewer');
  }
  for (const field of BUSINESS_PROFILE_FIELDS.slice(1)) {
    if (['therapistBufferMinutes', 'minimumBookingNoticeMinutes', 'collectPatientHistoryOnBooking', 'packageCatalogue'].includes(field)) continue;
    const maxLength = field === 'photoUrl' ? 2048 : 250;
    if (profile[field].length > maxLength) {
      throw new Error(`${field} must be ${maxLength} characters or fewer`);
    }
  }
  const therapistBufferMinutes = Number(profile.therapistBufferMinutes);
  if (!Number.isInteger(therapistBufferMinutes) || therapistBufferMinutes < 0 || therapistBufferMinutes > 120 || therapistBufferMinutes % 15 !== 0) {
    throw new Error('Therapist appointment gap must be from 0 to 120 minutes in 15-minute increments.');
  }
  profile.therapistBufferMinutes = String(therapistBufferMinutes);
  profile.minimumBookingNoticeMinutes = String(minimumBookingNoticeMinutes({
    minimumBookingNoticeMinutes: input?.minimumBookingNoticeMinutes ?? DEFAULT_BUSINESS_PROFILE.minimumBookingNoticeMinutes,
  }));
  profile.collectPatientHistoryOnBooking = String(input?.collectPatientHistoryOnBooking) === 'true' ? 'true' : 'false';
  profile.packageCatalogue = JSON.stringify(normalizePackageCatalogue(input?.packageCatalogue || DEFAULT_BUSINESS_PROFILE.packageCatalogue));
  if (profile.email && !/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(profile.email)) {
    throw new Error('Enter a valid business email address');
  }
  if (profile.website) {
    let website;
    try {
      website = new URL(profile.website);
    } catch {
      throw new Error('Website must be a valid https:// or http:// URL');
    }
    if (!['http:', 'https:'].includes(website.protocol)) {
      throw new Error('Website must use https:// or http://');
    }
  }
  if (profile.photoUrl) {
    let photoUrl;
    try {
      photoUrl = new URL(profile.photoUrl);
    } catch {
      throw new Error('Business photo URL must be a valid https:// or http:// URL');
    }
    if (!['http:', 'https:'].includes(photoUrl.protocol)) {
      throw new Error('Business photo URL must use https:// or http://');
    }
    if (photoUrl.username || photoUrl.password) {
      throw new Error('Business photo URL must not contain login credentials');
    }
  }
  return profile;
}

function createGmailApi() {
  if (!GOOGLE_OAUTH_CLIENT_ID || !GOOGLE_OAUTH_CLIENT_SECRET || !GOOGLE_OAUTH_REFRESH_TOKEN) {
    throw new Error('Google Gmail OAuth client ID, client secret, and refresh token must be configured');
  }
  if (!/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(GOOGLE_GMAIL_SENDER_EMAIL)) {
    throw new Error('GOOGLE_GMAIL_SENDER_EMAIL must be a valid Gmail mailbox');
  }

  const auth = new google.auth.OAuth2(
    GOOGLE_OAUTH_CLIENT_ID,
    GOOGLE_OAUTH_CLIENT_SECRET,
  );
  auth.setCredentials({ refresh_token: GOOGLE_OAUTH_REFRESH_TOKEN });
  return google.gmail({ version: 'v1', auth });
}

async function sendGmailConfirmation(gmail, payload) {
  const recipient = String(payload.email || '').trim();
  if (!/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(recipient)) {
    throw new Error('A valid customer email is required for confirmation email');
  }

  const escapeHtml = (value) => String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
  const base64Lines = (value) => Buffer.from(value)
    .toString('base64')
    .match(/.{1,76}/g)
    .join('\r\n');
  const subject = `Your MY THAI THAI appointment is confirmed - ${payload.id}`;
  const manageUrl = String(payload.manageUrl || '');
  const historyUrl = manageUrl.replace('?manage=1&', '?history=1&');
  const historyReminder = payload.skipPatientHistory && !payload.historyCollectionDisabled
    ? {
      text: 'Medical history is required before treatment. You chose to complete it later. Please fill it in using Medical history only on our booking page or at the clinic.',
      html: '<strong>Medical history is required before treatment.</strong> You chose to complete it later. Please fill it in using Medical history only on our booking page or at the clinic.',
      linkText: 'Complete medical history',
    }
    : payload.patientHistoryReused
      ? {
        text: 'You chose to use your existing medical history. Please check it before your appointment and update any information that has changed using Medical history only on our booking page or at the clinic.',
        html: 'You chose to use your existing medical history. Please check it before your appointment and update any information that has changed using Medical history only on our booking page or at the clinic.',
        linkText: 'Check or update medical history',
      }
      : null;
  // Customers who already paid online have money at stake, so the refund rule is
  // stated explicitly for them rather than in general terms.
  const paidOnline = Number(payload.paidAmount) > 0;
  const nonRmtNotice = payload.isRmtService ? ''
    : 'Please note: MY THAI THAI offers non-RMT massage. This appointment is a traditional/relaxation massage and is not Registered Massage Therapy, so it is not eligible for RMT insurance receipts.';
  const policyLines = [
    paidOnline
      ? `This appointment includes a $${payload.paidAmount} online payment. Cancel at least 24 hours before your appointment time to receive a full refund of that payment. Cancelling less than 24 hours before your appointment does not qualify for a refund.`
      : 'Cancel at least 24 hours before your appointment time for a full refund of any payment made. Cancelling less than 24 hours before your appointment does not qualify for a refund.',
    'Rescheduling is always free and never issues a refund, regardless of timing.',
  ];
  const text = [
    `Hello${payload.customerName ? ` ${payload.customerName}` : ''},`,
    '',
    'Your appointment with MY THAI THAI is confirmed. We look forward to welcoming you.',
    '',
    'YOUR APPOINTMENT',
    `Booking reference: ${payload.id}`,
    `Service: ${payload.serviceName}`,
    `Therapist: ${payload.therapistName}`,
    `Date: ${payload.date}`,
    `Time: ${payload.time}`,
    `Location: ${payload.branchName}`,
    '',
    'PAYMENT SUMMARY',
    `Payment method: ${payload.paymentOption}`,
    `Deposit paid: $${payload.paidAmount}`,
    payload.membershipDiscountAmount > 0 ? `Membership discount (${payload.membershipDiscountPercent}%): -$${payload.membershipDiscountAmount}` : '',
    `Appointment total: $${payload.totalAmount}`,
    '',
    'Your appointment has been added to the therapist calendar.',
    'Please keep your booking reference for your records.',
    ...(historyReminder ? [
      'MEDICAL HISTORY REMINDER',
      historyReminder.text,
      ...(historyUrl ? [historyUrl] : []),
    ] : []),
    '',
    ...(nonRmtNotice ? [nonRmtNotice, ''] : []),
    'CANCELLATION POLICY',
    ...policyLines,
    '',
    ...(manageUrl
      ? ['VIEW, MODIFY OR CANCEL YOUR APPOINTMENT', 'Click here to view, modify or cancel your appointment at any time:', manageUrl, `You will be asked for your booking reference (${payload.id}) and this email address.`, '']
      : ['To cancel or reschedule, use the "Manage an existing booking" link on our booking page.', '']),
    'Thank you for choosing MY THAI THAI.',
  ].join('\n');
  const details = [
    ['Booking reference', payload.id],
    ['Service', payload.serviceName],
    ['Therapist', payload.therapistName],
    ['Date', payload.date],
    ['Time', payload.time],
    ['Location', payload.branchName],
    ...(payload.membershipDiscountAmount > 0
      ? [['Membership discount', `${payload.membershipDiscountPercent}% · -$${payload.membershipDiscountAmount}`]]
      : []),
  ];
  const html = `<!doctype html>
<html lang="en">
  <head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>Appointment confirmed</title></head>
  <body style="margin:0;padding:0;background:#f5f3ef;color:#292821;font-family:Arial,Helvetica,sans-serif;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f5f3ef;padding:32px 12px;">
      <tr><td align="center">
        <table role="presentation" width="600" cellspacing="0" cellpadding="0" style="width:100%;max-width:600px;background:#ffffff;border-radius:16px;overflow:hidden;">
          <tr><td style="background:#31594b;padding:30px 36px;color:#ffffff;">
            <p style="margin:0 0 8px;font-size:12px;letter-spacing:2px;text-transform:uppercase;color:#dce9df;">MY THAI THAI</p>
            <h1 style="margin:0;font-size:26px;line-height:1.3;">Your appointment is confirmed</h1>
          </td></tr>
          <tr><td style="padding:30px 36px 12px;">
            <p style="margin:0 0 10px;font-size:17px;">Hello${payload.customerName ? ` ${escapeHtml(payload.customerName)}` : ''},</p>
            <p style="margin:0;color:#625f56;line-height:1.6;">We look forward to welcoming you. Here are the details of your upcoming visit.</p>
          </td></tr>
          <tr><td style="padding:16px 36px;">
            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border:1px solid #e8e5dd;border-radius:10px;">
              ${details.map(([label, value], index) => `<tr><td style="padding:12px 16px;${index < details.length - 1 ? 'border-bottom:1px solid #eeeae3;' : ''}color:#777368;font-size:13px;width:40%;">${escapeHtml(label)}</td><td style="padding:12px 16px;${index < details.length - 1 ? 'border-bottom:1px solid #eeeae3;' : ''}font-size:14px;font-weight:600;">${escapeHtml(value)}</td></tr>`).join('')}
            </table>
          </td></tr>
          <tr><td style="padding:12px 36px 24px;">
            <h2 style="margin:0 0 12px;font-size:17px;">Payment summary</h2>
            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f7f6f2;border-radius:10px;">
              <tr><td style="padding:12px 16px;color:#625f56;">Payment method</td><td align="right" style="padding:12px 16px;font-weight:600;">${escapeHtml(payload.paymentOption)}</td></tr>
              <tr><td style="padding:8px 16px;color:#625f56;">Deposit paid</td><td align="right" style="padding:8px 16px;">$${escapeHtml(payload.paidAmount)}</td></tr>
              <tr><td style="padding:8px 16px 14px;color:#292821;font-weight:700;">Appointment total</td><td align="right" style="padding:8px 16px 14px;font-weight:700;">$${escapeHtml(payload.totalAmount)}</td></tr>
            </table>
          </td></tr>
          <tr><td style="padding:0 36px 30px;">
            <p style="margin:0 0 8px;color:#625f56;line-height:1.6;">Your visit has been added to the therapist calendar. Please keep your booking reference <strong>${escapeHtml(payload.id)}</strong> for your records.</p>
            ${historyReminder ? `<p style="margin:12px 0;color:#7a5a12;line-height:1.6;">${historyReminder.html}${historyUrl ? ` <a href="${escapeHtml(historyUrl)}">${historyReminder.linkText}</a>` : ''}</p>` : ''}
            ${nonRmtNotice ? `<p style="margin:12px 0;padding:12px 14px;background:#eef4f1;border-radius:10px;color:#31594b;font-size:13px;line-height:1.6;"><strong>Please note:</strong> MY THAI THAI offers <strong>non-RMT massage</strong>. This appointment is a traditional/relaxation massage and is not Registered Massage Therapy, so it is not eligible for RMT insurance receipts.</p>` : ''}
            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:18px 0 0;background:#fdf6e7;border:1px solid #f0dfb5;border-radius:10px;">
              <tr><td style="padding:16px 18px;">
                <p style="margin:0 0 8px;font-size:14px;font-weight:700;color:#7a5a12;">Cancellation policy</p>
                ${policyLines.map((line) => `<p style="margin:0 0 6px;color:#6b5a33;font-size:13px;line-height:1.6;">${escapeHtml(line)}</p>`).join('')}
              </td></tr>
            </table>
            ${manageUrl ? `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:18px 0 0;">
              <tr><td align="center" style="padding:4px 0 10px;">
                <a href="${escapeHtml(manageUrl)}" style="display:inline-block;background:#31594b;color:#ffffff;text-decoration:none;font-weight:700;font-size:14px;padding:13px 26px;border-radius:9px;">Click here to view, modify or cancel your appointment</a>
              </td></tr>
              <tr><td align="center" style="color:#888477;font-size:12px;line-height:1.6;">You will be asked for your booking reference and this email address.<br><a href="${escapeHtml(manageUrl)}" style="color:#31594b;">${escapeHtml(manageUrl)}</a></td></tr>
            </table>` : '<p style="margin:14px 0 0;color:#625f56;font-size:13px;line-height:1.6;">To view, modify or cancel, use the &quot;Manage an existing booking&quot; link on our booking page.</p>'}
            <p style="margin:18px 0 0;color:#31594b;font-weight:600;">Thank you for choosing MY THAI THAI.</p>
          </td></tr>
          <tr><td style="padding:16px 36px;background:#f7f6f2;color:#888477;font-size:12px;text-align:center;">MY THAI THAI · We look forward to seeing you</td></tr>
        </table>
      </td></tr>
    </table>
  </body>
</html>`;
  const boundary = `mtt_${crypto.randomBytes(12).toString('hex')}`;
  const message = [
    `From: ${GOOGLE_GMAIL_SENDER_EMAIL}`,
    `To: ${recipient}`,
    `Subject: =?UTF-8?B?${Buffer.from(subject).toString('base64')}?=`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    base64Lines(text),
    `--${boundary}`,
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    base64Lines(html),
    `--${boundary}--`,
  ].join('\r\n');

  await sendGmailMessage(gmail, {
    userId: 'me',
    requestBody: { raw: Buffer.from(message).toString('base64url') },
  });
}

function squareApiBase() {
  return SQUARE_ENVIRONMENT === 'sandbox' ? 'https://connect.squareupsandbox.com' : 'https://connect.squareup.com';
}

function isSquareConfigured() {
  return Boolean(SQUARE_ACCESS_TOKEN && SQUARE_LOCATION_ID);
}

function isGoogleReviewsConfigured() {
  return Boolean(GOOGLE_PLACES_API_KEY && GOOGLE_PLACE_ID);
}

let cachedGoogleReviews = null;
let cachedGoogleReviewsAt = 0;
const GOOGLE_REVIEWS_CACHE_MS = 60 * 1000;

async function fetchGoogleReviews({ force = false } = {}) {
  if (!isGoogleReviewsConfigured()) {
    const error = new Error('Google Reviews are not configured yet. Add GOOGLE_PLACES_API_KEY and GOOGLE_PLACE_ID to enable this.');
    error.statusCode = 503;
    throw error;
  }
  if (!force && cachedGoogleReviews && Date.now() - cachedGoogleReviewsAt < GOOGLE_REVIEWS_CACHE_MS) {
    return cachedGoogleReviews;
  }
  // Uses Places API (New) rather than the legacy `maps.googleapis.com/maps/api/place/details`
  // endpoint, which Google now rejects for projects that only have the new API enabled
  // ("You're calling a legacy API, which is not enabled for your project").
  const placeResourceId = GOOGLE_PLACE_ID.startsWith('places/') ? GOOGLE_PLACE_ID : `places/${GOOGLE_PLACE_ID}`;
  const url = new URL(`https://places.googleapis.com/v1/${placeResourceId}`);
  const response = await fetch(url.toString(), {
    headers: {
      'X-Goog-Api-Key': GOOGLE_PLACES_API_KEY,
      'X-Goog-FieldMask': 'displayName,rating,userRatingCount,reviews,googleMapsUri',
    },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = data.error?.message || `Google Places API returned status ${response.status}`;
    const error = new Error(detail);
    error.statusCode = 502;
    throw error;
  }
  const payload = {
    businessName: data.displayName?.text || '',
    rating: data.rating || 0,
    totalRatings: data.userRatingCount || 0,
    reviewUrl: `https://search.google.com/local/writereview?placeid=${encodeURIComponent(GOOGLE_PLACE_ID)}`,
    mapsUrl: data.googleMapsUri || '',
    fetchedAt: new Date().toISOString(),
    reviews: (data.reviews || []).map((review) => ({
      authorName: review.authorAttribution?.displayName || 'Google user',
      authorPhotoUrl: review.authorAttribution?.photoUri || '',
      authorUrl: review.authorAttribution?.uri || '',
      rating: review.rating || 0,
      relativeTime: review.relativePublishTimeDescription || '',
      time: review.publishTime ? new Date(review.publishTime).getTime() : null,
      text: review.text?.text || review.originalText?.text || '',
    })).sort((a, b) => (b.time || 0) - (a.time || 0)),
  };
  cachedGoogleReviews = payload;
  cachedGoogleReviewsAt = Date.now();
  return payload;
}

async function squareRequest(method, path, body) {
  const response = await fetch(`${squareApiBase()}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${SQUARE_ACCESS_TOKEN}`,
      'Square-Version': SQUARE_API_VERSION,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = data?.errors?.[0]?.detail || `Square API returned status ${response.status}`;
    const error = new Error(detail);
    error.statusCode = 502;
    throw error;
  }
  return data;
}

async function squareRefundPayment(paymentId, amountCents, reason) {
  const data = await squareRequest('POST', '/v2/refunds', {
    idempotency_key: crypto.randomUUID(),
    payment_id: paymentId,
    amount_money: { amount: Math.round(amountCents), currency: 'CAD' },
    reason: String(reason || '').slice(0, 190),
  });
  return data?.refund;
}

function getSquareWebhookNotificationUrl(req) {
  if (SQUARE_WEBHOOK_NOTIFICATION_URL) return SQUARE_WEBHOOK_NOTIFICATION_URL;
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  const protocol = req.headers['x-forwarded-proto'] === 'http' ? 'http' : 'https';
  return `${protocol}://${host}/api/booking?view=square-webhook`;
}

function isValidSquareWebhookSignature(req, rawBody) {
  if (!SQUARE_WEBHOOK_SIGNATURE_KEY) return false;
  const signature = req.headers['x-square-hmacsha256-signature'];
  if (!signature) return false;
  const notificationUrl = getSquareWebhookNotificationUrl(req);
  const expected = crypto.createHmac('sha256', SQUARE_WEBHOOK_SIGNATURE_KEY)
    .update(notificationUrl + rawBody)
    .digest('base64');
  const provided = Buffer.from(String(signature));
  const expectedBuffer = Buffer.from(expected);
  return provided.length === expectedBuffer.length && crypto.timingSafeEqual(provided, expectedBuffer);
}

export default async function handler(req, res) {
  if (!['GET', 'POST'].includes(req.method)) {
    return res.status(405).json({ message: 'Method Not Allowed' });
  }

  // Manual body parsing (bodyParser is disabled above): mirrors the previous automatic
  // JSON parsing for every existing view, while keeping the raw text available so the
  // Square webhook handler below can verify its signature against the exact bytes sent.
  let rawRequestBody = '';
  req.body = {};
  if (req.method === 'POST') {
    try {
      rawRequestBody = await readRawBody(req, ['wix-contacts-import', 'wix-bookings-import'].includes(req.query?.view) ? 4 * 1024 * 1024 : Infinity);
    } catch (error) {
      if (error.statusCode !== 413) throw error;
      return res.status(413).json({ message: error.message });
    }
    const contentType = String(req.headers['content-type'] || '');
    if (contentType.includes('application/json') && rawRequestBody) {
      try {
        req.body = JSON.parse(rawRequestBody);
      } catch {
        return res.status(400).json({ message: 'Request body must be valid JSON' });
      }
    }
  }

  try {
    if (req.query?.view === 'email-open') {
      if (req.method !== 'GET') return res.status(405).json({ message: 'Method Not Allowed' });
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
      res.setHeader('Pragma', 'no-cache');
      await getCustomerEmailStore().recordOpen(req.query?.token);
      res.setHeader('Content-Type', 'image/gif');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      return res.status(200).end(Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'));
    }
    if (req.method === 'POST' && req.query?.view === 'therapist-logout') {
      res.setHeader('Set-Cookie', therapistCookie('', 0));
      return res.status(200).json({ status: 'signed_out' });
    }

    if (req.query?.view === 'owner-session' && req.method === 'GET') {
      res.setHeader('Cache-Control', 'no-store');
      const otpIssues = dashboardOtpConfigurationIssues();
      if (otpIssues.length) {
        const bootstrapIssues = [];
        if (!/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(OWNER_ADMIN_EMAIL)) bootstrapIssues.push('OWNER_ADMIN_EMAIL (a valid email address)');
        if (OWNER_ADMIN_PASSWORD.length < 16) bootstrapIssues.push('OWNER_ADMIN_PASSWORD (at least 16 characters)');
        return res.status(200).json({
          authenticated: false,
          setupAvailable: false,
          message: `Dashboard sign-in is not configured. Set these Vercel environment variables: ${[...otpIssues, ...bootstrapIssues].join(', ')}. Redeploy after changing them.`,
        });
      }
      const session = await getOwnerSession(req);
      const setupAvailable = !session && await isInitialOwnerSetupAvailable();
      const storedOwnerExists = !session && !isOwnerAuthConfigured() && !setupAvailable && await hasStoredDashboardOwner();
      return res.status(200).json({
        authenticated: Boolean(session),
        user: session ? { id: session.userId, email: session.email, name: session.name, role: session.role, branchIds: session.branchIds } : null,
        setupAvailable,
        message: setupAvailable || isOwnerAuthConfigured() || storedOwnerExists
          ? ''
          : `First-time owner setup is unavailable. Configure OWNER_ADMIN_EMAIL and OWNER_ADMIN_PASSWORD, or set OWNER_INITIAL_SETUP_SECRET (at least 32 characters) to enable guarded one-time setup.`,
      });
    }

    if (req.query?.view === 'owner-setup' && req.method === 'POST') {
      res.setHeader('Cache-Control', 'no-store');
      if (!isSameOriginRequest(req)) return res.status(403).json({ message: 'Owner setup request origin is not allowed' });
      const otpIssues = dashboardOtpConfigurationIssues();
      if (otpIssues.length) {
        return res.status(503).json({ message: `Email verification is not configured. Set these Vercel environment variables: ${otpIssues.join(', ')}. Redeploy after changing them.` });
      }
      if (OWNER_INITIAL_SETUP_SECRET.length < 32) {
        return res.status(503).json({ message: 'First-time owner setup is disabled. Configure OWNER_INITIAL_SETUP_SECRET with at least 32 random characters in Vercel.' });
      }
      const providedSetupSecret = String(req.body?.setupSecret || '');
      const expectedSetupSecret = Buffer.from(OWNER_INITIAL_SETUP_SECRET);
      const providedSecret = Buffer.from(providedSetupSecret);
      if (providedSecret.length !== expectedSetupSecret.length || !crypto.timingSafeEqual(providedSecret, expectedSetupSecret)) {
        return res.status(401).json({ message: 'The one-time owner setup key is incorrect.' });
      }
      if (isOwnerAuthConfigured()) {
        return res.status(409).json({ message: 'The configured environment owner is already the bootstrap account. Sign in using its exact email and password.' });
      }
      const email = String(req.body?.email || '').trim().toLowerCase();
      const name = String(req.body?.name || '').trim();
      const password = String(req.body?.password || '');
      const confirmPassword = String(req.body?.confirmPassword || '');
      if (!/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(email) || email === OWNER_ADMIN_EMAIL) {
        return res.status(400).json({ message: 'Enter a valid owner email address that differs from any configured bootstrap email.' });
      }
      if (!name || name.length > 120 || password.length < 16 || password.length > 1024 || password !== confirmPassword) {
        return res.status(400).json({ message: 'Enter the owner name, a password of at least 16 characters, and matching password confirmation.' });
      }
      const bigquery = getBigQueryClient();
      if (!await isInitialOwnerSetupAvailable(bigquery)) {
        return res.status(409).json({ message: 'An owner account already exists or first-time setup is no longer enabled.' });
      }
      const [existing] = await bigquery.query({
        query: `SELECT id FROM ${dashboardUsersTableRef()} WHERE LOWER(email) = @email LIMIT 1`,
        params: { email },
      });
      if (existing.length) return res.status(409).json({ message: 'An account already exists for this email.' });
      const timestamp = new Date().toISOString();
      await bigquery.query({
        query: `INSERT INTO ${dashboardUsersTableRef()} (id, email, name, password_hash, role, branch_ids, status, created_at, updated_at) VALUES (@id, @email, @name, @password_hash, 'owner', '[]', 'active', @created_at, @updated_at)`,
        params: {
          id: crypto.randomUUID(),
          email,
          name,
          password_hash: hashPassword(password),
          created_at: timestamp,
          updated_at: timestamp,
        },
      });
      return res.status(201).json({ created: true, message: 'Owner account created. Sign in with this email and password, then verify the code sent to your email.' });
    }

    if (req.query?.view === 'owner-login' && req.method === 'POST') {
      const otpIssues = dashboardOtpConfigurationIssues();
      if (otpIssues.length) {
        return res.status(503).json({ message: `Email verification is not configured. Set these Vercel environment variables: ${otpIssues.join(', ')}. Redeploy after changing them.` });
      }
      if (!isSameOriginRequest(req)) {
        return res.status(403).json({ message: 'Sign-in request origin is not allowed' });
      }
      const email = String(req.body?.email || '').trim().toLowerCase();
      const password = String(req.body?.password || '');
      if (!/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(email) || password.length > 1024) {
        return res.status(400).json({ message: 'Enter a valid email and password.' });
      }
      const account = await findDashboardUser(email);
      if (!account || !verifyDashboardPassword(password, account)) {
        return res.status(401).json({ message: 'Incorrect email or password.' });
      }
      res.setHeader('Cache-Control', 'no-store');
      if (isRegisteredDashboardDevice(req, account)) {
        res.setHeader('Set-Cookie', ownerCookie(signOwnerSession(account), 8 * 60 * 60));
        return res.status(200).json({
          authenticated: true,
          user: { id: account.id, email: account.email, name: account.name, role: account.role, branchIds: account.branchIds },
        });
      }
      const bigquery = getBigQueryClient();
      await ensureDashboardAuthTables(bigquery);
      const [recentChallenges] = await bigquery.query({
        query: `SELECT id FROM ${dashboardLoginChallengesTableRef()} WHERE email = @email AND consumed = FALSE AND expires_at > @now ORDER BY expires_at DESC LIMIT 3`,
        params: { email, now: new Date().toISOString() },
      });
      if (recentChallenges.length >= 3) {
        return res.status(429).json({ message: 'Too many verification codes were requested. Wait 10 minutes and try again.' });
      }
      const challengeId = crypto.randomUUID();
      const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
      await bigquery.query({
        query: `INSERT INTO ${dashboardLoginChallengesTableRef()} (id, email, otp_hash, expires_at, attempts, consumed) VALUES (@id, @email, @otp_hash, @expires_at, 0, FALSE)`,
        params: {
          id: challengeId,
          email,
          otp_hash: dashboardOtpHash(challengeId, code),
          expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
        },
      });
      try {
        await sendDashboardOtp(email, code);
      } catch (error) {
        await bigquery.query({
          query: `UPDATE ${dashboardLoginChallengesTableRef()} SET consumed = TRUE WHERE id = @id`,
          params: { id: challengeId },
        });
        console.error('Dashboard sign-in OTP email error:', error);
        return res.status(503).json({ message: 'Could not send a verification code. Check Gmail configuration and try again.' });
      }
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({ otpRequired: true, challengeId, message: 'A verification code was sent to your email.' });
    }

    if (req.query?.view === 'owner-verify' && req.method === 'POST') {
      const otpIssues = dashboardOtpConfigurationIssues();
      if (otpIssues.length) {
        return res.status(503).json({ message: `Email verification is not configured. Set these Vercel environment variables: ${otpIssues.join(', ')}. Redeploy after changing them.` });
      }
      if (!isSameOriginRequest(req)) {
        return res.status(403).json({ message: 'Sign-in request origin is not allowed' });
      }
      const challengeId = String(req.body?.challengeId || '');
      const code = String(req.body?.code || '');
      if (!/^[0-9a-f-]{36}$/i.test(challengeId) || !/^\d{6}$/.test(code)) {
        return res.status(400).json({ message: 'Enter the six-digit verification code from your email.' });
      }
      const bigquery = getBigQueryClient();
      await ensureDashboardAuthTables(bigquery);
      const [challenges] = await bigquery.query({
        query: `SELECT id, email, otp_hash, expires_at, attempts, consumed FROM ${dashboardLoginChallengesTableRef()} WHERE id = @id LIMIT 1`,
        params: { id: challengeId },
      });
      const challenge = challenges[0];
      if (!challenge || challenge.consumed || new Date(challenge.expires_at).getTime() <= Date.now() || Number(challenge.attempts) >= 5) {
        return res.status(401).json({ message: 'This verification code is expired or no longer valid. Sign in again to get a new code.' });
      }
      const providedHash = dashboardOtpHash(challengeId, code);
      const expectedHash = String(challenge.otp_hash || '');
      const validCode = providedHash.length === expectedHash.length
        && crypto.timingSafeEqual(Buffer.from(providedHash), Buffer.from(expectedHash));
      if (!validCode) {
        await bigquery.query({
          query: `UPDATE ${dashboardLoginChallengesTableRef()} SET attempts = attempts + 1, consumed = attempts + 1 >= 5 WHERE id = @id AND consumed = FALSE`,
          params: { id: challengeId },
        });
        return res.status(401).json({ message: 'That verification code is incorrect.' });
      }
      await bigquery.query({
        query: `UPDATE ${dashboardLoginChallengesTableRef()} SET consumed = TRUE WHERE id = @id AND consumed = FALSE`,
        params: { id: challengeId },
      });
      const account = await findDashboardUser(challenge.email);
      if (!account) return res.status(401).json({ message: 'This dashboard account is no longer active.' });
      res.setHeader('Cache-Control', 'no-store');
      const cookies = [ownerCookie(signOwnerSession(account), 8 * 60 * 60)];
      if (req.body?.rememberDevice === true) cookies.push(dashboardDeviceCookie(signDashboardDevice(account)));
      res.setHeader('Set-Cookie', cookies.length === 1 ? cookies[0] : cookies);
      return res.status(200).json({
        authenticated: true,
        user: { id: account.id, email: account.email, name: account.name, role: account.role, branchIds: account.branchIds },
      });
    }

    if (req.query?.view === 'owner-logout' && req.method === 'POST') {
      if (!isSameOriginRequest(req)) {
        return res.status(403).json({ message: 'Sign-out request origin is not allowed' });
      }
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Set-Cookie', req.body?.forgetDevice === true
        ? [ownerCookie('', 0), dashboardDeviceCookie('', 0)]
        : ownerCookie('', 0));
      return res.status(200).json({ authenticated: false });
    }

    const view = String(req.query?.view || '');
    const packageViews = ['packages', 'package-register', 'package-redeem', 'package-customer-search'];
    const historyViews = ['booking-history-preview', 'clear-booking-history'];
    const wixCalendarViews = ['wix-calendar-sync'];
    const validGetViews = ['', 'calendar', 'patient-history', 'appointment-notes', 'business-profile', 'business-name', 'square-config', 'google-reviews', 'branches', 'services', 'therapists', 'staff-work-schedule', 'available-therapists', 'google-ads-report', 'loyalty-program', 'loyalty-dashboard', 'loyalty-eligibility', 'loyalty-gold-cards', 'loyalty-card', 'loyalty-card-booking', 'therapist-dashboard', 'therapist-session', 'unsubscribe', 'company-portal', 'company-join', 'find-booking', 'availability', 'unavailability', 'appointment-config-status', 'campaign-log', 'campaign-audience-options', 'review-request-audience', 'appointment-alerts-audience', 'confirm-attendance', 'therapist-accounts', 'wix-contacts', 'dashboard-users'];
    if (req.method === 'GET' && !validGetViews.includes(view) && !['review-request-reply', 'customer-communications', 'booking-notifications', 'booking-activity', 'therapist-name-merge', 'customer-search', 'customer-statement', 'customer-profile', 'wix-contacts-import', 'wix-bookings-import', ...packageViews, ...historyViews, ...wixCalendarViews].includes(view)) {
      return res.status(404).json({ message: 'Unknown booking view' });
    }
    const ownerOnlyRequest =
      ['therapist-name-merge', 'wix-contacts', 'wix-contacts-import', 'wix-bookings-import', ...packageViews, ...historyViews, ...wixCalendarViews].includes(view) ||
      (req.method === 'GET' && ['patient-history', 'appointment-notes', 'business-profile', 'appointment-config-status', 'google-ads-report', 'loyalty-dashboard', 'loyalty-gold-cards', 'google-reviews', 'unavailability', 'campaign-log', 'campaign-audience-options', 'review-request-audience', 'therapist-accounts'].includes(view)) ||
      ['business-profile', 'appointment-config-migrate', 'dashboard-user', 'dashboard-user-update', 'dashboard-user-status', 'dashboard-user-password', 'therapist-account-status', 'complete-booking-details', 'delete-booking', 'delete-patient-history', 'appointment-note', 'campaign-audience', 'campaign-generate', 'campaign-send', 'loyalty-settings', 'loyalty-migrate', 'loyalty-gold-cards', 'loyalty-gold-card-lost', 'loyalty-remove-member', 'loyalty-remove-company', 'loyalty-clear-ledger', 'loyalty-payment', 'loyalty-topup', 'loyalty-award', 'loyalty-redeem', 'company-portal-link', 'unavailability-delete', 'review-request-send', 'branches-migrate'].includes(view) ||
      (req.method === 'POST' && ['branches', 'services', 'therapists', 'unavailability'].includes(view));
    if (ownerOnlyRequest) res.setHeader('Cache-Control', 'no-store');
    const dashboardSession = await getOwnerSession(req);
    if (view === 'review-request-reply') {
      res.setHeader('Cache-Control', 'no-store');
      if (dashboardSession?.role !== 'owner') return res.status(dashboardSession ? 403 : 401).json({ message: 'Owner sign-in required' });
      if (req.method !== 'GET') return res.status(405).json({ message: 'Method Not Allowed' });
      const result = await bqFetchBookingRows(getBigQueryClient());
      const access = customerCommunicationAccess(result.data.values || [], String(req.query?.bookingId || ''), dashboardSession, null);
      const [request] = await getCustomerEmailStore().readReviewEngagement([access.email]);
      if (!request) return res.status(404).json({ message: 'No tracked review email is available. Open communication history to view older emails.' });
      return res.status(200).json(await readReviewRequestReply(createGmailApi(), access, request.messageId));
    }
    if (view === 'customer-communications') {
      res.setHeader('Cache-Control', 'no-store');
      if (!['owner', 'branch_manager', 'branch_receptionist'].includes(dashboardSession?.role)) {
        return res.status(dashboardSession ? 403 : 401).json({ message: 'Dashboard sign-in required' });
      }
      if (req.method !== 'GET') return res.status(405).json({ message: 'Method Not Allowed' });
      const sheets = createSheetsClient();
      const [bookingResult, branches] = await Promise.all([
        bqFetchBookingRows(getBigQueryClient()), getDashboardBranchNames(sheets, dashboardSession),
      ]);
      const access = customerCommunicationAccess(bookingResult.data.values || [], String(req.query?.bookingId || ''), dashboardSession, branches);
      let reminders = [];
      let trackingError = '';
      try {
        reminders = await getCustomerEmailStore().readReminders(access);
      } catch (error) {
        console.error('Customer reminder tracking read failed:', error.message || error);
        trackingError = 'Reminder open tracking is unavailable. Ask the owner to check access to the customer_email_activity table.';
      }
      let history = { messages: [], nextPageToken: '' };
      let historyError = '';
      try {
        history = await readCustomerEmails(createGmailApi(), access, req.query?.pageToken || '');
      } catch (error) {
        if (error.statusCode === 400) throw error;
        console.error('Customer email history read failed:', error.message || error);
        historyError = error.statusCode === 503 ? error.message : 'Unable to read the sender mailbox. Ask the owner to check Gmail authorization and try again.';
      }
      return res.status(200).json({
        customer: { name: access.name, email: access.email, bookingId: access.bookingId },
        ...history, reminders, historyError, trackingError, restricted: access.restricted,
      });
    }
    if (view === 'booking-notifications' || view === 'booking-activity') {
      res.setHeader('Cache-Control', 'no-store');
      if (!['owner', 'branch_manager', 'branch_receptionist'].includes(dashboardSession?.role)) {
        return res.status(dashboardSession ? 403 : 401).json({ message: 'Dashboard sign-in required' });
      }
      if (req.method !== 'GET') return res.status(405).json({ message: 'Method Not Allowed' });
      const bigquery = getBigQueryClient();
      await ensureBookingActivityTableReady(bigquery);
      const branches = await getDashboardBranchNames(createSheetsClient(), dashboardSession);
      if (view === 'booking-activity') {
        const days = Math.min(Math.max(Number.parseInt(String(req.query?.days || '7'), 10) || 7, 1), 60);
        const to = new Date().toISOString();
        const from = new Date(Date.parse(to) - days * 86400000).toISOString();
        const events = await readBookingActivity(bigquery, {
          bookingsTable: bookingsTableRef(), activityTable: bookingActivityTableRef(), from, to, allowedBranches: branches,
        });
        return res.status(200).json({ from, to, events });
      }
      return res.status(200).json(await readBookingNotifications(
        bigquery, bookingsTableRef(), req.query?.since, branches, undefined, bookingActivityTableRef(),
      ));
    }
    if (['manual-booking', 'edit-booking', 'issue-receipt', 'mark-paid', 'check-in', 'customer-visits-bulk', 'staff-cancel-booking', 'gold-appointment'].includes(view)) {
      res.setHeader('Cache-Control', 'no-store');
      if (!dashboardSession) return res.status(401).json({ message: 'Dashboard sign-in required' });
      if (!isSameOriginRequest(req)) return res.status(403).json({ message: 'Request origin is not allowed' });
    }
    if (view === 'customer-search' || view === 'customer-statement' || view === 'customer-statement-email' || view === 'customer-profile') {
      res.setHeader('Cache-Control', 'no-store');
      if (!dashboardSession) return res.status(401).json({ message: 'Dashboard sign-in required' });
      if ((req.method !== 'GET' || req.headers.origin) && !isSameOriginRequest(req)) {
        return res.status(403).json({ message: 'Request origin is not allowed' });
      }
    }
    // Branch staff may only trigger the automatic award that follows check-in and payment.
    const isStaffAutoAward = view === 'loyalty-award' && req.body?.auto === true &&
      ['branch_manager', 'branch_receptionist'].includes(dashboardSession?.role);
    if (ownerOnlyRequest && !isStaffAutoAward && dashboardSession?.role !== 'owner') {
      return res.status(dashboardSession ? 403 : 401).json({ message: dashboardSession ? 'Owner role required' : 'Dashboard sign-in required' });
    }
    if (view === 'loyalty-member' && req.method === 'POST') {
      res.setHeader('Cache-Control', 'no-store');
      if (dashboardSession?.role !== 'owner') {
        const isScannedGoldCardClaim = req.body?.membershipType === 'gold' &&
          /^[A-Za-z0-9_-]{43}$/.test(String(req.body?.goldCardToken || '').trim());
        const isAutomaticGoldCardClaim = req.body?.membershipType === 'gold' && req.body?.autoAssignGoldCard === true;
        if (!dashboardSession || !['branch_manager', 'branch_receptionist'].includes(dashboardSession.role) || !(isScannedGoldCardClaim || isAutomaticGoldCardClaim)) {
          return res.status(dashboardSession ? 403 : 401).json({ message: dashboardSession ? 'Owner role required unless assigning a Gold card.' : 'Dashboard sign-in required' });
        }
      }
    }
    if (
      view === 'dashboard-users'
      && (!dashboardSession || !['owner', 'branch_manager'].includes(dashboardSession.role))
    ) {
      return res.status(dashboardSession ? 403 : 401).json({ message: dashboardSession ? 'Owner or branch manager role required' : 'Dashboard sign-in required' });
    }
    if (['reassign-therapist', 'couple-pair', 'staff-cancel-booking', 'gold-appointment'].includes(view) &&
        !['owner', 'branch_manager', 'branch_receptionist'].includes(dashboardSession?.role)) {
      return res.status(dashboardSession ? 403 : 401).json({ message: 'A branch manager, receptionist or owner sign-in is required.' });
    }
    if (['', 'calendar'].includes(view) && req.method === 'GET' && !dashboardSession) {
      return res.status(401).json({ message: 'Dashboard sign-in required' });
    }
    if (
      dashboardSession?.role === 'branch_receptionist'
      && ['reports', 'patient-history', 'appointment-notes', 'appointment-note'].includes(view)
    ) {
      return res.status(403).json({ message: 'This dashboard role does not have access to that information or action.' });
    }
    if (
      dashboardSession?.role === 'branch_manager'
      && ['patient-history'].includes(view)
    ) {
      return res.status(403).json({ message: 'This dashboard role does not have access to that information or action.' });
    }
    if (['mark-paid', 'customer-visits-bulk'].includes(view) && !['owner', 'branch_manager', 'branch_receptionist'].includes(dashboardSession?.role)) {
      return res.status(dashboardSession ? 403 : 401).json({ message: 'A branch manager or owner sign-in is required for this action.' });
    }
    if (['appointment-alerts-audience', 'appointment-alerts-send'].includes(view) &&
        !['owner', 'branch_manager', 'branch_receptionist'].includes(dashboardSession?.role)) {
      return res.status(dashboardSession ? 403 : 401).json({ message: 'Dashboard sign-in required' });
    }

    if (req.method === 'GET' && view === 'dashboard-users') {
      const bigquery = getBigQueryClient();
      await ensureDashboardAuthTables(bigquery);
      const [rows] = await bigquery.query({
        query: `SELECT id, email, name, role, branch_ids, status, receives_alerts, created_at, updated_at FROM ${dashboardUsersTableRef()} ORDER BY email`,
      });
      const users = rows.map((row) => ({
          id: row.id, email: row.email, name: row.name, role: row.role,
          branchIds: JSON.parse(row.branch_ids || '[]'), status: row.status,
          receivesAlerts: row.receives_alerts !== false,
          createdAt: row.created_at, updatedAt: row.updated_at,
        }));
      return res.status(200).json({
        users: dashboardSession.role === 'owner'
          ? users
          : users.filter((user) => user.role === 'branch_receptionist'
            && user.branchIds.some((id) => dashboardSession.branchIds.includes(String(id)))),
      });
    }

    if (req.method === 'POST' && view === 'dashboard-user-status') {
      if (!isSameOriginRequest(req)) return res.status(403).json({ message: 'Dashboard user request origin is not allowed' });
      const id = String(req.body?.id || '');
      const status = String(req.body?.status || '');
      if (!/^[0-9a-f-]{36}$/i.test(id) || !['active', 'disabled'].includes(status)) {
        return res.status(400).json({ message: 'Choose a valid dashboard account and status.' });
      }
      const bigquery = getBigQueryClient();
      await ensureDashboardAuthTables(bigquery);
      await bigquery.query({
        query: `UPDATE ${dashboardUsersTableRef()} SET status = @status, updated_at = @updated_at WHERE id = @id`,
        params: { id, status, updated_at: new Date().toISOString() },
      });
      return res.status(200).json({ status });
    }
    if (req.method === 'POST' && view === 'dashboard-user-update') {
      if (!isSameOriginRequest(req)) return res.status(403).json({ message: 'Dashboard user request origin is not allowed' });
      const id = String(req.body?.id || '');
      const email = String(req.body?.email || '').trim().toLowerCase();
      const name = String(req.body?.name || '').trim();
      const receivesAlerts = req.body?.receivesAlerts;
      if (!/^[0-9a-f-]{36}$/i.test(id) || !/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(email)
          || !name || name.length > 120
          || typeof receivesAlerts !== 'boolean') {
        return res.status(400).json({ message: 'Enter a valid staff name, email and alert preference.' });
      }
      const bigquery = getBigQueryClient();
      await ensureDashboardAuthTables(bigquery);
      const [existing] = await bigquery.query({
        query: `SELECT id FROM ${dashboardUsersTableRef()} WHERE LOWER(email) = @email AND id != @id LIMIT 1`,
        params: { id, email },
      });
      if (existing.length) return res.status(409).json({ message: 'A dashboard account already exists for this email.' });
      const [target] = await bigquery.query({
        query: `SELECT id, email FROM ${dashboardUsersTableRef()} WHERE id = @id LIMIT 1`,
        params: { id },
      });
      if (!target.length) return res.status(404).json({ message: 'Dashboard account not found.' });
      if (email === OWNER_ADMIN_EMAIL && String(target[0].email || '').toLowerCase() !== email) {
        return res.status(400).json({ message: 'Enter a valid staff email different from the configured owner email.' });
      }
      await bigquery.query({
        query: `UPDATE ${dashboardUsersTableRef()} SET email = @email, name = @name, receives_alerts = @receives_alerts, updated_at = @updated_at WHERE id = @id`,
        params: { id, email, name, receives_alerts: receivesAlerts, updated_at: new Date().toISOString() },
      });
      return res.status(200).json({ email, name, receivesAlerts });
    }
    if (req.method === 'POST' && view === 'dashboard-user-password') {
      if (!isSameOriginRequest(req)) return res.status(403).json({ message: 'Dashboard user request origin is not allowed' });
      const id = String(req.body?.id || '');
      const password = String(req.body?.password || '');
      if (!/^[0-9a-f-]{36}$/i.test(id) || password.length < 12 || password.length > 1024) {
        return res.status(400).json({ message: 'Choose a valid account and a password of at least 12 characters.' });
      }
      const bigquery = getBigQueryClient();
      await ensureDashboardAuthTables(bigquery);
      const [targetRows] = await bigquery.query({
        query: `SELECT role FROM ${dashboardUsersTableRef()} WHERE id = @id LIMIT 1`,
        params: { id },
      });
      if (!targetRows.length) return res.status(404).json({ message: 'Dashboard account not found.' });
      await bigquery.query({
        query: `UPDATE ${dashboardUsersTableRef()} SET password_hash = @password_hash, updated_at = @updated_at WHERE id = @id`,
        params: { id, password_hash: hashPassword(password), updated_at: new Date().toISOString() },
      });
      return res.status(200).json({ updated: true });
    }
    if (req.method === 'POST' && view === 'dashboard-user-role') {
      if (!dashboardSession || !['owner', 'branch_manager'].includes(dashboardSession.role)) {
        return res.status(dashboardSession ? 403 : 401).json({ message: dashboardSession ? 'Owner or branch manager role required' : 'Dashboard sign-in required' });
      }
      if (!isSameOriginRequest(req)) return res.status(403).json({ message: 'Dashboard user request origin is not allowed' });
      const id = String(req.body?.id || '');
      const targetRole = String(req.body?.role || '');
      if (!/^[0-9a-f-]{36}$/i.test(id) || !['owner', 'branch_manager'].includes(targetRole)) {
        return res.status(400).json({ message: 'Choose a valid account and role.' });
      }
      const bigquery = getBigQueryClient();
      await ensureDashboardAuthTables(bigquery);
      const [targetRows] = await bigquery.query({
        query: `SELECT role, branch_ids FROM ${dashboardUsersTableRef()} WHERE id = @id LIMIT 1`,
        params: { id },
      });
      const target = targetRows[0];
      if (!target) return res.status(404).json({ message: 'Dashboard account not found.' });
      let targetBranchIds;
      try {
        targetBranchIds = JSON.parse(target.branch_ids || '[]').map(String);
      } catch {
        return res.status(500).json({ message: 'Dashboard account has invalid branch assignments.' });
      }
      const ownerPromotion = dashboardSession.role === 'owner'
        && target.role === 'branch_manager'
        && targetRole === 'owner';
      const managerPromotion = dashboardSession.role === 'branch_manager'
        && target.role === 'branch_receptionist'
        && targetRole === 'branch_manager'
        && targetBranchIds.length > 0
        && targetBranchIds.every((branchId) => dashboardSession.branchIds.includes(branchId));
      if (!ownerPromotion && !managerPromotion) {
        return res.status(403).json({ message: 'This role promotion is not allowed.' });
      }
      await bigquery.query({
        query: `UPDATE ${dashboardUsersTableRef()} SET role = @role, branch_ids = @branch_ids, updated_at = @updated_at WHERE id = @id`,
        params: {
          id, role: targetRole, branch_ids: JSON.stringify(targetRole === 'owner' ? [] : targetBranchIds),
          updated_at: new Date().toISOString(),
        },
      });
      return res.status(200).json({ role: targetRole, branchIds: targetRole === 'owner' ? [] : targetBranchIds });
    }
    if (historyViews.includes(view)) {
      if (req.method !== 'POST') return res.status(405).json({ message: 'Method Not Allowed' });
      if (!isSameOriginRequest(req)) return res.status(403).json({ message: 'Booking history request origin is not allowed' });
      const store = createBookingHistoryStore(getBigQueryClient(), {
        projectId: BIGQUERY_PROJECT_ID, datasetId: BIGQUERY_DATASET_ID, tableId: BIGQUERY_BOOKINGS_TABLE,
        timeZone: CALENDAR_TIME_ZONE, secret: OWNER_ADMIN_SESSION_SECRET,
      });
      return res.status(200).json(view === 'booking-history-preview' ? await store.preview() : await store.clear(req.body));
    }
    if (req.method === 'POST' && ['wix-contacts-import', 'wix-bookings-import', ...packageViews, ...wixCalendarViews].includes(view) && !isSameOriginRequest(req)) {
      return res.status(403).json({ message: 'Wix import origin is not allowed' });
    }
    const syncWixCalendar = (excludedIds = [], startDate = '', endDate = '') => {
      const calendarAuth = new google.auth.GoogleAuth({
        credentials: { client_email: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL, private_key: process.env.GOOGLE_PRIVATE_KEY?.replace(/\\n/g, '\n') },
        scopes: ['https://www.googleapis.com/auth/calendar'],
      });
      return syncWixCalendarBatch(getBigQueryClient(), google.calendar({ version: 'v3', auth: calendarAuth }), {
        projectId: BIGQUERY_PROJECT_ID, datasetId: BIGQUERY_DATASET_ID, tableId: BIGQUERY_BOOKINGS_TABLE,
        calendarId: PRIMARY_CALENDAR_ID, timeZone: CALENDAR_TIME_ZONE, excludedIds, startDate, endDate,
      });
    };
    if (wixCalendarViews.includes(view)) {
      if (req.method !== 'POST') return res.status(405).json({ message: 'Method Not Allowed' });
      const excludedIds = req.body?.excludedIds ?? [];
      if (!Array.isArray(excludedIds) || excludedIds.length > 100 ||
          excludedIds.some((id) => typeof id !== 'string' || !id.startsWith('WIX-') || id.length > 100)) {
        return res.status(400).json({ message: 'Calendar sync exclusions must contain at most 100 valid Wix booking IDs.' });
      }
      return res.status(200).json(await syncWixCalendar(excludedIds, req.body?.startDate, req.body?.endDate));
    }
    if (packageViews.includes(view)) {
      const packageGetView = ['packages', 'package-customer-search'].includes(view);
      if ((packageGetView && req.method !== 'GET') || (!packageGetView && req.method !== 'POST')) return res.status(405).json({ message: 'Method Not Allowed' });
      if (!packageGetView) return res.status(410).json({ message: 'Package registration and deductions are no longer available. Existing records remain available for review.' });
      const store = createPackageStore(getBigQueryClient(), {
        projectId: BIGQUERY_PROJECT_ID, datasetId: BIGQUERY_DATASET_ID,
        tableId: process.env.BIGQUERY_PACKAGES_TABLE || 'session_packages',
        bookingsTableId: BIGQUERY_BOOKINGS_TABLE, loyaltyTableId: LOYALTY_TABLE_NAMES.LoyaltyLedger,
        forbiddenTables: [BIGQUERY_PATIENT_HISTORY_TABLE, BIGQUERY_PATIENT_HISTORY_MIGRATIONS_TABLE, BIGQUERY_SQUARE_PAYMENTS_TABLE, BIGQUERY_CAMPAIGN_LOG_TABLE, BIGQUERY_CAMPAIGN_RECIPIENTS_TABLE, process.env.BIGQUERY_WIX_CONTACTS_TABLE || 'wix_contacts', ...Object.values(LOYALTY_TABLE_NAMES)],
      });
      if (view === 'packages') return res.status(200).json(await store.list({ search: req.query?.search || '', offset: Number(req.query?.offset || 0) }));
      if (view === 'package-customer-search') {
        const bigquery = getBigQueryClient();
        const [bookingCustomers, packageCustomers] = await Promise.all([
          searchBookingCustomers(bigquery, {
            projectId: BIGQUERY_PROJECT_ID, datasetId: BIGQUERY_DATASET_ID, tableId: BIGQUERY_BOOKINGS_TABLE,
            wixContactsTableId: process.env.BIGQUERY_WIX_CONTACTS_TABLE || 'wix_contacts',
            branchNames: null, search: req.query?.search,
          }),
          store.searchCustomers(req.query?.search),
        ]);
        const customers = [...bookingCustomers.customers, ...packageCustomers];
        const unique = new Map();
        customers.forEach((customer) => {
          const key = customer.email.toLowerCase() || customer.phone.replace(/\D/g, '');
          if (!key) return;
          const existing = unique.get(key);
          if (!existing) unique.set(key, customer);
          else unique.set(key, {
            name: existing.name || customer.name,
            email: existing.email || customer.email,
            phone: existing.phone || customer.phone,
          });
        });
        return res.status(200).json({ customers: [...unique.values()].slice(0, 8) });
      }
    }
    if (view === 'wix-bookings-import') {
      if (req.method !== 'POST') return res.status(405).json({ message: 'Method Not Allowed' });
      let prepared = prepareWixBookings(req.body?.csv, { timeZone: CALENDAR_TIME_ZONE });
      const originalTherapistNames = prepared.bookings.map((booking) => booking.therapist_name);
      const aliasAuth = new google.auth.GoogleAuth({
        credentials: { client_email: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL, private_key: process.env.GOOGLE_PRIVATE_KEY?.replace(/\\n/g, '\n') },
        scopes: ['https://www.googleapis.com/auth/spreadsheets'],
      });
      const aliasSheets = google.sheets({ version: 'v4', auth: aliasAuth });
      const savedAliases = await getTherapistAliases(aliasSheets);
      if (savedAliases.length) prepared = applySavedTherapistAliases(prepared, savedAliases, await getTherapists(aliasSheets));
      const savedTherapistNames = prepared.bookings.map((booking) => booking.therapist_name);
      if (req.body?.preview !== true && req.body?.confirmPaid !== true) {
        return res.status(400).json({ message: 'Confirm historical payment and review current catalogue prices before importing.' });
      }
      if (req.body?.priceMappings !== undefined || req.body?.preview !== true) {
        const pricingAuth = new google.auth.GoogleAuth({
          credentials: { client_email: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL, private_key: process.env.GOOGLE_PRIVATE_KEY?.replace(/\\n/g, '\n') },
          scopes: ['https://www.googleapis.com/auth/spreadsheets'],
        });
        const catalogue = await getServices(google.sheets({ version: 'v4', auth: pricingAuth }));
        prepared = applyWixCataloguePrices(prepared, catalogue, req.body?.priceMappings, req.body?.preview !== true);
      } else {
        prepared = applyWixCataloguePrices(prepared, [], []);
      }
      if (req.body?.therapistMappings !== undefined && (!Array.isArray(req.body.therapistMappings) || req.body.therapistMappings.length)) {
        const therapistAuth = new google.auth.GoogleAuth({
          credentials: { client_email: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL, private_key: process.env.GOOGLE_PRIVATE_KEY?.replace(/\\n/g, '\n') },
          scopes: ['https://www.googleapis.com/auth/spreadsheets'],
        });
        const therapists = await getTherapists(google.sheets({ version: 'v4', auth: therapistAuth }));
        prepared = applyWixTherapistMappings(prepared, therapists, req.body.therapistMappings);
      } else {
        prepared = applyWixTherapistMappings(prepared, []);
      }
      if (prepared.bookings.some((booking, index) => savedTherapistNames[index] !== originalTherapistNames[index] &&
          booking.therapist_name !== savedTherapistNames[index])) {
        return res.status(409).json({ message: 'A Wix therapist mapping conflicts with a saved historical name merge. Keep the saved destination therapist.' });
      }
      if (req.body?.preview === true) {
        return res.status(200).json({ ...prepared.summary, sample: prepared.bookings.slice(0, 5) });
      }
      if (!prepared.bookings.length) {
        return res.status(400).json({ message: 'No valid historical bookings to import. Correct the skipped rows and preview again.', ...prepared.summary });
      }
      const counts = await importWixBookings(getBigQueryClient(), prepared.bookings, {
        projectId: BIGQUERY_PROJECT_ID, datasetId: BIGQUERY_DATASET_ID,
        tableId: BIGQUERY_BOOKINGS_TABLE, fields: BOOKING_TABLE_FIELDS.filter((field) => !LATER_BOOKING_COLUMNS.includes(field.name)), reviewedPaid: true,
      });
      let calendarSync;
      try {
        calendarSync = await syncWixCalendar();
      } catch (error) {
        console.error('Wix import saved, but Calendar sync failed:', error);
        calendarSync = { synced: 0, pending: null, errors: [{ bookingId: '', message: error.message || 'Calendar sync failed.' }] };
      }
      return res.status(200).json({ ...prepared.summary, ...counts, existing: prepared.bookings.length - counts.imported - counts.updated, calendarSync });
    }
    if (view === 'wix-contacts' || view === 'wix-contacts-import') {
      if ((view === 'wix-contacts' && req.method !== 'GET') || (view === 'wix-contacts-import' && req.method !== 'POST')) {
        return res.status(405).json({ message: 'Method Not Allowed' });
      }
      const prepared = view === 'wix-contacts-import' ? prepareWixContacts(req.body?.csv) : null;
      if (prepared && req.body?.preview === true) {
        return res.status(200).json({ ...prepared.summary, sample: prepared.contacts.slice(0, 5) });
      }
      if (prepared && !prepared.contacts.length) {
        return res.status(400).json({ message: 'No valid contacts to import. Correct the skipped rows and preview again.', ...prepared.summary });
      }
      const store = createWixContactStore(getBigQueryClient(), {
        projectId: BIGQUERY_PROJECT_ID,
        datasetId: BIGQUERY_DATASET_ID,
        tableId: process.env.BIGQUERY_WIX_CONTACTS_TABLE || 'wix_contacts',
        forbiddenTables: [
          BIGQUERY_BOOKINGS_TABLE, BIGQUERY_PATIENT_HISTORY_TABLE, BIGQUERY_PATIENT_HISTORY_MIGRATIONS_TABLE,
          BIGQUERY_SQUARE_PAYMENTS_TABLE, BIGQUERY_CAMPAIGN_LOG_TABLE, BIGQUERY_CAMPAIGN_RECIPIENTS_TABLE,
          ...Object.values(LOYALTY_TABLE_NAMES),
        ],
      });
      if (!prepared) {
        return res.status(200).json(await store.list({
          search: req.query?.search || '',
          offset: Number(req.query?.offset || 0),
        }));
      }
      const imported = await store.importContacts(prepared.contacts);
      return res.status(200).json({ ...prepared.summary, imported, existing: prepared.contacts.length - imported });
    }
    if (['business-profile', 'appointment-config-migrate', 'branches', 'services', 'therapists', 'therapist-account-status', 'mark-paid', 'issue-receipt', 'complete-booking-details', 'delete-booking', 'delete-patient-history', 'appointment-note', 'campaign-audience', 'campaign-generate', 'campaign-send', 'loyalty-settings', 'loyalty-migrate', 'loyalty-member', 'loyalty-gold-cards', 'loyalty-gold-card-lost', 'loyalty-remove-member', 'loyalty-remove-company', 'loyalty-clear-ledger', 'loyalty-payment', 'loyalty-topup', 'loyalty-award', 'loyalty-redeem', 'loyalty-set-primary-contact', 'company-portal-signup', 'company-portal-bulk-signup', 'company-join-signup', 'company-portal-link', 'square-create-checkout', 'cancel-booking', 'reschedule-booking', 'unavailability', 'unavailability-delete', 'review-request-send', 'appointment-alerts-send', 'reassign-therapist', 'couple-pair'].includes(view) && req.method === 'POST' && !isSameOriginRequest(req)) {
      return res.status(403).json({ message: 'Profile update origin is not allowed' });
    }

    const auth = new google.auth.GoogleAuth({
      credentials: {
        client_email: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
        private_key: process.env.GOOGLE_PRIVATE_KEY?.replace(/\\n/g, '\n'),
      },
      scopes: [
        'https://www.googleapis.com/auth/spreadsheets',
        'https://www.googleapis.com/auth/calendar',
      ],
    });

    const sheets = google.sheets({ version: 'v4', auth });
    const calendarApi = google.calendar({ version: 'v3', auth });
    if (view === 'therapist-name-merge') {
      if (!['GET', 'POST'].includes(req.method)) return res.status(405).json({ message: 'Method Not Allowed' });
      if (req.method === 'POST' && !isSameOriginRequest(req)) return res.status(403).json({ message: 'Request origin is not allowed' });
      const bigquery = getBigQueryClient();
      const [bookingResult, therapists, mappings] = await Promise.all([
        bqFetchBookingRows(bigquery), getTherapists(sheets),
        getTherapistAliases(sheets),
      ]);
      const rows = (bookingResult.data.values || []).filter((row) => row[0] && row[0] !== 'Booking ID');
      if (req.method === 'GET') {
        return res.status(200).json({
          names: [...new Set([...rows.map((row) => row[6]).filter(Boolean), ...therapists.map((therapist) => therapist.name), ...mappings.map((mapping) => mapping.sourceName)])].sort(),
          mappings,
        });
      }
      const accountMetadata = await sheets.spreadsheets.get({ spreadsheetId: PATIENT_HISTORY_SPREADSHEET_ID, fields: 'sheets.properties' });
      const accountRows = (accountMetadata.data.sheets || []).some((item) => item.properties?.title === 'TherapistAccounts')
        ? (await sheets.spreadsheets.values.get({ spreadsheetId: PATIENT_HISTORY_SPREADSHEET_ID, range: 'TherapistAccounts!A:F' })).data.values || []
        : [];
      const accounts = [...getTherapistAccounts(), ...accountRows.slice(1).map((row) => ({ name: row[2] || '' }))];
      const plan = planTherapistRename(rows, therapists, accounts, mappings, req.body?.sourceName, req.body?.targetId);
      if (req.body?.targetName !== plan.target.name) return res.status(409).json({ message: 'The destination therapist changed. Reload Staff before merging.' });
      if (req.body?.preview === true) {
        return res.status(200).json({
          sourceName: plan.sourceName, targetName: plan.target.name, bookings: plan.bookings.length,
          linkedEvents: plan.bookings.filter(({ row }) => row[16]).length,
          issuedReceipts: plan.bookings.filter(({ row }) => row[18]).length,
        });
      }
      if (req.body?.confirm !== true) return res.status(400).json({ message: 'Preview and confirm the historical therapist merge before applying it.' });
      await saveAppointmentTherapistAlias(sheets, plan, dashboardSession.email);
      const result = await renameTherapistBookingBatch(plan, {
        calendar: calendarApi, primaryCalendarId: PRIMARY_CALENDAR_ID,
        updateBooking: (row, fields) => bqUpdateBookingFields(bigquery, row[0], fields, null, row),
      });
      if (result.updated || result.remaining) return res.status(200).json({ ...result, done: false });
      const calendarIds = [...new Set([PRIMARY_CALENDAR_ID, ...rows.map((row) => row[15]).filter(Boolean)])].sort();
      const index = req.body?.calendarCursor?.index ?? 0;
      const pageToken = req.body?.calendarCursor?.pageToken;
      if (!Number.isSafeInteger(index) || index < 0 || index >= calendarIds.length ||
          (pageToken !== undefined && (typeof pageToken !== 'string' || pageToken.length > 2000))) {
        return res.status(400).json({ message: 'Invalid Calendar merge cursor. Preview and retry the merge.' });
      }
      const page = await calendarApi.events.list({
        calendarId: calendarIds[index], maxResults: 20, pageToken, showDeleted: false,
      }, { timeout: 10000, retry: false });
      let calendarUpdated = 0;
      for (const event of page.data.items || []) {
        if (event.status === 'cancelled') continue;
        const description = String(event.description || '');
        const currentName = getTherapistFromDescription(description);
        const nextName = renameTherapistLabel(currentName, plan.sourceName, plan.target.name);
        if (nextName === currentName) continue;
        if (currentName !== plan.sourceName && renameTherapistLabel(currentName, plan.target.name, '') !== currentName) {
          return res.status(409).json({ message: `Calendar event ${event.id} already includes the destination therapist. Review its couple assignment manually.` });
        }
        await calendarApi.events.patch({
          calendarId: calendarIds[index], eventId: event.id, sendUpdates: 'none',
          requestBody: { description: description.replace(/^Therapist:\s*.*$/m, `Therapist: ${nextName}`) },
        }, { timeout: 10000, retry: false, headers: { 'If-Match': event.etag } });
        calendarUpdated += 1;
      }
      const nextCursor = page.data.nextPageToken ? { index, pageToken: page.data.nextPageToken }
        : index + 1 < calendarIds.length ? { index: index + 1 } : null;
      if (nextCursor) return res.status(200).json({ ...result, calendarUpdated, calendarCursor: nextCursor, done: false });
      const migratedAppointmentConfig = await readAppointmentConfigStatus(getBigQueryClient());
      if (migratedAppointmentConfig) {
        const [blocks, therapists] = await Promise.all([getUnavailabilityBlocks(sheets), getTherapists(sheets)]);
        const nextBlocks = blocks.map((block) => block.scope === 'therapist' &&
          block.therapistName.trim().toLowerCase() === plan.sourceName.toLowerCase()
          ? { ...block, therapistName: plan.target.name } : block);
        const nextTherapists = therapists.map((therapist) =>
          therapist.name.trim().toLowerCase() === plan.sourceName.toLowerCase() &&
          String(therapist.id) !== String(plan.target.id)
            ? { ...therapist, active: false } : therapist,
        );
        if (nextBlocks.some((block, index) => block.therapistName !== blocks[index].therapistName)) {
          await writeAppointmentConfig(getBigQueryClient(), 'unavailability', nextBlocks);
        }
        const inactiveCount = therapists.filter((therapist, index) =>
          therapist.active !== nextTherapists[index].active,
        ).length;
        if (inactiveCount) await saveTherapists(sheets, nextTherapists);
        return res.status(200).json({ ...result, calendarUpdated, staffRecords: inactiveCount, done: true });
      }
      const metadata = await sheets.spreadsheets.get({ spreadsheetId: process.env.GOOGLE_SPREADSHEET_ID, fields: 'sheets.properties' });
      const titles = new Set((metadata.data.sheets || []).map((item) => item.properties?.title));
      const updates = [];
      if (titles.has('Unavailability')) {
        const blocks = (await sheets.spreadsheets.values.get({ spreadsheetId: process.env.GOOGLE_SPREADSHEET_ID, range: 'Unavailability!A:J' })).data.values || [];
        blocks.forEach((row, rowIndex) => {
          if (rowIndex && row[1] === 'therapist' && String(row[3]).trim().toLowerCase() === plan.sourceName.toLowerCase()) {
            updates.push({ range: `Unavailability!D${rowIndex + 1}`, values: [[plan.target.name]] });
          }
        });
      }
      const roster = (await sheets.spreadsheets.values.get({ spreadsheetId: process.env.GOOGLE_SPREADSHEET_ID, range: 'Therapists!A2:J' })).data.values || [];
      roster.forEach((row, rowIndex) => {
        if (String(row[1]).trim().toLowerCase() === plan.sourceName.toLowerCase() && String(row[0]) !== String(plan.target.id)) {
          updates.push({ range: `Therapists!I${rowIndex + 2}`, values: [['FALSE']] });
        }
      });
      if (updates.length) await sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: process.env.GOOGLE_SPREADSHEET_ID, requestBody: { valueInputOption: 'RAW', data: updates },
      });
      return res.status(200).json({ ...result, calendarUpdated, staffRecords: updates.length, done: true });
    }
    if (view === 'customer-search') {
      if (req.method !== 'GET') return res.status(405).json({ message: 'Method Not Allowed' });
      const bigquery = getBigQueryClient();
      const branchNames = await getDashboardBranchNames(sheets, dashboardSession);
      const result = await searchBookingCustomers(bigquery, {
        projectId: BIGQUERY_PROJECT_ID, datasetId: BIGQUERY_DATASET_ID, tableId: BIGQUERY_BOOKINGS_TABLE,
        wixContactsTableId: process.env.BIGQUERY_WIX_CONTACTS_TABLE || 'wix_contacts',
        branchNames, search: req.query?.search, includeNameVariants: req.query?.includeNameVariants === 'true',
      });
      if (req.query?.includeMembership === 'true') {
        const emails = [...new Set(result.customers.map((customer) => normalizeLoyaltyEmail(customer.email)).filter(Boolean))];
        let plans = new Map();
        let lookupFailed = false;
        if (emails.length) {
          try {
            await ensureLoyaltyTables(bigquery);
            const [members] = await bigquery.query({
              query: `SELECT LOWER(TRIM(email)) AS email, LOWER(TRIM(membership_type)) AS membership_type
                FROM ${loyaltyTableRef('LoyaltyMembers')}
                WHERE LOWER(TRIM(email)) IN UNNEST(@emails)
                QUALIFY ROW_NUMBER() OVER (PARTITION BY LOWER(TRIM(email)) ORDER BY row_index) = 1`,
              params: { emails },
            });
            plans = new Map(members.map((member) => [member.email, member.membership_type]));
          } catch (error) {
            console.error('Customer membership lookup failed:', error.message || error);
            lookupFailed = true;
          }
        }
        result.customers = result.customers.map((customer) => {
          const email = normalizeLoyaltyEmail(customer.email);
          const plan = plans.get(email);
          return {
            ...customer,
            membershipPlan: !email ? 'no-email' : lookupFailed ? 'unavailable' :
              ['gold', 'platinum'].includes(plan) ? plan : 'none',
          };
        });
      }
      return res.status(200).json(result);
    }
    if (view === 'customer-profile') {
      if (!['owner', 'branch_manager', 'branch_receptionist'].includes(dashboardSession?.role)) {
        return res.status(403).json({ message: 'A branch manager, receptionist or owner sign-in is required.' });
      }
      if (!['GET', 'POST'].includes(req.method)) return res.status(405).json({ message: 'Method Not Allowed' });
      const source = req.method === 'POST' ? req.body : req.query;
      const identity = customerIdentity(source);
      const bigquery = getBigQueryClient();
      const result = await bqFetchBookingRows(bigquery);
      const rows = result.data.values || [];
      const branches = await getDashboardBranchNames(sheets, dashboardSession);
      if (!customerProfileAccess(rows, identity, branches)) return res.status(403).json({ message: 'This customer is outside your assigned branch access.' });
      await ensureCustomerProfiles(bigquery);
      if (req.method === 'POST') {
        if (typeof source.note !== 'string' || source.note.length > 2000 || typeof source.active !== 'boolean' || typeof source.version !== 'string') {
          return res.status(400).json({ message: 'Enter a memo of up to 2000 characters and choose whether it is active.' });
        }
        const note = source.note.trim();
        if (source.active && !note) return res.status(400).json({ message: 'Enter a memo before activating it.' });
        const version = crypto.randomUUID();
        try {
          await bigquery.query({
            query: `BEGIN TRANSACTION;
              ASSERT (SELECT COUNT(*) FROM ${customerProfilesTableRef()} WHERE identity = @identity) <= 1 AS 'Duplicate customer profiles';
              ASSERT COALESCE((SELECT version FROM ${customerProfilesTableRef()} WHERE identity = @identity), '') = @expectedVersion AS 'Customer memo changed';
              INSERT INTO ${customerMemoHistoryTableRef()} (identity, note, removed_at, removed_by)
                SELECT identity, note, @updatedAt, @updatedBy FROM ${customerProfilesTableRef()}
                WHERE identity = @identity AND active = TRUE AND @active = FALSE AND TRIM(note) != '';
              MERGE ${customerProfilesTableRef()} AS target USING (SELECT @identity AS identity) AS source
              ON target.identity = source.identity
              WHEN MATCHED THEN UPDATE SET note = @note, active = @active, version = @version, updated_at = @updatedAt, updated_by = @updatedBy
              WHEN NOT MATCHED THEN INSERT (identity, note, active, version, updated_at, updated_by)
                VALUES (@identity, @note, @active, @version, @updatedAt, @updatedBy);
              COMMIT TRANSACTION;`,
            params: { identity, note, active: source.active, version, expectedVersion: source.version, updatedAt: new Date().toISOString(), updatedBy: dashboardSession.email || '' },
          });
        } catch (error) {
          if (String(error.message).includes('Customer memo changed')) return res.status(409).json({ message: 'The customer memo changed. Reload the profile before saving.' });
          throw error;
        }
        return res.status(200).json({ note, active: source.active, version });
      }
      const [profiles] = await bigquery.query({
        query: `SELECT note, active, version FROM ${customerProfilesTableRef()} WHERE identity = @identity LIMIT 2`,
        params: { identity },
      });
      if (profiles.length > 1) throw new Error('Duplicate customer profiles require administrator attention.');
      const profile = profiles[0];
      let memoHistory = [];
      if (source.includeMemoHistory === 'true') {
        [memoHistory] = await bigquery.query({
          query: `SELECT note, removed_at, removed_by FROM ${customerMemoHistoryTableRef()} WHERE identity = @identity ORDER BY removed_at DESC`,
          params: { identity },
        });
      }
      const statement = customerStatement(rows, source, branches);
      return res.status(200).json({
        note: profile?.note || '', active: profile?.active === true, version: profile?.version || '',
        memoHistory,
        visits: pastProfileVisits(statement.visits, CALENDAR_TIME_ZONE),
        currentYear: Number(new Intl.DateTimeFormat('en-CA', { timeZone: CALENDAR_TIME_ZONE, year: 'numeric' }).format(new Date())),
      });
    }
    if (view === 'customer-statement' || view === 'customer-statement-email') {
      const sending = view === 'customer-statement-email';
      if (req.method !== (sending ? 'POST' : 'GET')) return res.status(405).json({ message: 'Method Not Allowed' });
      if (sending && !isSameOriginRequest(req)) return res.status(403).json({ message: 'Request origin is not allowed' });
      const source = sending ? req.body : req.query;
      let statement;
      try {
        const result = await bqFetchBookingRows(getBigQueryClient());
        statement = customerStatement(result.data.values || [], { email: source?.email, phone: source?.phone }, await getDashboardBranchNames(sheets, dashboardSession));
      } catch (error) {
        return res.status(error.statusCode || 500).json({ message: error.message });
      }
      const businessProfile = await getBusinessProfile(sheets);
      if (!sending) {
        // Loyalty, marketing and review-request status is a convenience summary; the statement must still load without it.
        const engagement = { loyalty: '', marketing: '', reviewRequestedAt: '' };
        const key = String(statement.email || '').trim().toLowerCase();
        if (key) {
          const [members, contacts, reviews] = await Promise.allSettled([
            bqLoyaltyValuesGet('LoyaltyMembers!A:K'), getMarketingContactRows(sheets), getReviewRequestRows(sheets),
          ]);
          if (members.status === 'fulfilled') {
            const member = (members.value.data.values || []).slice(1).find((row) => String(row[0] || '').trim().toLowerCase() === key);
            if (member) engagement.loyalty = String(member[5] || 'Member');
          }
          if (contacts.status === 'fulfilled') {
            const statuses = contacts.value.filter((row) => String(row[0] || '').trim().toLowerCase() === key)
              .map((row) => String(row[2] || '').trim().toLowerCase());
            if (statuses.includes('unsubscribed')) engagement.marketing = 'unsubscribed';
            else if (statuses.includes('subscribed')) engagement.marketing = 'subscribed';
          }
          if (reviews.status === 'fulfilled') {
            const sent = reviews.value.filter((row) => String(row[0] || '').trim().toLowerCase() === key).map((row) => String(row[3] || '')).sort();
            engagement.reviewRequestedAt = sent.at(-1) || '';
          }
        }
        return res.status(200).json({ statement, businessProfile, engagement });
      }
      if (!statement.email) return res.status(400).json({ message: 'The customer needs an email address to receive the summary.' });
      if (!statement.visits.length) return res.status(404).json({ message: 'No visits were found for this customer.' });
      const content = statementEmail(statement, businessProfile);
      await sendGmailMessage(createGmailApi(), { userId: 'me', requestBody: { raw: Buffer.from(statementMimeMessage({
        from: GOOGLE_GMAIL_SENDER_EMAIL, to: statement.email, ...content, boundary: `statement_${crypto.randomBytes(12).toString('hex')}`,
      })).toString('base64url') } });
      return res.status(200).json({ sent: true, email: statement.email, visits: statement.visits.length });
    }
    if (view === 'booking-note') {
      res.setHeader('Cache-Control', 'no-store');
      if (req.method !== 'POST') return res.status(405).json({ message: 'Method Not Allowed' });
      if (!dashboardSession) return res.status(401).json({ message: 'Dashboard sign-in required' });
      if (!isSameOriginRequest(req)) return res.status(403).json({ message: 'Request origin is not allowed' });
      const bookingId = String(req.body?.bookingId || '').trim();
      if (!bookingId || bookingId.length > 100) return res.status(400).json({ message: 'A valid booking ID is required.' });
      if (typeof req.body?.note !== 'string') return res.status(400).json({ message: 'Enter an internal booking note, or leave it empty to clear it.' });
      const note = validateBookingNote(req.body.note);
      if (typeof req.body?.expectedNote !== 'string') return res.status(400).json({ message: 'Refresh the booking note before saving.' });
      const bigquery = getBigQueryClient();
      const result = await bqFetchBookingRows(bigquery);
      const row = result.data.values.find((candidate) => candidate[0] === bookingId && candidate[0] !== 'Booking ID');
      if (!row) return res.status(404).json({ message: 'Booking was not found.' });
      const allowedBranches = await getDashboardBranchNames(sheets, dashboardSession);
      if (allowedBranches && !allowedBranches.has(String(row[4] || '').trim().toLowerCase())) {
        return res.status(403).json({ message: 'This booking is outside your assigned branch access.' });
      }
      const expectedNote = req.body.expectedNote;
      if (String(row[28] || '') !== expectedNote) return res.status(409).json({ message: 'The booking note changed. Refresh the appointment before saving.' });
      await bigquery.query({
        query: `BEGIN TRANSACTION;
          ASSERT (SELECT COUNT(*) FROM ${bookingsTableRef()} WHERE booking_id = @bookingId AND COALESCE(booking_note, '') = @expectedNote) = 1 AS 'Booking note changed; refresh and retry';
          UPDATE ${bookingsTableRef()} SET booking_note = @note WHERE booking_id = @bookingId;
          COMMIT TRANSACTION;`,
        params: { bookingId, expectedNote, note },
      });
      return res.status(200).json({ bookingId, bookingNote: note });
    }

    if (view === 'customer-visits-bulk') {
      if (req.method !== 'POST') return res.status(405).json({ message: 'Method Not Allowed' });
      const { action, confirmed, email, phone, bookingIds } = req.body || {};
      if (!['check-in', 'mark-paid'].includes(action) || confirmed !== true) {
        return res.status(400).json({ message: 'Choose and confirm the bulk action.' });
      }
      if (!Array.isArray(bookingIds) || !bookingIds.length || bookingIds.length > 2000 ||
          bookingIds.some((id) => typeof id !== 'string' || !id.trim() || id.length > 100)) {
        return res.status(400).json({ message: 'Reload the visit history and select valid visits.' });
      }
      const selectedIds = new Set(bookingIds);
      const bigquery = getBigQueryClient();
      const result = await bqFetchBookingRows(bigquery);
      const rows = result.data.values || [];
      const branches = await getDashboardBranchNames(sheets, dashboardSession);
      const statement = customerStatement(rows, { email, phone }, branches);
      const rowsById = new Map(rows.map((row) => [String(row[0]), row]));
      const now = new Date();
      const failures = [];
      let updated = 0, skipped = 0;
      for (const visit of statement.visits) {
        if (!selectedIds.has(String(visit.bookingId))) continue;
        selectedIds.delete(String(visit.bookingId));
        const row = rowsById.get(String(visit.bookingId));
        if (!isPastStatementVisit(visit, CALENDAR_TIME_ZONE, now) || row[18] ||
            (action === 'check-in' ? row[29] : !(Number(row[11]) > 0) || Number(row[10]) + 0.005 >= Number(row[11]))) {
          skipped++;
          continue;
        }
        try {
          if (action === 'mark-paid' && (visit.package || /"packageUsage"\s*:/.test(String(row[14] || '')) || historicalPackageVisit(row[0], row[5], row[14]))) {
            skipped++;
            continue;
          }
          const staff = dashboardSession.name || dashboardSession.email;
          const audit = action === 'check-in'
            ? `Historical check-in confirmed by ${dashboardSession.email} at ${now.toISOString()}.`
            : `Historical payment in full confirmed by ${dashboardSession.email} at ${now.toISOString()}.`;
          const fields = { statusNotes: `${row[25] || ''}${row[25] ? '\n' : ''}${audit}` };
          if (action === 'check-in') {
            fields.checkedInAt = now.toISOString();
            fields.checkedInBy = staff;
          } else {
            const total = Number(row[11]);
            const discount = bookingDiscount(row);
            fields.paidAmount = total;
            if (discount) fields.receiptReconciliation = JSON.stringify({ ...discount, adjustedPaid: total, originalPaid: discount.originalTotal });
          }
          await bqUpdateBookingFields(bigquery, String(visit.bookingId), fields, null, row);
          updated++;
        } catch (error) {
          console.error('Customer visit bulk update failed:', error);
          failures.push({ bookingId: visit.bookingId, message: error.message || 'Update failed.' });
        }
      }
      skipped += selectedIds.size;
      return res.status(200).json({ updated, skipped, failures });
    }

    if (view === 'check-in') {
      if (req.method !== 'POST') return res.status(405).json({ message: 'Method Not Allowed' });
      const bookingId = String(req.body?.bookingId || '').trim();
      if (!bookingId || bookingId.length > 100) return res.status(400).json({ message: 'A valid booking ID is required.' });
      if (typeof req.body?.checkedIn !== 'boolean') return res.status(400).json({ message: 'Choose whether to check the client in or undo the check-in.' });
      const bigquery = getBigQueryClient();
      await ensureBookingsTable(bigquery);
      const [records] = await bigquery.query({
        query: `SELECT * FROM ${bookingsTableRef()} WHERE booking_id = @id ORDER BY created_at ASC`,
        params: { id: bookingId },
      });
      const row = records.map(bookingRowArrayFromRecord).find((candidate) => candidate[0] === bookingId && candidate[0] !== 'Booking ID');
      if (!row) return res.status(404).json({ message: 'Booking was not found.' });
      const allowedBranches = await getDashboardBranchNames(sheets, dashboardSession);
      if (allowedBranches && !allowedBranches.has(String(row[4] || '').trim().toLowerCase())) {
        return res.status(403).json({ message: 'This booking is outside your assigned branch access.' });
      }
      const currentCheckIn = String(row[29] || '');
      if (req.body.checkedIn && currentCheckIn) {
        return res.status(200).json({ bookingId, checkedInAt: currentCheckIn, checkedInBy: row[30] || '', alreadyCheckedIn: true });
      }
      if (!req.body.checkedIn && !currentCheckIn) {
        return res.status(200).json({ bookingId, checkedInAt: '', checkedInBy: '', alreadyCheckedIn: false });
      }
      if (req.body.checkedIn && ['Cancelled', 'No Show'].includes(String(row[24] || ''))) {
        return res.status(409).json({ message: 'Cancelled or no-show appointments cannot be checked in.' });
      }
      if (!req.body.checkedIn && row[18]) {
        return res.status(409).json({ message: 'A receipt has been issued for this appointment, so its check-in cannot be undone.' });
      }
      const now = new Date().toISOString();
      const staffName = dashboardSession.name || dashboardSession.email;
      const checkedInAt = req.body.checkedIn ? now : '';
      const checkedInBy = req.body.checkedIn ? staffName : '';
      const auditNote = req.body.checkedIn
        ? `Checked in by ${dashboardSession.email} at ${now}.`
        : `Check-in from ${currentCheckIn} undone by ${dashboardSession.email} at ${now}.`;
      await bigquery.query({
        query: `BEGIN TRANSACTION;
          ASSERT (SELECT COUNT(*) FROM ${bookingsTableRef()} WHERE booking_id = @bookingId AND COALESCE(checked_in_at, '') = @expectedCheckIn) = 1 AS 'Check-in changed; refresh and retry';
          UPDATE ${bookingsTableRef()} SET checked_in_at = @checkedInAt, checked_in_by = @checkedInBy, status_notes = @statusNotes WHERE booking_id = @bookingId;
          COMMIT TRANSACTION;`,
        params: {
          bookingId, expectedCheckIn: currentCheckIn, checkedInAt, checkedInBy,
          statusNotes: `${row[25] || ''}${row[25] ? '\n' : ''}${auditNote}`,
        },
      });
      return res.status(200).json({ bookingId, checkedInAt, checkedInBy, alreadyCheckedIn: false });
    }

    if (req.method === 'POST' && view === 'dashboard-user') {
      if (!isSameOriginRequest(req)) return res.status(403).json({ message: 'Dashboard user request origin is not allowed' });
      const email = String(req.body?.email || '').trim().toLowerCase();
      const name = String(req.body?.name || '').trim();
      const password = String(req.body?.password || '');
      const role = String(req.body?.role || '');
      const receivesAlerts = req.body?.receivesAlerts === undefined ? true : req.body.receivesAlerts;
      const branchIds = Array.isArray(req.body?.branchIds) ? [...new Set(req.body.branchIds.map(String))] : [];
      if (!/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(email) || email === OWNER_ADMIN_EMAIL) {
        return res.status(400).json({ message: 'Enter a valid staff email different from the configured owner email.' });
      }
      if (!name || name.length > 120 || password.length < 12 || password.length > 1024) {
        return res.status(400).json({ message: 'Enter a name and a unique password of at least 12 characters.' });
      }
      if (!['owner', 'branch_manager', 'branch_receptionist'].includes(role)) {
        return res.status(400).json({ message: 'Choose a valid dashboard role.' });
      }
      if (typeof receivesAlerts !== 'boolean') {
        return res.status(400).json({ message: 'Choose a valid staff alert preference.' });
      }
      if (role !== 'owner' && !branchIds.length) {
        return res.status(400).json({ message: 'Assign at least one branch to branch staff.' });
      }
      const validBranches = await getBranches(sheets);
      if (branchIds.some((id) => !validBranches.some((branch) => String(branch.id) === id))) {
        return res.status(400).json({ message: 'One or more assigned branches do not exist.' });
      }
      const bigquery = getBigQueryClient();
      await ensureDashboardAuthTables(bigquery);
      const [existing] = await bigquery.query({
        query: `SELECT id FROM ${dashboardUsersTableRef()} WHERE LOWER(email) = @email LIMIT 1`,
        params: { email },
      });
      if (existing.length) return res.status(409).json({ message: 'A dashboard account already exists for this email.' });
      const id = crypto.randomUUID();
      const timestamp = new Date().toISOString();
      await bigquery.query({
        query: `INSERT INTO ${dashboardUsersTableRef()} (id, email, name, password_hash, role, branch_ids, status, receives_alerts, created_at, updated_at) VALUES (@id, @email, @name, @password_hash, @role, @branch_ids, 'active', @receives_alerts, @created_at, @updated_at)`,
        params: {
          id, email, name, password_hash: hashPassword(password), role,
          branch_ids: JSON.stringify(branchIds), receives_alerts: receivesAlerts,
          created_at: timestamp, updated_at: timestamp,
        },
      });
      return res.status(201).json({ user: { id, email, name, role, branchIds, status: 'active', receivesAlerts } });
    }

    if (req.method === 'GET' && view === 'business-name') {
      res.setHeader('Cache-Control', 'no-store');
      const businessProfile = await getBusinessProfile(sheets);
      return res.status(200).json({
        businessName: businessProfile.businessName,
        photoUrl: businessProfile.photoUrl,
        collectPatientHistoryOnBooking: String(businessProfile.collectPatientHistoryOnBooking) === 'true',
      });
    }

    if (req.method === 'GET' && view === 'square-config') {
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({ enabled: isSquareConfigured() });
    }

    if (req.method === 'GET' && view === 'google-reviews') {
      res.setHeader('Cache-Control', 'no-store');
      if (!isGoogleReviewsConfigured()) {
        return res.status(200).json({ enabled: false });
      }
      const reviews = await fetchGoogleReviews({ force: req.query?.refresh === '1' });
      return res.status(200).json({ enabled: true, ...reviews });
    }

    if (req.method === 'GET' && view === 'review-request-audience') {
      res.setHeader('Cache-Control', 'no-store');
      if (!isGoogleReviewsConfigured()) {
        return res.status(200).json({ enabled: false, candidates: [] });
      }
      const bigquery = getBigQueryClient();
      const [{ candidates, stats }, businessProfile] = await Promise.all([
        collectReviewRequestCandidates(sheets, bigquery),
        getBusinessProfile(sheets),
      ]);
      const sendBlockReason = getCampaignSendBlockReason(businessProfile);
      let engagement = [];
      let trackingError = '';
      try {
        engagement = await getCustomerEmailStore().readReviewEngagement(candidates.map((candidate) => candidate.email));
      } catch (error) {
        console.error('Review request engagement read failed:', error.message || error);
        trackingError = 'Review email tracking is unavailable. Customer search and sending are still available.';
      }
      return res.status(200).json({
        enabled: true,
        candidates: candidates.map((candidate) => reviewEngagementForCustomer(candidate, engagement)),
        trackingError,
        fetchedAt: new Date().toISOString(),
        stats,
        cooldownDays: REVIEW_REQUEST_COOLDOWN_DAYS,
        lookbackDays: REVIEW_REQUEST_LOOKBACK_DAYS,
        senderEmail: MARKETING_SENDER_EMAIL,
        sendReady: !sendBlockReason,
        sendBlockReason,
      });
    }

    if (req.method === 'POST' && view === 'review-request-send') {
      if (!isGoogleReviewsConfigured()) {
        return res.status(409).json({ message: 'Connect Google Reviews before sending review requests.' });
      }
      const requested = Array.isArray(req.body?.emails) ? req.body.emails : [];
      const selected = new Set(
        requested.map((value) => String(value || '').trim().toLowerCase()).filter(Boolean),
      );
      if (!selected.size) {
        return res.status(400).json({ message: 'Select at least one customer to ask for a review.' });
      }
      const bigquery = getBigQueryClient();
      const [{ candidates }, businessProfile, reviews] = await Promise.all([
        collectReviewRequestCandidates(sheets, bigquery),
        getBusinessProfile(sheets),
        fetchGoogleReviews(),
      ]);
      const sendBlockReason = getCampaignSendBlockReason(businessProfile);
      if (sendBlockReason) return res.status(409).json({ message: sendBlockReason });
      // Only addresses that are still valid past visitors and not unsubscribed
      // may be emailed, regardless of what the client submitted.
      const recipients = candidates.filter((candidate) => selected.has(candidate.email) && !candidate.unsubscribed);
      if (!recipients.length) {
        return res.status(409).json({ message: 'None of the selected customers can be emailed right now. Refresh the list and try again.' });
      }
      const gmail = createGmailApi();
      const requestedAt = new Date().toISOString();
      const results = { sent: 0, failed: 0 };
      const trackingWarnings = [];
      const logged = [];
      for (const candidate of recipients) {
        try {
          let tracking = null;
          try {
            const prepared = createEmailTracking(getConfirmAttendanceUrl(req, candidate.bookingId));
            await getCustomerEmailStore().prepare(prepared.token, requestedAt);
            tracking = prepared;
          } catch (error) {
            console.error('Review request tracking preparation failed:', error.message || error);
          }
          const delivery = await sendReviewRequestEmail(gmail, { candidate, reviewUrl: reviews.reviewUrl, businessProfile, trackingUrl: tracking?.url || '' });
          results.sent += 1;
          logged.push({ email: candidate.email, name: candidate.name, bookingId: candidate.bookingId, requestedAt });
          if (tracking) {
            try {
              await getCustomerEmailStore().recordSent(tracking.token, delivery.messageId, {
                id: candidate.bookingId, email: candidate.email, branchName: candidate.branchName,
              }, delivery.subject, requestedAt);
            } catch (error) {
              console.error('Review request tracking log failed:', error.message || error);
              trackingWarnings.push(candidate.email);
            }
          } else trackingWarnings.push(candidate.email);
        } catch (error) {
          results.failed += 1;
          console.error('Review request delivery failed:', error.message || error);
        }
      }
      let logError = '';
      try {
        await recordReviewRequests(sheets, logged);
      } catch (error) {
        console.error('Review request log write failed:', error.message || error);
        logError = 'Review emails were sent, but the request log could not be updated. Refresh communication history before sending again.';
      }
      return res.status(200).json({ ...results, skipped: selected.size - recipients.length, trackingWarnings, logError });
    }

    if (req.method === 'GET' && view === 'appointment-alerts-audience') {
      res.setHeader('Cache-Control', 'no-store');
      if (!dashboardSession) return res.status(401).json({ message: 'Dashboard sign-in required' });
      const bigquery = getBigQueryClient();
      const [bookingResult, allowedBranches] = await Promise.all([
        bqFetchBookingRows(bigquery),
        getDashboardBranchNames(sheets, dashboardSession),
      ]);
      const now = new Date();
      const localDateParts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
        timeZone: CALENDAR_TIME_ZONE,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }).formatToParts(now).map((part) => [part.type, part.value]));
      const todayDate = `${localDateParts.year}-${localDateParts.month}-${localDateParts.day}`;
      const nowTimeMinutes = Number(localDateParts.hour) * 60 + Number(localDateParts.minute);

      const rows = bookingResult.data.values || [];
      const audience = collectAppointmentAlertCandidates(rows, {
        todayDate,
        allowedBranches,
        nowTimeMinutes,
      });

      return res.status(200).json(audience);
    }

    if (req.method === 'POST' && view === 'appointment-alerts-send') {
      res.setHeader('Cache-Control', 'no-store');
      if (!dashboardSession) return res.status(401).json({ message: 'Dashboard sign-in required' });
      const requestedIds = Array.isArray(req.body?.bookingIds) ? req.body.bookingIds : [];
      const selectedIds = new Set(
        requestedIds.map((id) => String(id || '').trim()).filter(Boolean),
      );
      if (!selectedIds.size) {
        return res.status(400).json({ message: 'Select at least one appointment to send a reminder.' });
      }

      const bigquery = getBigQueryClient();
      const [result, businessProfile, allowedBranches] = await Promise.all([
        bqFetchBookingRows(bigquery),
        getBusinessProfile(sheets),
        getDashboardBranchNames(sheets, dashboardSession),
      ]);
      const rows = (result.data.values || []).filter((row) => row[0] && row[0] !== 'Booking ID');

      const gmail = createGmailApi();
      const results = { sent: 0, failed: 0, skipped: 0 };
      const trackingWarnings = [];
      const nowIso = new Date().toISOString();

      for (const row of rows) {
        const bookingId = String(row[0] || '').trim();
        if (!selectedIds.has(bookingId)) continue;

        const branch = String(row[4] || '').trim();
        if (allowedBranches && !allowedBranches.has(branch.toLowerCase())) {
          results.skipped += 1;
          continue;
        }

        const status = String(row[24] || '').trim();
        if (status === 'Cancelled' || status === 'No Show') {
          results.skipped += 1;
          continue;
        }

        const email = String(row[3] || '').trim().toLowerCase();
        if (!isValidEmail(email)) {
          results.skipped += 1;
          continue;
        }

        const booking = {
          id: bookingId,
          customerName: String(row[1] || '').trim(),
          phone: String(row[2] || '').trim(),
          email,
          branchName: branch,
          serviceName: String(row[5] || '').trim(),
          therapistName: String(row[6] || '').trim(),
          date: String(row[7] || '').trim(),
          time: normalizeBookingTime(String(row[8] || '').trim()),
          status,
          statusNotes: String(row[25] || '').trim(),
        };

        const manageUrl = getManageBookingUrl(req, bookingId);
        const confirmUrl = getConfirmAttendanceUrl(req, bookingId);

        try {
          let tracking = null;
          try {
            const prepared = createReminderTracking(confirmUrl);
            await getCustomerEmailStore().prepare(prepared.token, nowIso);
            tracking = prepared;
          } catch (error) {
            console.error(`Reminder tracking setup failed for ${bookingId}:`, error.message || error);
          }
          const emailMessage = formatAppointmentReminderEmail({
            booking,
            confirmUrl,
            manageUrl,
            businessProfile,
            senderEmail: GOOGLE_GMAIL_SENDER_EMAIL || businessProfile?.email || 'mythaithaimassage@gmail.com',
            trackingUrl: tracking?.url || '',
          });
          const delivery = await sendGmailMessage(gmail, {
            userId: 'me',
            requestBody: { raw: Buffer.from(emailMessage.raw).toString('base64url') },
          });
          results.sent += 1;
          if (tracking) {
            try {
              await getCustomerEmailStore().recordSent(tracking.token, delivery.data?.id, booking, emailMessage.subject, nowIso);
            } catch (error) {
              console.error(`Reminder tracking log failed for ${bookingId}:`, error.message || error);
              trackingWarnings.push(bookingId);
            }
          } else {
            trackingWarnings.push(bookingId);
          }

          const updatedNotes = buildReminderSentNotes(booking.statusNotes, nowIso);
          await bqUpdateBookingFields(bigquery, bookingId, { statusNotes: updatedNotes });
        } catch (error) {
          results.failed += 1;
          console.error(`Appointment reminder delivery failed for ${bookingId}:`, error.message || error);
        }
      }

      return res.status(200).json({ ...results, trackingWarnings });
    }

    if (view === 'confirm-attendance') {
      res.setHeader('Cache-Control', 'no-store');
      const ref = String(req.query?.ref || req.body?.ref || req.body?.bookingId || '').trim();
      if (!ref) {
        return res.status(400).json({ message: 'Booking reference is required.' });
      }
      const bigquery = getBigQueryClient();
      const result = await bqFetchBookingRows(bigquery);
      const rows = result.data.values || [];
      const row = rows.find((r) => String(r[0] || '').trim() === ref && r[0] !== 'Booking ID');
      if (!row) {
        if (req.method === 'GET' && req.headers.accept?.includes('text/html')) {
          return res.status(404).send(`<!doctype html><html><body style="font-family:sans-serif;padding:40px;text-align:center;"><h2>Booking not found</h2><p>We could not find an appointment with reference <strong>${escapeHtml(ref)}</strong>.</p></body></html>`);
        }
        return res.status(404).json({ message: 'Booking not found.' });
      }

      const status = String(row[24] || '').trim();
      if (status === 'Cancelled') {
        if (req.method === 'GET' && req.headers.accept?.includes('text/html')) {
          return res.status(409).send(`<!doctype html><html><body style="font-family:sans-serif;padding:40px;text-align:center;"><h2>Appointment Cancelled</h2><p>This appointment has already been cancelled.</p></body></html>`);
        }
        return res.status(409).json({ message: 'This appointment has already been cancelled.' });
      }

      const existingNotes = String(row[25] || '').trim();
      if (!isConfirmedOnTime(existingNotes)) {
        const nowIso = new Date().toISOString();
        const updatedNotes = buildConfirmedOnTimeNotes(existingNotes, nowIso);
        await bqUpdateBookingFields(bigquery, ref, { statusNotes: updatedNotes });
      }

      const host = req.headers['x-forwarded-host'] || req.headers.host;
      const protocol = req.headers['x-forwarded-proto'] === 'http' ? 'http' : 'https';
      const portalUrl = host ? `${protocol}://${host}/?confirmed=1&ref=${encodeURIComponent(ref)}` : `/?confirmed=1&ref=${encodeURIComponent(ref)}`;

      if (req.method === 'GET' && req.headers.accept?.includes('text/html')) {
        return res.redirect(302, portalUrl);
      }

      return res.status(200).json({
        success: true,
        confirmed: true,
        bookingId: ref,
        customerName: String(row[1] || ''),
        date: String(row[7] || ''),
        time: String(row[8] || ''),
        message: 'Thank you! Your on-time attendance has been confirmed.',
      });
    }

    if (req.method === 'GET' && view === 'branches') {
      res.setHeader('Cache-Control', 'no-store');
      const { branches: allBranches, source } = await getBranchConfiguration(sheets);
      const branchIds = !dashboardSession || dashboardSession.role === 'owner'
        ? null
        : new Set(dashboardSession.branchIds);
      const branches = allBranches.filter((branch) =>
        !branchIds || branchIds.has(String(branch.id)),
      );
      return res.status(200).json({ branches, source });
    }

    if (req.method === 'GET' && view === 'appointment-config-status') {
      res.setHeader('Cache-Control', 'no-store');
      const migrated = await readAppointmentConfigStatus(getBigQueryClient());
      return res.status(200).json({ source: migrated ? 'bigquery' : 'sheets' });
    }

    if (req.method === 'POST' && view === 'appointment-config-migrate') {
      const bigquery = getBigQueryClient();
      if (await readAppointmentConfigStatus(bigquery)) {
        return res.status(409).json({ message: 'Appointment configuration has already been imported into BigQuery.' });
      }
      const values = await readAppointmentConfigFromSheets(sheets);
      await writeAppointmentConfigMigration(bigquery, values);
      return res.status(200).json({
        source: 'bigquery',
        importedCounts: {
          businessProfile: 1,
          services: values.services.length,
          therapists: values.therapists.length,
          workSchedule: values.work_schedule.length,
          unavailability: values.unavailability.length,
          therapistAliases: values.therapist_aliases.length,
        },
      });
    }

    if (req.method === 'POST' && view === 'branches-migrate') {
      if (!isSameOriginRequest(req)) return res.status(403).json({ message: 'Branch migration request origin is not allowed.' });
      const bigquery = getBigQueryClient();
      const existingBranches = await readBranchConfigFromBigQuery(bigquery);
      if (existingBranches.length) {
        return res.status(409).json({ message: 'Branch settings have already been imported into BigQuery.' });
      }
      const branches = validateBranches(await getBranchesFromSheets(sheets));
      await writeBranchConfigToBigQuery(bigquery, branches);
      return res.status(200).json({ branches, source: 'bigquery', importedCount: branches.length });
    }

    if (req.method === 'POST' && view === 'branches') {
      let branches;
      try {
        branches = validateBranches(req.body?.branches);
      } catch (validationError) {
        return res.status(400).json({ message: validationError.message || 'Unable to save branches' });
      }
      const bigquery = getBigQueryClient();
      if ((await readBranchConfigFromBigQuery(bigquery)).length) {
        await writeBranchConfigToBigQuery(bigquery, branches);
      } else {
        branches = await saveBranches(sheets, branches);
      }
      return res.status(200).json({ branches });
    }

    if (req.method === 'GET' && view === 'services') {
      res.setHeader('Cache-Control', 'no-store');
      const services = (await getServices(sheets)).map((service) =>
        isSessionPackageService(service.name) ? { ...service, active: false } : service);
      return res.status(200).json({ services });
    }

    if (req.method === 'POST' && view === 'services') {
      try {
        const services = await saveServices(sheets, req.body?.services);
        return res.status(200).json({ services });
      } catch (validationError) {
        return res.status(400).json({ message: validationError.message || 'Unable to save services' });
      }
    }

    if (req.method === 'GET' && view === 'therapists') {
      res.setHeader('Cache-Control', 'no-store');
      const branchIds = new Set(dashboardSession?.role === 'owner' ? [] : dashboardSession?.branchIds || []);
      const therapists = (await getTherapists(sheets)).filter((therapist) =>
        !dashboardSession || dashboardSession.role === 'owner'
        || (therapist.branches || []).some((id) => branchIds.has(String(id)))
        || Object.values(therapist.schedule || {}).some((id) => branchIds.has(String(id))),
      );
      return res.status(200).json({ therapists });
    }

    if (req.method === 'POST' && view === 'therapists') {
      try {
        const therapists = await saveTherapists(sheets, req.body?.therapists);
        return res.status(200).json({ therapists });
      } catch (validationError) {
        return res.status(400).json({ message: validationError.message || 'Unable to save therapists' });
      }
    }

    if (view === 'staff-work-schedule') {
      if (!dashboardSession) return res.status(401).json({ message: 'Dashboard sign-in required' });
      if (!['owner', 'branch_manager', 'branch_receptionist'].includes(dashboardSession.role)) {
        return res.status(403).json({ message: 'A branch manager, receptionist or owner sign-in is required.' });
      }
      if (!['GET', 'POST'].includes(req.method)) return res.status(405).json({ message: 'Method Not Allowed' });
      if (req.method === 'POST' && !isSameOriginRequest(req)) return res.status(403).json({ message: 'Request origin is not allowed' });
      const dayDate = String(req.method === 'POST' ? req.body?.date || '' : '');
      const month = String(req.method === 'GET' ? req.query?.month || '' : req.body?.month || dayDate.slice(0, 7));
      const branchId = Number(req.method === 'GET' ? req.query?.branchId : req.body?.branchId);
      if (!validMonth(month) || !Number.isInteger(branchId) || branchId <= 0 ||
          (dayDate && (!validDate(dayDate) || !dayDate.startsWith(`${month}-`)))) {
        return res.status(400).json({ message: 'Choose a valid month and branch.' });
      }
      if (dashboardSession.role !== 'owner' && !dashboardSession.branchIds.includes(String(branchId))) {
        return res.status(403).json({ message: 'This branch is outside your assigned access.' });
      }
      const [branches, allTherapists] = await Promise.all([getBranches(sheets), getTherapists(sheets)]);
      const branch = branches.find((item) => Number(item.id) === branchId && item.active !== false);
      if (!branch) return res.status(404).json({ message: 'Branch was not found or is inactive.' });
      const therapists = allTherapists.filter((item) => item.active !== false &&
        ((item.branches || []).some((id) => Number(id) === branchId) ||
          Object.values(item.schedule || {}).some((id) => Number(id) === branchId)));
      const spreadsheetId = process.env.GOOGLE_SPREADSHEET_ID;
      const currentRows = await getStaffWorkScheduleRows(sheets);
      const monthBranchRows = currentRows.filter((item) =>
        item.date.startsWith(`${month}-`) && item.branchId === branchId &&
        therapists.some((therapist) => Number(therapist.id) === item.therapistId),
      );
      if (req.method === 'GET') {
        res.setHeader('Cache-Control', 'no-store');
        return res.status(200).json({ overrides: monthBranchRows });
      }
      if (dayDate) {
        const raw = req.body?.override;
        const therapistId = Number(req.body?.therapistId ?? raw?.therapistId);
        if (!Number.isInteger(therapistId) || !therapists.some((item) => Number(item.id) === therapistId)) {
          return res.status(400).json({ message: 'Choose an active therapist assigned to this branch.' });
        }
        let savedOverride = null;
        if (raw !== null) {
          const isWorking = raw?.isWorking;
          const startTime = String(raw?.startTime || '');
          const endTime = String(raw?.endTime || '');
          if (Number(raw?.therapistId) !== therapistId || raw?.date !== dayDate || typeof isWorking !== 'boolean' ||
              (raw?.showToPublic !== undefined && typeof raw.showToPublic !== 'boolean') ||
              (isWorking && (minutesOfDay(startTime) === null || minutesOfDay(endTime) === null ||
                minutesOfDay(startTime) >= minutesOfDay(endTime)))) {
            return res.status(400).json({ message: 'The therapist and work hours must be valid for the selected date.' });
          }
          savedOverride = {
            therapistId, date: dayDate, branchId, isWorking,
            startTime: isWorking ? startTime : '',
            endTime: isWorking ? endTime : '',
            showToPublic: raw.showToPublic ?? true,
            updatedBy: dashboardSession.email, updatedAt: new Date().toISOString(),
          };
        }
        const nextRows = currentRows.filter((item) =>
          !(item.date === dayDate && item.branchId === branchId && item.therapistId === therapistId),
        );
        if (savedOverride) nextRows.push(savedOverride);
        await writeStaffWorkScheduleRows(sheets, currentRows, nextRows);
        return res.status(200).json({ override: savedOverride });
      }
      const input = req.body?.overrides;
      if (!Array.isArray(input) || input.length > therapists.length * 31) {
        return res.status(400).json({ message: 'A valid monthly work schedule is required.' });
      }
      const updatedAt = new Date().toISOString();
      const seen = new Set();
      const validated = [];
      for (const raw of input) {
        const therapistId = Number(raw?.therapistId);
        const date = String(raw?.date || '');
        const isWorking = raw?.isWorking;
        const startTime = String(raw?.startTime || '');
        const endTime = String(raw?.endTime || '');
        const key = `${therapistId}:${date}`;
        if (!Number.isInteger(therapistId) || !therapists.some((item) => Number(item.id) === therapistId) ||
            !validDate(date) || !date.startsWith(`${month}-`) || seen.has(key) || typeof isWorking !== 'boolean' ||
            (raw?.showToPublic !== undefined && typeof raw.showToPublic !== 'boolean') ||
            (isWorking && (minutesOfDay(startTime) === null || minutesOfDay(endTime) === null ||
              minutesOfDay(startTime) >= minutesOfDay(endTime)))) {
          return res.status(400).json({ message: 'Each schedule entry must have a valid staff member, date and work time.' });
        }
        seen.add(key);
        validated.push({
          therapistId, date, branchId, isWorking,
          startTime: isWorking ? startTime : '',
          endTime: isWorking ? endTime : '',
          showToPublic: raw.showToPublic ?? true,
          updatedBy: dashboardSession.email, updatedAt,
        });
      }
      const retainedRows = currentRows.filter((item) =>
        !(item.date.startsWith(`${month}-`) && item.branchId === branchId &&
          therapists.some((therapist) => Number(therapist.id) === item.therapistId)),
      );
      const nextRows = [...retainedRows, ...validated];
      await writeStaffWorkScheduleRows(sheets, currentRows, nextRows);
      return res.status(200).json({ overrides: validated });
    }

    if (req.method === 'GET' && view === 'available-therapists') {
      res.setHeader('Cache-Control', 'no-store');
      const staffBooking = req.query?.staffBooking === 'true';
      if (staffBooking && !dashboardSession) {
        return res.status(401).json({ message: 'Your dashboard session has expired. Sign in again to check staff appointment availability.' });
      }
      const publicBooking = !dashboardSession || req.query?.publicBooking === 'true';
      const date = String(req.query?.date || '');
      const branchId = Number(req.query?.branchId);
      const durationMinutes = Number(req.query?.durationMinutes);
      const isRmt = req.query?.isRmt === 'true';
      let requestedTimes;
      try {
        requestedTimes = req.query?.times === undefined
          ? [String(req.query?.time || '')]
          : JSON.parse(String(req.query.times));
        if (!Array.isArray(requestedTimes) || requestedTimes.length === 0 || requestedTimes.length > 100 ||
            !requestedTimes.every((time) => typeof time === 'string')) {
          throw new Error('Invalid appointment times');
        }
        requestedTimes = [...new Set(requestedTimes)];
      } catch {
        return res.status(400).json({ message: 'Choose a valid appointment time.' });
      }
      let timeWindows;
      try {
        timeWindows = requestedTimes.map((time) => ({ time, start: appointmentTimeMinutes(time) }));
        if (staffBooking && !publicBooking) requestedTimes.forEach((time) => validateDashboardAppointmentTime(time, durationMinutes));
      } catch {
        return res.status(400).json({ message: 'Choose a valid appointment time.' });
      }
      if (!validDate(date) || !Number.isInteger(branchId) || branchId <= 0 ||
          !Number.isInteger(durationMinutes) || durationMinutes <= 0 || durationMinutes > 600) {
        return res.status(400).json({ message: 'Choose a valid appointment date, branch and duration.' });
      }
      const [branches, therapists, overrides, blocks, result, profile] = await Promise.all([
        getBranches(sheets),
        getTherapists(sheets),
        getStaffWorkScheduleRows(sheets),
        getUnavailabilityBlocks(sheets),
        bqFetchBookingRows(getBigQueryClient()),
        getBusinessProfile(sheets),
      ]);
      const appointmentGapMinutes = staffBooking && !publicBooking ? 0 : therapistBufferMinutes(profile);
      const noticeMinutes = minimumBookingNoticeMinutes(profile);
      const availabilityNow = Date.now();
      const bookingCutoffsByTime = {};
      const branch = branches.find((item) => Number(item.id) === branchId && item.active !== false);
      if (!branch) return res.status(404).json({ message: 'Branch was not found or is inactive.' });
      if (staffBooking && dashboardSession.role !== 'owner' && !dashboardSession.branchIds.includes(String(branchId))) {
        return res.status(403).json({ message: 'This branch is outside your assigned access.' });
      }
      const unavailableTherapistsByTime = {};
      const rows = result.data.values || [];
      const startIndex = rows[0]?.[0] === 'Booking ID' ? 1 : 0;
      const excludeBookingId = String(req.query?.excludeBookingId || '').trim();
      let excludedEventId = '';
      let correctingCompletedAppointment = false;
      if (excludeBookingId) {
        if (excludeBookingId.length > 100) return res.status(400).json({ message: 'A valid booking reference is required.' });
        if (!dashboardSession) return res.status(403).json({ message: 'Dashboard sign-in is required to exclude an existing booking.' });
        if (dashboardSession.role !== 'owner' && !dashboardSession.branchIds.includes(String(branchId))) {
          return res.status(403).json({ message: 'This branch is outside your assigned access.' });
        }
        const excludedBooking = rows.slice(startIndex).find((row) => String(row[0] || '') === excludeBookingId);
        if (!excludedBooking) return res.status(404).json({ message: 'Booking was not found.' });
        if (excludedBooking[4] !== branch.name && excludedBooking[4] !== branch.address) {
          return res.status(403).json({ message: 'This booking is outside the selected branch.' });
        }
        correctingCompletedAppointment = excludedBooking[24] === 'Completed' ||
          isAppointmentCompleteByTime(excludedBooking[7], excludedBooking[8], excludedBooking[12]);
        if (excludedBooking[7] === date) excludedEventId = String(excludedBooking[16] || '');
      }
      if (correctingCompletedAppointment) {
        const therapistIds = therapists
          .filter((therapist) => therapist.active !== false &&
            isTherapistScheduledAtBranch(therapist, branchId, date) &&
            (!isRmt || therapist.rmtCertified))
          .map((therapist) => therapist.id);
        if (req.query?.times !== undefined) {
          return res.status(200).json({
            therapistIdsByTime: Object.fromEntries(timeWindows.map(({ time }) => [time, therapistIds])),
            unassignedTherapistCountByTime: Object.fromEntries(timeWindows.map(({ time }) => [time, 0])),
          });
        }
        return res.status(200).json({ therapistIds, unassignedTherapistCount: 0 });
      }
      const startOfDay = zonedBookingInstant(`${date}T00:00:00`, CALENDAR_TIME_ZONE);
      const endOfDay = zonedBookingInstant(`${shiftDate(date, 1)}T00:00:00`, CALENDAR_TIME_ZONE);
      let calendarEvents;
      try {
        const response = await calendarApi.events.list({
          calendarId: PRIMARY_CALENDAR_ID, timeMin: startOfDay, timeMax: endOfDay, singleEvents: true, maxResults: 2500,
        });
        calendarEvents = (response.data.items || []).filter((event) => !excludedEventId || event.id !== excludedEventId);
      } catch (error) {
        console.error('Therapist availability calendar lookup error:', error);
        return res.status(502).json({ message: 'Therapist availability could not be checked right now. Please try again.' });
      }
      const localMinutes = (value) => {
        if (!value) return null;
        const parts = new Intl.DateTimeFormat('en-CA', {
          timeZone: CALENDAR_TIME_ZONE, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
        }).formatToParts(new Date(value));
        const hour = Number(parts.find((part) => part.type === 'hour')?.value);
        const minute = Number(parts.find((part) => part.type === 'minute')?.value);
        return Number.isInteger(hour) && Number.isInteger(minute) ? hour * 60 + minute : null;
      };
      const calendarBusyWindows = calendarEvents.filter((event) => isBlockingCalendarEvent(event, rows.slice(startIndex))).map((event) => ({
        eventId: event.id,
        startLabel: event.start?.dateTime || event.start?.date || '',
        endLabel: event.end?.dateTime || event.end?.date || '',
        names: therapistAssignmentNames(getTherapistFromDescription(event.description), therapists.map((therapist) => therapist.name)),
        assignment: getTherapistFromDescription(event.description),
        start: localMinutes(event.start?.dateTime),
        end: localMinutes(event.end?.dateTime),
        allDay: Boolean(event.start?.date),
      }));
      const therapistIdsByTime = Object.fromEntries(timeWindows.map(({ time, start }) => {
        const end = start + durationMinutes;
        const windowStart = zonedBookingInstant(
          `${date}T${String(Math.floor(start / 60)).padStart(2, '0')}:${String(start % 60).padStart(2, '0')}:00`,
          CALENDAR_TIME_ZONE,
        );
        bookingCutoffsByTime[time] = Date.parse(windowStart) - noticeMinutes * 60000;
        if (publicBooking && bookingCutoffsByTime[time] < availabilityNow) {
          return [time, { ids: [], unassignedCount: 0 }];
        }
        const windowEnd = zonedBookingInstant(
          `${date}T${String(Math.floor(end / 60)).padStart(2, '0')}:${String(end % 60).padStart(2, '0')}:00`,
          CALENDAR_TIME_ZONE,
        );
        const unavailability = blocks.filter((block) => blockOverlapsWindow(block, date, windowStart, windowEnd) &&
          ((block.scope === 'business' && (!block.branchName || block.branchName === branch.name)) || block.scope === 'therapist'));
        const busyNames = new Set(unavailability.filter((block) => block.scope === 'therapist').map((block) => block.therapistName));
        const conflicts = [];
        let unassignedBookingCount = 0;
        rows.slice(startIndex).forEach((row) => {
          if (row[0] === excludeBookingId || row[7] !== date || ['Cancelled', 'No Show'].includes(String(row[24] || ''))) return;
          const bookingStart = appointmentTimeMinutes(normalizeBookingTime(row[8] || ''));
          const bookingEnd = bookingStart + (Number(row[12]) || 60);
          if (intervalsOverlap(start, end + appointmentGapMinutes, bookingStart, bookingEnd + appointmentGapMinutes)) {
            const assignments = therapistAssignmentNames(row[6], [...therapists.map((therapist) => therapist.name), 'Any Available']);
            assignments.filter((name) => name !== 'Any Available').forEach((name) => busyNames.add(name));
            conflicts.push({ names: assignments, source: 'booking', reference: String(row[0] || ''), date: row[7], time: row[8], durationMinutes: Number(row[12]) || 60 });
            unassignedBookingCount += assignments.filter((name) => name === 'Any Available').length;
          }
        });
        calendarBusyWindows.forEach(({ eventId, names, assignment, start: eventStart, end: eventEnd, startLabel, endLabel, allDay }) => {
          if (allDay || eventStart === null || eventEnd === null ||
              intervalsOverlap(start, end + appointmentGapMinutes, eventStart, eventEnd + appointmentGapMinutes)) {
            names.forEach((name) => busyNames.add(name));
            conflicts.push({ names, source: 'calendar', reference: String(eventId || ''), start: startLabel, end: endLabel });
            const linkedBooking = rows.slice(startIndex).some((row) => row[16] === eventId);
            if (!linkedBooking && assignment) {
              unassignedBookingCount += therapistAssignmentNames(assignment, ['Any Available'])
                .filter((name) => name === 'Any Available').length;
            }
          }
        });
        const scheduleEligible = therapists.filter((therapist) => {
          if (therapist.active === false || (isRmt && !therapist.rmtCertified)) return false;
          const shift = therapistShiftForDate(therapist, branchId, date, overrides);
          return staffBooking && !publicBooking ? shift.isWorking
            : shiftCoversAppointment(shift, date, `${String(Math.floor(start / 60)).padStart(2, '0')}:${String(start % 60).padStart(2, '0')}`, durationMinutes);
        });
        const businessBlocked = unavailability.some((block) => block.scope === 'business');
        if (staffBooking && !publicBooking) {
          unavailableTherapistsByTime[time] = therapists.filter((therapist) => therapist.active !== false).flatMap((therapist) => {
            const shift = therapistShiftForDate(therapist, branchId, date, overrides);
            const reason = isRmt && !therapist.rmtCertified
              ? 'This service requires RMT certification.'
              : !shift.isWorking ? 'Not working at this branch on this date.'
                : !scheduleEligible.includes(therapist) ? 'The full appointment does not fit within the saved shift.'
                  : businessBlocked ? 'The branch has a closure during this appointment.'
                    : unavailability.some((block) => block.scope === 'therapist' && block.therapistName === therapist.name)
                      ? 'Time off overlaps this appointment.'
                      : busyNames.has(therapist.name) ? 'An existing booking or calendar event overlaps this appointment.'
                        : '';
            return reason ? [{
              id: therapist.id, name: therapist.name, reason,
              conflicts: conflicts.filter((conflict) => conflict.names.includes(therapist.name))
                .map(({ names, ...conflict }) => conflict),
            }] : [];
          });
        }
        const availableTherapists = businessBlocked ? [] : scheduleEligible
          .filter((therapist) => !busyNames.has(therapist.name));
        let remainingUnassignedBookings = unassignedBookingCount;
        const hiddenAvailable = availableTherapists.filter((therapist) =>
          therapistShiftForDate(therapist, branchId, date, overrides).showToPublic !== true);
        const unassignedCapacity = Math.max(0, hiddenAvailable.length - remainingUnassignedBookings);
        remainingUnassignedBookings = Math.max(0, remainingUnassignedBookings - hiddenAvailable.length);
        const publicAvailable = availableTherapists.filter((therapist) =>
          therapistShiftForDate(therapist, branchId, date, overrides).showToPublic === true);
        const publicAvailableIds = publicAvailable
          .slice(Math.min(remainingUnassignedBookings, publicAvailable.length))
          .map((therapist) => therapist.id);
        return [time, {
          ids: publicBooking ? publicAvailableIds : availableTherapists.map((therapist) => therapist.id),
          unassignedCount: publicBooking ? unassignedCapacity : 0,
        }];
      }));
      const publicAvailability = Object.fromEntries(Object.entries(therapistIdsByTime).map(([time, result]) => [time, result.ids]));
      const unassignedTherapistCountByTime = Object.fromEntries(Object.entries(therapistIdsByTime).map(([time, result]) => [time, result.unassignedCount]));
      return req.query?.times !== undefined
        ? res.status(200).json({
          therapistIdsByTime: publicAvailability, unassignedTherapistCountByTime,
          ...(publicBooking ? { bookingCutoffsByTime } : {}),
        })
        : res.status(200).json({
          therapistIds: publicAvailability[timeWindows[0].time],
          unassignedTherapistCount: unassignedTherapistCountByTime[timeWindows[0].time],
          ...(staffBooking && !publicBooking ? { unavailableTherapists: unavailableTherapistsByTime[timeWindows[0].time] } : {}),
        });
    }

    if (req.method === 'GET' && view === 'availability') {
      res.setHeader('Cache-Control', 'no-store');
      const date = String(req.query?.date || '').trim();
      const branchName = String(req.query?.branch || '').trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return res.status(400).json({ message: 'A valid date is required' });
      }
      const blocks = (await getUnavailabilityBlocks(sheets))
        .filter((block) => block.date === date)
        .filter((block) => block.scope !== 'business' || !branchName || !block.branchName || block.branchName === branchName)
        .map((block) => ({
          scope: block.scope,
          branchName: block.branchName,
          therapistName: block.therapistName,
          startTime: block.startTime,
          endTime: block.endTime,
          reason: block.reason,
        }));
      return res.status(200).json({ date, blocks });
    }

    if (req.method === 'GET' && view === 'unavailability') {
      res.setHeader('Cache-Control', 'no-store');
      const blocks = await getUnavailabilityBlocks(sheets);
      return res.status(200).json({ blocks: blocks.sort((a, b) => `${b.date} ${b.startTime}`.localeCompare(`${a.date} ${a.startTime}`)) });
    }

    if (req.method === 'POST' && view === 'unavailability') {
      const scope = req.body?.scope === 'therapist' ? 'therapist' : 'business';
      const branchName = String(req.body?.branchName || '').trim();
      const therapistName = String(req.body?.therapistName || '').trim();
      const date = String(req.body?.date || '').trim();
      const startTime = String(req.body?.startTime || '').trim();
      const endTime = String(req.body?.endTime || '').trim();
      const reason = String(req.body?.reason || '').trim().slice(0, 500);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return res.status(400).json({ message: 'Choose a valid date' });
      }
      if (!/^\d{2}:\d{2}$/.test(startTime) || !/^\d{2}:\d{2}$/.test(endTime) || startTime >= endTime) {
        return res.status(400).json({ message: 'Choose a valid start and end time (end must be after start)' });
      }
      if (scope === 'therapist' && !therapistName) {
        return res.status(400).json({ message: 'Choose which therapist this block applies to' });
      }
      const block = {
        id: crypto.randomUUID(),
        scope,
        branchName: scope === 'business' ? branchName : '',
        therapistName: scope === 'therapist' ? therapistName : '',
        date,
        startTime,
        endTime,
        reason,
        createdBy: 'owner',
        createdAt: new Date().toISOString(),
      };
      const blocks = await getUnavailabilityBlocks(sheets);
      if (!await saveUnavailabilityBlocksIfMigrated([...blocks, block])) {
        await ensureUnavailabilitySheet(sheets);
        await sheets.spreadsheets.values.append({
          spreadsheetId: process.env.GOOGLE_SPREADSHEET_ID,
          range: 'Unavailability!A:J',
          valueInputOption: 'RAW',
          requestBody: { values: [[
            block.id, block.scope, block.branchName, block.therapistName, block.date, block.startTime, block.endTime, block.reason, block.createdBy, block.createdAt,
          ]] },
        });
      }
      return res.status(201).json({ block });
    }

    if (req.method === 'POST' && view === 'unavailability-delete') {
      const id = String(req.body?.id || '').trim();
      if (!id) return res.status(400).json({ message: 'A block ID is required' });
      const blocks = await getUnavailabilityBlocks(sheets);
      const blockIndex = blocks.findIndex((block) => block.id === id);
      if (blockIndex < 0) return res.status(404).json({ message: 'Block was not found' });
      const nextBlocks = blocks.filter((block) => block.id !== id);
      if (!await saveUnavailabilityBlocksIfMigrated(nextBlocks)) {
        const result = await sheets.spreadsheets.values.get({
          spreadsheetId: process.env.GOOGLE_SPREADSHEET_ID, range: 'Unavailability!A:J',
        });
        const rows = result.data.values || [];
        const startIndex = rows[0]?.[0] === 'Block ID' ? 1 : 0;
        const rowIndex = rows.findIndex((row, index) => index >= startIndex && row[0] === id);
        if (rowIndex < 0) return res.status(404).json({ message: 'Block was not found' });
        await deleteSheetRows(sheets, 'Unavailability', [rowIndex + 1]);
      }
      return res.status(200).json({ deleted: true, id });
    }

    if (req.method === 'POST' && view === 'therapist-unavailability') {
      if (!isSameOriginRequest(req)) {
        return res.status(403).json({ message: 'Request origin is not allowed' });
      }
      const session = getTherapistSession(req);
      if (!session) return res.status(401).json({ message: 'Therapist sign-in required' });
      const date = String(req.body?.date || '').trim();
      const startTime = String(req.body?.startTime || '').trim();
      const endTime = String(req.body?.endTime || '').trim();
      const reason = String(req.body?.reason || '').trim().slice(0, 500);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return res.status(400).json({ message: 'Choose a valid date' });
      }
      if (!/^\d{2}:\d{2}$/.test(startTime) || !/^\d{2}:\d{2}$/.test(endTime) || startTime >= endTime) {
        return res.status(400).json({ message: 'Choose a valid start and end time (end must be after start)' });
      }
      const accountsResult = await sheets.spreadsheets.values.get({
        spreadsheetId: PATIENT_HISTORY_SPREADSHEET_ID,
        range: 'TherapistAccounts!A:F',
      }).catch(() => ({ data: { values: [] } }));
      const sheetAccount = (accountsResult.data.values || []).slice(1)
        .map((row) => ({ id: row[0], name: row[2], status: row[4] }))
        .find((item) => item.id === session.therapistId && item.status === 'approved');
      const account = sheetAccount || getTherapistAccounts().find((item) => item.id === session.therapistId);
      if (!account) return res.status(401).json({ message: 'Therapist account is not available' });
      const block = {
        id: crypto.randomUUID(),
        scope: 'therapist',
        branchName: '',
        therapistName: account.name,
        date,
        startTime,
        endTime,
        reason,
        createdBy: account.name,
        createdAt: new Date().toISOString(),
      };
      const blocks = await getUnavailabilityBlocks(sheets);
      if (!await saveUnavailabilityBlocksIfMigrated([...blocks, block])) {
        await ensureUnavailabilitySheet(sheets);
        await sheets.spreadsheets.values.append({
          spreadsheetId: process.env.GOOGLE_SPREADSHEET_ID,
          range: 'Unavailability!A:J',
          valueInputOption: 'RAW',
          requestBody: { values: [[
            block.id, block.scope, block.branchName, block.therapistName, block.date, block.startTime, block.endTime, block.reason, block.createdBy, block.createdAt,
          ]] },
        });
      }
      return res.status(201).json({ block });
    }

    if (req.method === 'POST' && view === 'therapist-unavailability-delete') {
      if (!isSameOriginRequest(req)) {
        return res.status(403).json({ message: 'Request origin is not allowed' });
      }
      const session = getTherapistSession(req);
      if (!session) return res.status(401).json({ message: 'Therapist sign-in required' });
      const id = String(req.body?.id || '').trim();
      if (!id) return res.status(400).json({ message: 'A block ID is required' });
      const accountsResult = await sheets.spreadsheets.values.get({
        spreadsheetId: PATIENT_HISTORY_SPREADSHEET_ID,
        range: 'TherapistAccounts!A:F',
      }).catch(() => ({ data: { values: [] } }));
      const sheetAccount = (accountsResult.data.values || []).slice(1)
        .map((row) => ({ id: row[0], name: row[2], status: row[4] }))
        .find((item) => item.id === session.therapistId && item.status === 'approved');
      const account = sheetAccount || getTherapistAccounts().find((item) => item.id === session.therapistId);
      if (!account) return res.status(401).json({ message: 'Therapist account is not available' });
      const blocks = await getUnavailabilityBlocks(sheets);
      const block = blocks.find((item) => item.id === id && item.therapistName === account.name);
      if (!block) return res.status(404).json({ message: 'Block was not found for your account' });
      const nextBlocks = blocks.filter((item) => item.id !== id);
      if (!await saveUnavailabilityBlocksIfMigrated(nextBlocks)) {
        const spreadsheetId = process.env.GOOGLE_SPREADSHEET_ID;
        const result = await sheets.spreadsheets.values.get({ spreadsheetId, range: 'Unavailability!A:J' });
        const rows = result.data.values || [];
        const startIndex = rows[0]?.[0] === 'Block ID' ? 1 : 0;
        const rowIndex = rows.findIndex((row, index) =>
          index >= startIndex && row[0] === id && row[3] === account.name,
        );
        if (rowIndex < 0) return res.status(404).json({ message: 'Block was not found for your account' });
        await deleteSheetRows(sheets, 'Unavailability', [rowIndex + 1]);
      }
      return res.status(200).json({ deleted: true, id });
    }

    if (req.method === 'GET' && view === 'loyalty-program') {
      res.setHeader('Cache-Control', 'no-store');
      const settings = await getPublicLoyaltySettings();
      return res.status(200).json({
        enabled: settings.enabled,
        pointsPerSession: settings.pointsPerSession,
        redemptionPoints: settings.redemptionPoints,
        redemptionDiscountPercent: settings.redemptionDiscountPercent,
        membershipPlans: settings.membershipPlans,
        tiers: settings.tiers,
      });
    }

    if (req.method === 'GET' && view === 'loyalty-eligibility') {
      res.setHeader('Cache-Control', 'no-store');
      const email = normalizeLoyaltyEmail(req.query.email);
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ message: 'Enter a valid email address to check membership eligibility.' });
      }
      const appointmentDate = String(req.query.date || new Date().toISOString().slice(0, 10));
      if (!isValidMembershipDate(appointmentDate)) return res.status(400).json({ message: 'Choose a valid appointment date.' });
      const settings = await getPublicLoyaltySettings();
      const customerName = String(req.query.name || '').trim();
      const benefit = settings.enabled
        ? await getMemberBenefit(sheets, email, settings, appointmentDate, customerName)
        : null;
      return res.status(200).json({
        eligible: Boolean(benefit),
        membershipType: benefit?.type || '',
        discountPercent: benefit?.discountPercent || 0,
        discountCount: benefit?.discountCount || 0,
        memberId: benefit?.memberId || '',
        paidFrom: benefit?.paidFrom || '',
        paidThrough: benefit?.paidThrough || '',
        freeHotStonePerMonth: benefit?.freeHotStonePerMonth || 0,
        freeHotStoneAvailable: Boolean(benefit?.freeHotStoneAvailable),
        hotStoneDiscount: benefit?.hotStoneDiscount || 0,
        hotStoneSurcharge: benefit?.hotStoneSurcharge || 0,
        hoursBalance: benefit?.hoursBalance || 0,
      });
    }

    if (req.method === 'GET' && view === 'loyalty-dashboard') {
      res.setHeader('Cache-Control', 'no-store');
      await ensureLoyaltyTables();
      const settings = await getLoyaltySettings();
      const bigquery = getBigQueryClient();
      const [membersResult, ledgerResult, bookingsResult, goldCardsResult, companiesResult] = await Promise.all([
        bqLoyaltyValuesGet('LoyaltyMembers!A:M'),
        bqLoyaltyValuesGet('LoyaltyLedger!A:K'),
        bqFetchBookingRows(bigquery),
        bqLoyaltyValuesGet('LoyaltyGoldCards!A:G'),
        bqLoyaltyValuesGet('LoyaltyCompanies!A:C'),
      ]);
      const memberRows = (membersResult.data.values || []).slice(1).filter((row) => row[0]);
      const ledgerRows = (ledgerResult.data.values || []).slice(1).filter((row) => row[0]);
      const goldCardRows = (goldCardsResult.data.values || []).slice(1);
      const goldCardsByMemberId = new Map();
      goldCardRows.forEach((row) => {
        const memberId = String(row[6] || normalizeLoyaltyEmail(row[4]));
        if (!memberId || !row[0] || !row[1]) return;
        const status = String(row[5] || (row[3] ? 'active' : 'unassigned')).trim().toLowerCase();
        const existing = goldCardsByMemberId.get(memberId) || [];
        existing.push({ row, status });
        goldCardsByMemberId.set(memberId, existing);
      });
      const transactions = ledgerRows.map((row) => ({
        id: row[0] || '',
        email: normalizeLoyaltyEmail(row[1]),
        memberId: row[10] || '',
        bookingId: row[2] || '',
        type: row[3] || '',
        points: Number(row[4]) || 0,
        rewardValue: Number(row[5]) || 0,
        description: row[6] || '',
        createdAt: row[7] || '',
        hours: Number(row[8]) || 0,
        receiptNumber: row[9] || '',
      }));
      const getTier = (lifetimePoints) => settings.tiers
        .filter((tier) => lifetimePoints >= tier.threshold)
        .at(-1)?.name || settings.tiers[0].name;
      const bookingRows = bookingsResult.data.values || [];
      const bookingDataRows = bookingRows[0]?.[0] === 'Booking ID' ? bookingRows.slice(1) : bookingRows;
      const redemptionsByBooking = new Set(transactions
        .filter((transaction) => transaction.type === 'REDEEM' && transaction.bookingId)
        .map((transaction) => `${transaction.email}:${transaction.bookingId}`));
      const members = memberRows.map((row) => {
        const email = normalizeLoyaltyEmail(row[0]);
        const memberId = loyaltyMemberId(row);
        const memberTransactions = transactions.filter((transaction) => loyaltyLedgerBelongsToMember(transaction, row));
        const lifetimePoints = memberTransactions
          .filter((transaction) => transaction.type === 'EARN')
          .reduce((sum, transaction) => sum + Math.max(0, transaction.points), 0);
        const pointsBalance = memberTransactions.reduce((sum, transaction) => sum + transaction.points, 0);
        const membershipType = String(row[5] || 'regular').trim().toLowerCase();
        const goldCards = membershipType === 'gold'
          ? goldCardsByMemberId.get(memberId) || []
          : [];
        const goldCard = goldCards.find((candidate) => candidate.status === 'active') || goldCards.at(-1);
        const goldCardId = goldCard?.row[0] || '';
        const goldCardStatus = goldCard?.status || '';
        const goldCardUrl = goldCardStatus === 'active' &&
          /^[A-Za-z0-9_-]{43}$/.test(String(goldCard?.row[1] || ''))
          ? getGoldCardUrl(req, goldCard.row[1])
          : '';
        // Platinum's prepaid-hour balance is shared across the whole company, funded only by the
        // primary owner/contact's top-ups, so it is computed org-wide rather than per employee.
        const hoursBalance = membershipType === 'platinum'
          ? loyaltyPlatinumHoursBalance(memberRows, ledgerRows, row[6], email)
          : memberTransactions.reduce((sum, transaction) => sum + transaction.hours, 0);
        const membershipActive = membershipType === 'platinum'
          ? hoursBalance > 0
          : isMembershipActive(row);
        const freeHotStoneUsedThisMonth = memberTransactions.filter((transaction) =>
          transaction.type === 'HOTSTONE' &&
          loyaltyMonthForDate(transaction.createdAt) === currentLoyaltyMonth(),
        ).length;
        return {
          email,
          memberId,
          name: row[1] || '',
          phone: row[2] || '',
          enrolledAt: row[3] || '',
          membershipType,
          goldCardId,
          goldCardStatus,
          goldCardUrl,
          goldCards: goldCards.map(({ row: cardRow, status: cardStatus }) => ({
            cardId: cardRow[0],
            status: cardStatus,
            url: cardStatus === 'active' && /^[A-Za-z0-9_-]{43}$/.test(String(cardRow[1] || ''))
              ? getGoldCardUrl(req, cardRow[1])
              : '',
          })),
          organization: row[6] || '',
          paidThrough: row[7] || '',
          paidFrom: row[11] || '',
          companyId: row[8] || '',
          companyContactEmail: row[9] || '',
          isPrimaryContact: isPrimaryContactFlag(row[10]),
          prepaidHoursBalance: hoursBalance,
          membershipActive,
          membershipDiscountPercent: membershipActive
            ? settings.membershipPlans[membershipType]?.discountPercent || 0
            : 0,
          freeHotStoneUsedThisMonth,
          freeHotStoneAvailable: membershipType === 'gold' && membershipActive &&
            freeHotStoneUsedThisMonth < settings.membershipPlans.gold.freeHotStonePerMonth,
          pointsBalance,
          lifetimePoints,
          tier: getTier(lifetimePoints),
          receiptCandidates: bookingDataRows.filter((booking) =>
            normalizeLoyaltyEmail(booking[3]) === email &&
            (membershipType !== 'gold' ||
             loyaltyGoldMembersForCustomer(memberRows, email, booking[1])
               .some((candidate) => loyaltyMemberId(candidate) === memberId)) &&
            String(booking[0] || '') &&
            !booking[18] &&
            (Number(booking[11]) || 0) > 0 &&
            (Number(booking[10]) || 0) + 0.005 >= (Number(booking[11]) || 0) &&
            !redemptionsByBooking.has(`${email}:${String(booking[0])}`),
          ).map((booking) => ({
            bookingId: String(booking[0]),
            serviceName: booking[5] || '',
            date: booking[7] || '',
            total: Number(booking[11]) || 0,
          })),
          transactions: memberTransactions.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 10),
        };
      });
      const membersByEmail = new Map();
      members.forEach((member) => {
        const existing = membersByEmail.get(member.email) || [];
        existing.push(member);
        membersByEmail.set(member.email, existing);
      });
      const earnedBookingIds = new Set(transactions.filter((item) => item.type === 'EARN' && item.bookingId)
        .map((item) => `${item.memberId || item.email}:${item.bookingId}`));
      const usedBookingIds = new Set(transactions.filter((item) => item.type === 'USE' && item.bookingId)
        .map((item) => `${item.memberId || item.email}:${item.bookingId}`));
      const hotStoneBookingIds = new Set(transactions.filter((item) => item.type === 'HOTSTONE' && item.bookingId)
        .map((item) => `${item.memberId || item.email}:${item.bookingId}`));
      const customerDirectory = new Map();
      bookingDataRows.forEach((row) => {
        const email = normalizeLoyaltyEmail(row[3]);
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return;
        const previous = customerDirectory.get(email) || {};
        customerDirectory.set(email, {
          email,
          name: String(row[1] || previous.name || '').trim(),
          phone: String(row[2] || previous.phone || '').trim(),
        });
      });
      const eligibleBookings = bookingDataRows.flatMap((row) => {
        if (String(row[0] || '').startsWith('WIX-')) return [];
        if (readPackageUsage(row[14])) return [];
        const email = normalizeLoyaltyEmail(row[3]);
        const emailMembers = membersByEmail.get(email) || [];
        const goldMembers = loyaltyGoldMembersForCustomer(emailMembers, email, row[1]);
        const applicableMembers = goldMembers.length
          ? goldMembers
          : emailMembers.filter((member) => member.membershipType !== 'gold').slice(0, 1);
        if (!applicableMembers.length) return [];
        const total = Number(row[11]) || 0;
        const paidAmount = Number(row[10]) || 0;
        const durationMinutes = Number(row[12]) || 60;
        const fullyPaid = total > 0 && paidAmount + 0.005 >= total;
        if (!email || !isAppointmentCompleteByTime(row[7], row[8], durationMinutes)) return [];
        return applicableMembers.flatMap((member) => {
          const memberId = loyaltyMemberId(member);
          const bookingId = String(row[0] || '');
          const bookingKey = `${memberId}:${bookingId}`;
          const hasPlatinumHours = member.membershipType === 'platinum' && member.prepaidHoursBalance > 0;
          const goldStoneNeedsScan = member.membershipType === 'gold' &&
            /hot stone add-?on/i.test(String(row[5] || '')) && !hotStoneBookingIds.has(bookingKey) &&
            !String(row[25] || '').includes('Gold card scanned by ');
          if (!isRewardVisitOnOrAfterEnrollment(member.membershipType, member.paidFrom, row[7]) ||
              earnedBookingIds.has(bookingKey) || usedBookingIds.has(bookingKey) ||
              goldStoneNeedsScan || !(hasPlatinumHours || (fullyPaid && paidAmount > 0))) return [];
          const freeHotStone = hotStoneBookingIds.has(bookingKey);
          const points = fullyPaid && isRewardEligibleSession(row[5])
            ? pointsForSessionDuration(settings.pointsPerSession, durationMinutes)
            : 0;
          return [{
            id: bookingId,
            memberId,
            email,
            customerName: row[1] || '',
            memberName: member.name || '',
            date: row[7] || '',
            serviceName: row[5] || '',
            paidAmount,
            points,
            hoursToUse: hasPlatinumHours ? Math.min(member.prepaidHoursBalance, durationMinutes / 60) : 0,
            freeHotStone,
          }];
        });
      })
        .sort((a, b) => b.date.localeCompare(a.date));
      return res.status(200).json({
        settings,
        members: members.sort((a, b) => a.name.localeCompare(b.name)),
        companies: loyaltyCompanyDirectory((companiesResult.data.values || []).slice(1)),
        eligibleBookings,
        customerDirectory: [...customerDirectory.values()]
          .filter((customer) => !membersByEmail.has(customer.email))
          .sort((a, b) => a.name.localeCompare(b.name)),
        summary: {
          members: members.length,
          availablePoints: members.reduce((sum, member) => sum + member.pointsBalance, 0),
          pendingVisits: eligibleBookings.length,
        },
      });
    }

    if (req.method === 'GET' && view === 'loyalty-gold-cards') {
      res.setHeader('Cache-Control', 'no-store');
      await ensureLoyaltyTables();
      const cardRows = (await bqLoyaltyValuesGet('LoyaltyGoldCards!A:G')).data.values || [];
      const cards = cardRows.slice(1)
        .filter((row) => row[0] && row[1] && (row[5] || (row[3] ? 'active' : 'unassigned')) === 'unassigned')
        .map((row) => ({ cardId: row[0], token: row[1], createdAt: row[2] || '' }));
      return res.status(200).json({ cards });
    }

    if (view === 'gold-appointment') {
      if (req.method !== 'POST') return res.status(405).json({ message: 'Method Not Allowed' });
      const token = String(req.body?.token || '').trim();
      const bookingId = String(req.body?.bookingId || '').trim();
      const action = req.body?.action;
      if (!bookingId || bookingId.length > 100 ||
          !['status', 'inspect', 'scan', 'redeem', 'record-refund'].includes(action) ||
          (action !== 'status' && !/^[A-Za-z0-9_-]{43}$/.test(token))) {
        return res.status(400).json({ message: 'A valid Gold card and appointment are required.' });
      }
      const bigquery = getBigQueryClient();
      await ensureLoyaltyTables(bigquery);
      if (action === 'status') {
        const [membersResult, bookingsResult, allowedBranches] = await Promise.all([
          bqLoyaltyValuesGet('LoyaltyMembers!A:M'), bqFetchBookingRows(bigquery),
          getDashboardBranchNames(sheets, dashboardSession),
        ]);
        const booking = (bookingsResult.data.values || []).slice(1).find((row) => String(row[0]) === bookingId);
        if (!booking) return res.status(404).json({ message: 'Appointment not found.' });
        if (allowedBranches && !allowedBranches.has(String(booking[4] || '').trim().toLowerCase())) {
          return res.status(403).json({ message: 'This booking is outside your assigned branch access.' });
        }
        const email = normalizeLoyaltyEmail(booking[3]);
        const goldMembers = email
          ? loyaltyGoldMembersForCustomer((membersResult.data.values || []).slice(1), email, booking[1])
          : [];
        return res.status(200).json({ isGoldMember: goldMembers.length > 0 });
      }
      const [cardsResult, membersResult, ledgerResult, bookingsResult, settings, allowedBranches] = await Promise.all([
        bqLoyaltyValuesGet('LoyaltyGoldCards!A:G'), bqLoyaltyValuesGet('LoyaltyMembers!A:M'),
        bqLoyaltyValuesGet('LoyaltyLedger!A:K'), bqFetchBookingRows(bigquery),
        getLoyaltySettings(), getDashboardBranchNames(sheets, dashboardSession),
      ]);
      const card = (cardsResult.data.values || []).slice(1).find((row) => row[1] === token);
      if (!card || (card[5] || (card[3] ? 'active' : 'unassigned')) !== 'active') {
        return res.status(409).json({ message: 'This Gold card is lost, unassigned or unavailable.' });
      }
      const email = normalizeLoyaltyEmail(card[4]);
      const allMembers = (membersResult.data.values || []).slice(1);
      const allCards = (cardsResult.data.values || []).slice(1);
      const member = loyaltyGoldCardMember(allCards, allMembers, card);
      const bookings = (bookingsResult.data.values || []).slice(1);
      const booking = bookings.find((row) => String(row[0]) === bookingId);
      if (!member || String(member[5] || '').toLowerCase() !== 'gold') {
        return res.status(409).json({ message: 'This card is not linked to a Gold member.' });
      }
      if (!booking || normalizeLoyaltyEmail(booking[3]) !== email ||
          !loyaltyGoldMembersForCustomer(allMembers, email, booking[1])
            .some((candidate) => loyaltyMemberId(candidate) === loyaltyMemberId(member))) {
        return res.status(404).json({ message: 'The card does not match this appointment customer.' });
      }
      if (allowedBranches && !allowedBranches.has(String(booking[4] || '').trim().toLowerCase())) {
        return res.status(403).json({ message: 'This booking is outside your assigned branch access.' });
      }
      const scanInstant = new Date();
      const dateParts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
        timeZone: CALENDAR_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
      }).formatToParts(scanInstant).map((part) => [part.type, part.value]));
      const today = `${dateParts.year}-${dateParts.month}-${dateParts.day}`;
      const month = today.slice(0, 7);
      const memberId = loyaltyMemberId(member);
      const allLedgerEntries = (ledgerResult.data.values || []).slice(1);
      const ledger = allLedgerEntries
        .filter((row) => loyaltyLedgerBelongsToMember(row, member));
      const used = loyaltyHotStoneRedemptions(ledger, email, month);
      const alreadyRedeemed = ledger.some((row) => row[3] === 'HOTSTONE' && String(row[2] || '') === bookingId);
      const active = settings.enabled && isMembershipActive(member, today) && isMembershipActive(member, String(booking[7] || ''));
      const activeGoldMembers = loyaltyGoldMembersForCustomer(allMembers, email, booking[1])
        .filter((candidate) => isMembershipActive(candidate, today) &&
          isMembershipActive(candidate, String(booking[7] || '')));
      const accessibleBookings = bookings.filter((row) => normalizeLoyaltyEmail(row[3]) === email &&
        loyaltyGoldMembersForCustomer(allMembers, email, row[1])
          .some((candidate) => loyaltyMemberId(candidate) === memberId) &&
        (!allowedBranches || allowedBranches.has(String(row[4] || '').trim().toLowerCase())));
      const accessibleIds = new Set(accessibleBookings.map((row) => String(row[0])));
      const visitTime = (time) => {
        const match = /^(\d{1,2}):([0-5]\d)\s*(AM|PM)$/i.exec(normalizeBookingTime(String(time || '')));
        return match ? (Number(match[1]) % 12) * 60 + Number(match[2]) + (match[3].toUpperCase() === 'PM' ? 720 : 0) : -1;
      };
      const visits = accessibleBookings.map((row) => ({
        id: row[0], date: row[7], time: row[8], service: row[5], therapist: row[6], branch: row[4],
        status: row[24], checkedInAt: row[29] || '', total: Number(row[11]) || 0,
        paidAmount: Number(row[10]) || 0, paymentOption: row[9] || '', receiptNumber: row[18] || '',
        membershipDiscount: Number(row[23]) || 0, statusNotes: row[25] || '',
      })).sort((a, b) => String(b.date).localeCompare(String(a.date)) || visitTime(b.time) - visitTime(a.time));
      const history = ledger.filter((row) => !allowedBranches || accessibleIds.has(String(row[2] || '')))
        .map((row) => ({
          id: row[0], bookingId: row[2], type: row[3], points: Number(row[4]) || 0,
          value: Number(row[5]) || 0, description: row[6], createdAt: row[7], receiptNumber: row[9] || '',
        })).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
      const details = {
        member: { memberId, name: member[1] || '', email, paidFrom: member[11] || '', paidThrough: member[7] || '', active },
        points: ledger.reduce((sum, row) => sum + (Number(row[4]) || 0), 0),
        hotStone: { used, allowance: settings.membershipPlans.gold.freeHotStonePerMonth, alreadyRedeemed },
        visits, history, booking: staffBooking(booking),
      };
      const syncCalendar = async (values) => {
        if (!booking[16]) return '';
        try {
          const calendarId = booking[15] || PRIMARY_CALENDAR_ID;
          const event = (await calendarApi.events.get({ calendarId, eventId: booking[16] })).data;
          let description = String(event.description || '');
          for (const [label, value] of Object.entries({
            Service: values.serviceName,
            Paid: `$${values.paidAmount.toFixed(2)}`,
            Total: `$${values.total.toFixed(2)}`,
            'Membership benefit': `gold · ${values.discountPercent}% off ($${values.membershipDiscountAmount.toFixed(2)})`,
          })) {
            const line = `${label}: ${String(value).replace(/[\r\n]/g, ' ')}`;
            const pattern = new RegExp(`^${label}:.*$`, 'm');
            description = pattern.test(description) ? description.replace(pattern, () => line) : `${description}\n${line}`;
          }
          await calendarApi.events.patch({ calendarId, eventId: booking[16], requestBody: {
            summary: `${values.serviceName} - ${booking[1]}`, description,
          } }, { headers: event.etag ? { 'If-Match': event.etag } : {} });
          return '';
        } catch (error) {
          console.error('Gold appointment calendar update failed:', error);
          return 'The appointment was saved, but the calendar could not be updated. Reconcile the calendar appointment manually.';
        }
      };
      if (action === 'inspect') return res.status(200).json(details);
      if (action === 'record-refund') {
        if (booking[18]) return res.status(409).json({ message: 'A receipt has already been issued. Reconcile this appointment manually.' });
        if (String(booking[21] || '').toLowerCase() !== 'gold' || !String(booking[25] || '').includes('Gold card scanned by ')) {
          return res.status(409).json({ message: 'Scan the Gold card before recording a manual refund.' });
        }
        const refund = Math.round(((Number(booking[10]) || 0) - (Number(booking[11]) || 0)) * 100) / 100;
        if (refund <= 0) return res.status(409).json({ message: 'There is no excess payment to refund.' });
        const now = scanInstant.toISOString();
        const statusNotes = `${booking[25] || ''}\nManual Gold refund of $${refund.toFixed(2)} confirmed by ${dashboardSession.email} at ${now}.`;
        await bqUpdateBookingFields(bigquery, bookingId, { paidAmount: Number(booking[11]) || 0, statusNotes }, null, booking);
        const updated = [...booking];
        updated[10] = Number(booking[11]) || 0;
        updated[25] = statusNotes;
        const calendarWarning = await syncCalendar({
          serviceName: String(booking[5] || ''), paidAmount: updated[10], total: Number(booking[11]) || 0,
          discountPercent: Number(booking[22]) || 0, membershipDiscountAmount: Number(booking[23]) || 0,
        });
        return res.status(200).json({ ...details, booking: staffBooking(updated), refundRecorded: refund, calendarWarning });
      }
      if (!active) return res.status(409).json({ message: 'Gold benefits are not active for this appointment.' });
      if (booking[7] !== today) return res.status(409).json({ message: 'Scan the card on the appointment date to check in.' });
      if (booking[18]) return res.status(409).json({ message: 'A receipt has already been issued. Reconcile this appointment manually.' });
      if (['Cancelled', 'No Show'].includes(String(booking[24] || ''))) {
        return res.status(409).json({ message: 'Cancelled or no-show appointments cannot be checked in.' });
      }
      if (String(bookingId).startsWith('WIX-') || readPackageUsage(booking[14]) || historicalPackageVisit(bookingId, booking[5], booking[14])) {
        return res.status(409).json({ message: 'This appointment requires manual reconciliation before applying Gold benefits.' });
      }
      if (allLedgerEntries.some((row) =>
        normalizeLoyaltyEmail(row[1]) === email && String(row[2] || '') === bookingId &&
        ['REDEEM', 'USE'].includes(row[3]))) {
        return res.status(409).json({ message: 'This appointment already has loyalty activity. Reconcile it before changing its price.' });
      }
      const redeem = action === 'redeem';
      if (redeem && !booking[29]) return res.status(409).json({ message: 'Check the customer in before using the Hot Stone benefit.' });
      if (redeem && !alreadyRedeemed && used >= settings.membershipPlans.gold.freeHotStonePerMonth) {
        return res.status(409).json({ message: 'The monthly free Hot Stone allowance has already been used.' });
      }
      const services = await getServices(sheets);
      const hotStone = services.find((item) => /hot stone add-?on/i.test(item.name || ''));
      const baseName = String(booking[5] || '').replace(/\s+\+\s+hot stone add-?on\s*$/i, '').trim();
      const baseService = services.find((item) => item.name === baseName);
      if (!baseService || !Number.isFinite(Number(baseService.taxRate)) ||
          (!isCashPayment(booking[9]) && Math.abs(Number(baseService.taxRate) - (bookingTaxTreatment(baseName, booking[9]).taxable ? HST_RATE : 0)) > 0.00001)) {
        return res.status(409).json({ message: 'The service tax rate cannot be verified. Reconcile this appointment manually.' });
      }
      if (redeem && /package/i.test(String(booking[5] || ''))) {
        return res.status(409).json({ message: 'A free Hot Stone add-on cannot be added to a package appointment.' });
      }
      let coupleIndividualPrice;
      let couplePriceNote;
      if (/\bcouple\b/i.test(baseName)) {
        coupleIndividualPrice = savedGoldCouplePrice(booking[25], baseName);
        if (coupleIndividualPrice === null) {
          const individualService = goldCoupleIndividualService(baseService, services);
          if (!individualService) return res.status(409).json({ message: 'The individual service price for this couple appointment is unavailable. Reconcile this appointment manually.' });
          coupleIndividualPrice = Number(individualService.price);
          couplePriceNote = goldCouplePriceNote(baseName, coupleIndividualPrice);
        }
      }
      const pricing = priceGoldAppointment(booking, {
        discountPercent: Number(settings.membershipPlans.gold.discountPercent), hotStone,
        redeemHotStone: redeem, previouslyRedeemed: alreadyRedeemed, coupleIndividualPrice,
        coupleDiscountCount: /\bcouple\b/i.test(baseName) ? activeGoldMembers.length : 1,
      });
      const now = scanInstant.toISOString();
      const checkedInAt = booking[29] || now;
      const checkedInBy = booking[30] || dashboardSession.name || dashboardSession.email;
      const audit = `${redeem && !alreadyRedeemed ? 'Gold free Hot Stone confirmed' : 'Gold card scanned'} by ${dashboardSession.email} at ${now}.` +
        (pricing.refundDue > 0 ? ` Manual refund owed: $${pricing.refundDue.toFixed(2)}; no refund issued.` : '');
      const params = {
        bookingId, email, memberId, token, now, checkedInAt, checkedInBy, timeZone: CALENDAR_TIME_ZONE, month,
        allowance: settings.membershipPlans.gold.freeHotStonePerMonth,
        serviceName: pricing.serviceName, total: pricing.total, discountPercent: pricing.discountPercent,
        discountAmount: pricing.membershipDiscountAmount,
        statusNotes: [booking[25], couplePriceNote, audit].filter(Boolean).join('\n'),
        transactionId: crypto.randomUUID(),
      };
      const expected = BOOKING_TABLE_FIELDS.map((field, index) => {
        params[`expected_${field.name}`] = field.type === 'STRING' ? String(booking[index] || '') : Number(booking[index]) || 0;
        return `COALESCE(${field.name}, ${field.type === 'STRING' ? "''" : '0'}) = @expected_${field.name}`;
      });
      await bigquery.query({
        query: `BEGIN TRANSACTION;
          UPDATE ${loyaltyTableRef('LoyaltyMembers')} SET updated_at = updated_at
            WHERE row_index = (SELECT MIN(row_index) FROM ${loyaltyTableRef('LoyaltyMembers')});
          ASSERT @@row_count = 1 AS 'Loyalty ledger lock unavailable';
          ASSERT (SELECT COUNT(*) FROM ${loyaltyTableRef('LoyaltyGoldCards')} WHERE token = @token AND LOWER(TRIM(member_email)) = @email AND COALESCE(NULLIF(member_id, ''), LOWER(TRIM(member_email))) = @memberId AND (status = 'active' OR (COALESCE(status, '') = '' AND COALESCE(claimed_at, '') != ''))) = 1 AS 'Gold card changed; scan again';
          ASSERT (SELECT COUNT(*) FROM ${loyaltyTableRef('LoyaltyMembers')} WHERE COALESCE(NULLIF(member_id, ''), LOWER(TRIM(email))) = @memberId AND LOWER(TRIM(email)) = @email AND LOWER(membership_type) = 'gold' AND COALESCE(paid_from, '') = @memberPaidFrom AND COALESCE(paid_through, '') = @memberPaidThrough) = 1 AS 'Membership changed; scan again';
          UPDATE ${loyaltyTableRef('LoyaltyMembers')} SET updated_at = @now WHERE COALESCE(NULLIF(member_id, ''), LOWER(TRIM(email))) = @memberId AND LOWER(TRIM(email)) = @email;
          ASSERT (SELECT COUNT(*) FROM ${bookingsTableRef()} WHERE booking_id = @bookingId AND ${expected.join(' AND ')}) = 1 AS 'Appointment changed; scan again';
          ASSERT (SELECT COUNT(*) FROM ${loyaltyTableRef('LoyaltyLedger')} WHERE LOWER(TRIM(email)) = @email AND booking_id = @bookingId AND type IN ('REDEEM', 'USE')) = 0 AS 'Loyalty activity changed; scan again';
          ${redeem && !alreadyRedeemed ? `
          ASSERT (SELECT COUNT(*) FROM ${loyaltyTableRef('LoyaltyLedger')} WHERE COALESCE(NULLIF(member_id, ''), LOWER(TRIM(email))) = @memberId AND type = 'HOTSTONE' AND FORMAT_TIMESTAMP('%Y-%m', SAFE_CAST(created_at AS TIMESTAMP), @timeZone) = @month) < @allowance AS 'Monthly Hot Stone allowance already used';
          ASSERT (SELECT COUNT(*) FROM ${loyaltyTableRef('LoyaltyLedger')} WHERE COALESCE(NULLIF(member_id, ''), LOWER(TRIM(email))) = @memberId AND booking_id = @bookingId AND type = 'HOTSTONE') = 0 AS 'Hot Stone already recorded';
          INSERT INTO ${loyaltyTableRef('LoyaltyLedger')} (row_index, transaction_id, email, booking_id, type, points, reward_value, description, created_at, hours, receipt_no, member_id)
          SELECT COALESCE(MAX(row_index), 1) + 1, @transactionId, @email, @bookingId, 'HOTSTONE', '0', '0', 'Gold monthly free Hot Stone add-on', @now, '0', '', @memberId FROM ${loyaltyTableRef('LoyaltyLedger')};` : ''}
          UPDATE ${bookingsTableRef()} SET service_name = @serviceName, total = @total, membership_type = 'gold',
            discount_percent = @discountPercent, membership_discount_amount = @discountAmount,
            checked_in_at = @checkedInAt, checked_in_by = @checkedInBy, status_notes = @statusNotes WHERE booking_id = @bookingId;
          COMMIT TRANSACTION;`,
        params: { ...params, memberPaidFrom: String(member[11] || ''), memberPaidThrough: String(member[7] || '') },
      });
      const calendarWarning = await syncCalendar(pricing);
      const updated = [...booking];
      Object.assign(updated, { 5: pricing.serviceName, 11: pricing.total, 21: 'gold', 22: pricing.discountPercent,
        23: pricing.membershipDiscountAmount, 25: params.statusNotes, 29: checkedInAt, 30: checkedInBy });
      return res.status(200).json({ ...details, booking: staffBooking(updated),
        hotStone: { ...details.hotStone, used: used + (redeem && !alreadyRedeemed ? 1 : 0), alreadyRedeemed: alreadyRedeemed || redeem },
        refundDue: pricing.refundDue, balanceDue: pricing.balanceDue, calendarWarning });
    }

    if (req.method === 'GET' && view === 'loyalty-card') {
      res.setHeader('Cache-Control', 'no-store');
      const token = String(req.query?.token || '').trim();
      if (!/^[A-Za-z0-9_-]{43}$/.test(token)) {
        return res.status(400).json({ message: 'This loyalty card link is invalid.' });
      }
      await ensureLoyaltyTables();
      const cardRows = (await bqLoyaltyValuesGet('LoyaltyGoldCards!A:G')).data.values || [];
      const card = cardRows.slice(1).find((row) => row[1] === token);
      if (!card) return res.status(404).json({ message: 'This loyalty card was not found.' });
      const status = card[5] || (card[3] ? 'active' : 'unassigned');
      const staffAccess = ['owner', 'branch_manager', 'branch_receptionist'].includes(dashboardSession?.role);
      const canManageRewards = dashboardSession?.role === 'owner';
      if (status === 'unassigned' || (status === 'lost' && !staffAccess)) {
        const goldPlan = status === 'unassigned' && staffAccess ? (await getPublicLoyaltySettings()).membershipPlans.gold : null;
        return res.status(200).json({
          access: staffAccess ? 'staff' : 'public',
          card: { cardId: card[0], status },
          canManageRewards,
          canMarkLost: canManageRewards,
          ...(goldPlan ? { goldPlan } : {}),
        });
      }
      const email = normalizeLoyaltyEmail(card[4]);
      const [memberRows, ledgerRows, settings] = await Promise.all([
        bqLoyaltyValuesGet('LoyaltyMembers!A:M'),
        bqLoyaltyValuesGet('LoyaltyLedger!A:K'),
        getLoyaltySettings(),
      ]);
      const allMembers = (memberRows.data.values || []).slice(1);
      const member = loyaltyGoldCardMember(cardRows.slice(1), allMembers, card);
      if (!member) return res.status(404).json({ message: 'This card is not linked to an active member record. Ask the clinic for help.' });
      const transactions = (ledgerRows.data.values || []).slice(1)
        .filter((row) => loyaltyLedgerBelongsToMember(row, member));
      const pointsBalance = transactions.reduce((balance, row) => balance + (Number(row[4]) || 0), 0);
      const membershipType = String(member[5] || 'regular').toLowerCase();
      const membershipActive = membershipType === 'platinum'
        ? loyaltyPlatinumHoursBalance(allMembers, ledgerRows.data.values.slice(1), member[6], email) > 0
        : isMembershipActive(member);
      const membership = {
        membershipType,
        active: membershipActive,
        paidFrom: member[11] || '',
        paidThrough: member[7] || '',
        discountPercent: membershipActive ? Number(settings.membershipPlans[membershipType]?.discountPercent) || 0 : 0,
      };
      let periodVisits = [];
      if (staffAccess && membership.paidFrom && membership.paidThrough) {
        const [bookingsResult, allowedBranches] = await Promise.all([
          bqFetchBookingRows(getBigQueryClient()), getDashboardBranchNames(sheets, dashboardSession),
        ]);
        periodVisits = (bookingsResult.data.values || []).slice(1)
          .filter((row) => normalizeLoyaltyEmail(row[3]) === email &&
            String(row[7]) >= membership.paidFrom && String(row[7]) <= membership.paidThrough &&
            loyaltyGoldMembersForCustomer(allMembers, email, row[1])
              .some((candidate) => loyaltyMemberId(candidate) === loyaltyMemberId(member)) &&
            (!allowedBranches || allowedBranches.has(String(row[4] || '').trim().toLowerCase())))
          .map((row) => {
            const entries = transactions.filter((entry) => String(entry[2] || '') === String(row[0]));
            return {
              id: row[0], date: row[7] || '', time: row[8] || '', service: row[5] || '', therapist: row[6] || '',
              branch: row[4] || '', status: row[24] || '',
              points: entries.reduce((sum, entry) => sum + (Number(entry[4]) || 0), 0),
              hotStone: entries.some((entry) => entry[3] === 'HOTSTONE'),
            };
          })
          .sort((a, b) => String(b.date).localeCompare(String(a.date)));
      }
      return res.status(200).json({
        access: staffAccess ? 'staff' : 'public',
        card: { cardId: card[0], status },
        memberId: loyaltyMemberId(member),
        canManageRewards,
        canMarkLost: canManageRewards,
        rewards: {
          pointsBalance,
          pointsPerSession: settings.pointsPerSession,
          redemptionPoints: settings.redemptionPoints,
          redemptionDiscountPercent: settings.redemptionDiscountPercent,
        },
        membership,
        ...(staffAccess ? { member: { memberId: loyaltyMemberId(member), name: member[1] || '', email, phone: member[2] || '' } } : {}),
        periodVisits,
      });
    }

    if (req.method === 'GET' && view === 'loyalty-card-booking') {
      res.setHeader('Cache-Control', 'no-store');
      const token = String(req.query?.token || '').trim();
      if (!/^[A-Za-z0-9_-]{43}$/.test(token)) {
        return res.status(400).json({ message: 'This loyalty card link is invalid.' });
      }
      await ensureLoyaltyTables();
      const cardRows = (await bqLoyaltyValuesGet('LoyaltyGoldCards!A:G')).data.values || [];
      const card = cardRows.slice(1).find((row) => row[1] === token);
      const status = card?.[5] || (card?.[3] ? 'active' : 'unassigned');
      if (!card || status !== 'active') {
        return res.status(409).json({ message: 'Only an active Gold card can start a member booking.' });
      }
      const email = normalizeLoyaltyEmail(card[4]);
      const memberRows = (await bqLoyaltyValuesGet('LoyaltyMembers!A:M')).data.values || [];
      const member = loyaltyGoldCardMember(cardRows.slice(1), memberRows.slice(1), card);
      if (!member) return res.status(404).json({ message: 'This card is not linked to an active member record.' });
      const bookingRows = (await bqFetchBookingRows(getBigQueryClient())).data.values || [];
      const previousBooking = bookingRows.slice(1)
        .filter((row) =>
          normalizeLoyaltyEmail(row[3]) === email &&
          loyaltyMemberNameMatchesCustomer(member[1], row[1]) &&
          row[4] && row[5] &&
          !/couple/i.test(String(row[5])) &&
          !String(row[0] || '').startsWith('WIX-') &&
          !['Cancelled', 'No Show'].includes(String(row[24] || '')),
        )
        .sort((first, second) => `${second[7]} ${normalizeBookingTime(second[8] || '')}`.localeCompare(`${first[7]} ${normalizeBookingTime(first[8] || '')}`))[0];
      const [firstName = '', ...lastNameParts] = String(member[1] || previousBooking?.[1] || '').trim().split(/\s+/);
      return res.status(200).json({
        customer: { firstName, lastName: lastNameParts.join(' '), email, phone: member[2] || previousBooking?.[2] || '' },
        lastBooking: previousBooking ? { branchName: previousBooking[4], serviceName: previousBooking[5] } : null,
      });
    }

    if (req.method === 'POST' && view === 'loyalty-gold-cards') {
      const count = Number(req.body?.count);
      if (!Number.isInteger(count) || count < 1 || count > 1000) {
        return res.status(400).json({ message: 'Choose a whole number of Gold cards between 1 and 1,000.' });
      }
      await ensureLoyaltyTables();
      const cardRows = (await bqLoyaltyValuesGet('LoyaltyGoldCards!A:F')).data.values || [];
      const existingIds = new Set(cardRows.slice(1).map((row) => row[0]).filter(Boolean));
      const existingTokens = new Set(cardRows.slice(1).map((row) => row[1]).filter(Boolean));
      const createdAt = new Date().toISOString();
      const cards = Array.from({ length: count }, () => createUniqueGoldCard(existingIds, existingTokens, createdAt));
      await bqLoyaltyValuesAppend('LoyaltyGoldCards!A:F', cards.map((card) => [
        card.cardId, card.token, card.createdAt, '', '', 'unassigned',
      ]));
      return res.status(200).json({ cards });
    }

    if (req.method === 'POST' && view === 'loyalty-gold-card-lost') {
      const token = String(req.body?.token || '').trim();
      if (!/^[A-Za-z0-9_-]{43}$/.test(token)) {
        return res.status(400).json({ message: 'This Gold card link is invalid.' });
      }
      await ensureLoyaltyTables();
      const bigquery = getBigQueryClient();
      const [job] = await bigquery.createQueryJob({
        query: `UPDATE ${loyaltyTableRef('LoyaltyGoldCards')} SET status = 'lost'
          WHERE token = @token AND (status = 'active' OR (status = '' AND claimed_at != ''))`,
        params: { token },
      });
      await job.getQueryResults();
      const [metadata] = await job.getMetadata();
      if (Number(metadata.statistics?.query?.numDmlAffectedRows) !== 1) {
        return res.status(409).json({ message: 'Only an active Gold card can be marked lost.' });
      }
      return res.status(200).json({ status: 'lost' });
    }

    if (req.method === 'POST' && view === 'loyalty-migrate') {
      await ensureLoyaltyTables();
      // Only tables that are still empty are filled, so re-running this is safe.
      const imported = await importLoyaltySheetData(getBigQueryClient());
      return res.status(200).json({ imported });
    }

    if (req.method === 'POST' && view === 'loyalty-settings') {
      const settings = validateLoyaltySettings(req.body?.settings);
      if (settings.membershipPlans.gold.freeHotStonePerMonth > 1) {
        return res.status(400).json({ message: 'Gold includes at most one free Hot Stone add-on per month.' });
      }
      await ensureLoyaltyTables();
      await bqLoyaltyValuesUpdate('LoyaltySettings!A2:B2', [[JSON.stringify(settings), new Date().toISOString()]]);
      return res.status(200).json({ settings });
    }

    if (req.method === 'POST' && view === 'loyalty-member') {
      const email = normalizeLoyaltyEmail(req.body?.email);
      const name = String(req.body?.name || '').trim().slice(0, 120);
      const phone = String(req.body?.phone || '').trim().slice(0, 50);
      const membershipType = String(req.body?.membershipType || '').toLowerCase();
      const organization = String(req.body?.organization || '').trim().slice(0, 120);
      const paidFrom = String(req.body?.paidFrom || '').trim();
      const paidThrough = String(req.body?.paidThrough || '').trim();
      const companyId = String(req.body?.companyId || '').trim().slice(0, 120);
      let companyContactEmail = normalizeLoyaltyEmail(req.body?.companyContactEmail);
      const initialTopUpPaid = req.body?.initialTopUpPaid === true;
      const isPrimaryOwner = membershipType === 'platinum' && req.body?.isPrimaryOwner === true;
      const goldCardToken = String(req.body?.goldCardToken || '').trim();
      const autoAssignGoldCard = req.body?.autoAssignGoldCard === true;
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !name || !['regular', 'gold', 'platinum', 'silver'].includes(membershipType)) {
        return res.status(400).json({ message: 'Enter a valid email, member name, and membership type.' });
      }
      if (goldCardToken && (membershipType !== 'gold' || !/^[A-Za-z0-9_-]{43}$/.test(goldCardToken))) {
        return res.status(400).json({ message: 'A Gold card can only be assigned to a Gold member.' });
      }
      if (autoAssignGoldCard && (membershipType !== 'gold' || goldCardToken)) {
        return res.status(400).json({ message: 'Choose either automatic Gold card assignment or a specific Gold card.' });
      }
      if (['silver', 'platinum'].includes(membershipType) && !organization) {
        return res.status(400).json({ message: 'Enter the company name for a corporate member.' });
      }
      if (companyContactEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(companyContactEmail)) {
        return res.status(400).json({ message: 'Enter a valid company contact email address.' });
      }
      if (initialTopUpPaid && membershipType !== 'platinum') {
        return res.status(400).json({ message: 'An initial top-up can only be recorded for a Platinum member.' });
      }
      if (paidThrough && !isValidMembershipDate(paidThrough)) {
        return res.status(400).json({ message: 'Paid-through date must be a valid YYYY-MM-DD date.' });
      }
      if (paidFrom && !isValidMembershipDate(paidFrom)) {
        return res.status(400).json({ message: 'Paid-from date must be a valid YYYY-MM-DD date.' });
      }
      if (paidFrom && paidThrough && paidFrom > paidThrough) {
        return res.status(400).json({ message: 'Paid-from date must be on or before the paid-through date.' });
      }
      const settings = await getLoyaltySettings();
      if (!settings.enabled) return res.status(409).json({ message: 'The loyalty program is currently paused.' });
      if (membershipType === 'gold' && (paidFrom || paidThrough) &&
          (!paidFrom || paidThrough !== membershipDateAfterMonths(paidFrom, Number(settings.membershipPlans.gold.durationMonths)))) {
        return res.status(409).json({ message: 'Gold dates must match the configured plan duration. Refresh and try again.' });
      }
      await ensureLoyaltyTables();
      const goldCardRows = membershipType === 'gold'
        ? (await bqLoyaltyValuesGet('LoyaltyGoldCards!A:G')).data.values || []
        : [];
      const membersResult = await bqLoyaltyValuesGet('LoyaltyMembers!A:M');
      const rows = membersResult.data.values || [];
      const sameEmailRows = rows.slice(1).map((row, index) => ({ row, index: index + 1 }))
        .filter(({ row }) => normalizeLoyaltyEmail(row[0]) === email);
      const requestedMemberId = String(req.body?.memberId || '').trim();
      const requestedCard = goldCardRows.slice(1).find((row) => row[1] === goldCardToken);
      const cardMemberId = String(requestedCard?.[6] || '');
      let existingIndex = -1;
      if (membershipType === 'gold') {
        const identity = requestedMemberId || cardMemberId;
        if (identity) existingIndex = rows.findIndex((row, index) => index > 0 && loyaltyMemberId(row) === identity);
        if (existingIndex < 1) {
          const named = sameEmailRows.find(({ row }) =>
            String(row[5] || '').toLowerCase() === 'gold' &&
            (String(row[1] || '').trim().toLowerCase() === name.toLowerCase() ||
             loyaltyMemberNameMatchesCustomer(name, row[1]) ||
             loyaltyMemberNameMatchesCustomer(row[1], name)),
          );
          if (named) existingIndex = named.index;
        }
        if (existingIndex < 1) {
          const standard = sameEmailRows.filter(({ row }) =>
            String(row[5] || '').toLowerCase() === 'regular' &&
            (!String(row[1] || '').trim() ||
             loyaltyMemberNameMatchesCustomer(row[1], name) ||
             loyaltyMemberNameMatchesCustomer(name, row[1])),
          );
          if (standard.length === 1) existingIndex = standard[0].index;
        }
      } else {
        existingIndex = rows.findIndex((row, index) => index > 0 && normalizeLoyaltyEmail(row[0]) === email);
      }
      if (existingIndex >= 1 && (goldCardToken || autoAssignGoldCard) &&
          !['regular', 'gold'].includes(String(rows[existingIndex][5] || '').toLowerCase())) {
        return res.status(409).json({ message: 'This email is already enrolled in another membership. Contact the clinic before linking a Gold card.' });
      }
      if (goldCardToken) {
        const cardRow = requestedCard;
        if (!cardRow) return res.status(404).json({ message: 'This Gold card was not found. Generate or check the card again.' });
        const cardStatus = cardRow[5] || (cardRow[3] ? 'active' : 'unassigned');
        if (dashboardSession?.role !== 'owner' && cardStatus !== 'unassigned') {
          return res.status(403).json({ message: 'Staff can only activate unassigned Gold cards.' });
        }
        if (cardStatus === 'lost') {
          return res.status(409).json({ message: 'This Gold card is marked lost. Scan an unassigned replacement card instead.' });
        }
        if (cardStatus === 'active' &&
            (normalizeLoyaltyEmail(cardRow[4]) !== email || existingIndex < 1 ||
             (cardRow[6] && String(cardRow[6]) !== loyaltyMemberId(rows[existingIndex])))) {
          return res.status(409).json({ message: 'This Gold card has already been assigned to another member.' });
        }
        const memberId = existingIndex >= 1 ? loyaltyMemberId(rows[existingIndex]) : '';
        const memberAlreadyHasCard = goldCardRows.slice(1).some((row) =>
          row[1] !== goldCardToken &&
          (row[5] || (row[3] ? 'active' : 'unassigned')) === 'active' &&
          (String(row[6] || normalizeLoyaltyEmail(row[4])) === memberId ||
           (!row[6] && memberId === email && normalizeLoyaltyEmail(row[4]) === email)),
        );
        if (memberAlreadyHasCard) {
          return res.status(409).json({ message: 'This member already has a Gold card assigned.' });
        }
      }
      if (membershipType === 'platinum' && !companyContactEmail) {
        companyContactEmail = normalizeLoyaltyEmail(rows.slice(1).find((row) =>
          String(row[5] || '').toLowerCase() === 'platinum' &&
          String(row[6] || '').trim().toLowerCase() === organization.toLowerCase() &&
          row[9],
        )?.[9]);
        if (!companyContactEmail && isPrimaryOwner) companyContactEmail = email;
      }
      if (membershipType === 'platinum' && initialTopUpPaid && !isPrimaryOwner) {
        const existingPrimary = rows.slice(1).find((row) =>
          String(row[5] || '').toLowerCase() === 'platinum' &&
          normalizeOrganizationKey(row[6]) === normalizeOrganizationKey(organization) &&
          isPrimaryContactFlag(row[10]),
        );
        const primaryHint = existingPrimary ? ` This company's primary contact on file is ${existingPrimary[1] || existingPrimary[0]}.` : '';
        return res.status(400).json({ message: `Only the company's primary owner/contact can receive a Platinum top-up.${primaryHint} Check "Primary owner/contact" to designate this person, or record the top-up on the existing primary contact instead.` });
      }
      if (membershipType === 'silver') {
        const employeeCount = rows.slice(1).filter((row, index) =>
          index + 1 !== existingIndex &&
          String(row[5] || '').toLowerCase() === 'silver' &&
          String(row[6] || '').trim().toLowerCase() === organization.toLowerCase(),
        ).length;
        if (employeeCount >= settings.membershipPlans.silver.maxEmployees) {
          return res.status(409).json({ message: `This corporate plan is limited to ${settings.membershipPlans.silver.maxEmployees} employees.` });
        }
      }
      const now = new Date().toISOString();
      const existing = existingIndex >= 1 ? rows[existingIndex] : [];
      const memberId = membershipType === 'gold'
        ? String(existing[12] || (existingIndex >= 1 || sameEmailRows.length === 0 ? email : crypto.randomUUID()))
        : String(existing[12] || '');
      const member = {
        email,
        memberId,
        name,
        phone,
        enrolledAt: existing[3] || now,
        membershipType,
        organization: ['silver', 'platinum'].includes(membershipType) ? organization : '',
        paidThrough: membershipType === 'regular' ? '' : paidThrough || existing[7] || '',
        paidFrom: membershipType === 'regular' ? '' : paidFrom || existing[11] || '',
        companyId: membershipType === 'platinum' ? companyId : '',
        companyContactEmail: membershipType === 'platinum' ? companyContactEmail : '',
        isPrimaryContact: isPrimaryOwner,
      };
      const values = [email, name, phone, member.enrolledAt, now, member.membershipType, member.organization, member.paidThrough, member.companyId, member.companyContactEmail, isPrimaryOwner ? 'Y' : '', member.paidFrom, member.memberId];
      if (existingIndex >= 1) {
        await bqLoyaltyValuesUpdate(`LoyaltyMembers!A${existingIndex + 1}:M${existingIndex + 1}`, [values]);
      } else {
        await bqLoyaltyValuesAppend('LoyaltyMembers!A:M', [values]);
      }
      let assignedGoldCard = null;
      if (membershipType === 'gold') {
        if (goldCardToken) {
          if (!(await claimLoyaltyGoldCard(goldCardToken, email, now, memberId))) {
            return res.status(409).json({ message: 'Another staff member assigned this Gold card at the same time. Refresh the card and member lists.' });
          }
          const row = goldCardRows.slice(1).find((candidate) => candidate[1] === goldCardToken);
          assignedGoldCard = { cardId: row[0], token: goldCardToken };
        } else {
          const existingCard = goldCardRows.slice(1).find((row) =>
            (row[5] || (row[3] ? 'active' : 'unassigned')) === 'active' &&
            normalizeLoyaltyEmail(row[4]) === email &&
            String(row[6] || normalizeLoyaltyEmail(row[4])) === memberId,
          );
          if (existingCard) {
            assignedGoldCard = { cardId: existingCard[0], token: existingCard[1] };
          } else {
            if (autoAssignGoldCard) assignedGoldCard = await assignAvailableGoldCard(goldCardRows.slice(1), email, now, memberId);
            if (!assignedGoldCard) {
              const existingIds = new Set(goldCardRows.slice(1).map((row) => row[0]).filter(Boolean));
              const existingTokens = new Set(goldCardRows.slice(1).map((row) => row[1]).filter(Boolean));
              assignedGoldCard = createUniqueGoldCard(existingIds, existingTokens, now);
              await bqLoyaltyValuesAppend('LoyaltyGoldCards!A:G', [[
                assignedGoldCard.cardId, assignedGoldCard.token, now, now, email, 'active', memberId,
              ]]);
            }
          }
        }
        member.goldCardId = assignedGoldCard.cardId;
        member.goldCardUrl = getGoldCardUrl(req, assignedGoldCard.token);
      }
      if (membershipType === 'platinum' && isPrimaryOwner) {
        await demoteOtherPrimaryContacts(sheets, rows.slice(1), organization, email);
      }
      if (membershipType === 'platinum' && companyContactEmail) {
        for (const [index, row] of rows.slice(1).entries()) {
          if (
            String(row[5] || '').toLowerCase() === 'platinum' &&
            String(row[6] || '').trim().toLowerCase() === organization.toLowerCase() &&
            normalizeLoyaltyEmail(row[9]) !== companyContactEmail
          ) {
            const rowNumber = index + 2;
            await bqLoyaltyValuesUpdate(`LoyaltyMembers!J${rowNumber}`, [[companyContactEmail]]);
          }
        }
      }
      let hoursBalance = 0;
      if (initialTopUpPaid) {
        await bqLoyaltyValuesAppend('LoyaltyLedger!A:J', [[
            crypto.randomUUID(), email, '', 'TOPUP', 0, 0,
            `Platinum top-up: $${settings.membershipPlans.platinum.topUpPrice.toFixed(2)} for ${settings.membershipPlans.platinum.includedHours} hours`,
            now, settings.membershipPlans.platinum.includedHours,
          ]]);
      }
      if (membershipType === 'platinum') {
        hoursBalance = loyaltyPlatinumHoursBalance(
          rows.slice(1),
          (await bqLoyaltyValuesGet('LoyaltyLedger!A:J')).data.values?.slice(1) || [],
          organization,
          email,
        );
      }
      member.hoursBalance = hoursBalance;
      let emailSent = false;
      let emailError = '';
      const businessProfile = await getBusinessProfile(sheets);
      try {
        await sendMembershipEmail(createGmailApi(), member, settings, businessProfile, initialTopUpPaid ? 'topup' : 'welcome', companyContactEmail);
        emailSent = true;
      } catch (error) {
        emailError = error.message || 'Membership email could not be sent.';
        console.error('Membership onboarding email error:', emailError);
      }
      let companyPortalUrl = '';
      if (membershipType === 'platinum' && organization && companyContactEmail) {
        try {
          const access = await ensureCompanyPortalAccess(sheets, organization, companyId, companyContactEmail);
          companyPortalUrl = getCompanyPortalUrl(req, access.token);
          if (access.isNew) {
            await sendCompanyPortalInviteEmail(createGmailApi(), {
              contactEmail: companyContactEmail,
              organization,
              businessProfile,
              portalUrl: companyPortalUrl,
            });
          }
        } catch (error) {
          console.error('Company portal setup error:', error.message || error);
        }
      }
      return res.status(200).json({
        member, emailSent, emailError, hoursBalance, companyPortalUrl,
        goldCard: assignedGoldCard ? { cardId: assignedGoldCard.cardId, url: member.goldCardUrl } : null,
      });
    }

    if (req.method === 'POST' && view === 'loyalty-remove-member') {
      const email = normalizeLoyaltyEmail(req.body?.email);
      const requestedMemberId = String(req.body?.memberId || '').trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ message: 'A valid member email is required.' });
      }
      await ensureLoyaltyTables();
      const membersResult = await bqLoyaltyValuesGet('LoyaltyMembers!A:M');
      const rows = membersResult.data.values || [];
      const matchingIndexes = rows.map((row, index) => ({ row, index }))
        .filter(({ row, index }) => index > 0 && normalizeLoyaltyEmail(row[0]) === email);
      if (matchingIndexes.length > 1 && !requestedMemberId) {
        return res.status(409).json({ message: 'Choose the individual member record to remove.' });
      }
      const selected = matchingIndexes.find(({ row }) =>
        !requestedMemberId || loyaltyMemberId(row) === requestedMemberId,
      );
      const rowIndex = selected?.index ?? -1;
      if (rowIndex < 1) return res.status(404).json({ message: 'No loyalty member was found for that email.' });
      const removedMember = {
        email,
        memberId: loyaltyMemberId(rows[rowIndex]),
        name: rows[rowIndex][1] || '',
        membershipType: String(rows[rowIndex][5] || '').toLowerCase(),
        organization: rows[rowIndex][6] || '',
      };
      await bqLoyaltyDeleteRows('LoyaltyMembers', [rowIndex + 1]);
      let emailSent = false;
      let emailError = '';
      try {
        const businessProfile = await getBusinessProfile(sheets);
        await sendFormattedLoyaltyEmail(createGmailApi(), {
          email,
          ccEmail: rows[rowIndex][9] || '',
          name: removedMember.name,
          subject: `${businessProfile.businessName} loyalty membership ended`,
          businessName: businessProfile.businessName,
          heading: 'Membership ended',
          intro: 'Your membership in the loyalty rewards program has been removed by our team.',
          details: [
            { label: 'Membership type', value: removedMember.membershipType || 'Not recorded' },
            ...(removedMember.organization ? [{ label: 'Company', value: removedMember.organization }] : []),
          ],
          note: 'If you believe this was a mistake or would like to re-enroll, please contact the clinic.',
        });
        emailSent = true;
      } catch (error) {
        emailError = error.message || 'Removal confirmation email could not be sent.';
        console.error('Loyalty member removal email error:', emailError);
      }
      return res.status(200).json({
        removed: removedMember,
        emailSent,
        emailError,
        removedContacts: await syncMarketingContactsWithDatabase(sheets, getBigQueryClient()),
      });
    }

    if (req.method === 'POST' && view === 'company-portal-link') {
      const organization = String(req.body?.organization || '').trim();
      const companyId = String(req.body?.companyId || '').trim();
      const companyContactEmail = normalizeLoyaltyEmail(req.body?.companyContactEmail);
      if (!organization) return res.status(400).json({ message: 'A company/organization name is required.' });
      if (!companyContactEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(companyContactEmail)) {
        return res.status(400).json({ message: 'A valid company contact email on file is required to create a portal link.' });
      }
      await ensureLoyaltyTables();
      const access = await ensureCompanyPortalAccess(sheets, organization, companyId, companyContactEmail);
      return res.status(200).json({ organization, portalUrl: getCompanyPortalUrl(req, access.token), joinUrl: getCompanyJoinUrl(req, access.joinToken) });
    }

    if (req.method === 'POST' && view === 'loyalty-remove-company') {
      const organization = String(req.body?.organization || '').trim();
      if (!organization) {
        return res.status(400).json({ message: 'A company/organization name is required.' });
      }
      await ensureLoyaltyTables();
      const membersResult = await bqLoyaltyValuesGet('LoyaltyMembers!A:J');
      const rows = membersResult.data.values || [];
      const matches = rows
        .map((row, index) => ({ row, rowNumber: index + 1 }))
        .filter(({ row, rowNumber }) =>
          rowNumber > 1 &&
          ['silver', 'platinum'].includes(String(row[5] || '').toLowerCase()) &&
          String(row[6] || '').trim().toLowerCase() === organization.toLowerCase(),
        );
      if (!matches.length) {
        const companyRows = await getCompanyPortalRows(sheets);
        const companyRowIndex = companyRows.findIndex((row, index) => index > 0 && normalizeOrganizationKey(row[0]) === normalizeOrganizationKey(organization));
        if (companyRowIndex < 1) return res.status(404).json({ message: 'No company members were found for that organization name.' });
        await bqLoyaltyDeleteRows('LoyaltyCompanies', [companyRowIndex + 1]);
        return res.status(200).json({ organization, removedCount: 0, removedEmails: [], emailsSent: 0, emailsFailed: 0 });
      }
      const removedEmails = matches.map(({ row }) => normalizeLoyaltyEmail(row[0]));
      const companyContactEmail = matches.find(({ row }) => row[9])?.row[9] || '';
      await bqLoyaltyDeleteRows('LoyaltyMembers', matches.map(({ rowNumber }) => rowNumber));
      try {
        const companyRows = await getCompanyPortalRows(sheets);
        const companyRowIndex = companyRows.findIndex((row, index) => index > 0 && normalizeOrganizationKey(row[0]) === normalizeOrganizationKey(organization));
        if (companyRowIndex >= 1) await bqLoyaltyDeleteRows('LoyaltyCompanies', [companyRowIndex + 1]);
      } catch (error) {
        console.error('Company portal cleanup error:', error.message || error);
      }
      const businessProfile = await getBusinessProfile(sheets);
      const emailResults = await Promise.allSettled(matches.map(({ row }) => sendFormattedLoyaltyEmail(createGmailApi(), {
        email: normalizeLoyaltyEmail(row[0]),
        ccEmail: companyContactEmail,
        name: row[1] || '',
        subject: `${businessProfile.businessName} loyalty membership ended`,
        businessName: businessProfile.businessName,
        heading: 'Membership ended',
        intro: `${organization}'s corporate loyalty membership with ${businessProfile.businessName} has been removed by our team.`,
        details: [
          { label: 'Membership type', value: String(row[5] || '').toLowerCase() },
          { label: 'Company', value: organization },
        ],
        note: 'If you believe this was a mistake or would like to re-enroll, please contact the clinic.',
      })));
      const emailsSent = emailResults.filter((result) => result.status === 'fulfilled').length;
      return res.status(200).json({
        organization,
        removedCount: matches.length,
        removedEmails,
        emailsSent,
        emailsFailed: matches.length - emailsSent,
      });
    }

    if (req.method === 'POST' && view === 'loyalty-clear-ledger') {
      const scope = String(req.body?.scope || '').trim().toLowerCase();
      if (scope !== 'member' && scope !== 'all') {
        return res.status(400).json({ message: 'Choose whether to clear one member or the entire ledger.' });
      }
      const email = normalizeLoyaltyEmail(req.body?.email);
      const requestedMemberId = String(req.body?.memberId || '').trim();
      if (scope === 'member' && !requestedMemberId && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ message: 'Choose a member to clear a single ledger.' });
      }
      // Wiping every entry is unrecoverable, so require the exact phrase the UI shows.
      if (scope === 'all' && String(req.body?.confirm || '').trim().toUpperCase() !== LOYALTY_LEDGER_RESET_PHRASE) {
        return res.status(400).json({ message: `Type ${LOYALTY_LEDGER_RESET_PHRASE} to confirm clearing the entire ledger.` });
      }
      await ensureLoyaltyTables();
      let member;
      if (scope === 'member') {
        const memberRows = (await bqLoyaltyValuesGet('LoyaltyMembers!A:M')).data.values?.slice(1) || [];
        const matches = memberRows.filter((row) =>
          requestedMemberId
            ? loyaltyMemberId(row) === requestedMemberId
            : normalizeLoyaltyEmail(row[0]) === email,
        );
        if (matches.length > 1) {
          return res.status(409).json({ message: 'This email belongs to multiple loyalty members. Select the specific member to clear.' });
        }
        member = matches[0];
        if (!member) return res.status(404).json({ message: 'That loyalty member could not be found.' });
      }
      const ledgerRows = (await bqLoyaltyValuesGet('LoyaltyLedger!A:K')).data.values || [];
      const rowNumbers = [];
      for (let index = 1; index < ledgerRows.length; index += 1) {
        const row = ledgerRows[index] || [];
        if (!row.some((cell) => String(cell || '').trim())) continue;
        if (scope === 'member' && !loyaltyLedgerBelongsToMember(row, member)) continue;
        rowNumbers.push(index + 1);
      }
      if (!rowNumbers.length) {
        return res.status(404).json({
          message: scope === 'member'
            ? 'That member has no recorded ledger entries to clear.'
            : 'The loyalty ledger is already empty.',
        });
      }
      await bqLoyaltyDeleteRows('LoyaltyLedger', rowNumbers);
      return res.status(200).json({ scope, email: scope === 'member' ? normalizeLoyaltyEmail(member[0]) : '', clearedCount: rowNumbers.length });
    }

    if (req.method === 'POST' && view === 'loyalty-topup') {
      const email = normalizeLoyaltyEmail(req.body?.email);
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ message: 'A valid Platinum member email is required.' });
      }
      const settings = await getLoyaltySettings();
      if (!settings.enabled) return res.status(409).json({ message: 'The loyalty program is currently paused.' });
      const membersResult = await bqLoyaltyValuesGet('LoyaltyMembers!A:K');
      const memberRows = membersResult.data.values || [];
      const member = memberRows.slice(1)
        .find((row) => normalizeLoyaltyEmail(row[0]) === email && String(row[5] || '').toLowerCase() === 'platinum');
      if (!member) return res.status(404).json({ message: 'No Platinum member was found for that email.' });
      if (!isPrimaryContactFlag(member[10])) {
        const organization = member[6] || '';
        const existingPrimary = memberRows.slice(1).find((row) =>
          String(row[5] || '').toLowerCase() === 'platinum' &&
          normalizeOrganizationKey(row[6]) === normalizeOrganizationKey(organization) &&
          normalizeLoyaltyEmail(row[0]) !== email &&
          isPrimaryContactFlag(row[10]),
        );
        const primaryHint = existingPrimary ? ` This company's primary contact on file is ${existingPrimary[1] || existingPrimary[0]}.` : '';
        return res.status(400).json({ message: `Only the company's primary owner/contact can receive a Platinum top-up.${primaryHint} Mark this person as the primary owner/contact to top them up.` });
      }
      await bqLoyaltyValuesAppend('LoyaltyLedger!A:J', [[
          crypto.randomUUID(), email, '', 'TOPUP', 0, 0,
          `Platinum top-up: $${settings.membershipPlans.platinum.topUpPrice.toFixed(2)} for ${settings.membershipPlans.platinum.includedHours} hours`,
          new Date().toISOString(), settings.membershipPlans.platinum.includedHours,
        ]]);
      const ledgerResult = await bqLoyaltyValuesGet('LoyaltyLedger!A:J');
      const hoursBalance = loyaltyPlatinumHoursBalance(memberRows.slice(1), ledgerResult.data.values?.slice(1) || [], member[6], email);
      let emailSent = false;
      let emailError = '';
      try {
        await sendMembershipEmail(createGmailApi(), {
          email: member[0],
          name: member[1],
          membershipType: 'platinum',
          organization: member[6],
          companyId: member[8],
          hoursBalance,
        }, settings, await getBusinessProfile(sheets), 'topup');
        emailSent = true;
      } catch (error) {
        emailError = error.message || 'Platinum balance email could not be sent.';
        console.error('Platinum top-up email error:', emailError);
      }
      return res.status(200).json({
        email,
        hoursAdded: settings.membershipPlans.platinum.includedHours,
        hoursBalance,
        emailSent,
        emailError,
      });
    }

    if (req.method === 'POST' && view === 'loyalty-set-primary-contact') {
      const email = normalizeLoyaltyEmail(req.body?.email);
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ message: 'A valid Platinum member email is required.' });
      }
      const makePrimary = req.body?.isPrimaryOwner === true;
      await ensureLoyaltyTables();
      const membersResult = await bqLoyaltyValuesGet('LoyaltyMembers!A:K');
      const rows = membersResult.data.values || [];
      const rowIndex = rows.findIndex((row, index) => index > 0 && normalizeLoyaltyEmail(row[0]) === email && String(row[5] || '').toLowerCase() === 'platinum');
      if (rowIndex < 1) return res.status(404).json({ message: 'No Platinum member was found for that email.' });
      const organization = rows[rowIndex][6] || '';
      await bqLoyaltyValuesUpdate(`LoyaltyMembers!K${rowIndex + 1}`, [[makePrimary ? 'Y' : '']]);
      if (makePrimary) {
        await demoteOtherPrimaryContacts(sheets, rows.slice(1), organization, email);
      }
      return res.status(200).json({ email, organization, isPrimaryContact: makePrimary });
    }

    if (req.method === 'POST' && view === 'loyalty-payment') {
      const email = normalizeLoyaltyEmail(req.body?.email);
      const organization = String(req.body?.organization || '').trim();
      const paidFrom = String(req.body?.paidFrom || '').trim();
      const paidThrough = String(req.body?.paidThrough || '').trim();
      if (!isValidMembershipDate(paidThrough)) {
        return res.status(400).json({ message: 'Paid-through date must be a valid YYYY-MM-DD date.' });
      }
      if (!isValidMembershipDate(paidFrom) || paidFrom > paidThrough) {
        return res.status(400).json({ message: 'Enter a valid paid-from date on or before the paid-through date.' });
      }
      const settings = await getLoyaltySettings();
      const requestedMemberId = String(req.body?.memberId || '').trim();
      const membersResult = await bqLoyaltyValuesGet('LoyaltyMembers!A:M');
      const rows = membersResult.data.values || [];
      const matches = rows.slice(1).map((row, index) => ({ row, rowNumber: index + 2 }))
        .filter(({ row }) => organization
          ? String(row[5] || '').toLowerCase() === 'silver' && String(row[6] || '').trim().toLowerCase() === organization.toLowerCase()
          : normalizeLoyaltyEmail(row[0]) === email && String(row[5] || '').toLowerCase() === 'gold' &&
            (!requestedMemberId || loyaltyMemberId(row) === requestedMemberId));
      if (!matches.length) return res.status(404).json({ message: 'No matching Gold member or Silver corporate account was found.' });
      if (!organization && !requestedMemberId && matches.length > 1) {
        return res.status(409).json({ message: 'Choose the individual Gold member before recording payment.' });
      }
      if (!organization && paidThrough !== membershipDateAfterMonths(paidFrom, Number(settings.membershipPlans.gold.durationMonths))) {
        return res.status(409).json({ message: 'Gold dates must match the configured plan duration. Refresh and try again.' });
      }
      if (organization && matches.length > settings.membershipPlans.silver.maxEmployees) {
        return res.status(409).json({ message: 'The corporate account exceeds the configured employee limit; adjust the roster before recording payment.' });
      }
      const updatedMembers = [];
      for (const { row, rowNumber } of matches) {
        const member = {
          email: normalizeLoyaltyEmail(row[0]),
          memberId: loyaltyMemberId(row),
          name: row[1] || '',
          membershipType: String(row[5] || '').toLowerCase(),
          organization: row[6] || '',
          paidFrom,
          paidThrough,
        };
        await bqLoyaltyValuesUpdate(`LoyaltyMembers!E${rowNumber}:H${rowNumber}`, [[new Date().toISOString(), row[5] || '', row[6] || '', paidThrough]]);
        await bqLoyaltyValuesUpdate(`LoyaltyMembers!L${rowNumber}`, [[paidFrom]]);
        updatedMembers.push(member);
      }
      const emailFailures = [];
      const businessProfile = await getBusinessProfile(sheets);
      for (const member of updatedMembers) {
        try {
          await sendMembershipEmail(createGmailApi(), member, settings, businessProfile, 'payment');
        } catch (error) {
          emailFailures.push({ email: member.email, reason: error.message || 'Payment email could not be sent.' });
        }
      }
      if (emailFailures.length) console.error('Membership payment notification failures:', emailFailures);
      return res.status(200).json({
        updatedCount: updatedMembers.length,
        paidFrom,
        paidThrough,
        emailsSent: updatedMembers.length - emailFailures.length,
        emailFailures,
      });
    }

    if (req.method === 'POST' && view === 'loyalty-award') {
      const bookingId = String(req.body?.bookingId || '').trim();
      const requestedMemberId = String(req.body?.memberId || '').trim();
      if (bookingId.startsWith('WIX-')) {
        return res.status(409).json({ code: 'NOT_APPLICABLE', message: 'Historical Wix bookings cannot consume current loyalty benefits or earn retroactive points.' });
      }
      if (!bookingId || bookingId.length > 100) {
        return res.status(400).json({ message: 'A valid booking ID is required.' });
      }
      const settings = await getLoyaltySettings();
      if (!settings.enabled) return res.status(409).json({ code: 'NOT_APPLICABLE', message: 'The loyalty program is currently paused.' });
      const bigquery = getBigQueryClient();
      const [membersResult, ledgerResult, bookingsResult] = await Promise.all([
        bqLoyaltyValuesGet('LoyaltyMembers!A:M'),
        bqLoyaltyValuesGet('LoyaltyLedger!A:K'),
        bqFetchBookingRows(bigquery),
      ]);
      const bookingRows = bookingsResult.data.values || [];
      const hasHeader = bookingRows[0]?.[0] === 'Booking ID';
      const rowIndex = bookingRows.findIndex((row, index) => index >= (hasHeader ? 1 : 0) && String(row[0] || '') === bookingId);
      if (rowIndex < 0) return res.status(404).json({ message: 'Booking was not found.' });
      const booking = bookingRows[rowIndex];
      const checkedInAndPaid = Boolean(booking[29]) && Number(booking[11]) > 0 &&
        (Number(booking[10]) || 0) + 0.005 >= Number(booking[11]) &&
        !['Cancelled', 'No Show'].includes(String(booking[24] || ''));
      if (req.body.auto === true) {
        const allowedBranches = dashboardSession?.role === 'owner' ? null : await getDashboardBranchNames(sheets, dashboardSession);
        if (allowedBranches && !allowedBranches.has(String(booking[4] || '').trim().toLowerCase())) {
          return res.status(403).json({ message: 'This booking is outside your assigned branch access.' });
        }
        if (!checkedInAndPaid) return res.status(409).json({ code: 'NOT_APPLICABLE', message: 'Check in the client and record full payment first.' });
      }
      if (readPackageUsage(booking[14])) return res.status(409).json({ code: 'NOT_APPLICABLE', message: 'This visit is covered by a prepaid package and cannot also consume loyalty benefits.' });
      const email = normalizeLoyaltyEmail(booking[3]);
      const memberRows = (membersResult.data.values || []).slice(1);
      const emailMembers = memberRows.filter((row) => normalizeLoyaltyEmail(row[0]) === email);
      const goldMembers = loyaltyGoldMembersForCustomer(emailMembers, email, booking[1]);
      const applicableMembers = goldMembers.length
        ? goldMembers
        : emailMembers.filter((row) => String(row[5] || '').toLowerCase() !== 'gold');
      if (!applicableMembers.length) return res.status(409).json({ code: 'NOT_APPLICABLE', message: 'This customer is not enrolled in the loyalty program.' });
      if (applicableMembers.length > 1 && !requestedMemberId) {
        return res.status(409).json({ code: 'CHOOSE_MEMBER', memberIds: applicableMembers.map(loyaltyMemberId), message: 'Choose which Gold member should receive points for this visit.' });
      }
      const member = requestedMemberId
        ? applicableMembers.find((row) => loyaltyMemberId(row) === requestedMemberId)
        : applicableMembers[0];
      if (!member) return res.status(409).json({ message: 'This member is not associated with the appointment.' });
      const memberId = loyaltyMemberId(member);
      if (!isRewardVisitOnOrAfterEnrollment(member[5], member[11], booking[7])) {
        return res.status(409).json({ message: 'Gold members can only earn points for visits on or after their enrollment date.' });
      }
      const ledgerRows = (ledgerResult.data.values || []).slice(1);
      if (ledgerRows.some((row) => ['EARN', 'USE'].includes(row[3]) &&
          String(row[2] || '') === bookingId && loyaltyLedgerBelongsToMember(row, member))) {
        return res.status(200).json({ alreadyAwarded: true, bookingId });
      }
      const total = Number(booking[11]) || 0;
      const paidAmount = Number(booking[10]) || 0;
      const durationMinutes = Number(booking[12]) || 60;
      const isPlatinum = String(member[5] || '').toLowerCase() === 'platinum';
      const isGold = String(member[5] || '').toLowerCase() === 'gold';
      const hotStoneRecorded = ledgerRows.some((row) => row[3] === 'HOTSTONE' &&
        String(row[2] || '') === bookingId && loyaltyLedgerBelongsToMember(row, member));
      if (isGold && /hot stone add-?on/i.test(String(booking[5] || '')) && !hotStoneRecorded &&
          !String(booking[25] || '').includes('Gold card scanned by ')) {
        return res.status(409).json({ message: 'Scan the Gold card in appointment details before recording this Hot Stone visit.' });
      }
      const availableHours = isPlatinum ? loyaltyPlatinumHoursBalance(memberRows, ledgerRows, member[6], email) : 0;
      const hoursUsed = isPlatinum && availableHours > 0
        ? Math.min(availableHours, durationMinutes / 60)
        : 0;
      const freeHotStone = false;
      if (!isAppointmentCompleteByTime(booking[7], booking[8], booking[12]) &&
          !(checkedInAndPaid && String(booking[7]) <= new Intl.DateTimeFormat('en-CA', { timeZone: CALENDAR_TIME_ZONE }).format(new Date()))) {
        return res.status(409).json({ message: 'Points can only be awarded after check-in with full payment, or once the treatment time has passed.' });
      }
      const fullyPaid = total > 0 && paidAmount + 0.005 >= total;
      if (!hoursUsed && !freeHotStone && !fullyPaid) {
        return res.status(409).json({ message: 'Record full payment before awarding points for this visit.' });
      }
      const points = fullyPaid && isRewardEligibleSession(booking[5])
        ? pointsForSessionDuration(settings.pointsPerSession, durationMinutes)
        : 0;
      const createdAt = new Date().toISOString();
      const ledgerEntries = [];
      if (hoursUsed) {
        ledgerEntries.push([
          crypto.randomUUID(), email, bookingId, 'USE', 0, 0,
          `Platinum session usage: ${booking[5] || 'massage service'}`, createdAt, -hoursUsed, '', memberId,
        ]);
      }
      if (points > 0) {
        ledgerEntries.push([
          crypto.randomUUID(), email, bookingId, 'EARN', points, 0,
          `Completed visit: ${booking[5] || 'massage service'}`,
          createdAt, 0, '', memberId,
        ]);
      }
      if (ledgerEntries.length) {
        if (isGold) {
          const entry = ledgerEntries[0];
          await bigquery.query({
            query: `BEGIN TRANSACTION;
              UPDATE ${loyaltyTableRef('LoyaltyMembers')} SET updated_at = updated_at
                WHERE row_index = (SELECT MIN(row_index) FROM ${loyaltyTableRef('LoyaltyMembers')});
              ASSERT @@row_count = 1 AS 'Loyalty ledger lock unavailable';
              UPDATE ${loyaltyTableRef('LoyaltyMembers')} SET updated_at = @now WHERE COALESCE(NULLIF(member_id, ''), LOWER(TRIM(email))) = @memberId AND LOWER(TRIM(email)) = @email AND LOWER(membership_type) = 'gold';
              ASSERT @@row_count = 1 AS 'Membership changed; refresh and retry';
              ASSERT (SELECT COUNT(*) FROM ${bookingsTableRef()} WHERE booking_id = @bookingId AND COALESCE(total, 0) = @total AND COALESCE(paid_amount, 0) = @paid AND COALESCE(service_name, '') = @service AND COALESCE(status_notes, '') = @statusNotes) = 1 AS 'Booking changed; refresh and retry';
              UPDATE ${bookingsTableRef()} SET status_notes = status_notes WHERE booking_id = @bookingId;
              ASSERT (SELECT COUNT(*) FROM ${loyaltyTableRef('LoyaltyLedger')} WHERE COALESCE(NULLIF(member_id, ''), LOWER(TRIM(email))) = @memberId AND booking_id = @bookingId AND type IN ('EARN', 'USE')) = 0 AS 'Visit already recorded';
              INSERT INTO ${loyaltyTableRef('LoyaltyLedger')} (row_index, transaction_id, email, booking_id, type, points, reward_value, description, created_at, hours, receipt_no, member_id)
              SELECT COALESCE(MAX(row_index), 1) + 1, @transactionId, @email, @bookingId, 'EARN', @points, '0', @description, @now, '0', '', @memberId FROM ${loyaltyTableRef('LoyaltyLedger')};
              COMMIT TRANSACTION;`,
            params: { email, memberId, bookingId, now: createdAt, total, paid: paidAmount, service: String(booking[5] || ''),
              statusNotes: String(booking[25] || ''), transactionId: entry[0], points: String(points), description: entry[6] },
          });
        } else {
          await bqLoyaltyValuesAppend('LoyaltyLedger!A:K', ledgerEntries);
        }
      }
      if (!points && !hoursUsed && !freeHotStone) {
        return res.status(409).json({ code: 'NOT_APPLICABLE', message: 'This visit does not qualify for points or prepaid hours.' });
      }
      let balanceEmailSent = true;
      let balanceEmailError = '';
      const businessProfile = await getBusinessProfile(sheets);
      const hoursBalance = isPlatinum ? loyaltyPlatinumHoursBalance(memberRows, [...ledgerRows, ...ledgerEntries], member[6], email) : 0;
      try {
        const pointsBalance = ledgerRows
          .filter((row) => loyaltyLedgerBelongsToMember(row, member))
          .reduce((sum, row) => sum + (Number(row[4]) || 0), 0) + points;
        await sendFormattedLoyaltyEmail(createGmailApi(), {
          email,
          name: member[1] || '',
          subject: `${businessProfile.businessName} rewards balance updated`,
          businessName: businessProfile.businessName,
          heading: 'Rewards balance updated',
          intro: `Your completed visit has been recorded${points ? ` and earned ${points.toLocaleString()} points` : ''}.`,
          details: [
            { label: 'Points balance', value: pointsBalance.toLocaleString() },
            ...(isPlatinum ? [{ label: 'Prepaid hours balance', value: `${hoursBalance.toFixed(2)} hours` }] : []),
            { label: 'Booking reference', value: bookingId },
          ],
          note: 'Your visit rewards and eligible prepaid-hour usage are now reflected in your account.',
        });
      } catch (error) {
        balanceEmailSent = false;
        balanceEmailError = error.message || 'Loyalty balance email could not be sent.';
        console.error('Loyalty award email error:', balanceEmailError);
      }
      let companyNotifySent = false;
      let companyNotifyError = '';
      const organization = String(member[6] || '').trim();
      const companyContactEmail = normalizeLoyaltyEmail(member[9]);
      if (hoursUsed > 0 && organization && companyContactEmail) {
        try {
          const access = await ensureCompanyPortalAccess(sheets, organization, member[8] || '', companyContactEmail);
          await sendCompanyUsageNotificationEmail(createGmailApi(), {
            contactEmail: companyContactEmail,
            organization,
            employeeName: member[1] || '',
            employeeEmail: email,
            serviceName: booking[5] || '',
            hoursUsed,
            hoursRemaining: hoursBalance,
            businessProfile,
            portalUrl: getCompanyPortalUrl(req, access.token),
          });
          companyNotifySent = true;
        } catch (error) {
          companyNotifyError = error.message || 'Company usage notification could not be sent.';
          console.error('Company usage notification error:', companyNotifyError);
        }
      }
      return res.status(200).json({ awarded: points > 0, points, hoursUsed, freeHotStone, bookingId, email, balanceEmailSent, balanceEmailError, companyNotifySent, companyNotifyError });
    }

    if (req.method === 'POST' && view === 'loyalty-redeem') {
      const email = normalizeLoyaltyEmail(req.body?.email);
      const requestedMemberId = String(req.body?.memberId || '').trim();
      const points = Number(req.body?.points);
      const bookingId = String(req.body?.bookingId || '').trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !bookingId || bookingId.length > 100) {
        return res.status(400).json({ message: 'A valid member email and paid booking are required to link the reward to its receipt.' });
      }
      const settings = await getLoyaltySettings();
      if (!settings.enabled) return res.status(409).json({ message: 'The loyalty program is currently paused.' });
      if (!Number.isInteger(points) || points < settings.redemptionPoints || points > 1000000 || points % settings.redemptionPoints !== 0) {
        return res.status(400).json({ message: `Redeem points in multiples of ${settings.redemptionPoints}.` });
      }
      const bigquery = getBigQueryClient();
      const [membersResult, ledgerResult, bookingsResult] = await Promise.all([
        bqLoyaltyValuesGet('LoyaltyMembers!A:M'),
        bqLoyaltyValuesGet('LoyaltyLedger!A:K'),
        bqFetchBookingRows(bigquery),
      ]);
      const emailMembers = (membersResult.data.values || []).slice(1)
        .filter((row) => normalizeLoyaltyEmail(row[0]) === email);
      if (emailMembers.length > 1 && !requestedMemberId) {
        return res.status(409).json({ message: 'Choose the individual member whose points you want to redeem.' });
      }
      const member = emailMembers.find((row) =>
        !requestedMemberId || loyaltyMemberId(row) === requestedMemberId,
      );
      if (!member) return res.status(404).json({ message: 'Loyalty member was not found.' });
      const memberId = loyaltyMemberId(member);
      const bookingRows = bookingsResult.data.values || [];
      const hasHeader = bookingRows[0]?.[0] === 'Booking ID';
      const booking = bookingRows.find((row, index) =>
        index >= (hasHeader ? 1 : 0) && String(row[0] || '') === bookingId,
      );
      if (!booking || normalizeLoyaltyEmail(booking[3]) !== email ||
          (String(member[5] || '').toLowerCase() === 'gold' &&
           !loyaltyGoldMembersForCustomer(emailMembers, email, booking[1])
             .some((candidate) => loyaltyMemberId(candidate) === memberId))) {
        return res.status(404).json({ message: 'The selected receipt booking was not found for this loyalty member.' });
      }
      if (readPackageUsage(booking[14])) return res.status(409).json({ message: 'A package-covered visit cannot also redeem a loyalty discount.' });
      const bookingTotal = Number(booking[11]) || 0;
      if (!bookingTotal || (Number(booking[10]) || 0) + 0.005 < bookingTotal) {
        return res.status(409).json({ message: 'A loyalty discount can only be linked to a fully paid booking.' });
      }
      if (booking[18]) {
        return res.status(409).json({ message: `Receipt ${booking[18]} has already been issued. Select a paid booking before its receipt is issued.` });
      }
      const allTransactions = (ledgerResult.data.values || []).slice(1);
      const memberTransactions = allTransactions.filter((row) => loyaltyLedgerBelongsToMember(row, member));
      if (allTransactions.some((row) =>
        normalizeLoyaltyEmail(row[1]) === email && row[3] === 'REDEEM' && String(row[2] || '') === bookingId,
      )) {
        return res.status(409).json({ message: 'A loyalty redemption is already linked to this booking.' });
      }
      const balance = memberTransactions.reduce((sum, row) => sum + (Number(row[4]) || 0), 0);
      if (points > balance) return res.status(409).json({ message: `Insufficient points. Available balance: ${balance}.` });
      const preDiscountSubtotal = preTaxSubtotal(bookingTotal, booking[5], booking[9]);
      const rewardValue = Math.round(preDiscountSubtotal * (points / settings.redemptionPoints) * settings.redemptionDiscountPercent) / 100;
      if (rewardValue > preDiscountSubtotal + 0.005) {
        return res.status(409).json({ message: 'The selected points redemption is greater than the eligible pre-tax purchase amount.' });
      }
      const now = new Date().toISOString();
      await bqLoyaltyValuesAppend('LoyaltyLedger!A:K', [[crypto.randomUUID(), email, bookingId, 'REDEEM', -points, rewardValue, `Redeemed for $${rewardValue.toFixed(2)}; pending receipt for booking ${bookingId}`, now, 0, '', memberId]]);
      const pointsBalance = balance - points;
      let emailSent = false;
      let emailError = '';
      try {
        await sendLoyaltyRedemptionEmail(createGmailApi(), {
          email,
          name: member[1] || '',
        }, {
          points,
          rewardValue,
          bookingId,
          pointsBalance,
        }, await getBusinessProfile(sheets));
        emailSent = true;
      } catch (error) {
        emailError = error.message || 'Redemption confirmation email could not be sent.';
        console.error('Loyalty redemption email error:', emailError);
      }
      return res.status(200).json({
        email,
        bookingId,
        redeemedPoints: points,
        rewardValue,
        remainingPoints: pointsBalance,
        emailSent,
        emailError,
      });
    }

    if (req.method === 'GET' && view === 'google-ads-report') {
      res.setHeader('Cache-Control', 'no-store');
      const missingSettings = [
        ['GOOGLE_ADS_DEVELOPER_TOKEN', GOOGLE_ADS_DEVELOPER_TOKEN],
        ['GOOGLE_ADS_CUSTOMER_ID', GOOGLE_ADS_CUSTOMER_ID],
        ['GOOGLE_ADS_CLIENT_ID', GOOGLE_ADS_CLIENT_ID],
        ['GOOGLE_ADS_CLIENT_SECRET', GOOGLE_ADS_CLIENT_SECRET],
        ['GOOGLE_ADS_REFRESH_TOKEN', GOOGLE_ADS_REFRESH_TOKEN],
      ].filter(([, value]) => !value).map(([setting]) => setting);
      if (missingSettings.length) {
        return res.status(200).json({ configured: false, missingSettings });
      }

      const customerId = GOOGLE_ADS_CUSTOMER_ID.replace(/\D/g, '');
      const loginCustomerId = GOOGLE_ADS_LOGIN_CUSTOMER_ID.replace(/\D/g, '');
      if (!/^\d{10}$/.test(customerId) || (GOOGLE_ADS_LOGIN_CUSTOMER_ID && !/^\d{10}$/.test(loginCustomerId))) {
        return res.status(500).json({ message: 'Google Ads customer IDs must contain exactly 10 digits (hyphens are optional).' });
      }
      if (!/^v\d+$/.test(GOOGLE_ADS_API_VERSION)) {
        return res.status(500).json({ message: 'GOOGLE_ADS_API_VERSION must use the format vNN.' });
      }
      const isValidDate = (value) => {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(value || '')) return false;
        const parsedDate = new Date(`${value}T00:00:00Z`);
        return Number.isFinite(parsedDate.getTime()) && parsedDate.toISOString().slice(0, 10) === value;
      };
      const startDate = String(req.query.startDate || '');
      const endDate = String(req.query.endDate || '');
      if (!isValidDate(startDate) || !isValidDate(endDate) || startDate > endDate || endDate > new Date().toISOString().slice(0, 10)) {
        return res.status(400).json({ message: 'Choose a valid start and end date for the Google Ads report.' });
      }

      const adsOAuthClient = new google.auth.OAuth2(GOOGLE_ADS_CLIENT_ID, GOOGLE_ADS_CLIENT_SECRET);
      adsOAuthClient.setCredentials({ refresh_token: GOOGLE_ADS_REFRESH_TOKEN });
      const { token } = await adsOAuthClient.getAccessToken();
      if (!token) throw new Error('Google Ads OAuth did not return an access token');

      const adsHeaders = {
        Authorization: `Bearer ${token}`,
        'developer-token': GOOGLE_ADS_DEVELOPER_TOKEN,
        'Content-Type': 'application/json',
      };
      if (loginCustomerId) adsHeaders['login-customer-id'] = loginCustomerId;
      const searchAds = async (query, pageToken) => {
        const adsResponse = await fetch(
          `https://googleads.googleapis.com/${GOOGLE_ADS_API_VERSION}/customers/${customerId}/googleAds:search`,
          {
            method: 'POST',
            headers: adsHeaders,
            body: JSON.stringify({ query, ...(pageToken ? { pageToken } : {}) }),
          },
        );
        const adsData = await adsResponse.json();
        if (!adsResponse.ok) {
          const upstreamMessage = adsData.error?.message || 'Google Ads API request failed.';
          const statusCode = adsResponse.status === 401 || adsResponse.status === 403 ? adsResponse.status : 502;
          const error = new Error(upstreamMessage);
          error.statusCode = statusCode;
          throw error;
        }
        return adsData;
      };

      const query = `SELECT campaign.id, campaign.name, campaign.status, metrics.impressions, metrics.clicks, metrics.cost_micros, metrics.conversions FROM campaign WHERE segments.date BETWEEN '${startDate}' AND '${endDate}' AND campaign.status != 'REMOVED' ORDER BY metrics.impressions DESC`;
      const results = [];
      let pageToken;
      do {
        const page = await searchAds(query, pageToken);
        results.push(...(page.results || []));
        pageToken = page.nextPageToken;
      } while (pageToken);
      const customerData = await searchAds('SELECT customer.currency_code FROM customer LIMIT 1');
      const campaigns = results.map((result) => ({
        id: String(result.campaign?.id || ''),
        name: result.campaign?.name || 'Unnamed campaign',
        status: result.campaign?.status || 'UNKNOWN',
        impressions: Number(result.metrics?.impressions || 0),
        clicks: Number(result.metrics?.clicks || 0),
        cost: Number(result.metrics?.costMicros || 0) / 1_000_000,
        conversions: Number(result.metrics?.conversions || 0),
      }));
      return res.status(200).json({
        configured: true,
        customerId,
        currencyCode: customerData.results?.[0]?.customer?.currencyCode || null,
        dateRange: `${startDate} to ${endDate}`,
        campaigns,
        totals: campaigns.reduce((totals, campaign) => ({
          impressions: totals.impressions + campaign.impressions,
          clicks: totals.clicks + campaign.clicks,
          cost: totals.cost + campaign.cost,
          conversions: totals.conversions + campaign.conversions,
        }), { impressions: 0, clicks: 0, cost: 0, conversions: 0 }),
      });
    }

    if (req.method === 'POST' && req.query?.view === 'therapist-note') {
      res.setHeader('Cache-Control', 'no-store');
      if (!isSameOriginRequest(req)) {
        return res.status(403).json({ message: 'Note update origin is not allowed' });
      }
      const session = getTherapistSession(req);
      if (!session) return res.status(401).json({ message: 'Therapist sign-in required' });
      const bookingId = String(req.body?.bookingId || '').trim();
      const category = String(req.body?.category || '').trim();
      const note = String(req.body?.note || '').trim();
      const allowedCategories = ['Treatment note', 'Progress update', 'Follow-up', 'Rebooking'];
      if (!bookingId || !allowedCategories.includes(category) || !note || note.length > 3000) {
        return res.status(400).json({ message: 'Choose a patient, note type, and enter a note of no more than 3,000 characters.' });
      }

      const bigquery = getBigQueryClient();
      const [accountsResult, bookingResult] = await Promise.all([
        sheets.spreadsheets.values.get({
          spreadsheetId: PATIENT_HISTORY_SPREADSHEET_ID,
          range: 'TherapistAccounts!A:F',
        }).catch((error) => {
          if (error.code === 400) return { data: { values: [] } };
          throw error;
        }),
        bqFetchBookingRows(bigquery),
      ]);
      const sheetAccount = (accountsResult.data.values || []).slice(1)
        .map((row) => ({ id: row[0], name: row[2], status: row[4] }))
        .find((item) => item.id === session.therapistId);
      if (sheetAccount && sheetAccount.status !== 'approved') {
        return res.status(403).json({ message: 'Therapist account is not approved' });
      }
      const account = sheetAccount || getTherapistAccounts().find((item) => item.id === session.therapistId);
      if (!account) return res.status(401).json({ message: 'Therapist account is not available' });
      const assignedBooking = (bookingResult.data.values || [])
        .find((row) => row[0] === bookingId && row[6] === account.name);
      if (!assignedBooking) {
        return res.status(404).json({ message: 'That appointment is not assigned to your therapist account.' });
      }

      await ensureTherapistNotesSheet(sheets);
      const createdAt = new Date().toISOString();
      const savedNote = {
        noteId: crypto.randomUUID(),
        bookingId,
        patientName: assignedBooking[1] || '',
        category,
        note,
        createdAt,
      };
      await sheets.spreadsheets.values.append({
        spreadsheetId: PATIENT_HISTORY_SPREADSHEET_ID,
        range: 'TherapistNotes!A:G',
        valueInputOption: 'RAW',
        requestBody: {
          values: [[savedNote.noteId, session.therapistId, bookingId, savedNote.patientName, category, note, createdAt]],
        },
      });
      return res.status(201).json({ note: savedNote });
    }

    if (req.method === 'POST' && req.query?.view === 'therapist-profile') {
      res.setHeader('Cache-Control', 'no-store');
      if (!isSameOriginRequest(req)) {
        return res.status(403).json({ message: 'Profile update origin is not allowed' });
      }
      const session = getTherapistSession(req);
      if (!session) return res.status(401).json({ message: 'Therapist sign-in required' });

      const accountsResult = await sheets.spreadsheets.values.get({
        spreadsheetId: PATIENT_HISTORY_SPREADSHEET_ID,
        range: 'TherapistAccounts!A:F',
      }).catch((error) => {
        if (error.code === 400) return { data: { values: [] } };
        throw error;
      });
      const sheetAccount = (accountsResult.data.values || []).slice(1)
        .map((row) => ({ id: row[0], name: row[2], status: row[4] }))
        .find((item) => item.id === session.therapistId);
      if (sheetAccount && sheetAccount.status !== 'approved') {
        return res.status(403).json({ message: 'Therapist account is not approved' });
      }
      const account = sheetAccount || getTherapistAccounts().find((item) => item.id === session.therapistId);
      if (!account) return res.status(401).json({ message: 'Therapist account is not available' });

      const profile = {
        email: String(req.body?.email || '').trim().slice(0, 254),
        phone: String(req.body?.phone || '').trim().slice(0, 40),
        specialties: String(req.body?.specialties || '').trim().slice(0, 300),
        certifications: String(req.body?.certifications || '').trim().slice(0, 300),
        bio: String(req.body?.bio || '').trim().slice(0, 1200),
      };
      if (profile.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(profile.email)) {
        return res.status(400).json({ message: 'Enter a valid email address.' });
      }

      await ensureTherapistProfilesSheet(sheets);
      const profileRowsResult = await sheets.spreadsheets.values.get({
        spreadsheetId: PATIENT_HISTORY_SPREADSHEET_ID,
        range: 'TherapistProfiles!A:G',
      });
      const profileRows = profileRowsResult.data.values || [];
      const profileRowIndex = profileRows.slice(1).findIndex((row) => row[0] === session.therapistId);
      const updatedAt = new Date().toISOString();
      const values = [
        session.therapistId,
        profile.email,
        profile.phone,
        profile.specialties,
        profile.certifications,
        profile.bio,
        updatedAt,
      ];
      if (profileRowIndex >= 0) {
        const sheetRow = profileRowIndex + 2;
        await sheets.spreadsheets.values.update({
          spreadsheetId: PATIENT_HISTORY_SPREADSHEET_ID,
          range: `TherapistProfiles!A${sheetRow}:G${sheetRow}`,
          valueInputOption: 'RAW',
          requestBody: { values: [values] },
        });
      } else {
        await sheets.spreadsheets.values.append({
          spreadsheetId: PATIENT_HISTORY_SPREADSHEET_ID,
          range: 'TherapistProfiles!A:G',
          valueInputOption: 'RAW',
          requestBody: { values: [values] },
        });
      }
      return res.status(200).json({ profile: { ...profile, updatedAt } });
    }

    if (view === 'company-portal' && req.method === 'GET') {
      const token = String(req.query?.token || '');
      if (!/^[a-f0-9]{48}$/.test(token)) {
        return res.status(400).json({ message: 'This company portal link is invalid or incomplete.' });
      }
      await ensureLoyaltyTables();
      const company = await findCompanyPortalByToken(sheets, token);
      if (!company) return res.status(404).json({ message: 'This company portal link is invalid or no longer active.' });
      // Companies created before employee self-signup existed have no join token stored yet.
      let joinToken = company.joinToken;
      if (!joinToken) {
        try {
          joinToken = (await ensureCompanyPortalAccess(sheets, company.organization, company.companyId, company.contactEmail)).joinToken;
        } catch (error) {
          console.error('Company join token backfill error:', error.message);
        }
      }
      const [membersResult, ledgerResult] = await Promise.all([
        bqLoyaltyValuesGet('LoyaltyMembers!A:K'),
        bqLoyaltyValuesGet('LoyaltyLedger!A:J'),
      ]);
      const orgKey = normalizeOrganizationKey(company.organization);
      const memberRows = (membersResult.data.values || []).slice(1);
      const employeeRows = memberRows
        .filter((row) => String(row[5] || '').toLowerCase() === 'platinum' && normalizeOrganizationKey(row[6]) === orgKey);
      const ledgerRows = (ledgerResult.data.values || []).slice(1);
      const employeeEmails = new Set(employeeRows.map((row) => normalizeLoyaltyEmail(row[0])));
      // Hours are pooled per company: every employee shares one balance, funded only by the
      // primary owner/contact's top-ups, so each employee's own usage is shown separately from
      // the one shared remaining-hours figure (in `totals`).
      const sharedHoursBalance = loyaltyPlatinumHoursBalance(memberRows, ledgerRows, company.organization, '');
      const employees = employeeRows.map((row) => {
        const email = normalizeLoyaltyEmail(row[0]);
        const hoursUsedByEmployee = Math.abs(
          ledgerRows.filter((ledgerRow) => ledgerRow[3] === 'USE' && normalizeLoyaltyEmail(ledgerRow[1]) === email)
            .reduce((sum, ledgerRow) => sum + (Number(ledgerRow[8]) || 0), 0),
        );
        return {
          email,
          name: row[1] || '',
          phone: row[2] || '',
          enrolledAt: row[3] || '',
          isPrimaryContact: isPrimaryContactFlag(row[10]),
          hoursUsedByEmployee,
        };
      }).sort((a, b) => (b.isPrimaryContact - a.isPrimaryContact) || a.name.localeCompare(b.name) || a.email.localeCompare(b.email));
      const employeeNameByEmail = new Map(employees.map((employee) => [employee.email, employee.name]));
      const companyLedgerRows = ledgerRows.filter((row) => employeeEmails.has(normalizeLoyaltyEmail(row[1])));
      const topUps = companyLedgerRows
        .filter((row) => row[3] === 'TOPUP')
        .map((row) => ({
          email: normalizeLoyaltyEmail(row[1]),
          employeeName: employeeNameByEmail.get(normalizeLoyaltyEmail(row[1])) || '',
          createdAt: row[7] || '',
          hoursAdded: Number(row[8]) || 0,
          description: row[6] || '',
        }))
        .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
        .slice(0, 50);
      const usage = companyLedgerRows
        .filter((row) => row[3] === 'USE')
        .map((row) => ({
          email: normalizeLoyaltyEmail(row[1]),
          employeeName: employeeNameByEmail.get(normalizeLoyaltyEmail(row[1])) || '',
          createdAt: row[7] || '',
          hoursUsed: Math.abs(Number(row[8]) || 0),
          description: row[6] || '',
          bookingId: row[2] || '',
        }))
        .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
        .slice(0, 50);
      const totals = {
        employeeCount: employees.length,
        hoursBalance: sharedHoursBalance,
        hoursToppedUpAllTime: companyLedgerRows.filter((row) => row[3] === 'TOPUP').reduce((sum, row) => sum + (Number(row[8]) || 0), 0),
        hoursUsedAllTime: Math.abs(companyLedgerRows.filter((row) => row[3] === 'USE').reduce((sum, row) => sum + (Number(row[8]) || 0), 0)),
      };
      return res.status(200).json({
        organization: company.organization,
        companyId: company.companyId,
        contactEmail: company.contactEmail,
        joinUrl: getCompanyJoinUrl(req, joinToken),
        employees,
        topUps,
        usage,
        totals,
      });
    }

    // Employee-facing join link. Deliberately returns only the company name and the Platinum
    // plan benefits - never the employee roster, top-ups, or usage history that the admin
    // `company-portal` view exposes.
    if (view === 'company-join' && req.method === 'GET') {
      const joinToken = String(req.query?.token || '');
      if (!/^[a-f0-9]{48}$/.test(joinToken)) {
        return res.status(400).json({ message: 'This signup link is invalid or incomplete.' });
      }
      await ensureLoyaltyTables();
      const company = await findCompanyByJoinToken(sheets, joinToken);
      if (!company) return res.status(404).json({ message: 'This signup link is invalid or no longer active.' });
      const settings = await getLoyaltySettings();
      return res.status(200).json({
        organization: company.organization,
        enabled: !!settings.enabled,
        platinum: {
          discountPercent: Number(settings.membershipPlans?.platinum?.discountPercent) || 0,
          includedHours: Number(settings.membershipPlans?.platinum?.includedHours) || 0,
          hotStoneDiscount: Number(settings.membershipPlans?.platinum?.hotStoneDiscount) || 0,
        },
      });
    }

    if (view === 'company-join-signup' && req.method === 'POST') {
      const joinToken = String(req.body?.token || '');
      if (!/^[a-f0-9]{48}$/.test(joinToken)) {
        return res.status(400).json({ message: 'This signup link is invalid or incomplete.' });
      }
      await ensureLoyaltyTables();
      const company = await findCompanyByJoinToken(sheets, joinToken);
      if (!company) return res.status(404).json({ message: 'This signup link is invalid or no longer active.' });
      return enrollCompanyEmployee(sheets, res, company, req.body);
    }

    if (view === 'company-portal-signup' && req.method === 'POST') {
      const token = String(req.body?.token || '');
      if (!/^[a-f0-9]{48}$/.test(token)) {
        return res.status(400).json({ message: 'This company portal link is invalid or incomplete.' });
      }
      await ensureLoyaltyTables();
      const company = await findCompanyPortalByToken(sheets, token);
      if (!company) return res.status(404).json({ message: 'This company portal link is invalid or no longer active.' });
      return enrollCompanyEmployee(sheets, res, company, req.body);
    }

    if (view === 'company-portal-bulk-signup' && req.method === 'POST') {
      const token = String(req.body?.token || '');
      if (!/^[a-f0-9]{48}$/.test(token)) {
        return res.status(400).json({ message: 'This company portal link is invalid or incomplete.' });
      }
      await ensureLoyaltyTables();
      const company = await findCompanyPortalByToken(sheets, token);
      if (!company) return res.status(404).json({ message: 'This company portal link is invalid or no longer active.' });
      const settings = await getLoyaltySettings();
      if (!settings.enabled) return res.status(409).json({ message: 'The loyalty program is currently paused.' });
      const incoming = Array.isArray(req.body?.employees) ? req.body.employees.slice(0, 200) : [];
      if (!incoming.length) return res.status(400).json({ message: 'Upload a file with at least one employee row.' });
      const membersResult = await bqLoyaltyValuesGet('LoyaltyMembers!A:K');
      const rows = membersResult.data.values || [];
      const existingEmails = new Set(rows.slice(1).map((row) => normalizeLoyaltyEmail(row[0])));
      const now = new Date().toISOString();
      const seen = new Set();
      const toCreate = [];
      const results = [];
      for (const entry of incoming) {
        const email = normalizeLoyaltyEmail(entry?.email);
        const name = String(entry?.name || '').trim().slice(0, 120);
        const phone = String(entry?.phone || '').trim().slice(0, 50);
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !name) {
          results.push({ email: entry?.email || '', name, status: 'skipped', reason: 'Missing a valid name and email.' });
          continue;
        }
        if (existingEmails.has(email) || seen.has(email)) {
          results.push({ email, name, status: 'skipped', reason: 'Already enrolled.' });
          continue;
        }
        seen.add(email);
        toCreate.push([email, name, phone, now, now, 'platinum', company.organization, '', company.companyId, company.contactEmail, '']);
        results.push({ email, name, status: 'created' });
      }
      if (toCreate.length) {
        await bqLoyaltyValuesAppend('LoyaltyMembers!A:K', toCreate);
      }
      const businessProfile = await getBusinessProfile(sheets);
      const ledgerRows = (await bqLoyaltyValuesGet('LoyaltyLedger!A:J')).data.values?.slice(1) || [];
      const hoursBalance = loyaltyPlatinumHoursBalance(rows.slice(1), ledgerRows, company.organization, '');
      const emailResults = await Promise.allSettled(toCreate.map(([email, name, phone]) => sendMembershipEmail(createGmailApi(), {
        email, name, phone, membershipType: 'platinum', organization: company.organization, companyId: company.companyId, hoursBalance,
      }, settings, businessProfile, 'welcome', company.contactEmail)));
      emailResults.forEach((result, index) => {
        const row = results.find((entry) => entry.status === 'created' && entry.email === toCreate[index][0]);
        if (row) row.emailSent = result.status === 'fulfilled';
      });
      return res.status(200).json({
        createdCount: toCreate.length,
        skippedCount: results.length - toCreate.length,
        results,
      });
    }

    if (view === 'unsubscribe' && req.method === 'GET') {
      const token = String(req.query?.token || '');
      if (!/^[a-f0-9]{64}$/.test(token)) {
        return res.status(400).json({ message: 'This unsubscribe link is invalid or incomplete.' });
      }
      const contacts = await getMarketingContactRows(sheets);
      const contact = contacts.find((row) => row[5] === token && ['subscribed', 'not_opted_in'].includes(String(row[2] || '').trim().toLowerCase()));
      const message = contact
        ? 'Confirm that you want to unsubscribe from MY THAI THAI marketing emails.'
        : 'This email address is already unsubscribed, or this link is no longer valid.';
      const form = contact
        ? `<form method="post" action="/api/booking?view=unsubscribe&amp;token=${encodeURIComponent(token)}"><input type="hidden" name="token" value="${encodeURIComponent(token)}"><button type="submit">Unsubscribe</button></form>`
        : '';
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).send(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Email preferences</title><body style="font:16px Arial,sans-serif;background:#f3f5f4;color:#18251f;padding:32px"><main style="max-width:520px;margin:10vh auto;background:white;border:1px solid #e2e9e5;border-radius:16px;padding:28px"><h1 style="font-size:22px">Email preferences</h1><p>${message}</p>${form}<style>button{background:#073d32;color:white;border:0;border-radius:8px;padding:12px 18px;font-weight:bold;cursor:pointer}</style></main></body></html>`);
    }

    if (view === 'unsubscribe' && req.method === 'POST') {
      const token = String(req.query?.token || req.body?.token || '');
      if (!/^[a-f0-9]{64}$/.test(token)) {
        return res.status(400).json({ message: 'This unsubscribe link is invalid or incomplete.' });
      }
      const contacts = await getMarketingContactRows(sheets);
      const rowIndex = contacts.findIndex((row) => row[5] === token && ['subscribed', 'not_opted_in'].includes(String(row[2] || '').trim().toLowerCase()));
      if (rowIndex < 0) {
        return res.status(200).json({ status: 'already_unsubscribed' });
      }
      const row = contacts[rowIndex];
      await sheets.spreadsheets.values.update({
        spreadsheetId: process.env.GOOGLE_SPREADSHEET_ID,
        range: `MarketingContacts!C${rowIndex + 2}:G${rowIndex + 2}`,
        valueInputOption: 'RAW',
        requestBody: { values: [['unsubscribed', row[3] || '', row[4] || '', row[5], new Date().toISOString()]] },
      });
      if (req.headers['list-unsubscribe'] || req.body?.['List-Unsubscribe']) {
        return res.status(200).json({ status: 'unsubscribed' });
      }
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).send('<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Email preferences</title><body style="font:16px Arial,sans-serif;background:#f3f5f4;color:#18251f;padding:32px"><main style="max-width:520px;margin:10vh auto;background:white;border:1px solid #e2e9e5;border-radius:16px;padding:28px"><h1 style="font-size:22px">You are unsubscribed</h1><p>You will no longer receive marketing emails from MY THAI THAI. Booking and receipt emails are not affected.</p></main></body></html>');
    }

    if (req.method === 'GET' && view === 'campaign-audience-options') {
      const bigquery = getBigQueryClient();
      const bookingResult = await bqFetchBookingRows(bigquery);
      const allRows = bookingResult.data.values || [];
      const bookingRows = allRows[0]?.[0] === 'Booking ID' ? allRows.slice(1) : allRows;
      const options = audienceFilterOptions(bookingRows);
      return res.status(200).json({
        branches: options.branches,
        services: options.services,
        membershipTypes: options.membershipTypes,
        weekdays: options.weekdays,
        geminiReady: Boolean(GEMINI_API_KEY),
        geminiBlockReason: GEMINI_API_KEY
          ? ''
          : 'Add GEMINI_API_KEY to Vercel Environment Variables and redeploy to enable Gemini audience matching. Keyword matching is used until then.',
      });
    }

    if (req.method === 'POST' && view === 'campaign-audience') {
      const bigquery = getBigQueryClient();
      const audience = await resolveMarketingAudience(sheets, bigquery, readAudienceRequest(req.body));
      const businessProfile = await getBusinessProfile(sheets);
      const sendBlockReason = getCampaignSendBlockReason(businessProfile);
      return res.status(200).json({
        description: audience.criteria.description,
        count: audience.recipients.length,
        matchedOptedInCount: audience.recipients.filter((recipient) => recipient.optedIn).length,
        subscriberCount: audience.subscriberCount,
        includeNonOptedIn: req.body?.includeNonOptedIn === true,
        loyaltyMemberCount: audience.loyaltyMemberCount,
        loyaltySubscriberCount: audience.loyaltySubscriberCount,
        sampleNames: audience.recipients.slice(0, 3).map((recipient) => recipient.name || 'Subscriber'),
        sampleFirstName: audience.recipients[0]?.name.trim().split(/\s+/)[0] || 'customer',
        recipientEmails: audience.recipients.map((recipient) => recipient.email),
        resolvedFilters: {
          ...audience.criteria,
          weekday: WEEKDAYS.find(([, index]) => index === audience.criteria.weekday)?.[0] || '',
        },
        senderEmail: MARKETING_SENDER_EMAIL,
        audienceMode: audience.criteria.source,
        removedContacts: audience.removedContacts,
        copyAssistantReady: Boolean(GEMINI_API_KEY),
        copyAssistantBlockReason: GEMINI_API_KEY
          ? ''
          : 'Add GEMINI_API_KEY to Vercel Environment Variables and redeploy to enable AI campaign writing.',
        sendReady: !sendBlockReason,
        sendBlockReason,
      });
    }

    if (req.method === 'POST' && view === 'campaign-generate') {
      const bigquery = getBigQueryClient();
      const audience = await resolveMarketingAudience(sheets, bigquery, readAudienceRequest(req.body));
      const draft = await generateCampaignCopy(
        req.body?.goal,
        audience.criteria.description,
        audience.recipients.length,
      );
      return res.status(200).json({
        draft,
        audienceDescription: audience.criteria.description,
        audienceCount: audience.recipients.length,
      });
    }

    if (req.method === 'POST' && view === 'campaign-send') {
      const campaign = {
        subject: String(req.body?.subject || '').trim(),
        preview: String(req.body?.preview || '').trim(),
        message: String(req.body?.message || '').trim(),
      };
      if (!campaign.subject || campaign.subject.length > 180 || /[\r\n]/.test(campaign.subject)) {
        return res.status(400).json({ message: 'Enter a subject line of 1-180 characters.' });
      }
      if (campaign.preview.length > 200 || !campaign.message || campaign.message.length > 5000) {
        return res.status(400).json({ message: 'Preview text must be 200 characters or fewer and the message must be 1-5000 characters.' });
      }
      const requestedEmails = req.body?.recipientEmails;
      if (!Array.isArray(requestedEmails) || requestedEmails.length < 1 || requestedEmails.length > 20 ||
          requestedEmails.some((email) => typeof email !== 'string' || !/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(email) || email !== email.toLowerCase()) ||
          new Set(requestedEmails).size !== requestedEmails.length) {
        return res.status(400).json({ message: 'Select between 1 and 20 distinct recipients for this delivery batch.' });
      }
      const bigquery = getBigQueryClient();
      const audience = await resolveMarketingAudience(sheets, bigquery, readAudienceRequest(req.body));
      const selectedEmails = new Set(requestedEmails);
      const recipients = audience.recipients.filter((recipient) => selectedEmails.has(recipient.email));
      let skipped = requestedEmails.length - recipients.length;
      if (!recipients.length) return res.status(200).json({ sent: 0, failed: 0, skipped, audienceCount: requestedEmails.length });
      const businessProfile = await getBusinessProfile(sheets);
      const sendBlockReason = getCampaignSendBlockReason(businessProfile);
      if (sendBlockReason) return res.status(409).json({ message: sendBlockReason });
      const gmail = createGmailApi();
      const results = { sent: 0, failed: 0 };
      const deliveryLog = [];
      const sentAt = new Date().toISOString();
      const tokens = await prepareCampaignRecipients(sheets, recipients, req.body?.includeNonOptedIn === true);
      let processedRecipients = 0;
      for (const recipient of recipients) {
        processedRecipients += 1;
        try {
          const token = tokens.get(recipient.email);
          if (!token) {
            skipped += 1;
            continue;
          }
          const unsubscribeUrl = getCampaignUnsubscribeUrl(req, token);
          await sendMarketingEmail(gmail, campaign, recipient, businessProfile, unsubscribeUrl);
          results.sent += 1;
          deliveryLog.push({ email: recipient.email, name: recipient.name, deliveryStatus: 'SENT', sentAt });
        } catch (error) {
          results.failed += 1;
          deliveryLog.push({ email: recipient.email, name: recipient.name, deliveryStatus: 'FAILED', sentAt });
          console.error('Marketing campaign delivery failed:', error.message || error);
          break;
        }
      }
      // Every send is logged to BigQuery with a campaign ID for future reference/audit,
      // even if the logging itself fails — a logging error must never block delivery results.
      const campaignId = crypto.randomUUID();
      let logWarning = '';
      try {
        await bqLogCampaignSend(bigquery, campaignId, {
          sentAt,
          senderEmail: MARKETING_SENDER_EMAIL,
          subject: campaign.subject,
          preview: campaign.preview,
          message: campaign.message,
          goal: String(req.body?.goal || ''),
          audienceQuery: audience.criteria.query,
          audienceDescription: audience.criteria.description,
          recipientCount: deliveryLog.length,
          sentCount: results.sent,
          failedCount: results.failed,
          status: results.failed === 0 ? 'SENT' : (results.sent === 0 ? 'FAILED' : 'PARTIAL'),
        });
        await bqLogCampaignRecipients(bigquery, campaignId, deliveryLog);
      } catch (error) {
        console.error('Campaign log write to BigQuery failed:', error.message || error);
        logWarning = 'Campaign history could not be saved for this batch. Check server logs before retrying.';
      }
      return res.status(200).json({
        ...results,
        campaignId,
        logWarning,
        skipped,
        unattempted: recipients.length - processedRecipients,
        audienceCount: requestedEmails.length,
        description: audience.criteria.description,
      });
    }

    if (req.method === 'GET' && view === 'campaign-log') {
      const bigquery = getBigQueryClient();
      const campaigns = await bqFetchRecentCampaigns(bigquery, req.query?.limit || 25);
      return res.status(200).json({ campaigns });
    }

    if (req.query?.view === 'therapist-dashboard' || req.query?.view === 'therapist-session') {
      res.setHeader('Cache-Control', 'no-store');
      const session = getTherapistSession(req);
      if (!session) return res.status(401).json({ message: 'Therapist sign-in required' });
      const accountsResult = await sheets.spreadsheets.values.get({
        spreadsheetId: PATIENT_HISTORY_SPREADSHEET_ID,
        range: 'TherapistAccounts!A:F',
      }).catch((error) => {
        if (error.code === 400) return { data: { values: [] } };
        throw error;
      });
      const sheetAccount = (accountsResult.data.values || []).slice(1)
        .map((row) => ({ id: row[0], username: row[1], name: row[2], passwordHash: row[3], status: row[4] }))
        .find((item) => item.id === session.therapistId && item.status === 'approved');
      const account = sheetAccount || getTherapistAccounts().find((item) => item.id === session.therapistId);
      if (!account) return res.status(401).json({ message: 'Therapist account is not available or is not approved' });
      if (req.query.view === 'therapist-session') return res.status(200).json({ therapist: { id: account.id, name: account.name } });
    }

    if (req.method === 'GET' && view === 'therapist-accounts') {
      const accountsResult = await sheets.spreadsheets.values.get({
        spreadsheetId: PATIENT_HISTORY_SPREADSHEET_ID,
        range: 'TherapistAccounts!A:F',
      }).catch((error) => {
        if (error.code === 400) return { data: { values: [] } };
        throw error;
      });
      const accounts = (accountsResult.data.values || [])
        .filter((row) => row[0] && row[0] !== 'Therapist ID')
        .map((row) => ({
          id: row[0],
          username: row[1] || '',
          name: row[2] || '',
          status: String(row[4] || 'pending').toLowerCase(),
          createdAt: row[5] || '',
        }))
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
      return res.status(200).json({ accounts });
    }

    if (req.method === 'POST' && view === 'therapist-account-status') {
      const id = String(req.body?.id || '').trim();
      const status = String(req.body?.status || '').trim().toLowerCase();
      if (!id || id.length > 100 || !['approved', 'rejected', 'pending'].includes(status)) {
        return res.status(400).json({ message: 'A therapist account and a valid status are required.' });
      }
      const accountsResult = await sheets.spreadsheets.values.get({
        spreadsheetId: PATIENT_HISTORY_SPREADSHEET_ID,
        range: 'TherapistAccounts!A:F',
      }).catch((error) => {
        if (error.code === 400) return { data: { values: [] } };
        throw error;
      });
      const rows = accountsResult.data.values || [];
      const rowIndex = rows.findIndex((row) => row[0] === id && row[0] !== 'Therapist ID');
      if (rowIndex < 0) return res.status(404).json({ message: 'Therapist account was not found.' });
      await sheets.spreadsheets.values.update({
        spreadsheetId: PATIENT_HISTORY_SPREADSHEET_ID,
        range: `TherapistAccounts!E${rowIndex + 1}`,
        valueInputOption: 'RAW',
        requestBody: { values: [[status]] },
      });
      const row = rows[rowIndex];
      return res.status(200).json({
        account: { id: row[0], username: row[1] || '', name: row[2] || '', status, createdAt: row[5] || '' },
      });
    }

    if (req.method === 'POST' && req.query?.view === 'therapist-signup') {
      if (!THERAPIST_SESSION_SECRET) return res.status(503).json({ message: 'Therapist authentication is not configured' });
      const name = String(req.body?.name || '').trim();
      const username = String(req.body?.username || '').trim().toLowerCase();
      const password = String(req.body?.password || '');
      if (!name || !/^[a-z0-9._-]{3,32}$/.test(username) || password.length < 12) {
        return res.status(400).json({ message: 'Enter a name, a username using 3-32 letters/numbers, and a password of at least 12 characters.' });
      }
      await ensurePatientHistorySheet(sheets);
      const accountsResult = await sheets.spreadsheets.values.get({
        spreadsheetId: PATIENT_HISTORY_SPREADSHEET_ID,
        range: 'TherapistAccounts!A:F',
      }).catch((error) => {
        if (error.code === 400) return { data: { values: [] } };
        throw error;
      });
      const accounts = accountsResult.data.values || [];
      const existing = accounts.slice(1).find((row) => String(row[1] || '').toLowerCase() === username);
      if (existing) return res.status(409).json({ message: 'That username is already registered.' });
      if (!accounts.length) {
        await sheets.spreadsheets.values.append({
          spreadsheetId: PATIENT_HISTORY_SPREADSHEET_ID,
          range: 'TherapistAccounts!A:F',
          valueInputOption: 'RAW',
          requestBody: { values: [['Therapist ID', 'Username', 'Name', 'Password Hash', 'Status', 'Created At']] },
        });
      }
      await sheets.spreadsheets.values.append({
        spreadsheetId: PATIENT_HISTORY_SPREADSHEET_ID,
        range: 'TherapistAccounts!A:F',
        valueInputOption: 'USER_ENTERED',
        requestBody: { values: [[crypto.randomUUID(), username, name, hashPassword(password), 'pending', new Date().toISOString()]] },
      });
      return res.status(201).json({ status: 'pending', message: 'Registration submitted. An administrator must approve your account before sign-in.' });
    }

    if (req.method === 'POST' && req.query?.view === 'therapist-login') {
      if (!THERAPIST_SESSION_SECRET) return res.status(503).json({ message: 'Therapist authentication is not configured' });
      const username = String(req.body?.username || '').trim().toLowerCase();
      const accountsResult = await sheets.spreadsheets.values.get({
        spreadsheetId: PATIENT_HISTORY_SPREADSHEET_ID,
        range: 'TherapistAccounts!A:F',
      }).catch((error) => {
        if (error.code === 400) return { data: { values: [] } };
        throw error;
      });
      const sheetAccount = (accountsResult.data.values || []).slice(1)
        .map((row) => ({ id: row[0], username: row[1], name: row[2], passwordHash: row[3], status: row[4] }))
        .find((item) => item.username === username);
      const account = sheetAccount || getTherapistAccounts().find((item) => item.username === username);
      if (sheetAccount && sheetAccount.status !== 'approved') {
        return res.status(403).json({ message: sheetAccount.status === 'rejected' ? 'Your account request was not approved. Please contact the owner.' : 'Your account is awaiting administrator approval.' });
      }
      if (!account || !verifyPassword(req.body?.password, account.passwordHash)) {
        return res.status(401).json({ message: 'Invalid therapist username or password' });
      }
      res.setHeader('Set-Cookie', therapistCookie(signTherapistSession(account.id), 8 * 60 * 60));
      return res.status(200).json({ therapist: { id: account.id, name: account.name } });
    }

    if (req.query?.view === 'therapist-dashboard') {
      const bigquery = getBigQueryClient();
      const [bookingResult, historyResult, roster, allBranches] = await Promise.all([
        bqFetchBookingRows(bigquery),
        bqPatientHistoryValuesGet(bigquery, sheets),
        getTherapists(sheets),
        getBranches(sheets),
      ]);
      const bookings = (bookingResult.data.values || []).filter((row) => row[0] && row[0] !== 'Booking ID');
      const histories = (historyResult.data.values || []).filter((row) => row[0] && row[0] !== 'Booking ID');
      const session = getTherapistSession(req);
      const accountsResult = await sheets.spreadsheets.values.get({
        spreadsheetId: PATIENT_HISTORY_SPREADSHEET_ID,
        range: 'TherapistAccounts!A:F',
      }).catch(() => ({ data: { values: [] } }));
      const sheetAccount = (accountsResult.data.values || []).slice(1)
        .map((row) => ({ id: row[0], name: row[2], status: row[4] }))
        .find((item) => item.id === session.therapistId && item.status === 'approved');
      const account = sheetAccount || getTherapistAccounts().find((item) => item.id === session.therapistId);
      await ensureTherapistProfilesSheet(sheets);
      const professionalProfilesResult = await sheets.spreadsheets.values.get({
        spreadsheetId: PATIENT_HISTORY_SPREADSHEET_ID,
        range: 'TherapistProfiles!A:G',
      });
      const professionalProfileRow = (professionalProfilesResult.data.values || [])
        .slice(1)
        .find((row) => row[0] === session.therapistId) || [];
      await ensureTherapistNotesSheet(sheets);
      const therapistNotesResult = await sheets.spreadsheets.values.get({
        spreadsheetId: PATIENT_HISTORY_SPREADSHEET_ID,
        range: 'TherapistNotes!A:G',
      });
      const therapistNotes = (therapistNotesResult.data.values || []).slice(1)
        .filter((row) => row[1] === session.therapistId && row[0])
        .map((row) => ({
          noteId: row[0],
          bookingId: row[2] || '',
          patientName: row[3] || '',
          category: row[4] || 'Treatment note',
          note: row[5] || '',
          createdAt: row[6] || '',
        }))
        .sort((first, second) => second.createdAt.localeCompare(first.createdAt));
      const therapistBookings = bookings.filter((row) => {
        const assignedTherapists = String(row[6] || '').trim();
        return assignedTherapists === account.name ||
          therapistAssignmentNames(assignedTherapists, [...roster.map((therapist) => therapist.name), account.name]).includes(account.name);
      });
      const upcoming = therapistBookings.filter((row) => row[7] >= new Date().toISOString().slice(0, 10))
        .sort((first, second) => `${first[7]} ${first[8]}`.localeCompare(`${second[7]} ${second[8]}`))
        .map((row) => {
          const history = histories.find((candidate) => candidate[0] === row[0]);
          const conditionLabels = ['Heart condition', 'Blood pressure', 'Diabetes', 'Cancer', 'Headaches', 'Bone or joint concern', 'Broken bones', 'Osteoporosis', 'Allergies', 'Surgeries', 'Numbness', 'Skin sensitivity', 'Pregnancy', 'Medications'];
          const conditionFlags = history
            ? [11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24]
              .map((index, conditionIndex) => String(history[index] || '').toLowerCase() === 'yes' ? conditionLabels[conditionIndex] : '')
              .filter(Boolean)
            : [];
          return {
            bookingId: row[0], patientName: row[1], date: row[7], time: row[8],
            bookingNote: row[28] || '',
            serviceName: row[5], branchName: row[4], durationMinutes: Number(row[12]) || 0, pressure: history?.[28] || '',
            painAreas: history?.[26] || '', bodyAreas: history?.[27] || '',
            hasReportedConditions: conditionFlags.length > 0, reportedConditionCount: conditionFlags.length, conditionFlags,
            allergiesToOil: history?.[19] === 'Yes', additionalDetails: history?.[25] || '',
            patientPhone: history?.[5] || row[2] || '', patientEmail: history?.[6] || row[3] || '',
            dateOfBirth: history?.[3] || '', gender: history?.[4] || '',
            medications: history?.[24] || '', historyCreatedAt: history?.[1] || '',
          };
        });
      const attended = therapistBookings
        .filter((row) => row[7] < new Date().toISOString().slice(0, 10))
        .sort((a, b) => `${b[7]} ${b[8]}`.localeCompare(`${a[7]} ${a[8]}`))
        .map((row) => ({
          bookingId: row[0],
          patientName: row[1],
          date: row[7],
          time: row[8],
          serviceName: row[5],
          branchName: row[4],
          durationMinutes: Number(row[12]) || 0,
          phone: row[2] || '',
          email: row[3] || '',
          status: 'Completed',
          bookingNote: row[28] || '',
        }));
      const patientIdentity = (row) => {
        const email = String(row[3] || '').trim().toLowerCase();
        const phone = String(row[2] || '').replace(/\D/g, '');
        return email ? `email:${email}` : phone ? `phone:${phone}` : `name:${String(row[1] || '').trim().toLowerCase()}`;
      };
      const bookedPatientIdentities = new Set(
        therapistBookings.filter((row) => row[7] >= new Date().toISOString().slice(0, 10)).map(patientIdentity),
      );
      const latestPastBookings = new Map();
      attended.forEach((appointment) => {
        const sourceRow = therapistBookings.find((row) => row[0] === appointment.bookingId);
        if (!sourceRow) return;
        const identity = patientIdentity(sourceRow);
        const current = latestPastBookings.get(identity);
        if (!current || `${appointment.date} ${appointment.time}` > `${current.date} ${current.time}`) {
          latestPastBookings.set(identity, { ...appointment, phone: sourceRow[2] || '', email: sourceRow[3] || '' });
        }
      });
      const todayUtc = new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`);
      const rebookingReminders = [...latestPastBookings.entries()]
        .filter(([identity]) => !bookedPatientIdentities.has(identity))
        .map(([, appointment]) => ({
          ...appointment,
          daysSinceLastVisit: Math.floor((todayUtc.getTime() - new Date(`${appointment.date}T00:00:00Z`).getTime()) / 86400000),
        }))
        .filter((appointment) => Number.isFinite(appointment.daysSinceLastVisit) && appointment.daysSinceLastVisit >= 30)
        .sort((first, second) => second.daysSinceLastVisit - first.daysSinceLastVisit);
      const branchNames = [...new Set(therapistBookings.map((row) => row[4]).filter(Boolean))];
      const attendedHours = attended.reduce((total, appointment) => total + appointment.durationMinutes, 0) / 60;
      const calendarDate = String(req.query.date || new Date().toISOString().slice(0, 10));
      const calendarView = String(req.query.calendarView || 'agenda');
      const calendarStart = calendarView === 'month'
        ? `${calendarDate.slice(0, 7)}-01`
        : calendarView === 'week'
          ? shiftDate(calendarDate, -((new Date(`${calendarDate}T12:00:00Z`).getUTCDay() + 6) % 7))
          : calendarDate;
      const calendarEnd = calendarView === 'month'
        ? `${shiftDate(calendarStart, 32).slice(0, 7)}-01`
        : shiftDate(calendarStart, calendarView === 'week' ? 7 : 1);
      const calendarResult = await calendarApi.events.list({
        calendarId: PRIMARY_CALENDAR_ID,
        timeMin: `${calendarStart}T00:00:00Z`,
        timeMax: `${calendarEnd}T00:00:00Z`,
        singleEvents: true,
        orderBy: 'startTime',
      });
      const calendarEvents = (calendarResult.data.items || [])
        .filter((event) => getTherapistFromDescription(event.description) === account.name)
        .map((event) => ({
          id: event.id,
          title: event.summary || '',
          start: event.start?.dateTime || event.start?.date || '',
          end: event.end?.dateTime || event.end?.date || '',
          location: event.location || '',
          description: event.description || '',
        }));
      const rosterEntry = roster.find((item) => String(item.name || '').trim().toLowerCase() === String(account.name || '').trim().toLowerCase());
      const branchById = new Map(allBranches.map((branch) => [Number(branch.id), branch.name]));
      const myUnavailability = (await getUnavailabilityBlocks(sheets))
        .filter((block) => block.scope === 'therapist' && block.therapistName === account.name)
        .sort((a, b) => `${b.date} ${b.startTime}`.localeCompare(`${a.date} ${a.startTime}`));
      const weeklySchedule = WEEKDAY_KEYS.map((dayKey) => {
        const branchId = rosterEntry?.schedule?.[dayKey];
        return { day: dayKey, branchId: branchId || null, branchName: branchId ? (branchById.get(Number(branchId)) || null) : null };
      });
      const todayBranchId = rosterEntry ? (() => {
        const todayKey = weekdayKeyForDate(new Date().toISOString().slice(0, 10));
        const scheduled = rosterEntry.schedule?.[todayKey];
        if (scheduled) return Number(scheduled);
        const hasAnySchedule = WEEKDAY_KEYS.some((key) => rosterEntry.schedule?.[key]);
        return hasAnySchedule ? null : (rosterEntry.branches?.[0] || null);
      })() : null;
      return res.status(200).json({
        therapist: { name: account.name },
        professionalProfile: {
          email: professionalProfileRow[1] || '',
          phone: professionalProfileRow[2] || '',
          specialties: professionalProfileRow[3] || '',
          certifications: professionalProfileRow[4] || '',
          bio: professionalProfileRow[5] || '',
          updatedAt: professionalProfileRow[6] || '',
        },
        appointments: upcoming,
        patientNotes: therapistNotes,
        rebookingReminders,
        calendarEvents,
        calendarDate,
        calendarView,
        myUnavailability,
        profile: {
          branchNames,
          attendedHours,
          attendedClientCount: attended.length,
          weeklySchedule,
          todayBranchName: todayBranchId ? (branchById.get(Number(todayBranchId)) || null) : null,
        },
        attended,
        summary: {
          upcomingCount: upcoming.length,
          flaggedCount: upcoming.filter((item) => item.hasReportedConditions || item.allergiesToOil).length,
        },
      });
    }

    if (req.method === 'GET') {
      if (req.query?.view === 'business-profile') {
        const profile = await getBusinessProfile(sheets);
        return res.status(200).json({ profile });
      }

      if (req.query?.view === 'patient-history') {
        const result = await bqPatientHistoryValuesGet(getBigQueryClient(), sheets);
        const rows = result.data.values || [];
        const dataRows = rows[0]?.[0] === 'Booking ID' ? rows.slice(1) : rows;
        return res.status(200).json({
          patientHistory: dataRows.reverse().filter((row) => row[0]).map((row) => ({
            bookingId: row[0] || '',
            createdAt: row[1] || '',
            patientName: row[2] || '',
            dateOfBirth: row[3] || '',
            gender: row[4] || '',
            phone: row[5] || '',
            email: row[6] || '',
            address: row[7] || '',
            city: row[8] || '',
            postalCode: row[9] || '',
            heardAbout: row[10] || '',
            conditions: {
              heart: row[11] || '', bloodPressure: row[12] || '', diabetes: row[13] || '',
              cancer: row[14] || '', headaches: row[15] || '', boneJoint: row[16] || '',
              brokenBones: row[17] || '', osteoporosis: row[18] || '', allergies: row[19] || '',
              surgeries: row[20] || '', numbness: row[21] || '', skinSensitivity: row[22] || '',
              pregnant: row[23] || '', medications: row[24] || '',
            },
            details: row[25] || '',
            painAreas: row[26] || '',
            bodyAreas: row[27] || '',
            pressure: row[28] || '',
            consent: row[29] || '',
            signature: row[30] || '',
            signatureDate: row[31] || '',
          })),
        });
      }

      if (req.query?.view === 'appointment-notes') {
        const bookingId = String(req.query?.bookingId || '').trim();
        if (!bookingId || bookingId.length > 100) {
          return res.status(400).json({ message: 'A valid booking ID is required' });
        }
        await ensureAppointmentNotesSheet(sheets);
        const result = await sheets.spreadsheets.values.get({
          spreadsheetId: PATIENT_HISTORY_SPREADSHEET_ID,
          range: 'AppointmentNotes!A:E',
        });
        const rows = (result.data.values || []).slice(1);
        const notes = rows
          .filter((row) => row[0] && row[1] === bookingId)
          .map((row) => ({
            noteId: row[0],
            bookingId: row[1] || '',
            note: row[2] || '',
            createdBy: row[3] || '',
            createdAt: row[4] || '',
          }))
          .sort((first, second) => second.createdAt.localeCompare(first.createdAt));
        return res.status(200).json({ notes });
      }

      if (req.query?.view === 'find-booking') {
        const bookingId = String(req.query?.bookingId || '').trim();
        const email = String(req.query?.email || '').trim().toLowerCase();
        if (!bookingId || bookingId.length > 100 || !email) {
          return res.status(400).json({ message: 'A booking reference and the email used at booking are required.' });
        }
        const bigquery = getBigQueryClient();
        const result = await bqFetchBookingRows(bigquery);
        const rows = result.data.values || [];
        const hasHeader = rows[0]?.[0] === 'Booking ID';
        const startIndex = hasHeader ? 1 : 0;
        const rowIndex = rows.findIndex((row, index) =>
          index >= startIndex &&
          String(row[0] || '') === bookingId &&
          String(row[3] || '').trim().toLowerCase() === email,
        );
        if (rowIndex < 0) {
          return res.status(404).json({ message: 'We could not find a booking with that reference and email. Double-check both and try again.' });
        }
        const row = rows[rowIndex];
        const status = row[24] || '';
        const { hoursUntil, eligible } = computeBookingRefundEligibility(row[7], row[8]);
        return res.status(200).json({
          booking: {
            id: row[0] || '',
            customerName: row[1] || '',
            phone: row[2] || '',
            email: row[3] || '',
            branchName: row[4] || '',
            serviceName: row[5] || '',
            therapistName: row[6] || '',
            date: row[7] || '',
            time: normalizeBookingTime(row[8] || ''),
            paymentOption: row[9] || '',
            paidAmount: Number(row[10]) || 0,
            total: Number(row[11]) || 0,
            durationMinutes: Number(row[12]) || 0,
            status,
            statusNotes: row[25] || '',
            isCouple: /couple/i.test(row[5] || ''),
          },
          cancelled: status === 'Cancelled',
          hoursUntilAppointment: hoursUntil,
          refundEligible: eligible,
        });
      }

      if (req.query?.view === 'calendar') {
        const date = req.query.date || new Date().toISOString().slice(0, 10);
        const allowedBranchNames = await getDashboardBranchNames(sheets, dashboardSession);
        const branch = String(req.query.branch || '').trim().toLowerCase();
        const branchName = String(req.query.branchName || '').trim().toLowerCase();
        const matchesBranchName = (name) => {
          const normalized = String(name || '').trim().toLowerCase();
          return Boolean(normalized && (normalized === branchName || normalized === branch));
        };
        const therapist = String(req.query.therapist || '').toLowerCase();
        const bigquery = getBigQueryClient();
        const sheetResult = await bqFetchBookingRows(bigquery);
        const sheetRows = sheetResult.data.values || [];
        const hasHeader = sheetRows[0]?.[0] === 'Booking ID';
        const dataRows = hasHeader ? sheetRows.slice(1) : sheetRows;
        const customerIdentityBookings = dataRows.map((row) => ({
          id: row[0] || '',
          phone: row[2] || '',
          email: row[3] || '',
        }));
        const bookingByEventId = new Map(dataRows
          .map((row) => [row[16], row])
          .filter(([id]) => id));
        const calendarIds = [...new Set([
          PRIMARY_CALENDAR_ID,
          ...dataRows.map((row) => row[15]).filter(Boolean),
        ])];
        const calendars = await calendarApi.calendarList.list({ minAccessRole: 'reader', maxResults: 250 });
        const events = [];
        const calendarErrors = [];
        const pendingAutoLinks = [];

        for (const calendarId of calendarIds) {
          try {
            const calendar = calendars.data.items?.find((item) => item.id === calendarId);
            const items = [];
            let pageToken;
            do {
              const result = await calendarApi.events.list({
                calendarId,
                timeMin: `${shiftDate(date, -1)}T00:00:00Z`,
                timeMax: `${shiftDate(date, 2)}T00:00:00Z`,
                singleEvents: true,
                orderBy: 'startTime',
                maxResults: 2500,
                pageToken,
              }, { timeout: 10000 });
              items.push(...(result.data.items || []));
              pageToken = result.data.nextPageToken;
            } while (pageToken);
            for (const event of items) {
              const location = event.location || '';
              const start = event.start?.dateTime || event.start?.date || '';
              const end = event.end?.dateTime || event.end?.date || '';
              const localStart = start ? getLocalDateTime(start) : { date: '', time: '' };
              const referencedBookingId = calendarBookingReference(event);
              const bookingRow = bookingByEventId.get(event.id) ||
                (referencedBookingId ? dataRows.find((row) => row[0] === referencedBookingId) : undefined);
              // Retained events must not recreate bookings that were deleted from the dashboard.
              if (referencedBookingId && !bookingRow) continue;
              const parsedDescription = parseBookingFieldsFromDescription(event.description || '');
              const eventTherapist = bookingRow?.[6] || parsedDescription.therapistName || getTherapistFromDescription(event.description);
              if (
                localStart.date === date &&
                (!allowedBranchNames || allowedBranchNames.has(String(bookingRow?.[4] || location).trim().toLowerCase())) &&
                ((!branch && !branchName) || matchesBranchName(bookingRow?.[4]) || matchesBranchName(location) ||
                  (branch && [location, bookingRow?.[13]].some((address) => String(address || '').toLowerCase().includes(branch)))) &&
                (!therapist || eventTherapist.toLowerCase() === therapist)
              ) {
                if (bookingRow && (bookingRow[15] !== calendarId || bookingRow[16] !== event.id)) {
                  await bqUpdateBookingFields(bigquery, bookingRow[0], {
                    calendarId, calendarEventId: event.id,
                  }, null, bookingRow);
                  bookingRow[15] = calendarId;
                  bookingRow[16] = event.id;
                  bookingByEventId.set(event.id, bookingRow);
                }
                let booking = bookingRow ? {
                  id: bookingRow[0] || '',
                  customerName: bookingRow[1] || '',
                  phone: bookingRow[2] || '',
                  email: bookingRow[3] || '',
                  branchName: bookingRow[4] || location,
                  serviceName: bookingRow[5] || '',
                  therapistName: bookingRow[6] || '',
                  date: bookingRow[7] || localStart.date,
                  time: normalizeBookingTime(bookingRow[8] || localStart.time),
                  paymentOption: bookingRow[9] || '',
                  paidAmount: Number(bookingRow[10]) || 0,
                  total: Number(bookingRow[11]) || 0,
                  durationMinutes: Number(bookingRow[12]) || 0,
                  ...(dashboardSession.role === 'owner' ? { intakeNotes: bookingRow[14] || '' } : {}),
                  receiptNumber: bookingRow[18] || '',
                  receiptEmailStatus: bookingRow[20] || '',
                  receiptManualDiscount: Number(bookingRow[26]) || 0,
                  bookingNote: bookingRow[28] || '',
                  checkedInAt: bookingRow[29] || '',
                  checkedInBy: bookingRow[30] || '',
                  couplePartnerBookingId: bookingRow[31] || '',
                  status: bookingRow[24] || '',
                  statusNotes: bookingRow[25] || '',
                  rescheduled: staffBooking(bookingRow).rescheduled,
                  calendarStart: start,
                  calendarEnd: end,
                  timeRange: getCalendarTimeRange(start, end),
                  paymentLocked: staffBooking(bookingRow).paymentLocked,
                  manualBookingDiscount: staffBooking(bookingRow).manualBookingDiscount,
                  originalBookingTotal: staffBooking(bookingRow).originalBookingTotal,
                } : null;

                if (!booking) {
                  // Automatically create a linked booking record for calendar events
                  // that were never written to Sheet1 (e.g. a walk-in typed directly
                  // into Google Calendar, or a booking whose sheet write failed).
                  // Structured fields from the event description (written by the
                  // booking flow) are used when present; otherwise best-effort
                  // values are derived from the event summary/location.
                  const [summaryService, summaryName] = String(event.summary || '').split(' - ');
                  const autoDurationMinutes = start && end ? Math.max(0, Math.round((new Date(end) - new Date(start)) / 60000)) : 0;
                  const autoBookingId = crypto.randomUUID();
                  const autoCustomerName = parsedDescription.customerName || (summaryName || '').trim() || 'Walk-in customer';
                  const autoServiceName = parsedDescription.serviceName || (summaryService || '').trim() || event.summary || '';
                  const autoRow = [
                    autoBookingId,
                    autoCustomerName,
                    parsedDescription.phone || '',
                    parsedDescription.email || '',
                    location,
                    autoServiceName,
                    eventTherapist,
                    localStart.date,
                    normalizeBookingTime(localStart.time),
                    parsedDescription.paymentOption || '',
                    parsedDescription.paidAmount || 0,
                    parsedDescription.total || 0,
                    autoDurationMinutes,
                    '',
                    '',
                    calendarId,
                    event.id,
                    new Date().toISOString(),
                    '', '', '', '', '', '',
                  ];
                  pendingAutoLinks.push(autoRow);
                  booking = {
                    id: autoBookingId,
                    customerName: autoCustomerName,
                    phone: parsedDescription.phone || '',
                    email: parsedDescription.email || '',
                    branchName: location,
                    serviceName: autoServiceName,
                    therapistName: eventTherapist,
                    date: localStart.date,
                    time: normalizeBookingTime(localStart.time),
                    paymentOption: parsedDescription.paymentOption || '',
                    paidAmount: parsedDescription.paidAmount || 0,
                    total: parsedDescription.total || 0,
                    durationMinutes: autoDurationMinutes,
                    calendarStart: start,
                    calendarEnd: end,
                    timeRange: getCalendarTimeRange(start, end),
                    receiptNumber: '',
                    receiptEmailStatus: '',
                    checkedInAt: '',
                    checkedInBy: '',
                    status: '',
                    statusNotes: '',
                    autoLinked: true,
                    editVersion: bookingEditVersion(autoRow),
                  };
                }

                const calendarBooking = {
                  ...booking,
                  customerType: customerTypeForBooking(booking, customerIdentityBookings),
                  editVersion: bookingRow ? bookingEditVersion(bookingRow) : booking.editVersion,
                };
                events.push({
                  id: event.id,
                  calendarId,
                  calendarName: calendar?.summary || calendarId,
                  summary: event.summary || '',
                  location,
                  description: event.description || '',
                  start,
                  end,
                  therapistName: eventTherapist,
                  localTime: localStart.time,
                  timeRange: getCalendarTimeRange(start, end),
                  isCouple: /couple/i.test(booking.serviceName || event.summary || ''),
                  booking: calendarBooking,
                });
              }
            }
          } catch (error) {
            console.error(`Unable to load calendar ${calendarId}:`, error);
            calendarErrors.push(`${calendarId}: ${error.message || 'access denied'}`);
          }
        }

        if (pendingAutoLinks.length > 0) {
          await bqAppendBookingRows(bigquery, pendingAutoLinks);
        }

        const unavailability = (await getUnavailabilityBlocks(sheets))
          .filter((block) => block.date === date)
          .filter((block) => !allowedBranchNames || block.scope !== 'business' || !block.branchName || allowedBranchNames.has(String(block.branchName).trim().toLowerCase()))
          .filter((block) => block.scope !== 'business' || (!branch && !branchName) || !block.branchName || matchesBranchName(block.branchName))
          .filter((block) => block.scope !== 'therapist' || !therapist || block.therapistName.toLowerCase() === therapist)
          .map((block) => ({
            id: block.id,
            scope: block.scope,
            branchName: block.branchName,
            therapistName: block.therapistName,
            startTime: block.startTime,
            endTime: block.endTime,
            reason: block.reason,
          }));

        const [scheduleBranches, scheduleTherapists, scheduleOverrides] = await Promise.all([
          getBranches(sheets), getTherapists(sheets), getStaffWorkScheduleRows(sheets),
        ]);
        const workingTherapistIds = scheduleTherapists.filter((item) => item.active !== false &&
          scheduleBranches.some((scheduleBranch) => scheduleBranch.active !== false &&
            (!allowedBranchNames || allowedBranchNames.has(scheduleBranch.name.trim().toLowerCase())) &&
            ((!branch && !branchName) || matchesBranchName(scheduleBranch.name) || matchesBranchName(scheduleBranch.address)) &&
            therapistShiftForDate(item, scheduleBranch.id, date, scheduleOverrides).isWorking))
          .map((item) => item.id);
        return res.status(200).json({
          date,
          workingTherapistIds,
          calendarId: PRIMARY_CALENDAR_ID,
          calendarUrl: `https://calendar.google.com/calendar/u/0/r?cid=${encodeURIComponent(PRIMARY_CALENDAR_ID)}`,
          events,
          errors: calendarErrors,
          unavailability,
        });
      }

      const result = await bqFetchBookingRows(getBigQueryClient());
      const rows = result.data.values || [];
      const dataRows = rows[0]?.[0] === 'Booking ID' ? rows.slice(1) : rows;
      const allowedBranchNames = await getDashboardBranchNames(sheets, dashboardSession);
      return res.status(200).json({
        bookings: dataRows.reverse().filter((row) =>
          !allowedBranchNames || allowedBranchNames.has(String(row[4] || '').trim().toLowerCase()),
        ).map((row) => ({
          id: row[0] || '',
          customerName: row[1] || '',
          phone: row[2] || '',
          email: row[3] || '',
          branchName: row[4] || '',
          serviceName: row[5] || '',
          therapistName: row[6] || '',
          date: row[7] || '',
          time: normalizeBookingTime(row[8] || ''),
          paymentOption: row[9] || '',
          paidAmount: Number(row[10]) || 0,
          total: Number(row[11]) || 0,
          durationMinutes: Number(row[12]) || 0,
          branchAddress: row[13] || '',
          timeRange: row[7] && row[8] ? getCalendarTimeRange(
            zonedBookingInstant(parseBookingDateTime(row[7], normalizeBookingTime(row[8])), CALENDAR_TIME_ZONE),
            zonedBookingInstant(addMinutes(parseBookingDateTime(row[7], normalizeBookingTime(row[8])), Number(row[12]) || 60), CALENDAR_TIME_ZONE),
          ) : '',
          ...(dashboardSession.role === 'owner' ? { intakeNotes: row[14] || '' } : {}),
          paymentLocked: staffBooking(row).paymentLocked,
          manualBookingDiscount: staffBooking(row).manualBookingDiscount,
          originalBookingTotal: staffBooking(row).originalBookingTotal,
          calendarId: row[15] || '',
          calendarEventId: row[16] || '',
          createdAt: row[17] || '',
          receiptNumber: row[18] || '',
          receiptIssuedAt: row[19] || '',
          receiptEmailStatus: row[20] || '',
          receiptManualDiscount: Number(row[26]) || 0,
          editVersion: bookingEditVersion(row),
          status: row[24] || '',
          statusNotes: row[25] || '',
          rescheduled: staffBooking(row).rescheduled,
          confirmedOnTime: isConfirmedOnTime(row[25]),
          reminderSent: isReminderSent(row[25]),
          isCouple: /couple/i.test(row[5] || ''),
          syncedToSheets: true,
          bookingNote: row[28] || '',
          checkedInAt: row[29] || '',
          checkedInBy: row[30] || '',
          couplePartnerBookingId: row[31] || '',
        })),
      });
    }

    if (req.method === 'POST' && view === 'edit-booking') {
      const bookingId = String(req.body?.bookingId || '').trim();
      if (!bookingId || bookingId.length > 100) return res.status(400).json({ message: 'A valid booking ID is required.' });
      const bigquery = getBigQueryClient();
      const result = await bqFetchBookingRows(bigquery);
      const row = (result.data.values || []).find((candidate) => candidate[0] === bookingId && candidate[0] !== 'Booking ID');
      if (!row) return res.status(404).json({ message: 'Booking was not found.' });
      const allowedBranches = await getDashboardBranchNames(sheets, dashboardSession);
      if (allowedBranches && !allowedBranches.has(String(row[4] || '').trim().toLowerCase())) {
        return res.status(403).json({ message: 'This booking is outside your assigned branch access.' });
      }
      if (req.body?.expectedVersion !== bookingEditVersion(row)) {
        return res.status(409).json({ message: 'This booking changed. Refresh the booking before editing.' });
      }
      const locked = staffBooking(row).paymentLocked;
      const edited = validateBookingEdit(req.body, locked ? row : null);
      const [branches, services, therapists] = await Promise.all([getBranches(sheets), getServices(sheets), getTherapists(sheets)]);
      const branch = branches.find((item) => item.name === row[4] || item.address === row[4]);
      if (!branch) return res.status(409).json({ message: 'Match this booking to a configured branch before editing.' });
      const service = services.find((item) => String(item.id) === String(req.body.serviceId)) ||
        (req.body.serviceId === '__existing__' ? { name: row[5], duration: Number(row[12]), active: true } : null);
      const hotStoneService = services.find((item) => /hot stone add-?on/i.test(item.name || ''));
      if (req.body?.hotStoneAddOn !== undefined && typeof req.body.hotStoneAddOn !== 'boolean') {
        return res.status(400).json({ message: 'Choose whether to include the Hot Stone add-on.' });
      }
      const hotStoneAddOn = req.body?.hotStoneAddOn === undefined
        ? Boolean(hotStoneService && row[5].includes(hotStoneService.name))
        : req.body.hotStoneAddOn === true;
      if (hotStoneAddOn && (!hotStoneService || hotStoneService.active === false || /package/i.test(service?.name || ''))) {
        return res.status(400).json({ message: 'Choose an available Hot Stone add-on for a non-package service.' });
      }
      const serviceName = service
        ? req.body.serviceId === '__existing__' ? row[5]
          : `${service.name}${hotStoneAddOn && hotStoneService ? ` + ${hotStoneService.name}` : ''}`
        : '';
      const serviceChanged = serviceName !== row[5];
      if (serviceChanged && isSessionPackageService(serviceName)) {
        return res.status(410).json({ message: 'Prepaid session packages are no longer available.' });
      }
      const therapistNames = Array.isArray(req.body.therapistNames) ? req.body.therapistNames : [];
      if (!service || (serviceChanged && service.active === false) || !Number.isFinite(service.duration) || service.duration <= 0) {
        return res.status(400).json({ message: 'Choose an active service with a valid duration.' });
      }
      const couple = /couple/i.test(service.name);
      const preservingTherapist = therapistNames.join(', ') === row[6];
      if ((!preservingTherapist && therapistNames.length !== (couple ? 2 : 1)) || new Set(therapistNames).size !== therapistNames.length ||
          therapistNames.some((name) => typeof name !== 'string' || name.length > 150)) {
        return res.status(400).json({ message: 'Choose a scheduled, qualified therapist (two different therapists for a couple session).' });
      }
      const therapistName = therapistNames.join(', ');
      const schedulingChanged = serviceChanged || edited.date !== row[7] || edited.time !== row[8] || therapistName !== row[6];
      if (['Completed', 'Cancelled', 'No Show'].includes(row[24]) && schedulingChanged) {
        return res.status(409).json({ message: 'Completed, cancelled or no-show bookings cannot be rescheduled.' });
      }
      if (locked && serviceChanged) {
        return res.status(409).json({ message: 'Issued receipts, prepaid packages and membership records lock customer, service, schedule and payment details. You can still edit the shared note and therapist.' });
      }
      const durationMinutes = serviceChanged
        ? service.duration
        : Number(row[12]) || service.duration;
      const startDateTime = parseBookingDateTime(edited.date, edited.time);
      const endDateTime = addMinutes(startDateTime, durationMinutes);
      const startInstant = zonedBookingInstant(startDateTime, CALENDAR_TIME_ZONE);
      const endInstant = zonedBookingInstant(endDateTime, CALENDAR_TIME_ZONE);
      const calendarId = row[15] || PRIMARY_CALENDAR_ID;
      const eventId = row[16] || '';
      if (schedulingChanged) {
        if ((req.body.serviceId === '__existing__' && (edited.date !== row[7] || edited.time !== row[8])) || service.active === false || branch.active === false) return res.status(400).json({ message: 'Choose an active service with a valid duration.' });
        validateDashboardAppointmentTime(edited.time, durationMinutes);
        const overrides = await getStaffWorkScheduleRows(sheets);
        if (therapistNames.some((name) => {
          const therapist = therapists.find((item) => item.name === name && item.active !== false &&
            (!service.isRmt || item.rmtCertified));
          return !therapist || !therapistShiftForDate(therapist, branch.id, edited.date, overrides).isWorking;
        })) {
          return res.status(400).json({ message: 'Choose a scheduled, qualified therapist (two different therapists for a couple session).' });
        }
        const blocks = await getUnavailabilityBlocks(sheets);
        const blocked = blocks.some((block) => {
          if (block.date !== edited.date) return false;
          const blockStart = zonedBookingInstant(`${block.date}T${block.startTime}:00`, CALENDAR_TIME_ZONE);
          const blockEnd = zonedBookingInstant(`${block.date}T${block.endTime}:00`, CALENDAR_TIME_ZONE);
          return hasTimeOverlap(startInstant, endInstant, blockStart, blockEnd) &&
            ((block.scope === 'business' && (!block.branchName || block.branchName === branch.name)) ||
              (block.scope === 'therapist' && therapistNames.includes(block.therapistName)));
        });
        if (blocked) return res.status(409).json({ message: 'This time is unavailable. Choose another date, time or therapist.' });
        const dayEvents = [];
        for (const checkedCalendarId of new Set([calendarId, PRIMARY_CALENDAR_ID, ...(result.data.values || []).map((candidate) => candidate[15]).filter(Boolean)])) {
          let pageToken;
          do {
            const page = await calendarApi.events.list({
              calendarId: checkedCalendarId, timeMin: zonedBookingInstant(`${edited.date}T00:00:00`, CALENDAR_TIME_ZONE),
              timeMax: zonedBookingInstant(`${shiftDate(edited.date, 1)}T00:00:00`, CALENDAR_TIME_ZONE), singleEvents: true, maxResults: 2500, pageToken,
            });
            dayEvents.push(...(page.data.items || []).filter((event) => !(checkedCalendarId === calendarId && event.id === eventId)));
            pageToken = page.data.nextPageToken;
          } while (pageToken);
        }
        const conflict = dayEvents.some((event) => isBlockingCalendarEvent(event, result.data.values || []) &&
          hasTimeOverlap(startInstant, endInstant,
            event.start?.dateTime || event.start?.date, event.end?.dateTime || event.end?.date) &&
          therapistNames.some((name) => {
            const assigned = getTherapistFromDescription(event.description);
            return therapistAssignmentNames(assigned, therapists.map((therapist) => therapist.name)).includes(name);
          }));
        const databaseConflict = (result.data.values || []).some((candidate) => candidate[0] !== bookingId && candidate[7] === edited.date &&
          !['Cancelled', 'No Show'].includes(candidate[24]) && therapistNames.some((name) =>
            therapistAssignmentNames(candidate[6], therapists.map((therapist) => therapist.name)).includes(name)) &&
          hasTimeOverlap(startInstant, endInstant,
            zonedBookingInstant(parseBookingDateTime(candidate[7], candidate[8]), CALENDAR_TIME_ZONE),
            zonedBookingInstant(addMinutes(parseBookingDateTime(candidate[7], candidate[8]), Number(candidate[12]) || 60), CALENDAR_TIME_ZONE)));
        if (conflict) return res.status(409).json({ message: 'The selected therapist already has a Calendar appointment at or near this time.' });
        if (databaseConflict) return res.status(409).json({ message: 'The selected therapist already has a booking at or near this time.' });
      }
      if (!locked && (Number(req.body.manualDiscount) > 0 || bookingDiscount(row)?.manualDiscount > 0)) {
        await ensureLoyaltyTables();
        const ledger = await bqLoyaltyValuesGet('LoyaltyLedger!A:J');
        if ((ledger.data.values || []).slice(1).some((entry) => entry[2] === bookingId && entry[3] === 'REDEEM')) {
          return res.status(409).json({ message: 'Resolve linked loyalty redemptions before applying a manual booking discount.' });
        }
      }
      const pricedEdited = { ...edited };
      if (serviceChanged) {
        const subtotal = Number(service.price) + (hotStoneAddOn && hotStoneService ? Number(hotStoneService.price) : 0);
        const taxRate = isCashPayment(edited.paymentOption) ? 0 : Number(service.taxRate ?? HST_RATE);
        const catalogueTotal = Math.round(subtotal * (1 + taxRate) * 100) / 100;
        const oldTotal = Number(row[11]) || 0;
        const oldPaid = Number(row[10]) || 0;
        pricedEdited.total = catalogueTotal;
        pricedEdited.paidAmount = oldTotal > 0 && oldPaid + 0.005 >= oldTotal
          ? catalogueTotal : Math.min(oldPaid, catalogueTotal);
      }
      const appointmentDetailsChanged = schedulingChanged || edited.customerName !== row[1] ||
        edited.email !== row[3] || edited.phone !== row[2];
      const fields = applyBookingDiscount(row, {
        ...pricedEdited, serviceName, therapistName, durationMinutes,
        statusNotes: `${row[25] || ''}${row[25] ? '\n' : ''}${appointmentDetailsChanged ? 'Rescheduled' : 'Booking edited'} by ${dashboardSession.email} at ${new Date().toISOString()}.`,
      }, req.body, dashboardSession.email);
      const updatedRow = [...row];
      for (const [prop, value] of Object.entries(fields)) updatedRow[BOOKING_TABLE_FIELDS.findIndex((field) => field.prop === prop)] = value;
      let originalEvent;
      let patchedEvent;
      if (eventId) {
        originalEvent = (await calendarApi.events.get({ calendarId, eventId })).data;
        const description = String(originalEvent.description || '');
        let nextDescription = description;
        for (const [label, value] of Object.entries({
          Booking: bookingId,
          Customer: edited.customerName, Email: edited.email, Phone: edited.phone,
          Therapist: therapistName, Service: service.name, Payment: edited.paymentOption,
          Paid: fields.paidAmount, Total: fields.total,
        })) {
          const matcher = new RegExp(`^${label}:.*$`, 'm');
          const line = `${label}: ${String(value).replace(/[\r\n]/g, ' ')}`;
          nextDescription = matcher.test(nextDescription) ? nextDescription.replace(matcher, () => line) : `${nextDescription}\n${line}`;
        }
        try {
          patchedEvent = (await calendarApi.events.patch({ calendarId, eventId, requestBody: {
            summary: `${serviceName} - ${edited.customerName}`, description: nextDescription,
            extendedProperties: {
              ...originalEvent.extendedProperties,
              private: { ...originalEvent.extendedProperties?.private, bookingId },
            },
            ...(schedulingChanged ? { start: { dateTime: startDateTime, timeZone: CALENDAR_TIME_ZONE }, end: { dateTime: endDateTime, timeZone: CALENDAR_TIME_ZONE } } : {}),
          } }, { headers: originalEvent.etag ? { 'If-Match': originalEvent.etag } : {} })).data;
        } catch (error) {
          console.error('Booking edit calendar update failed:', error);
          const conflict = Number(error.code || error.response?.status) === 412;
          return res.status(conflict ? 409 : 500).json({
            message: conflict ? 'The calendar appointment changed. Refresh before editing.' :
              'The calendar update could not be verified. No database edit was attempted. Check and reconcile the calendar before retrying.',
            calendarRecoveryRequired: !conflict,
          });
        }
      }
      try {
        await bqUpdateBookingFields(bigquery, bookingId, fields, null, row);
      } catch (error) {
        console.error('Booking edit database update failed:', error);
        let persistedRow;
        try {
          persistedRow = (await bqFetchBookingRows(bigquery)).data.values?.find((candidate) => candidate[0] === bookingId);
        } catch (verificationError) {
          console.error('Booking edit database verification failed:', verificationError);
          return res.status(500).json({ message: 'The booking update could not be verified. Staff must reconcile the database and calendar before retrying.', calendarRecoveryRequired: Boolean(originalEvent) });
        }
        if (persistedRow && bookingEditVersion(persistedRow) === bookingEditVersion(updatedRow)) {
          updatedRow.splice(0, updatedRow.length, ...persistedRow);
        } else {
          if (!persistedRow || bookingEditVersion(persistedRow) !== bookingEditVersion(row)) {
            return res.status(409).json({ message: 'The booking changed during saving. Staff must reconcile the database and calendar before retrying.', calendarRecoveryRequired: Boolean(originalEvent) });
          }
          if (originalEvent) {
            try {
              await calendarApi.events.patch({ calendarId, eventId, requestBody: {
                summary: originalEvent.summary || '', description: originalEvent.description || '',
                start: originalEvent.start, end: originalEvent.end,
                extendedProperties: originalEvent.extendedProperties || {},
              } }, { headers: patchedEvent?.etag ? { 'If-Match': patchedEvent.etag } : {} });
            } catch (rollbackError) {
              console.error('Booking edit calendar recovery failed:', rollbackError);
              return res.status(500).json({ message: 'The database update failed and Calendar could not be restored. Staff must reconcile this appointment before retrying.', calendarRecoveryRequired: true });
            }
          }
          return res.status(/Booking changed during editing/.test(error.message || '') ? 409 : 500).json({
            message: 'The booking could not be saved. Refresh the booking before retrying.',
          });
        }
      }
      const staffRescheduled = edited.date !== row[7] || edited.time !== row[8];
      await logBookingActivity(bigquery, staffRescheduled ? 'rescheduled' : 'edited', updatedRow, {
        previousDate: staffRescheduled ? row[7] : '', previousTime: staffRescheduled ? row[8] : '', actor: dashboardSession.email,
      });
      let emailSent = false;
      let emailError = '';
      if (req.body?.notifyClient === true && schedulingChanged) {
        try {
          const businessProfile = await getBusinessProfile(sheets);
          await sendFormattedLoyaltyEmail(createGmailApi(), {
            email: edited.email || row[3],
            name: edited.customerName || row[1] || '',
            subject: `Your ${businessProfile.businessName} appointment details have changed`,
            businessName: businessProfile.businessName,
            heading: 'Appointment details updated',
            intro: 'The details of your appointment have been updated.',
            details: [
              { label: 'Booking reference', value: bookingId },
              { label: 'Service', value: serviceName },
              { label: 'Therapist', value: therapistName },
              { label: 'Date', value: edited.date },
              { label: 'Time', value: edited.time },
              { label: 'Location', value: row[4] || '' },
            ],
          });
          emailSent = true;
        } catch (error) {
          emailError = error.message || 'Email could not be sent.';
          console.error('Booking edit notification email error:', error);
        }
      }
      return res.status(200).json({ booking: staffBooking(updatedRow), calendarUpdated: Boolean(eventId), emailSent, emailError });
    }

    if (req.method === 'POST' && req.query?.view === 'complete-booking-details') {
      const bookingId = String(req.body?.bookingId || '').trim();
      const email = String(req.body?.email || '').trim().toLowerCase();
      const phone = String(req.body?.phone || '').trim();
      const total = req.body?.total === undefined || req.body?.total === '' ? null : Number(req.body.total);
      const paidAmount = req.body?.paidAmount === undefined || req.body?.paidAmount === '' ? null : Number(req.body.paidAmount);
      const paymentOption = String(req.body?.paymentOption || '').trim();

      if (!bookingId || bookingId.length > 100) {
        return res.status(400).json({ message: 'A valid booking ID is required' });
      }
      if (email && !/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(email)) {
        return res.status(400).json({ message: 'Enter a valid patient email address' });
      }
      if (total !== null && (Number.isNaN(total) || total <= 0)) {
        return res.status(400).json({ message: 'Enter a valid appointment total' });
      }
      if (paidAmount !== null && (Number.isNaN(paidAmount) || paidAmount < 0)) {
        return res.status(400).json({ message: 'Enter a valid amount paid' });
      }

      const bigquery = getBigQueryClient();
      const result = await bqFetchBookingRows(bigquery);
      const rows = result.data.values || [];
      const hasHeader = rows[0]?.[0] === 'Booking ID';
      const startIndex = hasHeader ? 1 : 0;
      const rowIndex = rows.findIndex((row, index) => index >= startIndex && String(row[0] || '') === bookingId);
      if (rowIndex < 0) return res.status(404).json({ message: 'Booking was not found' });

      const row = rows[rowIndex];
      const resolvedTotal = total !== null ? total : (Number(row[11]) || 0);
      if (bookingDiscount(row)) return res.status(409).json({ message: 'Use Edit booking to update a booking with a saved manual discount.' });
      if (readPackageUsage(row[14])) return res.status(409).json({ message: 'Package-linked booking amounts and contact details are locked to preserve its usage record and receipt.' });
      const resolvedPaid = paidAmount !== null ? paidAmount : (Number(row[10]) || 0);
      if (resolvedPaid > resolvedTotal + 0.005) {
        return res.status(400).json({ message: 'The amount paid cannot exceed the appointment total' });
      }
      const updatedRow = {
        email: email || row[3] || '',
        phone: phone || row[2] || '',
        paymentOption: paymentOption || row[9] || '',
        paidAmount: resolvedPaid,
        total: resolvedTotal,
      };
      await bqUpdateBookingFields(bigquery, bookingId, {
        phone: updatedRow.phone,
        email: updatedRow.email,
        paymentOption: updatedRow.paymentOption,
        paidAmount: updatedRow.paidAmount,
        total: updatedRow.total,
      });

      return res.status(200).json({
        booking: {
          id: row[0] || '',
          customerName: row[1] || '',
          phone: updatedRow.phone,
          email: updatedRow.email,
          branchName: row[4] || '',
          serviceName: row[5] || '',
          therapistName: row[6] || '',
          date: row[7] || '',
          time: row[8] || '',
          paymentOption: updatedRow.paymentOption,
          paidAmount: updatedRow.paidAmount,
          total: updatedRow.total,
          durationMinutes: Number(row[12]) || 0,
          receiptNumber: row[18] || '',
          receiptEmailStatus: row[20] || '',
          autoLinked: true,
        },
      });
    }

    if (req.method === 'POST' && req.query?.view === 'square-create-checkout') {
      if (!isSquareConfigured()) {
        return res.status(503).json({ message: 'Online payments are not configured yet. Add SQUARE_ACCESS_TOKEN and SQUARE_LOCATION_ID to enable this.' });
      }
      const bookingId = String(req.body?.bookingId || '').trim();
      const requestedAmount = Math.round((Number(req.body?.amount) || 0) * 100) / 100;
      if (!bookingId || bookingId.length > 100) {
        return res.status(400).json({ message: 'A valid booking ID is required' });
      }
      if (!(requestedAmount > 0)) {
        return res.status(400).json({ message: 'Enter a valid payment amount' });
      }
      const result = await bqFetchBookingRows(getBigQueryClient());
      const rows = result.data.values || [];
      const hasHeader = rows[0]?.[0] === 'Booking ID';
      const startIndex = hasHeader ? 1 : 0;
      const rowIndex = rows.findIndex((row, index) => index >= startIndex && String(row[0] || '') === bookingId);
      if (rowIndex < 0) return res.status(404).json({ message: 'Booking was not found' });
      const row = rows[rowIndex];
      const total = Number(row[11]) || 0;
      const paidAmount = Number(row[10]) || 0;
      const remaining = Math.round((total - paidAmount) * 100) / 100;
      if (readPackageUsage(row[14])) return res.status(409).json({ message: 'This appointment is covered by a prepaid package; no new payment is due.' });
      if (remaining <= 0) {
        return res.status(409).json({ message: 'This booking is already fully paid' });
      }
      if (requestedAmount > remaining + 0.005) {
        return res.status(400).json({ message: `The payment amount cannot exceed the remaining balance of $${remaining.toFixed(2)}` });
      }
      const email = String(row[3] || '').trim();
      const customerName = String(row[1] || '').trim();
      await ensureLoyaltyTables();
      const idempotencyKey = crypto.randomUUID();
      const businessProfile = await getBusinessProfile(sheets);
      const businessName = businessProfile?.name || 'My Thai Thai Massage';
      const purpose = requestedAmount + 0.005 >= remaining ? 'full' : 'deposit';
      const payment = await squareRequest('POST', '/v2/online-checkout/payment-links', {
        idempotency_key: idempotencyKey,
        quick_pay: {
          name: `${businessName} - Booking ${bookingId}`,
          price_money: { amount: Math.round(requestedAmount * 100), currency: 'CAD' },
          location_id: SQUARE_LOCATION_ID,
        },
        checkout_options: {
          redirect_url: `${req.headers['x-forwarded-proto'] === 'http' ? 'http' : 'https'}://${req.headers['x-forwarded-host'] || req.headers.host}/?paymentComplete=1&bookingId=${encodeURIComponent(bookingId)}`,
        },
        payment_note: `Booking ${bookingId} (${purpose} payment)`,
      });
      const paymentLink = payment?.payment_link;
      if (!paymentLink?.url) {
        return res.status(502).json({ message: 'Square did not return a payment link. Please try again.' });
      }
      await bqInsertSquarePayment(getBigQueryClient(), {
        paymentLinkId: paymentLink.id || '',
        orderId: paymentLink.order_id || '',
        bookingId,
        amount: requestedAmount,
        status: 'PENDING',
        email,
        createdAt: new Date().toISOString(),
        purpose,
        squarePaymentId: '',
      });
      return res.status(200).json({
        url: paymentLink.url,
        paymentLinkId: paymentLink.id || '',
        orderId: paymentLink.order_id || '',
        amount: requestedAmount,
        customerName,
      });
    }

    if (req.method === 'POST' && req.query?.view === 'square-webhook') {
      if (!SQUARE_WEBHOOK_SIGNATURE_KEY) {
        return res.status(503).json({ message: 'Square webhook signature key is not configured' });
      }
      if (!isValidSquareWebhookSignature(req, rawRequestBody)) {
        return res.status(401).json({ message: 'Invalid Square webhook signature' });
      }
      const eventType = String(req.body?.type || '');
      const paymentObject = req.body?.data?.object?.payment;
      if (!['payment.updated', 'payment.created'].includes(eventType) || !paymentObject) {
        return res.status(200).json({ received: true });
      }
      if (paymentObject.status !== 'COMPLETED') {
        return res.status(200).json({ received: true });
      }
      if (!process.env.GOOGLE_SPREADSHEET_ID) {
        throw new Error('GOOGLE_SPREADSHEET_ID is not configured');
      }
      const orderId = String(paymentObject.order_id || '');
      const squarePaymentId = String(paymentObject.id || '');
      const bigquery = getBigQueryClient();
      const paymentRecord = await bqFindSquarePaymentByOrderId(bigquery, orderId);
      if (!paymentRecord) {
        // Unknown or already-cleaned-up payment link; acknowledge so Square stops retrying.
        return res.status(200).json({ received: true, matched: false });
      }
      if (paymentRecord.status === 'COMPLETED') {
        return res.status(200).json({ received: true, alreadyProcessed: true });
      }
      const bookingId = paymentRecord.bookingId;
      const amountPaid = paymentRecord.amount;
      const payerEmail = paymentRecord.email.trim();
      await bqUpdateSquarePaymentByOrderId(bigquery, orderId, {
        status: 'COMPLETED',
        email: payerEmail,
        createdAt: paymentRecord.createdAt || new Date().toISOString(),
        purpose: paymentRecord.purpose || '',
        squarePaymentId,
      });

      const bookingResult = await bqFetchBookingRows(bigquery);
      const bookingRows = bookingResult.data.values || [];
      const bookingRowIndex = bookingRows.findIndex((row, index) => index > 0 && String(row[0] || '') === bookingId);
      let updatedPaid = amountPaid;
      let bookingTotal = 0;
      let customerName = '';
      if (bookingRowIndex >= 0) {
        const bookingRow = bookingRows[bookingRowIndex];
        bookingTotal = Number(bookingRow[11]) || 0;
        customerName = String(bookingRow[1] || '');
        const currentPaid = Number(bookingRow[10]) || 0;
        updatedPaid = Math.min(bookingTotal, Math.round((currentPaid + amountPaid) * 100) / 100);
        await bqUpdateBookingFields(bigquery, bookingId, { paidAmount: updatedPaid });
      }

      const businessProfile = await getBusinessProfile(sheets);
      if (payerEmail) {
        try {
          await sendFormattedLoyaltyEmail(createGmailApi(), {
            email: payerEmail,
            name: customerName,
            subject: 'Payment received',
            businessName: businessProfile?.name || 'My Thai Thai Massage',
            heading: 'Thank you for your payment!',
            intro: `We've received your payment of $${amountPaid.toFixed(2)} for booking ${bookingId}.`,
            details: [
              { label: 'Booking ID', value: bookingId },
              { label: 'Amount paid', value: `$${amountPaid.toFixed(2)}` },
              { label: 'Balance remaining', value: `$${Math.max(0, bookingTotal - updatedPaid).toFixed(2)}` },
            ],
            note: 'A receipt will be issued once your appointment is fully paid.',
          });
        } catch (error) {
          console.error('Square payment confirmation email error:', error.message || error);
        }

        try {
          const loyaltySettings = await getLoyaltySettings();
          if (loyaltySettings.enabled) {
            const membersResult = await bqLoyaltyValuesGet('LoyaltyMembers!A:J');
            const alreadyEnrolled = (membersResult.data.values || []).slice(1)
              .some((row) => normalizeLoyaltyEmail(row[0]) === normalizeLoyaltyEmail(payerEmail));
            if (!alreadyEnrolled) {
              const enrollment = await enrollLoyaltyMember(sheets, {
                email: payerEmail,
                customerName,
                phone: '',
              });
              try {
                await sendMembershipEmail(createGmailApi(), {
                  email: payerEmail,
                  name: customerName,
                  membershipType: enrollment.membershipType,
                  organization: '',
                  companyId: '',
                  companyContactEmail: '',
                  hoursBalance: enrollment.hoursBalance,
                  paidThrough: '',
                }, loyaltySettings, businessProfile, 'welcome', '');
              } catch (error) {
                console.error('Square auto-enrollment welcome email error:', error.message || error);
              }
            }
          }
        } catch (error) {
          console.error('Square auto-enrollment error:', error.message || error);
        }
      }

      return res.status(200).json({ received: true, matched: true, bookingId, updatedPaid });
    }

    if (req.method === 'POST' && req.query?.view === 'mark-paid') {
      const bookingId = String(req.body?.bookingId || '').trim();
      if (!bookingId || bookingId.length > 100) {
        return res.status(400).json({ message: 'A valid booking ID is required' });
      }
      const bigquery = getBigQueryClient();
      const result = await bqFetchBookingRows(bigquery);
      const rows = result.data.values || [];
      const hasHeader = rows[0]?.[0] === 'Booking ID';
      const startIndex = hasHeader ? 1 : 0;
      const rowIndex = rows.findIndex((row, index) => index >= startIndex && String(row[0] || '') === bookingId);
      if (rowIndex < 0) return res.status(404).json({ message: 'Booking was not found' });

      const row = rows[rowIndex];
      if (dashboardSession?.role !== 'owner') {
        const allowedBranches = await getDashboardBranchNames(sheets, dashboardSession);
        if (!allowedBranches?.has(String(row[4] || '').trim().toLowerCase())) {
          return res.status(403).json({ message: 'This booking is outside your assigned branch access.' });
        }
      }
      const total = Number(row[11]) || 0;
      if (total <= 0) {
        return res.status(409).json({ message: 'This booking does not have a valid appointment total' });
      }
      const paidAmount = Number(row[10]) || 0;
      if (paidAmount + 0.005 < total) {
        const discount = bookingDiscount(row);
        await bqUpdateBookingFields(bigquery, bookingId, {
          paidAmount: total,
          ...(discount ? { receiptReconciliation: JSON.stringify({ ...discount, adjustedPaid: total, originalPaid: discount.originalTotal }) } : {}),
        }, null, discount ? row : null);
      }
      return res.status(200).json({
        booking: {
          id: row[0] || '',
          customerName: row[1] || '',
          email: row[3] || '',
          paymentOption: row[9] || '',
          paidAmount: Math.max(paidAmount, total),
          total,
        },
        alreadyPaid: paidAmount + 0.005 >= total,
      });
    }

    if (req.method === 'POST' && req.query?.view === 'issue-receipt') {
      const bookingId = String(req.body?.bookingId || '').trim();
      if (!bookingId || bookingId.length > 100) {
        return res.status(400).json({ message: 'A valid booking ID is required' });
      }
      const bigquery = getBigQueryClient();
      const result = await bqFetchBookingRows(bigquery);
      const rows = result.data.values || [];
      const hasHeader = rows[0]?.[0] === 'Booking ID';
      const startIndex = hasHeader ? 1 : 0;
      const rowIndex = rows.findIndex((row, index) => index >= startIndex && String(row[0] || '') === bookingId);
      if (rowIndex < 0) return res.status(404).json({ message: 'Booking was not found' });

      const row = rows[rowIndex];
      const allowedBranches = await getDashboardBranchNames(sheets, dashboardSession);
      if (allowedBranches && !allowedBranches.has(String(row[4] || '').trim().toLowerCase())) {
        return res.status(403).json({ message: 'This booking is outside your assigned branch access.' });
      }
      const discountInput = req.body?.manualDiscount;
      const hasDiscountInput = discountInput !== undefined;
      const discountText = discountInput === '' ? '0' : String(discountInput ?? '');
      if (hasDiscountInput && (!['string', 'number'].includes(typeof discountInput) || !/^\d+(\.\d{1,2})?$/.test(discountText) || !Number.isFinite(Number(discountText)))) {
        return res.status(400).json({ message: 'Enter a non-negative manual discount in dollars, with at most two decimal places.' });
      }
      if (!row[18] && hasDiscountInput && Number(discountText) !== 0) {
        return res.status(400).json({ message: 'Apply manual discounts in Edit booking, not Issue receipt.' });
      }
      const editedDiscount = bookingDiscount(row);
      const manualDiscount = editedDiscount?.manualDiscount ?? (row[18] ? Number(row[26]) || 0 : 0);
      if (row[18] && hasDiscountInput && Number(discountText) !== manualDiscount) {
        return res.status(409).json({ message: 'This receipt has already been created. Its manual discount cannot be changed.' });
      }
      const savedReconciliation = row[27] ? JSON.parse(row[27]) : null;
      if (savedReconciliation && !row[18] && !editedDiscount) {
        return res.status(409).json({ message: 'Stored receipt reconciliation has no issued receipt. Correct the booking record before issuing a receipt.' });
      }
      if (savedReconciliation && ((!savedReconciliation.receipt && !editedDiscount) || !Number.isFinite(savedReconciliation.originalTotal) || !Number.isFinite(savedReconciliation.originalPaid))) {
        throw new Error('Stored receipt reconciliation is invalid. Reconcile the booking record before issuing a receipt.');
      }
      const booking = {
        id: row[0] || '',
        customerName: row[1] || '',
        phone: row[2] || '',
        email: row[3] || '',
        branchName: row[4] || '',
        serviceName: row[5] || '',
        therapistName: row[6] || '',
        date: row[7] || '',
        time: row[8] || '',
        paymentOption: row[9] || '',
        paidAmount: Number(row[10]) || 0,
        total: Number(row[11]) || 0,
        checkedInAt: row[29] || '',
        checkedInBy: row[30] || '',
      };
      if (!row[18] && !booking.checkedInAt) {
        return res.status(409).json({ message: 'Check the client in for this appointment before issuing a receipt.' });
      }
      const packageUsage = packageReceiptDetails(row[14]);
      if (packageUsage && manualDiscount > 0) return res.status(409).json({ message: 'Manual discounts cannot change a verified prepaid package allocation.' });
      if (historicalPackageVisit(row[0], row[5], row[14]) && !packageUsage) {
        return res.status(409).json({ message: 'This historical package visit is not linked to a verified usage record. Reconcile it manually before issuing a receipt.' });
      }
      if (packageUsage && (Math.abs(packageUsage.allocatedTotal - booking.total) > 0.005 || Math.abs(booking.paidAmount - booking.total) > 0.005)) {
        return res.status(409).json({ message: 'Package allocation and booking payment do not match. Reconcile the record before issuing a receipt.' });
      }
      if (!booking.email || !/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(booking.email)) {
        return res.status(400).json({ message: 'This appointment does not have a valid patient email address' });
      }
      const fullyDiscountedGold = booking.total === 0 && String(row[21] || '').trim().toLowerCase() === 'gold' && Number(row[23]) > 0;
      if ((!savedReconciliation && booking.total <= 0 && !fullyDiscountedGold) || booking.paidAmount + 0.005 < booking.total) {
        return res.status(409).json({ message: 'A receipt can only be issued when the appointment is fully paid' });
      }

      await ensureLoyaltyTables();
      const loyaltyLedgerResult = await bqLoyaltyValuesGet('LoyaltyLedger!A:J');
      const loyaltyMembersResult = await bqLoyaltyValuesGet('LoyaltyMembers!A:J');
      const loyaltyRows = (loyaltyLedgerResult.data.values || []).slice(1);
      const loyaltyMember = (loyaltyMembersResult.data.values || []).slice(1)
        .some((loyaltyRow) => normalizeLoyaltyEmail(loyaltyRow[0]) === normalizeLoyaltyEmail(booking.email));
      const linkedRedemptions = loyaltyRows
        .map((loyaltyRow, index) => ({ row: loyaltyRow, rowNumber: index + 2 }))
        .filter(({ row: loyaltyRow }) =>
          loyaltyRow[3] === 'REDEEM' &&
          normalizeLoyaltyEmail(loyaltyRow[1]) === normalizeLoyaltyEmail(booking.email) &&
          String(loyaltyRow[2] || '') === bookingId,
        );
      if (linkedRedemptions.length > 1) {
        return res.status(409).json({ message: 'Multiple loyalty redemptions are linked to this booking. Resolve the ledger entries before issuing a receipt.' });
      }
      const redemption = linkedRedemptions[0]?.row;
      if (editedDiscount?.manualDiscount > 0 && redemption) return res.status(409).json({ message: 'Resolve linked loyalty redemptions before applying a manual booking discount.' });
      if (packageUsage && (redemption || Number(row[22]) > 0 || Number(row[23]) > 0)) return res.status(409).json({ message: 'Package usage cannot be combined with loyalty or membership receipt discounts.' });
      const loyaltyDiscount = Number(redemption?.[5]) || 0;
      const pointsRedeemed = Math.abs(Number(redemption?.[4]) || 0);
      const membershipType = String(row[21] || '').toLowerCase();
      const savedMembershipDiscountPercent = Number(row[22]);
      const membershipDiscountPercent = Number.isFinite(savedMembershipDiscountPercent) ? savedMembershipDiscountPercent : 0;
      const savedMembershipDiscountAmount = Number(row[23]);
      const membershipDiscountAmount = Number.isFinite(savedMembershipDiscountAmount) ? Math.max(0, savedMembershipDiscountAmount) : 0;
      const pointsBalance = loyaltyRows
        .filter((loyaltyRow) => normalizeLoyaltyEmail(loyaltyRow[1]) === normalizeLoyaltyEmail(booking.email))
        .reduce((sum, loyaltyRow) => sum + (Number(loyaltyRow[4]) || 0), 0);
      const businessProfile = await getBusinessProfile(sheets);
      const taxTreatment = bookingTaxTreatment(booking.serviceName, packageUsage ? '' : booking.paymentOption);
      const calculationTotal = savedReconciliation ? savedReconciliation.originalTotal : booking.total;
      const discountedSubtotal = packageUsage ? packageUsage.allocatedSubtotal : preTaxSubtotal(calculationTotal, booking.serviceName, booking.paymentOption);
      if (loyaltyDiscount > discountedSubtotal + 0.005) {
        return res.status(409).json({ message: 'The loyalty redemption exceeds this receipt subtotal. Adjust the redemption before issuing this receipt.' });
      }
      const subtotal = Math.round((discountedSubtotal + membershipDiscountAmount) * 100) / 100;
      if (manualDiscount > Math.round((discountedSubtotal - loyaltyDiscount) * 100) / 100) {
        return res.status(400).json({ message: 'The manual discount cannot exceed the subtotal remaining after membership and loyalty discounts.' });
      }
      const receiptSubtotal = Math.round((discountedSubtotal - loyaltyDiscount - manualDiscount) * 100) / 100;
      const tax = packageUsage ? packageUsage.allocatedTax : editedDiscount && !redemption ? editedDiscount.tax : taxOn(receiptSubtotal, booking.serviceName, booking.paymentOption);
      let receipt = {
        number: row[18] || `MTT-${new Date().getFullYear()}-${String(Math.floor(100000 + Math.random() * 900000))}`,
        issuedAt: row[19] || new Date().toISOString(),
        subtotal,
        tax,
        taxLabel: taxTreatment.taxable || tax > 0 ? 'HST (13%)' : taxTreatment.label,
        total: Math.round((receiptSubtotal + tax) * 100) / 100,
        membershipDiscountAmount,
        membershipDiscountPercent,
        membershipDiscountLabel: membershipType === 'platinum'
          ? 'Platinum membership discount'
          : membershipType === 'silver'
            ? 'Silver corporate discount'
            : 'Membership discount',
        loyaltyDiscount,
        manualDiscount,
        recordedPaidAmount: booking.paidAmount,
        overpaymentAmount: Math.max(0, Math.round((booking.paidAmount - receiptSubtotal - tax) * 100) / 100),
        pointsRedeemed,
        pointsBalance,
        loyaltyMember,
        packageUsage,
      };
      if (savedReconciliation?.receipt) receipt = savedReconciliation.receipt;
      else if (editedDiscount) {
        receipt.reconciliation = editedDiscount;
        receipt.recordedPaidAmount = booking.paidAmount;
        receipt.overpaymentAmount = 0;
        if (!redemption && Math.abs(receipt.total - booking.total) > 0.005) {
          return res.status(409).json({ message: 'The saved booking discount does not match the payment record. Reconcile the booking before editing or issuing a receipt.' });
        }
      }
      receipt.checkedInAt = booking.checkedInAt;
      receipt.checkedInBy = booking.checkedInBy;
      await bqUpdateBookingFields(bigquery, bookingId, {
        receiptNumber: receipt.number,
        receiptIssuedAt: receipt.issuedAt,
        receiptEmailStatus: row[20] || 'pending',
        receiptManualDiscount: manualDiscount,
        ...(editedDiscount && !savedReconciliation.receipt ? { receiptReconciliation: JSON.stringify({ ...editedDiscount, receipt }) } : {}),
      }, null, row);
      for (const { rowNumber } of linkedRedemptions) {
        await bqLoyaltyValuesUpdate(`LoyaltyLedger!J${rowNumber}`, [[receipt.number]]);
      }

      if (row[20] !== 'sent' || req.body?.resend === true) {
        try {
          await sendReceiptEmail(createGmailApi(), booking, receipt, businessProfile);
        } catch (error) {
          await bqUpdateBookingFields(bigquery, bookingId, { receiptEmailStatus: 'failed' });
          return res.status(500).json({
            message: `Receipt ${receipt.number} was created but could not be emailed: ${error.message}`,
            booking, receipt, reconciliationSaved: Boolean(receipt.reconciliation),
          });
        }
        await bqUpdateBookingFields(bigquery, bookingId, { receiptEmailStatus: 'sent' });
      }
      return res.status(200).json({
        receipt,
        booking,
        businessProfile,
        emailed: true,
        alreadyIssued: row[20] === 'sent',
      });
    }

    if (req.method === 'POST' && req.query?.view === 'appointment-note') {
      const bookingId = String(req.body?.bookingId || '').trim();
      const note = String(req.body?.note || '').trim();
      if (!bookingId || bookingId.length > 100) {
        return res.status(400).json({ message: 'A valid booking ID is required' });
      }
      if (!note || note.length > 2000) {
        return res.status(400).json({ message: 'Enter a note of no more than 2,000 characters.' });
      }
      const ownerSession = await getOwnerSession(req);
      await ensureAppointmentNotesSheet(sheets);
      const savedNote = {
        noteId: crypto.randomUUID(),
        bookingId,
        note,
        createdBy: ownerSession?.name || ownerSession?.email || 'Owner',
        createdAt: new Date().toISOString(),
      };
      await sheets.spreadsheets.values.append({
        spreadsheetId: PATIENT_HISTORY_SPREADSHEET_ID,
        range: 'AppointmentNotes!A:E',
        valueInputOption: 'RAW',
        requestBody: {
          values: [[savedNote.noteId, savedNote.bookingId, savedNote.note, savedNote.createdBy, savedNote.createdAt]],
        },
      });
      return res.status(201).json({ note: savedNote });
    }

    if (req.method === 'POST' && req.query?.view === 'delete-booking') {
      const bookingId = String(req.body?.bookingId || '').trim();
      if (!bookingId || bookingId.length > 100) {
        return res.status(400).json({ message: 'A valid booking ID is required' });
      }
      const bigquery = getBigQueryClient();
      const result = await bqFetchBookingRows(bigquery);
      const rows = result.data.values || [];
      const hasHeader = rows[0]?.[0] === 'Booking ID';
      const startIndex = hasHeader ? 1 : 0;
      const rowIndex = rows.findIndex((row, index) => index >= startIndex && String(row[0] || '') === bookingId);
      if (rowIndex < 0) return res.status(404).json({ message: 'Booking was not found' });

      const row = rows[rowIndex];
      const calendarId = row[15] || PRIMARY_CALENDAR_ID;
      const calendarEventId = row[16] || '';
      let calendarDeleted = false;
      if (readPackageUsage(row[14])) return res.status(409).json({ message: 'A package-linked visit cannot be deleted; its deduction must remain auditable.' });
      let calendarError = '';
      if (calendarEventId) {
        try {
          await calendarApi.events.delete({ calendarId, eventId: calendarEventId });
          calendarDeleted = true;
        } catch (error) {
          const code = Number(error.code || error.response?.status);
          if (code === 404 || code === 410) {
            calendarDeleted = true;
          } else {
            calendarError = error.message || 'The linked calendar event could not be removed.';
            console.error('Delete booking calendar cleanup error:', calendarError);
            return res.status(502).json({
              message: 'The linked calendar event could not be removed. The booking was kept so you can retry deletion.',
              calendarError,
            });
          }
        }
      }
      await bqDeleteBookingRow(bigquery, bookingId);
      await logBookingActivity(bigquery, 'deleted', row, { actor: dashboardSession?.email || '' });
      const removedContacts = await syncMarketingContactsWithDatabase(sheets, bigquery);
      return res.status(200).json({
        deleted: true,
        bookingId,
        calendarDeleted,
        calendarError,
        removedContacts,
      });
    }

    if (req.method === 'POST' && req.query?.view === 'delete-patient-history') {
      const bookingId = String(req.body?.bookingId || '').trim();
      const createdAt = String(req.body?.createdAt || '').trim();
      if (!bookingId || bookingId.length > 100) {
        return res.status(400).json({ message: 'A valid booking ID is required' });
      }
      const bigquery = getBigQueryClient();
      const deletedCount = await bqDeletePatientHistory(bigquery, sheets, bookingId, createdAt);
      if (!deletedCount) return res.status(404).json({ message: 'Patient history record was not found' });

      const removedContacts = await syncMarketingContactsWithDatabase(sheets, bigquery);
      return res.status(200).json({ deleted: true, bookingId, removedContacts });
    }

    if (req.method === 'POST' && ['cancel-booking', 'staff-cancel-booking'].includes(view)) {
      const staffCancellation = view === 'staff-cancel-booking';
      const bookingId = String(req.body?.bookingId || '').trim();
      const email = String(req.body?.email || '').trim().toLowerCase();
      if (!bookingId || bookingId.length > 100 || (!staffCancellation && !email)) {
        return res.status(400).json({ message: staffCancellation ? 'A valid booking ID is required' : 'A booking reference and the email used at booking are required.' });
      }
      const bigquery = getBigQueryClient();
      const result = await bqFetchBookingRows(bigquery);
      const rows = result.data.values || [];
      const hasHeader = rows[0]?.[0] === 'Booking ID';
      const startIndex = hasHeader ? 1 : 0;
      const rowIndex = rows.findIndex((row, index) =>
        index >= startIndex &&
        String(row[0] || '') === bookingId &&
        (staffCancellation || String(row[3] || '').trim().toLowerCase() === email),
      );
      if (rowIndex < 0) {
        return res.status(404).json({ message: staffCancellation ? 'Booking was not found.' : 'We could not find a booking with that reference and email.' });
      }
      const row = rows[rowIndex];
      if (staffCancellation) {
        const allowedBranches = await getDashboardBranchNames(sheets, dashboardSession);
        if (allowedBranches && !allowedBranches.has(String(row[4] || '').trim().toLowerCase())) {
          return res.status(403).json({ message: 'This booking is outside your assigned branch access.' });
        }
        if (['Completed', 'No Show'].includes(row[24])) {
          return res.status(409).json({ message: 'Completed and no-show appointments cannot be cancelled.' });
        }
      }
      if (row[24] === 'Cancelled') {
        return res.status(409).json({ message: 'This booking has already been cancelled.' });
      }
      const paidAmount = Number(row[10]) || 0;
      if (readPackageUsage(row[14])) return res.status(409).json({ message: 'A completed package-linked visit cannot be cancelled or refunded as a new payment.' });
      const { hoursUntil, eligible: refundEligible } = computeBookingRefundEligibility(row[7], row[8]);

      let refundIssued = false;
      let refundAmount = 0;
      let statusNotes = '';
      if (refundEligible && paidAmount > 0) {
        let squarePaymentIds = [];
        try {
          const completedPayments = await bqFindCompletedSquarePaymentsByBookingId(bigquery, bookingId);
          squarePaymentIds = completedPayments.map((paymentRow) => ({ paymentId: paymentRow.squarePaymentId, amount: paymentRow.amount }));
        } catch (error) {
          console.error('Cancel booking Square lookup error:', error.message || error);
        }
        if (squarePaymentIds.length) {
          try {
            for (const { paymentId, amount } of squarePaymentIds) {
              await squareRefundPayment(paymentId, Math.round(amount * 100), `Booking ${bookingId} cancelled more than 24 hours before appointment`);
              refundAmount += amount;
            }
            refundIssued = true;
            statusNotes = `Cancelled ${new Date().toISOString()} — $${refundAmount.toFixed(2)} refunded automatically to the original Square payment method.`;
          } catch (error) {
            statusNotes = `Cancelled ${new Date().toISOString()} — a refund of $${paidAmount.toFixed(2)} is owed but the automatic Square refund failed (${error.message || 'unknown error'}). Please refund manually.`;
          }
        } else {
          statusNotes = `Cancelled ${new Date().toISOString()} — a refund of $${paidAmount.toFixed(2)} is owed (paid via ${row[9] || 'unspecified method'}). Please process this refund manually.`;
        }
      } else if (paidAmount > 0) {
        statusNotes = `Cancelled ${new Date().toISOString()} — no refund issued (cancelled within 24 hours of the appointment).`;
      } else {
        statusNotes = `Cancelled ${new Date().toISOString()} — no payment was on file.`;
      }

      await bqUpdateBookingFields(bigquery, bookingId, { status: 'Cancelled', statusNotes });
      await logBookingActivity(bigquery, 'cancelled', row, { actor: staffCancellation ? dashboardSession.email : 'customer' });
      const staffNotification = await notifyStaffOfBookingChange(sheets, bigquery, row, {
        heading: 'Appointment cancelled',
        intro: staffCancellation ? `${dashboardSession.name || dashboardSession.email} cancelled an appointment for ${row[1] || 'a customer'}.` : `${row[1] || 'A customer'} cancelled an appointment.`,
        details: [
          { label: 'Booking', value: bookingId }, { label: 'Branch', value: row[4] || '' },
          { label: 'Service', value: row[5] || '' }, { label: 'Therapist', value: row[6] || '' },
          { label: 'Date & time', value: `${row[7]} at ${row[8]}` },
        ],
      });

      const calendarId = row[15] || PRIMARY_CALENDAR_ID;
      const calendarEventId = row[16] || '';
      let calendarError = '';
      if (calendarEventId) {
        try {
          await calendarApi.events.delete({ calendarId, eventId: calendarEventId });
        } catch (error) {
          calendarError = error.message || 'The linked calendar event could not be removed.';
          console.error('Cancel booking calendar cleanup error:', error.message || error);
        }
      }

      let emailSent = false;
      let emailError = '';
      try {
        if (row[3]) {
          const businessProfile = await getBusinessProfile(sheets);
          await sendFormattedLoyaltyEmail(createGmailApi(), {
            email: row[3],
            name: row[1] || '',
            subject: `Your ${businessProfile.businessName} appointment was cancelled`,
            businessName: businessProfile.businessName,
            heading: 'Appointment cancelled',
            intro: `Your appointment has been cancelled as requested.`,
            details: [
              { label: 'Booking reference', value: bookingId },
              { label: 'Service', value: row[5] || '' },
              { label: 'Original date & time', value: `${row[7]} at ${row[8]}` },
            ],
            note: statusNotes,
          });
          emailSent = true;
        }
      } catch (error) {
        emailError = error.message || 'Unable to send the cancellation email.';
        console.error('Cancel booking confirmation email error:', error.message || error);
      }

      return res.status(200).json({
        cancelled: true,
        bookingId,
        hoursUntilAppointment: hoursUntil,
        refundEligible,
        refundIssued,
        refundAmount,
        statusNotes,
        emailSent,
        ...(staffCancellation ? {
          emailSkipped: !row[3],
          emailError,
          calendarError,
          staffNotificationError: staffNotification.failures.map((failure) => failure.message).join('; '),
        } : {}),
      });
    }

    if (req.method === 'POST' && req.query?.view === 'reschedule-booking') {
      const bookingId = String(req.body?.bookingId || '').trim();
      const email = String(req.body?.email || '').trim().toLowerCase();
      const newDate = String(req.body?.date || '').trim();
      const newTime = String(req.body?.time || '').trim();
      if (!bookingId || bookingId.length > 100 || !email) {
        return res.status(400).json({ message: 'A booking reference and the email used at booking are required.' });
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(newDate) || !/^\d{1,2}:\d{2}\s*(AM|PM)$/i.test(newTime)) {
        return res.status(400).json({ message: 'Choose a valid new date and time.' });
      }
      try {
        appointmentTimeMinutes(newTime.replace(/^(\d):/, '0$1:'));
      } catch (error) {
        return res.status(400).json({ message: error.message });
      }
      const bigquery = getBigQueryClient();
      const result = await bqFetchBookingRows(bigquery);
      const rows = result.data.values || [];
      const hasHeader = rows[0]?.[0] === 'Booking ID';
      const startIndex = hasHeader ? 1 : 0;
      const rowIndex = rows.findIndex((row, index) =>
        index >= startIndex &&
        String(row[0] || '') === bookingId &&
        String(row[3] || '').trim().toLowerCase() === email,
      );
      if (rowIndex < 0) {
        return res.status(404).json({ message: 'We could not find a booking with that reference and email.' });
      }
      const row = rows[rowIndex];
      if (row[24] === 'Cancelled') {
        return res.status(409).json({ message: 'This booking has already been cancelled and cannot be rescheduled.' });
      }
      if (readPackageUsage(row[14])) return res.status(409).json({ message: 'A completed package-linked visit cannot be rescheduled.' });
      const { eligible: wasWithinPolicyWindow } = computeBookingRefundEligibility(row[7], row[8]);
      let newStartDateTime;
      try {
        newStartDateTime = parseBookingDateTime(newDate, newTime);
      } catch (error) {
        return res.status(400).json({ message: error.message });
      }
      const durationMinutes = Number(row[12]) || 60;
      const branch = (await getBranchesForRescheduling(sheets, bigquery))
        .find((item) => item.name === row[4] || item.address === row[4]);
      if (!branch || branch.active === false) return res.status(400).json({ message: 'Choose an active branch.' });
      const normalizedTime = newTime.replace(/^(\d):/, '0$1:');
      validateAppointmentTime(normalizedTime, branch, newDate, durationMinutes);
      const rescheduleProfile = await getBusinessProfile(sheets);
      validateBookingNotice(zonedBookingInstant(newStartDateTime, CALENDAR_TIME_ZONE), rescheduleProfile);
      const newEndDateTime = addMinutes(newStartDateTime, durationMinutes);
      const calendarId = row[15] || PRIMARY_CALENDAR_ID;
      const calendarEventId = row[16] || '';
      const originalDate = row[7] || '';
      const originalTime = row[8] || '';
      const rescheduleTherapistRoster = row[6] && row[6] !== 'Any Available' ? await getTherapists(sheets) : [];
      const rescheduleTherapistNames = rescheduleTherapistRoster.map((therapist) => therapist.name);
      const therapistNames = therapistAssignmentNames(row[6], rescheduleTherapistNames)
        .filter((name) => name && name !== 'Any Available');
      if (therapistNames.length) {
        const gapMinutes = therapistBufferMinutes(rescheduleProfile);
        const candidateStart = appointmentTimeMinutes(normalizedTime);
        const candidateEnd = candidateStart + durationMinutes;
        const hasBookingConflict = rows.slice(startIndex).some((candidate) => {
          if (String(candidate[0] || '') === bookingId || candidate[7] !== newDate ||
              ['Cancelled', 'No Show'].includes(String(candidate[24] || ''))) return false;
          const assignedNames = therapistAssignmentNames(candidate[6], rescheduleTherapistNames);
          if (!therapistNames.some((name) => assignedNames.includes(name))) return false;
          const existingStart = appointmentTimeMinutes(normalizeBookingTime(candidate[8] || ''));
          const existingEnd = existingStart + (Number(candidate[12]) || 60);
          return intervalsOverlap(candidateStart, candidateEnd + gapMinutes, existingStart, existingEnd + gapMinutes);
        });
        if (hasBookingConflict) {
          return res.status(409).json({ message: 'The therapist already has another booking at that time or during the required appointment gap.' });
        }
        try {
          const dayEvents = await calendarApi.events.list({
            calendarId,
            timeMin: `${newDate}T00:00:00Z`,
            timeMax: `${newDate}T23:59:59Z`,
            singleEvents: true,
          });
          const candidateStartInstant = zonedBookingInstant(newStartDateTime, CALENDAR_TIME_ZONE);
          const candidateEndInstant = zonedBookingInstant(newEndDateTime, CALENDAR_TIME_ZONE);
          const calendarConflict = (dayEvents.data.items || []).some((event) => {
            if (event.id === calendarEventId || !isBlockingCalendarEvent(event, rows.slice(startIndex))) return false;
            const assignedNames = therapistAssignmentNames(getTherapistFromDescription(event.description), rescheduleTherapistNames);
            const eventStart = event.start?.dateTime || event.start?.date || '';
            const eventEnd = event.end?.dateTime || event.end?.date || '';
            return therapistNames.some((name) => assignedNames.includes(name)) &&
              eventStart && eventEnd &&
              hasTimeOverlapWithTherapistBuffer(candidateStartInstant, candidateEndInstant, eventStart, eventEnd, gapMinutes);
          });
          if (calendarConflict) {
            return res.status(409).json({ message: 'The therapist already has another Calendar event at that time or during the required appointment gap.' });
          }
        } catch (error) {
          console.error('Reschedule therapist availability lookup error:', error.message || error);
          return res.status(502).json({ message: 'Therapist availability could not be checked right now. Please try again.' });
        }
      }
      validateBookingNotice(zonedBookingInstant(newStartDateTime, CALENDAR_TIME_ZONE), rescheduleProfile);
      if (calendarEventId) {
        try {
          await calendarApi.events.patch({
            calendarId,
            eventId: calendarEventId,
            requestBody: {
              start: { dateTime: newStartDateTime, timeZone: CALENDAR_TIME_ZONE },
              end: { dateTime: newEndDateTime, timeZone: CALENDAR_TIME_ZONE },
            },
          });
        } catch (error) {
          console.error('Reschedule booking calendar update error:', error.message || error);
          return res.status(502).json({ message: 'The new time could not be saved to Google Calendar. Please try again or contact the clinic.' });
        }
      }
      const statusNotes = `${row[25] || ''}${row[25] ? '\n' : ''}Rescheduled ${new Date().toISOString()} from ${originalDate} ${originalTime} to ${newDate} ${newTime} — no refund, per cancellation/reschedule policy.`;
      await bqUpdateBookingFields(bigquery, bookingId, { date: newDate, time: newTime, statusNotes });
      const rescheduledRow = [...row];
      rescheduledRow[7] = newDate;
      rescheduledRow[8] = newTime;
      rescheduledRow[25] = statusNotes;
      await logBookingActivity(bigquery, 'rescheduled', rescheduledRow, { previousDate: originalDate, previousTime: originalTime, actor: 'customer' });
      await notifyStaffOfBookingChange(sheets, bigquery, rescheduledRow, {
        heading: 'Appointment rescheduled',
        intro: `${row[1] || 'A customer'} rescheduled an appointment.`,
        details: [
          { label: 'Booking', value: bookingId }, { label: 'Branch', value: row[4] || '' },
          { label: 'Service', value: row[5] || '' }, { label: 'Therapist', value: row[6] || '' },
          { label: 'Previous date & time', value: `${originalDate} at ${originalTime}` },
          { label: 'New date & time', value: `${newDate} at ${newTime}` },
        ],
      });

      let emailSent = false;
      try {
        const businessProfile = await getBusinessProfile(sheets);
        await sendFormattedLoyaltyEmail(createGmailApi(), {
          email: row[3],
          name: row[1] || '',
          subject: `Your ${businessProfile.businessName} appointment was rescheduled`,
          businessName: businessProfile.businessName,
          heading: 'Appointment rescheduled',
          intro: 'Your appointment has been moved to a new date and time.',
          details: [
            { label: 'Booking reference', value: bookingId },
            { label: 'Service', value: row[5] || '' },
            { label: 'Previous date & time', value: `${originalDate} at ${originalTime}` },
            { label: 'New date & time', value: `${newDate} at ${newTime}` },
          ],
          note: 'Rescheduling does not issue a refund of any prior payment; your existing payment carries over to the new date.',
        });
        emailSent = true;
      } catch (error) {
        console.error('Reschedule booking confirmation email error:', error.message || error);
      }

      return res.status(200).json({
        rescheduled: true,
        bookingId,
        date: newDate,
        time: newTime,
        wasWithinPolicyWindow,
        emailSent,
      });
    }

    if (req.method === 'POST' && req.query?.view === 'couple-pair') {
      const bookingId = String(req.body?.bookingId || '').trim();
      const partnerBookingId = String(req.body?.partnerBookingId || '').trim();
      if (!bookingId || bookingId.length > 100 || partnerBookingId.length > 100) {
        return res.status(400).json({ message: 'A booking reference is required.' });
      }
      const bigquery = getBigQueryClient();
      const result = await bqFetchBookingRows(bigquery);
      const rows = result.data.values || [];
      const startIndex = rows[0]?.[0] === 'Booking ID' ? 1 : 0;
      const dataRows = rows.slice(startIndex);
      const row = dataRows.find((candidate) => String(candidate[0] || '') === bookingId);
      if (!row) return res.status(404).json({ message: 'Booking was not found.' });
      const allowedBranches = await getDashboardBranchNames(sheets, dashboardSession);
      const branchAllowed = (candidate) => !allowedBranches ||
        allowedBranches.has(String(candidate[4] || '').trim().toLowerCase());
      if (!branchAllowed(row)) {
        return res.status(403).json({ message: 'This booking is outside your assigned branch access.' });
      }
      const timestamp = new Date().toISOString();
      const clearPartner = async (id) => {
        const target = dataRows.find((candidate) => String(candidate[0] || '') === id);
        if (!target) return;
        await bqUpdateBookingFields(bigquery, id, {
          couplePartnerBookingId: '',
          statusNotes: `Couple pairing removed ${timestamp} by ${dashboardSession.email}.`,
        });
      };

      if (!partnerBookingId) {
        const previousPartnerId = String(row[31] || '');
        if (!previousPartnerId) {
          return res.status(400).json({ message: 'This appointment is not paired as a couple massage.' });
        }
        await bqUpdateBookingFields(bigquery, bookingId, {
          couplePartnerBookingId: '',
          statusNotes: `Couple pairing removed ${timestamp} by ${dashboardSession.email}.`,
        });
        await clearPartner(previousPartnerId);
        return res.status(200).json({ bookingId, couplePartnerBookingId: '', partner: null });
      }

      if (partnerBookingId === bookingId) {
        return res.status(400).json({ message: 'Choose a different appointment to pair as a couple massage.' });
      }
      const partnerRow = dataRows.find((candidate) => String(candidate[0] || '') === partnerBookingId);
      if (!partnerRow) return res.status(404).json({ message: 'The selected appointment was not found.' });
      if (!branchAllowed(partnerRow)) {
        return res.status(403).json({ message: 'The selected appointment is outside your assigned branch access.' });
      }
      if (['Cancelled', 'No Show'].includes(String(row[24] || '')) ||
          ['Cancelled', 'No Show'].includes(String(partnerRow[24] || ''))) {
        return res.status(409).json({ message: 'Cancelled appointments cannot be paired as a couple massage.' });
      }
      if (!branchesMatch(row[4], partnerRow[4])) {
        return res.status(409).json({ message: 'Couple appointments must be at the same branch.' });
      }
      if (String(row[7] || '') !== String(partnerRow[7] || '')) {
        return res.status(409).json({ message: 'Couple appointments must be on the same date.' });
      }
      const readAppointmentRange = async (candidate) => {
        const eventId = String(candidate[16] || '').trim();
        const fallback = {
          time: normalizeBookingTime(String(candidate[8] || '')),
          durationMinutes: Number(candidate[12]) || 0,
          serviceName: candidate[5] || '',
        };
        if (!eventId) return fallback;
        try {
          const event = (await calendarApi.events.get({
            calendarId: candidate[15] || PRIMARY_CALENDAR_ID,
            eventId,
          })).data;
          return {
            ...fallback,
            calendarStart: event.start?.dateTime || event.start?.date || '',
            calendarEnd: event.end?.dateTime || event.end?.date || '',
          };
        } catch {
          return fallback;
        }
      };
      const [bookingRange, partnerRange] = await Promise.all([
        readAppointmentRange(row), readAppointmentRange(partnerRow),
      ]);
      if (!isCoupleCandidate(
        { id: bookingId, branchName: row[4], date: row[7], serviceName: row[5], ...bookingRange },
        { id: partnerBookingId, branchName: partnerRow[4], date: partnerRow[7], serviceName: partnerRow[5], ...partnerRange },
      )) {
        return res.status(409).json({ message: 'Couple appointments must have the same start and end time.' });
      }
      const partnerExistingPartnerId = String(partnerRow[31] || '');
      if (partnerExistingPartnerId && partnerExistingPartnerId !== bookingId) {
        return res.status(409).json({ message: 'The selected appointment is already paired with another client.' });
      }

      const previousPartnerId = String(row[31] || '');
      if (previousPartnerId && previousPartnerId !== partnerBookingId) await clearPartner(previousPartnerId);
      const pairNote = `Couple massage paired ${timestamp} by ${dashboardSession.email}.`;
      await bqUpdateBookingFields(bigquery, bookingId, {
        couplePartnerBookingId: partnerBookingId, statusNotes: pairNote,
      });
      await bqUpdateBookingFields(bigquery, partnerBookingId, {
        couplePartnerBookingId: bookingId, statusNotes: pairNote,
      });
      return res.status(200).json({
        bookingId,
        couplePartnerBookingId: partnerBookingId,
        partner: {
          id: partnerBookingId,
          customerName: partnerRow[1] || '',
          serviceName: partnerRow[5] || '',
          therapistName: partnerRow[6] || '',
          date: partnerRow[7] || '',
          time: partnerRow[8] || '',
        },
      });
    }

    if (req.method === 'POST' && req.query?.view === 'reassign-therapist') {
      const bookingId = String(req.body?.bookingId || '').trim();
      const therapistName = String(req.body?.therapistName || '').trim();
      if (!bookingId || bookingId.length > 100) {
        return res.status(400).json({ message: 'A booking reference is required.' });
      }
      if (!therapistName || therapistName.length > 200) {
        return res.status(400).json({ message: 'Choose a therapist to assign.' });
      }
      const bigquery = getBigQueryClient();
      const result = await bqFetchBookingRows(bigquery);
      const rows = result.data.values || [];
      const startIndex = rows[0]?.[0] === 'Booking ID' ? 1 : 0;
      const row = rows.find((candidate, index) => index >= startIndex && String(candidate[0] || '') === bookingId);
      if (!row) return res.status(404).json({ message: 'Booking was not found.' });
      if (row[24] === 'Cancelled') {
        return res.status(409).json({ message: 'This booking is cancelled, so its therapist cannot be changed.' });
      }
      const previousTherapist = row[6] || '';
      if (previousTherapist === therapistName) {
        return res.status(400).json({ message: `${therapistName} is already assigned to this appointment.` });
      }
      const date = row[7] || '';
      const time = row[8] || '';
      let startDateTime;
      try {
        startDateTime = parseBookingDateTime(date, time);
      } catch (error) {
        return res.status(400).json({ message: 'This booking has no valid date and time, so it cannot be reassigned.' });
      }
      const durationMinutes = Number(row[12]) || 60;
      const endDateTime = addMinutes(startDateTime, durationMinutes);
      const startInstant = zonedBookingInstant(startDateTime, CALENDAR_TIME_ZONE);
      const endInstant = zonedBookingInstant(endDateTime, CALENDAR_TIME_ZONE);
      const isCompletedAppointment = row[24] === 'Completed' ||
        isAppointmentCompleteByTime(date, time, durationMinutes);
      // "Any Available" is a placeholder rather than a real person, so it is never
      // treated as busy and never checked against time off.
      const assignmentRoster = therapistName === 'Any Available' ? [] : await getTherapists(sheets);
      const assignedNames = therapistAssignmentNames(therapistName, assignmentRoster.map((therapist) => therapist.name));
      const realNames = assignedNames.filter((name) => name !== 'Any Available');
      const calendarId = row[15] || PRIMARY_CALENDAR_ID;
      const calendarEventId = row[16] || '';

      const branches = await getBranches(sheets);
      const branch = branches.find((item) => item.name === row[4] || item.address === row[4]);
      if (!branch) return res.status(409).json({ message: 'The booking branch could not be verified, so its therapist cannot be changed.' });
      if (dashboardSession.role !== 'owner' && !dashboardSession.branchIds.includes(String(branch.id))) {
        return res.status(403).json({ message: 'This booking is outside your assigned branch access.' });
      }

      if (realNames.length) {
        const [services, overrides] = await Promise.all([
          getServices(sheets), getStaffWorkScheduleRows(sheets),
        ]);
        const therapists = assignmentRoster;
        const service = findBookingService(row[5], services);
        if (!service || realNames.some((name) => {
          const therapist = therapists.find((item) => item.name === name && item.active !== false &&
            (!service.isRmt || item.rmtCertified) &&
            (!isCompletedAppointment || isTherapistScheduledAtBranch(item, branch.id, date)));
          return !therapist || (!isCompletedAppointment &&
            !therapistShiftForDate(therapist, branch.id, date, overrides).isWorking);
        })) {
          return res.status(409).json({ message: 'The selected therapist is not scheduled or qualified for this appointment.' });
        }
        if (!isCompletedAppointment) {
          const databaseConflict = rows.slice(startIndex).some((candidate) => {
            if (String(candidate[0] || '') === bookingId || candidate[7] !== date ||
                ['Cancelled', 'No Show'].includes(String(candidate[24] || ''))) return false;
            const candidateNames = therapistAssignmentNames(candidate[6], therapists.map((therapist) => therapist.name));
            if (!realNames.some((name) => candidateNames.includes(name))) return false;
            const candidateStart = parseBookingDateTime(candidate[7], candidate[8]);
            return hasTimeOverlap(
              startInstant,
              endInstant,
              zonedBookingInstant(candidateStart, CALENDAR_TIME_ZONE),
              zonedBookingInstant(addMinutes(candidateStart, Number(candidate[12]) || 60), CALENDAR_TIME_ZONE),
            );
          });
          if (databaseConflict) {
            return res.status(409).json({ message: 'The selected therapist already has another appointment at or near this time. Choose another therapist.' });
          }
          const unavailabilityBlocks = await getUnavailabilityBlocks(sheets);
          const blockedName = realNames.find((name) => unavailabilityBlocks.some((block) =>
            block.scope === 'therapist' &&
            block.therapistName === name &&
            blockOverlapsWindow(block, date, startInstant, endInstant),
          ));
          if (blockedName) {
            return res.status(409).json({ message: `${blockedName} has time off during this appointment. Choose another therapist.` });
          }
          try {
            const dayEvents = await calendarApi.events.list({
              calendarId,
              timeMin: `${date}T00:00:00Z`,
              timeMax: `${date}T23:59:59Z`,
              singleEvents: true,
            });
            // The booking's own event must be ignored or the therapist would always
            // look busy against the appointment being reassigned.
            const busyNames = new Set((dayEvents.data.items || [])
              .filter((event) => isBlockingCalendarEvent(event, rows.slice(startIndex)))
              .filter((event) => event.id !== calendarEventId)
              .filter((event) => {
                const eventStart = event.start?.dateTime || event.start?.date || '';
                const eventEnd = event.end?.dateTime || event.end?.date || '';
                return eventStart && eventEnd &&
                  hasTimeOverlap(startInstant, endInstant, eventStart, eventEnd);
              })
              .flatMap((event) => therapistAssignmentNames(
                getTherapistFromDescription(event.description), therapists.map((therapist) => therapist.name),
              )));
            const busyName = realNames.find((name) => busyNames.has(name));
            if (busyName) {
              return res.status(409).json({ message: `${busyName} already has another appointment at this time. Choose another therapist.` });
            }
          } catch (error) {
            console.error('Reassign therapist availability lookup error:', error.message || error);
            return res.status(502).json({ message: 'Therapist availability could not be checked right now. Please try again.' });
          }
        }
      }

      let calendarUpdated = false;
      if (calendarEventId) {
        try {
          const existing = await calendarApi.events.get({ calendarId, eventId: calendarEventId });
          const description = String(existing.data.description || '');
          const nextDescription = /^Therapist:\s*.*$/m.test(description)
            ? description.replace(/^Therapist:\s*.*$/m, `Therapist: ${therapistName}`)
            : `${description}${description ? '\n' : ''}Therapist: ${therapistName}`;
          await calendarApi.events.patch({
            calendarId,
            eventId: calendarEventId,
            requestBody: { description: nextDescription },
          });
          calendarUpdated = true;
        } catch (error) {
          console.error('Reassign therapist calendar update error:', error.message || error);
          return res.status(502).json({ message: 'The new therapist could not be saved to Google Calendar. Please try again.' });
        }
      }

      const statusNotes = `${row[25] || ''}${row[25] ? '\n' : ''}Rescheduled: therapist reassigned ${new Date().toISOString()} from ${previousTherapist || 'Unassigned'} to ${therapistName}.`;
      await bqUpdateBookingFields(bigquery, bookingId, { therapistName, statusNotes });

      let emailSent = false;
      let emailError = '';
      if (req.body?.notifyClient === true) {
        try {
          const businessProfile = await getBusinessProfile(sheets);
          await sendFormattedLoyaltyEmail(createGmailApi(), {
            email: row[3],
            name: row[1] || '',
            subject: `Your ${businessProfile.businessName} appointment details have changed`,
            businessName: businessProfile.businessName,
            heading: 'Appointment details updated',
            intro: 'The therapist for your appointment has changed.',
            details: [
              { label: 'Booking reference', value: bookingId },
              { label: 'Service', value: row[5] || '' },
              { label: 'Previous therapist', value: previousTherapist || 'Unassigned' },
              { label: 'New therapist', value: therapistName },
              { label: 'Date', value: date },
              { label: 'Time', value: time },
              { label: 'Location', value: row[4] || '' },
            ],
          });
          emailSent = true;
        } catch (error) {
          emailError = error.message || 'Email could not be sent.';
          console.error('Therapist reassignment notification email error:', error);
        }
      }
      return res.status(200).json({
        reassigned: true,
        bookingId,
        therapistName,
        previousTherapist,
        rescheduled: true,
        statusNotes,
        calendarUpdated,
        emailSent,
        emailError,
      });
    }

    if (req.method === 'POST' && req.query?.view === 'business-profile') {
      const profile = validateBusinessProfile(req.body?.profile);
      await saveAppointmentConfigOrSheets(sheets, 'business_profile', profile, async () => {
        await ensureBusinessProfileSheet(sheets);
        await sheets.spreadsheets.values.update({
          spreadsheetId: process.env.GOOGLE_SPREADSHEET_ID,
          range: 'BusinessProfile!A2:M2',
          valueInputOption: 'RAW',
          requestBody: { values: [BUSINESS_PROFILE_FIELDS.map((field) => profile[field])] },
        });
        return profile;
      });
      return res.status(200).json({ profile });
    }

    if (req.method === 'POST' && view === 'submit-patient-history') {
      if (!isSameOriginRequest(req)) return res.status(403).json({ message: 'Request origin is not allowed' });
      res.setHeader('Cache-Control', 'no-store');
      const bookingId = String(req.body?.bookingId || '').trim();
      const email = String(req.body?.email || '').trim().toLowerCase();
      if (!bookingId || bookingId.length > 100 || !email) {
        return res.status(400).json({ message: 'A booking reference and the email used at booking are required.' });
      }
      let history;
      try {
        history = validatePatientHistory(req.body?.patientHistory);
      } catch (error) {
        return res.status(400).json({ message: error.message });
      }
      const bigquery = getBigQueryClient();
      const result = await bqFetchBookingRows(bigquery);
      const row = (result.data.values || []).find((candidate) => String(candidate[0]) === bookingId && String(candidate[3] || '').trim().toLowerCase() === email);
      if (!row) return res.status(404).json({ message: 'We could not find a booking with that reference and email.' });
      if (['Cancelled', 'No Show'].includes(row[24])) return res.status(409).json({ message: 'Medical history cannot be submitted for a cancelled or no-show appointment.' });
      await bqAppendPatientHistory(bigquery, sheets, patientHistoryValues({
        id: row[0], customerName: row[1], phone: row[2], email: row[3],
      }, history));
      return res.status(200).json({ patientHistorySaved: true, bookingId });
    }

    let payload = req.body;
    let manualBookingConfig;
    if (view === 'manual-booking') {
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return res.status(400).json({ message: 'Appointment details are required.' });
      const customerName = String(payload.customerName || '').trim();
      const bookingNote = validateBookingNote(payload.bookingNote);
      const date = String(payload.date || '');
      const parsedDate = new Date(`${date}T12:00:00Z`);
      if (!customerName || customerName.length > 150) return res.status(400).json({ message: 'Enter a client name (up to 150 characters).' });
      const { email, phone } = validateBookingContact(payload);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== date) {
        return res.status(400).json({ message: 'Choose a valid appointment date.' });
      }
      const [branches, services, therapists] = await Promise.all([getBranches(sheets), getServices(sheets), getTherapists(sheets)]);
      const branch = branches.find((item) => item.active !== false && String(item.id) === String(payload.branchId));
      const service = services.find((item) => item.active !== false && !isSessionPackageService(item.name) && String(item.id) === String(payload.serviceId));
      if (!branch || !service) return res.status(400).json({ message: 'Choose an active branch and service.' });
      if (!Number.isFinite(service.duration) || service.duration <= 0) return res.status(400).json({ message: 'This service has an invalid duration. Update the service catalogue before booking.' });
      if (dashboardSession.role !== 'owner' && !dashboardSession.branchIds.includes(String(branch.id))) {
        return res.status(403).json({ message: 'You can only create bookings for your assigned branches.' });
      }
      try {
        validateDashboardAppointmentTime(String(payload.time || ''), service.duration);
      } catch (error) {
        return res.status(400).json({ message: error.message });
      }
      const scheduleOverrides = await getStaffWorkScheduleRows(sheets);
      manualBookingConfig = { branches, services, therapists, scheduleOverrides };
      const eligible = therapists.filter((item) => item.active !== false && (!service.isRmt || item.rmtCertified) &&
        therapistShiftForDate(item, branch.id, date, scheduleOverrides).isWorking);
      const therapist = eligible.find((item) => String(item.id) === String(payload.therapistId));
      const couple = /couple/i.test(service.name);
      const therapist2 = couple ? eligible.find((item) => String(item.id) === String(payload.therapistId2)) : null;
      if (!therapist || (couple && (!therapist2 || therapist2.id === therapist.id))) {
        return res.status(400).json({ message: 'Choose a scheduled, qualified therapist (two different therapists for a couple session).' });
      }
      payload = {
        id: `MTT-${crypto.randomUUID()}`, customerName,
        email, phone,
        branchName: branch.name, branchAddress: branch.address,
        serviceName: service.name, durationMinutes: service.duration,
        subtotalAmount: service.price, taxRate: service.taxRate,
        therapistName: therapist.name, therapistName2: therapist2?.name || '',
        therapistCandidates: [], date, time: payload.time,
        paymentOption: 'clinic', skipPatientHistory: true,
        bookingNote,
      };
    }
    try {
      appointmentTimeMinutes(payload.time);
    } catch (error) {
      return res.status(400).json({ message: error.message });
    }
    const selectedBranch = (manualBookingConfig?.branches || await getBranches(sheets)).find((branch) => branch.active !== false && branch.name === payload.branchName);
    if (!selectedBranch) return res.status(400).json({ message: 'Choose an active branch.' });
    if (view === 'manual-booking') validateDashboardAppointmentTime(payload.time, Number(payload.durationMinutes));
    else validateAppointmentTime(payload.time, selectedBranch, payload.date, Number(payload.durationMinutes));
    const [bookingProfile, serviceCatalogue, scheduledTherapists, scheduleOverrides] = await Promise.all([
      getBusinessProfile(sheets),
      manualBookingConfig?.services || getServices(sheets),
      manualBookingConfig?.therapists || getTherapists(sheets),
      manualBookingConfig?.scheduleOverrides || getStaffWorkScheduleRows(sheets),
    ]);
    if (view !== 'manual-booking') {
      validateBookingNotice(zonedBookingInstant(parseBookingDateTime(payload.date, payload.time), CALENDAR_TIME_ZONE), bookingProfile);
    }
    const matchedService = serviceCatalogue.filter((item) => payload.serviceName === item.name || String(payload.serviceName).startsWith(item.name))
      .sort((a, b) => b.name.length - a.name.length)[0];
    if (isSessionPackageService(payload.serviceName) || (matchedService && isSessionPackageService(matchedService.name))) {
      return res.status(410).json({ message: 'Prepaid session packages are no longer available.' });
    }
    const appointmentStartMinutes = appointmentTimeMinutes(payload.time);
    const availableBySchedule = scheduledTherapists.filter((therapist) => therapist.active !== false &&
      (!matchedService?.isRmt || therapist.rmtCertified) &&
      (view === 'manual-booking' ? therapistShiftForDate(therapist, selectedBranch.id, payload.date, scheduleOverrides).isWorking : shiftCoversAppointment(
        therapistShiftForDate(therapist, selectedBranch.id, payload.date, scheduleOverrides),
        payload.date,
        time24FromMinutes(appointmentStartMinutes),
        Number(payload.durationMinutes),
      )));
    const publicAvailableBySchedule = dashboardSession
      ? availableBySchedule
      : availableBySchedule.filter((therapist) =>
        therapistShiftForDate(therapist, selectedBranch.id, payload.date, scheduleOverrides).showToPublic === true);
    const availableByScheduleNames = new Set(publicAvailableBySchedule.map((therapist) => therapist.name));
    const requestedTherapists = [payload.therapistName || 'Any Available', payload.therapistName2 || 'Any Available'];
    if (requestedTherapists.some((name) => name !== 'Any Available' && !availableByScheduleNames.has(name))) {
      return res.status(409).json({ message: 'The selected therapist is not scheduled for this branch and appointment time. Choose another therapist.' });
    }
    if (!availableBySchedule.length) {
      return res.status(409).json({ message: 'No qualified therapist is scheduled for this branch and appointment time. Choose another slot.' });
    }
    const allCandidateNames = availableBySchedule.map((therapist) => therapist.name);
    payload.therapistCandidates = publicAvailableBySchedule.map((therapist) => therapist.name);
    if (dashboardSession && dashboardSession.role !== 'owner' && !dashboardSession.branchIds.includes(String(selectedBranch.id))) {
      return res.status(403).json({ message: 'You can only create bookings for your assigned branches.' });
    }
    const paymentOptions = validateBranchPaymentOptions(selectedBranch);
    if (!Object.hasOwn(paymentOptions, payload.paymentOption) || (!paymentOptions[payload.paymentOption] && !(payload.paymentOption === 'clinic' && dashboardSession))) {
      return res.status(400).json({ message: 'This payment option is not available at the selected branch. Review the payment choices again.' });
    }
    let subtotal = Number(payload.subtotalAmount);
    const taxRate = Number(payload.taxRate);
    if (!Number.isFinite(subtotal) || subtotal <= 0 || subtotal > 100000 || !Number.isFinite(taxRate) || taxRate < 0 || taxRate > 1) {
      return res.status(400).json({ message: 'The service subtotal and tax rate are invalid.' });
    }
    const loyaltySettings = await getLoyaltySettings();
    const memberBenefit = loyaltySettings.enabled
      ? await getMemberBenefit(sheets, payload.email, loyaltySettings, payload.date, payload.customerName)
      : null;
    let serviceSubtotal = payload.serviceSubtotalAmount === undefined ? null : Number(payload.serviceSubtotalAmount);
    const hotStoneSubtotal = payload.hotStoneSubtotalAmount === undefined ? null : Number(payload.hotStoneSubtotalAmount);
    const platinumSurcharge = payload.platinumSurchargeAmount === undefined ? null : Number(payload.platinumSurchargeAmount);
    const hasPriceBreakdown = serviceSubtotal !== null || hotStoneSubtotal !== null || platinumSurcharge !== null;
    if (hasPriceBreakdown && (
      !Number.isFinite(serviceSubtotal) || serviceSubtotal < 0 ||
      !Number.isFinite(hotStoneSubtotal) || hotStoneSubtotal < 0 ||
      !Number.isFinite(platinumSurcharge) || platinumSurcharge < 0 ||
      Math.abs(serviceSubtotal + hotStoneSubtotal + platinumSurcharge - subtotal) > 0.01
    )) {
      return res.status(400).json({ message: 'The service and add-on price breakdown is invalid.' });
    }
    const isCoupleService = /couple/i.test(payload.serviceName || '');
    let coupleIndividualPrice;
    if (memberBenefit?.type === 'gold' && isCoupleService) {
      const individualService = goldCoupleIndividualService(matchedService, serviceCatalogue);
      if (!individualService) return res.status(409).json({ message: 'The individual service price for this couple appointment is unavailable. Please contact the clinic.' });
      if (Math.abs(taxRate - Number(matchedService.taxRate)) > 0.00001) {
        return res.status(409).json({ message: 'The service tax rate changed. Please review the booking again.' });
      }
      if (!hasPriceBreakdown && /hot stone add-?on/i.test(String(payload.serviceName || ''))) {
        return res.status(400).json({ message: 'The service and add-on price breakdown is required for a Gold couple appointment.' });
      }
      coupleIndividualPrice = Number(individualService.price);
      const coupleSubtotal = Math.round(coupleIndividualPrice * 2 * 100) / 100;
      if (hasPriceBreakdown && Math.abs(serviceSubtotal - coupleSubtotal) > 0.001) {
        return res.status(409).json({ message: 'The individual service price changed. Please review the booking again.' });
      }
      if (!hasPriceBreakdown) subtotal = coupleSubtotal;
      else serviceSubtotal = coupleSubtotal;
    }
    const isHotStoneAddon = String(payload.serviceName || '').toLowerCase().includes('hot stone add-on');
    let discountAmount;
    let discountBase = subtotal;
    if (hasPriceBreakdown) {
      const serviceDiscount = Math.round((coupleIndividualPrice ?? serviceSubtotal) *
        (memberBenefit?.discountPercent || 0) * (memberBenefit?.discountCount || 1)) / 100;
      const hotStoneDiscount = hotStoneSubtotal > 0
        ? memberBenefit?.type === 'gold' && memberBenefit.freeHotStoneAvailable
          ? hotStoneSubtotal
          : memberBenefit?.type === 'platinum'
            ? Math.min(hotStoneSubtotal, Number(memberBenefit.hotStoneDiscount) || 0)
            : Math.round(hotStoneSubtotal * (memberBenefit?.discountPercent || 0)) / 100
        : 0;
      discountAmount = serviceDiscount + hotStoneDiscount;
      discountBase = serviceSubtotal + hotStoneSubtotal;
    } else {
      discountAmount = isHotStoneAddon && memberBenefit?.type === 'gold' && memberBenefit.freeHotStoneAvailable
        ? subtotal
        : isHotStoneAddon && memberBenefit?.type === 'platinum'
          ? Math.min(subtotal, Number(memberBenefit.hotStoneDiscount) || 0)
          : Math.round((coupleIndividualPrice ?? subtotal) * (memberBenefit?.discountPercent || 0) *
            (isCoupleService ? memberBenefit?.discountCount || 1 : 1)) / 100;
    }
    const discountPercent = discountBase > 0 ? discountAmount * 100 / discountBase : 0;
    if (payload.expectedDiscountPercent !== undefined && Number(payload.expectedDiscountPercent) !== discountPercent) {
      return res.status(409).json({ message: 'Membership eligibility changed. Please check your email again before submitting the booking.' });
    }
    const discountedSubtotal = subtotal - discountAmount;
    const taxAmount = Math.round(discountedSubtotal * taxRate * 100) / 100;
    const finalTotal = Math.round((discountedSubtotal + taxAmount) * 100) / 100;
    payload.membershipType = memberBenefit?.type || '';
    payload.membershipDiscountPercent = discountPercent;
    payload.membershipDiscountAmount = discountAmount.toFixed(2);
    payload.totalAmount = finalTotal.toFixed(2);
    payload.paidAmount = (payload.paymentOption === 'clinic' ? 0 : payload.paymentOption === 'full' ? finalTotal : Math.min(BOOKING_DEPOSIT_AMOUNT, finalTotal)).toFixed(2);
    const historyCollectionEnabled = String((await getBusinessProfile(sheets)).collectPatientHistoryOnBooking) === 'true';
    payload.historyCollectionDisabled = !historyCollectionEnabled;
    if (!historyCollectionEnabled && view !== 'manual-booking') payload.skipPatientHistory = true;
    const patientHistorySkipped = payload.skipPatientHistory === true;
    const patientHistoryReused = !patientHistorySkipped && payload.patientHistory?.reuseExisting === true;
    let patientHistory = patientHistorySkipped ? null : payload.patientHistory;
    if (patientHistory?.reuseExisting) {
      patientHistory = await findExistingPatientHistory(getBigQueryClient(), sheets, payload);
      if (!patientHistory) {
        return res.status(409).json({
          message: 'No existing patient history was found for this email or phone number. Please complete the health history form.',
        });
      }
    }
    if (!patientHistorySkipped && !payload.patientHistory?.reuseExisting) {
      try {
        validatePatientHistory(patientHistory);
      } catch (error) {
        return res.status(400).json({ message: error.message });
      }
    }
    const requestedTherapist1 = payload.therapistName || 'Any Available';
    const requestedTherapist2 = isCoupleService ? (payload.therapistName2 || 'Any Available') : '';
    if (isCoupleService && requestedTherapist1 !== 'Any Available' && requestedTherapist1 === requestedTherapist2) {
      return res.status(400).json({ message: 'Please select two different therapists for a couple session, or choose Any Available.' });
    }
    const calendarId = PRIMARY_CALENDAR_ID;
    const startDateTime = parseBookingDateTime(payload.date, payload.time);
    const durationMinutes = Number(payload.durationMinutes) || 60;
    const endDateTime = addMinutes(startDateTime, durationMinutes);
    const startInstant = zonedBookingInstant(startDateTime, CALENDAR_TIME_ZONE);
    const endInstant = zonedBookingInstant(endDateTime, CALENDAR_TIME_ZONE);
    const appointmentGapMinutes = view === 'manual-booking' ? 0 : therapistBufferMinutes(bookingProfile);

    const unavailabilityBlocks = await getUnavailabilityBlocks(sheets);
    const overlappingBlocks = unavailabilityBlocks.filter((block) => blockOverlapsWindow(block, payload.date, startInstant, endInstant));
    const businessBlock = overlappingBlocks.find((block) =>
      block.scope === 'business' && (!block.branchName || block.branchName === payload.branchName),
    );
    if (businessBlock) {
      return res.status(409).json({
        message: `This time is not available for booking${businessBlock.reason ? ` (${businessBlock.reason})` : ''}. Please choose another time.`,
      });
    }
    const blockedTherapistNames = new Set(
      overlappingBlocks.filter((block) => block.scope === 'therapist').map((block) => block.therapistName),
    );

    const [dayEvents, savedBookings] = await Promise.all([
      calendarApi.events.list({
        calendarId,
        timeMin: `${payload.date}T00:00:00Z`,
        timeMax: `${payload.date}T23:59:59Z`,
        singleEvents: true,
      }),
      bqFetchBookingRows(getBigQueryClient()),
    ]);
    const bookingRows = savedBookings.data.values || [];
    const bookingStartIndex = bookingRows[0]?.[0] === 'Booking ID' ? 1 : 0;
    const overlappingBookings = bookingRows.slice(bookingStartIndex).filter((row) => {
        if (row[7] !== payload.date || ['Cancelled', 'No Show'].includes(String(row[24] || ''))) return false;
        try {
          const existingStart = appointmentTimeMinutes(normalizeBookingTime(row[8] || ''));
          const existingEnd = existingStart + (Number(row[12]) || 60);
          return intervalsOverlap(
            appointmentTimeMinutes(payload.time),
            appointmentTimeMinutes(payload.time) + durationMinutes + appointmentGapMinutes,
            existingStart,
            existingEnd + appointmentGapMinutes,
          );
        } catch {
          return false;
        }
      });
    let unassignedBookingCount = overlappingBookings.reduce((count, row) =>
      count + therapistAssignmentNames(row[6] || 'Any Available', [...allCandidateNames, 'Any Available'])
        .filter((name) => name === 'Any Available').length, 0);
    const overlappingEvents = (dayEvents.data.items || []).filter((event) => {
          if (!isBlockingCalendarEvent(event, bookingRows.slice(bookingStartIndex))) return false;
          const eventStart = event.start?.dateTime || event.start?.date || '';
          const eventEnd = event.end?.dateTime || event.end?.date || '';
          return eventStart && eventEnd &&
            hasTimeOverlapWithTherapistBuffer(startInstant, endInstant, eventStart, eventEnd, appointmentGapMinutes);
        });
    overlappingEvents.forEach((event) => {
      const linkedBooking = bookingRows.slice(bookingStartIndex).some((row) => row[16] === event.id);
      if (!linkedBooking) {
        unassignedBookingCount += therapistAssignmentNames(
          getTherapistFromDescription(event.description) || 'Any Available',
          ['Any Available'],
        ).filter((name) => name === 'Any Available').length;
      }
    });
    const busyTherapists = new Set([
      ...blockedTherapistNames,
      ...overlappingBookings.flatMap((row) => therapistAssignmentNames(row[6], [...allCandidateNames, 'Any Available']))
        .filter((name) => name !== 'Any Available'),
      ...overlappingEvents.flatMap((event) =>
        therapistAssignmentNames(getTherapistFromDescription(event.description), allCandidateNames)),
    ]);
    const candidates = Array.isArray(payload.therapistCandidates) ? payload.therapistCandidates : [];
    const availableCandidates = candidates.filter((name) => !busyTherapists.has(name));
    const assignedNames = [];
    const remainingCandidates = [...availableCandidates];
    let unassignedAppointments = 0;
    const hiddenAvailableCount = dashboardSession ? 0 : availableBySchedule.filter((therapist) =>
      therapistShiftForDate(therapist, selectedBranch.id, payload.date, scheduleOverrides).showToPublic !== true &&
      !busyTherapists.has(therapist.name)).length;
    const assignTherapist = (requested) => {
      if (requested !== 'Any Available') {
        if (busyTherapists.has(requested) || assignedNames.includes(requested) || !remainingCandidates.includes(requested)) return '';
        assignedNames.push(requested);
        remainingCandidates.splice(remainingCandidates.indexOf(requested), 1);
        return requested;
      }
      const idx = remainingCandidates.findIndex((name) => !assignedNames.includes(name));
      if (idx === -1) {
        if (!dashboardSession && hiddenAvailableCount > unassignedBookingCount + unassignedAppointments) {
          unassignedAppointments += 1;
          return 'Any Available';
        }
        return '';
      }
      const picked = remainingCandidates[idx];
      assignedNames.push(picked);
      remainingCandidates.splice(idx, 1);
      return picked;
    };
    const therapistName1 = assignTherapist(requestedTherapist1);
    const therapistName2 = isCoupleService ? assignTherapist(requestedTherapist2) : '';
    if (!therapistName1 || (isCoupleService && !therapistName2)) {
      return res.status(409).json({
        message: isCoupleService
          ? 'Not enough therapists are available for this couple session at the selected time.'
          : 'The selected therapist is busy and no other therapist is available for this time.',
      });
    }
    const therapistName = therapistName2 ? `${therapistName1}, ${therapistName2}` : therapistName1;

    if (view !== 'manual-booking') validateBookingNotice(startInstant, bookingProfile);
    const calendarEvent = await calendarApi.events.insert({
      calendarId,
      sendUpdates: 'none',
      requestBody: {
        summary: `${payload.serviceName} - ${payload.customerName}`,
        extendedProperties: { private: { bookingId: payload.id } },
        location: payload.branchAddress || payload.branchName,
        description: [
          `Booking: ${payload.id}`,
          `Customer: ${payload.customerName}`,
          `Phone: ${payload.phone}`,
          `Email: ${payload.email}`,
          `Service: ${payload.serviceName}`,
          `Therapist: ${therapistName}`,
          `Payment: ${payload.paymentOption}`,
          `Paid: $${payload.paidAmount}`,
          `Total: $${payload.totalAmount}`,
          memberBenefit ? `Membership benefit: ${memberBenefit.type} · ${discountPercent}% off ($${payload.membershipDiscountAmount})` : '',
          payload.intakeNotes ? `Intake notes: ${payload.intakeNotes}` : '',
        ].filter(Boolean).join('\n'),
        start: { dateTime: startDateTime, timeZone: CALENDAR_TIME_ZONE },
        end: { dateTime: endDateTime, timeZone: CALENDAR_TIME_ZONE },
      },
    });

    const rowValues = [
      payload.id,
      payload.customerName,
      payload.phone,
      payload.email,
      payload.branchName,
      payload.serviceName,
      therapistName,
      payload.date,
      payload.time,
      payload.paymentOption,
      payload.paidAmount,
      payload.totalAmount,
      payload.durationMinutes || '',
      payload.branchAddress || '',
      payload.intakeNotes || '',
      calendarId,
      calendarEvent.data.id || '',
      new Date().toISOString(),
      '',
      '',
      '',
      memberBenefit?.type || '',
      discountPercent,
      payload.membershipDiscountAmount,
      '', coupleIndividualPrice ? goldCouplePriceNote(matchedService.name, coupleIndividualPrice) : '',
      0, '',
      view === 'manual-booking' ? payload.bookingNote : '',
    ];

    await bqInsertBookingRow(getBigQueryClient(), rowValues);

    let staffNotificationError = '';
    let staffEmailsSent = 0;
    try {
      const bigquery = getBigQueryClient();
      await ensureDashboardAuthTables(bigquery);
      const [users] = await bigquery.query({
        query: `SELECT email, role, branch_ids, status, receives_alerts FROM ${dashboardUsersTableRef()} WHERE status = 'active'`,
      });
      const recipients = bookingAlertRecipients(users, selectedBranch.id, isOwnerAuthConfigured() ? OWNER_ADMIN_EMAIL : '');
      const delivery = await deliverBookingAlerts(recipients, (email) => sendFormattedLoyaltyEmail(createGmailApi(), {
        email, name: 'Clinic team', subject: 'New appointment booked',
        businessName: bookingProfile.businessName, heading: 'New appointment booked',
        intro: `${payload.customerName} booked an appointment.`,
        details: [
          { label: 'Booking', value: payload.id }, { label: 'Branch', value: payload.branchName },
          { label: 'Service', value: payload.serviceName }, { label: 'Therapist', value: therapistName },
          { label: 'Date', value: payload.date }, { label: 'Start time', value: payload.time },
          { label: 'Duration', value: `${payload.durationMinutes} minutes` },
        ],
        note: 'Open the booking calendar to view this appointment.',
      }));
      staffEmailsSent = delivery.sent;
      if (delivery.failures.length) staffNotificationError = `${delivery.failures.length} staff booking email(s) failed. Check server logs before retrying.`;
    } catch (error) {
      staffNotificationError = error.message || 'Staff booking notifications failed.';
      console.error('Staff booking notification error:', error);
    }

    const hasLoyaltyEnrollmentRequest = payload.loyaltyOptIn === true ||
      payload.platinumEnrollment === true ||
      payload.goldEnrollmentRequested === true;
    let loyaltyEnrollmentSaved = !hasLoyaltyEnrollmentRequest;
    let loyaltyEnrollmentError = '';
    let loyaltyEnrollmentEmailSent = true;
    let loyaltyEnrollmentEmailError = '';
    let loyaltyCompanyEmailNotified = false;
    if (hasLoyaltyEnrollmentRequest) {
      try {
        const loyaltySettings = await getLoyaltySettings();
        if (!loyaltySettings.enabled) throw new Error('The loyalty program is currently paused.');
        const enrollment = await enrollLoyaltyMember(sheets, payload);
        loyaltyEnrollmentSaved = true;
        if (enrollment.created || payload.platinumEnrollment === true || payload.goldEnrollmentRequested === true) {
          try {
            await sendMembershipEmail(createGmailApi(), {
              email: payload.email,
              name: payload.customerName,
              membershipType: enrollment.membershipType,
              organization: payload.companyName || '',
              companyId: payload.companyId || '',
              companyContactEmail: enrollment.companyContactEmail || '',
              hoursBalance: enrollment.hoursBalance,
              paidThrough: '',
            }, loyaltySettings, await getBusinessProfile(sheets), 'welcome', enrollment.companyContactEmail || '');
            loyaltyCompanyEmailNotified = Boolean(
              enrollment.companyContactEmail &&
              normalizeLoyaltyEmail(enrollment.companyContactEmail) !== normalizeLoyaltyEmail(payload.email),
            );
          } catch (error) {
            loyaltyEnrollmentEmailSent = false;
            loyaltyEnrollmentEmailError = error.message || 'Loyalty membership email could not be sent.';
            console.error('Booking loyalty enrollment email error:', loyaltyEnrollmentEmailError);
          }
        }
      } catch (error) {
        loyaltyEnrollmentError = error.message || 'Loyalty enrollment could not be saved';
        console.error('Loyalty enrollment spreadsheet error:', error);
      }
    }

    let marketingConsentSaved = !payload.marketingOptIn;
    let marketingConsentError = '';
    if (payload.marketingOptIn === true) {
      try {
        await recordMarketingConsent(sheets, payload);
        marketingConsentSaved = true;
      } catch (error) {
        marketingConsentError = error.message || 'Marketing consent could not be saved';
        console.error('Marketing consent spreadsheet error:', error);
      }
    }

    let patientHistorySaved = false;
    let patientHistoryError = '';
    if (!patientHistorySkipped) try {
      const history = patientHistory;
      await bqAppendPatientHistory(getBigQueryClient(), sheets, patientHistoryValues(payload, history));
      patientHistorySaved = true;
    } catch (error) {
      patientHistoryError = error.message || 'Patient history could not be saved';
      console.error('Patient history BigQuery error:', error);
    }

    let emailSent = false;
    let emailError = '';
    const emailSkipped = view === 'manual-booking' && !payload.email;
    if (!emailSkipped) try {
      await sendGmailConfirmation(createGmailApi(), {
        ...payload,
        patientHistoryReused,
        isRmtService: matchedService?.isRmt === true,
        manageUrl: getManageBookingUrl(req, payload.id),
      });
      emailSent = true;
    } catch (error) {
      emailError = error.message || 'Confirmation email failed';
      console.error('Booking confirmation email error:', error);
    }

    return res.status(200).json({
      status: 'success',
      bookingId: payload.id,
      calendarId,
      calendarEventId: calendarEvent.data.id,
      staffEmailsSent,
      staffNotificationError,
      emailSent,
      emailSkipped,
      emailError,
      paidAmount: payload.paidAmount,
      totalAmount: payload.totalAmount,
      membershipType: payload.membershipType,
      membershipDiscountPercent: payload.membershipDiscountPercent,
      membershipDiscountAmount: payload.membershipDiscountAmount,
      therapistName,
      patientHistorySaved,
      patientHistorySkipped,
      patientHistoryError,
      loyaltyEnrollmentSaved,
      loyaltyEnrollmentError,
      loyaltyEnrollmentEmailSent,
      loyaltyEnrollmentEmailError,
      loyaltyCompanyEmailNotified,
      marketingConsentSaved,
      marketingConsentError,
    });
  } catch (error) {
    console.error('Google Sheets API Error:', error);
    return res.status(error.statusCode || 500).json({ message: error.message || 'Internal Server Error' });
  }
}
