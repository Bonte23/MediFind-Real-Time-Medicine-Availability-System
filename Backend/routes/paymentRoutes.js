const express = require('express');
const router = express.Router();

const {
  authenticate,
  authorize
} = require('../middleware/auth');

const {
  initiateDepositPayment,
  initiateBalancePayment,
  handleMpesaCallback,
  getReservationPayments
} = require('../Controllers/paymentController');

// Safaricom callback — public endpoint (no JWT authentication).
router.post('/callback', handleMpesaCallback);

// Patient payment endpoints — authentication required.
router.post(
  '/deposit/:reservationId',
  authenticate,
  authorize('patient'),
  initiateDepositPayment
);

router.post(
  '/balance/:reservationId',
  authenticate,
  authorize('patient'),
  initiateBalancePayment
);

// View payment history for a reservation.
router.get(
  '/reservation/:reservationId',
  authenticate,
  authorize('patient'),
  getReservationPayments
);

module.exports = router;