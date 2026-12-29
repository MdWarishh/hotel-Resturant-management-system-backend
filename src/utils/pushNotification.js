import webpush from 'web-push';
import { USER_ROLES } from '../config/constants.js';
import PushSubscription from '../modules/pos/models/PushSubscription.model.js';

let configured = false;

const initWebPush = () => {
  if (configured) return true;

  const { VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_EMAIL } = process.env;
  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY || !VAPID_EMAIL) {
    console.warn('⚠️ VAPID keys missing in .env, push disabled');
    return false;
  }

  webpush.setVapidDetails(VAPID_EMAIL, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
  configured = true;
  return true;
};

/**
 * Hotel ke saare (ya selected roles ke) subscribers ko push bhejo
 * @param {String} hotelId
 * @param {Object} payload  { title, body, url, tag }
 * @param {Array}  roles    optional, e.g. ['kitchen_staff', 'cashier']
 */
export const sendPushToHotel = async (hotelId, payload, roles = []) => {
  if (!initWebPush()) return;

  const filter = { hotel: hotelId };
  if (roles.length) filter.role = { $in: roles };

  const subs = await PushSubscription.find(filter);
  if (!subs.length) return;

  const body = JSON.stringify(payload);

  await Promise.all(
    subs.map(async (sub) => {
      try {
        await webpush.sendNotification(
          { endpoint: sub.endpoint, keys: sub.keys },
          body
        );
      } catch (err) {
        // 404/410 = subscription expire ho gayi, DB se hata do
        if (err.statusCode === 404 || err.statusCode === 410) {
          await PushSubscription.deleteOne({ _id: sub._id });
        } else {
          console.error('Push send error:', err.statusCode, err.message);
        }
      }
    })
  );
};

/**
 * New order notification for every staff role (does not block the response)
 */
export const notifyNewOrder = (hotelId, order) => {
  const base = {
    title: '🆕 New Order!',
    body: `#${order.orderNumber} • ${String(order.orderType).toUpperCase()} • ₹${order.pricing.total}`,
    tag: `order-${order._id}`,
  };
  const targets = [
    ['/cashier/orders', [USER_ROLES.CASHIER]],
    ['/hotel-admin/pos/orders', [USER_ROLES.HOTEL_ADMIN, USER_ROLES.MANAGER]],
    ['/kitchen', [USER_ROLES.KITCHEN_STAFF]],
  ];

  targets.forEach(([url, roles]) => {
    sendPushToHotel(hotelId, { ...base, data: { url } }, roles).catch((e) =>
      console.error('Push error:', e.message)
    );
  });
};
