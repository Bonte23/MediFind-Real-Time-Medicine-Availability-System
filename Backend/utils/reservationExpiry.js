const db = require('../config/db');

/**
 * Expire unpaid reservations and release their reserved stock.
 */
async function expirePendingReservations() {
    console.log('[RESERVATION EXPIRY] Checking for expired reservations...');

    const expiredReservations = await db.query(
    `SELECT reservation_id
     FROM reservations
     WHERE status = 'Pending'
       AND deposit_paid_at IS NULL
       AND expiry_time <= NOW()`
  );

  for (const expired of expiredReservations) {
    const processReservation = (tx, reservationId) => {
      const reservation = tx.queryOne(
        `SELECT reservation_id, inventory_id, quantity
         FROM reservations
         WHERE reservation_id = ?
           AND status = 'Pending'
           AND deposit_paid_at IS NULL
           AND expiry_time <= NOW()`,
        [reservationId]
      );

      if (!reservation) return false;

      const result = tx.execute(
        `UPDATE reservations
         SET status = 'Expired'
         WHERE reservation_id = ?
           AND status = 'Pending'
           AND deposit_paid_at IS NULL`,
        [reservationId]
      );

      if (result.affectedRows !== 1) return false;

      const inventory = tx.queryOne(
        `SELECT quantity, reserved_quantity
         FROM inventory
         WHERE inventory_id = ?`,
        [reservation.inventory_id]
      );

      if (inventory) {
        const newReservedQty = Math.max(
          0,
          inventory.reserved_quantity - reservation.quantity
        );

        const availableQty = inventory.quantity - newReservedQty;

        const availabilityStatus =
          availableQty <= 0
            ? 'Out of Stock'
            : availableQty <= 5
              ? 'Low Stock'
              : 'In Stock';

        tx.execute(
          `UPDATE inventory
           SET reserved_quantity = ?, availability_status = ?
           WHERE inventory_id = ?`,
          [
            newReservedQty,
            availabilityStatus,
            reservation.inventory_id
          ]
        );
      }

      return true;
    };

    if (db.getDbType() === 'mysql') {
      await db.transaction(async (tx) => {
        const reservation = await tx.queryOne(
          `SELECT reservation_id, inventory_id, quantity
           FROM reservations
           WHERE reservation_id = ?
             AND status = 'Pending'
             AND deposit_paid_at IS NULL
             AND expiry_time <= NOW()
           FOR UPDATE`,
          [expired.reservation_id]
        );

        if (!reservation) return;

        const result = await tx.execute(
          `UPDATE reservations
           SET status = 'Expired'
           WHERE reservation_id = ?
             AND status = 'Pending'
             AND deposit_paid_at IS NULL`,
          [expired.reservation_id]
        );

        if (result.affectedRows !== 1) return;

        const inventory = await tx.queryOne(
          `SELECT quantity, reserved_quantity
           FROM inventory
           WHERE inventory_id = ?
           FOR UPDATE`,
          [reservation.inventory_id]
        );

        if (inventory) {
          const newReservedQty = Math.max(
            0,
            inventory.reserved_quantity - reservation.quantity
          );

          const availableQty = inventory.quantity - newReservedQty;

          const availabilityStatus =
            availableQty <= 0
              ? 'Out of Stock'
              : availableQty <= 5
                ? 'Low Stock'
                : 'In Stock';

          await tx.execute(
            `UPDATE inventory
             SET reserved_quantity = ?, availability_status = ?
             WHERE inventory_id = ?`,
            [
              newReservedQty,
              availabilityStatus,
              reservation.inventory_id
            ]
          );
        }
      });
    } else {
      await db.transaction((tx) => {
        processReservation(tx, expired.reservation_id);
      });
    }
  }

}

// Export the expiry function
let expiryTimer = null;
let isExpiryRunning = false;

/**
 * Start automatic reservation expiry checks.
 */
function startReservationExpiryScheduler() {
  if (expiryTimer) return;

  const runExpiryCheck = async () => {
    if (isExpiryRunning) return;

    isExpiryRunning = true;

    try {
      await expirePendingReservations();
    } catch (error) {
      console.error(
        '[RESERVATION EXPIRY] Automatic check failed:',
        error.message
      );
    } finally {
      isExpiryRunning = false;
    }
  };

  // Run once immediately after startup.
  runExpiryCheck();

  // Check every 60 seconds.
  expiryTimer = setInterval(runExpiryCheck, 60 * 1000);

  // Do not prevent Node.js from shutting down.
  expiryTimer.unref();

  console.log('[RESERVATION EXPIRY] Automatic scheduler started.');
}

/**
 * Stop automatic reservation expiry checks.
 */
function stopReservationExpiryScheduler() {
  if (expiryTimer) {
    clearInterval(expiryTimer);
    expiryTimer = null;
  }
}

module.exports = {
  expirePendingReservations,
  startReservationExpiryScheduler,
  stopReservationExpiryScheduler
};