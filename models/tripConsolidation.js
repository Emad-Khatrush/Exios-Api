const mongoose = require('mongoose');
const Schema = mongoose.Schema;

// Trips shipped by the carrier under one bill of lading (بوليصة مجمّعة, owner's request 2026-11-30).
// The trips are never merged: each keeps its number, packages and history and points here through
// Inventory.consolidationId. The carrier's single invoice is split over them by weight (accounting).
// Locked while a posted supplier bill split over it (SupplierBill.consolidation.consolidationId).
const tripConsolidationSchema = new Schema({
  billOfLading: { type: String, trim: true },
  containerNumber: { type: String, trim: true },
  shippingType: { type: String, enum: ['air', 'sea'], required: true },
  tripIds: { type: [{ type: Schema.Types.ObjectId, ref: 'Inventory' }], required: true },
  arrivalDate: Date,
  note: String,
  createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });

tripConsolidationSchema.index({ tripIds: 1 });

module.exports = mongoose.model('TripConsolidation', tripConsolidationSchema);
