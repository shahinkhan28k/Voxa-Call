import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import dotenv from 'dotenv';
import express from 'express';
import JSZip from 'jszip';
import * as webpush from 'web-push';
import { WebSocketServer, WebSocket } from 'ws';

dotenv.config();

const PORT = Number(process.env.PORT || 3000);
const ADMIN_EMAIL = 'shahinkhan28vvv@gmail.com';
const UPLOADS_DIR = path.resolve(process.cwd(), 'uploads');
const DATA_DIR = path.resolve(process.cwd(), '.data');
const VAPID_KEYS_PATH = path.resolve(DATA_DIR, 'vapid-keys.json');
const PUSH_SUBS_PATH = path.resolve(DATA_DIR, 'push-subscriptions.json');
const ANDROID_SOURCE_DIR = path.resolve(process.cwd(), 'android-source');
const ANDROID_RELEASES_DIR = path.resolve(process.cwd(), 'android-releases');
const ANDROID_BUILD_INFO_PATH = path.resolve(ANDROID_RELEASES_DIR, 'build-info.json');
const ANDROID_BUILD_SCRIPT = path.resolve(process.cwd(), 'scripts', 'build-android.mjs');
const FIREBASE_CONFIG_PATH = path.resolve(process.cwd(), 'firebase-applet-config.json');

if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

interface VapidKeys {
  publicKey: string;
  privateKey: string;
}

function loadOrCreateVapidKeys(): VapidKeys {
  const envPublic = (process.env.VAPID_PUBLIC_KEY || '').trim();
  const envPrivate = (process.env.VAPID_PRIVATE_KEY || '').trim();
  if (envPublic && envPrivate) {
    return { publicKey: envPublic, privateKey: envPrivate };
  }

  try {
    if (fs.existsSync(VAPID_KEYS_PATH)) {
      const saved = JSON.parse(fs.readFileSync(VAPID_KEYS_PATH, 'utf8')) as VapidKeys;
      if (saved.publicKey && saved.privateKey) {
        return saved;
      }
    }
  } catch {
    // Regenerate below if corrupted
  }

  const generated = webpush.generateVAPIDKeys();
  try {
    fs.writeFileSync(VAPID_KEYS_PATH, JSON.stringify(generated, null, 2), 'utf8');
  } catch {
    // Non-fatal if filesystem is read-only
  }
  return generated;
}

const vapidKeys = loadOrCreateVapidKeys();
const vapidSubject = (process.env.VAPID_SUBJECT || `mailto:${ADMIN_EMAIL}`).trim();
webpush.setVapidDetails(vapidSubject, vapidKeys.publicKey, vapidKeys.privateKey);

interface StoredPushSub {
  subscription: webpush.PushSubscription;
  platform?: string;
  updatedAt: number;
}

const pushSubscriptionsByUid = new Map<string, StoredPushSub[]>();

function loadPushSubscriptionsFromDisk() {
  try {
    if (!fs.existsSync(PUSH_SUBS_PATH)) return;
    const raw = JSON.parse(fs.readFileSync(PUSH_SUBS_PATH, 'utf8')) as Record<string, StoredPushSub[]>;
    for (const [uid, list] of Object.entries(raw)) {
      if (Array.isArray(list) && list.length > 0) {
        pushSubscriptionsByUid.set(uid, list);
      }
    }
  } catch {
    // Ignore read errors
  }
}

function savePushSubscriptionsToDisk() {
  try {
    const obj: Record<string, StoredPushSub[]> = {};
    for (const [uid, list] of pushSubscriptionsByUid.entries()) {
      if (list.length > 0) obj[uid] = list;
    }
    fs.writeFileSync(PUSH_SUBS_PATH, JSON.stringify(obj), 'utf8');
  } catch {
    // Non-fatal write error
  }
}

loadPushSubscriptionsFromDisk();

interface FirebaseClientConfig {
  apiKey: string;
  projectId: string;
  authDomain?: string;
  firestoreDatabaseId?: string;
}

function loadFirebaseConfig(): FirebaseClientConfig | null {
  try {
    if (!fs.existsSync(FIREBASE_CONFIG_PATH)) return null;
    return JSON.parse(fs.readFileSync(FIREBASE_CONFIG_PATH, 'utf8')) as FirebaseClientConfig;
  } catch {
    return null;
  }
}

interface VerifiedUser {
  uid: string;
  email: string;
  emailVerified: boolean;
  phoneNumber: string;
}

const tokenCache = new Map<string, { user: VerifiedUser; expiresAt: number }>();

async function verifyFirebaseIdToken(idToken: string): Promise<VerifiedUser | null> {
  if (!idToken || idToken.length > 4096) return null;

  const cached = tokenCache.get(idToken);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.user;
  }

  const fbConfig = loadFirebaseConfig();
  if (!fbConfig?.apiKey) return null;

  try {
    const response = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(fbConfig.apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken }),
      }
    );

    if (!response.ok) return null;
    const data = (await response.json()) as {
      users?: Array<{
        localId?: string;
        email?: string;
        emailVerified?: boolean;
        phoneNumber?: string;
      }>;
    };

    const record = data.users?.[0];
    if (!record?.localId) return null;

    const user: VerifiedUser = {
      uid: record.localId,
      email: record.email || '',
      emailVerified: Boolean(record.emailVerified),
      phoneNumber: record.phoneNumber || '',
    };

    tokenCache.set(idToken, { user, expiresAt: Date.now() + 5 * 60 * 1000 });
    return user;
  } catch {
    return null;
  }
}

function extractBearerToken(req: express.Request): string {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) return '';
  return header.slice(7).trim();
}

const ALLOWED_MIME_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'audio/webm': 'weba',
  'audio/ogg': 'ogg',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'application/pdf': 'pdf',
  'text/plain': 'txt',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
};

const uploadRateBuckets = new Map<string, { count: number; resetAt: number }>();

function checkUploadRateLimit(uid: string): boolean {
  const now = Date.now();
  const bucket = uploadRateBuckets.get(uid);
  if (!bucket || bucket.resetAt < now) {
    uploadRateBuckets.set(uid, { count: 1, resetAt: now + 60_000 });
    return true;
  }
  if (bucket.count >= 40) return false;
  bucket.count += 1;
  return true;
}

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));
app.use((_req, res, next) => {
  res.setHeader('Permissions-Policy', 'display-capture=()');
  next();
});

// Allow Web and Firebase Hosting origins to reach /api/* and /uploads/*
app.use(['/api', '/uploads'], (req, res, next) => {
  const origin = req.headers.origin;
  const fbConfig = loadFirebaseConfig();
  const fbOrigin = fbConfig?.projectId ? `https://${fbConfig.projectId}.firebaseapp.com` : '';
  if (
    origin &&
    (/^https?:\/\/localhost(:\d+)?$/.test(origin) ||
      /^https:\/\/[a-z0-9.\-]+\.run\.app$/.test(origin) ||
      origin === 'https://voxa-call.onrender.com' ||
      origin === fbOrigin)
  ) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-File-Name, X-File-Type');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition, Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  }
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  next();
});

// ICE Server configuration (STUN + optional TURN from environment variables)
app.get('/api/ice-servers', (_req, res) => {
  const iceServers: Array<{ urls: string | string[]; username?: string; credential?: string }> = [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
  ];

  const turnUrl = (process.env.TURN_URL || '').trim();
  const turnUsername = (process.env.TURN_USERNAME || '').trim();
  const turnCredential = (process.env.TURN_CREDENTIAL || '').trim();

  if (turnUrl) {
    iceServers.push({
      urls: turnUrl,
      ...(turnUsername ? { username: turnUsername } : {}),
      ...(turnCredential ? { credential: turnCredential } : {}),
    });
  }

  res.json({
    iceServers,
    turnConfigured: Boolean(turnUrl && turnUsername && turnCredential),
  });
});

// Web Push VAPID public key
app.get('/api/push/vapid-public-key', (_req, res) => {
  res.json({ publicKey: vapidKeys.publicKey });
});

// Register Web Push subscription for offline/background incoming call ring notifications
app.post('/api/push/subscribe', async (req, res) => {
  const token = extractBearerToken(req);
  const user = await verifyFirebaseIdToken(token);
  if (!user || (!user.emailVerified && !user.phoneNumber)) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }

  const body = req.body as {
    subscription?: webpush.PushSubscription;
    platform?: string;
  };
  const sub = body?.subscription;
  if (!sub || typeof sub.endpoint !== 'string' || !sub.keys?.p256dh || !sub.keys?.auth) {
    res.status(400).json({ error: 'Invalid push subscription' });
    return;
  }

  const existing = pushSubscriptionsByUid.get(user.uid) || [];
  const filtered = existing.filter((item) => item.subscription.endpoint !== sub.endpoint);
  filtered.push({
    subscription: sub,
    platform: String(body.platform || 'web').slice(0, 64),
    updatedAt: Date.now(),
  });
  pushSubscriptionsByUid.set(user.uid, filtered.slice(-8));
  savePushSubscriptionsToDisk();

  res.json({ ok: true, count: filtered.slice(-8).length });
});

// Remove Web Push subscription on sign-out or opt-out
app.post('/api/push/unsubscribe', async (req, res) => {
  const token = extractBearerToken(req);
  const user = await verifyFirebaseIdToken(token);
  if (!user) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }

  const endpoint = String((req.body as { endpoint?: string })?.endpoint || '');
  const existing = pushSubscriptionsByUid.get(user.uid) || [];
  const remaining = endpoint
    ? existing.filter((item) => item.subscription.endpoint !== endpoint)
    : [];

  if (remaining.length > 0) {
    pushSubscriptionsByUid.set(user.uid, remaining);
  } else {
    pushSubscriptionsByUid.delete(user.uid);
  }
  savePushSubscriptionsToDisk();
  res.json({ ok: true });
});

// Send high-priority Web Push notification when initiating or ending a call
app.post('/api/push/notify-call', async (req, res) => {
  const token = extractBearerToken(req);
  const user = await verifyFirebaseIdToken(token);
  if (!user || (!user.emailVerified && !user.phoneNumber)) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }

  const body = req.body as {
    receiverId?: string;
    callId?: string;
    callType?: 'audio' | 'video';
    callerName?: string;
    kind?: 'incoming_call' | 'call_ended';
  };

  const receiverId = String(body?.receiverId || '').trim();
  const callId = String(body?.callId || '').trim();
  const callType = body?.callType === 'video' ? 'video' : 'audio';
  const callerName = String(body?.callerName || 'Voxa Contact').slice(0, 100);
  const kind = body?.kind === 'call_ended' ? 'call_ended' : 'incoming_call';

  if (!receiverId || !callId) {
    res.status(400).json({ error: 'receiverId and callId are required' });
    return;
  }

  const subs = pushSubscriptionsByUid.get(receiverId) || [];
  if (subs.length === 0) {
    res.json({ ok: true, delivered: 0 });
    return;
  }

  const payload = JSON.stringify({
    type: kind,
    callId,
    callType,
    callerName,
    callerId: user.uid,
    title: kind === 'incoming_call' ? `Incoming ${callType} call` : 'Call ended',
    body:
      kind === 'incoming_call'
        ? `${callerName} is calling you on Voxa`
        : `${callerName} ended the call`,
  });

  let delivered = 0;
  const staleEndpoints = new Set<string>();

  await Promise.all(
    subs.map(async (entry) => {
      try {
        await webpush.sendNotification(entry.subscription, payload, {
          TTL: 60,
          urgency: 'high',
        });
        delivered += 1;
      } catch (err: unknown) {
        const statusCode = (err as { statusCode?: number })?.statusCode;
        if (statusCode === 404 || statusCode === 410) {
          staleEndpoints.add(entry.subscription.endpoint);
        }
      }
    })
  );

  if (staleEndpoints.size > 0) {
    const cleaned = subs.filter((s) => !staleEndpoints.has(s.subscription.endpoint));
    if (cleaned.length > 0) {
      pushSubscriptionsByUid.set(receiverId, cleaned);
    } else {
      pushSubscriptionsByUid.delete(receiverId);
    }
    savePushSubscriptionsToDisk();
  }

  res.json({ ok: true, delivered });
});

// Secure authenticated media & document upload
app.post(
  '/api/upload',
  express.raw({ type: '*/*', limit: '25mb' }),
  async (req, res) => {
    const token = extractBearerToken(req);
    const user = await verifyFirebaseIdToken(token);
    if (!user || (!user.emailVerified && !user.phoneNumber)) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    if (!checkUploadRateLimit(user.uid)) {
      res.status(429).json({ error: 'Upload rate limit exceeded. Please wait a minute.' });
      return;
    }

    const rawMime = String(req.headers['x-file-type'] || '').split(';')[0].trim().toLowerCase();
    const ext = ALLOWED_MIME_EXT[rawMime];
    if (!ext) {
      res.status(400).json({ error: 'Unsupported file type' });
      return;
    }

    const buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (buffer.length === 0 || buffer.length > 25 * 1024 * 1024) {
      res.status(400).json({ error: 'File must be between 1 byte and 25 MB' });
      return;
    }

    const safeFileName = `${crypto.randomUUID()}.${ext}`;
    const targetPath = path.resolve(UPLOADS_DIR, safeFileName);
    if (!targetPath.startsWith(UPLOADS_DIR + path.sep)) {
      res.status(400).json({ error: 'Invalid upload path' });
      return;
    }

    fs.writeFileSync(targetPath, buffer);

    const rawOriginalName = String(req.headers['x-file-name'] || `attachment.${ext}`);
    const sanitizedName = rawOriginalName.replace(/[^a-zA-Z0-9._\- ]/g, '_').slice(0, 120);

    res.status(201).json({
      url: `/uploads/${safeFileName}`,
      name: sanitizedName,
      size: buffer.length,
      mime: rawMime,
    });
  }
);

// Serve uploaded media safely with nosniff + optional forced download header
app.get('/uploads/:filename', (req, res) => {
  const filename = String(req.params.filename || '');
  if (!/^[a-zA-Z0-9_\-]+\.[a-z0-9]{2,5}$/.test(filename)) {
    res.status(400).json({ error: 'Invalid filename' });
    return;
  }

  const targetPath = path.resolve(UPLOADS_DIR, filename);
  if (!targetPath.startsWith(UPLOADS_DIR + path.sep) || !fs.existsSync(targetPath)) {
    res.status(404).json({ error: 'File not found' });
    return;
  }

  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');

  if (req.query.download === '1') {
    const requestedName = String(req.query.name || filename)
      .replace(/[^a-zA-Z0-9._\- ]/g, '_')
      .slice(0, 120) || filename;
    res.setHeader('Content-Disposition', `attachment; filename="${requestedName}"`);
  }

  res.sendFile(targetPath);
});

// Connected WebSocket map
const wsClients = new Map<string, Set<WebSocket>>();

interface PendingCallSignal {
  from: string;
  chatId: string;
  payload: {
    kind: string;
    callId: string;
    callerName?: string;
    callType?: 'audio' | 'video';
  };
  expiresAt: number;
}

const PENDING_CALL_TTL_MS = 45_000;
const pendingCallSignals = new Map<string, PendingCallSignal[]>();

async function isDelegatedFirestoreAdmin(uid: string, idToken: string): Promise<boolean> {
  const fbConfig = loadFirebaseConfig();
  if (!fbConfig?.projectId || !idToken) return false;
  const dbId = fbConfig.firestoreDatabaseId || '(default)';
  try {
    const res = await fetch(
      `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
        fbConfig.projectId
      )}/databases/${encodeURIComponent(dbId)}/documents/admins/${encodeURIComponent(uid)}`,
      {
        headers: { Authorization: `Bearer ${idToken}` },
      }
    );
    if (!res.ok) return false;
    const data = (await res.json()) as {
      fields?: { role?: { stringValue?: string } };
    };
    return data.fields?.role?.stringValue === 'admin';
  } catch {
    return false;
  }
}

// Server & Call Infrastructure Health (detailed telemetry strictly for verified Admin)
app.get('/api/health', async (req, res) => {
  const token = extractBearerToken(req);
  const user = token ? await verifyFirebaseIdToken(token) : null;
  const isPrimaryAdmin = Boolean(user && user.email === ADMIN_EMAIL && user.emailVerified);
  const isAdmin =
    isPrimaryAdmin || (user ? await isDelegatedFirestoreAdmin(user.uid, token) : false);

  if (!isAdmin) {
    res.json({ ok: true });
    return;
  }

  let uploadsCount = 0;
  let uploadsBytes = 0;
  try {
    const files = fs.readdirSync(UPLOADS_DIR);
    uploadsCount = files.length;
    for (const file of files) {
      const fp = path.resolve(UPLOADS_DIR, file);
      if (fp.startsWith(UPLOADS_DIR + path.sep)) {
        uploadsBytes += fs.statSync(fp).size;
      }
    }
  } catch {
    // Ignore read errors
  }

  let totalSockets = 0;
  for (const set of wsClients.values()) {
    totalSockets += set.size;
  }

  res.json({
    ok: true,
    uptimeSeconds: Math.floor(process.uptime()),
    memoryUsageMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
    activeUsersConnected: wsClients.size,
    activeWsSockets: totalSockets,
    pushSubscribersCount: pushSubscriptionsByUid.size,
    uploadsCount,
    uploadsStorageMb: Number((uploadsBytes / (1024 * 1024)).toFixed(2)),
    turnConfigured: Boolean(process.env.TURN_URL && process.env.TURN_USERNAME && process.env.TURN_CREDENTIAL),
    nodeVersion: process.version,
  });
});

const ANDROID_EXCLUDED_NAMES = new Set([
  '.gradle',
  'build',
  'keystore.properties',
  'local.properties',
  'www',
]);

function collectAndroidFiles(dir: string, baseDir: string): Array<{ path: string; content: string }> {
  if (!fs.existsSync(dir)) return [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const results: Array<{ path: string; content: string }> = [];
  for (const entry of entries) {
    if (ANDROID_EXCLUDED_NAMES.has(entry.name)) continue;
    const full = path.resolve(dir, entry.name);
    if (!full.startsWith(baseDir + path.sep)) continue;
    if (entry.isDirectory()) {
      results.push(...collectAndroidFiles(full, baseDir));
    } else if (entry.isFile()) {
      if (/\.(png|jpg|jpeg|webp|keystore|jks|apk|aab)$/i.test(entry.name)) continue;
      const rel = path.relative(baseDir, full).replace(/\\/g, '/');
      results.push({ path: rel, content: fs.readFileSync(full, 'utf8') });
    }
  }
  return results;
}

function hasAndroidToolchain(): boolean {
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || '/opt/android-sdk';
  const gradle = '/opt/gradle/gradle-8.10.2/bin/gradle';
  const javaHome =
    process.env.JAVA_HOME ||
    (fs.existsSync('/usr/lib/jvm/java-17-openjdk-amd64')
      ? '/usr/lib/jvm/java-17-openjdk-amd64'
      : '/usr/lib/jvm/java-17-openjdk');
  return fs.existsSync(sdk) && fs.existsSync(gradle) && fs.existsSync(javaHome);
}

const ANDROID_PARTS_DIR = path.resolve(ANDROID_RELEASES_DIR, 'parts');

interface AndroidArtifactInfo {
  filename: string;
  sizeBytes: number;
  sha256: string;
  parts?: string[];
}

interface AndroidBuildInfo {
  appName: string;
  packageName: string;
  versionName: string;
  versionCode: number;
  minSdk: number;
  targetSdk: number;
  androidRange: string;
  websiteHash: string;
  builtAt: string;
  signingCertSha256?: string;
  liveAppUrl: string;
  apk?: AndroidArtifactInfo;
  aab?: AndroidArtifactInfo;
}

function readAndroidBuildInfo(): AndroidBuildInfo | null {
  try {
    if (!fs.existsSync(ANDROID_BUILD_INFO_PATH)) return null;
    return JSON.parse(fs.readFileSync(ANDROID_BUILD_INFO_PATH, 'utf8')) as AndroidBuildInfo;
  } catch {
    return null;
  }
}

function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function verifyOrReassembleArtifact(targetPath: string, meta?: AndroidArtifactInfo): boolean {
  if (!meta?.sha256) {
    return fs.existsSync(targetPath) && fs.statSync(targetPath).size > 100_000;
  }

  try {
    if (fs.existsSync(targetPath)) {
      const existingHash = sha256Buffer(fs.readFileSync(targetPath));
      if (existingHash === meta.sha256) {
        return true;
      }
    }

    if (!Array.isArray(meta.parts) || meta.parts.length === 0 || !fs.existsSync(ANDROID_PARTS_DIR)) {
      return false;
    }

    const buffers: Buffer[] = [];
    for (const partName of meta.parts) {
      if (!/^[a-z0-9.\-_]+$/i.test(partName)) return false;
      const partPath = path.resolve(ANDROID_PARTS_DIR, partName);
      if (!partPath.startsWith(ANDROID_PARTS_DIR + path.sep) || !fs.existsSync(partPath)) {
        return false;
      }
      buffers.push(fs.readFileSync(partPath));
    }

    const combined = Buffer.concat(buffers);
    if (sha256Buffer(combined) !== meta.sha256) {
      return false;
    }

    if (!fs.existsSync(ANDROID_RELEASES_DIR)) {
      fs.mkdirSync(ANDROID_RELEASES_DIR, { recursive: true });
    }
    const tempPath = `${targetPath}.tmp`;
    fs.writeFileSync(tempPath, combined);
    fs.renameSync(tempPath, targetPath);
    return true;
  } catch {
    return false;
  }
}

function ensureAndroidReleaseBinaries(): AndroidBuildInfo | null {
  const info = readAndroidBuildInfo();
  if (!info) return null;
  const apkPath = path.resolve(ANDROID_RELEASES_DIR, 'voxa-release.apk');
  const aabPath = path.resolve(ANDROID_RELEASES_DIR, 'voxa-release.aab');
  verifyOrReassembleArtifact(apkPath, info.apk);
  verifyOrReassembleArtifact(aabPath, info.aab);
  return info;
}

let androidBuildInProgress: Promise<{ ok: boolean; error?: string }> | null = null;

function runAndroidBuild(force = false): Promise<{ ok: boolean; error?: string }> {
  if (androidBuildInProgress) return androidBuildInProgress;
  if (!fs.existsSync(ANDROID_BUILD_SCRIPT) || !hasAndroidToolchain()) {
    return Promise.resolve({ ok: false, error: 'Android build toolchain is not available on this host.' });
  }

  androidBuildInProgress = new Promise((resolve) => {
    const args = [ANDROID_BUILD_SCRIPT];
    if (force) args.push('--force');
    execFile(process.execPath, args, { cwd: process.cwd(), timeout: 10 * 60 * 1000 }, (err, _stdout, stderr) => {
      androidBuildInProgress = null;
      if (err) {
        resolve({ ok: false, error: stderr || err.message });
      } else {
        resolve({ ok: true });
      }
    });
  });
  return androidBuildInProgress;
}

app.get('/api/android/status', async (req, res) => {
  const token = extractBearerToken(req);
  const user = await verifyFirebaseIdToken(token);
  if (!user) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }

  const info = ensureAndroidReleaseBinaries();
  const apkPath = path.resolve(ANDROID_RELEASES_DIR, 'voxa-release.apk');
  const aabPath = path.resolve(ANDROID_RELEASES_DIR, 'voxa-release.aab');
  const apkReady = verifyOrReassembleArtifact(apkPath, info?.apk);
  const aabReady = verifyOrReassembleArtifact(aabPath, info?.aab);
  const isPrimaryAdmin = Boolean(user.email === ADMIN_EMAIL && user.emailVerified);
  const isAdmin = isPrimaryAdmin || (await isDelegatedFirestoreAdmin(user.uid, token));

  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.json({
    apkReady,
    aabReady,
    building: Boolean(androidBuildInProgress),
    canRebuildOnServer: isAdmin && hasAndroidToolchain(),
    buildInfo: info,
  });
});

app.post('/api/android/rebuild', async (req, res) => {
  const token = extractBearerToken(req);
  const user = await verifyFirebaseIdToken(token);
  if (!user) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }
  const isPrimaryAdmin = Boolean(user.email === ADMIN_EMAIL && user.emailVerified);
  const isAdmin = isPrimaryAdmin || (await isDelegatedFirestoreAdmin(user.uid, token));
  if (!isAdmin) {
    res.status(403).json({ error: 'Admin permission required' });
    return;
  }

  const result = await runAndroidBuild(true);
  if (!result.ok) {
    res.status(500).json({ error: result.error || 'Android build failed' });
    return;
  }
  res.json({ ok: true, buildInfo: readAndroidBuildInfo() });
});

app.get('/api/download-android/apk', async (req, res) => {
  const token = extractBearerToken(req);
  const user = await verifyFirebaseIdToken(token);
  if (!user) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }

  const info = ensureAndroidReleaseBinaries();
  const apkPath = path.resolve(ANDROID_RELEASES_DIR, 'voxa-release.apk');
  if (!verifyOrReassembleArtifact(apkPath, info?.apk) || !fs.existsSync(apkPath)) {
    res.status(404).json({ error: 'APK build not ready yet' });
    return;
  }

  const filename = info?.apk?.filename || 'voxa-release.apk';
  const stat = fs.statSync(apkPath);
  res.setHeader('Content-Type', 'application/vnd.android.package-archive');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('Content-Length', String(stat.size));
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.sendFile(apkPath);
});

app.get('/api/download-android/aab', async (req, res) => {
  const token = extractBearerToken(req);
  const user = await verifyFirebaseIdToken(token);
  if (!user) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }

  const info = ensureAndroidReleaseBinaries();
  const aabPath = path.resolve(ANDROID_RELEASES_DIR, 'voxa-release.aab');
  if (!verifyOrReassembleArtifact(aabPath, info?.aab) || !fs.existsSync(aabPath)) {
    res.status(404).json({ error: 'AAB build not ready yet' });
    return;
  }

  const filename = info?.aab?.filename || 'voxa-playstore.aab';
  const stat = fs.statSync(aabPath);
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('Content-Length', String(stat.size));
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.sendFile(aabPath);
});

app.get('/api/android-source', async (req, res) => {
  const token = extractBearerToken(req);
  const user = await verifyFirebaseIdToken(token);
  if (!user) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }
  const fbConfig = loadFirebaseConfig();
  const info = ensureAndroidReleaseBinaries();
  const files = collectAndroidFiles(ANDROID_SOURCE_DIR, ANDROID_SOURCE_DIR);
  res.json({
    files,
    meta: {
      appName: 'Voxa',
      packageName: 'com.claro.app',
      versionName: info?.versionName || '1.5.0',
      versionCode: info?.versionCode || 25,
      minSdk: 24,
      targetSdk: 35,
      androidRange: 'Android 7.0 (API 24) – Android 15+ (API 35)',
      firebaseProjectId: fbConfig?.projectId || '',
      liveAppUrl: 'https://ais-pre-s2zlsnnzn6n5ykv4mhd2yh-533598165391.asia-southeast1.run.app',
    },
  });
});

app.get('/api/download-android-source', async (req, res) => {
  const token = extractBearerToken(req);
  const user = await verifyFirebaseIdToken(token);
  if (!user) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }

  const zip = new JSZip();
  const files = collectAndroidFiles(ANDROID_SOURCE_DIR, ANDROID_SOURCE_DIR);
  for (const f of files) {
    zip.file(`android-source/${f.path}`, f.content);
  }

  const fbPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
  if (fs.existsSync(fbPath)) {
    zip.file('firebase-applet-config.json', fs.readFileSync(fbPath, 'utf8'));
  }
  const rulesPath = path.resolve(process.cwd(), 'firestore.rules');
  if (fs.existsSync(rulesPath)) {
    zip.file('firestore.rules', fs.readFileSync(rulesPath, 'utf8'));
  }
  const bpPath = path.resolve(process.cwd(), 'firebase-blueprint.json');
  if (fs.existsSync(bpPath)) {
    zip.file('firebase-blueprint.json', fs.readFileSync(bpPath, 'utf8'));
  }

  const buffer = await zip.generateAsync({ type: 'nodebuffer' });
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', 'attachment; filename="voxa-android-project.zip"');
  res.send(buffer);
});

async function startServer() {
  const server = http.createServer(app);

  // Real-Time WebSocket Server for presence pings, typing indicators, & fast signaling relay
  const wss = new WebSocketServer({ noServer: true });
  const viteKeepAliveWss =
    process.env.NODE_ENV !== 'production' ? new WebSocketServer({ noServer: true }) : null;

  viteKeepAliveWss?.on('connection', (ws, req) => {
    const wsProto = String(req.headers['sec-websocket-protocol'] || '');
    if (wsProto.includes('vite-ping')) {
      try {
        ws.close(1000);
      } catch {
        // Ignore close errors
      }
      return;
    }

    try {
      ws.send(JSON.stringify({ type: 'connected' }));
    } catch {
      // Ignore send errors on closing socket
    }

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(String(raw)) as { type?: string };
        if (msg.type === 'ping' && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'ping' }));
        }
      } catch {
        // Ignore non-JSON keepalive frames
      }
    });

    ws.on('error', () => {});
  });

  server.on('upgrade', (req, socket, head) => {
    try {
      const pathname = new URL(req.url || '/', 'http://localhost').pathname;
      if (pathname === '/ws') {
        wss.handleUpgrade(req, socket, head, (ws) => {
          wss.emit('connection', ws, req);
        });
        return;
      }

      const wsProto = String(req.headers['sec-websocket-protocol'] || '');
      if (
        viteKeepAliveWss &&
        (wsProto.includes('vite-hmr') || wsProto.includes('vite-ping'))
      ) {
        viteKeepAliveWss.handleUpgrade(req, socket, head, (ws) => {
          viteKeepAliveWss.emit('connection', ws, req);
        });
        return;
      }
    } catch {
      // Fall through to destroy invalid upgrade socket
    }
    socket.destroy();
  });

  wss.on('connection', (ws) => {
    let authedUid: string | null = null;

    ws.on('message', async (raw) => {
      try {
        const msg = JSON.parse(String(raw)) as {
          type?: string;
          token?: string;
          to?: string;
          chatId?: string;
          payload?: unknown;
        };

        if (msg.type === 'auth' && typeof msg.token === 'string') {
          const user = await verifyFirebaseIdToken(msg.token);
          if (!user) {
            ws.send(JSON.stringify({ type: 'auth_error' }));
            ws.close();
            return;
          }
          authedUid = user.uid;
          if (!wsClients.has(authedUid)) {
            wsClients.set(authedUid, new Set());
          }
          wsClients.get(authedUid)?.add(ws);
          ws.send(JSON.stringify({ type: 'auth_ok', uid: authedUid }));

          // Deliver any recent unanswered incoming call signals that arrived while socket reconnected
          const queued = pendingCallSignals.get(authedUid);
          if (queued && queued.length > 0) {
            const now = Date.now();
            const validSignals = queued.filter((item) => item.expiresAt > now);
            pendingCallSignals.delete(authedUid);
            for (const item of validSignals) {
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(
                  JSON.stringify({
                    type: 'call_signal',
                    from: item.from,
                    chatId: item.chatId,
                    payload: item.payload,
                  })
                );
              }
            }
          }
          return;
        }

        if (!authedUid) return;

        if (msg.type === 'ping') {
          ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
          return;
        }

        if (
          (msg.type === 'typing' || msg.type === 'call_signal' || msg.type === 'delivery_ack') &&
          typeof msg.to === 'string'
        ) {
          if (msg.type === 'call_signal' && msg.payload && typeof msg.payload === 'object') {
            const sigPayload = msg.payload as {
              kind?: string;
              callId?: string;
              callerName?: string;
              callType?: 'audio' | 'video';
            };
            if (sigPayload.kind === 'incoming_call' && sigPayload.callId) {
              const now = Date.now();
              const existing = (pendingCallSignals.get(msg.to) || []).filter(
                (item) => item.expiresAt > now && item.payload.callId !== sigPayload.callId
              );
              existing.push({
                from: authedUid,
                chatId: msg.chatId || '',
                payload: {
                  kind: 'incoming_call',
                  callId: sigPayload.callId,
                  callerName: sigPayload.callerName,
                  callType: sigPayload.callType,
                },
                expiresAt: now + PENDING_CALL_TTL_MS,
              });
              pendingCallSignals.set(msg.to, existing.slice(-5));
            } else if (sigPayload.kind === 'call_ended' && sigPayload.callId) {
              const remaining = (pendingCallSignals.get(msg.to) || []).filter(
                (item) => item.payload.callId !== sigPayload.callId
              );
              if (remaining.length > 0) {
                pendingCallSignals.set(msg.to, remaining);
              } else {
                pendingCallSignals.delete(msg.to);
              }
            }
          }

          const targets = wsClients.get(msg.to);
          if (targets) {
            const envelope = JSON.stringify({
              type: msg.type,
              from: authedUid,
              chatId: msg.chatId || '',
              payload: msg.payload ?? null,
            });
            for (const targetWs of targets) {
              if (targetWs.readyState === WebSocket.OPEN) {
                targetWs.send(envelope);
              }
            }
          }
        }
      } catch {
        // Ignore malformed frames
      }
    });

    ws.on('close', () => {
      if (authedUid) {
        const set = wsClients.get(authedUid);
        if (set) {
          set.delete(ws);
          if (set.size === 0) wsClients.delete(authedUid);
        }
      }
    });
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false, ws: false },
      appType: 'spa',
    });

    app.get('/@vite/client', async (req, res, next) => {
      try {
        const result = await vite.transformRequest(req.originalUrl || '/@vite/client');
        if (!result) {
          next();
          return;
        }
        const fixedCode = result.code
          .replace(/const serverHost = "[^"]*";/, 'const serverHost = `${importMetaUrl.host}/`;')
          .replace(/const hmrPort = \d+;/, 'const hmrPort = null;')
          .replace(/const socketHost = `[^`]+`;/, 'const socketHost = `${importMetaUrl.host}/`;')
          .replace(
            /const directSocketHost = "[^"]*";/,
            'const directSocketHost = `${importMetaUrl.host}/`;'
          );
        res.status(200);
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        res.send(fixedCode);
      } catch {
        next();
      }
    });

    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(
      express.static(distDir, {
        setHeaders(res, filePath) {
          if (filePath.endsWith('index.html') || filePath.endsWith('sw.js')) {
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
          }
        },
      })
    );
    app.get('*', (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.sendFile(path.resolve(distDir, 'index.html'));
    });
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Voxa server running on http://0.0.0.0:${PORT}`);
    ensureAndroidReleaseBinaries();
    if (hasAndroidToolchain()) {
      void runAndroidBuild(false);
    }
  });
}

startServer();
