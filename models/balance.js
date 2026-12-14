const mongoose = require('mongoose');
const { officeValidator } = require('../utils/offices');

const balanceSchema = new mongoose.Schema({
  deliveryInvoiceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Invoice', index: true },
  deliveryPackageId: mongoose.Schema.Types.ObjectId,
  deliveryClaimKeys: [String],
  deliveryCanceledAt: Date,
  order: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Order', // Reference to the 'Order' collection
  },
  owner: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User', // Reference to the 'User' collection
    required: true
  },
  createdBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User', // Reference to the 'User' collection
    required: true
  },
  // Any office of the system (offices are data, spec C4)
  createdOffice: {
    type: String,
    required: true,
    validate: officeValidator(),
  },
  balanceType: {
    type: String,
    required: true,
    enum: ['debt', 'credit']
  },
  amount: {
    type: Number,
    required: true,
  },
  initialAmount: {
    type: Number,
    required: true,
  },
  currency: {
    type: String,
    enum: ['LYD', 'USD'],
    required: true,
  },
  debtType: {
    type: String,
    enum: ['invoice', 'receivedGoods', 'general'],
  },
  // Missing on existing debts: retain their original funding treatment.
  accountingKind: { type: String, enum: ['service_sale'] },
  status: {
    type: String,
    enum: ['open', 'closed', 'waitingApproval', 'overdue', 'lost', 'canceled'],
    required: true,
    default: 'open'
  },
  notes: {
    type: String,
    required: true,
  },
  paymentHistory: [
    {
      createdAt: {
        type: Date,
      },
      rate: {
        type: Number,
      },
      amount: {
        type: Number,
      },
      currency: {
        type: String,
        enum: ['LYD', 'USD'],
      },
      companyBalance: {
        isExist: {
          type: Boolean,
          default: false
        },
        reference: String
      },
      // The customer statement line that took the money from the wallet, so the payment can be
      // cancelled exactly (older payments have none and are matched through their event)
      statementId: { type: mongoose.Schema.Types.ObjectId, ref: 'UserStatement' },
      // Paid with loyalty points (owner 2026-11-24): amount is their dollars (USD), no wallet line;
      // redemptionId is a redeem movement of them, so cancelling the payment gives them back
      paymentType: { type: String, enum: ['wallet', 'points'] },
      points: Number,
      redemptionId: { type: mongoose.Schema.Types.ObjectId, ref: 'LoyaltyPoint' },
      // Points used on the order page that paid this debt down: cancelled there, not here
      fromOrder: Boolean,
      attachments: [{
        filename: String,
        path: String,
        fileType: String,
        description: String
      }],
      notes: String
    }
  ],
  attachments: [{
    filename: String,
    path: String,
    fileType: String,
    description: String
  }],
  debtPriority: String,
  // Where the money of the debt came from (spec 19.8): 'cash' = paid out of a cash box or bank,
  // 'partner' = paid for us by a partner on their current account (e.g. Aswaq), 'order' = a
  // reminder of the order's own claim (no new entry). Old debts have none.
  source: {
    kind: { type: String, enum: ['cash', 'partner', 'order'] },
    accountId: { type: mongoose.Schema.Types.ObjectId, ref: 'AccountingAccount' },
  },
  // Each change of the office that follows the debt (owner 2026-12-14). Only the follow-up moves:
  // the journal entries already posted keep the office they were posted with.
  officeHistory: [{
    _id: false,
    from: String,
    to: String,
    by: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    at: Date,
  }],
  // Set when an admin/accountant closes a debt by hand (e.g. 0.1$ left over).
  // The written-off remainder is moved to a separate 'lost' balance.
  manualClosure: {
    note: String,
    writtenOffAmount: Number,
    closedAt: Date,
    closedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    },
    lostBalance: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Balance',
    },
  },
  // True for debts created on an order after debts started following their order.
  // Only these move to the new customer when the order's customer changes; older debts stay put.
  followsOrder: {
    type: Boolean,
    default: false,
  },
  // On a 'lost' balance created by a manual closure: the debt it was written off from
  sourceBalance: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Balance',
  }
}, { timestamps: true });

module.exports = mongoose.model('Balance', balanceSchema);
