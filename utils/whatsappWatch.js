// WhatsApp must not stay disconnected for a day or two unnoticed (owner 2026-12-11). Pure decisions,
// app.js keeps the state:
// - alertDecision: whether to tell the owner now. Down for ALERT_AFTER_MS (a short drop that comes back
//   by itself says nothing), then a reminder every REMIND_EVERY_MS, and once it is back if told it was down.
// - memoryRetry: a stop for memory restarts from the saved session after RETRY_MS, at most
//   MAX_STOPS_PER_HOUR stops an hour; past that it stays stopped (and the owner is told).
const MIN = 60 * 1000;
const ALERT_AFTER_MS = 15 * MIN;
const REMIND_EVERY_MS = 3 * 60 * MIN;
const RETRY_MS = 10 * MIN;
const MAX_STOPS_PER_HOUR = 3;

// ready: WhatsApp can send now; downSince: since when it could not (ms); alertedAt: the last down/
// reminder message sent for this outage (ms), none yet when missing
function alertDecision({ ready, downSince, now, alertedAt }) {
  if (ready) return alertedAt ? 'up' : null;
  if (now - downSince < ALERT_AFTER_MS) return null;
  if (!alertedAt) return 'down';
  return now - alertedAt >= REMIND_EVERY_MS ? 'remind' : null;
}

// stops: when WhatsApp was stopped for memory (ms), this one included
function memoryRetry({ stops, now }) {
  const lastHour = stops.filter((at) => now - at < 60 * MIN);
  return { retryInMs: lastHour.length >= MAX_STOPS_PER_HOUR ? null : RETRY_MS };
}

const STATE_TEXT = {
  qr: 'يحتاج مسح رمز QR من صفحة الواتساب في لوحة الإدارة',
  'stopped-memory': 'متوقف لأن ذاكرة الخادم لا تكفيه، ولن يعود وحده',
  starting: 'يحاول الاتصال ولم ينجح',
  restarting: 'يحاول الاتصال ولم ينجح',
};
const libyaTime = (date) => new Date(date).toLocaleString('ar-LY', { timeZone: 'Africa/Tripoli', dateStyle: 'short', timeStyle: 'short' });

// The push for the owner: what happened, why, since when
function alertMessage(kind, { state, reason, downSince } = {}) {
  const tag = 'whatsapp-status';
  if (kind === 'up') return { title: '✅ الواتساب عاد يعمل', body: 'رسائل الواتساب تُرسل من جديد.', url: '/home', tag };
  const lines = [STATE_TEXT[state] || `الحالة: ${state}`];
  if (reason) lines.push(`السبب: ${reason}`);
  if (downSince) lines.push(`منذ: ${libyaTime(downSince)}`);
  return { title: kind === 'remind' ? '⚠️ تذكير: الواتساب ما زال مفصولاً' : '⚠️ الواتساب مفصول', body: lines.join('\n'), url: '/home', tag };
}

module.exports = { alertDecision, memoryRetry, alertMessage, ALERT_AFTER_MS, REMIND_EVERY_MS, RETRY_MS };
