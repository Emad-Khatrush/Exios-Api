// Prices offered for an imported order (owner 2026-12-01): staff pick a price category per order —
// the customer's own special prices for the method when enabled, else the general shipping price.
// The same rules as the admin's utils/specialPrices.ts and utils/shipmentPrices.ts.

// Order origins are free text (usually Arabic); the price list uses country codes
const shippingPriceCountry = (value) => {
  const key = String(value || '').trim().toLowerCase().replace(/[أإآ]/g, 'ا').replace(/\s+/g, ' ');
  const aliases = {
    china: 'china', cn: 'china', الصين: 'china', صين: 'china',
    uae: 'uae', ae: 'uae', الامارات: 'uae', امارات: 'uae', دبي: 'uae', dubai: 'uae',
    turkey: 'turkey', turkiye: 'turkey', tr: 'turkey', تركيا: 'turkey', اسطنبول: 'turkey', istanbul: 'turkey',
    usa: 'usa', us: 'usa', america: 'usa', امريكا: 'usa', 'الولايات المتحدة': 'usa',
    uk: 'uk', gb: 'uk', britain: 'uk', بريطانيا: 'uk', انجلترا: 'uk',
  };
  return aliases[key] || key;
};

const LEGACY_FIELDS = [{ key: 'normal', name: 'Normal' }, { key: 'copyCosmetic', name: 'Copy + Cosmetic' }, { key: 'medical', name: 'Medical' }];

const categoriesOf = (prices) => {
  if (Array.isArray(prices?.categories)) return prices.categories;
  return LEGACY_FIELDS.filter(({ key }) => prices?.[key]?.air || prices?.[key]?.sea)
    .map(({ key, name }) => ({ name, air: prices[key].air, sea: prices[key].sea }));
};

const GENERAL = 'عام';

const generalPriceOf = (generalPrices, method, country) => (generalPrices || [])
  .find((item) => item.shippingType === method && shippingPriceCountry(item.country) === shippingPriceCountry(country));

// [{ category, price }] for this customer, method and origin country; [] when the method is unknown
const priceOptions = (customer, method, country, generalPrices) => {
  if (method !== 'air' && method !== 'sea') return [];
  const special = customer?.specialPrices;
  if (special?.enabled) {
    const options = categoriesOf(special).filter((category) => Number(category[method]) > 0)
      .map((category) => ({ category: category.name, price: Number(category[method]) }));
    if (options.length) return options;
  }
  const general = generalPriceOf(generalPrices, method, country);
  return general ? [{ category: GENERAL, price: Number(general.sellingPrice) }] : [];
};

module.exports = { priceOptions, shippingPriceCountry, GENERAL };
