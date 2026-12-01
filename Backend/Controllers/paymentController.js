const crypto = require('crypto');
const db = require('../config/db');
const {
  initiateStkPush,
  queryStkPush,
  normalizePhoneNumber
} = require('../utils/mpesa');
const { logAudit } = require('../utils/logger');

/**
 * Generate a cryptographically secure six-digit collection code.
 */
function generateCollectionCode() {
    return crypto.randomInt(100000, 1000000).toString();
  }

  /**
   * Store only the SHA-256 hash of the collection code.
   */
  function hashCollectionCode(code) {
    return crypto
      .createHash('sha256')
      .update(code)
      .digest('hex');
  }

  /**
   * Extract named values from Safaricom callback metadata.
   */
  function extractCallbackMetadata(metadata) {
    const items = metadata?.Item;

    if (!Array.isArray(items)) return {};

    return Object.fromEntries(
      items
        .filter(item => item && item.Name)
        .map(item => [item.Name, item.Value])
    );
  }

/**
 * Finalize a Safaricom-verified payment safely.
 * Supports both MySQL and SQLite transactions.
 */
async function finalizeVerifiedPayment(payment, details) {
  const isDeposit = payment.payment_type === 'deposit';

  const collectionCode = isDeposit
    ? generateCollectionCode()
    : null;

  const codeExpiresAt = collectionCode
    ? new Date(Date.now() + 24 * 60 * 60 * 1000)
        .toISOString()
        .slice(0, 19)
        .replace('T', ' ')
    : null;

  const finalizeMysql = async (tx) => {
    const currentPayment = await tx.queryOne(
      `SELECT payment_id, status
       FROM payments
       WHERE payment_id = ?
       FOR UPDATE`,
      [payment.payment_id]
    );

    if (!currentPayment || currentPayment.status !== 'Pending') {
      return false;
    }

    const reservation = await tx.queryOne(
      `SELECT reservation_id, user_id, status
       FROM reservations
       WHERE reservation_id = ?
       FOR UPDATE`,
      [payment.reservation_id]
    );

    if (
      !reservation ||
      (isDeposit && reservation.status !== 'Pending') ||
      (!isDeposit && reservation.status !== 'Confirmed')
    ) {
      return false;
    }

    const paymentUpdate = await tx.execute(
      `UPDATE payments
       SET status = 'Paid',
           mpesa_receipt_number = ?,
           result_code = '0',
           result_description = ?,
           callback_payload = ?,
           updated_at = CURRENT_TIMESTAMP
       WHERE payment_id = ? AND status = 'Pending'`,
      [
        details.receiptNumber,
        details.resultDescription,
        details.callbackPayload,
        payment.payment_id
      ]
    );

    if (paymentUpdate.affectedRows !== 1) {
      throw new Error('Payment could not be finalized.');
    }

    if (isDeposit) {
      const reservationUpdate = await tx.execute(
        `UPDATE reservations
         SET status = 'Confirmed',
             deposit_paid_at = CURRENT_TIMESTAMP,
             collection_code_hash = ?,
             collection_code_expires_at = ?,
             updated_at = CURRENT_TIMESTAMP
         WHERE reservation_id = ?
           AND status = 'Pending'
           AND deposit_paid_at IS NULL`,
        [
          hashCollectionCode(collectionCode),
          codeExpiresAt,
          payment.reservation_id
        ]
      );

      if (reservationUpdate.affectedRows !== 1) {
        throw new Error('Reservation could not be confirmed.');
      }

      await tx.execute(
        `INSERT INTO notifications
         (user_id, title, message, type, link)
         VALUES (?, ?, ?, ?, ?)`,
        [
          reservation.user_id,
          'Deposit Payment Confirmed',
          `Your deposit has been received. Your collection code is ${collectionCode}. Keep it private and present it at the pharmacy within 24 hours.`,
          'reservation',
          '/patient/reservations'
        ]
      );
    }

    return true;
  };

  const finalizeSqlite = (tx) => {
    const currentPayment = tx.queryOne(
      `SELECT payment_id, status
       FROM payments
       WHERE payment_id = ?`,
      [payment.payment_id]
    );

    if (!currentPayment || currentPayment.status !== 'Pending') {
      return false;
    }

    const reservation = tx.queryOne(
      `SELECT reservation_id, user_id, status
       FROM reservations
       WHERE reservation_id = ?`,
      [payment.reservation_id]
    );

    if (
      !reservation ||
      (isDeposit && reservation.status !== 'Pending') ||
      (!isDeposit && reservation.status !== 'Confirmed')
    ) {
      return false;
    }

    const paymentUpdate = tx.execute(
      `UPDATE payments
       SET status = 'Paid',
           mpesa_receipt_number = ?,
           result_code = '0',
           result_description = ?,
           callback_payload = ?,
           updated_at = CURRENT_TIMESTAMP
       WHERE payment_id = ? AND status = 'Pending'`,
      [
        details.receiptNumber,
        details.resultDescription,
        details.callbackPayload,
        payment.payment_id
      ]
    );

    if (paymentUpdate.affectedRows !== 1) {
      throw new Error('Payment could not be finalized.');
    }

    if (isDeposit) {
      const reservationUpdate = tx.execute(
        `UPDATE reservations
         SET status = 'Confirmed',
             deposit_paid_at = CURRENT_TIMESTAMP,
             collection_code_hash = ?,
             collection_code_expires_at = ?,
             updated_at = CURRENT_TIMESTAMP
         WHERE reservation_id = ?
           AND status = 'Pending'
           AND deposit_paid_at IS NULL`,
        [
          hashCollectionCode(collectionCode),
          codeExpiresAt,
          payment.reservation_id
        ]
      );

      if (reservationUpdate.affectedRows !== 1) {
        throw new Error('Reservation could not be confirmed.');
      }

      tx.execute(
        `INSERT INTO notifications
         (user_id, title, message, type, link)
         VALUES (?, ?, ?, ?, ?)`,
        [
          reservation.user_id,
          'Deposit Payment Confirmed',
          `Your deposit has been received. Your collection code is ${collectionCode}. Keep it private and present it at the pharmacy within 24 hours.`,
          'reservation',
          '/patient/reservations'
        ]
      );
    }

    return true;
  };

  if (db.getDbType() === 'mysql') {
    return db.transaction(finalizeMysql);
  }

  return db.transaction(finalizeSqlite);
}

/**
 * Initiate a deposit or balance payment.
 *
 * An accepted STK Push is NOT proof of payment.
 * The reservation is updated only after a verified callback.
 */
async function initiatePayment(req, res, next, paymentType) {
  try {
    const reservationId = Number(req.params.reservationId);
    const userId = req.user.user_id;
    const phoneNumber = req.body.phoneNumber || req.user.phone;
    let normalizedPhone;

try {
  normalizedPhone = normalizePhoneNumber(phoneNumber);
} catch (error) {
  return res.status(400).json({
    message: error.message
  });
}

    if (
      !Number.isSafeInteger(reservationId) ||
      reservationId <= 0
    ) {
      return res.status(400).json({
        message: 'Invalid reservation ID.'
      });
    }

    const reservation = await db.queryOne(
      `SELECT reservation_id, user_id, reservation_code,
              status, total_price, deposit_amount, balance_amount
       FROM reservations
       WHERE reservation_id = ? AND user_id = ?`,
      [reservationId, userId]
    );

    if (!reservation) {
      return res.status(404).json({
        message: 'Reservation not found.'
      });
    }

    if (reservation.status !== 'Pending' &&
        !(paymentType === 'balance' && reservation.status === 'Confirmed')) {
      return res.status(400).json({
        message: 'This reservation is not eligible for this payment.'
      });
    }

    const amount = Number(
      paymentType === 'deposit'
        ? reservation.deposit_amount
        : reservation.balance_amount
    );

    if (!Number.isSafeInteger(amount) || amount <= 0) {
      return res.status(400).json({
        message: 'The payment amount must be a positive whole number of KSh.'
      });
    }

    const existingPayment = await db.queryOne(
      `SELECT payment_id
       FROM payments
       WHERE reservation_id = ?
         AND payment_type = ?
         AND status = 'Pending'`,
      [reservationId, paymentType]
    );

    if (existingPayment) {
      return res.status(409).json({
        message: 'A payment request is already pending for this reservation.'
      });
    }

    const callbackUrl = process.env.MPESA_CALLBACK_URL;

    if (!callbackUrl) {
      return res.status(503).json({
        message: 'M-Pesa callback URL is not configured.'
      });
    }

    // The payment record is created before contacting Safaricom.
    const payment = await db.execute(
      `INSERT INTO payments
        (reservation_id, payment_type, phone_number, amount, currency, status)
       VALUES (?, ?, ?, ?, 'KES', 'Pending')`,
       [reservationId, paymentType, normalizedPhone, amount]
    );

    let stkResponse;

try {
  stkResponse = await initiateStkPush({
        phoneNumber: normalizedPhone,
      amount,
      accountReference: `MF${reservationId}`,
      transactionDesc: paymentType === 'deposit'
        ? 'MediFind deposit'
        : 'MediFind balance',
      callbackUrl
    });

} catch (stkError) {
    await db.execute(
      `UPDATE payments
       SET status = 'Failed',
           result_description = ?
       WHERE payment_id = ? AND status = 'Pending'`,
      [stkError.message, payment.insertId]
    );

    throw stkError;
  }

    await db.execute(
      `UPDATE payments
       SET checkout_request_id = ?,
           merchant_request_id = ?
       WHERE payment_id = ?`,
      [
        stkResponse.checkoutRequestId,
        stkResponse.merchantRequestId,
        payment.insertId
      ]
    );

    await logAudit(
      userId,
      'MPESA_PAYMENT_INITIATED',
      `Initiated ${paymentType} payment for reservation ${reservationId}`
    );

    return res.status(202).json({
      message: stkResponse.customerMessage ||
        'Payment request sent. Check your phone and enter your M-Pesa PIN.',
      paymentId: payment.insertId,
      paymentType,
      amount,
      currency: 'KES',
      status: 'Pending'
    });
  } catch (error) {
    next(error);
  }
}

/**
 * Process Safaricom STK Push callback.
 * Payment verification and reservation updates will be handled here.
 */

async function handleMpesaCallback(req, res) {
    try {
      const callback = req.body?.Body?.stkCallback;

      if (!callback) {
        console.error('[MPESA CALLBACK] Invalid callback structure.');

        return res.status(400).json({
          ResultCode: 1,
          ResultDesc: 'Invalid callback structure.'
        });
      }

      const {
        MerchantRequestID,
        CheckoutRequestID,
        ResultCode,
        ResultDesc
      } = callback;

      if (!MerchantRequestID || !CheckoutRequestID ||
          ResultCode === undefined || ResultCode === null) {
        console.error('[MPESA CALLBACK] Missing callback fields.');

        return res.status(400).json({
          ResultCode: 1,
          ResultDesc: 'Missing callback fields.'
        });
      }

      const payment = await db.queryOne(
        `SELECT payment_id, reservation_id, payment_type,
                merchant_request_id, phone_number, amount, status
         FROM payments
         WHERE checkout_request_id = ?`,
        [CheckoutRequestID]
      );

      if (!payment) {
        console.error(
          '[MPESA CALLBACK] No matching payment:',
          CheckoutRequestID
        );

        return res.status(200).json({
          ResultCode: 0,
          ResultDesc: 'Callback received.'
        });
      }

      if (payment.status === 'Paid') {
        return res.status(200).json({
          ResultCode: 0,
          ResultDesc: 'Payment already processed.'
        });
      }

      if (payment.status !== 'Pending') {
        return res.status(200).json({
          ResultCode: 0,
          ResultDesc: 'Payment is no longer pending.'
        });
      }

      if (Number(ResultCode) !== 0) {
        await db.execute(
          `UPDATE payments
           SET status = 'Failed',
               result_code = ?,
               result_description = ?,
               callback_payload = ?,
               updated_at = CURRENT_TIMESTAMP
           WHERE payment_id = ? AND status = 'Pending'`,
          [
            String(ResultCode),
            ResultDesc || 'M-Pesa payment failed.',
            JSON.stringify(req.body),
            payment.payment_id
          ]
        );

        return res.status(200).json({
          ResultCode: 0,
          ResultDesc: 'Payment failure recorded.'
        });
      }

      const metadata = extractCallbackMetadata(
        callback.CallbackMetadata
      );

      const callbackAmount = Number(metadata.Amount);
      const receiptNumber = metadata.MpesaReceiptNumber;
      let callbackPhone;

      try {
        callbackPhone = normalizePhoneNumber(metadata.PhoneNumber);
      } catch (error) {
        callbackPhone = null;
      }

      if (
        !Number.isFinite(callbackAmount) ||
        callbackAmount !== Number(payment.amount) ||
        !receiptNumber ||
        !callbackPhone ||
        callbackPhone !== payment.phone_number
      ) {
        console.error(
          '[MPESA CALLBACK] Payment metadata validation failed.',
          CheckoutRequestID
        );

        return res.status(200).json({
          ResultCode: 0,
          ResultDesc: 'Callback received for verification.'
        });
      }

      if (payment.merchant_request_id !== MerchantRequestID) {
        console.error('[MPESA CALLBACK] Merchant request mismatch.');

        return res.status(200).json({
          ResultCode: 0,
          ResultDesc: 'Callback received.'
        });
      }

        // Verify the transaction directly with Safaricom.
        let queryResult;

        try {
          queryResult = await queryStkPush(CheckoutRequestID);
        } catch (queryError) {
          console.error(
            '[MPESA STK QUERY ERROR]:',
            queryError.message
          );

          return res.status(200).json({
            ResultCode: 0,
            ResultDesc: 'Callback received. Payment verification is pending.'
          });
        }

        if (
          String(queryResult.ResponseCode) !== '0' ||
          String(queryResult.ResultCode) !== '0' ||
          queryResult.CheckoutRequestID !== CheckoutRequestID ||
          queryResult.MerchantRequestID !== MerchantRequestID
        ) {
          console.error(
            '[MPESA STK QUERY] Payment not independently verified.',
            CheckoutRequestID,
            queryResult.ResultCode,
            queryResult.ResultDesc
          );

          return res.status(200).json({
            ResultCode: 0,
            ResultDesc: 'Payment verification is pending.'
          });
        }

        const finalized = await finalizeVerifiedPayment(payment, {
          receiptNumber,
          resultDescription: ResultDesc || 'Payment completed successfully.',
          callbackPayload: JSON.stringify(req.body)
        });

        if (!finalized) {
          console.warn(
            '[MPESA CALLBACK] Payment was verified but reservation state prevented finalization:',
            payment.payment_id
          );

          return res.status(200).json({
            ResultCode: 0,
            ResultDesc: 'Payment verified; reservation requires reconciliation.'
          });
        }

        console.log(
          '[MPESA CALLBACK] Payment finalized:',
          CheckoutRequestID
        );

        return res.status(200).json({
          ResultCode: 0,
          ResultDesc: 'Payment verified and recorded.'
        });

    } catch (error) {
      console.error('[MPESA CALLBACK ERROR]:', error.message);

      return res.status(500).json({
        ResultCode: 1,
        ResultDesc: 'Callback processing error.'
      });
    }
  }

/**
 * Get payment history for a patient's reservation.
 */
async function getReservationPayments(req, res) {
  try {
    const reservationId = Number(req.params.reservationId);
    const userId = req.user.user_id;

    if (!Number.isInteger(reservationId) || reservationId <= 0) {
      return res.status(400).json({
        message: 'Invalid reservation ID.'
      });
    }

    // Confirm that this reservation belongs to the logged-in patient.
    const reservation = await db.queryOne(
      `SELECT reservation_id
       FROM reservations
       WHERE reservation_id = ? AND user_id = ?`,
      [reservationId, userId]
    );

    if (!reservation) {
      return res.status(404).json({
        message: 'Reservation not found.'
      });
    }

    // Return safe payment details only.
    const payments = await db.query(
      `SELECT
         payment_id,
         payment_type,
         amount,
         currency,
         status,
         mpesa_receipt_number,
         created_at,
         updated_at
       FROM payments
       WHERE reservation_id = ?
       ORDER BY created_at DESC`,
      [reservationId]
    );

    return res.status(200).json({
      payments
    });

  } catch (error) {
    console.error('[PAYMENT HISTORY ERROR]:', error.message);

    return res.status(500).json({
      message: 'Unable to retrieve payment history.'
    });
  }
}

exports.initiateDepositPayment = (req, res, next) =>
  initiatePayment(req, res, next, 'deposit');

exports.handleMpesaCallback = handleMpesaCallback;
exports.getReservationPayments = getReservationPayments;

exports.initiateBalancePayment = (req, res, next) =>
  initiatePayment(req, res, next, 'balance');
