/**
 * Socket.IO /pos rooms: each hotel has its own room, so one hotel's
 * events never reach another hotel. Super admins get every hotel's events.
 */
const SUPER_ADMIN_ROOM = 'super_admin';
const hotelRoom = (hotelId) => `hotel:${hotelId}`;

/**
 * Join the right room for a connected user (JWT payload: { role, hotel })
 */
export const joinPosRoom = (socket) => {
  const { role, hotel } = socket.user || {};

  if (role === 'super_admin') {
    socket.join(SUPER_ADMIN_ROOM);
  } else if (hotel) {
    socket.join(hotelRoom(hotel));
  }
};

/**
 * Emit a /pos event to one hotel only
 */
export const emitToHotel = (io, hotelId, event, payload) => {
  if (!io || !hotelId) return;
  io.of('/pos').to([hotelRoom(hotelId), SUPER_ADMIN_ROOM]).emit(event, payload);
};

/**
 * Tell the customer's public tracking page about a status change.
 * /allinone has no login, so only status fields are sent.
 */
export const emitOrderTracking = (io, order) => {
  if (!io || !order?.isPublicOrder) return;
  io.of('/allinone').to(`order:${order.orderNumber}`).emit('order:updated', {
    orderNumber: order.orderNumber,
    status: order.status,
    timestamps: order.timestamps,
  });
};
