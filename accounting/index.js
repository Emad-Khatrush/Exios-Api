const routes = require('./routes');
const systemRoutes = require('./systemRoutes');
const { runSetup, isSetupDone } = require('./seed/setup');
const { startWorker } = require('./services/events');

// Called once the database is connected: a database without accounting settings gets the
// default setup, so the section works right after deploy, and the live posting worker starts
// (it does nothing while live posting is off). Never stops the app on failure.
async function initAccounting() {
  try {
    if (!(await isSetupDone())) {
      const report = await runSetup();
      console.log(`[accounting] default setup created ${report.created.length} items`);
    }
    await require('./seed/merchantSetup').ensureMerchantSetup();
    await require('./seed/loyaltySetup').ensureLoyaltySetup();
  } catch (error) {
    console.error('[accounting] default setup failed:', error.message);
  }
  try {
    const result = await require('./services/bankMatchingProfile').apply(require('./seed/bankMatchingProfile.json'), { dryRun: false });
    if (!result.empty) console.log(`[accounting] bank matching profile ${result.alreadyApplied ? 'already applied' : 'applied'}:`, JSON.stringify(result));
  } catch (error) {
    console.error('[accounting] bank matching profile NOT applied; existing configuration preserved:', error.message);
  }
  try {
    await require('./services/settingsRate').syncSettingsRate();
  } catch (error) {
    console.error('[accounting] could not align the settings rate:', error.message);
  }
  startWorker();
  startDailyReconciliation();
  // The whole database, once a day, to the private backup bucket (only when BACKUP_BUCKET is set)
  require('./services/backup').startDailyBackup();
  // Customer follow-up calls: the day's tasks, made at 08:00 Libya time (owner 2026-12-15)
  require('./services/followups').startDailyFollowups();
  // Shipping price changes: one notification to customers an hour after the first change (owner 2026-12-19)
  require('../utils/priceNotices').startPriceNotices();
  // HR: the deductions to suggest for the day that ended (owner 2026-12-19)
  require('../hr/nightly').startNightly();
}

// Spec 10: the reconciliation runs once a day (checked every hour, so a server that was down at
// midnight still runs it) and its result is kept for the dashboard. Nothing runs before the
// historical migration is committed: there is nothing to reconcile yet.
let reconciliationTimer = null;
function startDailyReconciliation() {
  if (reconciliationTimer) return;
  const tick = async () => {
    // Loyalty points every hour, whatever the reconciliation does below
    await runLoyaltyJobs();
    // Trips a supplier payment left to share again (the server stopped right after saving it)
    try {
      const result = await require('./services/posting/payables').runPendingSyncs();
      if (result.trips || result.failed) console.log('[accounting] pending trip syncs', JSON.stringify(result));
    } catch (error) {
      console.error('[accounting] pending trip syncs:', error.message);
    }
    try {
      const { getConfig } = require('./services/config');
      const { today } = require('./services/dates');
      const { latest, runAndStore } = require('./services/reports/exceptions');
      const { settings } = await getConfig();
      if (!settings?.migrationDate) return;
      if ((await latest())?.day === today()) return;
      await runMonthlySchedules();
      await runAndStore();
    } catch (error) {
      console.error('[accounting] daily reconciliation:', error.message);
    }
  };
  reconciliationTimer = setInterval(tick, 60 * 60 * 1000);
  if (reconciliationTimer.unref) reconciliationTimer.unref();
  setTimeout(tick, 30 * 1000).unref?.();
}

// Spec 7-ب.2: monthly depreciation and prepaid instalments run by themselves, once a day before
// the reconciliation. Each posts only the months that ended and are not posted yet, so running it
// daily is harmless; a failure (a locked month, say) is logged and tried again the next day.
async function runMonthlySchedules() {
  const { runInTransaction } = require('./services/transaction');
  const schedules = require('./services/posting/schedules');
  for (const [name, job] of [['depreciation', schedules.runDepreciation], ['prepaid', schedules.runPrepaidAmortization]]) {
    try {
      const result = await runInTransaction((session) => job({ session }));
      if (result?.posted) console.log(`[accounting] ${name}: posted ${result.posted} month(s) up to ${result.upToMonth}`);
    } catch (error) {
      console.error(`[accounting] ${name}:`, error.message);
    }
  }
}

// Loyalty points (spec 2026-11-16), every hour: paid claims earn, lots past their date expire,
// cancelled and "no points" orders settle. Each job runs its own transaction per item and returns
// its counts; a job that fails is logged and the next one still runs.
async function runLoyaltyJobs() {
  const loyalty = require('./services/loyalty');
  const results = {};
  const levels = require('./services/loyalty/levels');
  // A points offer that started is announced to customers (spec 2026-11-19)
  const promotions = require('./services/loyalty/promotions');
  for (const [name, job] of [['award', loyalty.awardDue], ['gifts', loyalty.giftsDue], ['expire', loyalty.expireDue], ['settle', loyalty.settleOrders], ['owed', loyalty.owedDue], ['reprice', loyalty.repriceDue], ['levels', levels.reviewDue], ['promotions', promotions.announceStarted], ['ratings', require('./services/loyalty/ratings').remindDue], ['referrals', require('./services/loyalty/referrals').runDue]]) {
    try {
      results[name] = await job();
      const counts = Object.entries(results[name]).filter(([, value]) => value);
      if (counts.length) console.log(`[accounting] loyalty: ${name}`, JSON.stringify(results[name]));
    } catch (error) {
      results[name] = { error: error.message };
      console.error(`[accounting] loyalty: ${name}:`, error.message);
    }
  }
  return results;
}

module.exports = { routes, systemRoutes, initAccounting, runMonthlySchedules, runLoyaltyJobs };
