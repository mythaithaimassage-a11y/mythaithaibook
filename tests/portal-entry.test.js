import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { build } from 'esbuild';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { portalEntry } from '../lib/portal-entry.js';
import { companyInvitationDraft } from '../lib/company-invitations.js';
import { createTsLoader } from './helpers/load-ts-module.js';

test('a verified Gold booking displays its configured benefit once per email and date', async () => {
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  const start = app.indexOf('  const checkMembershipEligibility = async () => {');
  const end = app.indexOf('\n  useEffect(() => {', start);
  assert.ok(start > 0 && end > start);
  let visible = false;
  let benefit;
  const seen = { current: '' };
  const data = { eligible: true, membershipType: 'gold', discountPercent: 15, paidFrom: '2026-01-01', paidThrough: '2026-12-31', freeHotStonePerMonth: 0 };
  const check = vm.runInNewContext(`(() => { ${app.slice(start, end)} return checkMembershipEligibility; })()`, {
    bookingData: { customer: { email: 'member@example.com' }, date: '2026-12-21' },
    membershipCheckVersion: { current: 0 }, shownGoldBenefit: seen,
    setMembershipCheckLoading() {}, setMembershipCheckFailed() {}, setMembershipCheckMessage() {},
    setMembershipBenefit(value) { benefit = value; }, setShowGoldBenefit(value) { visible = value; },
    loyaltyProgram: { pointsPerSession: 100 }, URLSearchParams,
    fetch: async () => ({ ok: true, json: async () => data }),
  });
  await check();
  assert.equal(visible, true);
  assert.equal(benefit.discountPercent, 15);
  visible = false;
  await check();
  assert.equal(visible, false, 'Repeated checks do not repeatedly interrupt the customer');
  data.membershipType = 'silver';
  seen.current = '';
  await check();
  assert.equal(visible, false);
  assert.match(app, /Your Gold benefits/);
  assert.match(app, /membershipBenefit\.discountPercent}% off your service\. Enjoy!/);
});

test('company invitations prepare drafts with the employee signup link', () => {
  const joinUrl = 'https://example.com/?joinToken=signup-token';
  const draft = companyInvitationDraft({ organization: 'Example & Co', joinUrl });
  const bodies = [];
  for (const link of [draft.gmail, draft.outlook, draft.mailto]) {
    const url = new URL(link);
    assert.equal(url.searchParams.get('su') || url.searchParams.get('subject'), "Join Example & Co's Platinum wellness program");
    const body = url.searchParams.get('body');
    bodies.push(body);
    assert.match(body, /You're invited to join Example & Co's Platinum wellness program with MY THAI THAI MASSAGE AND WELLNESS INC\./);
    assert.match(body, /top-rated massage and wellness provider/);
    assert.ok(body.includes(`Sign up for your Platinum membership:\n${joinUrl}\n`));
    assert.match(body, /work email/);
    assert.match(body, /shared prepaid hours/);
    assert.doesNotMatch(body, /companyToken/);
  }
  assert.ok(bodies.every((body) => body === bodies[0]));
});

test('company portal offers employee invitation drafts without exposing the private portal token', () => {
  const data = {
    organization: 'Example Company', joinUrl: 'https://example.com/?joinToken=signup-token',
    totals: { employeeCount: 1, hoursBalance: 2, hoursToppedUpAllTime: 2, hoursUsedAllTime: 0 },
    employees: [{ name: 'Owner', email: 'owner@example.com', isPrimaryContact: true }], usage: [], topUps: [],
  };
  let stateIndex = 0;
  const load = createTsLoader({
    react: { ...React, useState(initial) {
      const index = stateIndex++;
      return React.useState(index === 4 ? data : index === 5 ? false : initial);
    } },
  });
  const { CompanyPortal } = load(fileURLToPath(new URL('../src/App.tsx', import.meta.url)), '\nexport { CompanyPortal };\n');
  const html = renderToStaticMarkup(React.createElement(CompanyPortal, { token: 'private-company-token' }));
  assert.match(html, /Invite employees/);
  assert.doesNotMatch(html, /invitation-recipients/);
  assert.match(html, /Gmail<\/a>/);
  assert.match(html, /Outlook<\/a>/);
  assert.match(html, /href="https:\/\/mail\.google\.com\/mail\/\?view=cm&amp;fs=1/);
  assert.match(html, /href="https:\/\/outlook\.office\.com\/mail\/deeplink\/compose\?/);
  assert.match(html, /mailto:\?subject=/);
  assert.doesNotMatch(html, /private-company-token/);
  assert.ok(html.indexOf('Sign up a new employee') < html.indexOf('Recent activity'));
  assert.match(html, /<details[^>]*><summary[^>]*>Top-up history/);
});

test('public entry points never expose staff navigation', () => {
  for (const path of ['/', '', '/public', '/OWNER', '/owner-extra', '/therapist/other', `/card/${'A'.repeat(43)}`]) {
    assert.deepEqual(portalEntry(path), { mode: 'customer', staffNavigation: false });
  }
  for (const query of ['?manage=1&ref=MTT-test', '?history=1', '?companyToken=test', '?joinToken=test', '?paymentComplete=1', '?view=admin']) {
    const url = new URL(`https://test.example/${query}`);
    assert.deepEqual(portalEntry(url.pathname), { mode: 'customer', staffNavigation: false });
  }
});

test('staff URLs open the appropriate sign-in view including trailing slashes', () => {
  for (const path of ['/owner', '/owner/']) {
    assert.deepEqual(portalEntry(path), { mode: 'admin', staffNavigation: true });
  }
  for (const path of ['/therapist', '/therapist/']) {
    assert.deepEqual(portalEntry(path), { mode: 'therapist', staffNavigation: true });
  }
});

test('staff entry points have explicit deployment routes and no-index headers without replacing legal routes', async () => {
  const config = JSON.parse(await readFile(new URL('../vercel.json', import.meta.url), 'utf8'));
  for (const path of ['/owner', '/owner/', '/therapist', '/therapist/']) {
    assert.equal(config.rewrites.find((route) => route.source === path).destination, '/index.html');
    assert.ok(config.headers.find((route) => route.source === path).headers.some((header) =>
      header.key === 'X-Robots-Tag' && header.value === 'noindex, nofollow'));
  }
  assert.equal(config.rewrites.find((route) => route.source === '/privacy-policy').destination, '/privacy-policy.html');
  assert.equal(config.rewrites.find((route) => route.source === '/terms-of-service').destination, '/terms-of-service.html');
  assert.equal(config.rewrites.find((route) => route.source === '/card/:token').destination, '/index.html');
  assert.ok(config.headers.find((route) => route.source === '/card/:token').headers.some((header) =>
    header.key === 'Referrer-Policy' && header.value === 'no-referrer'));
});

test('public navigation is separate while sign-in gates and staff walk-in workflow are retained', async () => {
  const app = await readFile(new URL('../src/App.tsx', import.meta.url), 'utf8');
  assert.match(app, /portalEntry\(typeof window === 'undefined' \? '\/' : window.location.pathname\)/);
  assert.match(app, /useState\(entry.mode\)/);
  assert.match(app, /entry.staffNavigation \? <nav aria-label="Staff platform views"/);
  assert.match(app, /: <a href="\/" aria-label="Public booking home"/);
  assert.match(app, /<AdminGate>[\s\S]*?<AdminPortal/);
  assert.match(app, /<TherapistPortal \/>/);
  assert.match(app, /onNavigateToBookingPortal=\{\(\) => \{ setStaffBooking\(true\); setViewMode\('customer'\); \}\}/);
});

test('Gold cards require staff activation, email digital cards, and support repeat booking', async () => {
  const [app, api] = await Promise.all([
    readFile(new URL('../src/App.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../api/booking.js', import.meta.url), 'utf8'),
  ]);
  const enrollGold = await readFile(new URL('../src/EnrollGold.tsx', import.meta.url), 'utf8');
  const goldCardPortal = app.slice(app.indexOf('function GoldCardPortal'), app.indexOf('function trCardTitle'));
  assert.match(app, /Card_URL: `\$\{window\.location\.origin\}\/card\/\$\{encodeURIComponent\(card\.token\)\}/);
  assert.match(app, /\\\/card\\\/\(\[A-Za-z0-9_-\]\{43\}\)\\\/\?/);
  assert.match(app, /if \(cardToken\) \{\s*return <GoldCardPortal[\s\S]*?token=\{cardToken\}/);
  assert.match(api, /LoyaltyGoldCards: process\.env\.BIGQUERY_LOYALTY_GOLD_CARDS_TABLE/);
  assert.match(api, /crypto\.randomBytes\(32\)\.toString\('base64url'\)/);
  assert.match(api, /'loyalty-gold-cards', 'google-reviews'/);
  assert.match(api, /goldCardToken && \(membershipType !== 'gold'/);
  assert.match(api, /claimLoyaltyGoldCard\(goldCardToken, email, now, memberId\)/);
  assert.match(api, /const staffAccess = \['owner', 'branch_manager', 'branch_receptionist'\]\.includes\(dashboardSession\?\.role\)/);
  assert.match(api, /const isScannedGoldCardClaim = req\.body\?\.membershipType === 'gold'/);
  assert.match(api, /Staff can only activate unassigned Gold cards\./);
  assert.match(api, /\.\.\.\(staffAccess \? \{ member: \{ memberId: loyaltyMemberId\(member\), name: member\[1\]/);
  assert.match(api, /getGoldCardUrl\(req, assignedGoldCard\.token\)/);
  assert.match(api, /actionUrl: type === 'gold' \? member\.goldCardUrl/);
  assert.match(api, /view === 'loyalty-card-booking'/);
  assert.match(api, /lastBooking: previousBooking \? \{ branchName: previousBooking\[4\], serviceName: previousBooking\[5\] \}/);
  assert.match(api, /view === 'loyalty-gold-card-lost'/);
  assert.match(goldCardPortal, /card\?\.status === 'unassigned' && staffAccess && \(\s*<form onSubmit=\{onboardMember\}/);
  assert.match(goldCardPortal, /This card has not been linked yet\. Please ask reception to activate it\./);
  assert.doesNotMatch(goldCardPortal, /sign in to the staff dashboard|\/owner\?returnTo=/);
  assert.match(goldCardPortal, /setBookingPrefill\(result\)/);
  assert.match(goldCardPortal, /goldCardBookingPrefill=\{bookingPrefill\}/);
  assert.doesNotMatch(goldCardPortal, /window\.location\.assign\('\/'\)|Mark card lost|Redeem Standard Rewards/);
  assert.match(app, /goldCardModal && goldCardBookingPrefill \? 2 : 1/);
  assert.match(app, /!goldCardBookingPrefill\.customer\.firstName \|\| !branches\.length/);
  assert.match(app, /Choose a service/);
  assert.match(app, /Booking for \{`\$\{bookingData\.customer\.firstName\}/);
  assert.match(app, /Book session · pay at clinic/);
  assert.match(app, /Your active Gold discount of \$\{membershipBenefit\.discountPercent\}% will be applied automatically/);
  assert.match(app, /Standard Rewards: this \{bookingData\.service\.duration\}-minute session is estimated to earn/);
  assert.match(app, /setStep\(goldCardRepeatBooking \? \(collectPatientHistory \? 3 : 4\) : 3\)/);
  assert.match(enrollGold, /onEnrolled\?\.\(data\)/);
  assert.match(app, /fetch\('\x2Fapi\x2Fbooking\?view=loyalty-dashboard'/);
  assert.match(app, /view=loyalty-award/);
  assert.match(app, /view=loyalty-redeem/);
});

test('Gold member dashboard includes linked card ID and URL', async () => {
  const [app, api] = await Promise.all([
    readFile(new URL('../src/App.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../api/booking.js', import.meta.url), 'utf8'),
  ]);
  assert.match(api, /bqLoyaltyValuesGet\('LoyaltyGoldCards!A:G'\)/);
  assert.match(api, /const goldCardsByMemberId = new Map\(\)/);
  assert.match(api, /const membershipType = String\(row\[5\] \|\| 'regular'\)\.trim\(\)\.toLowerCase\(\)/);
  assert.match(api, /goldCardUrl = goldCardStatus === 'active'[\s\S]*?getGoldCardUrl\(req, goldCard\.row\[1\]\)/);
  assert.match(app, /member\.goldCards\?\.length/);
  assert.match(app, /href=\{card\.url\}[\s\S]*?Open Gold card/);
  assert.match(app, /No Gold memberships are recorded yet\./);
});

test('rendered public homepage hides staff tabs and direct staff pages keep authentication screens', async (t) => {
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL('../src/App.tsx', import.meta.url))],
    bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false,
  });
  const module = { exports: {} };
  const require = createRequire(new URL('../package.json', import.meta.url));
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(require, module, module.exports);
  const App = module.exports.default;
  for (const [key, value] of [
    ['localStorage', { getItem: () => null }],
    ['window', { location: { pathname: '/', search: '' } }],
  ]) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else delete globalThis[key];
    });
  }
  const render = (pathname, search = '') => {
    window.location = { pathname, search };
    return renderToStaticMarkup(React.createElement(App));
  };
  const homepage = render('/');
  assert.match(homepage, /aria-label="Public booking home"/);
  assert.doesNotMatch(homepage, /aria-label="Staff platform views"|aria-label="Dashboard"|aria-label="Therapist"|Owner sign in|Therapist sign in/);
  const owner = render('/owner');
  assert.match(owner, /aria-label="Staff platform views"/);
  assert.match(owner, /Verifying secure owner access/);
  assert.doesNotMatch(owner, /Choose Location|Sales &amp; reports/);
  const therapist = render('/therapist');
  assert.match(therapist, /Therapist sign in/);
  assert.match(therapist, /type="password"/);
  assert.doesNotMatch(therapist, /Choose Location/);
  assert.match(render('/', '?manage=1&ref=MTT-test'), /MTT-test/);
  assert.match(render('/', '?history=1&ref=MTT-test'), /Medical history for an existing appointment/);
});
