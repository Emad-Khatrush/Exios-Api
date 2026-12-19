if (process.env.NODE_ENV !== "production") {
  require('dotenv').config();
}
const { isQa } = require('./utils/qaEnvironment');
// Optional override for environments whose default resolver rejects Atlas SRV queries.
const mongoDnsServers = (process.env.MONGO_DNS_SERVERS || '')
  .split(',').map(server => server.trim()).filter(Boolean);
if (mongoDnsServers.length > 0) {
  require('node:dns').setServers(mongoDnsServers);
}
// Keep certificate verification enabled while trusting the local system CA store.
if (process.env.MONGO_USE_SYSTEM_CA === 'true') {
  const tls = require('node:tls');
  tls.setDefaultCACertificates([
    ...tls.getCACertificates('default'),
    ...tls.getCACertificates('system'),
  ]);
}
const express = require('express');
const mongoose = require('mongoose');
const morgan = require('morgan');
const cors = require('cors');
const bodyParser = require('body-parser');
const errorHandler = require('./middleware/error');
const { validatePhoneNumber, imageToBase64, replaceWords } = require('./utils/messages');
const path = require('path');
const os = require('os');

process.env.PUPPETEER_CACHE_DIR =
  process.env.PUPPETEER_CACHE_DIR || '/app/.cache/puppeteer';

// DB Collections
const Users = require('./models/user');
const { usersForCampaign } = require('./utils/campaignTargets');
const Campaign = require('./models/campaign');

// import routes
const orders = require('./routes/orders');
const users = require('./routes/users');
const expenses = require('./routes/expenses');
const activities = require('./routes/activities');
const offices = require('./routes/offices');
const sendMessages = require('./routes/sendMessages');
const resetToken = require('./routes/resetToken');
const tasks = require('./routes/tasks');
const settings = require('./routes/settings');
const notifications = require('./routes/notifications');
const balances = require('./routes/balance');
const inventory = require('./routes/inventory');
const wallet = require('./routes/wallet');
const marketing = require('./routes/marketing');
const popupAds = require('./routes/popupAds');
const analytics = require('./routes/analytics');
const campaigns = require('./routes/campaigns');
const companyNotes = require('./routes/companyNotes');
const { routes: accountingRoutes, systemRoutes: accountingSystemRoutes, initAccounting } = require('./accounting');
const goals = require('./routes/goals');
const files = require('./routes/files');
const staffAccess = require('./routes/staffAccess');
const feedback = require('./routes/feedback');
const loyalty = require('./routes/loyalty');
const Redis = require('ioredis');

let REDIS_URL = process.env.REDIS_URL || 'redis://127.0.0.1:6379';
// Setup Redis connection using ioredis
let redisClient;

// Use TLS for secure Redis connection (Redis Cloud requires TLS)
if (isQa) {
  redisClient = null;
} else if (process.env.REDIS_HOST) {
  redisClient = new Redis({
    port: process.env.REDIS_PORT,
    host: process.env.REDIS_HOST,
    password: process.env.REDIS_PASS,
  });
} else {
  // Fallback to default local Redis
  redisClient = new Redis(REDIS_URL);
}

// Test Redis connection
redisClient?.on('connect', () => {
  console.log('Connected to Redis Cloud!');
});

redisClient?.on('error', (err) => {
  console.error('Redis connection error:', err);
});

// Whatsup packages
const { Client, MessageMedia } = require('whatsapp-web.js');
const { WhatsAppMongoStore, SafeRemoteAuth } = require('./utils/whatsappStore');
const { chromeArgs, readChromeMemory } = require('./utils/whatsappChrome');
const { startTimerCheck, stuckPolicy, nextSnapshotRefreshMs } = require('./utils/whatsappStart');
const { alertDecision, memoryRetry, alertMessage } = require('./utils/whatsappWatch');
const whatsappEvents = require('./utils/whatsappEvents');
const whatsappWatchState = require('./utils/whatsappWatchState');
const { notifyOwners } = require('./utils/whatsappAlert');
const { isAdmin, protect } = require('./middleware/check-auth');
const { allow } = require('./middleware/permissions');
const { generatePDF } = require('./utils/sender');
const Orders = require('./models/order');

let qrCodeData = null;
let client; // whatsapp-web.js Client instance
let isWhatsAppReady = false;
let isInitializingWhatsApp = false; // guards against overlapping initialize() calls
// The Chrome buildpack installs the newest Chrome on every Heroku build, and newer versions crash at
// startup in --single-process mode ("Failed to launch the browser process", crashpad ptrace denied;
// seen 2026-10-11 and 2026-11-26). After such a failed launch, WhatsApp retries in Chrome's normal
// multi-process mode (still one renderer) instead of failing every 10 seconds forever.
let whatsappSingleProcess = true;
// The link must never stay stuck for long, and unlinking it from the phone must bring a new QR (owner
// 2026-11-26). Every start gets a number: events and errors of an older client are ignored, so a
// restart never runs twice.
let whatsappGeneration = 0;
let whatsappStartTimer = null; // a start that shows neither a QR nor 'ready' in time is restarted
let whatsappHealthTimer = null; // while ready: is WhatsApp still connected?
let whatsappStuckStarts = 0; // starts in a row that hung; after two the saved session is dropped
let whatsappBadChecks = 0; // health checks in a row that were not CONNECTED
let whatsappStatus = { state: 'starting', since: new Date() };
// The last thing that went wrong, said in the owner's alert (owner 2026-12-11)
let whatsappLastProblem = '';
const whatsappProblem = (type, detail) => { whatsappLastProblem = detail; whatsappEvents.record(type, detail); };
const setWhatsAppStatus = (state) => { if (whatsappStatus.state !== state) whatsappStatus = { state, since: new Date() }; };
// The last step the current start reached, said when it hangs (owner 2026-12-14: why it hung was unknown)
let whatsappStage = 'not started';
const WHATSAPP_HEALTH_EVERY_MS = 2 * 60 * 1000;
const WHATSAPP_BAD_CHECKS_LIMIT = 3; // ~6 minutes not connected, then a restart
// Failed starts in a row: the next try waits 10s, 20s, 40s ... up to 5 minutes (2026-11-26: retrying
// every 10s while each failed start left a Chrome running filled the dyno, 1.9 GB of 1 GB)
let whatsappFailedStarts = 0;
const whatsappRetryDelay = () => Math.min(10000 * 2 ** Math.max(0, whatsappFailedStarts - 1), 5 * 60 * 1000);
// Kills a WhatsApp Chrome and every process it started (puppeteer starts it as a process group leader
// on Linux). A start that fails after Chrome is up used to leave it running.
function killChromeTree(waClient) {
  const proc = waClient && waClient.pupBrowser && waClient.pupBrowser.process && waClient.pupBrowser.process();
  if (!proc || !proc.pid) return;
  try { process.kill(-proc.pid, 'SIGKILL'); } catch (_) { try { proc.kill('SIGKILL'); } catch (__) { /* already gone */ } }
}
// Chromes of WhatsApp left from earlier starts (their profile is in .wwebjs_auth), killed before a new
// one starts so they never pile up. No other Chrome runs on this server.
function killLeftoverWhatsAppChromes() {
  if (process.platform === 'win32') return;
  try { require('child_process').execSync("pkill -9 -f 'wwebjs[_]auth' || true", { stdio: 'ignore', timeout: 5000 }); } catch (_) { /* none */ }
}
// An error from WhatsApp's Chrome that nothing awaited (e.g. 'Target closed' when the phone unlinks the
// device while the library is still talking to the page) must never stop the whole server: it crashed
// PROD on 2026-11-26. Only these are swallowed; any other unhandled rejection still stops the process.
const isChromeNoise = (reason) => {
  const name = reason && reason.name;
  const text = String((reason && (reason.message || reason)) || '');
  return ['TargetCloseError', 'ProtocolError'].includes(name)
    || /Target closed|Session closed|Execution context was destroyed|Navigating frame was detached|Connection closed|Protocol error/i.test(text);
};
process.on('unhandledRejection', (reason) => {
  if (isChromeNoise(reason)) {
    console.error('WhatsApp/Chrome error ignored (the server keeps running):', String((reason && reason.message) || reason).slice(0, 300));
    return;
  }
  stopForError('unhandled rejection', reason);
});
// The server stops on any other error, as before, but says why in the WhatsApp event log first (owner
// 2026-12-14: the server restarted twice in an hour and nothing said why). At most 3 s to write it.
let stoppingForError = false;
function stopForError(kind, error) {
  console.error(`Server stopping (${kind}):`, error);
  if (stoppingForError) return;
  stoppingForError = true;
  const text = `${kind}: ${String((error && (error.stack || error.message)) || error).slice(0, 400)}`;
  Promise.race([whatsappEvents.record('server-crash', text), new Promise((r) => setTimeout(r, 3000))])
    .finally(() => process.exit(1));
}
process.on('uncaughtException', (error) => stopForError('uncaught exception', error));
// Where the dyno's memory goes, every 5 minutes and at WhatsApp's steps (2026-11-26: the dyno ran at
// 1.5-2 GB of 1 GB): the API itself (rss, V8 heap, native buffers) and the WhatsApp Chromes (Linux)
function logMemory(when) {
  const mb = (bytes) => Math.round(bytes / 1048576);
  const m = process.memoryUsage();
  let chrome = '';
  if (process.platform === 'linux') {
    // Every Chrome process, renderers included (the profile path is only on the browser's)
    const { mb: chromeMb, processes } = readChromeMemory();
    chrome = ` | chrome ${processes} processes ${chromeMb} MB`;
  }
  console.log(`[memory] ${when}: api rss ${mb(m.rss)} MB (heap ${mb(m.heapUsed)}/${mb(m.heapTotal)}, external ${mb(m.external)}, buffers ${mb(m.arrayBuffers)})${chrome}`);
}
setInterval(() => logMemory('every 5 min'), 5 * 60 * 1000).unref();

// WhatsApp may never take the API down (2026-11-26: after a QR scan the new WhatsApp Web loaded the
// chats into Chrome, past 1 GB, and Heroku killed the whole dyno with R15, twice).
// - WHATSAPP_DISABLED=1: WhatsApp is not started at all
// - while running, Chrome's memory is checked every 5 seconds; above WHATSAPP_CHROME_MAX_MB (650 by
//   default) WhatsApp is stopped and stays stopped (the saved session is kept) until an admin presses
//   «New QR» or the server restarts. Sending then answers "WhatsApp is connecting" instead of crashing.
const WHATSAPP_DISABLED = process.env.WHATSAPP_DISABLED === '1';
const WHATSAPP_CHROME_MAX_MB = Number(process.env.WHATSAPP_CHROME_MAX_MB) || 650;
let whatsappStoppedForMemory = false;
let whatsappMemoryStops = []; // when it was stopped for memory in the last hour (ms)
// Every Chrome process counts: before 2026-11-27 only the one carrying the profile path did, so the
// renderer holding the chats (most of the memory after a scan) was never seen
const whatsappChromeMb = () => readChromeMemory().mb;
const withTimeout = (promise, ms) => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))]);

const app = express();
// The host's router sits in front of the app: trust its X-Forwarded-For (one hop), so req.ip is the
// visitor's own address. Without it every request has the router's address and per-visitor limits
// (sign-in, password reset, sign-up check) would count all customers as one.
app.set('trust proxy', 1);
app.get('/', (req, res) => res.json({ service: 'Exios API', environment: isQa ? 'qa' : 'production', databaseConnected: mongoose.connection.readyState === 1 }));
app.get('/health', (req, res) => res.status(mongoose.connection.readyState === 1 ? 200 : 503).json({ ok: mongoose.connection.readyState === 1, environment: isQa ? 'qa' : 'production' }));

// Bull queue with Redis client - shared module so controllers (e.g. campaign
// delete, which cancels pending jobs) reference the same queue instance.
const sendMessageQueue = require('./utils/messageQueue');

const connectionUrl = process.env.MONGO_URL_2 || process.env.MONGO_URL || 'mongodb://127.0.0.1:27017/exios-admin?directConnection=true&serverSelectionTimeoutMS=2000&appName=mon'
const isLocalAccountingTrial = process.env.EXIOS_LOCAL_ACCOUNTING_TRIAL === '1'
  // A local trial database, or the local copy of the real data (never a remote one)
  && /^mongodb:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\/(?:exios-september-trial-\d{8}|exios-prod-copy)(?:\?|$)/.test(connectionUrl);
if (isLocalAccountingTrial) process.env.BACKUP_BUCKET = '';
if (isLocalAccountingTrial) app.get('/api/accounting/trial-status', async (req, res) => {
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)) return res.sendStatus(404);
  if (mongoose.connection.readyState !== 1) return res.sendStatus(503);
  try {
    const { settings, count } = await require('./accounting/services/config').getConfig();
    const { addDays } = require('./accounting/services/dates');
    res.json({ database: mongoose.connection.db.databaseName, openingCountDay: count?.day || null,
      operationalStartDate: count?.endOfDay ? addDays(count.day, 1) : count?.day || null, migrationDate: settings?.migrationDate });
  } catch (_) { res.sendStatus(503); }
});
mongoose.connect(connectionUrl, {
  useNewUrlParser: true,
  useUnifiedTopology: true,
  // Compress the traffic with Atlas (built into the driver; Atlas supports it). Measured on a copy
  // of the real data: a full backup read moved 89.6 MB without it, 10.8 MB with it (2026-11-05),
  // when Atlas was slowing large reads down so much that backups could not finish.
  compressors: ['zlib'],
}).catch(error => {
  console.error('MongoDB startup connection failed:', error.code || error.name);
  process.exit(1);
});

// Accounting receives whole files as rows (a bank statement, a migration's cost list), larger than
// the 100kb default; parsed here first, the general parser below leaves those requests alone
app.use('/api/accounting', bodyParser.json({ limit: '10mb' }));
app.use(bodyParser.json());
app.use(bodyParser.urlencoded({ extended: true }));
app.use(morgan('tiny'));
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Origin, X-Requested-With, Content-Type, Accept, Authorization'
  );
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, DELETE');
    
  next();
})
app.use(cors());

//   "whatsapp-web.js": "github:Emad-Khatrush/whatsapp-web.js"
// "whatsapp-web.js": "^1.26.1-alpha.3",

// "--disable-accelerated-2d-canvas",
//       "--disable-background-timer-throttling",
//       "--disable-backgrounding-occluded-windows",
//       "--disable-breakpad",
//       "--disable-cache",
//       "--disable-component-extensions-with-background-pages",
//       "--disable-crash-reporter",
//       "--disable-dev-shm-usage",
//       "--disable-extensions",
//       "--disable-gpu",
//       "--disable-hang-monitor",
//       "--disable-ipc-flooding-protection",
//       "--disable-mojo-local-storage",
//       "--disable-notifications",
//       "--disable-popup-blocking",
//       "--disable-print-preview",
//       "--disable-prompt-on-repost",
//       "--disable-renderer-backgrounding",
//       "--disable-software-rasterizer",
//       "--ignore-certificate-errors",
//       "--log-level=3",
//       "--no-default-browser-check",
//       "--no-first-run",
//       "--no-sandbox",
//       "--no-zygote",
//       "--renderer-process-limit=100",
//       "--enable-gpu-rasterization",
//       "--enable-zero-copy",

const db = mongoose.connection;
db.on("error", console.error.bind(console, "connection error:"));
if (isQa) db.once('open', () => {
  require('./accounting/seed/qaServiceAccounts').ensureQaServiceAccounts()
    .catch((error) => console.error('QA service account setup failed:', error.message));
});

const WHATSAPP_DATA_PATH = './.wwebjs_auth/';
let whatsappStore; // created once DB is connected
let isShuttingDown = false;
let isBackupRestart = false; // Chrome is being closed on purpose for a clean backup
let shownQrThisClient = false; // current client needed a QR scan (= new link)
// 'disconnected' reasons that mean the link is gone for good (not a hiccup)
const WHATSAPP_UNLINKED_REASONS = ['LOGOUT', 'UNPAIRED', 'UNPAIRED_IDLE'];

// Closes Chrome and waits for the process to exit, so it has flushed
// IndexedDB and Local Storage to disk before we copy the profile.
async function closeChromeCleanly(waClient) {
  const chrome = waClient.pupBrowser && waClient.pupBrowser.process();
  await Promise.race([
    waClient.destroy().catch(() => {}),
    new Promise((r) => setTimeout(r, 8000)),
  ]);
  if (chrome && chrome.exitCode === null && chrome.signalCode === null) {
    await new Promise((resolve) => {
      chrome.once('exit', resolve);
      setTimeout(resolve, 8000);
    });
  }
}

// A backup copied while Chrome runs can miss Local Storage (Chrome writes it
// lazily) and catch IndexedDB mid-write, which restores to a QR screen. So
// briefly close Chrome, snapshot the flushed profile locally (~1s), reconnect
// from that snapshot (~20s offline), and upload it to Mongo in the background
// — the upload takes minutes on this database, too long to wait for.
// Once a day at 04:00 Libya time (utils/whatsappStart.js nextSnapshotRefreshMs), every 6 hours before
// 2026-12-14: each hung start in three days came minutes after one of these restarts.
let snapshotRefreshTimer = null;

async function cleanBackupAndReconnect() {
  if (isShuttingDown || !isWhatsAppReady || !client) return;
  console.log('Taking clean WhatsApp session snapshot (reconnecting in a few seconds)...');
  whatsappEvents.record('backup-restart', 'daily clean backup: Chrome closed and reopened');
  logMemory('before snapshot');
  isBackupRestart = true;
  isWhatsAppReady = false;
  const oldClient = client;
  let snapshotOk = false;
  try {
    await closeChromeCleanly(oldClient);
    snapshotOk = await oldClient.authStrategy.snapshotSession();
  } finally {
    isBackupRestart = false;
  }
  initializeWhatsAppClient();

  if (!snapshotOk) return;
  const started = Date.now();
  console.log('Uploading WhatsApp session snapshot to MongoDB in the background...');
  if (await oldClient.authStrategy.uploadSnapshot()) {
    console.log(`WhatsApp session backup saved to MongoDB (upload took ${((Date.now() - started) / 1000).toFixed(0)}s). Restarts will reconnect without a QR.`);
  }
}

// Keeps the MongoDB copy reasonably fresh, so a restart doesn't restore a
// session that is many days old.
function scheduleSnapshotRefresh() {
  clearTimeout(snapshotRefreshTimer);
  snapshotRefreshTimer = setTimeout(async () => {
    await cleanBackupAndReconnect();
    scheduleSnapshotRefresh();
  }, nextSnapshotRefreshMs(Date.now()));
}

// Removes the saved session (local snapshot + MongoDB): the next start shows a new QR
async function deleteWhatsAppSession(why) {
  try {
    clearTimeout(snapshotRefreshTimer);
    if (whatsappStore) await whatsappStore.delete({ session: 'RemoteAuth' });
    console.log(`WhatsApp saved session deleted (${why}) — the next start shows a new QR.`);
    whatsappProblem('session-deleted', why);
  } catch (err) {
    console.error('Failed to delete WhatsApp session:', err);
  }
}

// Closes the current client, whatever state it is in, and starts a new one
async function restartWhatsApp(why, { dropSession = false, restartDelayMs = 3000 } = {}) {
  if (isShuttingDown) return;
  console.log(`Restarting WhatsApp: ${why}`);
  whatsappProblem('restart', why);
  whatsappGeneration += 1; // the old client's events and errors are ignored from here
  clearTimeout(whatsappStartTimer);
  clearInterval(whatsappHealthTimer);
  isWhatsAppReady = false;
  qrCodeData = null;
  setWhatsAppStatus('restarting');
  const old = client;
  client = null;
  if (old) {
    await closeChromeCleanly(old).catch(() => {});
    killChromeTree(old);
  }
  if (dropSession) await deleteWhatsAppSession(why);
  isInitializingWhatsApp = false;
  const myGen = whatsappGeneration;
  // A reset by an admin (or anything newer) during the pause starts its own client: this one is skipped
  setTimeout(() => { if (myGen === whatsappGeneration) initializeWhatsAppClient(); }, restartDelayMs);
}

// The minutes after a QR scan are when the dyno ran out of memory (2026-11-26/27): logged closely,
// so the next scan shows which step grows (loading the chats, the snapshot, the reconnect)
let scanMemoryTimer = null;
function watchMemoryAfterScan(gen) {
  clearInterval(scanMemoryTimer);
  const started = Date.now();
  scanMemoryTimer = setInterval(() => {
    const seconds = Math.round((Date.now() - started) / 1000);
    logMemory(`after scan +${seconds}s`);
    if (seconds >= 300) clearInterval(scanMemoryTimer);
  }, 15000);
  if (scanMemoryTimer.unref) scanMemoryTimer.unref();
}

// A start must reach a QR or 'ready' in time (again after the QR is scanned)
// The time is counted from the end of the saved session's download, never during it (2026-11-27: the
// download took 6 minutes on throttled Atlas, the start was called stuck twice and the good session
// was deleted)
// After a hung start it gets more time and a pause before the restart (utils/whatsappStart.js
// stuckPolicy, 2026-12-14: restarted every 4 minutes from the same saved copy, then WhatsApp unlinked).
function armWhatsAppStartTimer(gen, startedWithSession) {
  clearTimeout(whatsappStartTimer);
  const armedAt = Date.now();
  const { timeoutMs, restartDelayMs } = stuckPolicy(whatsappStuckStarts);
  let toldDownloading = false;
  const check = () => {
    if (gen !== whatsappGeneration || isWhatsAppReady || qrCodeData) return;
    const { due, waitMs } = startTimerCheck({
      armedAt, now: Date.now(), timeoutMs,
      restoring: !!whatsappStore?.restoring, restoredAt: whatsappStore?.restoredAt || 0,
    });
    if (!due) {
      if (whatsappStore?.restoring && !toldDownloading && Date.now() - armedAt >= timeoutMs) {
        toldDownloading = true;
        console.log('WhatsApp start: still downloading the saved session from MongoDB — waiting for it (not counted as stuck).');
      }
      whatsappStartTimer = setTimeout(check, waitMs);
      return;
    }
    whatsappStuckStarts += 1;
    // The saved session is kept (owner 2026-12-11): a slow start (throttled Atlas, a hung Chrome) is no
    // proof it is dead, and dropping it forced a new QR scan. Only WhatsApp saying the device is
    // unlinked drops it; a start that keeps hanging is told to the owner, who can reset it.
    // Where it stopped (Chrome / authenticated / loading N%), so the next hang says why
    restartWhatsApp(
      `stuck: no QR and not ready after ${timeoutMs / 60000} minutes (${whatsappStuckStarts} in a row; last step: ${whatsappStage}); next try in ${Math.round(restartDelayMs / 1000)}s`,
      { restartDelayMs },
    );
  };
  whatsappStartTimer = setTimeout(check, timeoutMs);
}

// While ready, asks WhatsApp every 2 minutes whether it is still connected: unlinked → new QR;
// not connected (or no answer) for ~6 minutes → restart with the same session
function startWhatsAppHealthCheck(gen) {
  clearInterval(whatsappHealthTimer);
  whatsappBadChecks = 0;
  whatsappHealthTimer = setInterval(async () => {
    if (gen !== whatsappGeneration || !isWhatsAppReady || !client || isBackupRestart) return;
    let state = null;
    try { state = await withTimeout(client.getState(), 30000); } catch (_) { state = null; }
    if (gen !== whatsappGeneration || !isWhatsAppReady) return;
    if (state === 'CONNECTED') { whatsappBadChecks = 0; return; }
    if (WHATSAPP_UNLINKED_REASONS.includes(state)) {
      restartWhatsApp(`device unlinked (${state})`, { dropSession: true });
      return;
    }
    whatsappBadChecks += 1;
    console.log(`WhatsApp health check: ${state || 'no answer'} (${whatsappBadChecks}/${WHATSAPP_BAD_CHECKS_LIMIT})`);
    if (whatsappBadChecks >= WHATSAPP_BAD_CHECKS_LIMIT) restartWhatsApp(`not connected for ${whatsappBadChecks * WHATSAPP_HEALTH_EVERY_MS / 60000} minutes (${state || 'no answer'})`);
  }, WHATSAPP_HEALTH_EVERY_MS);
}

// Stops WhatsApp (keeping the saved session) when its Chrome grows past the limit
if (!WHATSAPP_DISABLED && process.platform === 'linux') {
  setInterval(async () => {
    if (whatsappStoppedForMemory || isShuttingDown || !client) return;
    const mb = whatsappChromeMb();
    if (mb <= WHATSAPP_CHROME_MAX_MB) return;
    whatsappStoppedForMemory = true;
    console.error(`WhatsApp stopped: its Chrome uses ${mb} MB, over the ${WHATSAPP_CHROME_MAX_MB} MB limit (WHATSAPP_CHROME_MAX_MB). The API keeps running; WhatsApp needs a bigger dyno or its own server.`);
    logMemory('WhatsApp stopped for memory');
    whatsappGeneration += 1; // its events and errors are ignored from here
    clearTimeout(whatsappStartTimer);
    clearInterval(whatsappHealthTimer);
    clearTimeout(snapshotRefreshTimer);
    isWhatsAppReady = false;
    qrCodeData = null;
    setWhatsAppStatus('stopped-memory');
    const old = client;
    client = null;
    killChromeTree(old);
    killLeftoverWhatsAppChromes();
    isInitializingWhatsApp = false;
    // It used to stay stopped until a restart or an admin's reset (a new QR): it may have stayed down a
    // day (owner 2026-12-11). A new Chrome starts small: retried from the saved session after 10
    // minutes, at most 3 stops an hour; past that it stays stopped and the owner is told.
    whatsappMemoryStops.push(Date.now());
    const { retryInMs } = memoryRetry({ stops: whatsappMemoryStops, now: Date.now() });
    whatsappMemoryStops = whatsappMemoryStops.filter((at) => Date.now() - at < 60 * 60 * 1000);
    whatsappProblem('stopped-memory', `Chrome ${mb} MB > ${WHATSAPP_CHROME_MAX_MB} MB${retryInMs ? '' : ' (3 times in an hour: stays stopped)'}`);
    if (retryInMs) setTimeout(() => {
      if (!whatsappStoppedForMemory || isShuttingDown) return;
      whatsappStoppedForMemory = false;
      console.log('WhatsApp: trying again after the stop for memory (saved session kept).');
      initializeWhatsAppClient();
    }, retryInMs).unref();
  }, 5000).unref();
}

// The owner is told in the client app when WhatsApp cannot send for 15 minutes, reminded every 3
// hours, and told when it is back (owner 2026-12-11: it stayed down for days unnoticed). Checked
// every minute; a short drop that comes back by itself says nothing.
// Both are kept in MongoDB (utils/whatsappWatchState.js): in memory only, each server restart started
// the outage again and sent a new "down" alert, three in an hour on 2026-12-14.
let whatsappDownSince = null;
let whatsappAlertedAt = null;
let whatsappWatchLoaded = false;
if (!WHATSAPP_DISABLED && !isQa && !isLocalAccountingTrial) {
  setInterval(async () => {
    if (isShuttingDown) return;
    if (!whatsappWatchLoaded) {
      if (mongoose.connection.readyState !== 1) return;
      ({ downSince: whatsappDownSince, alertedAt: whatsappAlertedAt } = await whatsappWatchState.load());
      whatsappWatchLoaded = true;
    }
    const now = Date.now();
    const before = `${whatsappDownSince}|${whatsappAlertedAt}`;
    if (isWhatsAppReady) whatsappDownSince = null;
    else if (whatsappDownSince === null) whatsappDownSince = now;
    const kind = alertDecision({ ready: isWhatsAppReady, downSince: whatsappDownSince, now, alertedAt: whatsappAlertedAt });
    if (kind) whatsappAlertedAt = kind === 'up' ? null : now;
    if (`${whatsappDownSince}|${whatsappAlertedAt}` !== before) {
      await whatsappWatchState.save({ downSince: whatsappDownSince, alertedAt: whatsappAlertedAt });
    }
    if (!kind) return;
    const message = alertMessage(kind, { state: whatsappStatus.state, reason: whatsappLastProblem, downSince: whatsappDownSince && new Date(whatsappDownSince) });
    const result = await notifyOwners(message);
    console.log(`WhatsApp alert to the owner (${kind}): ${result.customers} customer(s), ${result.sent || 0} device(s).`);
    whatsappEvents.record('owner-alert', `${kind}: ${result.sent || 0} device(s)`);
  }, 60 * 1000).unref();
}

// Builds a fresh Client and wires up all listeners. Safe to call repeatedly
// (e.g. after a disconnect) — RemoteAuth pulls the saved session back from
// Mongo, so restarts / redeploys on Heroku's ephemeral filesystem don't
// require re-scanning the QR code.
async function initializeWhatsAppClient() {
  if (isLocalAccountingTrial || isQa) return;
  if (isShuttingDown) return;
  if (WHATSAPP_DISABLED) { setWhatsAppStatus('disabled'); return; }
  if (whatsappStoppedForMemory) return;
  if (isInitializingWhatsApp) {
    console.log('WhatsApp client initialization already in progress, skipping.');
    return;
  }
  isInitializingWhatsApp = true;
  isWhatsAppReady = false;
  shownQrThisClient = false;
  const gen = ++whatsappGeneration;
  clearInterval(whatsappHealthTimer);
  setWhatsAppStatus('starting');
  let startedWithSession = false;
  whatsappStage = 'opening Chrome';
  let loadingRecorded = false;
  killLeftoverWhatsAppChromes();

  try {
    if (!whatsappStore) {
      whatsappStore = new WhatsAppMongoStore({ mongoose, dataPath: WHATSAPP_DATA_PATH });
    }
    try { startedWithSession = await whatsappStore.sessionExists({ session: 'RemoteAuth' }); } catch (_) { startedWithSession = false; }
    armWhatsAppStartTimer(gen, startedWithSession);

    client = new Client({
      authStrategy: new SafeRemoteAuth({
        store: whatsappStore,
        dataPath: WHATSAPP_DATA_PATH,
        // Effectively disables the library's periodic backups: they copy the
        // profile while Chrome runs and can overwrite a good backup with a
        // half-written one. Backups happen cleanly after a QR link and on
        // shutdown instead.
        backupSyncIntervalMs: 7 * 24 * 60 * 60 * 1000,
      }),
      // A restarting/overlapping dyno reuses the same session; take it over
      // instead of treating the conflict as a disconnect.
      takeoverOnConflict: true,
      takeoverTimeoutMs: 0,
      // How long to wait for WhatsApp Web to load (the default 30s timed out on Heroku, 2026-11-26)
      authTimeoutMs: 120000,
      puppeteer: {
        executablePath: process.env.NODE_ENV === 'production'
          ? '/app/.chrome-for-testing/chrome-linux64/chrome' // Heroku Linux production path
          : path.join(os.homedir(), '.cache', 'puppeteer', 'chrome', 'win64-148.0.7778.97', 'chrome-win64', 'chrome.exe'), // local Windows path
        defaultViewport: { width: 800, height: 600 },
        // One small Chrome without images (utils/whatsappChrome.js)
        args: chromeArgs({ singleProcess: whatsappSingleProcess }),
      }
    });

    client.on('qr', (qr) => {
      if (gen !== whatsappGeneration) return;
      // Said once per start, never drawn: the QR art (~30 lines every 20 s) filled Heroku's 1,500 log
      // lines in minutes and wiped the reason of the disconnect (owner 2026-12-11). It is scanned
      // from the admin's WhatsApp page.
      if (!shownQrThisClient) {
        const why = startedWithSession ? 'the saved session was not accepted' : 'no saved session';
        console.log(`WhatsApp needs a QR scan (${why}) — scan it from the WhatsApp page of the admin.`);
        logMemory('WhatsApp QR');
        whatsappProblem('qr', why);
      }
      // A saved session that asks for a QR is kept (owner 2026-12-11): one such start is no proof the
      // phone unlinked it (a backup restored half-way does it too), and a new scan replaces it anyway.
      shownQrThisClient = true;
      whatsappStage = 'QR shown';
      setWhatsAppStatus('qr');
      qrCodeData = qr;
    });

    client.on('ready', () => {
      if (gen !== whatsappGeneration) return;
      qrCodeData = null;
      isWhatsAppReady = true;
      isInitializingWhatsApp = false;
      whatsappStuckStarts = 0;
      whatsappFailedStarts = 0;
      whatsappStage = 'ready';
      clearTimeout(whatsappStartTimer);
      setWhatsAppStatus('ready');
      startWhatsAppHealthCheck(gen);
      logMemory('WhatsApp ready');
      whatsappEvents.record('ready', shownQrThisClient ? 'new QR link' : 'restored from the saved session');

      if (shownQrThisClient) {
        console.log('WhatsApp client is ready (new QR link). Clean snapshot in 90s.');
        // 'ready' can fire twice per login; one timer covers both. Waiting
        // lets the post-link history sync settle first.
        clearTimeout(snapshotRefreshTimer);
        snapshotRefreshTimer = setTimeout(async () => {
          await cleanBackupAndReconnect();
          scheduleSnapshotRefresh();
        }, 90000);
      } else {
        console.log('WhatsApp client is ready — restored from saved session, no QR needed.');
        scheduleSnapshotRefresh();
      }
    });

    // Each step of the start is kept in the event log (owner 2026-12-14: Heroku's log had rolled past
    // the hang before anyone looked, and the event log could not say where it stopped)
    client.on('change_state', (state) => {
      console.log('WhatsApp state:', state);
      if (gen !== whatsappGeneration) return;
      whatsappStage = `state ${state}`;
      whatsappEvents.record('state', String(state));
    });

    client.on('loading_screen', (percent, message) => {
      console.log('LOADING SCREEN', percent, message);
      if (gen !== whatsappGeneration) return;
      whatsappStage = `loading ${percent}%`;
      // the first and the last only: it fires many times per start
      if (!loadingRecorded || Number(percent) >= 100) whatsappEvents.record('loading', `${percent}% ${message || ''}`.trim());
      loadingRecorded = true;
    });

    client.on('authenticated', () => {
      if (gen !== whatsappGeneration) return;
      console.log('WhatsApp authenticated');
      whatsappStage = 'authenticated';
      whatsappEvents.record('authenticated', shownQrThisClient ? 'after a QR scan' : 'with the saved session');
      // Scanned: the QR is used up, and loading the chats must also end in 'ready' in time
      qrCodeData = null;
      // After a scan, where the memory goes while WhatsApp Web loads the chats: every 15 s for 5 minutes
      if (shownQrThisClient) watchMemoryAfterScan(gen);
      armWhatsAppStartTimer(gen, startedWithSession);
    });

    client.on('remote_session_saved', () => {
      console.log('Remote session saved');
    });

    client.on('auth_failure', async (msg) => {
      if (gen !== whatsappGeneration) return;
      console.error('AUTHENTICATION FAILURE', msg);
      isWhatsAppReady = false;
      isInitializingWhatsApp = false;
      // Session is unusable — wipe it so the next attempt starts fresh with a new QR
      try {
        if (await whatsappStore.sessionExists({ session: 'RemoteAuth' })) {
          await deleteWhatsAppSession(`authentication failure (${msg})`);
        }
      } catch (err) {
        console.error('Failed to delete broken session:', err);
      }
      setTimeout(initializeWhatsAppClient, 5000);
    });

    client.on('disconnected', async (reason) => {
      if (gen !== whatsappGeneration) return;
      console.log('WhatsApp client disconnected:', reason);
      const disconnectedClient = client;
      if (!isBackupRestart && !isShuttingDown) whatsappProblem('disconnected', String(reason));
      isWhatsAppReady = false;
      isInitializingWhatsApp = false;
      clearInterval(whatsappHealthTimer);
      clearTimeout(whatsappStartTimer);
      if (isShuttingDown || isBackupRestart) return;
      setWhatsAppStatus('restarting');

      try {
        // Wipe the stored session only when WhatsApp itself says this device
        // is no longer linked (logged out here, or removed from the phone's
        // "Linked devices"). Keeping it would restore a dead session on every
        // retry and the QR would never come back. Network drops, conflicts,
        // a hang or a Heroku restart keep the session and just reconnect.
        if (WHATSAPP_UNLINKED_REASONS.includes(reason)) {
          console.log(`WhatsApp device unlinked (${reason}) — deleting saved session from MongoDB.`);
          await deleteWhatsAppSession(`device unlinked (${reason})`);
        }
      } catch (err) {
        console.error('Error while handling disconnect:', err);
      }

      // This client only, and never waiting forever: a destroy() that hung left WhatsApp down until
      // the next server restart (owner 2026-12-11), nothing else would start it again
      try {
        await withTimeout(disconnectedClient.destroy(), 20000);
      } catch (err) {
        // Torn down already, or hung: its Chrome is killed below
      }
      killChromeTree(disconnectedClient);

      setTimeout(initializeWhatsAppClient, 5000);
    });

    await client.initialize();
  } catch (error) {
    // A client closed on purpose (restart, reset) ends its initialize() with an error: nothing to do
    if (gen !== whatsappGeneration) return;
    clearTimeout(whatsappStartTimer);
    console.error('Failed to initialize WhatsApp client:', error);
    // Chrome may be up (the page failed, not the launch): close it, or every retry adds one more
    const failed = client;
    client = null;
    if (failed) {
      await closeChromeCleanly(failed).catch(() => {});
      killChromeTree(failed);
    }
    isInitializingWhatsApp = false;
    if (whatsappSingleProcess && /Failed to launch the browser process/.test(String(error && error.message))) {
      whatsappSingleProcess = false;
      console.log('Chrome failed to start in --single-process mode; retrying WhatsApp in multi-process mode.');
    }
    whatsappFailedStarts += 1;
    whatsappProblem('start-failed', `${String((error && error.message) || error).slice(0, 300)} (last step: ${whatsappStage})`);
    const delay = whatsappRetryDelay();
    console.log(`WhatsApp start failed ${whatsappFailedStarts} time(s) in a row; next try in ${Math.round(delay / 1000)}s.`);
    setTimeout(initializeWhatsAppClient, delay);
  }
}

db.once("open", () => {
  console.log('MongoDB connected');
  // A start of the server (deploy, Heroku's daily restart, or after a crash/memory kill), so the event
  // log shows it (2026-12-14: two restarts in an hour were found only from the dyno's uptime)
  if (!isQa && !isLocalAccountingTrial) whatsappEvents.record('server-start', `dyno ${process.env.DYNO || 'local'}`);
  initAccounting();
  require('./controllers/goals').prepareGoals();
  // When a shipment moves on: to the customer's notifications page, and their phone when Firebase is set
  require('./utils/orderPush').startOrderPush();
  initializeWhatsAppClient();
});

// Heroku sends SIGTERM (then SIGKILL 30s later) on restarts/deploys; nodemon
// sends SIGUSR2; Ctrl+C sends SIGINT. No backup here: uploading the session
// to this MongoDB takes ~3 minutes, far past Heroku's 30s, and a killed upload
// only leaves junk behind. The next boot restores the latest clean snapshot.
async function shutdownWhatsAppClient(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`${signal} received, shutting down...`);
  // A clean stop (deploy, daily restart): a 'server-start' without this or a 'server-crash' before it
  // means the server was killed (memory)
  await Promise.race([whatsappEvents.record('server-stop', signal), new Promise((r) => setTimeout(r, 2000))]);
  clearTimeout(snapshotRefreshTimer);
  if (client) {
    await closeChromeCleanly(client);
  }
  process.exit(0);
}

process.on('SIGTERM', () => shutdownWhatsAppClient('SIGTERM'));
process.on('SIGINT', () => shutdownWhatsAppClient('SIGINT'));
process.on('SIGUSR2', () => shutdownWhatsAppClient('SIGUSR2'));

// render routes
if (isQa) app.use('/api/qa-files', require('./utils/qaFiles').router);
app.use('/api/accounting', accountingRoutes);
// Trip costs, order purchases and office expenses entered from the system's own screens
app.use('/api', accountingSystemRoutes);
app.use('/api', users);
app.use('/api', orders);
app.use('/api', expenses);
app.use('/api', activities);
app.use('/api', offices);
app.use('/api', sendMessages);
app.use('/api', resetToken);
app.use('/api', tasks);
app.use('/api', settings);
app.use('/api', notifications);
app.use('/api', balances);
app.use('/api', inventory);
app.use('/api', require('./routes/tripConsolidations'));
app.use('/api', require('./routes/shipmentImports'));
app.use('/api', wallet);
app.use('/api', marketing);
app.use('/api', popupAds);
app.use('/api', analytics);
// Customer follow-up calls (owner 2026-12-15)
app.use('/api', require('./routes/followups'));
// HR: attendance, requests, deductions, employee cards, login and activity (owner 2026-12-19)
app.use('/api', require('./routes/hr'));
app.use('/api', campaigns);
app.use('/api', companyNotes);
app.use('/api', goals);
app.use('/api', files);
app.use('/api', staffAccess);
app.use('/api', feedback);
app.use('/api', loyalty);
app.use('/api', require('./routes/push'));
app.use('/api', require('./routes/clientNotifications'));

// Whoever scans this QR links their phone as the company's sending number: staff only
app.get('/api/get-qr-code', protect, staffOnly, (req, res) => {
  if (qrCodeData) {
    res.status(200).json({ qrCode: qrCodeData });
  } else {
    res.status(404).json({ message: 'QR code not available yet' });
  }
});

// The link's state: 'ready', 'qr' (waiting for a scan), 'starting' or 'restarting', and since when
app.get('/api/whatsapp/status', protect, staffOnly, async (req, res) => {
  // What happened lately (disconnects, deleted sessions, QR, restarts), kept across restarts
  res.status(200).json({ ...whatsappStatus, ready: isWhatsAppReady, hasQr: !!qrCodeData, events: await whatsappEvents.latest(30) });
});

// Admins: unlink the company number and start over with a new QR (the linked device is removed from
// the phone too). For a link that is stuck, or to link another phone.
app.post('/api/whatsapp/reset', protect, isAdmin, async (req, res) => {
  const current = client;
  const wasReady = isWhatsAppReady;
  whatsappStoppedForMemory = false; // an admin asks to try again
  whatsappGeneration += 1; // the logout's own 'disconnected' must not start a second client
  if (current && wasReady) {
    try { await withTimeout(current.logout(), 20000); } catch (_) { /* closed below anyway */ }
  }
  await restartWhatsApp(`reset by an admin (${req.user?.username || req.user?._id})`, { dropSession: true });
  res.status(200).json({ success: true, message: 'WhatsApp is restarting; a new QR code will be ready in about a minute.' });
});

// Rejects WhatsApp requests up front when the client can't send, so the
// frontend shows an error instead of "sent" for messages that would only sit
// in the queue. 'whatsup-auth-not-found' is the code the admin frontend maps
// to "You need to scan QR"; the other message is shown to the user as-is.
function requireWhatsApp(req, res, next) {
  if (client && isWhatsAppReady) return next();
  return res.status(503).json({ success: false, message: whatsappNotReadyMessage() });
}

function whatsappNotReadyMessage() {
  return whatsappStatus.state === 'stopped-memory'
    ? 'WhatsApp is stopped: it needs more memory than this server has. Ask the admin.'
    : whatsappStatus.state === 'disabled'
      ? 'WhatsApp is turned off on this server.'
      : qrCodeData
        ? 'whatsup-auth-not-found'
        : 'WhatsApp is connecting, please try again in a few minutes.';
}

// The same client for the shipment import's message queue (owner 2026-12-01)
require('./utils/whatsappGateway').register({
  isReady: () => !!client && isWhatsAppReady,
  send: (phone, text) => sendMessage(client, validatePhoneNumber(phone), text),
  notReadyReason: whatsappNotReadyMessage,
});

// Sending from the company's WhatsApp number is for signed-in staff only, never customers or
// anonymous callers. Used with `protect` before it.
function staffOnly(req, res, next) {
  const roles = req.user?.roles || {};
  if (roles.isAdmin || roles.isEmployee || roles.isAccountant) return next();
  return res.status(403).json({ success: false, message: 'authorize-invalid' });
}

app.post('/api/sendWhatsupMessage', protect, staffOnly, requireWhatsApp, async (req, res) => {
  const { phoneNumber, message } = req.body
  try {
    await sendMessage(client, validatePhoneNumber(phoneNumber), message);
    return res.status(200).json({ success: true, message: 'Message sent successfully' });
  } catch (error) {
    return res.status(500).json({ success: false, message: `Failed to send WhatsApp message: ${error.message}` });
  }
});

app.post('/api/sendWhatsupImages', protect, staffOnly, requireWhatsApp, async (req, res) => {
  const { imgUrls, phoneNumber } = req.body
  try {
    for (const imgUrl of imgUrls || []) {
      await sendPhoto(client, validatePhoneNumber(phoneNumber), imgUrl);
    }
    return res.status(200).json({ success: true, message: 'Images sent successfully' });
  } catch (error) {
    return res.status(500).json({ success: false, message: `Failed to send WhatsApp image: ${error.message}` });
  }
});

app.post('/api/inventorySendWhatsupMessages', protect, allow(['inventory', 'warehouse', 'marketing'], staffOnly), requireWhatsApp, async (req, res) => {
  try {
    const { data } = req.body;
    let index = 0;
    for (const user of data) {
      if (user.phoneNumber && `${user.phoneNumber}`.length >= 5) {
        const rtlContent = `\u202B${user.message}`;
        await sendMessageQueue.add('send-message', { index: index + 1, content: rtlContent, phone: user.phoneNumber }, { delay: index * 10000 });
        index++;

        // const target = await client.getContactById(validatePhoneNumber(`${user.phoneNumber}@s.whatsapp.net`));
        // if (target) {
        //   const rtlContent = `\u202B${user.message}`;
        //   await sendMessageQueue.add('send-message', { target, index: index + 1, content: rtlContent }, { delay: index * 10000 });
        //   index++;
        // }
      }
    }
    return res.status(200).json({ success: true, message: 'Messages sent successfully' });
  } catch (error) {
    return res.status(400).json({ success: false, message: error.message });
  }
})

app.post('/api/sendMessagesToClients', protect, allow(['marketing'], isAdmin), requireWhatsApp, async (req, res) => {
  const { imgUrl, content, target, testMode, testBigData, skip, limit } = req.body;

  try {
    // 1. Handle Test Mode (Single Message)
    if (testMode) {
      const generatedContent = replaceWords(content, {
        fullName: `Emad Khatrush`,
        customerId: 'A200',
        phone: '+905535728209',
      });
      const rtlContent = `\u202B${generatedContent}`;
      await sendMessageQueue.add('send-message', { index: 1, imgUrl, content: rtlContent, phone: `5535728209` });
      return res.status(200).json({ success: true, message: 'Test message queued' });

      // const contact = await client.getContactById(validatePhoneNumber(`5535728209`));
      // if (contact) {
      //   const generatedContent = replaceWords(content, {
      //     fullName: `Emad Khatrush`,
      //     customerId: 'A200',
      //     phone: '+905535728209',
      //   });
      //   const rtlContent = `\u202B${generatedContent}`;
      //   await sendMessageQueue.add('send-message', { target: contact, index: 1, imgUrl, content: rtlContent });
      //   return res.status(200).json({ success: true, message: 'Test message queued' });
      // }
    }

    // 2. Fetch Users (every client, the clients without an order, or a list from the customer analyses)
    let users = await usersForCampaign({ target, userIds: req.body.userIds, skip, limit });

    const rtlContent = `\u202B${content}`;

    // 3. Handle Big Data Test (100 users)
    if (testBigData) {
      const usersTest = [];
      for (let i = 0; i < 100; i++) {
        usersTest.push({ phone: `111011111${i}@c.us`, firstName: 'Test', lastName: i });
      }
      // Send to the worker we modified earlier
      await sendMessageQueue.add('send-large-messages', { imgUrl, content: rtlContent, users: usersTest });
      return res.status(200).json({ success: true, message: 'Big data test started' });
    }

    // 4. Persist a campaign record (snapshot of who is being targeted) so the
    // admin can track sent/failed progress and manage or delete it later.
    // Normalize each stored phone (a Number, so any leading 0 is lost) into a
    // WhatsApp ID up front, so the campaign and the worker use the exact
    // number that gets messaged. Users with no usable phone are left out so
    // the campaign total only counts people who will actually get a message.
    users = users
      .filter((user) => user.phone && `${user.phone}`.length >= 5)
      .map((user) => ({
        _id: user._id,
        firstName: user.firstName,
        lastName: user.lastName,
        customerId: user.customerId,
        rawPhone: `${user.phone}`,
        phone: validatePhoneNumber(user.phone),
      }));

    let campaign = null;
    if (users.length > 0) {
      campaign = await Campaign.create({
        content,
        imgUrl: imgUrl || null,
        target,
        totalUsers: users.length,
        createdBy: req.user._id,
        users: users.map((user) => ({
          user: user._id,
          firstName: user.firstName,
          lastName: user.lastName,
          phone: user.phone.split('@')[0],
          customerId: user.customerId,
          status: 'pending',
        })),
      });

      // 5. Hand the list to the worker, which schedules messages 1-2 minutes apart
      await sendMessageQueue.add('send-large-messages', {
        imgUrl,
        content: rtlContent,
        users,
        campaignId: String(campaign._id),
      }, {
        removeOnComplete: true
      });
    }

    return res.status(200).json({
      success: true,
      campaignId: campaign?._id || null,
      message: `Scheduling ${users.length} messages 1-2 minutes apart (~${users.length}-${users.length * 2} minutes, after any batch already queued)...`
    });

  } catch (error) {
    console.error("Route Error:", error);
    return res.status(error.statusCode || 500).json({ success: false, message: error.message });
  }
});

if (!isLocalAccountingTrial && !isQa) sendMessageQueue.process('resume-jobs', 1, async (job) => {
  // Resume the queue
  await sendMessageQueue.resume();
  console.log('Queue resumed.');
})

// Campaign messages go out 1-2 minutes apart, picked randomly per message.
const CLIENT_MESSAGE_MIN_INTERVAL_MS = 60 * 1000;
const CLIENT_MESSAGE_MAX_INTERVAL_MS = 120 * 1000;
const randomClientInterval = () =>
  CLIENT_MESSAGE_MIN_INTERVAL_MS + Math.floor(Math.random() * (CLIENT_MESSAGE_MAX_INTERVAL_MS - CLIENT_MESSAGE_MIN_INTERVAL_MS + 1));

// Next free send slot (1-2 minutes after the last one), worked out from the campaign messages
// actually waiting in the queue (not a stored counter, which kept drifting
// hours ahead when messages were retried or campaigns deleted). Campaigns
// sent back-to-back still line up behind each other instead of overlapping.
async function getNextClientSlot() {
  const delayed = await sendMessageQueue.getDelayed();
  let last = 0;
  for (const queued of delayed) {
    if (queued.name === 'send-message' && queued.data?.campaignId) {
      last = Math.max(last, queued.timestamp + (queued.opts?.delay || 0));
    }
  }
  return Math.max(Date.now(), last ? last + randomClientInterval() : 0);
}

// Schedules every message up front as a delayed job (persisted in Redis), so
// a Heroku restart mid-campaign doesn't lose the remaining messages.
if (!isLocalAccountingTrial && !isQa) sendMessageQueue.process('send-large-messages', 1, async (job) => {
  const { imgUrl, content, users, campaignId } = job.data;

  let nextSlot = await getNextClientSlot();
  const firstSlot = nextSlot;
  let lastSlot = nextSlot;
  let index = 0;

  for (const user of users) {
    if (!user.phone || `${user.phone}`.length < 5) continue;

    const generatedContent = replaceWords(content, {
      fullName: `${user?.firstName} ${user?.lastName}`,
      customerId: user?.customerId,
      phone: user?.rawPhone || user?.phone,
    });

    index++;
    await sendMessageQueue.add('send-message',
      { index, imgUrl, content: `\u202B${generatedContent}`, phone: validatePhoneNumber(user.phone), customerId: user?.customerId, campaign: true, campaignId, userId: user._id ? String(user._id) : undefined },
      { delay: Math.max(0, nextSlot - Date.now()), removeOnComplete: true }
    );
    lastSlot = nextSlot;
    nextSlot += randomClientInterval();
  }

  if (campaignId && index > 0) {
    await Campaign.updateOne(
      { _id: campaignId },
      { $set: { firstMessageAt: new Date(firstSlot), lastMessageAt: new Date(lastSlot) } }
    ).catch((error) => console.error('Failed to save campaign schedule:', error));
  }
  console.log(`Scheduled ${index} client messages, 1-2 minutes apart, from ${new Date(firstSlot).toISOString()} to ${new Date(lastSlot).toISOString()}`);
});

// Delay from now until the next free send slot.
async function claimNextClientSlot() {
  return (await getNextClientSlot()) - Date.now();
}

const MAX_MESSAGE_RETRIES = 3;

// whatsapp-web.js errors that mean the number can never receive a message
// (not registered on WhatsApp). Retrying these only wastes send slots.
const isPermanentSendError = (error) => /No LID for user|not a valid WhatsApp|wid error: invalid wid/i.test(error?.message || '');

// Marks one targeted user's status on their campaign and bumps the counters,
// then flips the campaign to 'completed' once every user has a final status.
// Cancelled/deleted campaigns (userId no longer matched, or campaign gone)
// are silently ignored - the message either already went out or was skipped.
async function updateCampaignProgress(campaignId, userId, status) {
  if (!campaignId || !userId) return;
  try {
    const counterField = status === 'sent' ? 'sentCount' : 'failedCount';
    const campaign = await Campaign.findOneAndUpdate(
      { _id: campaignId, 'users.user': userId },
      {
        $set: { 'users.$.status': status, 'users.$.sentAt': new Date() },
        $inc: { [counterField]: 1 },
      },
      { new: true }
    );
    if (campaign && campaign.sentCount + campaign.failedCount >= campaign.totalUsers && campaign.status === 'sending') {
      campaign.status = 'completed';
      await campaign.save();
    }
  } catch (error) {
    console.error('Failed to update campaign progress:', error);
  }
}

if (!isLocalAccountingTrial && !isQa) sendMessageQueue.process('send-message', 1, async (job) => {
  const { index, imgUrl, content, phone, customerId, campaign, campaignId, userId, retries = 0 } = job.data;

  try {
    // Campaign recipients are saved as a phone contact named by their
    // customerId before messaging them.
    if (campaign && customerId) {
      await saveContact(client, validatePhoneNumber(phone), customerId);
    }
    if (imgUrl) {
      await sendPhoto(client, validatePhoneNumber(phone), imgUrl);
    }
    await sendMessage(client, validatePhoneNumber(phone), content);

    console.log("Message Sent " + index + ' !');
    await sendMessageQueue.clean(0);
    await updateCampaignProgress(campaignId, userId, 'sent');
  } catch (error) {
    // WhatsApp being disconnected isn't the message's fault \u2014 don't count it
    // against the retry limit, just wait for a later slot.
    const notConnected = error?.message === 'whatsup-auth-not-found';
    const nextRetries = notConnected ? retries : retries + 1;

    if (isPermanentSendError(error) || nextRetries > MAX_MESSAGE_RETRIES) {
      console.log(`Giving up on message ${index} to ${phone} after ${retries} retries: ${error?.message}`);
      await updateCampaignProgress(campaignId, userId, 'failed');
      return;
    }

    // Client campaign retries take the next free slot so they never break
    // the 1-2 minute spacing; other messages keep a short fixed backoff.
    const delay = campaign ? await claimNextClientSlot() : 30000;
    console.log(`Error sending message ${index} (${error?.message}), retrying in ${Math.round(delay / 1000)}s`);
    await sendMessageQueue.add('send-message',
      { ...job.data, retries: nextRetries },
      { delay, removeOnComplete: true }
    );
  }
});

app.use(async (req, res) => {
  if (req.query.deleteMessages === 'all') {
    // 1. Forcefully wipe all jobs (active, waiting, delayed, failed) from Redis
    await sendMessageQueue.obliterate({ force: true });
    await sendMessageQueue.clean(0);
    await sendMessageQueue.clean(0, 'active');
    await sendMessageQueue.clean(0, 'failed');
    await sendMessageQueue.clean(0, 'delayed');
    await sendMessageQueue.clean(0, 'paused');
    await sendMessageQueue.clean(0, 'wait');
    const counts = await sendMessageQueue.getJobCounts();
    console.log("Number of jobs in queue:", counts.waiting + counts.active);
  }

  // const newClients = await Users.aggregate([
  //   {
  //     $match: {
  //       'roles.isClient': true
  //     }
  //   },
  //   {
  //     $lookup: {
  //       from: 'orders',
  //       localField: '_id',
  //       foreignField: 'user',
  //       as: 'orders'
  //     }
  //   },
  //   // {
  //   //   $match: {
  //   //     orders: { $size: 0 }
  //   //   }
  //   // },
  //   {
  //     $sort: {
  //       createdAt: -1
  //     }
  //   }
  // ])

  // let orders = await Orders.aggregate([
  //   {
  //     $match: {
  //       paymentList: {
  //         $elemMatch: {
  //           $or: [
  //             {
  //               'deliveredPackages.weight.total': { $gte: 40 },
  //               'deliveredPackages.weight.measureUnit': 'KG'
  //             },
  //             {
  //               'deliveredPackages.weight.total': { $gte: 3 },
  //               'deliveredPackages.weight.measureUnit': 'CBM'
  //             }
  //           ]
  //         }
  //       }
  //     }
  //   },
  //   {
  //     $sort: { createdAt: -1 } // Optional: get most recent order per user
  //   },
  //   {
  //     $group: {
  //       _id: '$user', // group by user
  //       order: { $first: '$$ROOT' } // take the first order per user
  //     }
  //   },
  //   {
  //     $replaceRoot: { newRoot: '$order' } // flatten structure
  //   }
  // ]);

  // orders = await Orders.populate(orders, [{ path: "user" }]);
  // const users = orders.map(order => order.user);
  
  // generatePDF(users, 'Valued Customers').catch((error) => {
  //   console.error(error);
  // });

  res.status(404).send("Page Not Found 140");
});


/**
 * Sends a text message via the whatsapp-web.js client.
 * @param {Client} waClient
 * @param {string} jid - Target WhatsApp ID (phone_number@c.us)
 * @param {string} text - The message body
 */
// Asks WhatsApp for the number's real ID before sending, so numbers whose WhatsApp ID differs
// from how they are written (some countries) still arrive, and numbers that are not on WhatsApp
// fail right away with an error isPermanentSendError recognises (no wasted retries).
// Cached, since a campaign message resolves the same number for the photo and the text.
const resolvedJids = new Map();
const RESOLVED_JIDS_MAX = 5000;

async function resolveJid(waClient, jid) {
    if (resolvedJids.has(jid)) return resolvedJids.get(jid);
    let numberId;
    try {
        numberId = await waClient.getNumberId(jid.split('@')[0]);
    } catch (error) {
        // The lookup itself failed (not the number): send to the ID as written, as before
        console.error(`Could not look up ${jid} on WhatsApp, sending as is:`, error.message);
        return jid;
    }
    if (!numberId) {
        throw new Error(`${jid} is not a valid WhatsApp number`);
    }
    const resolved = numberId._serialized || jid;
    if (resolvedJids.size >= RESOLVED_JIDS_MAX) resolvedJids.clear();
    resolvedJids.set(jid, resolved);
    return resolved;
}

async function sendMessage(waClient, jid, text) {
    if (!waClient || !isWhatsAppReady) {
        throw new Error('whatsup-auth-not-found');
    }
    try {
        jid = await resolveJid(waClient, jid);
        await waClient.sendMessage(jid, text);
        console.log(`Message successfully sent to ${jid}`);
    } catch (error) {
        console.error('Failed to send message:', error);
        throw error;
    }
}

/**
 * Saves the number as a contact on the linked phone (synced to its address
 * book) under the given name. Skipped when it's already saved under any name,
 * so existing names are kept. After saving, it re-reads the contact until
 * WhatsApp confirms it is saved, retrying the save a few times. If it still
 * can't be confirmed, that's logged and ignored so the message still goes out.
 * @param {Client} waClient
 * @param {string} jid - Target WhatsApp ID (phone_number@c.us)
 * @param {string} name - Contact name (the customerId)
 */
const CONTACT_SAVE_ATTEMPTS = 3;
const CONTACT_CONFIRM_CHECKS = 5;
const CONTACT_CONFIRM_INTERVAL_MS = 2000;

async function isSavedContact(waClient, jid) {
    const contact = await waClient.getContactById(jid).catch(() => null);
    return contact?.isMyContact && contact.name ? contact : null;
}

async function saveContact(waClient, jid, name) {
    if (!waClient || !isWhatsAppReady) {
        throw new Error('whatsup-auth-not-found');
    }
    const existing = await isSavedContact(waClient, jid);
    if (existing) {
        console.log(`Contact already saved for ${jid} as "${existing.name}", skipping`);
        return true;
    }

    for (let attempt = 1; attempt <= CONTACT_SAVE_ATTEMPTS; attempt++) {
        try {
            await waClient.saveOrEditAddressbookContact(jid.split('@')[0], `${name}`, '', true);
        } catch (error) {
            console.error(`Save contact ${name} for ${jid} failed (attempt ${attempt}):`, error.message);
            continue;
        }
        for (let check = 0; check < CONTACT_CONFIRM_CHECKS; check++) {
            await new Promise((resolve) => setTimeout(resolve, CONTACT_CONFIRM_INTERVAL_MS));
            const saved = await isSavedContact(waClient, jid);
            if (saved) {
                console.log(`Contact ${name} saved and confirmed for ${jid} as "${saved.name}"`);
                return true;
            }
        }
        console.error(`Contact ${name} for ${jid} not confirmed after save (attempt ${attempt})`);
    }

    console.error(`Could not confirm contact ${name} for ${jid}, sending message anyway`);
    return false;
}

// Identify the real image type from the file's first bytes, since URL
// extensions and Content-Type headers are often missing or wrong.
function detectImageMime(buf) {
    if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
    if (buf.length >= 8 && buf.toString('hex', 0, 8) === '89504e470d0a1a0a') return 'image/png';
    if (buf.length >= 6 && buf.toString('ascii', 0, 4) === 'GIF8') return 'image/gif';
    if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
    return null;
}

// Downloads the image ourselves instead of MessageMedia.fromUrl, which sends
// whatever the URL returns (error pages, empty bodies, unknown formats).
async function downloadImage(imgUrl) {
    const res = await fetch(imgUrl);
    if (!res.ok) {
        throw new Error(`Image download failed: HTTP ${res.status} for ${imgUrl}`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    const mimetype = detectImageMime(buf);
    if (!mimetype) {
        throw new Error(`URL is not a JPEG/PNG/GIF/WEBP image (Content-Type: ${res.headers.get('content-type')}, ${buf.length} bytes): ${imgUrl}`);
    }
    return new MessageMedia(mimetype, buf.toString('base64'), `image.${mimetype.split('/')[1]}`, buf.length);
}

// whatsapp-web.js 1.34.7 bug (wwebjs/whatsapp-web.js#201921): the MediaData
// model carries a private __x_id that, when spread into the outgoing message,
// overwrites the message's own id, so every media send fails with "Data passed
// to getter must include an id property". Strip it in the page, the same fix as
// upstream PR #201923. Re-applied per send because the page can be re-injected.
// Remove once a whatsapp-web.js release includes that PR.
async function patchMediaIdCollision(waClient) {
    await waClient.pupPage.evaluate(() => {
        const wwebjs = window.WWebJS;
        if (!wwebjs || wwebjs.processMediaData.__xIdPatched) return;
        const original = wwebjs.processMediaData;
        const patched = async (...args) => {
            const mediaData = await original(...args);
            if (mediaData && Object.prototype.hasOwnProperty.call(mediaData, '__x_id')) {
                delete mediaData.__x_id;
            }
            return mediaData;
        };
        patched.__xIdPatched = true;
        wwebjs.processMediaData = patched;
    });
}

async function sendPhoto(waClient, jid, imgUrl) {
    if (!waClient || !isWhatsAppReady) {
        throw new Error('whatsup-auth-not-found');
    }
    let media;
    try {
        jid = await resolveJid(waClient, jid);
        media = await downloadImage(imgUrl);
        await patchMediaIdCollision(waClient);
        await waClient.sendMessage(jid, media);
        console.log(`Photo successfully sent to ${jid}`);
    } catch (error) {
        const info = media ? `${media.mimetype}, ${media.filesize} bytes` : 'not downloaded';
        console.error(`Failed to send photo to ${jid} (${info}, url: ${imgUrl}):`, error.message);
        throw error;
    }
}

// Error Handler
app.use(errorHandler);

const server = app.listen(process.env.PORT || 8000, () => {
  console.log(`Server working on http://localhost:${process.env.PORT || 8000}/`);
})
server.timeout = 600000;
