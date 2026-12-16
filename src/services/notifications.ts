import { Capacitor } from '@capacitor/core';
import { firebaseService } from './firebase';
import {
  ANDROID_NOTIFICATION_CHANNEL_ID,
  BROADCAST_TOPICS,
  canSaveFcmToken,
  offerIdFromPushData,
} from './pushRouting';

export { offerIdFromPushData, canSaveFcmToken };

type OpenHandler = (offerId: string | null) => void;
type PushPlugin = typeof import('@capacitor/push-notifications').PushNotifications;
type FcmPlugin = typeof import('@capacitor-community/fcm').FCM;

const PERM_AT_KEY = 'rh_push_perm_at';
const PERM_RETRY_MS = 24 * 60 * 60 * 1000;

let bootPromise: Promise<void> | null = null;
let listenersAttached = false;
let registerCalled = false;
let permissionFlowStarted = false;
let latestToken: string | null = null;
let authUid: string | null = null;
let lastSavedKey = '';
let openHandler: OpenHandler | null = null;
let pendingOpen: { offerId: string | null } | null = null;
let PushNotifications: PushPlugin | null = null;
let Fcm: FcmPlugin | null = null;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function loadPushPlugin(): Promise<PushPlugin | null> {
  if (PushNotifications) return PushNotifications;
  try {
    // Dynamic import — a static top-level import of the native bridge has
    // crashed cold start on devices where the plugin isn't registered yet.
    const mod = await import('@capacitor/push-notifications');
    PushNotifications = mod.PushNotifications;
    return PushNotifications;
  } catch (e) {
    console.warn('[Push] plugin unavailable (non-fatal):', e);
    return null;
  }
}

async function loadFcmPlugin(): Promise<FcmPlugin | null> {
  if (Fcm) return Fcm;
  try {
    const mod = await import('@capacitor-community/fcm');
    Fcm = mod.FCM;
    return Fcm;
  } catch (e) {
    console.warn('[Push] FCM plugin unavailable (non-fatal):', e);
    return null;
  }
}

/**
 * Remember where a notification tap should go until React is listening.
 * `offerId === null` means "open the offers list".
 */
export function setPushOpenHandler(handler: OpenHandler | null): void {
  openHandler = handler;
  if (handler && pendingOpen) {
    const pending = pendingOpen;
    pendingOpen = null;
    handler(pending.offerId);
  }
}

function deliverOpen(offerId: string | null): void {
  if (openHandler) openHandler(offerId);
  else pendingOpen = { offerId };
}

/**
 * Called whenever auth changes. Signed-in Firebase users (Google or
 * anonymous) get their token written to `fcm_tokens/{uid}`. Guests with
 * a `local_guest_*` id stay on the topics only — security rules reject
 * that write, and it is intentional.
 */
export function setBroadcastUser(uid: string | null | undefined): void {
  authUid = canSaveFcmToken(uid) ? uid : null;
  void persistToken();
}

async function persistToken(): Promise<void> {
  const uid = authUid;
  const token = latestToken;
  if (!uid || !token) return;
  const key = `${uid}:${token}`;
  if (key === lastSavedKey) return;

  const waits = [0, 1000, 3000];
  for (let attempt = 0; attempt < waits.length; attempt++) {
    if (waits[attempt] > 0) await delay(waits[attempt]);
    if (authUid !== uid || latestToken !== token) return;
    try {
      await firebaseService.saveFcmToken(uid, token, Capacitor.getPlatform());
      lastSavedKey = key;
      console.log('[Push] token saved');
      return;
    } catch (e) {
      console.warn('[Push] token save failed', attempt + 1, e);
    }
  }
}

async function subscribeTopics(): Promise<void> {
  const fcm = await loadFcmPlugin();
  if (!fcm) return;
  for (let i = 0; i < BROADCAST_TOPICS.length; i++) {
    const topic = BROADCAST_TOPICS[i];
    let subscribed = false;
    for (let attempt = 0; attempt < 3 && !subscribed; attempt++) {
      try {
        await fcm.subscribeTo({ topic });
        subscribed = true;
        console.log('[Push] subscribed', topic);
      } catch (e) {
        console.warn('[Push] subscribe failed', topic, attempt + 1, e);
        await delay(800 * (attempt + 1));
      }
    }
  }
}

/**
 * Registration yields an FCM token on Android. On iOS, AppDelegate
 * converts the APNs device token and posts the FCM token. `FCM.getToken()`
 * is the same registration token and is what topic subscription needs.
 */
async function captureFcmToken(fromRegistration: string | null): Promise<void> {
  if (fromRegistration) {
    latestToken = fromRegistration;
    await persistToken();
  }
  const fcm = await loadFcmPlugin();
  if (fcm) {
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const result = await fcm.getToken();
        const token = result && typeof result.token === 'string' ? result.token : '';
        if (token) {
          latestToken = token;
          await subscribeTopics();
          await persistToken();
          return;
        }
      } catch (e) {
        console.warn('[Push] getToken failed', attempt + 1, e);
      }
      await delay(700 * (attempt + 1));
    }
  }
  await subscribeTopics();
}

async function attachListeners(Push: PushPlugin): Promise<void> {
  if (listenersAttached) return;
  listenersAttached = true;
  // Capacitor 6 addListener returns a Promise — must await/catch or it
  // surfaces as an unhandledrejection (and the boot overlay kills the UI).
  await Promise.all([
    Push.addListener('registration', (token) => {
      try {
        const raw = token && typeof token === 'object' ? token.value : '';
        void captureFcmToken(typeof raw === 'string' && raw.length > 0 ? raw : null);
      } catch (e) {
        console.error('[Push] registration handler threw', e);
      }
    }),
    Push.addListener('registrationError', (err) => {
      console.error('[Push] registrationError', err);
    }),
    Push.addListener('pushNotificationReceived', (notification) => {
      console.log('[Push] foreground', notification && notification.title);
    }),
    Push.addListener('pushNotificationActionPerformed', (action) => {
      if (action && action.actionId === 'dismiss') return;
      deliverOpen(offerIdFromPushData(action));
    }),
  ]);
}

async function ensureChannel(Push: PushPlugin): Promise<void> {
  if (Capacitor.getPlatform() !== 'android') return;
  try {
    await Push.createChannel({
      id: ANDROID_NOTIFICATION_CHANNEL_ID,
      name: 'New codes',
      description: 'Alerts when a new discount code is added',
      importance: 4,
      visibility: 1,
      sound: 'default',
      lights: true,
      vibration: true,
    });
  } catch (e) {
    console.warn('[Push] createChannel failed', e);
  }
}

async function registerIfNeeded(Push: PushPlugin): Promise<void> {
  if (registerCalled) return;
  registerCalled = true;
  try {
    await Push.register();
    console.log('[Push] register() ok');
  } catch (e) {
    registerCalled = false;
    console.error('[Push] register() failed', e);
  }
}

async function requestPermissionSafely(Push: PushPlugin): Promise<boolean> {
  try {
    const current = await Push.checkPermissions();
    if (current.receive === 'granted') return true;
    if (current.receive === 'denied') {
      console.log('[Push] permission denied — enable notifications in system settings');
      return false;
    }

    if (Capacitor.getPlatform() === 'android') {
      // Register already ran. Wait so the permission dialog does not
      // land on top of the first frame or the app-open ad. Some OEM
      // ROMs still kill the activity when the dialog is accepted; the
      // token and topic subscription are already in flight by then.
      await delay(3000);
      const again = await Push.checkPermissions();
      if (again.receive === 'granted') return true;
      if (again.receive === 'denied') return false;
    }

    let last = 0;
    try { last = Number(localStorage.getItem(PERM_AT_KEY) || '0'); } catch { last = 0; }
    if (Number.isFinite(last) && last > 0 && Date.now() - last < PERM_RETRY_MS) {
      console.log('[Push] permission prompt skipped (asked recently)');
      return false;
    }
    try { localStorage.setItem(PERM_AT_KEY, String(Date.now())); } catch { /* private mode */ }

    const next = await Push.requestPermissions();
    return next.receive === 'granted';
  } catch (e) {
    console.warn('[Push] permission request failed', e);
    return false;
  }
}

async function boot(): Promise<void> {
  const Push = await loadPushPlugin();
  if (!Push) return;
  await attachListeners(Push);

  if (Capacitor.getPlatform() === 'android') {
    await ensureChannel(Push);
    await registerIfNeeded(Push);
    return;
  }

  try {
    const status = await Push.checkPermissions();
    if (status.receive === 'granted') await registerIfNeeded(Push);
  } catch (e) {
    console.warn('[Push] iOS permission check failed', e);
  }
}

/**
 * Call once, as early as possible. Attaches tap/token listeners and, on
 * Android, registers for an FCM token without showing a dialog.
 * iOS registration waits until permission is already granted.
 */
export function startBroadcastPush(): void {
  if (!Capacitor.isNativePlatform() || bootPromise) return;
  bootPromise = boot();
}

/**
 * Show the system notification prompt (Android 13+ POST_NOTIFICATIONS,
 * iOS alert/sound/badge). Call after AdMob's own tracking prompt so the
 * two system dialogs do not stack. No-ops on web.
 */
export async function requestNotificationPermission(): Promise<void> {
  if (!Capacitor.isNativePlatform()) return;
  startBroadcastPush();
  if (bootPromise) await bootPromise;
  if (permissionFlowStarted) return;
  permissionFlowStarted = true;

  const Push = await loadPushPlugin();
  if (!Push) return;
  const granted = await requestPermissionSafely(Push);
  if (Capacitor.getPlatform() === 'ios' && granted) {
    await registerIfNeeded(Push);
  }
}
