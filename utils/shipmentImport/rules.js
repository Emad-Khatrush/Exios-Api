// Smart shipment import (owner 2026-12-01): how one row of the China warehouse Excel is read.
// Pure functions only; the database side is in resolve.js.
const { normalize } = require('../trackingLinks');

const CITY_OF_SUFFIX = { TP: 'طرابلس', BZ: 'بنغازي' };

// A customer's account keeps its city as the app's code (Exios-Client constants/info.ts): the order
// is sent to it by its Arabic name (owner 2026-12-02: «tripoli» was never filled in). «other» or
// an unknown code: no city.
const CITY_OF_ACCOUNT = {
  tripoli: 'طرابلس', benghazi: 'بنغازي', misrata: 'مصراتة', zawiya: 'الزاوية', zliten: 'زليتن', sabratha: 'صبراتة', sabha: 'سبها',
  bayda: 'البيضاء', tobruk: 'طبرق', ajdabiya: 'اجدابيا', derna: 'درنة', kufra: 'الكفرة', marj: 'المرج', sirte: 'سرت',
};
const cityOfAccount = (value) => {
  const text = String(value ?? '').trim();
  if (/[؀-ۿ]/.test(text)) return text;
  return CITY_OF_ACCOUNT[text.toLowerCase()] || null;
};
// The office that serves a city (controllers/pricing.js offices): the east is Benghazi's
const BENGHAZI_CITIES = ['بنغازي', 'البيضاء', 'طبرق', 'اجدابيا', 'درنة', 'الكفرة', 'المرج'];
const officeOfCity = (city) => (BENGHAZI_CITIES.includes(city) ? 'benghazi' : 'tripoli');
const BLOCK_REASON = 'بضاعة ممنوعة من الشحن (من المخزن)';

const clean = (value) => String(value ?? '').replace(/[()（）\s]/g, '').toUpperCase();

// The customer code as the warehouse wrote it: «(D158-TP)», «G655-BZ», «？», or a partner company's
// own code («WLZ-1954» belongs to N999, owner 2026-12-01)
const parseCode = (raw, partnerPrefixes = []) => {
  const code = clean(raw);
  const result = { raw: String(raw ?? ''), base: '', suffix: null, city: null, partner: null, unknown: false };
  if (!code || /^[?？]+$/.test(code)) return { ...result, unknown: true };
  const partner = partnerPrefixes.find(({ prefix }) => code.startsWith(clean(prefix)));
  if (partner) return { ...result, base: partner.customerId, partner: { customerId: partner.customerId, code } };
  const match = code.match(/^(.*?)-(TP|BZ)$/);
  if (match) return { ...result, base: match[1], suffix: match[2], city: CITY_OF_SUFFIX[match[2]] };
  return { ...result, base: code };
};

const methodOf = (raw) => {
  const value = String(raw ?? '').trim().toLowerCase();
  if (value === 'sea' || value.includes('海运')) return 'sea';
  if (value === 'air' || value.includes('空运')) return 'air';
  return 'unknown';
};

// Contraband or «unable to export»: the order is stopped from shipping with the warehouse's note
const blockOf = ({ method, remark2 } = {}) => {
  const note = String(remark2 ?? '').trim();
  const blocked = /unable to export/i.test(String(method ?? '')) || /违禁品|contraband|无法发货|could not be shipped/i.test(note);
  if (!blocked) return { blocked: false, reason: '' };
  return { blocked: true, reason: note ? `${BLOCK_REASON} — ${note}` : BLOCK_REASON };
};

// «厂家» (the factory), empty, or too short: not a tracking number
const isUsableTracking = (raw) => {
  const value = String(raw ?? '').replace(/\s+/g, '');
  return value.length >= 6 && !/[一-鿿]/.test(value);
};

const generatedTracking = (day, base, n) => `${day}.${base}.${n}`;

const groupKey = ({ customerKey, date, method }) => `${customerKey}|${date}|${method}`;

const editDistance = (a, b) => {
  const s = String(a);
  const t = String(b);
  let previous = Array.from({ length: t.length + 1 }, (_, i) => i);
  for (let i = 1; i <= s.length; i++) {
    const current = [i];
    for (let j = 1; j <= t.length; j++) {
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (s[i - 1] === t[j - 1] ? 0 : 1));
    }
    previous = current;
  }
  return previous[t.length];
};

module.exports = { parseCode, methodOf, blockOf, isUsableTracking, generatedTracking, normalizeTracking: normalize, groupKey, editDistance, BLOCK_REASON, CITY_OF_SUFFIX, cityOfAccount, officeOfCity, BENGHAZI_CITIES };
