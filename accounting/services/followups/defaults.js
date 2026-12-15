// Customer follow-up calls (owner 2026-12-15): the reasons for a call, what the employee can answer
// after calling, and the settings the manager can change (rules on/off, deadlines, the comparison
// share, and what to say on each kind of call).

// Why a customer is called, in the order they win when one customer has several on the same day
const REASONS = {
  lowRating: 'تقييم منخفض',
  atRisk: 'في خطر التوقف',
  newCustomer: 'عميل جديد',
  noOrder: 'سجّل ولم يطلب',
  campaign: 'حملة',
};
const AUTO_REASONS = ['lowRating', 'atRisk', 'newCustomer', 'noOrder'];

// What happened on a call. `closes`: the task is finished by it (no answer closes after maxTries)
const OUTCOMES = [
  { key: 'promised', label: 'رد ووعد بطلب', closes: true },
  { key: 'notNow', label: 'رد ولا يحتاج الآن', closes: true },
  { key: 'complained', label: 'اشتكى', closes: true },
  { key: 'noAnswer', label: 'لم يرد', closes: false },
  { key: 'wrongNumber', label: 'رقم خطأ', closes: true },
  { key: 'doNotCall', label: 'طلب ألا نتصل به', closes: true },
];
const COMPLAINTS = { delivery: 'التوصيل', price: 'السعر', service: 'التعامل', other: 'أخرى' };

const DEFAULT_SETTINGS = {
  rules: {
    // afterDays: how long after the event the call is due; dueDays: days given to make it
    newCustomer: { enabled: true, afterDays: 7, dueDays: 3 },
    atRisk: { enabled: true, dueDays: 2 },
    lowRating: { enabled: true, maxRating: 3, dueDays: 1 },
    noOrder: { enabled: true, afterDays: 2, dueDays: 3 },
  },
  // The hour (Libya time) the day's tasks are made
  runHour: 8,
  // A customer with no order yet is called by the office of their city: these go to Benghazi, the rest to Tripoli
  benghaziCities: ['benghazi', 'bayda', 'tobruk', 'ajdabiya', 'derna', 'kufra', 'marj'],
  // Share of each reason's tasks left uncalled, to see whether calling changes anything
  holdoutPct: 10,
  // No new task for a customer contacted within these days
  quietDays: 14,
  // «لم يرد» this many times closes the task
  maxTries: 3,
  // A customer «returned» when they ordered within these days of the task
  successDays: 30,
  // What the employee is told on each kind of call (the manager edits them)
  scripts: {
    newCustomer: {
      goal: 'نريد أن يطلب طلبه الثاني خلال هذا الأسبوع.',
      points: [
        'سلّم عليه باسمه، وعرّف بنفسك من إكسيوس.',
        'اسأله عن أول شحنة: هل وصلت كما توقّع؟ وهل كان التوصيل مناسباً؟',
        'إن كانت عنده ملاحظة، سجّلها ووعده بمتابعتها.',
        'اسأله هل عنده طلب قادم، وذكّره أنك رقمه المباشر لأي طلب.',
      ],
    },
    atRisk: {
      goal: 'نريد أن نعرف لماذا توقف، وأن يعود يطلب قبل أن نخسره.',
      points: [
        'سلّم عليه باسمه، وقل له إننا لاحظنا غيابه ونريد الاطمئنان.',
        'اسأله عن آخر شحنة وصلته، وهل كان فيها شيء لم يعجبه.',
        'اسأله هل يشحن الآن مع جهة أخرى، ولماذا.',
        'إن كان عنده طلب قريب، اعرض أن تتابعه له بنفسك.',
      ],
    },
    lowRating: {
      goal: 'نريد أن نفهم المشكلة ونحلها، حتى لا نخسر العميل.',
      points: [
        'اعتذر أولاً، واشكره على أنه أخبرنا برأيه.',
        'اسمع منه المشكلة كاملة دون مقاطعة.',
        'قل له ما سنفعله، ولا تعده بشيء لا تقدر عليه.',
        'سجّل المشكلة بوضوح في الملاحظة ليراها المدير.',
      ],
    },
    noOrder: {
      goal: 'نريد أن نساعده يرسل أول طلب.',
      points: [
        'رحّب به، واسأله ماذا يريد أن يشحن أو يشتري.',
        'اشرح له باختصار كيف يرسل أول طلب، وعنوان المخزن.',
        'اسأله هل عنده سؤال عن الأسعار أو المدة.',
        'قل له إنك رقمه المباشر لأي مساعدة.',
      ],
    },
  },
};

module.exports = { REASONS, AUTO_REASONS, OUTCOMES, COMPLAINTS, DEFAULT_SETTINGS };
