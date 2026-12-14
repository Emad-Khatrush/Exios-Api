// Since when WhatsApp is down and when the owner was last told, kept in MongoDB (owner 2026-12-14):
// held in memory only, every server restart started the outage again and the owner got a new
// "down" alert each time, three in an hour. Never throws.
const mongoose = require('mongoose');

const collection = () => mongoose.connection.collection('whatsappwatch');
const EMPTY = { downSince: null, alertedAt: null };

async function load() {
  try {
    const doc = await collection().findOne({ _id: 'alert' });
    return doc ? { downSince: doc.downSince ?? null, alertedAt: doc.alertedAt ?? null } : { ...EMPTY };
  } catch (_) {
    return { ...EMPTY };
  }
}

async function save({ downSince, alertedAt }) {
  try {
    await collection().updateOne({ _id: 'alert' }, { $set: { downSince: downSince ?? null, alertedAt: alertedAt ?? null } }, { upsert: true });
  } catch (error) {
    console.error('[whatsapp watch] state not saved:', error.message);
  }
}

module.exports = { load, save };
