import PushSubscription from '../models/PushSubscription.model.js';
import asyncHandler from '../../../utils/asyncHandler.js';
import AppError from '../../../utils/AppError.js';

/**
 * GET /api/pos/push/vapid-public-key  (PUBLIC)
 */
export const getVapidPublicKey = (req, res) => {
  const publicKey = process.env.VAPID_PUBLIC_KEY;

  if (!publicKey) {
    return res.status(500).json({
      success: false,
      message: 'VAPID public key not configured',
    });
  }

  res.status(200).json({
    success: true,
    publicKey,
    data: { publicKey },
  });
};

/**
 * POST /api/pos/push/subscribe  (PROTECTED)
 * body: { subscription: { endpoint, keys: { p256dh, auth } } }
 */
export const subscribe = asyncHandler(async (req, res) => {
  const subscription = req.body.subscription || req.body;

  if (!subscription?.endpoint || !subscription?.keys?.p256dh || !subscription?.keys?.auth) {
    throw new AppError('Invalid push subscription', 400);
  }

  const hotelId = req.user.hotel?._id || req.user.hotel || null;

  await PushSubscription.findOneAndUpdate(
    { endpoint: subscription.endpoint },
    {
      hotel: hotelId,
      user: req.user._id,
      role: req.user.role,
      endpoint: subscription.endpoint,
      keys: subscription.keys,
      userAgent: req.headers['user-agent'],
    },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );

  res.status(201).json({ success: true, message: 'Subscribed to push notifications' });
});

/**
 * POST /api/pos/push/unsubscribe  (PROTECTED)
 * body: { endpoint }
 */
export const unsubscribe = asyncHandler(async (req, res) => {
  const { endpoint } = req.body;
  if (!endpoint) throw new AppError('Endpoint is required', 400);

  await PushSubscription.deleteOne({ endpoint, user: req.user._id });

  res.status(200).json({ success: true, message: 'Unsubscribed' });
});