import { verifyToken } from '../utils/jwt.js';
import User from '../modules/auth/models/User.model.js';
import { errorResponse } from '../utils/responseHandler.js';
import { HTTP_STATUS, ERROR_MESSAGES } from '../config/constants.js';
import asyncHandler from '../utils/asyncHandler.js';
import AppError from '../utils/AppError.js';

/**
 * Protect Routes - Verify JWT Token
 */
export const protect = asyncHandler(async (req, res, next) => {
  let token;

  // 1. Authorization header
  if (req.headers.authorization?.startsWith('Bearer ')) {
    token = req.headers.authorization.split(' ')[1];
  }

  // 2. Query token (PDF download / direct access)
  if (!token && req.query.token) {
    token = req.query.token;
  }

  // 3. Frontend kabhi "undefined"/"null" string bhej deta hai
  if (!token || token === 'undefined' || token === 'null') {
    throw new AppError(ERROR_MESSAGES.UNAUTHORIZED, HTTP_STATUS.UNAUTHORIZED);
  }

  try {
    const decoded = verifyToken(token);

    const user = await User.findById(decoded.id).populate('hotel', 'name address');

    if (!user) {
      throw new AppError('User not found. Token invalid.', HTTP_STATUS.UNAUTHORIZED);
    }

    if (user.status !== 'active') {
      throw new AppError('Your account is inactive.', HTTP_STATUS.FORBIDDEN);
    }

    req.user = user;
    next();
  } catch (error) {
    if (error instanceof AppError) {
      throw error;
    }

    // Asli reason log karo (dev debugging)
    if (process.env.NODE_ENV !== 'production') {
      console.warn('JWT verify failed:', error.name, '-', error.message);
    }

    if (error.name === 'TokenExpiredError') {
      throw new AppError('Session expired. Please login again.', HTTP_STATUS.UNAUTHORIZED);
    }

    throw new AppError(ERROR_MESSAGES.INVALID_TOKEN, HTTP_STATUS.UNAUTHORIZED);
  }
});

/**
 * Role-Based Authorization
 */
export const authorize = (...roles) => {
  return (req, res, next) => {
    if (!req.user) {
      return errorResponse(res, HTTP_STATUS.UNAUTHORIZED, ERROR_MESSAGES.UNAUTHORIZED);
    }

    if (!roles.includes(req.user.role)) {
      return errorResponse(
        res,
        HTTP_STATUS.FORBIDDEN,
        `Role '${req.user.role}' is not authorized to access this route`
      );
    }

    next();
  };
};

/**
 * Hotel-Based Authorization
 */
export const authorizeHotel = asyncHandler(async (req, res, next) => {
  const { hotelId } = req.params;

  if (req.user.role === 'super_admin') {
    return next();
  }

  if (!req.user.hotel || req.user.hotel._id.toString() !== hotelId) {
    throw new AppError(
      'You do not have permission to access this hotel',
      HTTP_STATUS.FORBIDDEN
    );
  }

  next();
});