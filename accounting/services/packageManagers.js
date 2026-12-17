// Who may compensate a lost or damaged package and handle abandoned goods on the order page:
// admins and the owner, and the staff the owner ticks «تعويض الطرود والبضاعة المتروكة» for
// (package_compensation, owner 2026-12-17). Staff nobody configured yet do not have it, as before.
async function mayManagePackages(user) {
  const { hasFullAccess, permissionsOf } = require('../../middleware/permissions');
  if (await hasFullAccess(user)) return true;
  return !!permissionsOf(user)?.includes('package_compensation');
}

module.exports = { mayManagePackages };
