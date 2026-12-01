/**
 * One-time repair: grant the owner role in Firestore for an Auth user.
 * ------------------------------------------------------------------
 * Firestore rules resolve the role from `users/{request.auth.uid}`. If that
 * doc is missing or its role is not "owner", owner-only collections
 * (finance, staff) return "Missing or insufficient permissions".
 *
 * This uses the Admin SDK (bypasses security rules).
 *
 * Usage (from the vapi-server/ folder):
 *   # 1) List the real Auth users (no email needed):
 *   node fix-owner.js
 *
 *   # 2) Set the owner by email OR by UID:
 *   node fix-owner.js you@example.com
 *   node fix-owner.js <auth-uid>
 *
 * Env alternative: OWNER_EMAIL="you@example.com" node fix-owner.js
 */

const admin = require('firebase-admin');

function initializeFirebase() {
  if (admin.apps.length > 0) return admin.app();

  const serviceAccountJson = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (serviceAccountJson) {
    try {
      return admin.initializeApp({ credential: admin.credential.cert(JSON.parse(serviceAccountJson)) });
    } catch (e) {
      console.error('Failed to parse FIREBASE_SERVICE_ACCOUNT:', e.message);
      process.exit(1);
    }
  }

  try {
    return admin.initializeApp({ credential: admin.credential.applicationDefault() });
  } catch (e) {
    console.error('Failed to initialize Firebase Admin:', e.message);
    process.exit(1);
  }
}

initializeFirebase();
const db = admin.firestore();

async function listAuthUsers() {
  const result = await admin.auth().listUsers(1000);
  if (!result.users.length) {
    console.log('No Firebase Auth users exist in this project yet.');
    return;
  }
  console.log('Firebase Auth users in this project:');
  result.users.forEach((u) => {
    const kind = u.providerData && u.providerData.length ? '' : ' (anonymous)';
    console.log(`  uid=${u.uid}   email=${u.email ?? '(none)'}   name=${u.displayName ?? ''}${kind}`);
  });
}

(async () => {
  let identifier = (process.env.OWNER_EMAIL || process.argv[2] || '').trim();
  // Tolerate copy/paste forms like "email=..." or "uid=...".
  if (/^email=/i.test(identifier)) identifier = identifier.slice(6).trim();
  if (/^uid=/i.test(identifier)) identifier = identifier.slice(4).trim();

  if (!identifier || identifier === '--list') {
    await listAuthUsers();
    console.log('\nRe-run with the email or UID shown above, e.g.:');
    console.log('  node fix-owner.js you@example.com');
    process.exit(0);
  }

  try {
    const authUser = identifier.includes('@')
      ? await admin.auth().getUserByEmail(identifier)
      : await admin.auth().getUser(identifier);
    const uid = authUser.uid;

    await db.collection('users').doc(uid).set(
      {
        name: authUser.displayName || 'Saloon Owner',
        email: authUser.email || '',
        role: 'owner',
        phone: authUser.phoneNumber || '',
      },
      { merge: true }
    );

    console.log(`Owner role set: ${authUser.email || uid} -> users/${uid} (role: "owner").`);
    console.log('Now hard-refresh the app (or sign out and back in) so the session and rules pick it up.');
    process.exit(0);
  } catch (error) {
    console.error('Failed to set owner role:', error.message);
    if (error.code === 'auth/user-not-found') {
      console.error('That email/UID is not a Firebase Auth user. Existing users:');
      await listAuthUsers();
    }
    process.exit(1);
  }
})();
