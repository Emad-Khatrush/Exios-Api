// What happened to WhatsApp, kept in MongoDB (owner 2026-12-11): Heroku keeps only the last 1,500 log
// lines, so the reason of a disconnect was gone by the time anyone looked. The newest KEEP events stay;
// the WhatsApp page shows them. Never throws: a log that can't be written never stops WhatsApp.
const mongoose = require('mongoose');

const KEEP = 200;
const collection = () => mongoose.connection.collection('whatsappevents');

async function record(type, detail = '') {
  try {
    await collection().insertOne({ at: new Date(), type: String(type || 'unknown').slice(0, 50), detail: String(detail ?? '').slice(0, 500) });
    const old = await collection().find({}, { projection: { _id: 1 } }).sort({ at: -1, _id: -1 }).skip(KEEP).toArray();
    if (old.length) await collection().deleteMany({ _id: { $in: old.map((e) => e._id) } });
  } catch (error) {
    console.error('[whatsapp events] not saved:', error.message);
  }
}

async function latest(limit = 50) {
  try {
    return await collection().find({}, { projection: { _id: 0 } }).sort({ at: -1, _id: -1 }).limit(Math.min(limit, KEEP)).toArray();
  } catch (_) {
    return [];
  }
}

module.exports = { record, latest, KEEP };
