const mongoose = require('mongoose');

// Every notification sent to customers' phones (owner 2026-12-02): what it said, to whom, how many
// phones it reached. Automatic ones (a shipment, points, an offer) and those marketing sends by hand.
// Kept a year, then MongoDB removes it by itself.
const KEEP_DAYS = 365;

const pushLogSchema = new mongoose.Schema({
  title: { type: String, required: true, maxlength: 200 },
  body: { type: String, default: '', maxlength: 1000 },
  url: { type: String, default: '/home', maxlength: 300 },
  tag: { type: String, default: '', maxlength: 100 },
  kind: { type: String, enum: ['auto', 'manual'], default: 'auto' },
  // all: every customer; users: chosen customers (city: those of a city, codes: by their codes)
  audience: {
    type: { type: String, enum: ['all', 'users', 'city', 'codes'], default: 'users' },
    city: String,
    codes: [String],
  },
  customers: { type: Number, default: 0 },
  // The customers it went to, the first few only (owner 2026-12-09: the list shows code and name)
  users: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
  // Phones it was sent to, reached, and found no longer valid (removed)
  devices: { type: Number, default: 0 },
  sent: { type: Number, default: 0 },
  removed: { type: Number, default: 0 },
  // Phone notifications off on this server (QA, or no Firebase key): saved to the app's page only
  pushOff: { type: Boolean, default: false },
  error: { type: String, default: '' },
  sentBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  createdAt: { type: Date, default: Date.now },
});

pushLogSchema.index({ createdAt: -1 });
pushLogSchema.index({ kind: 1, createdAt: -1 });
pushLogSchema.index({ createdAt: 1 }, { expireAfterSeconds: KEEP_DAYS * 24 * 60 * 60 });

module.exports = mongoose.model('PushLog', pushLogSchema);
