/**
 * Firestore seed script — TrimTalk AI demo data
 * ------------------------------------------------------------------
 * Populates the `services`, `staff`, and `customers` collections with
 * realistic data for the final defense demo.
 *
 * SAFETY:
 *  - Uses fixed document IDs, so re-running OVERWRITES (no duplicates).
 *  - NEVER reads, writes, or deletes the `appointments` collection.
 *
 * Usage (from the vapi-server/ folder):
 *   FIREBASE_SERVICE_ACCOUNT='{"type":"service_account",...}' node seed.js
 *   # or, with Application Default Credentials:
 *   node seed.js
 *
 * Uses the same firebase-admin initialization as index.js.
 */

const admin = require('firebase-admin');

function initializeFirebase() {
  if (admin.apps.length > 0) return admin.app();

  const serviceAccountJson = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (serviceAccountJson) {
    try {
      const serviceAccount = JSON.parse(serviceAccountJson);
      return admin.initializeApp({
        credential: admin.credential.cert(serviceAccount),
      });
    } catch (e) {
      console.error('Failed to parse FIREBASE_SERVICE_ACCOUNT:', e.message);
      process.exit(1);
    }
  }

  try {
    return admin.initializeApp({
      credential: admin.credential.applicationDefault(),
    });
  } catch (e) {
    console.error('Failed to initialize Firebase Admin:', e.message);
    process.exit(1);
  }
}

initializeFirebase();
const db = admin.firestore();

// ---------------------------------------------------------------------------
// 1. Services (6)
// ---------------------------------------------------------------------------
// `duration` is stored as the app's canonical string ("30 min") because the
// booking form copies service.duration directly; durationMinutes keeps the
// numeric value for reference.
const services = [
  { id: 'SV001', name: 'Beard Trim', price: 500, durationMinutes: 30, category: 'Grooming' },
  { id: 'SV002', name: 'Haircut & Blowout', price: 3500, durationMinutes: 45, category: 'Hair' },
  { id: 'SV003', name: 'Facial', price: 4000, durationMinutes: 60, category: 'Skin' },
  { id: 'SV004', name: 'Manicure', price: 2000, durationMinutes: 30, category: 'Nails' },
  { id: 'SV005', name: 'Balayage', price: 15000, durationMinutes: 120, category: 'Color' },
  { id: 'SV006', name: 'Bridal Makeup', price: 35000, durationMinutes: 240, category: 'Bridal' },
];

// ---------------------------------------------------------------------------
// 2. Staff (5) — fixed IDs so `id` matches the document ID.
// ---------------------------------------------------------------------------
const staff = [
  {
    id: 'S001',
    name: 'Mariam Khan',
    role: 'Senior Stylist',
    status: 'Available',
    commission: 15,
    phone: '03001112223',
    services: ['Haircut & Blowout', 'Balayage'],
    email: 'mariam.khan@example.com',
    salary: 75000,
    rating: 4.9,
    joinDate: '2022-03-14',
  },
  {
    id: 'S002',
    name: 'Ali Raza',
    role: 'Barber',
    status: 'Available',
    commission: 10,
    phone: '03002223334',
    services: ['Beard Trim', 'Haircut & Blowout'],
    email: 'ali.raza@example.com',
    salary: 55000,
    rating: 4.7,
    joinDate: '2023-01-09',
  },
  {
    id: 'S003',
    name: 'Fatima Sheikh',
    role: 'Beautician',
    status: 'Available',
    commission: 12,
    phone: '03003334445',
    services: ['Facial', 'Bridal Makeup'],
    email: 'fatima.sheikh@example.com',
    salary: 60000,
    rating: 4.8,
    joinDate: '2023-06-21',
  },
  {
    id: 'S004',
    name: 'Zainab Ahmed',
    role: 'Nail Artist',
    status: 'Available',
    commission: 10,
    phone: '03004445556',
    services: ['Manicure'],
    email: 'zainab.ahmed@example.com',
    salary: 50000,
    rating: 4.6,
    joinDate: '2024-02-05',
  },
  {
    id: 'S005',
    name: 'Bilal Hassan',
    role: 'Makeup Artist',
    status: 'Available',
    commission: 20,
    phone: '03005556667',
    services: ['Bridal Makeup', 'Facial'],
    email: 'bilal.hassan@example.com',
    salary: 80000,
    rating: 4.9,
    joinDate: '2021-11-30',
  },
];

// ---------------------------------------------------------------------------
// 3. Customers (30) — generated
// ---------------------------------------------------------------------------
const customerNames = [
  'Ayesha Khan', 'Bilal Ahmed', 'Sana Malik', 'Usman Tariq', 'Hina Raza',
  'Faisal Iqbal', 'Zara Sheikh', 'Hamza Ali', 'Maria Qureshi', 'Imran Shah',
  'Rabia Aslam', 'Kashif Mehmood', 'Nimra Javed', 'Adnan Butt', 'Mehwish Anwar',
  'Saad Hussain', 'Iqra Farooq', 'Tariq Mahmood', 'Sidra Yousaf', 'Owais Rehman',
  'Amna Siddiqui', 'Haris Nadeem', 'Farah Chaudhry', 'Danish Riaz', 'Sadia Akhtar',
  'Waleed Abbas', 'Areeba Nawaz', 'Shahzaib Khan', 'Laiba Zafar', 'Rehan Mirza',
];

const serviceNames = services.map((s) => s.name);

function randomInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function randomPhone() {
  const suffix = String(randomInt(0, 9999999)).padStart(7, '0');
  return `0300${suffix}`;
}

function emailFor(name) {
  return `${name.toLowerCase().replace(/[^a-z0-9]+/g, '.')}@example.com`;
}

function randomRecentDate() {
  // A plausible recent visit date within the last ~2 months.
  const day = String(randomInt(1, 28)).padStart(2, '0');
  const month = String(randomInt(9, 11)).padStart(2, '0');
  return `2026-${month}-${day}`;
}

async function seed() {
  const batch = db.batch();

  // Services
  services.forEach(({ id, durationMinutes, ...rest }) => {
    const ref = db.collection('services').doc(id);
    batch.set(
      ref,
      {
        id,
        ...rest,
        duration: `${durationMinutes} min`,
        durationMinutes,
        assignedStaff: [],
        active: true,
      },
      { merge: true }
    );
  });

  // Staff
  staff.forEach((member) => {
    const { id, ...rest } = member;
    const ref = db.collection('staff').doc(id);
    batch.set(ref, { id, ...rest }, { merge: true });
  });

  // Customers
  customerNames.forEach((name, index) => {
    const id = `C${String(index + 1).padStart(3, '0')}`;
    const visits = randomInt(1, 10);
    const ref = db.collection('customers').doc(id);
    batch.set(
      ref,
      {
        id,
        name,
        phone: randomPhone(),
        email: emailFor(name),
        preferredService: serviceNames[randomInt(0, serviceNames.length - 1)],
        visits,
        totalVisits: visits,
        totalSpent: randomInt(1000, 50000),
        lastVisit: randomRecentDate(),
      },
      { merge: true }
    );
  });

  await batch.commit();
}

seed()
  .then(() => {
    console.log(`Seeded ${services.length} services, ${staff.length} staff, ${customerNames.length} customers.`);
    console.log('appointments collection was not touched.');
    console.log('Seeding complete!');
    process.exit(0);
  })
  .catch((error) => {
    console.error('Seeding failed:', error);
    process.exit(1);
  });
