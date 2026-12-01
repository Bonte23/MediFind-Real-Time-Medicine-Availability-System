/**
 * MediFind Automated Integration & API Test Suite
 */

const http = require('http');
const app = require('../server');

const {
  initializeDatabase,
  query,
  queryOne,
  execute,
  transaction,
  closeDatabase
} = require('../config/db');

const {
  expirePendingReservations
} = require('../utils/reservationExpiry');

let server;
let baseUrl;

let patientToken;
let pharmToken;
let adminToken;
let pharmacyId;
let medicineId;
let inventoryId;
let reservationId;

function request(method, path, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, baseUrl);
    const options = {
      method: method.toUpperCase(),
      headers: {
        'Content-Type': 'application/json',
        ...headers
      }
    };

    const req = http.request(url, options, (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          resolve({ status: res.statusCode, headers: res.headers, body: json });
        } catch (e) {
          resolve({ status: res.statusCode, headers: res.headers, raw: data });
        }
      });
    });

    req.on('error', reject);

    if (body) {
      req.write(JSON.stringify(body));
    }
    req.end();
  });
}

async function runTests() {
  console.log('--- STARTING MEDIFIND AUTOMATED API TESTS ---');
  let passed = 0;
  let failed = 0;

  function assert(condition, testName) {
    if (condition) {
      console.log(`  ✓ PASS: ${testName}`);
      passed++;
    } else {
      console.error(`  ✗ FAIL: ${testName}`);
      failed++;
    }
  }

  try {
    process.env.NODE_ENV = 'test';
    await initializeDatabase();

    const paymentColumns = await query(
      "PRAGMA table_info(payments)"
    );

    assert(
      paymentColumns.some(column => column.name === 'payment_type'),
      'Payments table includes deposit and balance payment types'
    );

        // TEST: Database transaction rollback
        try {
          await transaction((tx) => {
            tx.execute(
              `INSERT INTO audit_logs (user_id, action, description)
               VALUES (NULL, ?, ?)`,
              ['TEST_ROLLBACK', 'MediFind transaction rollback test']
            );

            throw new Error('Force transaction rollback');
          });
        } catch (error) {
          // Expected: transaction should roll back.
        }

        const rollbackCheck = await queryOne(
          `SELECT COUNT(*) AS count
           FROM audit_logs
           WHERE action = ? AND description = ?`,
          ['TEST_ROLLBACK', 'MediFind transaction rollback test']
        );

        assert(
          Number(rollbackCheck.count) === 0,
          'Database transaction correctly rolls back failed operations'
        );

    await new Promise((resolve) => {
      server = app.listen(0, () => {
        const port = server.address().port;
        baseUrl = `http://localhost:${port}`;
        console.log(`Test server running on port ${port}`);
        resolve();
      });
    });

        // TEST FIXTURES: Create patient account
        const patientRegisterRes = await request('POST', '/api/auth/register', {
          full_name: 'MediFind Test Patient',
          email: 'patient@medifind.com',
          phone: '0700000001',
          password: 'Patient@123',
          role: 'patient'
        });

        assert(
          patientRegisterRes.status === 201,
          'TEST SETUP: Patient account created'
        );

        // TEST FIXTURES: Create pharmacist account and pharmacy
        const pharmacistRegisterRes = await request('POST', '/api/auth/register', {
          full_name: 'MediFind Test Pharmacist',
          email: 'pharmacist@medifind.com',
          phone: '0700000002',
          password: 'Pharm@123',
          role: 'pharmacist',
          pharmacy_name: 'MediFind Test Pharmacy',
          license_number: 'TEST-MEDIFIND-001',
          pharmacy_address: 'Test Road, Nairobi',
          pharmacy_county: 'Nairobi',
          pharmacy_city: 'Nairobi',
          pharmacy_latitude: -1.286389,
          pharmacy_longitude: 36.817223,
          pharmacy_phone: '0700000003'
        });

        assert(
          pharmacistRegisterRes.status === 201,
          'TEST SETUP: Pharmacist and pharmacy created'
        );

        // Approve the test pharmacy
        const testPharmacy = await queryOne(
          'SELECT pharmacy_id FROM pharmacies WHERE user_id = ?',
          [pharmacistRegisterRes.body.data.user_id]
        );

        pharmacyId = testPharmacy?.pharmacy_id;

        if (pharmacyId) {
          await execute(
            "UPDATE pharmacies SET approval_status = 'approved' WHERE pharmacy_id = ?",
            [pharmacyId]
          );
        }

        assert(!!pharmacyId, 'TEST SETUP: Test pharmacy approved');

    // TEST 1: Health Check
    const healthRes = await request('GET', '/api/health');
    assert(healthRes.status === 200 && healthRes.body.status === 'online', 'GET /api/health returns status online');

    // TEST 2: Patient Login
    const loginRes = await request('POST', '/api/auth/login', {
      email: 'patient@medifind.com',
      password: 'Patient@123'
    });
    assert(loginRes.status === 200 && loginRes.body.token, 'POST /api/auth/login returns valid JWT token for patient');
    patientToken = loginRes.body.token;

    // TEST 3: Pharmacist Login
    const pharmLoginRes = await request('POST', '/api/auth/login', {
      email: 'pharmacist@medifind.com',
      password: 'Pharm@123'
    });
    assert(pharmLoginRes.status === 200 && pharmLoginRes.body.user.role === 'pharmacist', 'POST /api/auth/login succeeds for pharmacist');
    pharmToken = pharmLoginRes.body.token;

        // TEST FIXTURE: Create medicine inventory
        const testMedicine = await queryOne(
          'SELECT medicine_id FROM medicines WHERE medicine_name LIKE ?',
          ['%Amoxicillin%']
        );

        medicineId = testMedicine?.medicine_id;

        assert(!!medicineId, 'TEST SETUP: Amoxicillin found in medicine catalogue');

        if (medicineId && pharmToken) {
          const inventoryCreateRes = await request('POST', '/api/inventory', {
            medicine_id: medicineId,
            quantity: 20,
            price: 150,
            batch_number: 'TEST-BATCH-001',
            expiry_date: '2030-12-31'
          }, {
            Authorization: `Bearer ${pharmToken}`
          });

          inventoryId = inventoryCreateRes.body.data?.inventory_id;

          assert(
            inventoryCreateRes.status === 201 && !!inventoryId,
            'TEST SETUP: Medicine added to pharmacy inventory'
          );
        }

    // TEST 4: Admin Login
    const adminLoginRes = await request('POST', '/api/auth/login', {
      email: 'admin@medifind.com',
      password: 'AdminSecurePassword2026!'
    });
    assert(adminLoginRes.status === 200 && adminLoginRes.body.user.role === 'admin', 'POST /api/auth/login succeeds for admin');
    adminToken = adminLoginRes.body.token;

    // TEST 5: Get Medicines Catalogue
    const medsRes = await request('GET', '/api/medicines?search=Amoxicillin');
    assert(medsRes.status === 200 && medsRes.body.data.length > 0, 'GET /api/medicines returns searched medicine');

    // TEST 6: Get Medicine Details with Stocking Pharmacies
    const medDetailRes = await request('GET', `/api/medicines/${medicineId}?user_lat=-1.286389&user_lng=36.817223`);
    assert(medDetailRes.status === 200 && medDetailRes.body.medicine.medicine_name.includes('Amoxicillin'), 'GET /api/medicines/1 returns medicine with distance');

    // TEST 7: Get Pharmacies with Geolocation Radius
    const pharmRes = await request('GET', '/api/pharmacies?user_lat=-1.286389&user_lng=36.817223');
    assert(pharmRes.status === 200 && pharmRes.body.data.length > 0, 'GET /api/pharmacies returns pharmacies sorted by distance');

    // TEST 8: Pharmacist Inventory Retrieval
    const invRes = await request('GET', '/api/inventory/my-inventory', null, {
      Authorization: `Bearer ${pharmToken}`
    });
    assert(
      invRes.status === 200 &&
      Array.isArray(invRes.body.data) &&
      invRes.body.data.length > 0,
      'GET /api/inventory/my-inventory returns pharmacy inventory items'
    );

    const availableItem = Array.isArray(invRes.body.data)
      ? invRes.body.data.find(i => i.available_stock > 0) || invRes.body.data[0]
      : null;

      if (availableItem) {

    // TEST 9: Create Reservation (Patient)
    const resCreateRes = await request('POST', '/api/reservations', {
      inventory_id: availableItem.inventory_id,
      quantity: 1,
      patient_notes: 'Urgent prescription test'
    }, {
      Authorization: `Bearer ${patientToken}`
    });
    assert(resCreateRes.status === 201 && resCreateRes.body.reservation?.reservation_code, 'POST /api/reservations creates reservation with code');
    reservationId = resCreateRes.body.reservation?.reservation_id;

    // TEST 9B: Reservation Stores Correct Deposit and Balance
const createdReservation = resCreateRes.body.reservation;

const expectedDeposit = Math.round(
  Number(createdReservation.total_price) * 0.5
);

const expectedBalance = Number(
  (Number(createdReservation.total_price) - expectedDeposit).toFixed(2)
);

assert(
  Number(createdReservation.deposit_amount) === expectedDeposit,
  'Reservation stores the correct 50% deposit'
);

assert(
  Number(createdReservation.balance_amount) === expectedBalance,
  'Reservation stores the correct remaining 50% balance'
);

// TEST 9C: Reservation Has a 10-Minute Payment Deadline
const expiryTime = new Date(createdReservation.expiry_time);
const currentTime = new Date();

const minutesUntilExpiry =
  (expiryTime.getTime() - currentTime.getTime()) / 60000;

assert(
  minutesUntilExpiry > 9 && minutesUntilExpiry <= 10,
  'Reservation payment deadline is approximately 10 minutes'
);

   // TEST 10: Unpaid Reservation Cannot Be Confirmed
const confirmRes = await request(
  'PUT',
  `/api/reservations/${reservationId}/status`,
  { status: 'Confirmed' },
  {
    Authorization: `Bearer ${pharmToken}`
  }
);

assert(
  confirmRes.status === 400,
  'Unpaid reservation cannot be confirmed by pharmacist'
);

// TEST 11: Unpaid Reservation Cannot Be Collected
const collectRes = await request(
  'PUT',
  `/api/reservations/${reservationId}/status`,
  { status: 'Collected' },
  {
    Authorization: `Bearer ${pharmToken}`
  }
);
assert(
  collectRes.status === 400,
  'Unpaid reservation cannot be marked as collected'
);

 // TEST 11D: M-Pesa payment endpoint validation
 const originalFetch = global.fetch;
 const originalMpesaEnv = {
   MPESA_CONSUMER_KEY: process.env.MPESA_CONSUMER_KEY,
   MPESA_CONSUMER_SECRET: process.env.MPESA_CONSUMER_SECRET,
   MPESA_SHORTCODE: process.env.MPESA_SHORTCODE,
   MPESA_PASSKEY: process.env.MPESA_PASSKEY,
   MPESA_CALLBACK_URL: process.env.MPESA_CALLBACK_URL
 };

 process.env.MPESA_CONSUMER_KEY = 'test-consumer-key';
 process.env.MPESA_CONSUMER_SECRET = 'test-consumer-secret';
 process.env.MPESA_SHORTCODE = '174379';
 process.env.MPESA_PASSKEY = 'test-passkey';
 process.env.MPESA_CALLBACK_URL =
   'https://example.com/api/payments/callback';

 try {
   // Invalid phone number must be rejected before contacting Safaricom.
   const invalidPhoneRes = await request(
     'POST',
     `/api/payments/deposit/${reservationId}`,
     { phoneNumber: '12345' },
     { Authorization: `Bearer ${patientToken}` }
   );

   assert(
     invalidPhoneRes.status === 400,
     'M-Pesa deposit rejects an invalid Kenyan phone number'
   );

   // Restore the original callback setting to test missing configuration.
   delete process.env.MPESA_CALLBACK_URL;

   const missingCallbackRes = await request(
     'POST',
     `/api/payments/deposit/${reservationId}`,
     { phoneNumber: '0712345678' },
     { Authorization: `Bearer ${patientToken}` }
   );

   assert(
     missingCallbackRes.status === 503,
     'M-Pesa deposit rejects missing callback URL configuration'
   );
 } finally {
   global.fetch = originalFetch;

   for (const [key, value] of Object.entries(originalMpesaEnv)) {
     if (value === undefined) {
       delete process.env[key];
     } else {
       process.env[key] = value;
     }
   }
 }

 const stkOriginalFetch = global.fetch;
 const stkOriginalEnv = {
   MPESA_CONSUMER_KEY: process.env.MPESA_CONSUMER_KEY,
   MPESA_CONSUMER_SECRET: process.env.MPESA_CONSUMER_SECRET,
   MPESA_SHORTCODE: process.env.MPESA_SHORTCODE,
   MPESA_PASSKEY: process.env.MPESA_PASSKEY,
   MPESA_CALLBACK_URL: process.env.MPESA_CALLBACK_URL
 };

 try {

    // TEST 11E: Successful mocked M-Pesa STK Push
    global.fetch = async (url, options = {}) => {
      if (String(url).includes('/oauth/v1/generate')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            access_token: 'test-access-token',
            expires_in: '3599'
          })
        };
      }

      if (String(url).includes('/mpesa/stkpush/v1/processrequest')) {
        const payload = JSON.parse(options.body);

        assert(
          payload.PhoneNumber === '254712345678',
          'M-Pesa STK Push uses normalized Kenyan phone number'
        );

        assert(
          payload.CallBackURL === process.env.MPESA_CALLBACK_URL,
          'M-Pesa STK Push includes configured callback URL'
        );

        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            ResponseCode: '0',
            CheckoutRequestID: 'ws_CO_TEST_001',
            MerchantRequestID: 'test-merchant-001',
            CustomerMessage: 'Success. Request accepted for processing.'
          })
        };
      }

      throw new Error(`Unexpected mocked fetch URL: ${url}`);
    };

    process.env.MPESA_CONSUMER_KEY = 'test-consumer-key';
    process.env.MPESA_CONSUMER_SECRET = 'test-consumer-secret';
    process.env.MPESA_SHORTCODE = '174379';
    process.env.MPESA_PASSKEY = 'test-passkey';
    process.env.MPESA_CALLBACK_URL =
      'https://example.com/api/payments/callback';

    const stkPushRes = await request(
      'POST',
      `/api/payments/deposit/${reservationId}`,
      { phoneNumber: '0712345678' },
      { Authorization: `Bearer ${patientToken}` }
    );

    assert(
      stkPushRes.status === 202 &&
      stkPushRes.body.status === 'Pending' &&
      !!stkPushRes.body.paymentId,
      'M-Pesa deposit initiates successfully with mocked STK Push'
    );

    const pendingPayment = await queryOne(
      `SELECT status, checkout_request_id, merchant_request_id
       FROM payments
       WHERE payment_id = ?`,
      [stkPushRes.body.paymentId]
    );

    assert(
      pendingPayment?.status === 'Pending' &&
      pendingPayment.checkout_request_id === 'ws_CO_TEST_001' &&
      pendingPayment.merchant_request_id === 'test-merchant-001',
      'Accepted STK Push is stored as Pending, not Paid'
    );

  } finally {
    global.fetch = stkOriginalFetch;

    for (const [key, value] of Object.entries(stkOriginalEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }


    // TEST 11F: Successful M-Pesa callback and independent STK verification
    const callbackOriginalFetch = global.fetch;
    const callbackOriginalEnv = {
      MPESA_SHORTCODE: process.env.MPESA_SHORTCODE,
      MPESA_PASSKEY: process.env.MPESA_PASSKEY
    };

    try {
      process.env.MPESA_SHORTCODE = '174379';
      process.env.MPESA_PASSKEY = 'test-passkey';

      const callbackPayment = await queryOne(
        `SELECT amount, phone_number
         FROM payments
         WHERE checkout_request_id = ?`,
        ['ws_CO_TEST_001']
      );

      let stkQueryCalls = 0;

      global.fetch = async (url, options = {}) => {
        if (String(url).includes('/mpesa/stkpushquery/v1/query')) {
          stkQueryCalls++;

          const payload = JSON.parse(options.body);

          assert(
            payload.CheckoutRequestID === 'ws_CO_TEST_001',
            'Independent STK query uses the correct checkout request ID'
          );

          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({
              ResponseCode: '0',
              ResultCode: '0',
              ResultDesc: 'The service request is processed successfully.',
              CheckoutRequestID: 'ws_CO_TEST_001',
              MerchantRequestID: 'test-merchant-001'
            })
          };
        }

        throw new Error(`Unexpected callback test URL: ${url}`);
      };

      const callbackRes = await request(
        'POST',
        '/api/payments/callback',
        {
          Body: {
            stkCallback: {
              MerchantRequestID: 'test-merchant-001',
              CheckoutRequestID: 'ws_CO_TEST_001',
              ResultCode: 0,
              ResultDesc: 'The service request is processed successfully.',
              CallbackMetadata: {
                Item: [
                  {
                    Name: 'Amount',
                    Value: Number(callbackPayment.amount)
                  },
                  {
                    Name: 'MpesaReceiptNumber',
                    Value: 'TEST123456'
                  },
                  {
                    Name: 'PhoneNumber',
                    Value: 254712345678
                  }
                ]
              }
            }
          }
        }
      );

      assert(
        callbackRes.status === 200 &&
        callbackRes.body.ResultCode === 0,
        'Successful M-Pesa callback is acknowledged'
      );

      assert(
        stkQueryCalls === 1,
        'Successful callback triggers independent STK verification'
      );

      const paidPayment = await queryOne(
        `SELECT status, mpesa_receipt_number
         FROM payments
         WHERE checkout_request_id = ?`,
        ['ws_CO_TEST_001']
      );

      assert(
        paidPayment?.status === 'Paid' &&
        paidPayment.mpesa_receipt_number === 'TEST123456',
        'Verified M-Pesa callback records payment as Paid'
      );

      const confirmedReservation = await queryOne(
        `SELECT status, deposit_paid_at,
                collection_code_hash, collection_code_expires_at
         FROM reservations
         WHERE reservation_id = ?`,
        [reservationId]
      );

      assert(
        confirmedReservation?.status === 'Confirmed' &&
        !!confirmedReservation.deposit_paid_at,
        'Verified deposit confirms the reservation'
      );

      assert(
        !!confirmedReservation.collection_code_hash &&
        !!confirmedReservation.collection_code_expires_at,
        'Verified deposit generates a protected collection code'
      );

  // TEST 11G: Duplicate M-Pesa callback is safely ignored
  const notificationsBeforeDuplicate = await queryOne(
    `SELECT COUNT(*) AS count
     FROM notifications
     WHERE user_id = ?`,
    [patientRegisterRes.body.user.user_id]
  );

  const duplicateCallbackRes = await request(
    'POST',
    '/api/payments/callback',
    {
      Body: {
        stkCallback: {
          MerchantRequestID: 'test-merchant-001',
          CheckoutRequestID: 'ws_CO_TEST_001',
          ResultCode: 0,
          ResultDesc: 'The service request is processed successfully.',
          CallbackMetadata: {
            Item: [
              {
                Name: 'Amount',
                Value: Number(callbackPayment.amount)
              },
              {
                Name: 'MpesaReceiptNumber',
                Value: 'TEST123456'
              },
              {
                Name: 'PhoneNumber',
                Value: 254712345678
              }
            ]
          }
        }
      }
    }
  );

  assert(
    duplicateCallbackRes.status === 200 &&
    duplicateCallbackRes.body.ResultDesc === 'Payment already processed.',
    'Duplicate M-Pesa callback is acknowledged without reprocessing'
  );

  assert(
    stkQueryCalls === 1,
    'Duplicate callback does not trigger another STK query'
  );

  const notificationsAfterDuplicate = await queryOne(
    `SELECT COUNT(*) AS count
     FROM notifications
     WHERE user_id = ?`,
     [patientRegisterRes.body.user.user_id]
  );

  assert(
    Number(notificationsAfterDuplicate.count) ===
      Number(notificationsBeforeDuplicate.count),
    'Duplicate callback does not create another notification'
  );

    } finally {
      global.fetch = callbackOriginalFetch;

      for (const [key, value] of Object.entries(callbackOriginalEnv)) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    }





// TEST 11B: Expired Unpaid Reservation Releases Stock

const expiryReservationRes = await request(
  'POST',
  '/api/reservations',
  {
    inventory_id: availableItem.inventory_id,
    quantity: 1,
    patient_notes: 'Unpaid reservation expiry test'
  },
  {
    Authorization: `Bearer ${patientToken}`
  }
);

assert(
  expiryReservationRes.status === 201 &&
  !!expiryReservationRes.body.reservation?.reservation_id,
  'TEST SETUP: Separate unpaid reservation created for expiry test'
);

const expiryReservationId =
  expiryReservationRes.body.reservation.reservation_id;

const stockBeforeExpiry = await queryOne(
  `SELECT reserved_quantity
   FROM inventory
   WHERE inventory_id = ?`,
  [availableItem.inventory_id]
);

await execute(
  `UPDATE reservations
   SET expiry_time = datetime('now', 'localtime', '-1 minute')
   WHERE reservation_id = ?`,
   [expiryReservationId]
);

await expirePendingReservations();

const expiredReservation = await queryOne(
  `SELECT status
   FROM reservations
   WHERE reservation_id = ?`,
   [expiryReservationId]
);

const stockAfterExpiry = await queryOne(
  `SELECT reserved_quantity
   FROM inventory
   WHERE inventory_id = ?`,
  [availableItem.inventory_id]
);

assert(
  expiredReservation.status === 'Expired',
  'Unpaid reservation expires after its payment deadline'
);

assert(
  Number(stockAfterExpiry.reserved_quantity) ===
    Number(stockBeforeExpiry.reserved_quantity) - 1,
  'Expired reservation releases its reserved stock'
);

// TEST 11C: Running Expiry Again Does Not Release Stock Twice
await expirePendingReservations();

const stockAfterSecondExpiry = await queryOne(
  `SELECT reserved_quantity
   FROM inventory
   WHERE inventory_id = ?`,
  [availableItem.inventory_id]
);

assert(
  Number(stockAfterSecondExpiry.reserved_quantity) ===
    Number(stockAfterExpiry.reserved_quantity),
  'Repeated expiry processing does not release stock twice'
);

    }


    // TEST 12: Admin Dashboard Statistics
    const adminDashRes = await request('GET', '/api/admin/dashboard', null, {
      Authorization: `Bearer ${adminToken}`
    });
    assert(adminDashRes.status === 200 && adminDashRes.body.stats.total_users > 0, 'GET /api/admin/dashboard returns dynamic database KPIs');

    // TEST 13: Patient Notifications
    const notifRes = await request('GET', '/api/notifications', null, {
      Authorization: `Bearer ${patientToken}`
    });
    assert(notifRes.status === 200 && Array.isArray(notifRes.body.data), 'GET /api/notifications returns user notification array');

    // TEST 14: Submit Patient Complaint
    const compRes = await request('POST', '/api/complaints', {
      pharmacy_id: pharmacyId,
      subject: 'Test Complaint',
      description: 'Testing complaint workflow'
    }, {
      Authorization: `Bearer ${patientToken}`
    });
    assert(compRes.status === 201 && compRes.body.data.complaint_id, 'POST /api/complaints creates complaint');

    console.log(`\n========================================`);
    console.log(` TEST SUMMARY: ${passed} Passed, ${failed} Failed`);
    console.log(`========================================`);

    server.close();
    process.exit(failed > 0 ? 1 : 0);
  } catch (err) {
    console.error('Test execution failed:', err);
    if (server) server.close();
    process.exit(1);
  }
}

runTests();
