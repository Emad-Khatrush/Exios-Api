const mongoose = require('mongoose');
const { officeValidator } = require('../utils/offices');
const Schema = mongoose.Schema;

const inventorySchema = new Schema({
  accountingMutationVersion: { type: Number, default: 0 },
  creationKey: String,
  tripNumbering: {
    type: new Schema({ ruleId: String, period: String, number: Number, year: String, nameTemplate: String }, { _id: false }),
    default: undefined,
  },
  createdBy: { type: Schema.Types.ObjectId, ref: 'User'},
  orders: [],
  attachments: [{
    filename: String,
    path: String,
    folder: String,
    bytes: String,
    fileType: String,
    description: String,
    originalName: String,
    visibility: { type: String, enum: ['staff', 'management'], default: 'staff' },
    storageKind: { type: String, enum: ['google', 'gridfs', 'legacy'] },
    storageId: Schema.Types.ObjectId,
    legacyStoragePath: String,
    uploadedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  }],
  voyage: {
    type: String,
    required: true
  },
  odoReferenceCode: String,
  shippedCountry: {
    type: String,
    required: true,
    // LY: goods already in Libya (office warehouses and internal shipping between offices)
    enum: ['CN', 'UAE', 'SA', 'TR', 'USA', 'UK', 'LY']
  },
  inventoryPlace: {
    type: String,
    required: true,
    validate: officeValidator(),
  },
  inventoryFinishedDate: {
    type: Date,
  },
  // No longer shown in the admin (replaced by arrivalDate); kept for existing records
  departureDate: {
    type: Date,
  },
  // The day the shipment arrived in Libya
  arrivalDate: {
    type: Date,
  },
  // The carrier's bill of lading / air waybill number (optional, searchable)
  billOfLading: { type: String, trim: true },
  // Sea trips only (cleared for any other type)
  containerNumber: { type: String, trim: true },
  // Set when the trip shipped under one bill of lading with other trips (models/tripConsolidation.js)
  consolidationId: { type: Schema.Types.ObjectId, ref: 'TripConsolidation', default: null },
  voyageAmount: Number,
  costPrice: Number,
  voyageCurrency: {
    type: String,
    enum: ['USD', 'LYD']
  },
  inventoryType: {
    type: String,
    required: true,
    enum: ['inventoryGoods', 'shippingVoyage', 'warehouseInventory'],
    default: 'inventoryGoods'
  },
  shippingType: {
    type: String,
    required: true,
    enum: ['air', 'sea', 'domestic'],
  },
  // Explicit classification; old trips stay unknown rather than guessing from names.
  seaLoadType: { type: String, enum: ['FCL', 'LCL', null], default: null },
  // Sea trips only: lcl = shared container (شحن مشترك), fcl = a full container for one customer
  // (شحن حاوية كاملة لعميل). Sales goals count LCL by CBM and FCL by containers.
  seaType: {
    type: String,
    enum: ['lcl', 'fcl', null],
  },
  isCaclulationDone: {
    type: Boolean,
    default: false
  },
  status: {
    type: String,
    required: true,
    default: 'processing',
    enum: ['processing', 'finished'],
  },
  expenses: [{
    description: String,
    amount: Number,
    currency: {
      type: String,
      enum: ['USD', 'LYD']
    },
    rate: {
      type: Number,
      default: 0
    },
    date: {
      type: Date,
      default: Date.now
    }
  }],
  note: String
},
{
  timestamps: true
})

// Create compound indexes
inventorySchema.index({ creationKey: 1 }, { unique: true, partialFilterExpression: { creationKey: { $type: 'string' } } });
inventorySchema.index({ 'orders.paymentList._id': 1, inventoryType: 1 });
inventorySchema.index(
  { inventoryType: 1, status: 1, shippingType: 1, createdAt: -1 },
  { name: 'compound_inventory_index' }
);

// Create a text index for full-text search
inventorySchema.index(
  {
    voyage: 'text',
    shippingType: 'text',
    inventoryPlace: 'text',
    shippedCountry: 'text',
    'orders.orderId': 'text',
    'orders.paymentList.deliveredPackages.trackingNumber': 'text'
  },
  { name: 'text_search_index' }
);


module.exports = mongoose.model("Inventory", inventorySchema);
