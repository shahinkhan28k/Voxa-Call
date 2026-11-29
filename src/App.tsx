import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  deleteUser,
  onAuthStateChanged,
  signOut,
  updatePassword,
  updateProfile,
  User as FirebaseUser,
} from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
} from 'firebase/firestore';
import {
  Bell,
  Crown,
  Lock,
  LogOut,
  MessageSquare,
  Moon,
  Phone,
  PhoneCall,
  PhoneIncoming,
  PhoneMissed,
  PhoneOutgoing,
  Plus,
  RefreshCw,
  Search,
  Send,
  Settings as SettingsIcon,
  Shield,
  ShieldCheck,
  Smartphone,
  Sun,
  Trash2,
  Upload,
  UserPlus,
  Users,
  Video,
  Wifi,
  X,
} from 'lucide-react';
import { auth, db, handleFirestoreError, OperationType } from './firebase';
import { extractPhoneFromInternalEmail, isInternalPhoneAuthEmail } from './lib/authHelpers';
import { resolveWsUrl } from './lib/backend';
import {
  buildInviteSmsUrl,
  getCanonicalPhoneKey,
  mergeSyncedPhoneContacts,
  normalizePhoneVariants,
  parseManualPhoneContacts,
  parseVCardText,
  requestDevicePhoneContacts,
} from './lib/contacts';
import { ensureDeviceKeyPair } from './lib/crypto';
import { encodePersistentAvatarDataUrl } from './lib/media';
import {
  PushRegistrationState,
  sendCallPushNotification,
  syncPushSubscription,
  unregisterPushSubscription,
} from './lib/pushNotifications';
import { playMessageSound } from './lib/sound';
import type {
  ActiveTab,
  AdminRoleDoc,
  BlockedUserDoc,
  CallDoc,
  ChatDoc,
  ContactDoc,
  DataMode,
  NotificationDoc,
  OnlineStatus,
  SyncedPhoneContact,
  SystemConfigDoc,
  UserDirectoryEntry,
  UserPrivate,
  UserRole,
} from './types';
import { ADMIN_EMAIL, VALIDATION_LIMITS } from './types';
import { AdminDashboard } from './components/AdminDashboard';
import { AndroidSourceModal } from './components/AndroidSourceModal';
import { AuthView, PendingProfileMeta } from './components/AuthView';
import { Avatar } from './components/Avatar';
import { CallOverlay, preloadIceServers } from './components/CallOverlay';
import { ChatWindow } from './components/ChatWindow';
import { OfflineIndicator, PWAInstallButton } from './components/PWAInstallButton';
import { ScreenPrivacyGuard } from './components/ScreenPrivacyGuard';

function sanitizeUsername(raw: string, uid: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_.]/g, '').slice(0, 30);
  if (cleaned.length >= 2) return cleaned;
  return `user_${uid.slice(0, 6)}`;
}

const PRESENCE_STALE_MS = 70_000;

function resolveActiveStatus(
  onlineStatus?: OnlineStatus,
  lastSeen?: Timestamp,
  nowMs: number = Date.now(),
  allowShow: boolean = true
): OnlineStatus {
  if (!allowShow || onlineStatus !== 'online') return 'offline';
  const ts = lastSeen?.toMillis?.();
  if (!ts) return 'online';
  return nowMs - ts <= PRESENCE_STALE_MS ? 'online' : 'offline';
}

export default function App() {
  const [firebaseUser, setFirebaseUser] = useState<FirebaseUser | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [authRefreshTick, setAuthRefreshTick] = useState(0);
  const [pendingMeta, setPendingMeta] = useState<PendingProfileMeta>(() => {
    try {
      const raw = localStorage.getItem('voxa_pending_meta');
      return raw ? (JSON.parse(raw) as PendingProfileMeta) : {};
    } catch {
      return {};
    }
  });

  const [darkMode, setDarkMode] = useState<boolean>(() => {
    return (localStorage.getItem('voxa_theme') ?? localStorage.getItem('claro_theme')) === 'dark';
  });
  const [dataMode, setDataMode] = useState<DataMode>(() => {
    const saved = localStorage.getItem('voxa_data_mode') ?? localStorage.getItem('claro_data_mode');
    if (saved === 'standard' || saved === 'saver' || saved === 'text_only') return saved;
    return 'standard';
  });

  const [activeTab, setActiveTab] = useState<ActiveTab>('chats');
  const [showAdmin, setShowAdmin] = useState(false);
  const [showAndroidModal, setShowAndroidModal] = useState(false);

  const [userProfile, setUserProfile] = useState<UserPrivate | null>(null);
  const [userRole, setUserRole] = useState<UserRole>('user');
  const [maintenanceMode, setMaintenanceMode] = useState(false);
  const [screenProtectionEnabled, setScreenProtectionEnabled] = useState(false);
  const [myPrivateKey, setMyPrivateKey] = useState<CryptoKey | null>(null);
  const [myPublicJwk, setMyPublicJwk] = useState<string>('');
  const [initError, setInitError] = useState<Error | null>(null);

  const [peerProfiles, setPeerProfiles] = useState<Record<string, UserDirectoryEntry>>({});
  const [chats, setChats] = useState<ChatDoc[]>([]);
  const [optimisticChats, setOptimisticChats] = useState<Record<string, ChatDoc>>({});
  const [calls, setCalls] = useState<CallDoc[]>([]);
  const [contacts, setContacts] = useState<ContactDoc[]>([]);
  const [blockedUsers, setBlockedUsers] = useState<BlockedUserDoc[]>([]);
  const [notifications, setNotifications] = useState<NotificationDoc[]>([]);

  const [selectedChatId, setSelectedChatId] = useState<string | null>(null);
  const [activeCall, setActiveCall] = useState<CallDoc | null>(null);
  const [autoAcceptCallId, setAutoAcceptCallId] = useState<string | null>(null);

  const [chatSearch, setChatSearch] = useState('');
  const [contactSearch, setContactSearch] = useState('');
  const [contactSearchResults, setContactSearchResults] = useState<UserDirectoryEntry[]>([]);
  const [contactSearching, setContactSearching] = useState(false);
  const [contactSearchError, setContactSearchError] = useState<string | null>(null);
  const [contactSelfMatched, setContactSelfMatched] = useState(false);
  const [syncedPhoneContacts, setSyncedPhoneContacts] = useState<SyncedPhoneContact[]>([]);
  const [phoneMatchedAccounts, setPhoneMatchedAccounts] = useState<Record<string, UserDirectoryEntry>>({});
  const [syncingPhoneContacts, setSyncingPhoneContacts] = useState(false);
  const [showPhoneImportModal, setShowPhoneImportModal] = useState(false);
  const [manualContactsInput, setManualContactsInput] = useState('');
  const [phoneSyncFeedback, setPhoneSyncFeedback] = useState<string | null>(null);
  const vcfInputRef = useRef<HTMLInputElement | null>(null);

  const [newChatSearch, setNewChatSearch] = useState('');
  const [newChatResults, setNewChatResults] = useState<UserDirectoryEntry[]>([]);
  const [newChatSearching, setNewChatSearching] = useState(false);
  const [newChatSearchError, setNewChatSearchError] = useState<string | null>(null);
  const [newChatSelfMatched, setNewChatSelfMatched] = useState(false);
  const [showNewChatModal, setShowNewChatModal] = useState(false);
  const [showNotifications, setShowNotifications] = useState(false);
  const [chatOverlayOpen, setChatOverlayOpen] = useState(false);
  const navDepthRef = useRef(0);
  const ignoringPopCountRef = useRef(0);
  const notifiedCallIdsRef = useRef<Set<string>>(new Set());
  const [browserNotifPerm, setBrowserNotifPerm] = useState<string>(() => {
    if (typeof window === 'undefined' || !('Notification' in window)) return 'unsupported';
    return Notification.permission;
  });
  const [pushState, setPushState] = useState<PushRegistrationState>('default');

  // Settings form state
  const [editFullName, setEditFullName] = useState('');
  const [editUsername, setEditUsername] = useState('');
  const [editPhoneNumber, setEditPhoneNumber] = useState('');
  const [editAbout, setEditAbout] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [settingsMsg, setSettingsMsg] = useState<string | null>(null);
  const [savingAvatar, setSavingAvatar] = useState(false);
  const [deleteConfirm, setDeleteConfirm] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);

  // WebSocket & presence refs
  const wsRef = useRef<WebSocket | null>(null);
  const [wsTypingMap, setWsTypingMap] = useState<Record<string, boolean>>({});
  const profilePicInputRef = useRef<HTMLInputElement | null>(null);
  const androidForegroundRef = useRef<boolean>(true);
  const showOnlineStatusRef = useRef<boolean>(true);
  const [presenceNow, setPresenceNow] = useState<number>(() => Date.now());
  const contactsRef = useRef<ContactDoc[]>(contacts);
  const peerProfilesRef = useRef<Record<string, UserDirectoryEntry>>(peerProfiles);
  const searchCacheRef = useRef<
    Map<string, { ts: number; results: UserDirectoryEntry[]; matchedSelf: boolean }>
  >(new Map());
  contactsRef.current = contacts;
  peerProfilesRef.current = peerProfiles;

  const requestBrowserNotifPermission = useCallback(async () => {
    if (typeof window === 'undefined' || !('Notification' in window)) return;
    try {
      const result = await Notification.requestPermission();
      setBrowserNotifPerm(result);
      if (result === 'granted' && firebaseUser) {
        const regState = await syncPushSubscription(firebaseUser);
        setPushState(regState);
      }
    } catch {
      // Ignore permission request failure
    }
  }, [firebaseUser]);

  const notifyIncomingCall = useCallback(
    (callId: string, callerName: string, callType: 'audio' | 'video', forceUpdate = false) => {
      if (!forceUpdate && notifiedCallIdsRef.current.has(callId)) return;
      notifiedCallIdsRef.current.add(callId);

      window.ClaroAndroid?.showIncomingCallNotification?.(callId, callerName, callType);

      if (
        !window.ClaroAndroid &&
        typeof window !== 'undefined' &&
        'Notification' in window &&
        Notification.permission === 'granted' &&
        (document.hidden || !document.hasFocus())
      ) {
        const title = `Incoming ${callType} call`;
        const options: NotificationOptions & {
          vibrate?: number[];
          renotify?: boolean;
          actions?: Array<{ action: string; title: string }>;
        } = {
          body: `${callerName} is calling you on Voxa`,
          tag: `call_${callId}`,
          icon: '/pwa-192x192.png',
          badge: '/pwa-192x192.png',
          requireInteraction: true,
          renotify: true,
          vibrate: [400, 150, 400, 150, 400],
          actions: [
            { action: 'answer', title: 'Answer' },
            { action: 'decline', title: 'Decline' },
          ],
          data: { callId },
        };

        if ('serviceWorker' in navigator) {
          void navigator.serviceWorker.ready
            .then((reg) => reg.showNotification(title, options))
            .catch(() => {
              try {
                const n = new Notification(title, options);
                n.onclick = () => {
                  window.focus();
                  n.close();
                };
              } catch {
                // Ignore Notification constructor errors on mobile browsers
              }
            });
        } else {
          try {
            const n = new Notification(title, options);
            n.onclick = () => {
              window.focus();
              n.close();
            };
          } catch {
            // Ignore browser notification errors
          }
        }
      }
    },
    []
  );

  // Apply Dark/Light Theme class to <html>
  useEffect(() => {
    const root = document.documentElement;
    if (darkMode) {
      root.classList.add('dark');
      localStorage.setItem('voxa_theme', 'dark');
    } else {
      root.classList.remove('dark');
      localStorage.setItem('voxa_theme', 'light');
    }
  }, [darkMode]);

  // Listen to Firebase Auth state
  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (user) => {
      setFirebaseUser(user);
      setAuthReady(true);
    });
    return () => unsub();
  }, []);

  const isVerifiedSession = useMemo(() => {
    void authRefreshTick;
    if (!firebaseUser) return false;
    const emailVerifiedNow = Boolean(firebaseUser.emailVerified || auth.currentUser?.emailVerified);
    return (
      emailVerifiedNow ||
      Boolean(firebaseUser.phoneNumber) ||
      isInternalPhoneAuthEmail(firebaseUser.email)
    );
  }, [firebaseUser, authRefreshTick]);

  // Automatically sync Web Push subscription when signed in & permission granted
  useEffect(() => {
    if (!firebaseUser || !isVerifiedSession || window.ClaroAndroid) return;
    let active = true;
    void syncPushSubscription(firebaseUser).then((state) => {
      if (active) setPushState(state);
    });
    return () => {
      active = false;
    };
  }, [firebaseUser, isVerifiedSession, browserNotifPerm]);

  // Initialize user documents & WebCrypto device keypair when verified
  useEffect(() => {
    if (!firebaseUser || !isVerifiedSession) {
      setUserProfile(null);
      setUserRole('user');
      setMaintenanceMode(false);
      setInitError(null);
      return;
    }

    let cancelled = false;
    (async () => {
      let opType: OperationType = OperationType.GET;
      let opPath: string | null = `users/${firebaseUser.uid}`;
      try {
        const tokenResult = await firebaseUser.getIdTokenResult().catch(() => null);
        if (cancelled) return;
        if (firebaseUser.emailVerified && !tokenResult?.claims?.email_verified) {
          await firebaseUser.getIdToken(true).catch(() => {});
          if (cancelled) return;
        }

        const keyResult = await ensureDeviceKeyPair(firebaseUser.uid);
        if (cancelled) return;
        setMyPrivateKey(keyResult.privateKey);
        setMyPublicJwk(keyResult.publicKeyJwkString);
        const safePublicKeyJwk =
          keyResult.publicKeyJwkString.length <= 2048 ? keyResult.publicKeyJwkString : '';

        const userRef = doc(db, 'users', firebaseUser.uid);
        const dirRef = doc(db, 'userDirectory', firebaseUser.uid);
        opType = OperationType.GET;
        opPath = `users/${firebaseUser.uid}`;
        const snap = await getDoc(userRef);
        const cachedAvatar = localStorage.getItem(`voxa_avatar_${firebaseUser.uid}`) || '';

        let storedMeta: PendingProfileMeta = {};
        try {
          const rawMeta = localStorage.getItem('voxa_pending_meta');
          if (rawMeta) storedMeta = JSON.parse(rawMeta) as PendingProfileMeta;
        } catch {
          // Ignore malformed local metadata
        }
        const mergedMeta: PendingProfileMeta = {
          fullName: pendingMeta.fullName || storedMeta.fullName,
          username: pendingMeta.username || storedMeta.username,
          birthYear: pendingMeta.birthYear ?? storedMeta.birthYear,
          profilePicture: pendingMeta.profilePicture || storedMeta.profilePicture,
          phoneNumber: pendingMeta.phoneNumber || storedMeta.phoneNumber,
        };

        const isPhoneAuth = isInternalPhoneAuthEmail(firebaseUser.email);
        const resolvedEmail = (isPhoneAuth ? '' : (firebaseUser.email || '')).slice(0, 160);
        const resolvedPhone = (
          mergedMeta.phoneNumber ||
          firebaseUser.phoneNumber ||
          extractPhoneFromInternalEmail(firebaseUser.email) ||
          ''
        ).slice(0, 32);
        const validBirthYear =
          typeof mergedMeta.birthYear === 'number' &&
          Number.isInteger(mergedMeta.birthYear) &&
          mergedMeta.birthYear >= 1900 &&
          mergedMeta.birthYear <= 2030
            ? mergedMeta.birthYear
            : undefined;

        if (!snap.exists()) {
          const rawDefaultName = (
            mergedMeta.fullName ||
            firebaseUser.displayName ||
            (isPhoneAuth ? resolvedPhone : firebaseUser.email?.split('@')[0]) ||
            'Voxa User'
          ).trim();
          const defaultName = (rawDefaultName || 'Voxa User').slice(0, VALIDATION_LIMITS.NAME_MAX);
          const baseUser =
            mergedMeta.username ||
            (isPhoneAuth
              ? `voxa_${resolvedPhone.replace(/[^0-9]/g, '').slice(-8)}`
              : firebaseUser.email?.split('@')[0]) ||
            `user_${firebaseUser.uid.slice(0, 6)}`;
          const cleanUsername = sanitizeUsername(baseUser, firebaseUser.uid);
          const rawInitialAvatar =
            mergedMeta.profilePicture || cachedAvatar || firebaseUser.photoURL || '';
          const initialAvatar =
            rawInitialAvatar.length <= 32000 ? rawInitialAvatar : '';
          if (initialAvatar) {
            localStorage.setItem(`voxa_avatar_${firebaseUser.uid}`, initialAvatar);
          }

          opType = OperationType.CREATE;
          opPath = `users/${firebaseUser.uid}`;
          await setDoc(userRef, {
            uid: firebaseUser.uid,
            fullName: defaultName,
            username: cleanUsername,
            email: resolvedEmail,
            phoneNumber: resolvedPhone,
            ...(validBirthYear !== undefined ? { birthYear: validBirthYear } : {}),
            profilePicture: initialAvatar,
            about: 'Available on Voxa',
            onlineStatus: 'online',
            lastSeen: serverTimestamp(),
            accountStatus: 'active',
            showEmail: Boolean(resolvedEmail),
            showPhone: Boolean(resolvedPhone),
            showOnlineStatus: true,
            readReceipts: true,
            notificationsEnabled: true,
            lowDataMode: false,
            publicKeyJwk: safePublicKeyJwk,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });

          opType = OperationType.CREATE;
          opPath = `userDirectory/${firebaseUser.uid}`;
          await setDoc(dirRef, {
            uid: firebaseUser.uid,
            fullName: defaultName,
            username: cleanUsername,
            usernameLower: cleanUsername.toLowerCase(),
            profilePicture: initialAvatar,
            about: 'Available on Voxa',
            onlineStatus: 'online',
            lastSeen: serverTimestamp(),
            accountStatus: 'active',
            discoverableEmail: resolvedEmail.toLowerCase(),
            discoverablePhone: resolvedPhone,
            publicKeyJwk: safePublicKeyJwk,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
          localStorage.removeItem('voxa_pending_meta');
        } else {
          const existing = snap.data() as UserPrivate;
          const existingEmail = (
            isInternalPhoneAuthEmail(existing.email) ? '' : existing.email || resolvedEmail
          ).slice(0, 160);
          const existingPhone = (existing.phoneNumber || resolvedPhone).slice(0, 32);
          const rawPersistedAvatar =
            existing.profilePicture ||
            mergedMeta.profilePicture ||
            cachedAvatar ||
            firebaseUser.photoURL ||
            '';
          const persistedAvatar =
            rawPersistedAvatar.length <= 32000 ? rawPersistedAvatar : '';
          if (persistedAvatar) {
            localStorage.setItem(`voxa_avatar_${firebaseUser.uid}`, persistedAvatar);
          }

          const isAppActiveNow =
            document.visibilityState === 'visible' &&
            navigator.onLine !== false &&
            androidForegroundRef.current;
          const initialOnline: OnlineStatus =
            isAppActiveNow && existing.showOnlineStatus !== false ? 'online' : 'offline';

          opType = OperationType.UPDATE;
          opPath = `users/${firebaseUser.uid}`;
          await updateDoc(userRef, {
            onlineStatus: initialOnline,
            lastSeen: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });

          const profilePatch: Record<string, unknown> = {};
          if (!existing.profilePicture && persistedAvatar) {
            profilePatch.profilePicture = persistedAvatar;
          }
          if (validBirthYear !== undefined && !existing.birthYear) {
            profilePatch.birthYear = validBirthYear;
          }
          if (isInternalPhoneAuthEmail(existing.email)) {
            profilePatch.email = '';
            if (existingPhone && !existing.phoneNumber) {
              profilePatch.phoneNumber = existingPhone;
            }
          }
          if (Object.keys(profilePatch).length > 0) {
            profilePatch.updatedAt = serverTimestamp();
            await updateDoc(userRef, profilePatch);
          }

          if (isInternalPhoneAuthEmail(existing.email) && existingPhone && !existing.phoneNumber) {
            await updateDoc(userRef, {
              showPhone: true,
              updatedAt: serverTimestamp(),
            });
          }

          if (safePublicKeyJwk && existing.publicKeyJwk !== safePublicKeyJwk) {
            await updateDoc(userRef, {
              publicKeyJwk: safePublicKeyJwk,
              updatedAt: serverTimestamp(),
            });
          }

          const syncedName =
            (existing.fullName || firebaseUser.displayName || 'Voxa User')
              .trim()
              .slice(0, VALIDATION_LIMITS.NAME_MAX) || 'Voxa User';
          const syncedUsername = sanitizeUsername(
            existing.username || `user_${firebaseUser.uid.slice(0, 6)}`,
            firebaseUser.uid
          );
          const syncedAbout = (existing.about || 'Available on Voxa').slice(0, VALIDATION_LIMITS.ABOUT_MAX);
          const syncedDiscoverableEmail = (
            existing.showEmail !== false ? existingEmail.toLowerCase() : ''
          ).slice(0, 160);
          const syncedDiscoverablePhone = (
            existing.showPhone !== false ? existingPhone : ''
          ).slice(0, 32);

          opType = OperationType.GET;
          opPath = `userDirectory/${firebaseUser.uid}`;
          const dirSnap = await getDoc(dirRef);
          if (!dirSnap.exists()) {
            opType = OperationType.CREATE;
            opPath = `userDirectory/${firebaseUser.uid}`;
            await setDoc(dirRef, {
              uid: firebaseUser.uid,
              fullName: syncedName,
              username: syncedUsername,
              usernameLower: syncedUsername.toLowerCase(),
              profilePicture: persistedAvatar,
              about: syncedAbout,
              onlineStatus: initialOnline,
              lastSeen: serverTimestamp(),
              accountStatus: existing.accountStatus || 'active',
              discoverableEmail: syncedDiscoverableEmail,
              discoverablePhone: syncedDiscoverablePhone,
              publicKeyJwk: safePublicKeyJwk,
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            });
          } else {
            opType = OperationType.UPDATE;
            opPath = `userDirectory/${firebaseUser.uid}`;
            const dirUpdates: Record<string, unknown> = {
              fullName: syncedName,
              username: syncedUsername,
              usernameLower: syncedUsername.toLowerCase(),
              onlineStatus: initialOnline,
              lastSeen: serverTimestamp(),
              discoverableEmail: syncedDiscoverableEmail,
              discoverablePhone: syncedDiscoverablePhone,
              publicKeyJwk: safePublicKeyJwk,
              updatedAt: serverTimestamp(),
            };
            if (persistedAvatar) {
              dirUpdates.profilePicture = persistedAvatar;
            }
            await updateDoc(dirRef, dirUpdates);
          }
          localStorage.removeItem('voxa_pending_meta');
        }

        // Bootstrap primary admin role record if main admin signed in
        opType = OperationType.GET;
        opPath = `admins/${firebaseUser.uid}`;
        const adminSnap = await getDoc(doc(db, 'admins', firebaseUser.uid));
        if (firebaseUser.email === ADMIN_EMAIL && firebaseUser.emailVerified) {
          if (!adminSnap.exists()) {
            opType = OperationType.CREATE;
            opPath = `admins/${firebaseUser.uid}`;
            await setDoc(doc(db, 'admins', firebaseUser.uid), {
              uid: firebaseUser.uid,
              email: ADMIN_EMAIL,
              role: 'admin',
              assignedBy: firebaseUser.uid,
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            });
          }
          if (!cancelled) setUserRole('primary_admin');
        } else if (adminSnap.exists()) {
          const data = adminSnap.data() as AdminRoleDoc;
          if (!cancelled) setUserRole(data.role === 'moderator' ? 'moderator' : 'admin');
        } else if (!cancelled) {
          setUserRole('user');
        }
        if (!cancelled) setInitError(null);
      } catch (err) {
        try {
          handleFirestoreError(err, opType, opPath);
        } catch (wrapped) {
          if (!cancelled) {
            setInitError(wrapped instanceof Error ? wrapped : new Error(String(wrapped)));
          }
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [firebaseUser, isVerifiedSession, pendingMeta]);

  // Real-time listeners for user's Staff Role & Global Maintenance Mode
  useEffect(() => {
    if (!firebaseUser || !isVerifiedSession) return;
    const isMain = firebaseUser.email === ADMIN_EMAIL && firebaseUser.emailVerified;

    const unsubRole = onSnapshot(
      doc(db, 'admins', firebaseUser.uid),
      (snap) => {
        if (isMain) {
          setUserRole('primary_admin');
          return;
        }
        if (snap.exists()) {
          const data = snap.data() as AdminRoleDoc;
          setUserRole(data.role === 'moderator' ? 'moderator' : 'admin');
        } else {
          setUserRole('user');
        }
      },
      () => {
        if (isMain) setUserRole('primary_admin');
      }
    );

    const unsubConfig = onSnapshot(
      doc(db, 'systemConfig', 'global'),
      (snap) => {
        if (snap.exists()) {
          const cfg = snap.data() as SystemConfigDoc;
          setMaintenanceMode(Boolean(cfg.maintenanceMode));
          setScreenProtectionEnabled(Boolean(cfg.screenProtectionEnabled));
        } else {
          setMaintenanceMode(false);
          setScreenProtectionEnabled(false);
        }
      },
      () => {
        // Ignore if config doc does not exist yet
      }
    );

    return () => {
      unsubRole();
      unsubConfig();
    };
  }, [firebaseUser, isVerifiedSession]);

  useEffect(() => {
    showOnlineStatusRef.current = userProfile?.showOnlineStatus !== false;
  }, [userProfile?.showOnlineStatus]);

  // Real-time Online / Offline presence: Online strictly while actively using the app, Offline when away/closed
  useEffect(() => {
    if (!firebaseUser || !isVerifiedSession) return;
    const uid = firebaseUser.uid;
    let lastWrittenStatus: OnlineStatus | null = null;
    let lastOnlineWriteAt = 0;

    const writePresence = (shouldBeOnline: boolean, forceHeartbeat = false) => {
      const nextStatus: OnlineStatus =
        shouldBeOnline && showOnlineStatusRef.current ? 'online' : 'offline';
      const now = Date.now();
      if (
        nextStatus === 'online' &&
        lastWrittenStatus === 'online' &&
        !forceHeartbeat &&
        now - lastOnlineWriteAt < 15_000
      ) {
        return;
      }
      if (nextStatus === 'offline' && lastWrittenStatus === 'offline' && !forceHeartbeat) {
        return;
      }
      lastWrittenStatus = nextStatus;
      if (nextStatus === 'online') lastOnlineWriteAt = now;

      const payload = {
        onlineStatus: nextStatus,
        lastSeen: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      void updateDoc(doc(db, 'userDirectory', uid), payload).catch(() => {});
      void updateDoc(doc(db, 'users', uid), payload).catch(() => {});
    };

    const syncActivity = (forceOffline = false, forceHeartbeat = false) => {
      const activeNow =
        !forceOffline &&
        document.visibilityState === 'visible' &&
        navigator.onLine !== false &&
        androidForegroundRef.current;
      writePresence(activeNow, forceHeartbeat);
    };

    const onVisibilityChange = () => syncActivity(document.visibilityState !== 'visible');
    const onFocus = () => syncActivity(false);
    const onOnline = () => syncActivity(false);
    const onOffline = () => syncActivity(true);
    const onPageHide = () => syncActivity(true);

    window.__onClaroAndroidVisibilityChange = (inForeground: boolean) => {
      androidForegroundRef.current = inForeground;
      syncActivity(!inForeground, true);
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('focus', onFocus);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('beforeunload', onPageHide);

    // Sync immediately on session mount
    syncActivity(false, true);

    // Keep lastSeen fresh every 30s while actively using the app; refresh peer staleness clock every 20s
    const heartbeatTimer = window.setInterval(() => {
      if (
        document.visibilityState === 'visible' &&
        navigator.onLine !== false &&
        androidForegroundRef.current
      ) {
        syncActivity(false, true);
      }
    }, 30_000);

    const stalenessTimer = window.setInterval(() => {
      setPresenceNow(Date.now());
    }, 20_000);

    return () => {
      window.clearInterval(heartbeatTimer);
      window.clearInterval(stalenessTimer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('beforeunload', onPageHide);
      window.__onClaroAndroidVisibilityChange = undefined;
      syncActivity(true, true);
    };
  }, [firebaseUser, isVerifiedSession]);

  // Keep Android background keep-alive foreground service & native Firestore call sync aligned with signed-in session
  useEffect(() => {
    const activeSession = Boolean(firebaseUser && isVerifiedSession);
    window.ClaroAndroid?.setSignedIn?.(activeSession);
    if (activeSession && firebaseUser) {
      window.ClaroAndroid?.setAuthSession?.(firebaseUser.uid, firebaseUser.refreshToken || '');
      void preloadIceServers();
    } else {
      window.ClaroAndroid?.setAuthSession?.('', '');
    }
  }, [firebaseUser, isVerifiedSession]);

  // Ensure native Android screen protection stays synced even across maintenance/admin transitions
  useEffect(() => {
    window.ClaroAndroid?.setScreenProtectionEnabled?.(screenProtectionEnabled);
  }, [screenProtectionEnabled]);

  // Attach real-time Firestore listeners once verified (no public directory dump)
  useEffect(() => {
    if (!firebaseUser || !isVerifiedSession) return;
    const uid = firebaseUser.uid;

    const unsubProfile = onSnapshot(
      doc(db, 'users', uid),
      (snap) => {
        if (snap.exists()) {
          const p = snap.data() as UserPrivate;
          setUserProfile(p);
          setEditFullName(p.fullName);
          setEditUsername(p.username);
          setEditPhoneNumber(p.phoneNumber || '');
          setEditAbout(p.about || '');
          if (!localStorage.getItem('voxa_data_mode') && !localStorage.getItem('claro_data_mode') && p.lowDataMode) {
            setDataMode('saver');
          }
        }
      },
      (err) => {
        if (!auth.currentUser) return;
        handleFirestoreError(err, OperationType.GET, `users/${uid}`);
      }
    );

    const unsubChats = onSnapshot(
      query(collection(db, 'chats'), where('participantIds', 'array-contains', uid)),
      (snap) => {
        const list = snap.docs
          .map((d) => d.data() as ChatDoc)
          .sort((a, b) => {
            const ta = a.lastMessageTime?.toMillis?.() ?? a.updatedAt?.toMillis?.() ?? 0;
            const tb = b.lastMessageTime?.toMillis?.() ?? b.updatedAt?.toMillis?.() ?? 0;
            return tb - ta;
          });
        setChats(list);
      },
      (err) => {
        if (!auth.currentUser) return;
        handleFirestoreError(err, OperationType.LIST, 'chats');
      }
    );

    const unsubCalls = onSnapshot(
      query(collection(db, 'calls'), where('participantIds', 'array-contains', uid)),
      (snap) => {
        const list = snap.docs
          .map((d) => d.data() as CallDoc)
          .sort((a, b) => (b.startedAt?.toMillis?.() ?? 0) - (a.startedAt?.toMillis?.() ?? 0));
        setCalls(list);
        const live = list.find((c) => c.callStatus === 'ringing' || c.callStatus === 'connected');
        if (live) {
          setActiveCall(live);
          if (live.callStatus === 'ringing' && live.receiverId === uid) {
            const cachedCallerName = peerProfilesRef.current[live.callerId]?.fullName;
            notifyIncomingCall(
              live.callId,
              cachedCallerName || 'Voxa Contact',
              live.callType
            );
            if (!cachedCallerName) {
              void getDoc(doc(db, 'userDirectory', live.callerId))
                .then((callerSnap) => {
                  if (callerSnap.exists()) {
                    const callerData = callerSnap.data() as UserDirectoryEntry;
                    setPeerProfiles((prev) => ({ ...prev, [callerData.uid]: callerData }));
                    if (callerData.fullName) {
                      notifyIncomingCall(live.callId, callerData.fullName, live.callType, true);
                    }
                  }
                })
                .catch(() => {
                  // Ignore caller lookup failure
                });
            }
          } else if (live.callStatus !== 'ringing') {
            window.ClaroAndroid?.dismissIncomingCallNotification?.(live.callId);
          }
        } else {
          setActiveCall((prev) => {
            if (prev) {
              window.ClaroAndroid?.dismissIncomingCallNotification?.(prev.callId);
            }
            return null;
          });
          setAutoAcceptCallId(null);
        }
      },
      (err) => {
        if (!auth.currentUser) return;
        handleFirestoreError(err, OperationType.LIST, 'calls');
      }
    );

    const unsubContacts = onSnapshot(
      query(collection(db, 'contacts'), where('userId', '==', uid)),
      (snap) => {
        setContacts(snap.docs.map((d) => d.data() as ContactDoc));
      },
      (err) => {
        if (!auth.currentUser) return;
        handleFirestoreError(err, OperationType.LIST, 'contacts');
      }
    );

    const unsubBlocked = onSnapshot(
      query(collection(db, 'blockedUsers'), where('userId', '==', uid)),
      (snap) => {
        setBlockedUsers(snap.docs.map((d) => d.data() as BlockedUserDoc));
      },
      (err) => {
        if (!auth.currentUser) return;
        handleFirestoreError(err, OperationType.LIST, 'blockedUsers');
      }
    );

    const unsubNotifs = onSnapshot(
      query(collection(db, 'notifications'), where('userId', '==', uid)),
      (snap) => {
        const list = snap.docs
          .map((d) => d.data() as NotificationDoc)
          .sort((a, b) => (b.createdAt?.toMillis?.() ?? 0) - (a.createdAt?.toMillis?.() ?? 0));
        if (list.some((n) => !n.readStatus)) {
          playMessageSound();
        }
        setNotifications(list);
      },
      (err) => {
        if (!auth.currentUser) return;
        handleFirestoreError(err, OperationType.LIST, 'notifications');
      }
    );

    return () => {
      unsubProfile();
      unsubChats();
      unsubCalls();
      unsubContacts();
      unsubBlocked();
      unsubNotifs();
    };
  }, [firebaseUser, isVerifiedSession, notifyIncomingCall]);

  // Focus, auto-accept, or decline active incoming call when user taps a PWA/Push notification
  useEffect(() => {
    if (!firebaseUser || !isVerifiedSession) return;

    const declineCallById = async (callId: string) => {
      if (!callId) return;
      try {
        await updateDoc(doc(db, 'calls', callId), {
          callStatus: 'rejected',
          endedAt: serverTimestamp(),
          duration: 0,
          updatedAt: serverTimestamp(),
        });
      } catch {
        // Call may have already ended
      }
      setActiveCall((prev) => (prev?.callId === callId ? null : prev));
      setAutoAcceptCallId(null);
    };

    const focusCallById = async (callId: string, shouldAutoAccept = false) => {
      if (!callId) return;
      if (shouldAutoAccept) {
        setAutoAcceptCallId(callId);
      }
      try {
        const snap = await getDoc(doc(db, 'calls', callId));
        if (snap.exists()) {
          const callData = snap.data() as CallDoc;
          if (callData.callStatus === 'ringing' || callData.callStatus === 'connected') {
            setActiveCall(callData);
          }
        }
      } catch {
        // Ignore lookup errors
      }
    };

    const params = new URLSearchParams(window.location.search);
    const paramCallId = params.get('callId');
    const paramAutoAccept = params.get('autoAccept') === '1';
    const paramAction = params.get('callAction');
    if (paramCallId) {
      if (paramAction === 'decline') {
        void declineCallById(paramCallId);
      } else {
        void focusCallById(paramCallId, paramAutoAccept);
      }
      window.history.replaceState({ voxaNavDepth: 0 }, '', window.location.pathname);
    }

    if (!('serviceWorker' in navigator)) return;
    const onSwMessage = (event: MessageEvent) => {
      const data = event.data as { type?: string; callId?: string; autoAccept?: boolean } | undefined;
      if (!data?.callId) return;
      if (data.type === 'VOXA_DECLINE_CALL') {
        void declineCallById(data.callId);
      } else if (data.type === 'VOXA_ANSWER_CALL' || data.type === 'CLARO_FOCUS_CALL') {
        void focusCallById(data.callId, Boolean(data.autoAccept));
      }
    };
    navigator.serviceWorker.addEventListener('message', onSwMessage);
    return () => {
      navigator.serviceWorker.removeEventListener('message', onSwMessage);
    };
  }, [firebaseUser, isVerifiedSession]);

  // Subscribe individually ONLY to known peers (saved contacts, chat peers, call peers, blocked users)
  const knownPeerKey = useMemo(() => {
    if (!firebaseUser) return '';
    const uids = new Set<string>();
    for (const c of contacts) uids.add(c.contactUserId);
    for (const ch of chats) {
      uids.add(ch.participantA === firebaseUser.uid ? ch.participantB : ch.participantA);
    }
    for (const ca of calls) {
      uids.add(ca.callerId === firebaseUser.uid ? ca.receiverId : ca.callerId);
    }
    for (const b of blockedUsers) uids.add(b.blockedUserId);
    uids.delete(firebaseUser.uid);
    return Array.from(uids).sort().join(',');
  }, [blockedUsers, calls, chats, contacts, firebaseUser]);

  useEffect(() => {
    if (!firebaseUser || !isVerifiedSession || !knownPeerKey) return;
    const uids = knownPeerKey.split(',').filter(Boolean);
    const unsubs = uids.map((peerUid) =>
      onSnapshot(
        doc(db, 'userDirectory', peerUid),
        (snap) => {
          if (snap.exists()) {
            const entry = snap.data() as UserDirectoryEntry;
            setPeerProfiles((prev) => ({ ...prev, [peerUid]: entry }));
          }
        },
        () => {
          // Ignore single peer read issues
        }
      )
    );
    return () => {
      unsubs.forEach((u) => u());
    };
  }, [firebaseUser, isVerifiedSession, knownPeerKey]);

  // Handle Answer / Decline taps directly from the Android incoming call heads-up notification
  useEffect(() => {
    if (!firebaseUser) return;
    window.__onClaroAndroidCallAction = async (callId: string, action: 'answer' | 'decline') => {
      window.ClaroAndroid?.dismissIncomingCallNotification?.(callId);
      if (action === 'decline') {
        try {
          await updateDoc(doc(db, 'calls', callId), {
            callStatus: 'rejected',
            endedAt: serverTimestamp(),
            duration: 0,
            updatedAt: serverTimestamp(),
          });
        } catch {
          // Call may have already ended
        }
        setActiveCall((prev) => (prev?.callId === callId ? null : prev));
        setAutoAcceptCallId(null);
      } else if (action === 'answer') {
        setAutoAcceptCallId(callId);
        try {
          const snap = await getDoc(doc(db, 'calls', callId));
          if (snap.exists()) {
            const callData = snap.data() as CallDoc;
            if (callData.callStatus === 'ringing' || callData.callStatus === 'connected') {
              setActiveCall(callData);
            }
          }
        } catch {
          // Ignore lookup error
        }
      }
    };
    return () => {
      window.__onClaroAndroidCallAction = undefined;
    };
  }, [firebaseUser]);

  // Instant synchronous local match for already-known contacts / peers
  const matchLocalKnownUsers = useCallback(
    (rawQuery: string): UserDirectoryEntry[] => {
      if (!firebaseUser) return [];
      const cleaned = rawQuery.trim().replace(/^@/, '');
      const qLower = cleaned.toLowerCase();
      const pureDigits = cleaned.replace(/[^0-9]/g, '');
      if (qLower.length < 2 && pureDigits.length < 6) return [];

      const nowMs = Date.now();
      const seen = new Set<string>();
      const localMatches: UserDirectoryEntry[] = [];

      const checkPeer = (p?: UserDirectoryEntry) => {
        if (!p || p.uid === firebaseUser.uid || p.accountStatus !== 'active' || seen.has(p.uid)) {
          return;
        }
        const emailLower = (p.discoverableEmail || '').toLowerCase();
        const phoneDigits = (p.discoverablePhone || '').replace(/[^0-9]/g, '');
        const digitTail = pureDigits.startsWith('0') ? pureDigits.slice(1) : pureDigits;
        const matchesText =
          qLower.length >= 2 &&
          (p.fullName.toLowerCase().includes(qLower) ||
            p.usernameLower.includes(qLower) ||
            (emailLower && emailLower.includes(qLower)));
        const matchesPhone =
          pureDigits.length >= 6 &&
          phoneDigits.length >= 6 &&
          (phoneDigits.includes(pureDigits) || (digitTail.length >= 6 && phoneDigits.includes(digitTail)));

        if (matchesText || matchesPhone) {
          seen.add(p.uid);
          localMatches.push({
            ...p,
            onlineStatus: resolveActiveStatus(p.onlineStatus, p.lastSeen, nowMs),
          });
        }
      };

      for (const c of contactsRef.current) {
        checkPeer(peerProfilesRef.current[c.contactUserId]);
      }
      for (const p of Object.values(peerProfilesRef.current)) {
        checkPeer(p);
      }

      return localMatches;
    },
    [firebaseUser]
  );

  // Targeted privacy-preserving search (only returns matching accounts; never lists all registered users)
  const searchUsersByQuery = useCallback(
    async (
      rawQuery: string
    ): Promise<{ results: UserDirectoryEntry[]; matchedSelf: boolean; error: string | null }> => {
      if (!firebaseUser) return { results: [], matchedSelf: false, error: null };
      const cleaned = rawQuery.trim().replace(/^@/, '');
      const qLower = cleaned.toLowerCase();
      const strippedPhone = cleaned.replace(/[\s\-().]/g, '');
      const pureDigits = strippedPhone.replace(/[^0-9]/g, '');

      const isPhoneQuery = pureDigits.length >= 6;
      const isPurePhoneInput = isPhoneQuery && /^[\d+\s\-().]+$/.test(cleaned);
      const isEmailInput = qLower.includes('@');
      const isTextQuery = qLower.length >= 2;
      if (!isTextQuery && !isPhoneQuery) {
        return { results: [], matchedSelf: false, error: null };
      }

      const cached = searchCacheRef.current.get(qLower);
      if (cached && Date.now() - cached.ts < 15_000) {
        const nowMs = Date.now();
        return {
          results: cached.results.map((item) => ({
            ...item,
            onlineStatus: resolveActiveStatus(item.onlineStatus, item.lastSeen, nowMs),
          })),
          matchedSelf: cached.matchedSelf,
          error: null,
        };
      }

      const foundMap = new Map<string, UserDirectoryEntry>();
      for (const localHit of matchLocalKnownUsers(rawQuery)) {
        foundMap.set(localHit.uid, localHit);
      }

      let matchedSelf = false;
      let firstError: string | null = null;
      const tasks: Array<Promise<void>> = [];

      const runDirectoryQuery = (qRef: ReturnType<typeof query>) =>
        getDocs(qRef)
          .then((snap) => {
            snap.docs.forEach((d) => {
              const entry = d.data() as UserDirectoryEntry;
              if (entry.uid === firebaseUser.uid) {
                matchedSelf = true;
                return;
              }
              if (entry.accountStatus === 'active') {
                foundMap.set(entry.uid, entry);
              }
            });
          })
          .catch((err: unknown) => {
            if (!firstError) {
              firstError = err instanceof Error ? err.message : 'Search failed. Please try again.';
            }
          });

      if (isTextQuery) {
        tasks.push(
          runDirectoryQuery(
            query(
              collection(db, 'userDirectory'),
              where('usernameLower', '>=', qLower),
              where('usernameLower', '<=', `${qLower}\uf8ff`),
              limit(10)
            )
          )
        );

        if (!isPurePhoneInput) {
          tasks.push(
            runDirectoryQuery(
              query(
                collection(db, 'userDirectory'),
                where('discoverableEmail', '>=', qLower),
                where('discoverableEmail', '<=', `${qLower}\uf8ff`),
                limit(10)
              )
            )
          );
        }

        if (!isEmailInput && !isPhoneQuery) {
          const titleCase = cleaned
            .split(/\s+/)
            .map((part) => (part ? part.charAt(0).toUpperCase() + part.slice(1).toLowerCase() : ''))
            .join(' ');
          const nameVariants = Array.from(new Set([cleaned, titleCase])).filter((v) => v.length >= 2);
          for (const variant of nameVariants) {
            tasks.push(
              runDirectoryQuery(
                query(
                  collection(db, 'userDirectory'),
                  where('fullName', '>=', variant),
                  where('fullName', '<=', `${variant}\uf8ff`),
                  limit(10)
                )
              )
            );
          }
        }
      }

      if (isPhoneQuery) {
        const phoneCandidateSet = new Set<string>([strippedPhone, pureDigits, `+${pureDigits}`]);
        if (pureDigits.startsWith('0') && pureDigits.length >= 7) {
          phoneCandidateSet.add(`+88${pureDigits}`);
          phoneCandidateSet.add(`88${pureDigits}`);
          phoneCandidateSet.add(`+880${pureDigits.slice(1)}`);
          phoneCandidateSet.add(pureDigits.slice(1));
        }
        if (pureDigits.startsWith('880') && pureDigits.length >= 9) {
          phoneCandidateSet.add(`+${pureDigits}`);
          phoneCandidateSet.add(`0${pureDigits.slice(3)}`);
        }
        if (pureDigits.length === 10 && pureDigits.startsWith('1')) {
          phoneCandidateSet.add(`+880${pureDigits}`);
          phoneCandidateSet.add(`0${pureDigits}`);
        }

        const phoneCandidates = Array.from(phoneCandidateSet)
          .filter((val) => val.length >= 6 && val.length <= 32)
          .slice(0, 6);

        for (const phoneVal of phoneCandidates) {
          tasks.push(
            runDirectoryQuery(
              query(
                collection(db, 'userDirectory'),
                where('discoverablePhone', '>=', phoneVal),
                where('discoverablePhone', '<=', `${phoneVal}\uf8ff`),
                limit(5)
              )
            )
          );
        }
      }

      await Promise.all(tasks);
      const nowMs = Date.now();
      const list = Array.from(foundMap.values()).map((item) => ({
        ...item,
        onlineStatus: resolveActiveStatus(item.onlineStatus, item.lastSeen, nowMs),
      }));

      if (list.length > 0) {
        setPeerProfiles((prev) => {
          let changed = false;
          for (const item of list) {
            if (!prev[item.uid]) {
              changed = true;
              break;
            }
          }
          if (!changed) return prev;
          const next = { ...prev };
          for (const item of list) {
            if (!next[item.uid]) next[item.uid] = item;
          }
          return next;
        });
      }

      if (!firstError) {
        searchCacheRef.current.set(qLower, { ts: Date.now(), results: list, matchedSelf });
      }

      return {
        results: list,
        matchedSelf,
        error: list.length === 0 && !matchedSelf ? firstError : null,
      };
    },
    [firebaseUser, matchLocalKnownUsers]
  );

  useEffect(() => {
    const trimmed = contactSearch.trim();
    if (!trimmed) {
      setContactSearchResults([]);
      setContactSearching(false);
      setContactSearchError(null);
      setContactSelfMatched(false);
      return;
    }
    let active = true;
    const instantHits = matchLocalKnownUsers(trimmed);
    if (instantHits.length > 0) {
      setContactSearchResults(instantHits);
    }
    setContactSearching(true);
    setContactSearchError(null);
    const timer = window.setTimeout(() => {
      void searchUsersByQuery(trimmed).then(({ results, matchedSelf, error }) => {
        if (active) {
          setContactSearchResults(results);
          setContactSelfMatched(matchedSelf);
          setContactSearchError(error);
          setContactSearching(false);
        }
      });
    }, 120);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [contactSearch, matchLocalKnownUsers, searchUsersByQuery]);

  useEffect(() => {
    if (!showNewChatModal) {
      setNewChatResults([]);
      setNewChatSearching(false);
      setNewChatSearchError(null);
      setNewChatSelfMatched(false);
      return;
    }
    const trimmed = newChatSearch.trim();
    if (!trimmed) {
      setNewChatResults([]);
      setNewChatSearching(false);
      setNewChatSearchError(null);
      setNewChatSelfMatched(false);
      return;
    }
    let active = true;
    const instantHits = matchLocalKnownUsers(trimmed);
    if (instantHits.length > 0) {
      setNewChatResults(instantHits);
    }
    setNewChatSearching(true);
    setNewChatSearchError(null);
    const timer = window.setTimeout(() => {
      void searchUsersByQuery(trimmed).then(({ results, matchedSelf, error }) => {
        if (active) {
          setNewChatResults(results);
          setNewChatSelfMatched(matchedSelf);
          setNewChatSearchError(error);
          setNewChatSearching(false);
        }
      });
    }, 120);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [matchLocalKnownUsers, newChatSearch, searchUsersByQuery, showNewChatModal]);

  // Connect resilient auto-reconnecting WebSocket for typing & instant background call signaling
  useEffect(() => {
    if (!firebaseUser || !isVerifiedSession) return;
    let active = true;
    let ws: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    let pingTimer: number | null = null;
    let attempt = 0;

    const connectWs = async () => {
      if (!active) return;
      if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
        return;
      }
      try {
        const token = await firebaseUser.getIdToken();
        if (!active) return;
        const nextWs = new WebSocket(resolveWsUrl());
        ws = nextWs;
        wsRef.current = nextWs;

        nextWs.onopen = () => {
          attempt = 0;
          nextWs.send(JSON.stringify({ type: 'auth', token }));
        };

        nextWs.onmessage = (event) => {
          try {
            const msg = JSON.parse(String(event.data)) as {
              type?: string;
              from?: string;
              chatId?: string;
              payload?: {
                typing?: boolean;
                kind?: string;
                callId?: string;
                callerName?: string;
                callType?: 'audio' | 'video';
              };
            };
            if (msg.type === 'typing' && msg.chatId) {
              setWsTypingMap((prev) => ({
                ...prev,
                [msg.chatId!]: Boolean(msg.payload?.typing),
              }));
            } else if (
              msg.type === 'call_signal' &&
              msg.payload?.kind === 'incoming_call' &&
              msg.payload.callId
            ) {
              const callId = msg.payload.callId;
              const callType = msg.payload.callType === 'video' ? 'video' : 'audio';
              const callerName =
                msg.payload.callerName ||
                (msg.from ? peerProfilesRef.current[msg.from]?.fullName : undefined) ||
                'Voxa Contact';
              notifyIncomingCall(callId, callerName, callType);

              // Also fetch Firestore call doc directly so call UI pops up even if Firestore stream lags
              void getDoc(doc(db, 'calls', callId))
                .then((snap) => {
                  if (!active || !snap.exists()) return;
                  const callData = snap.data() as CallDoc;
                  if (callData.callStatus === 'ringing') {
                    setActiveCall((prev) => prev || callData);
                  }
                })
                .catch(() => {});
            } else if (
              msg.type === 'call_signal' &&
              msg.payload?.kind === 'call_ended' &&
              msg.payload.callId
            ) {
              const endedId = msg.payload.callId;
              window.ClaroAndroid?.dismissIncomingCallNotification?.(endedId);
              setActiveCall((prev) =>
                prev && prev.callId === endedId && prev.callStatus === 'ringing' ? null : prev
              );
            }
          } catch {
            // Ignore malformed WS message
          }
        };

        nextWs.onclose = () => {
          if (wsRef.current === nextWs) {
            wsRef.current = null;
          }
          if (!active) return;
          const delay = Math.min(1000 * Math.pow(2, attempt), 5000);
          attempt += 1;
          if (reconnectTimer) clearTimeout(reconnectTimer);
          reconnectTimer = window.setTimeout(() => {
            void connectWs();
          }, delay);
        };

        nextWs.onerror = () => {
          // Close triggers onclose reconnect cleanly
          if (nextWs.readyState === WebSocket.OPEN || nextWs.readyState === WebSocket.CONNECTING) {
            nextWs.close();
          }
        };
      } catch {
        if (!active) return;
        const delay = Math.min(1000 * Math.pow(2, attempt), 5000);
        attempt += 1;
        if (reconnectTimer) clearTimeout(reconnectTimer);
        reconnectTimer = window.setTimeout(() => {
          void connectWs();
        }, delay);
      }
    };

    const handleNetworkOrWakeup = () => {
      if (!active || navigator.onLine === false) return;
      if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
        attempt = 0;
        void connectWs();
      }
    };

    window.addEventListener('online', handleNetworkOrWakeup);
    document.addEventListener('visibilitychange', handleNetworkOrWakeup);

    pingTimer = window.setInterval(() => {
      if (wsRef.current?.readyState === WebSocket.OPEN) {
        wsRef.current.send(JSON.stringify({ type: 'ping' }));
      } else if (navigator.onLine !== false) {
        void connectWs();
      }
    }, 20_000);

    void connectWs();

    return () => {
      active = false;
      window.removeEventListener('online', handleNetworkOrWakeup);
      document.removeEventListener('visibilitychange', handleNetworkOrWakeup);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (pingTimer) clearInterval(pingTimer);
      ws?.close();
      wsRef.current = null;
    };
  }, [firebaseUser, isVerifiedSession, notifyIncomingCall]);

  const sendWsTyping = useCallback((to: string, chatId: string, typing: boolean) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'typing', to, chatId, payload: { typing } }));
    }
  }, []);

  const sendWsSignal = useCallback((to: string, payload: unknown) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'call_signal', to, payload }));
    }
  }, []);

  const isStaffUser = userRole === 'primary_admin' || userRole === 'admin' || userRole === 'moderator';
  const canBypassMaintenance = userRole === 'primary_admin' || userRole === 'admin';

  // Mobile hardware/gesture Back button navigation via History API stack
  const desiredNavDepth = useMemo(() => {
    if (!firebaseUser || !isVerifiedSession || (maintenanceMode && !canBypassMaintenance)) return 0;
    let depth = 0;
    if (activeTab !== 'chats') depth += 1;
    if (selectedChatId) depth += 1;
    if (showAdmin) depth += 1;
    if (showNewChatModal) depth += 1;
    if (showPhoneImportModal) depth += 1;
    if (showAndroidModal) depth += 1;
    if (showNotifications) depth += 1;
    if (chatOverlayOpen && selectedChatId) depth += 1;
    return depth;
  }, [
    activeTab,
    canBypassMaintenance,
    chatOverlayOpen,
    firebaseUser,
    isVerifiedSession,
    maintenanceMode,
    selectedChatId,
    showAdmin,
    showAndroidModal,
    showNewChatModal,
    showNotifications,
    showPhoneImportModal,
  ]);

  useEffect(() => {
    const currentState = window.history.state as { voxaNavDepth?: unknown } | null;
    if (!currentState || typeof currentState.voxaNavDepth !== 'number') {
      try {
        window.history.replaceState(
          { voxaNavDepth: 0 },
          '',
          window.location.pathname + window.location.search
        );
      } catch {
        // Ignore history API errors in restricted contexts
      }
    }
  }, []);

  useEffect(() => {
    const isActiveSession =
      Boolean(firebaseUser) &&
      isVerifiedSession &&
      !(maintenanceMode && !canBypassMaintenance);

    if (!isActiveSession) {
      // Never call history.go(-n) on sign-out or unauthenticated state; doing so in standalone PWA mode exits the app.
      navDepthRef.current = 0;
      ignoringPopCountRef.current = 0;
      return;
    }

    if (desiredNavDepth > navDepthRef.current) {
      const delta = desiredNavDepth - navDepthRef.current;
      for (let i = 0; i < delta; i += 1) {
        navDepthRef.current += 1;
        try {
          window.history.pushState({ voxaNavDepth: navDepthRef.current }, '');
        } catch {
          break;
        }
      }
    } else if (desiredNavDepth < navDepthRef.current) {
      const currentStateDepth =
        typeof (window.history.state as { voxaNavDepth?: unknown } | null)?.voxaNavDepth === 'number'
          ? (window.history.state as { voxaNavDepth: number }).voxaNavDepth
          : 0;
      const requestedDelta = navDepthRef.current - desiredNavDepth;
      const safeDelta = Math.min(
        requestedDelta,
        Math.max(0, currentStateDepth),
        Math.max(0, window.history.length - 1)
      );
      navDepthRef.current = desiredNavDepth;
      if (safeDelta > 0) {
        ignoringPopCountRef.current += safeDelta;
        window.history.go(-safeDelta);
      }
    }
  }, [desiredNavDepth, firebaseUser, isVerifiedSession, maintenanceMode, canBypassMaintenance]);

  useEffect(() => {
    const onPopState = (event: PopStateEvent) => {
      if (ignoringPopCountRef.current > 0) {
        ignoringPopCountRef.current -= 1;
        return;
      }
      const poppedDepth =
        typeof (event.state as { voxaNavDepth?: unknown } | null)?.voxaNavDepth === 'number'
          ? (event.state as { voxaNavDepth: number }).voxaNavDepth
          : 0;
      navDepthRef.current = Math.max(0, poppedDepth);

      if (chatOverlayOpen && selectedChatId) {
        window.dispatchEvent(new CustomEvent('voxa:close-chat-overlay'));
        return;
      }
      if (showAndroidModal) {
        setShowAndroidModal(false);
        return;
      }
      if (showPhoneImportModal) {
        setShowPhoneImportModal(false);
        return;
      }
      if (showNewChatModal) {
        setShowNewChatModal(false);
        return;
      }
      if (showNotifications) {
        setShowNotifications(false);
        return;
      }
      if (showAdmin) {
        setShowAdmin(false);
        return;
      }
      if (selectedChatId) {
        setSelectedChatId(null);
        setChatOverlayOpen(false);
        return;
      }
      if (activeTab !== 'chats') {
        setActiveTab('chats');
      }
    };

    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [
    activeTab,
    chatOverlayOpen,
    selectedChatId,
    showAdmin,
    showAndroidModal,
    showNewChatModal,
    showNotifications,
    showPhoneImportModal,
  ]);

  // Sync mobile phone contacts against registered Voxa accounts (batched discoverablePhone queries)
  const matchSyncedContactsToVoxa = useCallback(
    async (list: SyncedPhoneContact[]) => {
      if (!firebaseUser || list.length === 0) return;
      const allVariants = Array.from(
        new Set(list.flatMap((c) => c.normalizedPhones))
      );
      if (allVariants.length === 0) return;

      const matchedByPhoneKey = new Map<string, UserDirectoryEntry>();
      const batches: string[][] = [];
      for (let i = 0; i < allVariants.length; i += 10) {
        batches.push(allVariants.slice(i, i + 10));
      }

      await Promise.all(
        batches.map(async (batch) => {
          try {
            const snap = await getDocs(
              query(
                collection(db, 'userDirectory'),
                where('discoverablePhone', 'in', batch),
                limit(15)
              )
            );
            snap.docs.forEach((d) => {
              const entry = d.data() as UserDirectoryEntry;
              if (entry.uid === firebaseUser.uid || entry.accountStatus !== 'active') return;
              const canonical = getCanonicalPhoneKey(entry.discoverablePhone || '');
              if (canonical) {
                matchedByPhoneKey.set(canonical, entry);
              }
            });
          } catch {
            // Ignore single batch failure
          }
        })
      );

      if (matchedByPhoneKey.size > 0) {
        const nextMatched: Record<string, UserDirectoryEntry> = {};
        matchedByPhoneKey.forEach((entry, key) => {
          nextMatched[key] = entry;
        });
        setPhoneMatchedAccounts((prev) => ({ ...prev, ...nextMatched }));
        setPeerProfiles((prev) => {
          const next = { ...prev };
          matchedByPhoneKey.forEach((entry) => {
            next[entry.uid] = entry;
          });
          return next;
        });
      }
    },
    [firebaseUser]
  );

  // Load saved synced phone contacts for this user and refresh Voxa matches
  useEffect(() => {
    if (!firebaseUser || !isVerifiedSession) {
      setSyncedPhoneContacts([]);
      setPhoneMatchedAccounts({});
      return;
    }
    try {
      const savedRaw = localStorage.getItem(`voxa_synced_phone_contacts_${firebaseUser.uid}`);
      if (savedRaw) {
        const parsed = JSON.parse(savedRaw) as SyncedPhoneContact[];
        if (Array.isArray(parsed) && parsed.length > 0) {
          setSyncedPhoneContacts(parsed);
          void matchSyncedContactsToVoxa(parsed);
        }
      }
    } catch {
      // Ignore corrupt local cache
    }
  }, [firebaseUser, isVerifiedSession, matchSyncedContactsToVoxa]);

  const applyImportedPhoneContacts = useCallback(
    async (incoming: SyncedPhoneContact[]) => {
      if (!firebaseUser || incoming.length === 0) return;
      const merged = mergeSyncedPhoneContacts(syncedPhoneContacts, incoming);
      setSyncedPhoneContacts(merged);
      localStorage.setItem(`voxa_synced_phone_contacts_${firebaseUser.uid}`, JSON.stringify(merged));
      await matchSyncedContactsToVoxa(merged);
    },
    [firebaseUser, matchSyncedContactsToVoxa, syncedPhoneContacts]
  );

  const handleRequestMobileContacts = async () => {
    if (!firebaseUser) return;
    setSyncingPhoneContacts(true);
    setPhoneSyncFeedback(null);
    try {
      const result = await requestDevicePhoneContacts();
      if (!result.supported) {
        setShowPhoneImportModal(true);
        return;
      }
      if (result.contacts.length > 0) {
        await applyImportedPhoneContacts(result.contacts);
        setPhoneSyncFeedback(`Synced ${result.contacts.length} mobile contacts.`);
      } else if (!result.cancelled) {
        setPhoneSyncFeedback('No phone numbers selected.');
      }
    } catch {
      setShowPhoneImportModal(true);
    } finally {
      setSyncingPhoneContacts(false);
    }
  };

  const handleImportVcfFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setSyncingPhoneContacts(true);
    setPhoneSyncFeedback(null);
    try {
      const text = await file.text();
      const parsed = parseVCardText(text);
      if (parsed.length === 0) {
        setPhoneSyncFeedback('No valid phone numbers found in the selected .vcf file.');
        return;
      }
      await applyImportedPhoneContacts(parsed);
      setShowPhoneImportModal(false);
      setPhoneSyncFeedback(`Imported ${parsed.length} contacts from phone file.`);
    } finally {
      setSyncingPhoneContacts(false);
    }
  };

  const handleImportManualContacts = async (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = parseManualPhoneContacts(manualContactsInput);
    if (parsed.length === 0) {
      setPhoneSyncFeedback('Enter at least one valid mobile number (e.g. Rahim +8801712345678).');
      return;
    }
    setSyncingPhoneContacts(true);
    try {
      await applyImportedPhoneContacts(parsed);
      setManualContactsInput('');
      setShowPhoneImportModal(false);
      setPhoneSyncFeedback(`Synced ${parsed.length} mobile contacts.`);
    } finally {
      setSyncingPhoneContacts(false);
    }
  };

  const handleClearSyncedContacts = () => {
    if (!firebaseUser) return;
    setSyncedPhoneContacts([]);
    setPhoneMatchedAccounts({});
    localStorage.removeItem(`voxa_synced_phone_contacts_${firebaseUser.uid}`);
    setPhoneSyncFeedback(null);
  };

  const directoryByUid = useMemo(() => {
    const map = new Map<string, UserDirectoryEntry>();
    for (const [uid, entry] of Object.entries(peerProfiles)) {
      map.set(uid, {
        ...entry,
        onlineStatus: resolveActiveStatus(entry.onlineStatus, entry.lastSeen, presenceNow),
      });
    }
    return map;
  }, [peerProfiles, presenceNow]);

  const blockedSet = useMemo(() => new Set(blockedUsers.map((b) => b.blockedUserId)), [blockedUsers]);
  const contactSet = useMemo(() => new Set(contacts.map((c) => c.contactUserId)), [contacts]);
  const knownContactsList = useMemo(() => {
    return contacts
      .map((c) => directoryByUid.get(c.contactUserId))
      .filter((u): u is UserDirectoryEntry => Boolean(u && u.accountStatus === 'active'));
  }, [contacts, directoryByUid]);

  const { registeredPhoneEntries, unregisteredPhoneEntries } = useMemo(() => {
    const matchedList: Array<{ phoneContact: SyncedPhoneContact; voxaUser: UserDirectoryEntry }> = [];
    const inviteList: SyncedPhoneContact[] = [];
    const seenMatchedUids = new Set<string>();

    for (const pc of syncedPhoneContacts) {
      const key = getCanonicalPhoneKey(pc.phone);
      let matchedUser = phoneMatchedAccounts[key];
      if (!matchedUser) {
        // Also check already-loaded directory entries
        for (const candidate of Object.values(peerProfiles)) {
          if (
            candidate.discoverablePhone &&
            getCanonicalPhoneKey(candidate.discoverablePhone) === key &&
            candidate.uid !== firebaseUser?.uid &&
            candidate.accountStatus === 'active'
          ) {
            matchedUser = candidate;
            break;
          }
        }
      }
      if (matchedUser && !seenMatchedUids.has(matchedUser.uid)) {
        seenMatchedUids.add(matchedUser.uid);
        matchedList.push({
          phoneContact: pc,
          voxaUser: directoryByUid.get(matchedUser.uid) || matchedUser,
        });
      } else if (!matchedUser) {
        inviteList.push(pc);
      }
    }

    return {
      registeredPhoneEntries: matchedList.sort((a, b) =>
        a.voxaUser.fullName.localeCompare(b.voxaUser.fullName)
      ),
      unregisteredPhoneEntries: inviteList.sort((a, b) => a.name.localeCompare(b.name)),
    };
  }, [directoryByUid, firebaseUser?.uid, peerProfiles, phoneMatchedAccounts, syncedPhoneContacts]);

  const knownCallPeersList = useMemo(() => {
    if (!firebaseUser) return [];
    const seen = new Set<string>();
    const list: UserDirectoryEntry[] = [];
    for (const item of registeredPhoneEntries) {
      if (!seen.has(item.voxaUser.uid)) {
        seen.add(item.voxaUser.uid);
        list.push(item.voxaUser);
      }
    }
    for (const u of knownContactsList) {
      if (!seen.has(u.uid)) {
        seen.add(u.uid);
        list.push(u);
      }
    }
    for (const ch of chats) {
      const peerUid = ch.participantA === firebaseUser.uid ? ch.participantB : ch.participantA;
      const p = directoryByUid.get(peerUid);
      if (p && !seen.has(p.uid)) {
        seen.add(p.uid);
        list.push(p);
      }
    }
    return list;
  }, [chats, directoryByUid, firebaseUser, knownContactsList, registeredPhoneEntries]);

  const openOrCreateChat = async (peer: UserDirectoryEntry) => {
    if (!firebaseUser) return;
    setPeerProfiles((prev) => ({ ...prev, [peer.uid]: peer }));
    const [pA, pB] = [firebaseUser.uid, peer.uid].sort();
    const chatId = `${pA}_${pB}`;

    const existingLocal = chats.find((c) => c.chatId === chatId) || optimisticChats[chatId];
    if (existingLocal) {
      setSelectedChatId(chatId);
      setActiveTab('chats');
      setShowNewChatModal(false);
      return;
    }

    try {
      let existsRemote = false;
      try {
        const existingSnap = await getDoc(doc(db, 'chats', chatId));
        existsRemote = existingSnap.exists();
        if (existsRemote) {
          const remoteChat = existingSnap.data() as ChatDoc;
          setOptimisticChats((prev) => ({ ...prev, [chatId]: remoteChat }));
        }
      } catch {
        // Proceed to create if read failed on missing doc
      }

      if (!existsRemote) {
        const draftChat: ChatDoc = {
          chatId,
          participantIds: [pA, pB],
          participantA: pA,
          participantB: pB,
          unreadA: 0,
          unreadB: 0,
          typingA: false,
          typingB: false,
          isE2EE: true,
          createdAt: Timestamp.now(),
          updatedAt: Timestamp.now(),
        };
        setOptimisticChats((prev) => ({ ...prev, [chatId]: draftChat }));
        await setDoc(doc(db, 'chats', chatId), {
          chatId,
          participantIds: [pA, pB],
          participantA: pA,
          participantB: pB,
          unreadA: 0,
          unreadB: 0,
          typingA: false,
          typingB: false,
          isE2EE: true,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
      setSelectedChatId(chatId);
      setActiveTab('chats');
      setShowNewChatModal(false);
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `chats/${chatId}`);
    }
  };

  const handleStartCall = async (peer: UserDirectoryEntry, callType: 'audio' | 'video') => {
    if (!firebaseUser) return;
    if (callType === 'video' && dataMode === 'text_only') {
      return;
    }
    setPeerProfiles((prev) => ({ ...prev, [peer.uid]: peer }));
    setShowNewChatModal(false);
    const callId = `call_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const callerDisplayName = userProfile?.fullName || firebaseUser.displayName || 'Voxa Contact';
    const callPayload = {
      callId,
      callerId: firebaseUser.uid,
      receiverId: peer.uid,
      participantIds: [firebaseUser.uid, peer.uid] as [string, string],
      callType,
      callStatus: 'ringing' as const,
      startedAt: serverTimestamp(),
      duration: 0,
      updatedAt: serverTimestamp(),
    };

    try {
      await setDoc(doc(db, 'calls', callId), callPayload);
      sendWsSignal(peer.uid, {
        kind: 'incoming_call',
        callId,
        callerName: callerDisplayName,
        callType,
      });

      // Also dispatch high-priority Web Push so receiver's phone rings even if app/tab is closed on Wi-Fi or mobile data
      void firebaseUser.getIdToken().then((idToken) =>
        sendCallPushNotification({
          idToken,
          receiverId: peer.uid,
          callId,
          callType,
          callerName: callerDisplayName,
          kind: 'incoming_call',
        })
      );
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `calls/${callId}`);
    }
  };

  const handleAddContact = async (peer: UserDirectoryEntry) => {
    if (!firebaseUser || peer.uid === firebaseUser.uid) return;
    const contactDocId = `${firebaseUser.uid}_${peer.uid}`;
    try {
      await setDoc(doc(db, 'contacts', contactDocId), {
        userId: firebaseUser.uid,
        contactUserId: peer.uid,
        nickname: peer.fullName,
        createdAt: serverTimestamp(),
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `contacts/${contactDocId}`);
    }
  };

  const handleRemoveContact = async (peerUid: string) => {
    if (!firebaseUser) return;
    const contactDocId = `${firebaseUser.uid}_${peerUid}`;
    try {
      await deleteDoc(doc(db, 'contacts', contactDocId));
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, `contacts/${contactDocId}`);
    }
  };

  const handleToggleBlock = async (peerUid: string, currentlyBlocked: boolean) => {
    if (!firebaseUser) return;
    const blockId = `${firebaseUser.uid}_${peerUid}`;
    try {
      if (currentlyBlocked) {
        await deleteDoc(doc(db, 'blockedUsers', blockId));
      } else {
        await setDoc(doc(db, 'blockedUsers', blockId), {
          userId: firebaseUser.uid,
          blockedUserId: peerUid,
          reason: 'Blocked by user',
          createdAt: serverTimestamp(),
        });
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `blockedUsers/${blockId}`);
    }
  };

  const handleSubmitReport = async (peerUid: string, reason: string, details: string) => {
    if (!firebaseUser) return;
    const reportId = `rep_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    try {
      await setDoc(doc(db, 'reports', reportId), {
        reportId,
        reporterId: firebaseUser.uid,
        reportedUserId: peerUid,
        reason: reason.slice(0, VALIDATION_LIMITS.REPORT_REASON_MAX),
        details: details.slice(0, VALIDATION_LIMITS.REPORT_DETAILS_MAX),
        status: 'pending',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `reports/${reportId}`);
    }
  };

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!firebaseUser || !userProfile) return;
    setSettingsMsg(null);

    const cleanName = editFullName.trim().slice(0, VALIDATION_LIMITS.NAME_MAX);
    const cleanUser = editUsername.trim().replace(/^@/, '');
    if (!cleanName || !VALIDATION_LIMITS.USERNAME_REGEX.test(cleanUser) || cleanUser.length < 2) {
      setSettingsMsg('Username must be 2-40 characters (letters, numbers, underscore, dot).');
      return;
    }

    const cleanPhone = editPhoneNumber.trim().replace(/[\s\-().]/g, '').slice(0, 32);
    if (cleanPhone && !/^\+?[0-9]{6,20}$/.test(cleanPhone)) {
      setSettingsMsg('Please enter a valid mobile number (6-20 digits, optional + prefix).');
      return;
    }

    const shouldEnablePhone = Boolean(cleanPhone) && (Boolean(userProfile.showPhone) || !userProfile.phoneNumber);

    try {
      await updateProfile(firebaseUser, { displayName: cleanName });
      await updateDoc(doc(db, 'users', firebaseUser.uid), {
        fullName: cleanName,
        username: cleanUser,
        phoneNumber: cleanPhone,
        about: editAbout.trim().slice(0, VALIDATION_LIMITS.ABOUT_MAX),
        updatedAt: serverTimestamp(),
      });
      if (shouldEnablePhone && !userProfile.showPhone) {
        await updateDoc(doc(db, 'users', firebaseUser.uid), {
          showPhone: true,
          updatedAt: serverTimestamp(),
        });
      }
      await updateDoc(doc(db, 'userDirectory', firebaseUser.uid), {
        fullName: cleanName,
        username: cleanUser,
        usernameLower: cleanUser.toLowerCase(),
        about: editAbout.trim().slice(0, VALIDATION_LIMITS.ABOUT_MAX),
        discoverablePhone: shouldEnablePhone ? cleanPhone : '',
        updatedAt: serverTimestamp(),
      });
      setSettingsMsg('Profile updated.');
    } catch (err) {
      setSettingsMsg(err instanceof Error ? err.message : 'Failed to update profile.');
    }
  };

  const handleProfilePictureChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !firebaseUser) return;
    setSavingAvatar(true);
    setSettingsMsg(null);
    try {
      const persistentAvatarUrl = await encodePersistentAvatarDataUrl(file);
      localStorage.setItem(`voxa_avatar_${firebaseUser.uid}`, persistentAvatarUrl);

      setUserProfile((prev) => (prev ? { ...prev, profilePicture: persistentAvatarUrl } : prev));

      await Promise.all([
        updateDoc(doc(db, 'users', firebaseUser.uid), {
          profilePicture: persistentAvatarUrl,
          updatedAt: serverTimestamp(),
        }),
        updateDoc(doc(db, 'userDirectory', firebaseUser.uid), {
          profilePicture: persistentAvatarUrl,
          updatedAt: serverTimestamp(),
        }),
      ]);

      setSettingsMsg('Profile picture permanently saved.');
    } catch (err) {
      setSettingsMsg(err instanceof Error ? err.message : 'Could not update photo.');
    } finally {
      setSavingAvatar(false);
    }
  };

  const handleTogglePreference = async (
    key: 'showEmail' | 'showPhone' | 'showOnlineStatus' | 'readReceipts' | 'notificationsEnabled' | 'lowDataMode',
    nextVal: boolean
  ) => {
    if (!firebaseUser || !userProfile) return;
    try {
      if (key === 'notificationsEnabled' && nextVal && 'Notification' in window) {
        const perm = await Notification.requestPermission();
        setBrowserNotifPerm(perm);
        if (perm === 'granted') {
          const state = await syncPushSubscription(firebaseUser);
          setPushState(state);
        }
      }
      await updateDoc(doc(db, 'users', firebaseUser.uid), {
        [key]: nextVal,
        updatedAt: serverTimestamp(),
      });
      if (key === 'showEmail' || key === 'showPhone' || key === 'showOnlineStatus') {
        const showEmail = key === 'showEmail' ? nextVal : Boolean(userProfile.showEmail);
        const showPhone = key === 'showPhone' ? nextVal : Boolean(userProfile.showPhone);
        const showOnline = key === 'showOnlineStatus' ? nextVal : userProfile.showOnlineStatus !== false;
        const isActiveNow =
          document.visibilityState === 'visible' &&
          navigator.onLine !== false &&
          androidForegroundRef.current;
        const resolvedStatus: OnlineStatus = showOnline && isActiveNow ? 'online' : 'offline';
        if (key === 'showOnlineStatus') {
          showOnlineStatusRef.current = nextVal;
          await updateDoc(doc(db, 'users', firebaseUser.uid), {
            onlineStatus: resolvedStatus,
            lastSeen: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }
        await updateDoc(doc(db, 'userDirectory', firebaseUser.uid), {
          discoverableEmail: showEmail ? (userProfile.email || '').toLowerCase() : '',
          discoverablePhone: showPhone ? userProfile.phoneNumber || '' : '',
          onlineStatus: resolvedStatus,
          lastSeen: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `users/${firebaseUser.uid}`);
    }
  };

  const handleSelectDataMode = async (mode: DataMode) => {
    setDataMode(mode);
    localStorage.setItem('voxa_data_mode', mode);
    if (!firebaseUser) return;
    try {
      await updateDoc(doc(db, 'users', firebaseUser.uid), {
        lowDataMode: mode !== 'standard',
        updatedAt: serverTimestamp(),
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `users/${firebaseUser.uid}`);
    }
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!firebaseUser || newPassword.length < 6) return;
    try {
      await updatePassword(firebaseUser, newPassword);
      setNewPassword('');
      setSettingsMsg('Password updated successfully.');
    } catch (err) {
      setSettingsMsg(
        err instanceof Error
          ? err.message
          : 'Please sign out and sign back in recently before changing your password.'
      );
    }
  };

  const handleLogout = async () => {
    if (loggingOut) return;
    setLoggingOut(true);
    try {
      const activeUser = firebaseUser || auth.currentUser;
      if (wsRef.current) {
        try {
          wsRef.current.close();
        } catch {
          // Ignore close errors
        }
        wsRef.current = null;
      }

      if (activeUser) {
        const offlinePayload = {
          onlineStatus: 'offline',
          lastSeen: serverTimestamp(),
          updatedAt: serverTimestamp(),
        };
        const cleanupTask = (async () => {
          const idToken = await activeUser.getIdToken().catch(() => '');
          await Promise.allSettled([
            unregisterPushSubscription(idToken),
            updateDoc(doc(db, 'userDirectory', activeUser.uid), offlinePayload),
            updateDoc(doc(db, 'users', activeUser.uid), offlinePayload),
          ]);
        })();
        await Promise.race([
          cleanupTask,
          new Promise<void>((resolve) => window.setTimeout(resolve, 900)),
        ]);
      }

      localStorage.removeItem('voxa_pending_meta');
      window.ClaroAndroid?.setSignedIn?.(false);
      window.ClaroAndroid?.setAuthSession?.('', '');

      navDepthRef.current = 0;
      ignoringPopCountRef.current = 0;
      setPendingMeta({});
      setShowAdmin(false);
      setShowAndroidModal(false);
      setShowNewChatModal(false);
      setShowPhoneImportModal(false);
      setShowNotifications(false);
      setChatOverlayOpen(false);
      setSelectedChatId(null);
      setActiveCall(null);
      setAutoAcceptCallId(null);
      setActiveTab('chats');
      setUserProfile(null);
      setUserRole('user');
      setChats([]);
      setOptimisticChats({});
      setCalls([]);
      setContacts([]);
      setBlockedUsers([]);
      setNotifications([]);
      setPeerProfiles({});

      await signOut(auth);
      setFirebaseUser(null);
    } catch (err) {
      console.error('Logout error:', err);
      try {
        await signOut(auth);
      } catch {
        // Ignore secondary signOut failure
      }
      setFirebaseUser(null);
    } finally {
      setLoggingOut(false);
    }
  };

  const handleDeleteAccount = async () => {
    if (!firebaseUser) return;
    try {
      await deleteDoc(doc(db, 'userDirectory', firebaseUser.uid));
      await deleteDoc(doc(db, 'users', firebaseUser.uid));
      await deleteUser(firebaseUser);
    } catch (err) {
      setSettingsMsg(
        err instanceof Error
          ? err.message
          : 'Re-authentication required before deleting account. Please sign out and sign in again.'
      );
      setDeleteConfirm(false);
    }
  };

  if (!authReady) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-white dark:bg-[#0B1120]">
        <div className="w-8 h-8 border-2 border-blue-600 border-t-transparent rounded-full animate-spin" />
      </div>
    );
  }

  if (!firebaseUser || !isVerifiedSession) {
    return (
      <AuthView
        onPendingProfileMeta={setPendingMeta}
        onVerifiedRefresh={() => {
          if (auth.currentUser) {
            setFirebaseUser(auth.currentUser);
          }
          setAuthRefreshTick((n) => n + 1);
        }}
      />
    );
  }

  if (initError) {
    throw initError;
  }

  const safeAuthLabel = isInternalPhoneAuthEmail(firebaseUser.email)
    ? extractPhoneFromInternalEmail(firebaseUser.email)
    : firebaseUser.email;

  if (userProfile?.accountStatus === 'suspended') {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-[#0B1120] p-6">
        <div className="max-w-md w-full rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 text-center space-y-4">
          <h2 className="font-display text-xl font-bold text-slate-900 dark:text-white">
            Account Suspended
          </h2>
          <p className="text-sm text-slate-600 dark:text-slate-300">
            Your Voxa account has been suspended by an administrator for violating communication safety policies.
          </p>
          <button
            type="button"
            disabled={loggingOut}
            onClick={() => void handleLogout()}
            className="px-4 py-2.5 rounded-xl bg-blue-600 text-white text-sm font-medium hover:bg-blue-700 disabled:opacity-60"
          >
            {loggingOut ? 'Signing out...' : 'Sign Out'}
          </button>
        </div>
      </div>
    );
  }

  if (maintenanceMode && !canBypassMaintenance) {
    return (
      <>
        <ScreenPrivacyGuard
          enabled={screenProtectionEnabled}
          userLabel={userProfile?.username || safeAuthLabel || firebaseUser.uid}
        />
        <div className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-[#0B1120] p-6">
          <div className="max-w-md w-full rounded-2xl border border-amber-200 dark:border-amber-900/60 bg-white dark:bg-slate-900 p-7 text-center space-y-4 shadow-lg">
            <div className="w-14 h-14 rounded-2xl bg-amber-100 dark:bg-amber-950/60 text-amber-600 dark:text-amber-400 flex items-center justify-center mx-auto">
              <Lock className="w-7 h-7" />
            </div>
            <h2 className="font-display text-xl font-bold text-slate-900 dark:text-white">
              Voxa Under Maintenance
            </h2>
            <p className="text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
              System Maintenance Mode is currently active. Only administrators can access Voxa right now. Please check back shortly.
            </p>
            <button
              type="button"
              disabled={loggingOut}
              onClick={() => void handleLogout()}
              className="px-5 py-2.5 rounded-xl bg-blue-600 text-white text-sm font-medium hover:bg-blue-700 disabled:opacity-60"
            >
              {loggingOut ? 'Signing out...' : 'Sign Out'}
            </button>
          </div>
        </div>
      </>
    );
  }

  if (showAdmin && isStaffUser) {
    return (
      <>
        <ScreenPrivacyGuard
          enabled={screenProtectionEnabled}
          userLabel={userProfile?.username || safeAuthLabel || firebaseUser.uid}
        />
        <AdminDashboard
          currentUid={firebaseUser.uid}
          userRole={userRole}
          onExit={() => setShowAdmin(false)}
        />
      </>
    );
  }

  const selectedChat =
    chats.find((c) => c.chatId === selectedChatId) ||
    (selectedChatId ? optimisticChats[selectedChatId] : null) ||
    null;
  const selectedPeer = selectedChat
    ? directoryByUid.get(
        selectedChat.participantA === firebaseUser.uid
          ? selectedChat.participantB
          : selectedChat.participantA
      ) || null
    : null;

  const filteredChats = chats.filter((c) => {
    const pUid = c.participantA === firebaseUser.uid ? c.participantB : c.participantA;
    const p = directoryByUid.get(pUid);
    if (!chatSearch.trim()) return true;
    const q = chatSearch.toLowerCase();
    return (
      p?.fullName.toLowerCase().includes(q) ||
      p?.usernameLower.includes(q) ||
      (c.lastMessage || '').toLowerCase().includes(q)
    );
  });

  const filteredDirectory = contactSearch.trim() ? contactSearchResults : knownContactsList;

  const unreadNotifications = notifications.filter((n) => !n.readStatus).length;

  return (
    <div className="h-screen flex flex-col lg:flex-row bg-white dark:bg-[#0B1120] text-slate-900 dark:text-slate-100 overflow-hidden">
      <ScreenPrivacyGuard
        enabled={screenProtectionEnabled}
        userLabel={userProfile?.username || safeAuthLabel || firebaseUser.uid}
      />
      {/* Desktop Left Navigation Rail (Strictly 4 Primary Sections) */}
      <aside className="hidden lg:flex flex-col justify-between w-20 bg-slate-50 dark:bg-slate-900 border-r border-slate-200 dark:border-slate-800 py-5 items-center shrink-0">
        <div className="flex flex-col items-center gap-6">
          <div className="flex flex-col items-center gap-1">
            <img
              src="/pwa-192x192.png"
              alt="Voxa"
              referrerPolicy="no-referrer"
              className="w-11 h-11 rounded-2xl object-cover ring-1 ring-blue-400/40 shadow-md"
            />
            <span className="font-display text-[11px] font-bold tracking-wider uppercase text-slate-700 dark:text-slate-200">
              Voxa
            </span>
          </div>

          <nav className="flex flex-col gap-2" aria-label="Main Navigation">
            {(
              [
                { id: 'chats', label: 'Chats', icon: MessageSquare },
                { id: 'calls', label: 'Calls', icon: Phone },
                { id: 'contacts', label: 'Contacts', icon: Users },
                { id: 'settings', label: 'Settings', icon: SettingsIcon },
              ] as const
            ).map((item) => {
              const Icon = item.icon;
              const active = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setActiveTab(item.id)}
                  className={`w-14 py-2.5 rounded-xl flex flex-col items-center gap-1 text-[11px] font-medium transition-colors ${
                    active
                      ? 'bg-blue-600 text-white'
                      : 'text-slate-500 dark:text-slate-400 hover:bg-slate-200/60 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  <Icon className="w-5 h-5" />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </nav>
        </div>

        <div className="flex flex-col items-center gap-3">
          <button
            type="button"
            onClick={() => setShowAndroidModal(true)}
            aria-label="Play Store AAB and APK Export"
            title="Play Store .AAB / .APK Export"
            className="w-10 h-10 rounded-xl flex items-center justify-center bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-400 hover:bg-emerald-100 dark:hover:bg-emerald-900/60"
          >
            <Smartphone className="w-5 h-5" />
          </button>
          {isStaffUser && (
            <button
              type="button"
              onClick={() => setShowAdmin(true)}
              aria-label="Admin Console"
              title="Open Admin Console"
              className="w-10 h-10 rounded-xl flex items-center justify-center bg-blue-50 dark:bg-blue-950/50 text-blue-600 dark:text-blue-400 hover:bg-blue-100 dark:hover:bg-blue-900/60"
            >
              <ShieldCheck className="w-5 h-5" />
            </button>
          )}
          <button
            type="button"
            onClick={() => setDarkMode((d) => !d)}
            aria-label="Toggle theme"
            className="w-10 h-10 rounded-xl flex items-center justify-center text-slate-500 hover:bg-slate-200/60 dark:hover:bg-slate-800"
          >
            {darkMode ? <Sun className="w-5 h-5" /> : <Moon className="w-5 h-5" />}
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('settings')}
            aria-label="Profile settings"
          >
            <Avatar
              name={userProfile?.fullName || 'Me'}
              src={userProfile?.profilePicture}
              size="sm"
              onlineStatus={resolveActiveStatus(
                userProfile?.onlineStatus,
                userProfile?.lastSeen,
                presenceNow,
                userProfile?.showOnlineStatus !== false
              )}
              showPresence={userProfile?.showOnlineStatus !== false}
            />
          </button>
          <button
            type="button"
            disabled={loggingOut}
            onClick={() => void handleLogout()}
            aria-label="Sign Out"
            title="Sign Out"
            className="w-10 h-10 rounded-xl flex items-center justify-center text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-950/40 disabled:opacity-50"
          >
            <LogOut className="w-4 h-4" />
          </button>
        </div>
      </aside>

      {/* Main Content Workspace */}
      <div className="flex-1 flex min-w-0 min-h-0 relative">
        {/* Left List Column (Chats / Calls / Contacts / Settings Menu) */}
        <section
          className={`${
            selectedChat && activeTab === 'chats' ? 'hidden lg:flex' : 'flex'
          } flex-col w-full lg:w-96 border-r border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/60 min-h-0 shrink-0 pb-16 lg:pb-0`}
        >
          {maintenanceMode && canBypassMaintenance && (
            <div className="px-4 py-2 bg-amber-500/15 border-b border-amber-300/60 dark:border-amber-800/60 flex items-center justify-between gap-2 text-xs text-amber-800 dark:text-amber-300">
              <span className="font-medium inline-flex items-center gap-1.5">
                <Lock className="w-3.5 h-3.5" />
                <span>Maintenance ON (Admin Bypass)</span>
              </span>
              <button
                type="button"
                onClick={() => setShowAdmin(true)}
                className="font-semibold underline"
              >
                Manage
              </button>
            </div>
          )}

          {/* Section Header */}
          <div className="h-16 px-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2 shrink-0">
            <div className="flex items-center gap-2.5 min-w-0">
              <img
                src="/pwa-192x192.png"
                alt="Voxa"
                referrerPolicy="no-referrer"
                className="lg:hidden w-9 h-9 rounded-xl object-cover ring-1 ring-blue-400/40 shadow-xs shrink-0"
              />
              <div className="min-w-0">
                <div className="lg:hidden text-[10px] font-bold uppercase tracking-wider text-blue-600 dark:text-blue-400 leading-none mb-0.5">
                  Voxa
                </div>
                <h1 className="font-display font-bold text-xl tracking-tight capitalize leading-tight truncate">
                  {activeTab}
                </h1>
              </div>
            </div>

            <div className="flex items-center gap-1.5 relative">
              <button
                type="button"
                onClick={() => setShowAndroidModal(true)}
                title="Play Store .AAB & .APK Download"
                className="px-2.5 py-1.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-400 text-xs font-medium flex items-center gap-1 hover:bg-emerald-100 dark:hover:bg-emerald-900/60"
              >
                <Smartphone className="w-3.5 h-3.5" />
                <span>APK / AAB</span>
              </button>
              {isStaffUser && (
                <button
                  type="button"
                  onClick={() => setShowAdmin(true)}
                  className="lg:hidden px-2.5 py-1.5 rounded-xl bg-blue-50 dark:bg-blue-950/50 text-blue-600 dark:text-blue-400 text-xs font-medium flex items-center gap-1"
                >
                  <ShieldCheck className="w-3.5 h-3.5" />
                  <span>{userRole === 'moderator' ? 'Mod' : 'Admin'}</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => setShowNotifications((s) => !s)}
                aria-label="Notifications"
                className="w-10 h-10 rounded-xl flex items-center justify-center text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 relative"
              >
                <Bell className="w-5 h-5" />
                {unreadNotifications > 0 && (
                  <span className="absolute top-2 right-2 w-2 h-2 rounded-full bg-blue-600" />
                )}
              </button>

              {activeTab === 'chats' && (
                <button
                  type="button"
                  onClick={() => setShowNewChatModal(true)}
                  aria-label="New chat"
                  className="w-10 h-10 rounded-xl bg-blue-600 text-white hover:bg-blue-700 flex items-center justify-center transition-colors"
                >
                  <Plus className="w-5 h-5" />
                </button>
              )}

              {/* Notifications Popover */}
              {showNotifications && (
                <div className="absolute right-0 top-12 z-40 w-80 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-xl p-4">
                  <div className="flex items-center justify-between mb-3">
                    <span className="font-semibold text-sm">Notifications</span>
                    <button type="button" onClick={() => setShowNotifications(false)}>
                      <X className="w-4 h-4 text-slate-400" />
                    </button>
                  </div>
                  {notifications.length === 0 ? (
                    <p className="text-xs text-slate-500 py-4 text-center">No notifications yet.</p>
                  ) : (
                    <div className="space-y-2 max-h-64 overflow-y-auto">
                      {notifications.slice(0, 12).map((n) => (
                        <button
                          key={n.notificationId}
                          type="button"
                          onClick={async () => {
                            if (!n.readStatus) {
                              await updateDoc(doc(db, 'notifications', n.notificationId), {
                                readStatus: true,
                                updatedAt: serverTimestamp(),
                              });
                            }
                          }}
                          className={`w-full text-left p-2.5 rounded-xl text-xs transition-colors ${
                            n.readStatus
                              ? 'text-slate-500 hover:bg-slate-50 dark:hover:bg-slate-800/50'
                              : 'bg-blue-50 dark:bg-blue-950/40 text-slate-900 dark:text-white'
                          }`}
                        >
                          <div className="font-semibold">{n.title}</div>
                          <div className="text-[11px] opacity-80 mt-0.5">{n.body}</div>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Tab 1: CHATS */}
          {activeTab === 'chats' && (
            <div className="flex-1 flex flex-col min-h-0">
              <div className="p-4 border-b border-slate-100 dark:border-slate-800/70 space-y-2.5">
                <div className="relative">
                  <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-3" />
                  <input
                    type="text"
                    value={chatSearch}
                    onChange={(e) => setChatSearch(e.target.value)}
                    placeholder="Search conversations..."
                    className="w-full pl-10 pr-4 py-2.5 rounded-xl bg-slate-100 dark:bg-slate-800/80 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500"
                  />
                </div>
                <div className="grid grid-cols-3 gap-1.5">
                  {(
                    [
                      { id: 'standard', label: 'HD Mode' },
                      { id: 'saver', label: 'Data Saver' },
                      { id: 'text_only', label: 'Text-Only' },
                    ] as const
                  ).map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => void handleSelectDataMode(m.id)}
                      className={`py-1.5 px-2 rounded-lg text-[11px] font-medium transition-colors border ${
                        dataMode === m.id
                          ? m.id === 'text_only'
                            ? 'bg-amber-600 border-amber-600 text-white'
                            : 'bg-blue-600 border-blue-600 text-white'
                          : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800'
                      }`}
                    >
                      {m.label}
                    </button>
                  ))}
                </div>
                {!window.ClaroAndroid && browserNotifPerm === 'default' && (
                  <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-900/60">
                    <span className="text-[11px] text-blue-800 dark:text-blue-200 font-medium">
                      Allow call alerts when the app is closed or offline
                    </span>
                    <button
                      type="button"
                      onClick={() => void requestBrowserNotifPermission()}
                      className="px-2.5 py-1 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-[11px] font-semibold shrink-0"
                    >
                      Enable
                    </button>
                  </div>
                )}
              </div>

              <div className="flex-1 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800/60">
                {filteredChats.length === 0 ? (
                  <div className="p-8 text-center space-y-3">
                    <p className="text-sm font-medium text-slate-700 dark:text-slate-300">
                      No conversations yet
                    </p>
                    <p className="text-xs text-slate-500">
                      Start a private encrypted conversation from Contacts or tap New Chat.
                    </p>
                    <button
                      type="button"
                      onClick={() => setShowNewChatModal(true)}
                      className="px-4 py-2 rounded-xl bg-blue-600 text-white text-xs font-medium hover:bg-blue-700"
                    >
                      Start New Chat
                    </button>
                  </div>
                ) : (
                  filteredChats.map((chat) => {
                    const peerUid =
                      chat.participantA === firebaseUser.uid ? chat.participantB : chat.participantA;
                    const peer = directoryByUid.get(peerUid);
                    const unread =
                      chat.participantA === firebaseUser.uid ? chat.unreadA : chat.unreadB;
                    const timeStr = chat.lastMessageTime?.toDate
                      ? chat.lastMessageTime.toDate().toLocaleTimeString([], {
                          hour: '2-digit',
                          minute: '2-digit',
                        })
                      : '';
                    const isSelected = selectedChatId === chat.chatId;

                    return (
                      <button
                        key={chat.chatId}
                        type="button"
                        onClick={() => setSelectedChatId(chat.chatId)}
                        className={`w-full px-5 py-3.5 flex items-center gap-3.5 text-left transition-colors ${
                          isSelected
                            ? 'bg-blue-50 dark:bg-blue-950/40'
                            : 'hover:bg-slate-50 dark:hover:bg-slate-800/40'
                        }`}
                      >
                        <Avatar
                          name={peer?.fullName || 'Contact'}
                          src={peer?.profilePicture}
                          size="md"
                          onlineStatus={peer?.onlineStatus}
                          showPresence
                        />
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-semibold text-sm text-slate-900 dark:text-white truncate">
                              {peer?.fullName || 'Private Contact'}
                            </span>
                            <span className="text-[11px] text-slate-400 tabular-nums shrink-0">
                              {timeStr}
                            </span>
                          </div>
                          <div className="flex items-center justify-between gap-2 mt-0.5">
                            <span className="text-xs text-slate-500 dark:text-slate-400 truncate">
                              {chat.lastMessage || 'Conversation ready'}
                            </span>
                            {unread > 0 && (
                              <span className="min-w-5 h-5 px-1.5 rounded-full bg-blue-600 text-white text-[11px] font-semibold flex items-center justify-center tabular-nums">
                                {unread}
                              </span>
                            )}
                          </div>
                        </div>
                      </button>
                    );
                  })
                )}
              </div>
            </div>
          )}

          {/* Tab 2: CALLS */}
          {activeTab === 'calls' && (
            <div className="flex-1 overflow-y-auto">
              {/* Quick Audio & Video Call Launcher */}
              <div className="p-4 border-b border-slate-200 dark:border-slate-800 space-y-2.5">
                <div className="flex items-center justify-between">
                  <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                    Start HD Audio or Video Call
                  </h2>
                  {dataMode === 'text_only' && (
                    <span className="text-[11px] text-amber-600 dark:text-amber-400 font-medium">
                      Video paused (Text-Only)
                    </span>
                  )}
                </div>
                {knownCallPeersList.length === 0 ? (
                  <p className="text-xs text-slate-500">
                    No contacts added yet. Search and add someone in Contacts to start audio or video calls.
                  </p>
                ) : (
                  <div className="space-y-2">
                    {knownCallPeersList
                      .slice(0, 12)
                      .map((person) => (
                        <div
                          key={person.uid}
                          className="flex items-center justify-between gap-2 p-2.5 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/70 dark:border-slate-800"
                        >
                          <button
                            type="button"
                            onClick={() => void openOrCreateChat(person)}
                            className="flex items-center gap-2.5 min-w-0 flex-1 text-left hover:opacity-80"
                          >
                            <Avatar
                              name={person.fullName}
                              src={person.profilePicture}
                              size="sm"
                              onlineStatus={person.onlineStatus}
                              showPresence
                            />
                            <div className="min-w-0">
                              <div className="text-xs font-semibold truncate">{person.fullName}</div>
                              <div className="text-[11px] font-mono text-slate-500 truncate">
                                @{person.username}
                              </div>
                            </div>
                          </button>
                          <div className="flex items-center gap-1.5 shrink-0">
                            <button
                              type="button"
                              onClick={() => void handleStartCall(person, 'audio')}
                              aria-label={`Audio call ${person.fullName}`}
                              className="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-medium text-slate-700 dark:text-slate-200 hover:text-blue-600 flex items-center gap-1"
                            >
                              <Phone className="w-3.5 h-3.5" />
                              <span>Audio</span>
                            </button>
                            <button
                              type="button"
                              disabled={dataMode === 'text_only'}
                              onClick={() => void handleStartCall(person, 'video')}
                              aria-label={`Video call ${person.fullName}`}
                              title={
                                dataMode === 'text_only'
                                  ? 'Video calls paused in Text-Only Mode'
                                  : 'Start HD Video Call'
                              }
                              className="px-2.5 py-1.5 rounded-lg bg-blue-600 text-white text-xs font-medium hover:bg-blue-700 flex items-center gap-1 disabled:opacity-40"
                            >
                              <Video className="w-3.5 h-3.5" />
                              <span>Video</span>
                            </button>
                          </div>
                        </div>
                      ))}
                  </div>
                )}
              </div>

              {/* Call History */}
              <div className="divide-y divide-slate-100 dark:divide-slate-800/60">
                <div className="px-5 pt-4 pb-2 text-xs font-semibold uppercase tracking-wider text-slate-400">
                  Recent Calls
                </div>
                {calls.length === 0 ? (
                  <div className="p-8 text-center space-y-2">
                    <PhoneCall className="w-8 h-8 text-blue-600 mx-auto opacity-80" />
                    <p className="text-sm font-medium text-slate-700 dark:text-slate-300">
                      No recent calls
                    </p>
                    <p className="text-xs text-slate-500">
                      Use the Audio or Video buttons above or inside any chat.
                    </p>
                  </div>
                ) : (
                  calls.map((call) => {
                    const isOutgoing = call.callerId === firebaseUser.uid;
                    const peerUid = isOutgoing ? call.receiverId : call.callerId;
                    const peer = directoryByUid.get(peerUid);
                    const dateLabel = call.startedAt?.toDate
                      ? call.startedAt.toDate().toLocaleString([], {
                          month: 'short',
                          day: 'numeric',
                          hour: '2-digit',
                          minute: '2-digit',
                        })
                      : '';

                    return (
                      <div
                        key={call.callId}
                        className="px-5 py-3.5 flex items-center justify-between gap-3"
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          <Avatar
                            name={peer?.fullName || 'Contact'}
                            src={peer?.profilePicture}
                            size="md"
                          />
                          <div className="min-w-0">
                            <div className="font-semibold text-sm truncate">
                              {peer?.fullName || 'Private Contact'}
                            </div>
                            <div className="text-xs text-slate-500 flex items-center gap-1.5 mt-0.5 tabular-nums">
                              {call.callStatus === 'missed' || call.callStatus === 'rejected' ? (
                                <PhoneMissed className="w-3.5 h-3.5 text-rose-500" />
                              ) : isOutgoing ? (
                                <PhoneOutgoing className="w-3.5 h-3.5 text-blue-600" />
                              ) : (
                                <PhoneIncoming className="w-3.5 h-3.5 text-emerald-600" />
                              )}
                              <span className="capitalize">{call.callStatus}</span>
                              <span aria-hidden="true">·</span>
                              <span>{call.duration > 0 ? `${call.duration}s` : call.callType}</span>
                              <span aria-hidden="true">·</span>
                              <span>{dateLabel}</span>
                            </div>
                          </div>
                        </div>
                        {peer && (
                          <div className="flex items-center gap-1 shrink-0">
                            <button
                              type="button"
                              onClick={() => void handleStartCall(peer, 'audio')}
                              aria-label="Call back audio"
                              className="w-9 h-9 rounded-xl flex items-center justify-center text-blue-600 hover:bg-blue-50 dark:hover:bg-blue-950/40"
                            >
                              <Phone className="w-4 h-4" />
                            </button>
                            <button
                              type="button"
                              disabled={dataMode === 'text_only'}
                              onClick={() => void handleStartCall(peer, 'video')}
                              aria-label="Call back video"
                              className="w-9 h-9 rounded-xl flex items-center justify-center text-blue-600 hover:bg-blue-50 dark:hover:bg-blue-950/40 disabled:opacity-40"
                            >
                              <Video className="w-4 h-4" />
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          )}

          {/* Tab 3: CONTACTS */}
          {activeTab === 'contacts' && (
            <div className="flex-1 flex flex-col min-h-0">
              <div className="p-4 border-b border-slate-100 dark:border-slate-800/70 space-y-2.5">
                <div className="relative">
                  <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-3" />
                  <input
                    type="text"
                    value={contactSearch}
                    onChange={(e) => setContactSearch(e.target.value)}
                    placeholder="Search @username, email, or phone..."
                    className="w-full pl-10 pr-4 py-2.5 rounded-xl bg-slate-100 dark:bg-slate-800/80 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500"
                  />
                </div>

                {/* Mobile Contact Access Bar */}
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={syncingPhoneContacts}
                    onClick={() => void handleRequestMobileContacts()}
                    className="flex-1 py-2 px-3 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold flex items-center justify-center gap-1.5 disabled:opacity-60 transition-colors"
                  >
                    <Smartphone className="w-3.5 h-3.5" />
                    <span>
                      {syncingPhoneContacts ? 'Syncing Mobile Contacts...' : 'Access Mobile Contacts'}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowPhoneImportModal(true)}
                    title="Import .vcf file or paste phone numbers"
                    className="px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-medium hover:bg-slate-50 dark:hover:bg-slate-800 flex items-center gap-1"
                  >
                    <Upload className="w-3.5 h-3.5" />
                    <span>.VCF / Add</span>
                  </button>
                  {syncedPhoneContacts.length > 0 && (
                    <button
                      type="button"
                      onClick={() => void matchSyncedContactsToVoxa(syncedPhoneContacts)}
                      title="Refresh registered accounts"
                      aria-label="Refresh contacts match"
                      className="p-2 rounded-xl border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>

                {phoneSyncFeedback && (
                  <p className="text-[11px] text-blue-600 dark:text-blue-400 font-medium px-1">
                    {phoneSyncFeedback}
                  </p>
                )}
              </div>

              <div className="flex-1 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800/60">
                {contactSearch.trim() ? (
                  contactSearching && contactSearchResults.length === 0 ? (
                    <div className="p-8 text-center text-xs text-slate-500">
                      Searching private directory...
                    </div>
                  ) : contactSearchError && contactSearchResults.length === 0 ? (
                    <div className="p-8 text-center text-xs text-rose-600 dark:text-rose-400">
                      {contactSearchError}
                    </div>
                  ) : contactSearchResults.length === 0 ? (
                    <div className="p-8 text-center text-xs text-slate-500 space-y-2">
                      <p>
                        {contactSearch.trim().replace(/^@/, '').length < 2 &&
                        contactSearch.replace(/[^0-9]/g, '').length < 6
                          ? 'Type at least 2 characters of name/@username/email, or a mobile number.'
                          : contactSelfMatched
                            ? 'This matches your own account. Search another user by @username, Gmail, or mobile number.'
                            : 'No matching Voxa account found.'}
                      </p>
                      {contactSearch.replace(/[^0-9]/g, '').length >= 6 && (
                        <a
                          href={buildInviteSmsUrl(
                            contactSearch.trim(),
                            contactSearch.trim(),
                            window.location.origin
                          )}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 text-white text-xs font-medium hover:bg-emerald-700"
                        >
                          <Send className="w-3.5 h-3.5" />
                          <span>Invite via Message</span>
                        </a>
                      )}
                    </div>
                  ) : (
                    contactSearchResults.map((person) => {
                      const isSaved = contactSet.has(person.uid);
                      return (
                        <div
                          key={person.uid}
                          className="px-5 py-3.5 flex items-center justify-between gap-3 hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors"
                        >
                          <button
                            type="button"
                            onClick={() => void openOrCreateChat(person)}
                            className="flex items-center gap-3 min-w-0 flex-1 text-left"
                          >
                            <Avatar
                              name={person.fullName}
                              src={person.profilePicture}
                              size="md"
                              onlineStatus={person.onlineStatus}
                              showPresence
                            />
                            <div className="min-w-0">
                              <div className="font-semibold text-sm truncate hover:text-blue-600 dark:hover:text-blue-400">
                                {person.fullName}
                              </div>
                              <div className="text-xs font-mono text-slate-500 truncate">
                                @{person.username}
                                {person.discoverablePhone ? ` · ${person.discoverablePhone}` : ''}
                              </div>
                            </div>
                          </button>
                          <div className="flex items-center gap-1 shrink-0">
                            {!isSaved ? (
                              <button
                                type="button"
                                onClick={() => void handleAddContact(person)}
                                aria-label="Add contact"
                                className="px-2 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium hover:bg-slate-50 dark:hover:bg-slate-800 flex items-center gap-1"
                              >
                                <UserPlus className="w-3.5 h-3.5" />
                                <span>Add</span>
                              </button>
                            ) : (
                              <button
                                type="button"
                                onClick={() => void handleRemoveContact(person.uid)}
                                className="px-2 py-1.5 rounded-lg text-xs text-slate-400 hover:text-rose-600"
                              >
                                Remove
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => void handleStartCall(person, 'audio')}
                              aria-label="Audio call contact"
                              title="Audio Call"
                              className="w-8 h-8 rounded-xl border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:text-blue-600 hover:bg-slate-50 dark:hover:bg-slate-800 flex items-center justify-center"
                            >
                              <Phone className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              disabled={dataMode === 'text_only'}
                              onClick={() => void handleStartCall(person, 'video')}
                              aria-label="Video call contact"
                              className="w-8 h-8 rounded-xl border border-slate-200 dark:border-slate-700 text-blue-600 hover:bg-blue-50 dark:hover:bg-blue-950/40 flex items-center justify-center disabled:opacity-40"
                            >
                              <Video className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => void openOrCreateChat(person)}
                              aria-label="Message contact"
                              className="w-8 h-8 rounded-xl bg-blue-600 text-white hover:bg-blue-700 flex items-center justify-center"
                            >
                              <MessageSquare className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>
                      );
                    })
                  )
                ) : (
                  <>
                    {/* 1. Top Section: Registered Voxa Accounts from Mobile Contacts */}
                    {registeredPhoneEntries.length > 0 && (
                      <div>
                        <div className="px-5 py-2 bg-emerald-50/70 dark:bg-emerald-950/20 text-[11px] font-semibold uppercase tracking-wider text-emerald-700 dark:text-emerald-400 flex items-center justify-between">
                          <span>On Voxa ({registeredPhoneEntries.length})</span>
                          <span>Registered Numbers</span>
                        </div>
                        <div className="divide-y divide-slate-100 dark:divide-slate-800/60">
                          {registeredPhoneEntries.map(({ phoneContact, voxaUser }) => {
                            const isSaved = contactSet.has(voxaUser.uid);
                            return (
                              <div
                                key={`reg_${voxaUser.uid}`}
                                className="px-5 py-3.5 flex items-center justify-between gap-3 hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors"
                              >
                                <button
                                  type="button"
                                  onClick={() => void openOrCreateChat(voxaUser)}
                                  className="flex items-center gap-3 min-w-0 flex-1 text-left"
                                >
                                  <Avatar
                                    name={voxaUser.fullName}
                                    src={voxaUser.profilePicture}
                                    size="md"
                                    onlineStatus={voxaUser.onlineStatus}
                                    showPresence
                                  />
                                  <div className="min-w-0">
                                    <div className="font-semibold text-sm truncate hover:text-blue-600 dark:hover:text-blue-400">
                                      {voxaUser.fullName}
                                    </div>
                                    <div className="text-[11px] text-slate-500 truncate">
                                      {phoneContact.name !== voxaUser.fullName ? `${phoneContact.name} · ` : ''}
                                      <span className="font-mono">{phoneContact.phone}</span>
                                    </div>
                                  </div>
                                </button>
                                <div className="flex items-center gap-1 shrink-0">
                                  {!isSaved && (
                                    <button
                                      type="button"
                                      onClick={() => void handleAddContact(voxaUser)}
                                      className="px-2 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium hover:bg-slate-50 dark:hover:bg-slate-800"
                                    >
                                      Add
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    onClick={() => void handleStartCall(voxaUser, 'audio')}
                                    aria-label="Audio call"
                                    className="w-8 h-8 rounded-xl border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:text-blue-600 flex items-center justify-center"
                                  >
                                    <Phone className="w-3.5 h-3.5" />
                                  </button>
                                  <button
                                    type="button"
                                    disabled={dataMode === 'text_only'}
                                    onClick={() => void handleStartCall(voxaUser, 'video')}
                                    aria-label="Video call"
                                    className="w-8 h-8 rounded-xl border border-slate-200 dark:border-slate-700 text-blue-600 flex items-center justify-center disabled:opacity-40"
                                  >
                                    <Video className="w-3.5 h-3.5" />
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => void openOrCreateChat(voxaUser)}
                                    aria-label="Message"
                                    className="w-8 h-8 rounded-xl bg-blue-600 text-white hover:bg-blue-700 flex items-center justify-center"
                                  >
                                    <MessageSquare className="w-3.5 h-3.5" />
                                  </button>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    {/* 2. Saved Voxa Contacts */}
                    {knownContactsList.filter(
                      (p) => !registeredPhoneEntries.some((r) => r.voxaUser.uid === p.uid)
                    ).length > 0 && (
                      <div>
                        <div className="px-5 py-2 bg-slate-50 dark:bg-slate-900/80 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                          Saved Contacts
                        </div>
                        <div className="divide-y divide-slate-100 dark:divide-slate-800/60">
                          {knownContactsList
                            .filter(
                              (p) => !registeredPhoneEntries.some((r) => r.voxaUser.uid === p.uid)
                            )
                            .map((person) => (
                              <div
                                key={person.uid}
                                className="px-5 py-3.5 flex items-center justify-between gap-3 hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors"
                              >
                                <button
                                  type="button"
                                  onClick={() => void openOrCreateChat(person)}
                                  className="flex items-center gap-3 min-w-0 flex-1 text-left"
                                >
                                  <Avatar
                                    name={person.fullName}
                                    src={person.profilePicture}
                                    size="md"
                                    onlineStatus={person.onlineStatus}
                                    showPresence
                                  />
                                  <div className="min-w-0">
                                    <div className="font-semibold text-sm truncate hover:text-blue-600 dark:hover:text-blue-400">
                                      {person.fullName}
                                    </div>
                                    <div className="text-xs font-mono text-slate-500 truncate">
                                      @{person.username}
                                      {person.discoverablePhone ? ` · ${person.discoverablePhone}` : ''}
                                    </div>
                                  </div>
                                </button>
                                <div className="flex items-center gap-1 shrink-0">
                                  <button
                                    type="button"
                                    onClick={() => void handleRemoveContact(person.uid)}
                                    className="px-2 py-1.5 rounded-lg text-xs text-slate-400 hover:text-rose-600"
                                  >
                                    Remove
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => void handleStartCall(person, 'audio')}
                                    aria-label="Audio call contact"
                                    className="w-8 h-8 rounded-xl border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:text-blue-600 flex items-center justify-center"
                                  >
                                    <Phone className="w-3.5 h-3.5" />
                                  </button>
                                  <button
                                    type="button"
                                    disabled={dataMode === 'text_only'}
                                    onClick={() => void handleStartCall(person, 'video')}
                                    aria-label="Video call contact"
                                    className="w-8 h-8 rounded-xl border border-slate-200 dark:border-slate-700 text-blue-600 flex items-center justify-center disabled:opacity-40"
                                  >
                                    <Video className="w-3.5 h-3.5" />
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => void openOrCreateChat(person)}
                                    aria-label="Message contact"
                                    className="w-8 h-8 rounded-xl bg-blue-600 text-white hover:bg-blue-700 flex items-center justify-center"
                                  >
                                    <MessageSquare className="w-3.5 h-3.5" />
                                  </button>
                                </div>
                              </div>
                            ))}
                        </div>
                      </div>
                    )}

                    {/* 3. Unregistered Mobile Contacts -> Invite via Message/SMS */}
                    {unregisteredPhoneEntries.length > 0 && (
                      <div>
                        <div className="px-5 py-2 bg-slate-50 dark:bg-slate-900/80 text-[11px] font-semibold uppercase tracking-wider text-slate-500 flex items-center justify-between">
                          <span>Invite to Voxa ({unregisteredPhoneEntries.length})</span>
                          <button
                            type="button"
                            onClick={handleClearSyncedContacts}
                            className="text-[11px] text-rose-500 hover:underline normal-case font-medium"
                          >
                            Clear synced
                          </button>
                        </div>
                        <div className="divide-y divide-slate-100 dark:divide-slate-800/60">
                          {unregisteredPhoneEntries.map((item) => (
                            <div
                              key={item.id}
                              className="px-5 py-3 flex items-center justify-between gap-3"
                            >
                              <div className="flex items-center gap-3 min-w-0">
                                <Avatar name={item.name} size="md" />
                                <div className="min-w-0">
                                  <div className="font-medium text-sm truncate">{item.name}</div>
                                  <div className="text-xs font-mono text-slate-500 truncate">
                                    {item.phone} · Not on Voxa
                                  </div>
                                </div>
                              </div>
                              <a
                                href={buildInviteSmsUrl(
                                  item.name,
                                  item.phone,
                                  window.location.origin
                                )}
                                className="px-3 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold inline-flex items-center gap-1.5 shrink-0 transition-colors"
                              >
                                <Send className="w-3.5 h-3.5" />
                                <span>Invite</span>
                              </a>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {registeredPhoneEntries.length === 0 &&
                      knownContactsList.length === 0 &&
                      unregisteredPhoneEntries.length === 0 && (
                        <div className="p-8 text-center text-xs text-slate-500 space-y-2">
                          <p>
                            Tap <strong>Access Mobile Contacts</strong> above to view your phone numbers, see who already uses Voxa at the top, and invite others by message.
                          </p>
                        </div>
                      )}
                  </>
                )}
              </div>
            </div>
          )}

          {/* Tab 4: SETTINGS (Mobile & Left Rail) */}
          {activeTab === 'settings' && (
            <div className="flex-1 overflow-y-auto p-5 space-y-6">
              {/* Profile Card */}
              <div className="flex items-center gap-4">
                <div className="relative">
                  <Avatar
                    name={userProfile?.fullName || 'User'}
                    src={userProfile?.profilePicture}
                    size="lg"
                    onlineStatus={resolveActiveStatus(
                      userProfile?.onlineStatus,
                      userProfile?.lastSeen,
                      presenceNow,
                      userProfile?.showOnlineStatus !== false
                    )}
                    showPresence={userProfile?.showOnlineStatus !== false}
                  />
                  <input
                    ref={profilePicInputRef}
                    type="file"
                    accept="image/*"
                    onChange={handleProfilePictureChange}
                    className="hidden"
                  />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="font-display font-bold text-base truncate">
                    {userProfile?.fullName}
                  </div>
                  <div className="text-xs font-mono text-slate-500 truncate">
                    @{userProfile?.username}
                    {userProfile?.birthYear ? ` · Born ${userProfile.birthYear}` : ''}
                  </div>
                  <button
                    type="button"
                    disabled={savingAvatar}
                    onClick={() => profilePicInputRef.current?.click()}
                    className="text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline mt-1 disabled:opacity-50"
                  >
                    {savingAvatar ? 'Saving profile photo...' : 'Change profile picture'}
                  </button>
                </div>
              </div>

              {settingsMsg && (
                <div className="rounded-xl bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-900 p-3 text-xs text-blue-700 dark:text-blue-300">
                  {settingsMsg}
                </div>
              )}

              {/* Edit Profile Form */}
              <form onSubmit={handleSaveProfile} className="space-y-3 pt-2 border-t border-slate-200 dark:border-slate-800">
                <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                  Profile
                </h2>
                <div>
                  <label className="block text-xs text-slate-500 mb-1">Display Name</label>
                  <input
                    type="text"
                    maxLength={VALIDATION_LIMITS.NAME_MAX}
                    value={editFullName}
                    onChange={(e) => setEditFullName(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-sm"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-500 mb-1">Username</label>
                  <input
                    type="text"
                    maxLength={VALIDATION_LIMITS.USERNAME_MAX}
                    value={editUsername}
                    onChange={(e) => setEditUsername(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-sm font-mono"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-500 mb-1">
                    Mobile Number (optional, lets friends find you)
                  </label>
                  <input
                    type="tel"
                    maxLength={32}
                    placeholder="e.g. +8801712345678 or 01712345678"
                    value={editPhoneNumber}
                    onChange={(e) => setEditPhoneNumber(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-sm font-mono"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-500 mb-1">About</label>
                  <input
                    type="text"
                    maxLength={VALIDATION_LIMITS.ABOUT_MAX}
                    value={editAbout}
                    onChange={(e) => setEditAbout(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-sm"
                  />
                </div>
                <div className="text-[11px] text-slate-400 font-mono">
                  UID: {firebaseUser.uid}
                </div>
                <button
                  type="submit"
                  className="w-full py-2 rounded-xl bg-blue-600 text-white text-xs font-medium hover:bg-blue-700"
                >
                  Save Profile
                </button>
              </form>

              {/* Privacy, Notifications, Data & Theme */}
              <div className="space-y-3 pt-4 border-t border-slate-200 dark:border-slate-800 text-sm">
                <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                  Privacy, Notifications &amp; Appearance
                </h2>

                <label className="flex items-center justify-between py-1 cursor-pointer">
                  <span>Dark Mode</span>
                  <input
                    type="checkbox"
                    checked={darkMode}
                    onChange={(e) => setDarkMode(e.target.checked)}
                  />
                </label>
                <label className="flex items-center justify-between py-1 cursor-pointer">
                  <span>Show Online Status</span>
                  <input
                    type="checkbox"
                    checked={userProfile?.showOnlineStatus !== false}
                    onChange={(e) => void handleTogglePreference('showOnlineStatus', e.target.checked)}
                  />
                </label>
                <label className="flex items-center justify-between py-1 cursor-pointer">
                  <span>Read Receipts</span>
                  <input
                    type="checkbox"
                    checked={userProfile?.readReceipts !== false}
                    onChange={(e) => void handleTogglePreference('readReceipts', e.target.checked)}
                  />
                </label>
                <label className="flex items-center justify-between py-1 cursor-pointer">
                  <span>Discoverable by Email</span>
                  <input
                    type="checkbox"
                    checked={Boolean(userProfile?.showEmail)}
                    onChange={(e) => void handleTogglePreference('showEmail', e.target.checked)}
                  />
                </label>
                <label className="flex items-center justify-between py-1 cursor-pointer">
                  <span>Discoverable by Phone</span>
                  <input
                    type="checkbox"
                    checked={Boolean(userProfile?.showPhone)}
                    onChange={(e) => void handleTogglePreference('showPhone', e.target.checked)}
                  />
                </label>
                <label className="flex items-center justify-between py-1 cursor-pointer">
                  <div>
                    <span className="block">Background Call Push Alerts</span>
                    <span className="text-[11px] text-slate-500 dark:text-slate-400">
                      {window.ClaroAndroid
                        ? 'Native Android call ring active'
                        : pushState === 'active'
                          ? 'Active · rings even when browser is closed'
                          : browserNotifPerm === 'denied'
                            ? 'Blocked in browser site settings'
                            : 'Tap to enable background call ring'}
                    </span>
                  </div>
                  <input
                    type="checkbox"
                    checked={
                      userProfile?.notificationsEnabled !== false &&
                      (Boolean(window.ClaroAndroid) || browserNotifPerm === 'granted')
                    }
                    onChange={(e) =>
                      void handleTogglePreference('notificationsEnabled', e.target.checked)
                    }
                  />
                </label>
                {/* Mobile Data & Zero-MB Mode Selector */}
                <div className="pt-3 border-t border-slate-100 dark:border-slate-800 space-y-2">
                  <div className="flex items-center gap-2 font-medium text-xs text-slate-700 dark:text-slate-200">
                    <Wifi className="w-4 h-4 text-blue-600" />
                    <span>Mobile Data &amp; Zero-MB Mode</span>
                  </div>
                  <div className="space-y-1.5">
                    {(
                      [
                        {
                          id: 'standard',
                          title: 'Standard HD',
                          desc: 'Full quality photos, videos & HD video calls.',
                        },
                        {
                          id: 'saver',
                          title: 'Mobile Data Saver (3G/4G)',
                          desc: 'Compresses photos & saves mobile MB during media/calls.',
                        },
                        {
                          id: 'text_only',
                          title: 'Text-Only Mode (Zero-MB / Offline Sync)',
                          desc: 'Pauses video calls & media downloads; text messages queue and sync.',
                        },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => void handleSelectDataMode(opt.id)}
                        className={`w-full text-left p-2.5 rounded-xl border transition-colors ${
                          dataMode === opt.id
                            ? 'border-blue-600 bg-blue-50/70 dark:bg-blue-950/30'
                            : 'border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800/40'
                        }`}
                      >
                        <div className="text-xs font-semibold text-slate-900 dark:text-white">
                          {opt.title}
                        </div>
                        <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                          {opt.desc}
                        </div>
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {/* Password Change (Email accounts) */}
              {firebaseUser.providerData.some((p) => p.providerId === 'password') && (
                <form
                  onSubmit={handleChangePassword}
                  className="space-y-2 pt-4 border-t border-slate-200 dark:border-slate-800"
                >
                  <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                    Security
                  </h2>
                  <input
                    type="password"
                    minLength={6}
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                    placeholder="New password (min 6 chars)"
                    className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-sm"
                  />
                  <button
                    type="submit"
                    className="w-full py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-medium hover:bg-slate-50 dark:hover:bg-slate-800"
                  >
                    Change Password
                  </button>
                </form>
              )}

              {/* Blocked Users List */}
              {blockedUsers.length > 0 && (
                <div className="space-y-2 pt-4 border-t border-slate-200 dark:border-slate-800">
                  <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                    Blocked Users
                  </h2>
                  {blockedUsers.map((b) => {
                    const p = directoryByUid.get(b.blockedUserId);
                    return (
                      <div key={b.blockedUserId} className="flex items-center justify-between text-xs py-1">
                        <span>{p?.fullName || b.blockedUserId}</span>
                        <button
                          type="button"
                          onClick={() => void handleToggleBlock(b.blockedUserId, true)}
                          className="text-blue-600 hover:underline"
                        >
                          Unblock
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Android Native Source & Admin Console */}
              <div className="space-y-2.5 pt-4 border-t border-slate-200 dark:border-slate-800">
                <PWAInstallButton />

                <button
                  type="button"
                  onClick={() => setShowAndroidModal(true)}
                  className="w-full py-2.5 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-medium flex items-center justify-center gap-2 transition-colors"
                >
                  <Smartphone className="w-4 h-4" />
                  <span>Play Store .AAB &amp; .APK Download Center</span>
                </button>

                {isStaffUser && (
                  <button
                    type="button"
                    onClick={() => setShowAdmin(true)}
                    className="w-full py-2.5 px-4 rounded-xl bg-slate-900 dark:bg-blue-600 text-white text-xs font-medium flex items-center justify-center gap-2 hover:opacity-90"
                  >
                    {userRole === 'primary_admin' ? (
                      <Crown className="w-4 h-4 text-amber-400" />
                    ) : (
                      <ShieldCheck className="w-4 h-4" />
                    )}
                    <span>
                      {userRole === 'moderator' ? 'Open Moderator Console' : 'Open Admin Console'}
                    </span>
                  </button>
                )}

                <button
                  type="button"
                  disabled={loggingOut}
                  onClick={() => void handleLogout()}
                  className="w-full py-2.5 px-4 rounded-xl border border-rose-200 dark:border-rose-900/60 text-rose-600 dark:text-rose-400 text-xs font-medium flex items-center justify-center gap-2 hover:bg-rose-50 dark:hover:bg-rose-950/30 disabled:opacity-60"
                >
                  <LogOut className="w-4 h-4" />
                  <span>{loggingOut ? 'Signing out...' : 'Sign Out'}</span>
                </button>

                {!deleteConfirm ? (
                  <button
                    type="button"
                    onClick={() => setDeleteConfirm(true)}
                    className="w-full py-2 text-xs text-rose-600 hover:underline flex items-center justify-center gap-1.5"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>Delete Account</span>
                  </button>
                ) : (
                  <div className="rounded-xl border border-rose-200 dark:border-rose-900 p-3 space-y-2 text-xs">
                    <p className="text-rose-600 dark:text-rose-400">
                      Permanently delete your Voxa account and profile?
                    </p>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        onClick={() => setDeleteConfirm(false)}
                        className="flex-1 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        onClick={handleDeleteAccount}
                        className="flex-1 py-1.5 rounded-lg bg-rose-600 text-white font-medium"
                      >
                        Confirm Delete
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}
        </section>

        {/* Right Active Conversation / Detail Workspace */}
        <main
          className={`${
            selectedChat && activeTab === 'chats' ? 'flex' : 'hidden lg:flex'
          } flex-1 flex-col min-w-0 min-h-0 bg-slate-50 dark:bg-[#0B1120]`}
        >
          {selectedChat && activeTab === 'chats' ? (
            <ChatWindow
              chat={selectedChat}
              currentUid={firebaseUser.uid}
              currentUserProfile={{
                fullName: userProfile?.fullName || 'Me',
                readReceipts: userProfile?.readReceipts !== false,
                lowDataMode: dataMode !== 'standard',
              }}
              dataMode={dataMode}
              myPrivateKey={myPrivateKey}
              peer={selectedPeer}
              isBlocked={Boolean(selectedPeer && blockedSet.has(selectedPeer.uid))}
              allContacts={knownContactsList}
              screenProtectionEnabled={screenProtectionEnabled}
              onOverlayOpenChange={setChatOverlayOpen}
              onBackMobile={() => {
                setChatOverlayOpen(false);
                setSelectedChatId(null);
              }}
              onStartCall={handleStartCall}
              onToggleBlock={handleToggleBlock}
              onSubmitReport={handleSubmitReport}
              sendWsTyping={sendWsTyping}
              wsPeerTyping={wsTypingMap[selectedChat.chatId]}
            />
          ) : (
            <div className="flex-1 flex flex-col items-center justify-center p-10 text-center">
              <div className="w-72 aspect-[4/3] rounded-2xl overflow-hidden border border-slate-200 dark:border-slate-800 mb-6 shadow-xs">
                <img
                  src="/src/assets/images/empty_chat_calm_1795754653156.jpg"
                  alt="Private encrypted messaging workspace"
                  referrerPolicy="no-referrer"
                  className="w-full h-full object-cover"
                />
              </div>
              <h2 className="font-display text-2xl font-bold text-slate-900 dark:text-white mb-2">
                Select a private conversation
              </h2>
              <p className="text-sm text-slate-600 dark:text-slate-400 max-w-md mb-6">
                Send encrypted messages, share photos, videos &amp; voice notes, or launch a 1-to-1 HD audio or video call.
              </p>
              <div className="flex flex-wrap items-center justify-center gap-3 mb-6">
                <button
                  type="button"
                  onClick={() => setShowNewChatModal(true)}
                  className="px-4 py-2.5 rounded-xl bg-blue-600 text-white text-xs font-medium hover:bg-blue-700 flex items-center gap-2"
                >
                  <Plus className="w-4 h-4" />
                  <span>Start Private Chat</span>
                </button>
                <button
                  type="button"
                  onClick={() => setShowAndroidModal(true)}
                  className="px-4 py-2.5 rounded-xl bg-emerald-600 text-white text-xs font-medium hover:bg-emerald-700 flex items-center gap-2"
                >
                  <Smartphone className="w-4 h-4" />
                  <span>Play Store .AAB / .APK</span>
                </button>
                {isStaffUser && (
                  <button
                    type="button"
                    onClick={() => setShowAdmin(true)}
                    className="px-4 py-2.5 rounded-xl bg-slate-900 dark:bg-slate-800 text-white text-xs font-medium hover:opacity-90 flex items-center gap-2"
                  >
                    <ShieldCheck className="w-4 h-4" />
                    <span>{userRole === 'moderator' ? 'Open Moderator Console' : 'Open Admin Console'}</span>
                  </button>
                )}
                <PWAInstallButton compact />
              </div>
              <div className="flex items-center gap-4 text-xs text-slate-500 dark:text-slate-400">
                <span className="inline-flex items-center gap-1.5">
                  <Lock className="w-3.5 h-3.5 text-blue-600" />
                  <span>ECDH P-256 + AES-GCM</span>
                </span>
                <span aria-hidden="true">·</span>
                <span className="inline-flex items-center gap-1.5">
                  <Shield className="w-3.5 h-3.5 text-blue-600" />
                  <span>Zero social feeds</span>
                </span>
              </div>
              {myPublicJwk && (
                <p className="mt-4 text-[11px] font-mono text-slate-400">
                  Device key fingerprint: {myPublicJwk.slice(12, 36)}...
                </p>
              )}
            </div>
          )}
        </main>
      </div>

      <OfflineIndicator />

      {/* Mobile Fixed Bottom Navigation (Strictly 4 Sections: Chats, Calls, Contacts, Settings) */}
      {!(selectedChat && activeTab === 'chats') && (
        <nav
          aria-label="Mobile Navigation"
          className="lg:hidden fixed bottom-0 left-0 right-0 z-30 h-16 bg-white/95 dark:bg-slate-900/95 backdrop-blur-md border-t border-slate-200 dark:border-slate-800 grid grid-cols-4 items-center"
        >
          {(
            [
              { id: 'chats', label: 'Chats', icon: MessageSquare },
              { id: 'calls', label: 'Calls', icon: Phone },
              { id: 'contacts', label: 'Contacts', icon: Users },
              { id: 'settings', label: 'Settings', icon: SettingsIcon },
            ] as const
          ).map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setSelectedChatId(null);
                  setActiveTab(item.id);
                }}
                className={`h-full flex flex-col items-center justify-center gap-1 text-[11px] font-medium ${
                  active ? 'text-blue-600 dark:text-blue-400' : 'text-slate-500 dark:text-slate-400'
                }`}
              >
                <Icon className="w-5 h-5" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>
      )}

      {/* New Chat Contact Picker Modal (Private Search + Added Contacts Only) */}
      {showNewChatModal && (
        <div className="fixed inset-0 z-40 bg-slate-950/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl w-full max-w-md p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="font-display font-semibold text-base">Start Private Chat</h3>
              <button type="button" onClick={() => setShowNewChatModal(false)}>
                <X className="w-5 h-5 text-slate-400" />
              </button>
            </div>
            <div className="relative">
              <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-3" />
              <input
                type="text"
                value={newChatSearch}
                onChange={(e) => setNewChatSearch(e.target.value)}
                placeholder="Search @username, email, or phone..."
                className="w-full pl-10 pr-4 py-2.5 rounded-xl bg-slate-100 dark:bg-slate-800/80 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
            </div>
            <div className="space-y-2 max-h-80 overflow-y-auto">
              {newChatSearching && (newChatSearch.trim() ? newChatResults : knownContactsList).length === 0 ? (
                <p className="text-xs text-slate-500 py-6 text-center">Searching...</p>
              ) : (
                <>
                  {(newChatSearch.trim() ? newChatResults : knownContactsList).map((u) => {
                    const isSaved = contactSet.has(u.uid);
                    return (
                      <div
                        key={u.uid}
                        className="w-full flex items-center justify-between gap-2 p-2.5 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800"
                      >
                        <button
                          type="button"
                          onClick={() => void openOrCreateChat(u)}
                          className="flex items-center gap-3 min-w-0 flex-1 text-left"
                        >
                          <Avatar
                            name={u.fullName}
                            src={u.profilePicture}
                            size="sm"
                            onlineStatus={u.onlineStatus}
                            showPresence
                          />
                          <div className="min-w-0">
                            <div className="text-sm font-medium truncate">{u.fullName}</div>
                            <div className="text-xs font-mono text-slate-500 truncate">
                              @{u.username}
                            </div>
                          </div>
                        </button>
                        <div className="flex items-center gap-1 shrink-0">
                          {!isSaved && (
                            <button
                              type="button"
                              onClick={() => void handleAddContact(u)}
                              aria-label="Add contact"
                              className="px-2 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium hover:bg-white dark:hover:bg-slate-900"
                            >
                              Add
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => void handleStartCall(u, 'audio')}
                            aria-label="Audio call"
                            title="Audio Call"
                            className="w-8 h-8 rounded-xl border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:text-blue-600 hover:bg-white dark:hover:bg-slate-900 flex items-center justify-center"
                          >
                            <Phone className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={dataMode === 'text_only'}
                            onClick={() => void handleStartCall(u, 'video')}
                            aria-label="Video call"
                            title={
                              dataMode === 'text_only'
                                ? 'Video calls paused in Text-Only Mode'
                                : 'Video Call'
                            }
                            className="w-8 h-8 rounded-xl border border-slate-200 dark:border-slate-700 text-blue-600 hover:bg-blue-50 dark:hover:bg-blue-950/40 flex items-center justify-center disabled:opacity-40"
                          >
                            <Video className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => void openOrCreateChat(u)}
                            aria-label="Message"
                            title="Message"
                            className="w-8 h-8 rounded-xl bg-blue-600 text-white hover:bg-blue-700 flex items-center justify-center"
                          >
                            <MessageSquare className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                  {newChatSearchError &&
                    (newChatSearch.trim() ? newChatResults : knownContactsList).length === 0 && (
                      <p className="text-xs text-rose-600 dark:text-rose-400 py-4 text-center">
                        {newChatSearchError}
                      </p>
                    )}
                  {!newChatSearchError &&
                    !newChatSearching &&
                    (newChatSearch.trim() ? newChatResults : knownContactsList).length === 0 && (
                      <p className="text-xs text-slate-500 py-6 text-center">
                        {newChatSearch.trim()
                          ? newChatSelfMatched
                            ? 'This matches your own account. Search another user by @username, Gmail, or mobile number.'
                            : 'No matching user found. Enter @username, Gmail, or mobile number.'
                          : 'No saved contacts yet. Search above by @username, email, or phone number to start a private chat.'}
                      </p>
                    )}
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Mobile Contacts Import Modal (.VCF / Quick Add Numbers) */}
      {showPhoneImportModal && (
        <div className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl w-full max-w-md p-5 space-y-4 shadow-xl">
            <div className="flex items-center justify-between">
              <h3 className="font-display font-semibold text-base">Sync Phone Contacts</h3>
              <button type="button" onClick={() => setShowPhoneImportModal(false)}>
                <X className="w-5 h-5 text-slate-400" />
              </button>
            </div>
            <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
              Import your phone contacts file (<span className="font-mono">.vcf</span> exported from Android/iOS Contacts) or enter names &amp; mobile numbers below. Numbers registered on Voxa will appear at the top.
            </p>
            <div>
              <input
                ref={vcfInputRef}
                type="file"
                accept=".vcf,text/vcard,text/x-vcard"
                onChange={handleImportVcfFile}
                className="hidden"
              />
              <button
                type="button"
                onClick={() => vcfInputRef.current?.click()}
                className="w-full py-2.5 px-4 rounded-xl border border-blue-200 dark:border-blue-800 bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300 text-xs font-semibold flex items-center justify-center gap-2 hover:bg-blue-100 dark:hover:bg-blue-900/50"
              >
                <Upload className="w-4 h-4" />
                <span>Select Contacts File (.vcf)</span>
              </button>
            </div>
            <form onSubmit={handleImportManualContacts} className="space-y-3 pt-2 border-t border-slate-200 dark:border-slate-800">
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-300">
                Or paste / enter contacts (one per line)
              </label>
              <textarea
                rows={4}
                value={manualContactsInput}
                onChange={(e) => setManualContactsInput(e.target.value)}
                placeholder={'Rahim +8801712345678\nKarim 01812345678'}
                className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-xs font-mono"
              />
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowPhoneImportModal(false)}
                  className="px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-medium"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={syncingPhoneContacts}
                  className="px-4 py-2 rounded-xl bg-blue-600 text-white text-xs font-semibold hover:bg-blue-700 disabled:opacity-50"
                >
                  {syncingPhoneContacts ? 'Syncing...' : 'Sync Numbers'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Active WebRTC HD Call Overlay */}
      {activeCall && (
        <CallOverlay
          activeCall={activeCall}
          currentUid={firebaseUser.uid}
          peer={
            directoryByUid.get(
              activeCall.callerId === firebaseUser.uid ? activeCall.receiverId : activeCall.callerId
            ) || null
          }
          autoAccept={autoAcceptCallId === activeCall.callId}
          screenProtectionEnabled={screenProtectionEnabled}
          onClose={() => {
            window.ClaroAndroid?.dismissIncomingCallNotification?.(activeCall.callId);
            setActiveCall(null);
            setAutoAcceptCallId(null);
          }}
          sendWsSignal={sendWsSignal}
        />
      )}

      {/* Android Native Source Explorer */}
      {showAndroidModal && <AndroidSourceModal onClose={() => setShowAndroidModal(false)} />}
    </div>
  );
}
