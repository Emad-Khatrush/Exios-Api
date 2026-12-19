// HR (owner 2026-12-19): who signs in to the admin and who is working. Every sign-in attempt of a
// staff account is logged (ok or why not, device, IP), and every request a staff member makes marks
// the minute: «active now» = seen within 5 minutes; per day the first and last moment and the minutes
// with activity. Activity is use of the system only — never a reason to deduct by itself.
// Customers are never logged here. Never throws: a log that can't be written never stops a request.
const moment = require('moment-timezone');
const { LoginLog, ActivityDay } = require('./models');

const TZ = 'Africa/Tripoli';
const YEAR_MS = 366 * 24 * 3600 * 1000;
const isStaff = (u) => !!(u?.roles?.isAdmin || u?.roles?.isEmployee || u?.roles?.isAccountant);
const ipOf = (req) => String(req?.headers?.['x-forwarded-for'] || req?.ip || '').split(',')[0].trim().slice(0, 60);
const agentOf = (req) => String(req?.headers?.['user-agent'] || '').slice(0, 300);

async function logLogin(req, { user = null, username = '', ok, reason = '' }) {
  try {
    if (user && !isStaff(user)) return;
    // A failed attempt on an unknown name or a customer's: only when the admin login was tried
    if (!user && req?.body?.loginType !== 'admin') return;
    await LoginLog.create({ user: user?._id, username: String(username || '').slice(0, 120), ok: !!ok, reason, ip: ipOf(req), userAgent: agentOf(req) });
  } catch (error) {
    console.error('[hr] login log:', error.message);
  }
}

async function logLogout(req) {
  try {
    if (req.user && isStaff(req.user)) await LoginLog.create({ user: req.user._id, event: 'logout', ok: true, ip: ipOf(req), userAgent: agentOf(req) });
  } catch (error) {
    console.error('[hr] logout log:', error.message);
  }
}

// The minute each person was last counted, so a busy page writes at most once a minute
const lastMinute = new Map();

async function markActive(user, now = new Date(), { force = false } = {}) {
  if (!isStaff(user)) return;
  // The other test suites never see this background write (it would outlive their database)
  if (process.env.NODE_ENV === 'test' && !force) return;
  const id = String(user._id);
  const minute = Math.floor(now.getTime() / 60000);
  if (lastMinute.get(id) === minute) return;
  lastMinute.set(id, minute);
  const day = moment(now).tz(TZ).format('YYYY-MM-DD');
  try {
    await ActivityDay.updateOne(
      { user: user._id, day },
      { $min: { first: now }, $max: { last: now }, $inc: { minutes: 1 }, $set: { expireAt: new Date(now.getTime() + YEAR_MS) } },
      { upsert: true },
    );
  } catch (error) {
    console.error('[hr] activity:', error.message);
  }
}

// Express middleware, after protect: marks the minute and goes on at once
const activity = (req, res, next) => {
  if (req.user) markActive(req.user);
  next();
};

module.exports = { logLogin, logLogout, markActive, activity, ipOf };
