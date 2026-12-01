

const BASE_URL =
  process.env.MPESA_ENV === 'production'
    ? 'https://api.safaricom.co.ke'
    : 'https://sandbox.safaricom.co.ke';

let cachedAccessToken = null;
let tokenExpiresAt = 0;

/**
 * Obtain and cache a Safaricom Daraja OAuth access token.
 */
async function getAccessToken() {
  if (
    cachedAccessToken &&
    Date.now() < tokenExpiresAt
  ) {
    return cachedAccessToken;
  }

  const consumerKey = process.env.MPESA_CONSUMER_KEY;
  const consumerSecret = process.env.MPESA_CONSUMER_SECRET;

  if (!consumerKey || !consumerSecret) {
    throw new Error('M-Pesa API credentials are not configured.');
  }

  const credentials = Buffer.from(
    `${consumerKey}:${consumerSecret}`
  ).toString('base64');

  const response = await fetch(
    `${BASE_URL}/oauth/v1/generate?grant_type=client_credentials`,
    {
      method: 'GET',
      headers: {
        Authorization: `Basic ${credentials}`
      },
      signal: AbortSignal.timeout(15000)
    }
  );

  const responseText = await response.text();
let data;

try {
  data = responseText ? JSON.parse(responseText) : {};
} catch {
  throw new Error(
    `Safaricom returned an invalid response (HTTP ${response.status}).`
  );
}

  if (!response.ok || !data.access_token) {
    throw new Error(
      data.errorMessage || 'Failed to authenticate with Safaricom.'
    );
  }

  cachedAccessToken = data.access_token;

  const expiresIn = Number(data.expires_in || 3599);

  // Refresh the token 60 seconds before expiry.
  tokenExpiresAt =
    Date.now() + Math.max(expiresIn - 60, 60) * 1000;

  return cachedAccessToken;
}

/**
 * Generate a Nairobi-local Daraja timestamp.
 */
function generateTimestamp() {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Nairobi',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(new Date());

  const values = {};

  for (const part of parts) {
    if (part.type !== 'literal') {
      values[part.type] = part.value;
    }
  }

  return (
    values.year +
    values.month +
    values.day +
    values.hour +
    values.minute +
    values.second
  );
}

/**
 * Normalize Kenyan phone numbers to 254XXXXXXXXX.
 */
function normalizePhoneNumber(phone) {
  let normalized = String(phone || '').replace(/\D/g, '');

  if (normalized.startsWith('0')) {
    normalized = `254${normalized.slice(1)}`;
  } else if (normalized.startsWith('7') || normalized.startsWith('1')) {
    normalized = `254${normalized}`;
  }

  if (!/^254[17]\d{8}$/.test(normalized)) {
    throw new Error('Please provide a valid Kenyan M-Pesa phone number.');
  }

  return normalized;
}

/**
 * Initiate an M-Pesa Express STK Push.
 */
async function initiateStkPush({
  phoneNumber,
  amount,
  accountReference,
  transactionDesc,
  callbackUrl
}) {
  const shortcode = process.env.MPESA_SHORTCODE;
  const passkey = process.env.MPESA_PASSKEY;

  if (!shortcode || !passkey) {
    throw new Error('M-Pesa shortcode or passkey is missing.');
  }

  if (!callbackUrl || !callbackUrl.startsWith('https://')) {
    throw new Error('A valid public HTTPS callback URL is required.');
  }

  const paymentAmount = Number(amount);

  if (
    !Number.isSafeInteger(paymentAmount) ||
    paymentAmount <= 0
  ) {
    throw new Error('M-Pesa payment amount must be a positive whole number.');
  }

  const phone = normalizePhoneNumber(phoneNumber);
  const timestamp = generateTimestamp();

  const password = Buffer.from(
    `${shortcode}${passkey}${timestamp}`
  ).toString('base64');

  const accessToken = await getAccessToken();

  const payload = {
    BusinessShortCode: shortcode,
    Password: password,
    Timestamp: timestamp,
    TransactionType: 'CustomerPayBillOnline',
    Amount: paymentAmount,
    PartyA: phone,
    PartyB: shortcode,
    PhoneNumber: phone,
    CallBackURL: callbackUrl,
    AccountReference: String(accountReference).slice(0, 12),
    TransactionDesc: String(
      transactionDesc || 'MediFind payment'
    ).slice(0, 13)
  };

  const response = await fetch(
    `${BASE_URL}/mpesa/stkpush/v1/processrequest`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(20000)
    }
  );

  const responseText = await response.text();
let data;

try {
  data = responseText ? JSON.parse(responseText) : {};
} catch {
  throw new Error(
    `Safaricom returned an invalid response (HTTP ${response.status}).`
  );
}

  if (!response.ok || data.ResponseCode !== '0') {
    throw new Error(
      data.errorMessage ||
      data.ResponseDescription ||
      'Safaricom rejected the STK Push request.'
    );
  }

  return {
    merchantRequestId: data.MerchantRequestID,
    checkoutRequestId: data.CheckoutRequestID,
    responseCode: data.ResponseCode,
    responseDescription: data.ResponseDescription,
    customerMessage: data.CustomerMessage
  };
}

/**
 * Query Safaricom to verify an STK Push transaction.
 */
async function queryStkPush(checkoutRequestId) {
    const shortcode = process.env.MPESA_SHORTCODE;
    const passkey = process.env.MPESA_PASSKEY;

    if (!shortcode || !passkey) {
      throw new Error('M-Pesa shortcode or passkey is missing.');
    }

    if (!checkoutRequestId) {
      throw new Error('Checkout request ID is required.');
    }

    const timestamp = generateTimestamp();

    const password = Buffer.from(
      `${shortcode}${passkey}${timestamp}`
    ).toString('base64');

    const accessToken = await getAccessToken();

    const response = await fetch(
      `${BASE_URL}/mpesa/stkpushquery/v1/query`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          BusinessShortCode: shortcode,
          Password: password,
          Timestamp: timestamp,
          CheckoutRequestID: checkoutRequestId
        }),
        signal: AbortSignal.timeout(20000)
      }
    );

    const responseText = await response.text();
let data;

try {
  data = responseText ? JSON.parse(responseText) : {};
} catch {
  throw new Error(
    `Safaricom returned an invalid response (HTTP ${response.status}).`
  );
}

    if (!response.ok) {
      throw new Error(
        data.errorMessage ||
        data.errorDescription ||
        'Safaricom STK Query failed.'
      );
    }

    return data;
  }

  module.exports = {
    getAccessToken,
    initiateStkPush,
    queryStkPush,
    normalizePhoneNumber
  };
