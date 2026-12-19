const jwt = require('jsonwebtoken');
const ErrorHandler = require('../utils/errorHandler');
const User = require('../models/user');
const { errorMessages } = require('../constants/errorTypes');

exports.protect = async (req, res, next) => {
  let token;
  if (req.headers.authorization && req.headers.authorization.startsWith("Bearer")) {
    token = req.headers.authorization.split(' ')[1];
  }
  if (!token) {
    return next(new ErrorHandler(404, 'token-invalid'));
  }

  try {
    const decodedToken = jwt.verify(token, process.env.JWT_SECRET);

    const user = await User.findById(decodedToken.id).select('+passwordChangedAt');

    if (!user) {
      return next(new ErrorHandler(404, errorMessages.USER_NOT_FOUND));
    }

    // A password changed after this token was issued ends the session (on every device): sign in again.
    // iat is in whole seconds: a sign-in in the same second as the change keeps working.
    if (user.passwordChangedAt && Number(decodedToken.iat) < Math.floor(user.passwordChangedAt.getTime() / 1000)) {
      return next(new ErrorHandler(404, 'authorize-invalid'));
    }

    if (user.isCanceled) {
      return next(new ErrorHandler(400, errorMessages.USER_SUBSCRIPTION_CANCLED));
    }

    req.user = user;
    // Staff activity (HR, owner 2026-12-19): the minute is marked in the background, at most once a minute
    require('../hr/logs').markActive(user);
    next();
  } catch (error) {
    console.log(error);
    return next(new ErrorHandler(404, 'authorize-invalid'));
  }
}
exports.isAdmin = async (req, res, next) => {
  if (!req.user) {
    return next(new ErrorHandler(404, errorMessages.USER_NOT_FOUND));
  }
  if (req.user.roles.isAdmin) {
    return next();
  }
  return next(new ErrorHandler(404, 'authorize-invalid'));
}

exports.isAccountant = async (req, res, next) => {
  if (!req.user) {
    return next(new ErrorHandler(404, errorMessages.USER_NOT_FOUND));
  }
  if (req.user.roles?.isAccountant) {
    return next();
  }
  return next(new ErrorHandler(404, 'authorize-invalid'));
}

exports.isClient = async (req, res, next) => {
  if (!req.user) {
    return next(new ErrorHandler(404, errorMessages.USER_NOT_FOUND));
  }
  if (req.user.roles.isClient) {
    return next();
  }
  return next(new ErrorHandler(404, 'authorize-invalid'));
}

exports.isEmployee = async (req, res, next) => {
  if (!req.user) {
    return next(new ErrorHandler(404, errorMessages.USER_NOT_FOUND));
  }
  if (req.user.roles.isEmployee) {
    return next();
  }
  return next(new ErrorHandler(404, 'authorize-invalid'));
}

exports.allowAdminsAndEmployee = async (req, res, next) => {
  if (!req.user) {
    return next(new ErrorHandler(404, errorMessages.USER_NOT_FOUND));
  }

  if (req.user.roles.isEmployee || req.user.roles.isAdmin) {
    return next();
  }
  return next(new ErrorHandler(404, 'authorize-invalid'));
}

// Only these accounts can edit or delete wallet statements
const STATEMENT_MANAGER_IDS = ['69deb74c4b5e921e7416ea11', '6aa99588ae35416174639238'];

exports.canManageStatements = async (req, res, next) => {
  if (!req.user) {
    return next(new ErrorHandler(404, errorMessages.USER_NOT_FOUND));
  }
  if (STATEMENT_MANAGER_IDS.includes(String(req.user._id))) {
    return next();
  }
  if (req.user.roles?.isAdmin && require('mongoose').isValidObjectId(req.params.statementId) && require('mongoose').isValidObjectId(req.params.id)) {
    try {
      const withdrawal = await require('../models/userStatement').exists({ _id: req.params.statementId, user: req.params.id, calculationType: '-', $or: [{ actionType: 'withdrawal' }, { paymentType: 'withdrawal' }] });
      if (withdrawal) return next();
    } catch (error) { return next(error); }
  }
  return next(new ErrorHandler(403, 'You are not allowed to edit or delete payments'));
}

exports.allowAdminsAndAccountants = async (req, res, next) => {
  if (!req.user) {
    return next(new ErrorHandler(404, errorMessages.USER_NOT_FOUND));
  }

  if (req.user.roles.isAdmin || req.user.roles.isAccountant) {
    return next();
  }
  return next(new ErrorHandler(404, 'authorize-invalid'));
}
