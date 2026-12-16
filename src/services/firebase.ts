import { initializeApp, getApps, getApp } from 'firebase/app';
import {
  initializeFirestore, collection, query, where, doc, getDoc, setDoc,
  deleteDoc, onSnapshot, runTransaction, serverTimestamp
} from 'firebase/firestore';
import {
  getAuth, initializeAuth, indexedDBLocalPersistence, browserLocalPersistence,
  GoogleAuthProvider, signInWithPopup, onAuthStateChanged,
  signOut, signInAnonymously, deleteUser, User as FirebaseUser, signInWithCredential
} from 'firebase/auth';
import { Capacitor } from '@capacitor/core';
import { Offer, UserProfile, Transaction } from '../types';
import { APP_VERSION } from '../constants';

const PRODUCTION_WEB_CLIENT_ID = "563861371307-cg3bnlt6j34r88odgtn5t5816o6dlchc.apps.googleusercontent.com";
// iOS OAuth client from GoogleService-Info.plist CLIENT_ID — required by Google Sign-In SDK on iOS.
const PRODUCTION_IOS_CLIENT_ID = "563861371307-8emfj8kd3725lpj0mb9kkkf1r16100hu.apps.googleusercontent.com";

// GoogleAuth plugin — platform-correct client IDs.
// iOS must use the iOS CLIENT_ID as clientId; serverClientId stays the web client
// so Firebase can verify the idToken. Using the web ID as clientId on iOS breaks
// GIDSignIn and can leave the bridge in a bad state after cold start.
let GoogleAuthInstance: any = null;
if (typeof window !== 'undefined' && Capacitor.isNativePlatform()) {
  import('@codetrix-studio/capacitor-google-auth').then(({ GoogleAuth }) => {
    GoogleAuthInstance = GoogleAuth;
    const isIOS = Capacitor.getPlatform() === 'ios';
    Promise.resolve(
      (GoogleAuth as any).initialize({
        clientId: isIOS ? PRODUCTION_IOS_CLIENT_ID : PRODUCTION_WEB_CLIENT_ID,
        serverClientId: PRODUCTION_WEB_CLIENT_ID,
        scopes: ['profile', 'email'],
        grantOfflineAccess: true
      })
    ).catch((error: unknown) => console.error("[GoogleAuth] initialize() failed:", error));
  }).catch(err => { console.error("[GoogleAuth] Failed to load:", err); });
}

const firebaseConfig = {
  apiKey: 'AIzaSyBLlefWEa3WHUSPD0_sDTvpCTqIImh5X6Y',
  authDomain: 'rewardhub-1ea27.firebaseapp.com',
  projectId: 'rewardhub-1ea27',
  storageBucket: 'rewardhub-1ea27.firebasestorage.app',
  messagingSenderId: '563861371307',
  appId: '1:563861371307:web:7db5542c5b2f2e46247aee',
  measurementId: 'G-PCK58GKBKM'
};

export const isConfigValid = true;
let app;
try { app = getApps().length === 0 ? initializeApp(firebaseConfig) : getApp(); }
catch (e) { console.error("Firebase init failed:", e); }

let db: ReturnType<typeof initializeFirestore> | null = null;
try {
  // experimentalAutoDetectLongPolling replaces the deprecated
  // experimentalForceLongPolling — avoids XHR hangs on iOS WKWebView.
  if (app) db = initializeFirestore(app, { experimentalAutoDetectLongPolling: true });
} catch (e) { console.error('[Firebase] initializeFirestore failed:', e); }

// CRITICAL iOS FIX:
// getAuth() assumes a normal browser origin. On Capacitor iOS (capacitor://)
// that path hangs — onAuthStateChanged never fires, promises never resolve,
// and the WebView stays on a white / "Loading…" screen forever.
// initializeAuth + indexedDBLocalPersistence is the supported Capacitor path.
let auth: ReturnType<typeof getAuth> | null = null;
try {
  if (app) {
    if (Capacitor.isNativePlatform()) {
      try {
        // Prefer IndexedDB; fall back to localStorage if IDB is flaky on WKWebView.
        auth = initializeAuth(app, {
          persistence: [indexedDBLocalPersistence, browserLocalPersistence],
        });
      } catch (e) {
        // Auth already initialized (HMR / re-entry) — fall back to getAuth.
        console.warn('[Firebase] initializeAuth fallback to getAuth:', e);
        auth = getAuth(app);
      }
    } else {
      auth = getAuth(app);
    }
  }
} catch (e) { console.error('[Firebase] Auth init failed:', e); }

let googleProvider: GoogleAuthProvider | null = null;
try {
  googleProvider = new GoogleAuthProvider();
  googleProvider.setCustomParameters({ client_id: PRODUCTION_WEB_CLIENT_ID });
} catch (e) { console.error('[Firebase] GoogleAuthProvider failed:', e); }

export { auth, db };
export type { FirebaseUser };

function getCol(uid: string) { return uid.startsWith('local_guest_') ? 'guests' : 'users'; }
function handleFsError(error: unknown, path: string | null, shouldThrow = true) {
  console.error('Firestore Error:', error instanceof Error ? error.message : String(error), 'path:', path);
  if (shouldThrow) throw error;
}

export const firebaseService = {
  // ─── AUTH (UNCHANGED from working v12.1) ─────────────────────────
  async signInWithGoogle() {
    if (!auth) throw new Error("Firebase Auth not initialized");
    if (Capacitor.isNativePlatform()) {
      try {
        if (!GoogleAuthInstance) {
          const { GoogleAuth } = await import('@codetrix-studio/capacitor-google-auth');
          GoogleAuthInstance = GoogleAuth;
          const isIOS = Capacitor.getPlatform() === 'ios';
          await Promise.resolve(
            (GoogleAuthInstance as any).initialize({
              clientId: isIOS ? PRODUCTION_IOS_CLIENT_ID : PRODUCTION_WEB_CLIENT_ID,
              serverClientId: PRODUCTION_WEB_CLIENT_ID,
              scopes: ['profile', 'email'],
              grantOfflineAccess: true,
            })
          ).catch((error: unknown) => console.error('[GoogleAuth] initialize() failed:', error));
        }
        try { await GoogleAuthInstance.signOut(); } catch {}
        const googleUser = await GoogleAuthInstance.signIn();
        const idToken = googleUser?.authentication?.idToken || (googleUser as any)?.idToken || null;
        const accessToken = googleUser?.authentication?.accessToken || (googleUser as any)?.accessToken || null;
        if (!idToken && !accessToken) throw new Error("No tokens returned. Check SHA-1 in Firebase Console.");
        const credential = GoogleAuthProvider.credential(idToken, accessToken);
        const result = await signInWithCredential(auth, credential);
        await this._ensureProfile(result.user);
        return result.user;
      } catch (error: any) {
        const msg = error?.message || String(error);
        if (msg.includes('canceled') || msg.includes('cancelled') || msg.includes('12501')) throw new Error("Sign-in cancelled.");
        throw error;
      }
    }
    if (!googleProvider) throw new Error('GoogleAuthProvider not initialized');
    const result = await signInWithPopup(auth, googleProvider);
    await this._ensureProfile(result.user);
    return result.user;
  },

  async _ensureProfile(fbUser: FirebaseUser, fallbackEmail?: string) {
    const profile = await this.getUserProfile(fbUser.uid);
    if (!profile) {
      await this.saveUserProfile({ uid: fbUser.uid, email: fbUser.email || fallbackEmail || 'Unknown', points: 0, claimsToday: 0, lastClaimDate: null, totalEarned: 0, boostLevel: 1, adsWatchedToday: 0, currentLevelAdCounter: 0, lastBoostDate: new Date().toDateString() });
    }
  },

  async signInAnonymously() {
    if (!auth) throw new Error("Firebase Auth not initialized");
    const result = await signInAnonymously(auth);
    await this._ensureProfile(result.user, 'Guest User');
    return result.user;
  },

  async logout() {
    if (auth) await signOut(auth);
    if (Capacitor.isNativePlatform() && GoogleAuthInstance) { try { await GoogleAuthInstance.signOut(); } catch {} }
  },

  async deleteAccount() { if (auth?.currentUser) await deleteUser(auth.currentUser); },
  async deleteUserProfile(uid: string) { if (db) await deleteDoc(doc(db, getCol(uid), uid)); },
  onAuthChange(cb: (user: FirebaseUser | null) => void) { if (!auth) { cb(null); return () => {}; } return onAuthStateChanged(auth, cb); },

  async saveFcmToken(uid: string, token: string, platform: string) {
    console.log('[firebase.ts] saveFcmToken called — uid:', uid ? uid.slice(0, 10) + '...' : 'EMPTY', 'token len:', token ? token.length : 0, 'platform:', platform, 'db:', db ? 'OK' : 'NULL');
    if (!db) {
      throw new Error('Firestore db is null — saveFcmToken cannot write');
    }
    if (!uid || uid.startsWith('local_guest_')) {
      throw new Error('Cannot save FCM token for unauthenticated/local guest uid');
    }
    // Rules require request.auth.uid == document id. Wait briefly if auth
    // state is still settling after cold start / sign-in.
    if (!auth?.currentUser || auth.currentUser.uid !== uid) {
      await new Promise<void>((resolve, reject) => {
        if (!auth) return reject(new Error('Firebase Auth not initialized'));
        const timeout = setTimeout(() => {
          unsub();
          reject(new Error('Auth not ready to write fcm_tokens/' + uid.slice(0, 8)));
        }, 8000);
        const unsub = onAuthStateChanged(auth, (user) => {
          if (user?.uid === uid) {
            clearTimeout(timeout);
            unsub();
            resolve();
          }
        });
      });
    }
    const ref = doc(db, 'fcm_tokens', uid);
    console.log('[firebase.ts] writing to fcm_tokens/' + uid.slice(0, 10) + '...');
    await setDoc(ref, {
      uid: uid,
      token: token,
      platform: platform,
      updatedAt: serverTimestamp(),
      appVersion: APP_VERSION,
    }, { merge: true });
    console.log('[firebase.ts] ★ setDoc SUCCESS — token saved to Firestore!');
  },

  // ─── PROFILE (UNCHANGED) ────────────────────────────────────────
  onProfileChange(uid: string, cb: (p: UserProfile | null) => void) {
    if (!db) { cb(null); return () => {}; }
    return onSnapshot(doc(db, getCol(uid), uid), d => cb(d.exists() ? d.data() as UserProfile : null),
      err => { handleFsError(err, `${getCol(uid)}/${uid}`, false); cb(null); });
  },

  async getUserProfile(uid: string): Promise<UserProfile | null> {
    if (!db) return null;
    try { const d = await getDoc(doc(db, getCol(uid), uid)); if (d.exists()) { const p = d.data() as UserProfile; localStorage.setItem(`profile_${uid}`, JSON.stringify(p)); return p; } const c = localStorage.getItem(`profile_${uid}`); return c ? JSON.parse(c) : null; }
    catch { const c = localStorage.getItem(`profile_${uid}`); return c ? JSON.parse(c) : null; }
  },

  async saveUserProfile(profile: UserProfile) {
    if (!db) return;
    try { await setDoc(doc(db, getCol(profile.uid), profile.uid), profile, { merge: true }); localStorage.setItem(`profile_${profile.uid}`, JSON.stringify(profile)); }
    catch (e) { handleFsError(e, `${getCol(profile.uid)}/${profile.uid}`, false); }
  },

  async checkDailyReset(uid: string) {
    if (!db) return;
    if (!uid.startsWith('local_guest_') && (!auth || !auth.currentUser)) return;
    try { const d = await getDoc(doc(db, getCol(uid), uid)); if (d.exists() && d.data().lastBoostDate !== new Date().toDateString()) { await setDoc(doc(db, getCol(uid), uid), { boostLevel: 1, adsWatchedToday: 0, currentLevelAdCounter: 0, lastBoostDate: new Date().toDateString() }, { merge: true }); } }
    catch (e) { handleFsError(e, `${getCol(uid)}/${uid}`, false); }
  },

  // ─── AD WATCH (UNCHANGED) ──────────────────────────────────────
  async recordAdWatch(uid: string) {
    if (!db) throw new Error("Firestore not initialized");
    const userRef = doc(db, getCol(uid), uid); const today = new Date().toDateString();
    return await runTransaction(db, async (tx) => {
      const snap = await tx.get(userRef); let d: any;
      if (!snap.exists()) { d = { uid, points: 0, totalEarned: 0, boostLevel: 1, adsWatchedToday: 0, currentLevelAdCounter: 0, lastBoostDate: today, email: auth?.currentUser?.email || 'Unknown' }; tx.set(userRef, d); } else { d = snap.data(); }
      let boostLevel = Number(d.boostLevel) || 1; let currentLevelAdCounter = Number(d.currentLevelAdCounter) || 0; let lastBoostDate = d.lastBoostDate || null;
      if (lastBoostDate !== today) { boostLevel = 1; currentLevelAdCounter = 0; }
      const adsNeeded = boostLevel;
      if (currentLevelAdCounter >= adsNeeded) return { boostLevel, currentLevelAdCounter, adsNeeded };
      currentLevelAdCounter += 1;
      tx.set(userRef, { currentLevelAdCounter, lastBoostDate: today }, { merge: true });
      return { boostLevel, currentLevelAdCounter, adsNeeded };
    });
  },

  async claimBoostReward(uid: string) {
    if (!db) throw new Error("Firestore not initialized");
    const userRef = doc(db, getCol(uid), uid); const historyRef = doc(collection(db, 'history')); const today = new Date().toDateString();
    return await runTransaction(db, async (tx) => {
      const snap = await tx.get(userRef); if (!snap.exists()) throw new Error("User not found"); const d = snap.data();
      let boostLevel = Number(d.boostLevel) || 1; let currentLevelAdCounter = Number(d.currentLevelAdCounter) || 0; let adsWatchedToday = Number(d.adsWatchedToday) || 0; let points = Number(d.points) || 0; let totalEarned = Number(d.totalEarned) || 0;
      if (currentLevelAdCounter < boostLevel) throw new Error("Boost requirement not met");
      points += 100; totalEarned += 100; const completedLevel = boostLevel; boostLevel += 1; adsWatchedToday += 1; currentLevelAdCounter = 0;
      tx.set(userRef, { points, totalEarned, boostLevel, adsWatchedToday, currentLevelAdCounter, lastBoostDate: today }, { merge: true });
      tx.set(historyRef, { uid, type: 'earn', points: 100, message: `Completed Boost Level ${completedLevel}`, timestamp: serverTimestamp() });
      return { points, boostLevel };
    });
  },

  // ─── LISTENERS (UNCHANGED) ─────────────────────────────────────
  onOffersChange(cb: (offers: Offer[]) => void) { if (!db) { cb([]); return () => {}; } return onSnapshot(query(collection(db, 'offers')), snap => cb(snap.docs.map(d => ({ id: d.id, ...d.data(), points: Number(d.data().points || 0) } as Offer))), err => { handleFsError(err, 'offers', false); cb([]); }); },
  onClaimsChange(uid: string, cb: (claims: Transaction[]) => void) { if (!db) { cb([]); return () => {}; } return onSnapshot(query(collection(db, 'claims'), where('uid', '==', uid)), snap => cb(snap.docs.map(d => { const x = d.data(); return { id: d.id, type: 'claim', title: x.offerBrand, amount: -x.pointsSpent, timestamp: x.timestamp?.toDate?.()?.toISOString() || new Date().toISOString(), code: x.code, rewardType: x.code ? 'code' : 'link' } as Transaction; })), err => { handleFsError(err, 'claims', false); cb([]); }); },
  onHistoryChange(uid: string, cb: (history: Transaction[]) => void) { if (!db) { cb([]); return () => {}; } return onSnapshot(query(collection(db, 'history'), where('uid', '==', uid)), snap => cb(snap.docs.map(d => { const x = d.data(); return { id: d.id, type: 'earn', title: x.title || x.message, amount: x.amount || x.points, timestamp: x.timestamp?.toDate?.()?.toISOString() || new Date().toISOString() } as Transaction; })), err => { handleFsError(err, 'history', false); cb([]); }); },

  async claimOffer(uid: string, offer: Offer) {
    if (!db) throw new Error("Firestore not initialized");
    const userRef = doc(db, getCol(uid), uid); const claimRef = doc(collection(db, 'claims'));
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(userRef); if (!snap.exists()) throw new Error("User not found"); const u = snap.data() as UserProfile;
      if (u.points < offer.points) throw new Error("Insufficient points");
      tx.update(userRef, { points: Number(u.points) - Number(offer.points), claimsToday: (Number(u.claimsToday) || 0) + 1, lastClaimDate: new Date().toISOString() });
      tx.set(doc(collection(db, 'history')), { uid, type: 'claim', points: -Number(offer.points), message: `Claimed ${offer.brand}`, timestamp: serverTimestamp() });
      tx.set(claimRef, { uid, offerId: offer.id, offerBrand: offer.brand, code: offer.code || null, url: offer.url, pointsSpent: offer.points, timestamp: serverTimestamp() });
    });
    return true;
  },
};
