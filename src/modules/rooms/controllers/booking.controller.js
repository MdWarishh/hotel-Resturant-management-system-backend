import Booking from '../models/Booking.model.js';
import Room from '../../rooms/models/Room.model.js';
import Hotel from '../../hotels/models/Hotel.model.js';
// import Counter from '../models/Counter.model.js'; // ✅ NEW: atomic counter
import { successResponse, paginatedResponse } from '../../../utils/responseHandler.js';
import { HTTP_STATUS, PAGINATION, USER_ROLES, BOOKING_STATUS, ROOM_STATUS, PAYMENT_STATUS, GST_RATE } from '../../../config/constants.js';
import asyncHandler from '../../../utils/asyncHandler.js';
import AppError from '../../../utils/AppError.js';
import PDFDocument from 'pdfkit';

// ── Helper: Check room availability ──────────────────────────────────────────
const checkRoomAvailability = async (roomId, checkIn, checkOut, bookingType, excludeBookingId = null) => {
  const query = {
    room: roomId,
    status: { $in: [BOOKING_STATUS.CONFIRMED, BOOKING_STATUS.CHECKED_IN] },
  };
  if (excludeBookingId) query._id = { $ne: excludeBookingId };

  const existingBookings = await Booking.find(query);

  for (const booking of existingBookings) {
    const existingCheckIn = new Date(booking.dates.checkIn);
    const existingCheckOut = new Date(booking.dates.checkOut);
    const newCheckIn = new Date(checkIn);
    const newCheckOut = new Date(checkOut);

    const hasConflict =
      (newCheckIn >= existingCheckIn && newCheckIn < existingCheckOut) ||
      (newCheckOut > existingCheckIn && newCheckOut <= existingCheckOut) ||
      (newCheckIn <= existingCheckIn && newCheckOut >= existingCheckOut);

    if (hasConflict) return { available: false, conflictingBooking: booking };
  }

  return { available: true };
};

export const createBooking = asyncHandler(async (req, res) => {
  const {
    hotel,
    room: roomId,
    guest,
    numberOfGuests,
    dates,
    specialRequests,
    advancePayment,
    source,
    bookingType = 'daily',
    hours,
    additionalGuests,
    customCharges,
    paymentMethod, // 'cash' | 'upi' | 'card' | undefined (unpaid)
  } = req.body;

  // Authorization
  let assignedHotel = hotel;
  if (req.user.role !== USER_ROLES.SUPER_ADMIN) {
    assignedHotel = req.user.hotel._id;
  }

  const hotelData = await Hotel.findById(assignedHotel);
  if (!hotelData) throw new AppError('Hotel not found', HTTP_STATUS.NOT_FOUND);

  const room = await Room.findById(roomId);
  if (!room) throw new AppError('Room not found', HTTP_STATUS.NOT_FOUND);

  if (room.hotel.toString() !== assignedHotel.toString()) {
    throw new AppError('Room does not belong to this hotel', HTTP_STATUS.BAD_REQUEST);
  }

  if (bookingType === 'hourly' && !room.supportsHourlyBooking()) {
    throw new AppError('This room does not support hourly bookings', HTTP_STATUS.BAD_REQUEST);
  }

  if (room.status !== ROOM_STATUS.AVAILABLE) {
    throw new AppError('Room is not available', HTTP_STATUS.BAD_REQUEST);
  }

  const checkIn = new Date(dates.checkIn);
  const checkOut = new Date(dates.checkOut);

  if (checkIn >= checkOut) {
    throw new AppError('Check-out must be after check-in', HTTP_STATUS.BAD_REQUEST);
  }

  const availabilityCheck = await checkRoomAvailability(roomId, checkIn, checkOut, bookingType);
  if (!availabilityCheck.available) {
    throw new AppError(
      `Room is already booked for this time period (Booking #${availabilityCheck.conflictingBooking.bookingNumber})`,
      HTTP_STATUS.CONFLICT
    );
  }

  // ── Pricing calculation ──
  let roomCharges = 0;
  let duration = 0;

  if (bookingType === 'hourly') {
    duration = hours;
    if (req.body.manualHourlyRate && req.body.manualHourlyRate > 0) {
      roomCharges = req.body.isFixedPrice
        ? req.body.manualHourlyRate
        : req.body.manualHourlyRate * hours;
    } else {
      const hourlyRate = room.pricing.hourlyRate > 0
        ? room.pricing.hourlyRate
        : Math.ceil(room.pricing.basePrice * 0.4);
      roomCharges = hourlyRate * hours;
    }
  } else {
    duration = Math.ceil((checkOut - checkIn) / (1000 * 60 * 60 * 24));
    if (req.body.manualDailyRate && req.body.manualDailyRate > 0) {
      roomCharges = req.body.isFixedPrice
        ? req.body.manualDailyRate
        : req.body.manualDailyRate * duration;
    } else {
      roomCharges = room.pricing.basePrice * duration;
    }
  }

  // Extra guest charges (daily only)
  let extraCharges = 0;
  if (bookingType === 'daily') {
    if (numberOfGuests.adults > room.capacity.adults) {
      extraCharges += (numberOfGuests.adults - room.capacity.adults) * (room.pricing.extraAdultCharge || 0) * duration;
    }
    if (numberOfGuests.children > room.capacity.children) {
      extraCharges += (numberOfGuests.children - room.capacity.children) * (room.pricing.extraChildCharge || 0) * duration;
    }
  }

  // Custom charges
  const validCustomCharges = Array.isArray(customCharges)
    ? customCharges.filter(c => c.label && Number(c.amount) > 0)
    : [];
  const customChargesTotal = validCustomCharges.reduce((sum, c) => sum + Number(c.amount), 0);

  const subtotal = roomCharges + extraCharges + customChargesTotal;
 // Controller mein bhi ye dono lines update karo
const tax = Math.round((subtotal * GST_RATE) / 100);
const total = Math.round(subtotal + tax);

  const pricingData = {
    roomCharges,
    extraCharges,
    customCharges: validCustomCharges,
    discount: 0,
    subtotal,
    tax,
    total,
  };

  if (bookingType === 'hourly' && req.body.manualHourlyRate) {
    pricingData.manualHourlyRate = req.body.manualHourlyRate;
  }
  if (bookingType === 'daily' && req.body.manualDailyRate) {
    pricingData.manualDailyRate = req.body.manualDailyRate;
  }

  // Payment status
  const validPaymentMethods = ['cash', 'upi', 'card'];
  const isPaymentProvided = paymentMethod && validPaymentMethods.includes(paymentMethod.toLowerCase());

  const paymentStatus = isPaymentProvided ? PAYMENT_STATUS.PAID : PAYMENT_STATUS.PENDING;
  const finalAdvancePayment = isPaymentProvided ? total : (advancePayment || 0);

  // ✅ FIXED: Atomic invoice number — race condition proof
  // const invoiceNumber = await generateInvoiceNumber(assignedHotel);

  // ── Create Booking ──
  const booking = await Booking.create({
    hotel: assignedHotel,
    room: roomId,
    bookingType,
    hours: bookingType === 'hourly' ? hours : undefined,
    // invoiceNumber,
    guest: {
      ...guest,
      idProof: {
        ...guest.idProof,
        image: { url: guest.idProof?.imageBase64 },
      },
    },
    numberOfGuests,
    additionalGuests: additionalGuests || [],
    dates: { checkIn, checkOut },
    pricing: pricingData,
    status: BOOKING_STATUS.CONFIRMED,
    paymentStatus,
    paymentMethod: isPaymentProvided ? paymentMethod.toLowerCase() : undefined,
    advancePayment: finalAdvancePayment,
    specialRequests,
    createdBy: req.user._id,
    source: source || 'Direct',
  });

  // Update room status
  room.status = ROOM_STATUS.RESERVED;
  room.currentBooking = booking._id;
  await room.save();

  const populatedBooking = await Booking.findById(booking._id)
    .populate('hotel', 'name code address contact gst')
    .populate('room', 'roomNumber roomType')
    .populate('createdBy', 'name email');

  return successResponse(res, HTTP_STATUS.CREATED, 'Booking created successfully', { booking: populatedBooking });
});

/**
 * Check-In Guest
 * POST /api/bookings/:id/checkin
 */
export const checkInGuest = asyncHandler(async (req, res) => {
  const { id } = req.params;

  const booking = await Booking.findById(id)
    .populate('room')
    .populate('hotel', 'name code address contact gst');

  if (!booking) throw new AppError('Booking not found', HTTP_STATUS.NOT_FOUND);

  if (req.user.role !== USER_ROLES.SUPER_ADMIN) {
    if (!req.user.hotel || booking.hotel._id.toString() !== req.user.hotel._id.toString()) {
      throw new AppError('Access denied to this booking', HTTP_STATUS.FORBIDDEN);
    }
  }

  if (booking.status === BOOKING_STATUS.CHECKED_IN) {
    throw new AppError('Guest is already checked in', HTTP_STATUS.BAD_REQUEST);
  }

  if (booking.status !== BOOKING_STATUS.CONFIRMED) {
    throw new AppError('Booking must be confirmed to check in', HTTP_STATUS.BAD_REQUEST);
  }

  booking.status = BOOKING_STATUS.CHECKED_IN;
  booking.dates.actualCheckIn = new Date();
  booking.checkedInBy = req.user._id;
  await booking.save();

  const room = await Room.findById(booking.room._id);
  if (room) { room.status = ROOM_STATUS.OCCUPIED; await room.save(); }

  const updatedBooking = await Booking.findById(id)
    .populate('hotel', 'name code address contact gst')
    .populate('room', 'roomNumber roomType')
    .populate('checkedInBy', 'name email');

  return successResponse(res, HTTP_STATUS.OK, 'Guest checked in successfully', { booking: updatedBooking });
});

/**
 * Check-Out Guest
 * POST /api/bookings/:id/checkout
 */
export const checkOutGuest = asyncHandler(async (req, res) => {
  const { id } = req.params;

  const booking = await Booking.findById(id)
    .populate('room')
    .populate('hotel', 'name code address contact gst');

  if (!booking) throw new AppError('Booking not found', HTTP_STATUS.NOT_FOUND);

  if (req.user.role !== USER_ROLES.SUPER_ADMIN) {
    if (!req.user.hotel || booking.hotel._id.toString() !== req.user.hotel._id.toString()) {
      throw new AppError('Access denied to this booking', HTTP_STATUS.FORBIDDEN);
    }
  }

  if (booking.status !== BOOKING_STATUS.CHECKED_IN) {
    throw new AppError('Guest must be checked in to check out', HTTP_STATUS.BAD_REQUEST);
  }

  booking.status = BOOKING_STATUS.CHECKED_OUT;
  booking.dates.actualCheckOut = new Date();
  booking.checkedOutBy = req.user._id;
  await booking.save();

  const room = await Room.findById(booking.room._id);
  if (room) {
    room.status = ROOM_STATUS.AVAILABLE;
    room.currentBooking = null;
    room.lastCleaned = new Date();
    await room.save();
  }

  const updatedBooking = await Booking.findById(id)
    .populate('hotel', 'name code address contact gst')
    .populate('room', 'roomNumber roomType')
    .populate('checkedOutBy', 'name email');

  return successResponse(res, HTTP_STATUS.OK, 'Guest checked out successfully', { booking: updatedBooking });
});

/**
 * Get All Bookings
 * GET /api/bookings
 */
export const getAllBookings = asyncHandler(async (req, res) => {
  const {
    page = 1,
    limit = PAGINATION.DEFAULT_LIMIT,
    hotel,
    status,
    paymentStatus,
    search,
    bookingType,
    dateFrom,
    dateTo,
    checkInFrom,
    checkInTo,
  } = req.query;

  const query = {};

  if (req.user.role !== USER_ROLES.SUPER_ADMIN) {
    query.hotel = req.user.hotel._id;
  } else if (hotel) {
    query.hotel = hotel;
  }

  if (status) query.status = status;
  if (paymentStatus) query.paymentStatus = paymentStatus;
  if (bookingType && ['daily', 'hourly'].includes(bookingType)) query.bookingType = bookingType;

  // Support both dateFrom/dateTo and checkInFrom/checkInTo (frontend uses checkInFrom/checkInTo)
  const fromDate = checkInFrom || dateFrom;
  const toDate   = checkInTo   || dateTo;
  if (fromDate || toDate) {
    query['dates.checkIn'] = {};
    if (fromDate) query['dates.checkIn'].$gte = new Date(fromDate);
    if (toDate)   query['dates.checkIn'].$lte = new Date(toDate);
  }
  
  if (search) {
    query.$or = [
      { bookingNumber: new RegExp(search, 'i') },
      { invoiceNumber: new RegExp(search, 'i') },
      { 'guest.name': new RegExp(search, 'i') },
      { 'guest.phone': new RegExp(search, 'i') },
    ];
  }

  const pageNum  = Math.max(1, parseInt(page)  || 1);
  const limitNum = Math.max(1, parseInt(limit) || 10);   // 🔥 FIX: no MAX_LIMIT cap
  const skip = (pageNum - 1) * limitNum;

  const bookings = await Booking.find(query)
    .populate('hotel', 'name code address contact gst')
    .populate('room', 'roomNumber roomType')
    .populate('createdBy', 'name email')
    .sort({ createdAt: -1 })
    .skip(skip)
    .limit(limitNum);

  const total = await Booking.countDocuments(query);

  return paginatedResponse(res, bookings, pageNum, limitNum, total, 'Bookings fetched successfully');
});

/**
 * Get Single Booking
 * GET /api/bookings/:id
 */
export const getBookingById = asyncHandler(async (req, res) => {
  const { id } = req.params;

  const booking = await Booking.findById(id)
    .populate('hotel', 'name code address contact gst')
    .populate('room', 'roomNumber roomType floor pricing features')
    .populate('createdBy', 'name email')
    .populate('checkedInBy', 'name email')
    .populate('checkedOutBy', 'name email');

  if (!booking) throw new AppError('Booking not found', HTTP_STATUS.NOT_FOUND);

  if (req.user.role !== USER_ROLES.SUPER_ADMIN) {
    if (!req.user.hotel || booking.hotel._id.toString() !== req.user.hotel._id.toString()) {
      throw new AppError('Access denied to this booking', HTTP_STATUS.FORBIDDEN);
    }
  }

  return successResponse(res, HTTP_STATUS.OK, 'Booking details fetched successfully', { booking });
});

/**
 * Cancel Booking
 * DELETE /api/bookings/:id/cancel
 */
export const cancelBooking = asyncHandler(async (req, res) => {
  const booking = await Booking.findById(req.params.id);
  if (!booking) throw new AppError('Booking not found', HTTP_STATUS.NOT_FOUND);

  if (req.user.role !== USER_ROLES.SUPER_ADMIN) {
    if (!req.user.hotel || booking.hotel.toString() !== req.user.hotel._id.toString()) {
      throw new AppError('Access denied to this booking', HTTP_STATUS.FORBIDDEN);
    }
  }

  if (![BOOKING_STATUS.CONFIRMED].includes(booking.status)) {
    throw new AppError('Only confirmed or reserved bookings can be cancelled', HTTP_STATUS.BAD_REQUEST);
  }

  booking.status = BOOKING_STATUS.CANCELLED;
  await booking.save();

  await Room.findByIdAndUpdate(booking.room, { status: ROOM_STATUS.AVAILABLE });

  return successResponse(res, HTTP_STATUS.OK, 'Booking cancelled successfully');
});

/**
 * Mark No-Show
 */
export const markNoShow = asyncHandler(async (req, res) => {
  const booking = await Booking.findById(req.params.id);
  if (!booking) throw new AppError('Booking not found', HTTP_STATUS.NOT_FOUND);

  if (req.user.role !== USER_ROLES.SUPER_ADMIN) {
    if (!req.user.hotel || booking.hotel.toString() !== req.user.hotel._id.toString()) {
      throw new AppError('Access denied to this booking', HTTP_STATUS.FORBIDDEN);
    }
  }

  if (![BOOKING_STATUS.CONFIRMED].includes(booking.status)) {
    throw new AppError('Booking cannot be marked as no-show', HTTP_STATUS.BAD_REQUEST);
  }

  booking.status = BOOKING_STATUS.NO_SHOW;
  await booking.save();

  await Room.findByIdAndUpdate(booking.room, { status: ROOM_STATUS.AVAILABLE });

  return successResponse(res, HTTP_STATUS.OK, 'Booking marked as no-show');
});

/**
 * Update Payment
 * POST /api/bookings/:id/payment
 */
export const updatePayment = asyncHandler(async (req, res) => {
  const { amount, status, paymentMethod } = req.body;

  const booking = await Booking.findById(req.params.id);
  if (!booking) throw new AppError('Booking not found', HTTP_STATUS.NOT_FOUND);

  if (req.user.role !== USER_ROLES.SUPER_ADMIN) {
    if (!req.user.hotel || booking.hotel.toString() !== req.user.hotel._id.toString()) {
      throw new AppError('Access denied to this booking', HTTP_STATUS.FORBIDDEN);
    }
  }

  const total = booking.pricing?.total || 0;

  const validMethods = ['cash', 'upi', 'card'];
  if (paymentMethod && validMethods.includes(paymentMethod.toLowerCase())) {
    booking.paymentMethod = paymentMethod.toLowerCase();
    booking.advancePayment = total;
    booking.paymentStatus = PAYMENT_STATUS.PAID;
    await booking.save();
    return successResponse(res, HTTP_STATUS.OK, 'Payment confirmed successfully', { booking });
  }

  if (amount !== undefined) {
    if (Number(amount) < 0) throw new AppError('Valid payment amount is required', HTTP_STATUS.BAD_REQUEST);

    const newPaidAmount = (booking.advancePayment || 0) + Number(amount);
    if (newPaidAmount > total) throw new AppError('Payment exceeds total amount', HTTP_STATUS.BAD_REQUEST);

    booking.advancePayment = newPaidAmount;

    if (newPaidAmount === 0) booking.paymentStatus = PAYMENT_STATUS.PENDING;
    else if (newPaidAmount < total) booking.paymentStatus = PAYMENT_STATUS.PARTIALLY_PAID;
    else booking.paymentStatus = PAYMENT_STATUS.PAID;

    if (status && Object.values(PAYMENT_STATUS).includes(status)) {
      booking.paymentStatus = status;
    }
  }

  await booking.save();

  return successResponse(res, HTTP_STATUS.OK, 'Payment updated successfully', { booking });
});

/**
 * Delete Booking
 * DELETE /api/bookings/:id
 */
export const deleteBooking = asyncHandler(async (req, res) => {
  const { id } = req.params;

  const booking = await Booking.findById(id).populate('room');
  if (!booking) throw new AppError('Booking not found', HTTP_STATUS.NOT_FOUND);

  if (req.user.role !== USER_ROLES.SUPER_ADMIN) {
    if (!req.user.hotel || booking.hotel.toString() !== req.user.hotel._id.toString()) {
      throw new AppError('Access denied to delete this booking', HTTP_STATUS.FORBIDDEN);
    }
  }

  const activeStatuses = [BOOKING_STATUS.CONFIRMED, BOOKING_STATUS.CHECKED_IN];
  if (activeStatuses.includes(booking.status)) {
    await Room.findByIdAndUpdate(booking.room._id || booking.room, {
      status: ROOM_STATUS.AVAILABLE,
      currentBooking: null,
    });
  }

  await Booking.findByIdAndDelete(id);

  return successResponse(res, HTTP_STATUS.OK, 'Booking deleted successfully');
});

/**
 * Update Booking (edit guest info, dates, guests, charges etc.)
 * PUT /api/bookings/:id
 */
export const updateBooking = asyncHandler(async (req, res) => {
  const { id } = req.params;

  const booking = await Booking.findById(id).populate('room');
  if (!booking) throw new AppError('Booking not found', HTTP_STATUS.NOT_FOUND);

  // Authorization — hotel scoped
  if (req.user.role !== USER_ROLES.SUPER_ADMIN) {
    if (!req.user.hotel || booking.hotel.toString() !== req.user.hotel._id.toString()) {
      throw new AppError('Access denied to edit this booking', HTTP_STATUS.FORBIDDEN);
    }
  }

   // Don't allow editing terminal-state bookings
  const adminRoles = [USER_ROLES.SUPER_ADMIN, USER_ROLES.HOTEL_ADMIN];
  const isAdmin = adminRoles.includes(req.user.role);

  // Cancelled / No-show → never editable, even for admin
  const alwaysBlockedStatuses = [BOOKING_STATUS.CANCELLED, BOOKING_STATUS.NO_SHOW];
  if (alwaysBlockedStatuses.includes(booking.status)) {
    throw new AppError(`Cannot edit a booking with status "${booking.status}"`, HTTP_STATUS.BAD_REQUEST);
  }

  // Checked-out → editable only by admin
  if (booking.status === BOOKING_STATUS.CHECKED_OUT && !isAdmin) {
    throw new AppError('Only an admin can edit a checked-out booking', HTTP_STATUS.FORBIDDEN);
  }

  const {
    guest,
    numberOfGuests,
    dates,
    specialRequests,
    additionalGuests,
    customCharges,
    manualHourlyRate,
    manualDailyRate,
    isFixedPrice,
    hours,
  } = req.body;

  const room = booking.room; // existing room, not allowing room-change here

  // ── If dates changed, re-check availability ──
  let checkIn = booking.dates.checkIn;
  let checkOut = booking.dates.checkOut;
  if (dates?.checkIn) checkIn = new Date(dates.checkIn);
  if (dates?.checkOut) checkOut = new Date(dates.checkOut);

  if (checkIn >= checkOut) {
    throw new AppError('Check-out must be after check-in', HTTP_STATUS.BAD_REQUEST);
  }

  if (dates?.checkIn || dates?.checkOut) {
    const availabilityCheck = await checkRoomAvailability(
      room._id,
      checkIn,
      checkOut,
      booking.bookingType,
      booking._id // exclude self
    );
    if (!availabilityCheck.available) {
      throw new AppError(
        `Room is already booked for this time period (Booking #${availabilityCheck.conflictingBooking.bookingNumber})`,
        HTTP_STATUS.CONFLICT
      );
    }
  }

  // ── Recalculate guest counts (fallback to existing) ──
  const finalGuestCount = numberOfGuests || booking.numberOfGuests;

  // ── Recalculate pricing ──
  let roomCharges = 0;
  let duration = 0;
  const finalHours = booking.bookingType === 'hourly' ? (hours || booking.hours) : undefined;

  if (booking.bookingType === 'hourly') {
    duration = finalHours;
    const rate = manualHourlyRate ?? booking.pricing.manualHourlyRate;
    if (rate && rate > 0) {
      roomCharges = isFixedPrice ? rate : rate * finalHours;
    } else {
      const hourlyRate = room.pricing.hourlyRate > 0
        ? room.pricing.hourlyRate
        : Math.ceil(room.pricing.basePrice * 0.4);
      roomCharges = hourlyRate * finalHours;
    }
  } else {
    duration = Math.ceil((checkOut - checkIn) / (1000 * 60 * 60 * 24));
    const rate = manualDailyRate ?? booking.pricing.manualDailyRate;
    if (rate && rate > 0) {
      roomCharges = isFixedPrice ? rate : rate * duration;
    } else {
      roomCharges = room.pricing.basePrice * duration;
    }
  }

  // Extra guest charges (daily only)
  let extraCharges = 0;
  if (booking.bookingType === 'daily') {
    if (finalGuestCount.adults > room.capacity.adults) {
      extraCharges += (finalGuestCount.adults - room.capacity.adults) * (room.pricing.extraAdultCharge || 0) * duration;
    }
    if (finalGuestCount.children > room.capacity.children) {
      extraCharges += (finalGuestCount.children - room.capacity.children) * (room.pricing.extraChildCharge || 0) * duration;
    }
  }

  // Custom charges
  const finalCustomCharges = Array.isArray(customCharges)
    ? customCharges.filter(c => c.label && Number(c.amount) > 0)
    : booking.pricing.customCharges;
  const customChargesTotal = finalCustomCharges.reduce((sum, c) => sum + Number(c.amount), 0);

  const subtotal = roomCharges + extraCharges + customChargesTotal;
  const tax = Math.round((subtotal * GST_RATE) / 100);
  const total = Math.round(subtotal + tax);

  // ── Apply updates ──
   if (guest) {
    const existingGuestObj = booking.guest.toObject?.() ?? booking.guest;
    const existingIdProof = existingGuestObj.idProof || {};

    let updatedIdProof = existingIdProof;

    if (guest.idProof) {
      updatedIdProof = {
        ...existingIdProof,
        ...guest.idProof,
      };

      // ✅ Only touch `image` if a NEW image was actually uploaded.
      // Never assign `undefined` — that's what was crashing the cast.
      if (guest.idProof.imageBase64) {
        updatedIdProof.image = { url: guest.idProof.imageBase64 };
      } else {
        // keep the existing image untouched
        updatedIdProof.image = existingIdProof.image;
      }

      // imageBase64 isn't a schema field — strip it so it doesn't linger
      delete updatedIdProof.imageBase64;

      // if there's still no image at all, remove the key entirely
      // instead of leaving it as `undefined`
      if (updatedIdProof.image === undefined) {
        delete updatedIdProof.image;
      }
    }

    booking.guest = {
      ...existingGuestObj,
      ...guest,
      idProof: updatedIdProof,
    };
  }

  booking.numberOfGuests = finalGuestCount;
  if (additionalGuests) booking.additionalGuests = additionalGuests;
  if (specialRequests !== undefined) booking.specialRequests = specialRequests;
  booking.dates.checkIn = checkIn;
  booking.dates.checkOut = checkOut;
  if (booking.bookingType === 'hourly') booking.hours = finalHours;

  booking.pricing = {
    ...booking.pricing,
    roomCharges,
    extraCharges,
    customCharges: finalCustomCharges,
    subtotal,
    tax,
    total,
    ...(manualHourlyRate !== undefined ? { manualHourlyRate } : {}),
    ...(manualDailyRate !== undefined ? { manualDailyRate } : {}),
  };

  // If already fully paid before but total changed, keep paymentStatus in sync (don't auto-mark paid)
  if (booking.advancePayment > total) {
    booking.advancePayment = total;
  }
  if (booking.advancePayment >= total && total > 0) {
    booking.paymentStatus = PAYMENT_STATUS.PAID;
  } else if (booking.advancePayment > 0) {
    booking.paymentStatus = PAYMENT_STATUS.PARTIALLY_PAID;
  } else {
    booking.paymentStatus = PAYMENT_STATUS.PENDING;
  }

  booking.updatedBy = req.user._id;
  await booking.save();

  const updatedBooking = await Booking.findById(id)
    .populate('hotel', 'name code address contact gst')
    .populate('room', 'roomNumber roomType')
    .populate('createdBy', 'name email')
  return successResponse(res, HTTP_STATUS.OK, 'Booking updated successfully', { booking: updatedBooking });
});