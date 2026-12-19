// HR (owner 2026-12-19). /hr/me…: every staff member, their own attendance, requests and card.
// hr_view: every card, attendance, logins and activity (read only). hr_manage: decisions, fixes,
// plans, holidays and settings.
const express = require('express');
const multer = require('multer');
const ErrorHandler = require('../utils/errorHandler');
const { protect } = require('../middleware/check-auth');
const { allow, hasFullAccess } = require('../middleware/permissions');
const service = require('../hr/service');
const views = require('../hr/views');
const { Holiday } = require('../hr/models');
const { logLogout } = require('../hr/logs');

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024 } });
const viewer = allow(['hr_view', 'hr_manage']);
const manager = allow(['hr_manage']);
// The HR settings (rules, office hours and places, holidays): the owner and admins only (owner 2026-12-19)
const ownerOnly = async (req, res, next) => {
  try {
    if (await hasFullAccess(req.user)) return next();
    return next(new ErrorHandler(403, 'الإعدادات للمالك والأدمن فقط'));
  } catch (error) { return next(error); }
};
const isStaff = (u) => !!(u?.roles?.isAdmin || u?.roles?.isEmployee || u?.roles?.isAccountant);
const staffOnly = (req, res, next) => (isStaff(req.user) ? next() : next(new ErrorHandler(403, 'permission-denied')));
const handle = (fn) => async (req, res, next) => {
  try {
    res.status(200).json(await fn(req));
  } catch (error) {
    next(error.statusCode ? error : new ErrorHandler(500, error.message));
  }
};

// ---- Own ------------------------------------------------------------------------------------------
router.get('/hr/me', protect, staffOnly, handle((req) => views.me(req.user, { month: req.query.month })));
router.post('/hr/me/punch', protect, staffOnly, handle((req) => service.punch(req.user, req.body)));
router.post('/hr/me/requests', protect, staffOnly, upload.single('file'), handle(async (req) => {
  let attachment;
  if (req.file) {
    if (!/^image\/|application\/pdf/.test(req.file.mimetype)) throw new ErrorHandler(400, 'أرفق صورة أو ملف PDF');
    const { uploadToGoogleCloud } = require('../utils/googleClould');
    attachment = (await uploadToGoogleCloud(req.file, 'exios-hr')).publicUrl;
  }
  return service.createRequest(req.user, req.body, { attachment });
}));
router.post('/hr/me/requests/:id/cancel', protect, staffOnly, handle((req) => service.cancelOwnRequest(req.user, req.params.id)));
router.post('/hr/logout', protect, handle(async (req) => { await logLogout(req); return { ok: true }; }));

// ---- The HR admin ---------------------------------------------------------------------------------
router.get('/hr/today', protect, viewer, handle((req) => {
  if (req.query.day && !service.isDay(req.query.day)) throw new ErrorHandler(400, 'اليوم غير صالح');
  return views.today({ day: req.query.day });
}));
router.get('/hr/review', protect, viewer, handle(() => views.review()));
// The number beside «HR» in the menu: requests and suggested deductions not decided yet
router.get('/hr/review/count', protect, viewer, handle(() => views.reviewCount()));
router.get('/hr/people', protect, viewer, handle((req) => views.people({ month: req.query.month })));
router.get('/hr/people/:id', protect, viewer, handle(async (req) => {
  const card = await views.card(req.params.id, { month: req.query.month });
  if (!card) throw new ErrorHandler(404, 'الموظف غير موجود');
  return { ...card, plans: await service.plansOf(req.params.id) };
}));
// The salary rates behind an amount for one person and day (the manual deduction / overtime form)
router.get('/hr/people/:id/rates', protect, viewer, handle(async (req) => {
  if (!service.isDay(req.query.day)) throw new ErrorHandler(400, 'اختر اليوم');
  return service.explain(req.params.id, req.query.day);
}));
router.get('/hr/attendance', protect, viewer, handle((req) => views.attendanceLog(req.query)));
router.get('/hr/logins', protect, viewer, handle((req) => views.logins(req.query)));
router.get('/hr/activity', protect, viewer, handle((req) => views.activity(req.query)));
router.get('/hr/settings', protect, ownerOnly, handle(async () => ({ settings: await service.getSettings(), holidays: await Holiday.find({}).sort({ day: 1 }).lean() })));

router.put('/hr/settings', protect, ownerOnly, handle((req) => service.putSettings(req.body, req.user)));
router.post('/hr/holidays', protect, ownerOnly, handle(async (req) => {
  if (!service.isDay(req.body.day)) throw new ErrorHandler(400, 'اختر يوم العطلة');
  return Holiday.findOneAndUpdate({ day: req.body.day }, { $set: { name: String(req.body.name || '').trim().slice(0, 80) } }, { upsert: true, new: true });
}));
router.delete('/hr/holidays/:id', protect, ownerOnly, handle(async (req) => { await Holiday.deleteOne({ _id: req.params.id }); return { ok: true }; }));
router.post('/hr/people/:id/plans', protect, manager, handle((req) => service.savePlan(req.params.id, req.body, req.user)));
router.delete('/hr/people/:id/plans/:planId', protect, manager, handle((req) => service.deletePlan(req.params.id, req.params.planId)));
router.put('/hr/people/:id/days/:day', protect, manager, handle((req) => service.fixDay(req.params.id, req.params.day, req.body, req)));
router.post('/hr/people/:id/manual', protect, manager, handle((req) => service.addManual(req.params.id, req.body, req)));
router.post('/hr/requests/:id/decide', protect, manager, handle((req) => service.decideRequest(req.params.id, req.body, req)));
router.post('/hr/suggestions/:id/decide', protect, manager, handle((req) => service.decideSuggestion(req.params.id, req.body, req)));
router.post('/hr/run/:day', protect, manager, handle((req) => require('../hr/nightly').runFor(req.params.day)));

module.exports = router;
