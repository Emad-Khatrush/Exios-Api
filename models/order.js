const mongoose = require('mongoose');
const Schema = mongoose.Schema;

const orderSchema = new Schema({
  accountingMutationVersion: { type: Number, default: 0 },
  user: { type: Schema.Types.ObjectId, ref: 'User' },
  madeBy: { type: Schema.Types.ObjectId, ref: 'User' },
  orderId: {
    type: String,
    required: true,
    unique: true,
  },
  customerInfo: {
    fullName: {
      type: String,
      required: true,
    },
    phone: String,
    email: String
  },
  receivedUSD: {
    type: Number,
    default: 0
  },
  receivedLYD: {
    type: Number,
    default: 0
  },
  receivedShipmentLYD: { 
    type: Number,
    default: 0
  },
  receivedShipmentUSD: {
    type: Number,
    default: 0
  },
  paymentExistNote: String,
  placedAt: {
    type: String,
    required: true,
  },
  totalInvoice: {
    type: Number,
    default: 0
  },
  invoiceConfirmed: {
    type: Boolean,
    default: false
  },
  requestedEditDetails: {
    type: {
      amount: Number,
      createdAt: Date,
      items: [{
        description: String,
        unitPrice: Number,
        quantity: Number
      }]
    },
    default: null
  },
  editedAmounts: {
    type: [{
      oldAmount: Number,
      newAmount: Number,
      createdAt: {
        type: Date,
      },
      status: {
        type: String,
        enum: ['accepted', 'waiting', 'rejected', 'deleted'],
      },
      note: String,
      items: [{
        description: {
          type: String,
        },
        unitPrice: {
          type: Number,
        },
        quantity: {
          type: Number,
        }, 
      }],
    }],
    default: [],
  },
  shipment: {
    fromWhere: {
      type: String,
      required: true,
    },
    toWhere: {
      type: String,
      required: true,
    },
    method: {
      type: String,
      required: function () { return this.isShipment; },
      enum: ['air', 'sea', 'unknown']
    },
    estimatedDelivery: Date,
    exiosShipmentPrice: Number,
    originShipmentPrice: Number,
    weight: Number,
    packageCount: Number,
    note: String,
  },
  productName: {
    type: String,
    default: '',
  },
  quantity: {
    type: String,
    default: 0,
  },
  isShipment: {
    type: Boolean,
    default: false
  },
  // A purchase invoice that is an Alipay transfer for the customer (yuan sent to their supplier):
  // its sale and cost are remittance revenue and cost in accounting (spec 19.5)
  isRemittance: {
    type: Boolean,
    default: false,
  },
  // Transactional write guard for concurrent supplier refunds capped by what the customer paid.
  customerRefundVersion: {
    type: Number,
    default: 0,
  },
  isPayment: {
    type: Boolean,
    default: false
  },
  unsureOrder: {
    type: Boolean,
    default: false
  },
  hasRemainingPayment: {
    type: Boolean,
    default: false
  },
  hasProblem: {
    type: Boolean,
    default: false
  },
  shippingBlocked: { type: Boolean, default: false },
  shippingBlockReason: { type: String, maxlength: 500, default: '' },
  shippingBlockedAt: Date,
  shippingBlockedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  orderStatus: {
    type: Number,
    default: 0
  },
  // Separate from edited notes and payments: they must not restart the stage's age.
  orderStatusChangedAt: Date,
  // The last orderStatus the customer got a phone notification for (utils/orderPush.js)
  pushedStatus: Number,
  // The highest stage ever announced for it (utils/orderPush.js): each stage is announced once
  pushedRank: Number,
  // When the customer was reminded to rate it (rating rewards, spec 2026-11-19): once per order
  ratingRemindedAt: Date,
  isFinished: {
    type: Boolean,
    default: false
  },
  activity: [{
    country: String,
    description: String,
    createdAt: {
      type: Date,
      default: Date.now
    }
  }],
  netIncome: [{
    nameOfIncome: {
      enum: ['shipment', 'payment'],
      type: String
    },
    total: {
      type: Number,
      default: 0
    },
  }],
  orderNote: String,
  // A personal note the customer sets for themselves on their own order (not to be
  // confused with `orderNote`, which is set by admins/employees). Lets a customer
  // jot down why they placed the order, e.g. "gift for mom", so it's easy for them
  // to recognize at a glance, together with a color they picked to tell it apart
  // from their other orders. Set by the customer from the client app only.
  customization: {
    note: {
      type: String,
      default: '',
      maxlength: 600,
    },
    theme: {
      type: String,
      default: '',
    },
  },
  isCanceled: {
    type: Boolean,
    default: false,
  },
  // Loyalty points (spec 2026-11-16): staff can mark an order "no points" with a reason
  loyalty: {
    noPoints: Boolean,
    reason: String,
    by: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    at: Date,
  },
  // Cancelled (or "no points") order checked once for the customer's level (owner, 2026-11-21:
  // the order that brought the level drops it back; loyalty/levels.js dropAfterCancel)
  loyaltyLevelCheckedAt: Date,
  // Deleted by an admin because it was created by mistake (spec 19.10): hidden from the whole
  // system; accounting still shows it (its claims reversed) with a "deleted" badge
  isDeleted: { type: Boolean, default: false },
  deletedAt: Date,
  deletedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  cancelation: {
    date: {
      type: Date,
      default: Date.now
    },
    reason: {
      type: String
    }
  },
  images: [{
    filename: String,
    path: String,
    category: {
      type: String,
      enum: ['invoice', 'receipts']
    },
    fileType: String,
    // Light WebP copies for the customer app (utils/imageVariants); absent on older or non-image files
    thumb: String,
    preview: String
  }],
  debt: {
    currency: String,
    total: Number,
  },
  credit: {
    currency: String,
    total: Number,
  },
  paymentList: [{
    creditDeliveryInvoiceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Invoice' },
    shippingRecognitionFrom: Date,
    // Set only by the audited free-shipping review, never by ordinary package edits.
    freeShippingOffer: {
      enabled: Boolean,
      reason: String,
      previousUnitPrice: Number,
      appliedAt: Date,
      effectiveFrom: Date,
      appliedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
      cancelledAt: Date,
      cancelledBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
      cancellationReason: String,
    },
    link: {
      type: String,
      default: ''
    },
    // The air or sea trip that carried this package, and the domestic trip that took it on to
    // another office (accounting reads these; kept in step with the trips' package lists by
    // accounting/services/tripLinks.js). Warehouses never set them.
    tripId: { type: mongoose.Schema.Types.ObjectId, ref: 'Inventory', default: null },
    domesticTripId: { type: mongoose.Schema.Types.ObjectId, ref: 'Inventory', default: null },
    status: {
      arrived: {
        type: Boolean,
        default: false
      },
      arrivedLibya: {
        type: Boolean,
        default: false
      },
      paid: {
        type: Boolean,
        default: false
      },
      received: {
        type: Boolean,
        default: false
      }
    },
    mark: {
      type: String,
      enum: ['found', 'missing', 'unknown'],
      default: 'found'
    },
    missingDescription: String,
    // Each time the package was reported lost (owner 2026-12-14), from the order page or a trip,
    // and when it was found again. Staff only: never sent to the customer. Written only by
    // controllers/packageLost.js; an order edit keeps what is stored (utils/packageMeasures.js)
    lostHistory: {
      type: [{
        _id: false,
        details: String,
        source: { type: String, enum: ['order', 'trip'] },
        tripId: { type: mongoose.Schema.Types.ObjectId, ref: 'Inventory' },
        reportedAt: Date,
        reportedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
        reportedByName: String,
        foundAt: Date,
        foundBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
        foundByName: String,
        foundNote: String,
      }],
      default: undefined,
    },
    settings: {
      visableForClient: {
        type: Boolean,
        default: true
      }
    },
    note: {
      type: String,
      default: ''
    },
    images: [{
      filename: String,
      path: String,
      folder: String,
      bytes: String,
      fileType: String,
      description: String,
      // Light WebP copies for the customer app (utils/imageVariants); absent on older or non-image files
      thumb: String,
      preview: String
    }],
    deliveredPackages: {
      arrivedAt: {
        type: Date,
        default: Date.now
      },
      deliveredInfo: {
        deliveredDate: {
          type: Date,
          defaule: Date.now
        },
        note: String
      },
      locationPlace: String,
      boxesCount: String,
      trackingNumber: {
        type: String,
        default: ''
      },
      // total is the CHARGEABLE weight: what the customer is billed on and the trip's cost is shared
      // by. Charged by volume, it is the volumetric weight and the scale's weight is kept in actual.
      weight: {
        total: {
          type: Number,
          default: 0
        },
        measureUnit: {
          type: String,
          default: ''
        },
        actual: Number
      },
      // Charged by volume (spec v8): CBM typed or worked out from the dimensions (cm); weight.total =
      // CBM x factor, unless an explicit chargeable-weight adjustment is saved.
      volumetric: {
        enabled: { type: Boolean, default: false },
        cbm: Number,
        length: Number,
        width: Number,
        height: Number,
        factor: Number,
        calculatedWeight: Number,
        chargeableWeight: { type: Number, min: 0.01 }
      },
      // Transport to another office, charged on this package beside its shipping (spec v8): added to
      // what the customer owes, revenue 410500 when delivered and paid
      domesticFee: {
        amount: Number,
        currency: { type: String, enum: ['USD', 'LYD'] },
        usd: Number
      },
      // Customs clearance sold with this package (owner's request 2026-10-03), e.g. a full container
      // cleared for 2,500 LYD and charged 3,000 LYD: its own claim, revenue 410900 when delivered and
      // paid. The agent's invoice is a supplier bill line of kind 'customs' on this package
      customsFee: {
        amount: Number,
        currency: { type: String, enum: ['USD', 'LYD'] },
        usd: Number
      },
      // Not collected for too long (spec v8): declared abandoned, then possibly sold
      abandoned: {
        status: { type: String, enum: ['abandoned', 'sold'] },
        declaredAt: Date,
        declaredBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
        sale: {
          day: String,
          amount: Number,
          currency: String,
          accountId: mongoose.Schema.Types.ObjectId,
          usd: Number,
          entryId: mongoose.Schema.Types.ObjectId
        }
      },
      // Lost or partly damaged (owner's request 2026-11-02): the value of its goods given to the
      // customer's wallet. closed: no longer delivered, billed only the shipping already paid (always
      // for a lost package); open, a damaged one is delivered and paid as usual. Written only by
      // accounting/services/packageCompensation.js
      compensation: {
        type: { type: String, enum: ['lost', 'damaged'] },
        closed: Boolean,
        currency: { type: String, enum: ['USD', 'LYD'] },
        rate: Number,
        goods: { amount: Number, usd: Number },
        reason: String,
        note: String,
        // No default: an empty array would give every package an empty compensation
        statementIds: { type: [mongoose.Schema.Types.ObjectId], default: undefined },
        // The order's state before this compensation finished it, put back by an undo
        orderBefore: { isFinished: Boolean, orderStatus: Number },
        declaredAt: Date,
        declaredBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' }
      },
      originPrice: {
        type: Number,
        default: 0
      },
      exiosPrice: {
        type: Number,
        default: 0
      },
      receivedShipmentLYD: {
        type: Number,
        default: 0
      },
      receivedShipmentUSD: {
        type: Number,
        default: 0
      },
      shipmentMethod: {
        type: String,
        enum: ['air', 'sea', 'unknown'],
      },
      containerInfo: {
        billOfLading: {
          type: String,
          default: ''
        }
      },
      receiptNo: String
    }
  }],
  items: [{
    description: {
      type: String,
      default: ''
    },
    unitPrice: {
      type: Number,
      default: 0
    },
    quantity: {
      type: Number,
      default: 1
    }, 
  }],
  purchaseItems: [{
    date: {
      type: Date,
      default: Date.now
    },
    description: {
      type: String,
      default: 'شراء من مواقع'
    },
    unitPrice: {
      type: Number,
      default: 0
    },
    currency: {
      type: String,
      default: '',
    },
  }]
}, { timestamps: true })

orderSchema.index({ 'paymentList.tripId': 1 });
orderSchema.index({ isDeleted: 1 });
orderSchema.index({ createdAt: -1, _id: -1 });
orderSchema.index({ isCanceled: 1, unsureOrder: 1, createdAt: -1 });
orderSchema.index({ 'paymentList.deliveredPackages.trackingNumber': 1 });

orderSchema.pre('save', function trackStageChange() {
  if (this.isNew) this.orderStatusChangedAt = this.createdAt || new Date();
  else if (this.isModified('orderStatus')) this.orderStatusChangedAt = new Date();
});
orderSchema.pre('findOneAndUpdate', async function trackStageChange() {
  const update = this.getUpdate();
  if (!update || Array.isArray(update)) return;
  const status = update.$set?.orderStatus ?? update.orderStatus;
  if (status === undefined) return;
  const fields = update.$set || update;
  const old = await this.model.findOne(this.getFilter()).select('orderStatus orderStatusChangedAt').session(this.getOptions().session || null).lean();
  if (!old) return;
  if (Number(status) !== Number(old.orderStatus)) fields.orderStatusChangedAt = new Date();
  else if (old.orderStatusChangedAt) fields.orderStatusChangedAt = old.orderStatusChangedAt;
  else delete fields.orderStatusChangedAt;
});
orderSchema.pre('updateMany', function trackBulkStageChange() {
  const update = this.getUpdate();
  if (!Array.isArray(update)) return;
  update.forEach(stage => {
    if (stage.$set?.orderStatus === undefined) return;
    stage.$set.orderStatusChangedAt = { $cond: [
      { $ne: ['$orderStatus', stage.$set.orderStatus] }, '$$NOW',
      { $ifNull: ['$orderStatusChangedAt', { $ifNull: [{ $max: '$activity.createdAt' }, '$createdAt'] }] },
    ] };
  });
});

// Deleted orders are left out of every query unless it asks for them with { withDeleted: true }
// or names isDeleted itself
function hideDeleted() {
  if (this.getOptions().withDeleted || 'isDeleted' in this.getFilter()) return;
  this.where({ isDeleted: { $ne: true } });
}
['find', 'findOne', 'countDocuments', 'distinct', 'findOneAndUpdate', 'updateOne', 'updateMany'].forEach((op) => orderSchema.pre(op, hideDeleted));
orderSchema.pre('aggregate', function hideDeletedInPipeline() {
  if (this.options?.withDeleted) return;
  this.pipeline().unshift({ $match: { isDeleted: { $ne: true } } });
});
orderSchema.index({ 'paymentList.domesticTripId': 1 });
orderSchema.index({ shippingBlocked: 1, isFinished: 1, createdAt: -1 }, { partialFilterExpression: { shippingBlocked: true } });
// Date ranges read by the sales goals dashboard (sales by invoice date, packages by arrival date)
orderSchema.index({ createdAt: 1 });
orderSchema.index({ user: 1, createdAt: -1 });
// The push watcher's "what moved in the last hours", once a minute
orderSchema.index({ orderStatusChangedAt: 1 });
orderSchema.index({ 'paymentList.deliveredPackages.arrivedAt': 1 });

module.exports = mongoose.model("Order", orderSchema);
