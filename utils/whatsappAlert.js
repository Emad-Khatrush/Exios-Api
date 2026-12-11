// Tells the owner about WhatsApp through the client app (owner 2026-12-11: "send it to me only, my code
// F762"). The customer codes come from WHATSAPP_ALERT_CUSTOMERS (comma separated), F762 when unset.
// The push is also kept on their notifications page. Never throws.
const User = require('../models/user');

const alertCustomerCodes = (env = process.env) => String(env.WHATSAPP_ALERT_CUSTOMERS || 'F762')
  .split(',').map((code) => code.trim().toUpperCase()).filter(Boolean);

async function notifyOwners(message) {
  try {
    const users = await User.find({ customerId: { $in: alertCustomerCodes() } }).select('_id').lean();
    if (!users.length) {
      console.error('[whatsapp alert] no customer with the codes', alertCustomerCodes().join(', '));
      return { customers: 0, sent: 0 };
    }
    const result = await require('./push').sendToUsers(users.map((u) => u._id), message);
    return { customers: users.length, ...result };
  } catch (error) {
    console.error('[whatsapp alert] failed:', error.message);
    return { customers: 0, sent: 0, error: error.message };
  }
}

module.exports = { notifyOwners, alertCustomerCodes };
