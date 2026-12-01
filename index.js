/**
 * Vapi Webhook Server for TrimTalk AI
 * Handles appointment booking callbacks from Vapi voice agent
 */

const express = require('express');
const cors = require('cors');
const admin = require('firebase-admin');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;

// Middleware
app.use(cors());
app.use(express.json());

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

// Health check endpoint
app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Authenticate the Vapi webhook with a shared secret (timing-safe compare).
const VAPI_SHARED_SECRET = process.env.VAPI_SHARED_SECRET;
app.use('/api/vapi-book', (req, res, next) => {
  if (!VAPI_SHARED_SECRET) {
    return res.status(500).json({ error: 'VAPI_SHARED_SECRET not configured' });
  }
  const got = req.get('x-vapi-secret') ?? '';
  const a = Buffer.from(got);
  const b = Buffer.from(VAPI_SHARED_SECRET);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  next();
});

// Vapi webhook endpoint for appointment booking
app.post('/api/vapi-book', async (req, res) => {
  try {
    // Extract data from Vapi webhook
    const { customerName, phoneNumber, service, date, time, staffId, staff } = req.body;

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

    // 1. Fetch the real service duration from Firestore
    let duration = 30; // default fallback
    try {
      const servicesSnap = await db.collection('services')
        .where('name', '==', service.trim())
        .limit(1)
        .get();
      
      if (!servicesSnap.empty) {
        const serviceDoc = servicesSnap.docs[0].data();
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

    // 2. Calculate end time
    const startMinutes = timeToMinutes(time);
    const endMinutes = startMinutes + duration;
    const endTime = minutesToTime(endMinutes);

    // 3. Atomic booking (R1/R6): slot-lock check + overlap scan + appointment
    //    write run in ONE Firestore transaction, exactly like
    //    appointmentService.createAppointment(). A blind add() could race the
    //    in-app pipeline and create overlapping bookings.
    const staffRef = await resolveStaff(staffId, staff);
    const appointmentRef = db.collection('appointments').doc();
    const lockRef = db.collection('slotLocks').doc(slotLockId(staffRef.id, date, time));

    // Same document schema as the app (R5): customer/phone/staff/staffId.
    const appointmentData = {
      customer: customerName.trim(),
      phone: phoneNumber.trim(),
      service: service.trim(),
      staff: staffRef.name,
      staffId: staffRef.id,
      date: date,
      time: time,
      endTime: endTime,
      duration: `${duration} min`,
      status: 'Pending',
      notes: 'Booked via Vapi phone call',
      createdByAI: true,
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
        staffId: staffRef.id,
        date: date,
        time: time,
      });
      return { conflict: null, appointmentId: appointmentRef.id };
    });

    if (outcome.conflict) {
      console.log('Conflict detected:', outcome.conflict);
      return res.status(200).json({
        result: `Error: ${outcome.conflict} Please ask the customer for another time.`
      });
    }

    console.log('Appointment created:', outcome.appointmentId, appointmentData);

    // Return simple success response for Vapi
    res.status(200).json({
      result: 'Appointment booked successfully!'
    });

  } catch (error) {
    console.error('Error booking appointment:', error);
    res.status(500).json({
      result: 'Failed to book appointment. Please try again.'
    });
  }
});

// AI booking-turn proxy: keeps OPENROUTER_API_KEY server-side.
app.post('/api/ai/booking-turn', async (req, res) => {
  const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;
  if (!OPENROUTER_API_KEY) {
    return res.status(500).json({ error: 'OPENROUTER_API_KEY not configured' });
  }

  const { messages, systemPrompt, model } = req.body || {};
  const finalMessages = Array.isArray(messages) && messages.length
    ? messages
    : [{ role: 'system', content: systemPrompt || '' }];
  const targetModel = (typeof model === 'string' && model.trim())
    ? model.trim()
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