/**
 * Vapi Webhook Server for TrimTalk AI
 * Handles appointment booking callbacks from Vapi voice agent
 */

const express = require('express');
const admin = require('firebase-admin');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;

// Keep Render's free instance from spinning down between demo calls.
// Render answers TCP/TLS pings without waking the app, but this also covers
// platforms that terminate idle HTTP connections.
setInterval(() => {
  try {
    require('http').get(`http://127.0.0.1:${PORT}/health`, () => {});
  } catch { /* ignore */ }
}, 10 * 60 * 1000).unref();

// CORS: the Vapi webhook is server-to-server, so no origin is required. The AI
// proxy is called by the Expo web build, so an explicit allow-list is used when
// EXPO_PUBLIC_APP_ORIGIN is set; otherwise any origin is accepted (the proxy is
// still protected by the shared secret + rate limit below).
const APP_ORIGIN = process.env.EXPO_PUBLIC_APP_ORIGIN;
app.use((req, res, next) => {
  if (APP_ORIGIN) {
    res.setHeader('Access-Control-Allow-Origin', APP_ORIGIN);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-vapi-secret, x-proxy-secret');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
  }
  next();
});
app.use(express.json({ limit: '64kb' }));

// Initialize Firebase Admin
let db = null;
function initializeFirebase() {
  if (admin.apps.length > 0) {
    admin.app();
  } else {
    // Check for service account in environment variable
    const serviceAccountJson = process.env.FIREBASE_SERVICE_ACCOUNT;
    if (serviceAccountJson) {
      try {
        const serviceAccount = JSON.parse(serviceAccountJson);
        admin.initializeApp({
          credential: admin.credential.cert(serviceAccount),
        });
      } catch (e) {
        console.error('Failed to parse FIREBASE_SERVICE_ACCOUNT:', e);
        process.exit(1);
      }
    } else {
      // Try to use Application Default Credentials (for local dev or Cloud Run)
      try {
        admin.initializeApp({
          credential: admin.credential.applicationDefault(),
        });
      } catch (e) {
        console.error('Failed to initialize Firebase Admin:', e);
        process.exit(1);
      }
    }
  }
  db = admin.firestore();
}

// Initialize Firebase on startup
initializeFirebase();

// Helper: Convert HH:MM to minutes since midnight
function timeToMinutes(timeStr) {
  const [hours, minutes] = timeStr.split(':').map(Number);
  return hours * 60 + minutes;
}

// Helper: Convert minutes to HH:MM format
function minutesToTime(minutes) {
  const hours = Math.floor(minutes / 60);
  const mins = minutes % 60;
  return `${hours.toString().padStart(2, '0')}:${mins.toString().padStart(2, '0')}`;
}

// Helper: Check if two time ranges overlap
function hasOverlap(start1, end1, start2, end2) {
  return start1 < end2 && end1 > start2;
}

/**
 * Stable slot-lock id. MUST stay byte-identical to slotLockKey() in
 * src/services/appointmentService.ts so the phone pipeline and the in-app
 * pipeline contend on the SAME Firestore document for the same slot.
 */
function slotLockId(staffId, date, time) {
  return `${staffId}_${date}_${time}`.replace(/[^A-Za-z0-9_-]/g, '_');
}

/**
 * Resolve the staff member for this booking. The Vapi tool schema does not
 * collect a staff preference, so mirror browserVoice.createBookingFromSlots():
 * use the first active member, otherwise leave the booking unassigned.
 */
async function resolveStaff(staffId, staffName) {
  const explicitId = typeof staffId === 'string' && staffId.trim() ? staffId.trim() : '';
  const explicitName = typeof staffName === 'string' && staffName.trim() ? staffName.trim() : '';

  if (explicitId) {
    try {
      const snap = await db.collection('staff').doc(explicitId).get();
      if (snap.exists) {
        const data = snap.data() || {};
        return { id: snap.id, name: data.name || explicitName || explicitId };
      }
    } catch (e) {
      console.warn('Could not load staff member, using the provided id:', e);
    }
    return { id: explicitId, name: explicitName || explicitId };
  }

  try {
    const snap = await db.collection('staff').get();
    const active = snap.docs
      .map((d) => ({ id: d.id, ...(d.data() || {}) }))
      .filter((s) => s.status === 'Available' || s.status === 'Busy');
    if (active.length) {
      return { id: active[0].id, name: active[0].name || 'Unassigned' };
    }
  } catch (e) {
    console.warn('Could not list staff members:', e);
  }

  return { id: 'Unassigned', name: explicitName || 'Unassigned' };
}

// Helper: duration may be a number (new) or "30 min" (legacy) -> minutes
function durationMinutes(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const parsed = parseInt(String(value ?? '').replace(/\D/g, ''), 10);
  return Number.isNaN(parsed) || parsed <= 0 ? 30 : parsed;
}

/**
 * Resolve (or lazily create) the customer record for a phone booking so the
 * appointment carries customerId, matching the in-app pipeline's schema.
 */
async function resolveCustomerRef(phoneNumber, customerName) {
  const phone = String(phoneNumber || '').trim();
  const name = String(customerName || '').trim();
  if (!phone && !name) return null;

  try {
    if (phone) {
      const byPhone = await db.collection('customers')
        .where('phone', '==', phone)
        .limit(1)
        .get();
      if (!byPhone.empty) {
        const data = byPhone.docs[0].data() || {};
        return { id: byPhone.docs[0].id, name: data.name || name || phone };
      }
    }
    if (name) {
      const byName = await db.collection('customers')
        .where('name', '==', name)
        .limit(1)
        .get();
      if (!byName.empty) {
        const data = byName.docs[0].data() || {};
        return { id: byName.docs[0].id, name: data.name || name };
      }
    }

    const created = await db.collection('customers').add({
      name: name || phone,
      phone: phone,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    return { id: created.id, name: name || phone };
  } catch (e) {
    console.warn('Could not resolve customer, booking without customerId:', e);
    return null;
  }
}

// Health check endpoint (also used by the internal keep-alive ping)
app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Authenticate the Vapi webhook with a shared secret (timing-safe compare).
const VAPI_SHARED_SECRET = process.env.VAPI_SHARED_SECRET;
app.use('/api/vapi-book', (req, res, next) => {
  // ---------------------------------------------------------------------------
  // TEMPORARY AUTH BYPASS — diagnostic only. Restore the block at the bottom
  // of this handler (marked RESTORE) before any real deployment.
  // ---------------------------------------------------------------------------
  console.log('--- AUTH BYPASS ACTIVE ---');
  console.log('x-vapi-secret received:', JSON.stringify(req.get('x-vapi-secret')));
  console.log('VAPI_SHARED_SECRET env:', JSON.stringify(process.env.VAPI_SHARED_SECRET));
  console.log('header names:', Object.keys(req.headers).join(', '));
  // Temporarily allow all requests through
  return next();

  // RESTORE: re-enable the shared-secret check.
  // if (!VAPI_SHARED_SECRET) {
  //   console.log('Auth failed: VAPI_SHARED_SECRET is not configured on Render.');
  //   return res.status(500).json({ error: 'VAPI_SHARED_SECRET not configured' });
  // }
  // const got = req.get('x-vapi-secret') ?? '';
  // const a = Buffer.from(got);
  // const b = Buffer.from(VAPI_SHARED_SECRET);
  // if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
  //   console.log('Auth failed. Length match:', a.length === b.length);
  //   console.log('Auth failed. Received length:', a.length, 'Expected length:', b.length);
  //   return res.status(401).json({ error: 'unauthorized' });
  // }
  // next();
});

/**
 * Vapi sends the tool-call id in one of several envelopes depending on the
 * assistant/tool configuration. Extract it defensively; when absent we fall
 * back to the flat `{ result }` shape for backwards compatibility.
 */
function extractToolCallId(body) {
  const b = body || {};
  const message = b.message || {};
  const candidates = [
    message.toolCalls?.[0]?.id,
    message.toolWithToolCallList?.[0]?.toolCall?.id,
    message.toolCall?.id,
    b.toolCalls?.[0]?.id,
    b.toolWithToolCallList?.[0]?.toolCall?.id,
    b.toolCall?.id,
    b.toolCallId,
  ];
  return candidates.find((value) => typeof value === 'string' && value.length > 0) || null;
}

/** Build the response Vapi's function-tool contract expects. */
function vapiReply(toolCallId, result) {
  if (!toolCallId) return { result };
  return { results: [{ toolCallId, result }] };
}

// Vapi webhook endpoint for appointment booking
app.post('/api/vapi-book', async (req, res) => {
  // Defensive logging: verify the exact incoming envelope in Render logs.
  console.log('Vapi Payload:', JSON.stringify(req.body, null, 2));

  const toolCallId = extractToolCallId(req.body);

  try {
    // Extract data from Vapi webhook. Some configurations nest the arguments
    // under message.toolCalls[0].function.arguments (a JSON string).
    let payload = req.body || {};
    if (!payload.customerName && payload.message) {
      const nested = payload.message.toolCalls?.[0]?.function?.arguments
        ?? payload.message.toolWithToolCallList?.[0]?.toolCall?.function?.arguments;
      if (typeof nested === 'string') {
        try { payload = { ...payload, ...JSON.parse(nested) }; } catch { /* keep raw */ }
      } else if (nested && typeof nested === 'object') {
        payload = { ...payload, ...nested };
      }
    }

    const { customerName, phoneNumber, service, date, time, staffId, staff } = payload;

    // Validate required fields
    if (!customerName || !phoneNumber || !service || !date || !time) {
      return res.status(400).json({
        error: 'Missing required fields: customerName, phoneNumber, service, date, time'
      });
    }

    // Validate date format (YYYY-MM-DD)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return res.status(400).json({
        error: 'Invalid date format. Expected YYYY-MM-DD'
      });
    }

    // Validate time format (HH:MM)
    if (!/^\d{2}:\d{2}$/.test(time)) {
      return res.status(400).json({
        error: 'Invalid time format. Expected HH:MM'
      });
    }

    // 1. Fetch the real service duration (and price, for schema parity) from Firestore
    let duration = 30; // default fallback
    let servicePrice = 0;
    let serviceId;
    try {
      const servicesSnap = await db.collection('services')
        .where('name', '==', service.trim())
        .limit(1)
        .get();

      if (!servicesSnap.empty) {
        const serviceDoc = servicesSnap.docs[0].data();
        serviceId = servicesSnap.docs[0].id;
        if (typeof serviceDoc.price === 'number' && Number.isFinite(serviceDoc.price)) {
          servicePrice = serviceDoc.price;
        }
        if (serviceDoc.duration && typeof serviceDoc.duration === 'number') {
          duration = serviceDoc.duration;
        } else if (serviceDoc.duration && typeof serviceDoc.duration === 'string') {
          // Handle "30 min" format
          const parsed = parseInt(serviceDoc.duration.replace(/\D/g, ''), 10);
          if (!isNaN(parsed)) duration = parsed;
        }
      }
    } catch (e) {
      console.warn('Could not fetch service duration, using default 30:', e);
    }

    // 2. Resolve the customer record so phone bookings carry customerId like
    //    in-app bookings (report/visit joins key off it).
    const customerRef = await resolveCustomerRef(phoneNumber, customerName);

    // 3. Calculate end time
    const startMinutes = timeToMinutes(time);
    const endMinutes = startMinutes + duration;
    const endTime = minutesToTime(endMinutes);

    // 4. Atomic booking (R1/R6): slot-lock check + overlap scan + appointment
    //    write run in ONE Firestore transaction, exactly like
    //    appointmentService.createAppointment(). A blind add() could race the
    //    in-app pipeline and create overlapping bookings.
    const staffRef = await resolveStaff(staffId, staff);
    const appointmentRef = db.collection('appointments').doc();
    // Unassigned bookings must still contend with app bookings: the app falls
    // back to the literal staffId 'Unassigned', so the lock key must match.
    const lockStaffId = staffRef.id || 'Unassigned';
    const lockRef = db.collection('slotLocks').doc(slotLockId(lockStaffId, date, time));

    // Same document schema as the app (R5): customer/customerId/phone/staff/
    // staffId/price/createdByAI, plus source for channel traceability.
    const appointmentData = {
      customer: customerRef ? customerRef.name : customerName.trim(),
      customerId: customerRef ? customerRef.id : undefined,
      phone: phoneNumber.trim(),
      service: service.trim(),
      serviceId: serviceId,
      staff: staffRef.name,
      staffId: lockStaffId,
      date: date,
      time: time,
      endTime: endTime,
      duration: `${duration} min`,
      price: servicePrice,
      status: 'Pending',
      notes: 'Booked via Vapi phone call',
      createdByAI: true,
      source: 'vapi',
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    };

    const outcome = await db.runTransaction(async (tx) => {
      // Reads must complete before any write inside a transaction.
      const lockSnap = await tx.get(lockRef);
      if (lockSnap.exists) {
        return { conflict: 'This time slot is already booked for this staff member.' };
      }

      let conflictQuery = db.collection('appointments')
        .where('date', '==', date)
        .where('status', 'in', ['Pending', 'Confirmed', 'Completed']);
      // Unassigned bookings cannot be attributed to one chair, so scan all
      // staff (same fallback the previous implementation used).
      if (staffRef.id !== 'Unassigned') {
        conflictQuery = conflictQuery.where('staffId', '==', staffRef.id);
      }

      const existingSnap = await tx.get(conflictQuery);

      for (const docSnap of existingSnap.docs) {
        const existing = docSnap.data() || {};
        const existingStart = timeToMinutes(existing.time);
        const existingEnd = existingStart + durationMinutes(existing.duration);
        if (hasOverlap(startMinutes, endMinutes, existingStart, existingEnd)) {
          return { conflict: 'This time slot is already booked for the requested duration.' };
        }
      }

      tx.set(appointmentRef, appointmentData);
      tx.set(lockRef, {
        appointmentId: appointmentRef.id,
        staffId: lockStaffId,
        date: date,
        time: time,
      });
      return { conflict: null, appointmentId: appointmentRef.id };
    });

    if (outcome.conflict) {
      console.log('Conflict detected:', outcome.conflict);
      return res.status(200).json(vapiReply(toolCallId, `Error: ${outcome.conflict} Please ask the customer for another time.`));
    }

    // In-app confirmation notification (FR-46) — same fan-out as the app path.
    try {
      await db.collection('notifications').add({
        userId: 'all',
        title: 'Appointment Booked',
        message: `${appointmentData.customer} · ${appointmentData.service} on ${appointmentData.date} at ${appointmentData.time}`,
        read: false,
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    } catch (e) {
      console.warn('Could not create booking notification:', e);
    }

    console.log('Appointment created:', outcome.appointmentId, appointmentData);

    // Return the tool-call envelope Vapi expects (falls back to flat result).
    res.status(200).json(vapiReply(toolCallId, 'Appointment booked successfully!'));

  } catch (error) {
    console.error('Error booking appointment:', error);
    res.status(500).json({
      result: 'Failed to book appointment. Please try again.'
    });
  }
});

// ---------------------------------------------------------------------------
// AI booking-turn proxy: keeps OPENROUTER_API_KEY server-side.
// Protected by a shared secret (x-proxy-secret), a model allow-list and a
// per-IP token bucket so the endpoint cannot be used as an open LLM relay.
// ---------------------------------------------------------------------------
const PROXY_SHARED_SECRET = process.env.PROXY_SHARED_SECRET;
const ALLOWED_MODELS = new Set(
  [
    process.env.OPENROUTER_MODEL,
    'inclusionai/ling-3.2-flash:free',
    'baidu/ernie-5.5-flash-preview:free',
    'recursive/flint-v1.0:free',
    'openrouter/free',
  ].filter(Boolean)
);

const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX = 30;
const rateBuckets = new Map();

function rateLimited(key) {
  const now = Date.now();
  const bucket = rateBuckets.get(key);
  if (!bucket || now - bucket.start > RATE_LIMIT_WINDOW_MS) {
    rateBuckets.set(key, { start: now, count: 1 });
    return false;
  }
  bucket.count += 1;
  return bucket.count > RATE_LIMIT_MAX;
}

setInterval(() => {
  const now = Date.now();
  for (const [key, bucket] of rateBuckets) {
    if (now - bucket.start > RATE_LIMIT_WINDOW_MS) rateBuckets.delete(key);
  }
}, RATE_LIMIT_WINDOW_MS).unref();

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

app.post('/api/ai/booking-turn', async (req, res) => {
  if (!PROXY_SHARED_SECRET) {
    return res.status(500).json({ error: 'PROXY_SHARED_SECRET not configured' });
  }
  if (!safeEqual(req.get('x-proxy-secret') ?? '', PROXY_SHARED_SECRET)) {
    return res.status(401).json({ error: 'unauthorized' });
  }

  const ip = req.ip || req.socket?.remoteAddress || 'unknown';
  if (rateLimited(ip)) {
    return res.status(429).json({ error: 'rate_limited' });
  }

  const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;
  if (!OPENROUTER_API_KEY) {
    return res.status(500).json({ error: 'OPENROUTER_API_KEY not configured' });
  }

  const { messages, systemPrompt, model } = req.body || {};
  const finalMessages = Array.isArray(messages) && messages.length
    ? messages
    : [{ role: 'system', content: systemPrompt || '' }];
  const requested = (typeof model === 'string' && model.trim())
    ? model.trim()
    : (process.env.OPENROUTER_MODEL || 'inclusionai/ling-3.2-flash:free');
  const targetModel = ALLOWED_MODELS.has(requested)
    ? requested
    : (process.env.OPENROUTER_MODEL || 'inclusionai/ling-3.2-flash:free');

  try {
    const upstream = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${OPENROUTER_API_KEY}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': 'http://localhost:8083',
        'X-Title': 'TrimTalk AI',
      },
      body: JSON.stringify({
        model: targetModel,
        messages: finalMessages,
        temperature: 0.3,
        max_tokens: 200,
        response_format: { type: 'json_object' },
      }),
    });

    const text = await upstream.text();
    if (!upstream.ok) {
      return res.status(upstream.status).json({ error: 'openrouter_error', status: upstream.status, detail: text });
    }

    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return res.status(502).json({ error: 'invalid_upstream_json', detail: text });
    }
    return res.status(200).json(parsed);
  } catch (e) {
    return res.status(502).json({ error: 'openrouter_unreachable', detail: e.message });
  }
});

// Start server
app.listen(PORT, () => {
  console.log(`Vapi webhook server running on port ${PORT}`);
  console.log(`Health check: http://localhost:${PORT}/health`);
  console.log(`Vapi webhook: http://localhost:${PORT}/api/vapi-book`);
});

module.exports = app;