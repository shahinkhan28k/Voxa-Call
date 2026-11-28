import type { User as FirebaseUser } from 'firebase/auth';
import { resolveApiUrl } from './backend';

export type PushRegistrationState =
  | 'active'
  | 'default'
  | 'denied'
  | 'unsupported'
  | 'error';

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; i += 1) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

export async function syncPushSubscription(
  user: FirebaseUser | null
): Promise<PushRegistrationState> {
  if (
    typeof window === 'undefined' ||
    !('Notification' in window) ||
    !('serviceWorker' in navigator) ||
    !('PushManager' in window)
  ) {
    return 'unsupported';
  }

  if (Notification.permission === 'denied') return 'denied';
  if (Notification.permission !== 'granted') return 'default';
  if (!user) return 'default';

  try {
    const reg = await navigator.serviceWorker.ready;
    const keyRes = await fetch(resolveApiUrl('/api/push/vapid-public-key'));
    if (!keyRes.ok) return 'error';
    const { publicKey } = (await keyRes.json()) as { publicKey?: string };
    if (!publicKey) return 'error';

    const convertedKey = urlBase64ToUint8Array(publicKey);
    let sub = await reg.pushManager.getSubscription();

    if (sub && sub.options?.applicationServerKey) {
      const existingBytes = new Uint8Array(sub.options.applicationServerKey);
      const mismatch =
        existingBytes.length !== convertedKey.length ||
        existingBytes.some((b, idx) => b !== convertedKey[idx]);
      if (mismatch) {
        await sub.unsubscribe().catch(() => {});
        sub = null;
      }
    }

    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: convertedKey.buffer as ArrayBuffer,
      });
    }

    const token = await user.getIdToken();
    const res = await fetch(resolveApiUrl('/api/push/subscribe'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        subscription: sub.toJSON(),
        platform: navigator.userAgent.slice(0, 60),
      }),
    });

    return res.ok ? 'active' : 'error';
  } catch {
    return 'error';
  }
}

export async function unregisterPushSubscription(idToken?: string): Promise<void> {
  if (
    typeof window === 'undefined' ||
    !('serviceWorker' in navigator) ||
    !('PushManager' in window)
  ) {
    return;
  }

  try {
    const reg = await Promise.race([
      navigator.serviceWorker.getRegistration(),
      new Promise<undefined>((resolve) => window.setTimeout(() => resolve(undefined), 600)),
    ]);
    if (!reg) return;
    const sub = await Promise.race([
      reg.pushManager.getSubscription(),
      new Promise<null>((resolve) => window.setTimeout(() => resolve(null), 600)),
    ]);
    if (!sub) return;
    if (idToken) {
      const controller = new AbortController();
      const timer = window.setTimeout(() => controller.abort(), 800);
      await fetch(resolveApiUrl('/api/push/unsubscribe'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({ endpoint: sub.endpoint }),
        signal: controller.signal,
      })
        .catch(() => {})
        .finally(() => window.clearTimeout(timer));
    }
  } catch {
    // Ignore unsubscribe errors on logout
  }
}

export async function sendCallPushNotification(params: {
  idToken: string;
  receiverId: string;
  callId: string;
  callType: 'audio' | 'video';
  callerName: string;
  kind?: 'incoming_call' | 'call_ended';
}): Promise<void> {
  try {
    await fetch(resolveApiUrl('/api/push/notify-call'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${params.idToken}`,
      },
      body: JSON.stringify({
        receiverId: params.receiverId,
        callId: params.callId,
        callType: params.callType,
        callerName: params.callerName,
        kind: params.kind || 'incoming_call',
      }),
    });
  } catch {
    // Non-fatal fallback; Firestore + WS still run
  }
}
