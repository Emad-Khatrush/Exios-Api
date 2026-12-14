// When a WhatsApp start counts as stuck (owner 2026-11-27). A start restored from the saved session
// first downloads it from MongoDB; with Atlas throttled the 33 MB took 6 minutes, the 4-minute timer
// called the start stuck twice and the good session was deleted. The time is therefore counted from
// the end of the download, and never while it is still downloading.
//   armedAt     when the timer was armed (ms)
//   restoring   the session is being downloaded now
//   restoredAt  when the last download ended (ms), if any
// → { due, waitMs }: due when the start has had its full time; otherwise check again after waitMs
const RECHECK_MS = 15000;
// A download still going after this has hung: the start is stuck after all
const MAX_RESTORE_MS = 20 * 60 * 1000;

function startTimerCheck({ armedAt, now, timeoutMs, restoring = false, restoredAt = 0 }) {
  if (restoring) return now - armedAt >= MAX_RESTORE_MS ? { due: true, waitMs: 0 } : { due: false, waitMs: RECHECK_MS };
  const from = Math.max(armedAt, restoredAt || 0);
  const left = from + timeoutMs - now;
  return left <= 0 ? { due: true, waitMs: 0 } : { due: false, waitMs: left };
}

// The clean-backup restart (close Chrome, snapshot, reconnect) runs once a day at 04:00 Libya time
// (02:00 UTC, Libya has no summer time), when nobody sends. Every 6 hours before 2026-12-14: each
// stuck start in three days came minutes after one, and the last ended with WhatsApp unlinking.
const REFRESH_HOUR_UTC = 2;
function nextSnapshotRefreshMs(now) {
  const next = new Date(now);
  next.setUTCHours(REFRESH_HOUR_UTC, 0, 0, 0);
  if (next.getTime() <= now) next.setUTCDate(next.getUTCDate() + 1);
  return next.getTime() - now;
}

// A start that hangs (stuckStarts = hung starts in a row before this one): first the usual 4 minutes and
// an instant restart; then more time to load and a pause before the restart. On 2026-12-14 it was
// restarted every 4 minutes from the same saved copy, and WhatsApp then logged the device out.
const MIN = 60 * 1000;
function stuckPolicy(stuckStarts) {
  if (stuckStarts <= 0) return { timeoutMs: 4 * MIN, restartDelayMs: 3000 };
  if (stuckStarts === 1) return { timeoutMs: 8 * MIN, restartDelayMs: 1 * MIN };
  return { timeoutMs: 15 * MIN, restartDelayMs: 5 * MIN };
}

module.exports = { startTimerCheck, RECHECK_MS, nextSnapshotRefreshMs, stuckPolicy };
