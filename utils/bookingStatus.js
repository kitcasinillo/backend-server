const TERMINAL_BOOKING_STATUSES = new Set([
  'completed',
  'complete',
  'finished',
  'cancelled',
  'canceled',
  'refunded',
  'declined',
  'rejected',
  'expired',
  'no_show',
  'no-show',
]);

const TERMINAL_PAYMENT_STATUSES = new Set([
  'failed',
  'refunded',
  'cancelled',
  'canceled',
]);

/**
 * Determines whether a booking record represents an active or unfinished booking
 * that should block deletion of its parent listing or retreat.
 *
 * Returns `false` for finished/terminal bookings (completed, cancelled, refunded,
 * declined, expired, failed payment, etc.) and `true` for active/unfinished ones
 * (created, pending, pending_confirmation, confirmed, scheduled, in_progress, disputed).
 */
const isActiveOrUnfinishedBooking = (booking = {}) => {
  if (!booking || typeof booking !== 'object') return false;

  const paymentStatus = String(booking.paymentStatus || booking.payment_status || '')
    .toLowerCase()
    .trim();

  const rawStatus = booking.status;

  if (rawStatus && typeof rawStatus === 'object') {
    if (
      rawStatus['booking-marked-as-complete-by-healer'] === true ||
      rawStatus['booking-marked-as-complete-by-seeker'] === true ||
      rawStatus['booking-cancelled'] === true ||
      rawStatus['cancelled-by-healer'] === true ||
      rawStatus['cancelled-by-seeker'] === true ||
      rawStatus.refunded === true
    ) {
      return false;
    }

    const stateStr = String(rawStatus.state || '').toLowerCase().trim();
    if (stateStr && TERMINAL_BOOKING_STATUSES.has(stateStr)) {
      return false;
    }

    if (paymentStatus && TERMINAL_PAYMENT_STATUSES.has(paymentStatus)) {
      return false;
    }

    return true;
  }

  const statusStr = String(rawStatus || '').toLowerCase().trim();
  if (statusStr && TERMINAL_BOOKING_STATUSES.has(statusStr)) {
    return false;
  }

  if (paymentStatus && TERMINAL_PAYMENT_STATUSES.has(paymentStatus)) {
    return false;
  }

  return true;
};

module.exports = {
  TERMINAL_BOOKING_STATUSES,
  TERMINAL_PAYMENT_STATUSES,
  isActiveOrUnfinishedBooking,
};
