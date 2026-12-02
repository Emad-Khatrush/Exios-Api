// The company WhatsApp for code outside app.js (owner 2026-12-01: the shipment import sends its
// messages from the server). app.js registers the live client here once it is defined.
let impl = null;

const register = (gateway) => { impl = gateway; };
const isReady = () => !!impl && !!impl.isReady();
const notReadyReason = () => (impl ? impl.notReadyReason() : 'WhatsApp is not running on this server.');
const send = async (phone, text) => {
  if (!isReady()) throw new Error(notReadyReason());
  return impl.send(phone, text);
};

module.exports = { register, isReady, notReadyReason, send };
