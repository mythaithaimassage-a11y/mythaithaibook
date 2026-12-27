import { preTaxSubtotal, taxOn } from './booking-tax.js';

const round = (amount) => Math.round(amount * 100) / 100;
const conflict = (message) => Object.assign(new Error(message), { statusCode: 409 });

export function goldCoupleIndividualService(couple, services) {
  if (!couple || !/\bcouple\b/i.test(String(couple.name || ''))) return null;
  const normalize = (name) => String(name || '').replace(/\s*-\s*couple\b|\bcouple\b\s*-?\s*/gi, ' ')
    .replace(/\s+/g, ' ').trim().toLowerCase();
  const matches = services.filter((service) => service.active !== false &&
    !/\bcouple\b/i.test(String(service.name || '')) && normalize(service.name) === normalize(couple.name) &&
    Number(service.duration) === Number(couple.duration) && Number(service.taxRate) === Number(couple.taxRate) &&
    Number.isFinite(Number(service.price)) && Number(service.price) > 0);
  return matches.length === 1 ? matches[0] : null;
}

export function goldCouplePriceNote(serviceName, price) {
  return `Gold couple pricing: ${JSON.stringify({ service: serviceName, individualPrice: price })}`;
}

export function savedGoldCouplePrice(notes, serviceName) {
  const line = String(notes || '').split('\n').filter((item) => item.startsWith('Gold couple pricing: ')).at(-1);
  if (!line) return null;
  let saved;
  try {
    saved = JSON.parse(line.slice('Gold couple pricing: '.length));
  } catch {
    throw conflict('Stored Gold couple pricing is invalid. Reconcile this appointment manually.');
  }
  if (saved.service !== serviceName) return null;
  if (!Number.isFinite(saved.individualPrice) || saved.individualPrice <= 0) {
    throw conflict('Stored Gold couple pricing is invalid. Reconcile this appointment manually.');
  }
  return saved.individualPrice;
}

export function priceGoldAppointment(row, {
  discountPercent, hotStone, redeemHotStone, previouslyRedeemed, coupleIndividualPrice, coupleDiscountCount = 1,
}) {
  const total = Number(row[11]);
  const paid = Number(row[10]);
  const existingDiscount = Number(row[23] ?? 0);
  const membership = String(row[21] || '').toLowerCase();
  if (!Number.isFinite(total) || total < 0 || (total === 0 && existingDiscount <= 0) || !Number.isFinite(paid) || paid < 0 ||
      !Number.isFinite(existingDiscount) || existingDiscount < 0 ||
      !Number.isFinite(discountPercent) || discountPercent < 0 || discountPercent > 100 ||
      (membership && membership !== 'gold') || (existingDiscount > 0 && membership !== 'gold') || row[27] || Number(row[26]) > 0) {
    throw conflict('This booking needs manual payment reconciliation before applying Gold benefits.');
  }
  const hasHotStone = /hot stone add-?on/i.test(String(row[5] || ''));
  const useHotStone = Boolean(previouslyRedeemed || redeemHotStone);
  if ((hasHotStone || useHotStone) && (!hotStone || hotStone.active === false ||
      !Number.isFinite(Number(hotStone.price)) || Number(hotStone.price) < 0)) {
    throw conflict('An active Hot Stone add-on with a valid price is required.');
  }
  const price = hasHotStone || useHotStone ? round(Number(hotStone.price)) : 0;
  const originalSubtotal = round(preTaxSubtotal(total, row[5], row[9]) + existingDiscount);
  const isCouple = /\bcouple\b/i.test(String(row[5] || ''));
  if (isCouple && (!Number.isFinite(coupleIndividualPrice) || coupleIndividualPrice <= 0)) {
    throw conflict('The individual service price for this couple appointment is unavailable. Reconcile this appointment manually.');
  }
  if (isCouple && (!Number.isInteger(coupleDiscountCount) || coupleDiscountCount < 1 || coupleDiscountCount > 2)) {
    throw conflict('The number of enrolled Gold members for this couple appointment is invalid. Reconcile this appointment manually.');
  }
  const serviceSubtotal = isCouple ? round(coupleIndividualPrice * 2) : round(originalSubtotal - (hasHotStone ? price : 0));
  if (serviceSubtotal < 0 || (hasHotStone && serviceSubtotal === 0)) {
    throw conflict('The Hot Stone price exceeds this booking subtotal. Reconcile this booking manually.');
  }
  const subtotal = round(serviceSubtotal + (hasHotStone || useHotStone ? price : 0));
  const serviceDiscount = round((isCouple
    ? coupleIndividualPrice * coupleDiscountCount
    : serviceSubtotal) * discountPercent / 100);
  const stoneDiscount = hasHotStone || useHotStone
    ? useHotStone ? price : round(price * discountPercent / 100)
    : 0;
  const discount = round(serviceDiscount + stoneDiscount);
  const net = round(subtotal - discount);
  const serviceName = !hasHotStone && useHotStone ? `${row[5]} + ${hotStone.name}` : String(row[5] || '');
  const adjustedTotal = round(net + taxOn(net, serviceName, row[9]));
  return {
    serviceName,
    total: adjustedTotal,
    paidAmount: paid,
    membershipType: 'gold',
    discountPercent: subtotal ? discount * 100 / subtotal : 0,
    membershipDiscountAmount: discount,
    refundDue: round(Math.max(0, paid - adjustedTotal)),
    balanceDue: round(Math.max(0, adjustedTotal - paid)),
  };
}
