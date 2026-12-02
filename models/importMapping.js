const mongoose = require('mongoose');
const Schema = mongoose.Schema;

// What the shipment import learned from staff (owner 2026-12-01):
// - prefix: a partner company's codes («WLZ-…» → N999); the partner's own code goes on the tracking number
// - code: a code the warehouse writes that is not a customer code («ASWAQ» → the customer staff chose)
const importMappingSchema = new Schema({
  kind: { type: String, enum: ['prefix', 'code'], required: true },
  from: { type: String, required: true, trim: true, uppercase: true },
  customerId: { type: String, required: true, trim: true },
  createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });

importMappingSchema.index({ kind: 1, from: 1 }, { unique: true });

module.exports = mongoose.model('ImportMapping', importMappingSchema);
