// Smart shipment import (owner 2026-12-01): the batch's WhatsApp messages, one by one with a pause
// between them so the company number is not flagged. Stops when WhatsApp is unlinked; the next run
// goes on from the first message still pending. A failed message is kept with its reason.
const ShipmentImport = require('../../models/shipmentImport');
const gateway = require('../whatsappGateway');

const DELAY_MS = 4000;
const isUnlinked = (error) => /whatsup-auth-not-found|not (?:linked|connected|ready)|session closed|Protocol error/i.test(String(error?.message || error));
const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

const runSendJob = async (importId, { delayMs = DELAY_MS } = {}) => {
  await ShipmentImport.updateOne({ _id: importId }, { $set: { status: 'sending', job: { kind: 'send', running: true, paused: null, startedAt: new Date(), heartbeatAt: new Date() } } });
  try {
    let first = true;
    for (;;) {
      // Read again each time: staff may skip or edit a message while the queue runs
      const batch = await ShipmentImport.findById(importId).select('messages').lean();
      const next = (batch?.messages || []).find((m) => m.status === 'pending');
      if (!next) break;
      if (!gateway.isReady()) {
        await ShipmentImport.updateOne({ _id: importId }, { $set: { 'job.paused': 'whatsapp' } });
        return;
      }
      if (!first && delayMs) await wait(delayMs);
      first = false;
      await ShipmentImport.updateOne({ _id: importId }, { $set: { 'job.heartbeatAt': new Date() } });
      try {
        await gateway.send(next.phone, next.text);
        await ShipmentImport.updateOne({ _id: importId, 'messages._id': next._id }, { $set: { 'messages.$.status': 'sent', 'messages.$.sentAt': new Date(), 'messages.$.error': '' } });
      } catch (error) {
        // WhatsApp went away while sending: the message stays in the queue and the queue pauses
        if (isUnlinked(error) || !gateway.isReady()) {
          await ShipmentImport.updateOne({ _id: importId }, { $set: { 'job.paused': 'whatsapp' } });
          return;
        }
        await ShipmentImport.updateOne({ _id: importId, 'messages._id': next._id }, { $set: { 'messages.$.status': 'failed', 'messages.$.error': String(error?.message || error).slice(0, 300) } });
      }
    }
    const after = await ShipmentImport.findById(importId).select('messages').lean();
    const open = after.messages.some((m) => m.status === 'pending' || m.status === 'failed');
    await ShipmentImport.updateOne({ _id: importId }, { $set: { status: open ? 'sending' : 'done' } });
  } finally {
    await ShipmentImport.updateOne({ _id: importId }, { $set: { 'job.running': false } });
  }
};

module.exports = { runSendJob, DELAY_MS };
