const mongoose = require('mongoose');
const Schema = mongoose.Schema;

// One upload of the China warehouse Excel (إدخال الشحنات الذكي, owner 2026-12-01). Kept from the
// first upload to the last WhatsApp message: the draft under review, the orders created from it,
// and the day's record of what was done for each order. Nothing is created before full review.
const imageSchema = new Schema({
  path: String, filename: String, folder: String, bytes: String, fileType: String, thumb: String, preview: String,
}, { _id: false });

const rowSchema = new Schema({
  line: Number,
  date: String, // YYYY-MM-DD, the row's date column (arrival at the warehouse)
  rawCode: String,
  rawTracking: String,
  boxes: Number,
  weight: Number,
  cbm: Number,
  rawMethod: String,
  remark2: String,
  method: { type: String, enum: ['air', 'sea', 'unknown'], default: 'unknown' },
  blocked: { type: Boolean, default: false },
  blockReason: { type: String, default: '' },
  blockEdited: { type: Boolean, default: false },
  code: { type: Schema.Types.Mixed, default: {} }, // rules.parseCode
  customer: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  customerDecision: { type: String, enum: ['auto', 'suggested', 'manual', 'unknown'], default: 'unknown' },
  // Staff chose this customer (or «leave unknown») themselves: re-resolving keeps it
  customerLocked: { type: Boolean, default: false },
  suggestions: { type: [{ _id: false, customerId: String, name: String, city: String }], default: [] },
  tracking: { type: String, default: '' },
  trackingEdited: { type: Boolean, default: false },
  match: { type: String, enum: ['new', 'duplicate', 'waiting-same', 'waiting-other', 'in-file-duplicate'], default: 'new' },
  matchOrder: { type: Schema.Types.Mixed, default: null },
  ignored: { type: Boolean, default: false }, // what applies: staff's choice or an automatic duplicate
  manualIgnored: { type: Boolean, default: false },
  forceDuplicate: { type: Boolean, default: false },
  images: { type: [imageSchema], default: [] },
  noImagesOk: { type: Boolean, default: false },
});

const groupSchema = new Schema({
  key: String,
  // The customer, day and method it belongs to; separated: one of the orders this was split into
  // (owner 2026-12-02: one order per package for a customer who wants them apart)
  baseKey: String,
  separated: { type: Boolean, default: false },
  customer: { type: Schema.Types.ObjectId, ref: 'User' },
  customerId: String,
  date: String,
  method: String,
  city: String,
  cityDefaulted: { type: Boolean, default: false },
  cityManual: { type: Boolean, default: false },
  office: String,
  priceCategory: { type: String, default: '' },
  price: { type: Number, default: 0 },
  rowIds: [Schema.Types.ObjectId],
  // Photos for the admin only (owner 2026-12-01): the order's «Admin images», never the customer's
  adminImages: { type: [imageSchema], default: [] },
  // A fingerprint of what was reviewed: any change to the group's rows or fields resets reviewed
  reviewedHash: { type: String, default: '' },
  reviewed: { type: Boolean, default: false },
  orderObjectId: { type: Schema.Types.ObjectId, ref: 'Order', default: null },
  orderId: { type: String, default: '' },
  steps: { created: { type: Boolean, default: false }, imagesLinked: { type: Boolean, default: false }, activity: { type: Boolean, default: false } },
  error: { type: String, default: '' },
}, { _id: false });

const messageSchema = new Schema({
  customer: { type: Schema.Types.ObjectId, ref: 'User' },
  customerId: String,
  name: String,
  phone: String,
  orderIds: [String],
  text: String,
  status: { type: String, enum: ['pending', 'sent', 'failed', 'skipped'], default: 'pending' },
  sentAt: Date,
  error: { type: String, default: '' },
});

const shipmentImportSchema = new Schema({
  createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  fileName: String,
  status: { type: String, enum: ['draft', 'creating', 'created', 'sending', 'done'], default: 'draft' },
  settings: {
    country: { type: String, default: 'الصين' },
    // Each order is dated with its Excel row (owner 2026-12-01): no batch-wide date
    activityText: String,
  },
  rows: { type: [rowSchema], default: [] },
  groups: { type: [groupSchema], default: [] },
  // The orders (base keys) staff split into one order per package
  splitKeys: { type: [String], default: [] },
  messages: { type: [messageSchema], default: [] },
  job: {
    kind: { type: String, default: null },
    running: { type: Boolean, default: false },
    paused: { type: String, default: null },
    startedAt: Date,
    // Moved on by the running job; a job silent for minutes was cut off (restart, deploy)
    heartbeatAt: Date,
  },
}, { timestamps: true });

shipmentImportSchema.index({ createdAt: -1 });

module.exports = mongoose.model('ShipmentImport', shipmentImportSchema);
