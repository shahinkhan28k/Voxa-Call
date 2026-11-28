import React, { useRef, useState } from 'react';
import {
  createUserWithEmailAndPassword,
  reload,
  sendEmailVerification,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signOut,
  updateProfile,
} from 'firebase/auth';
import {
  AtSign,
  Calendar,
  Camera,
  CheckCircle2,
  Eye,
  EyeOff,
  Lock,
  Mail,
  MessageSquare,
  Phone,
  ShieldCheck,
  Trash2,
  User,
  Users,
  Video,
} from 'lucide-react';
import { auth } from '../firebase';
import {
  COUNTRY_CODES,
  compressAvatarFile,
  isInternalPhoneAuthEmail,
  looksLikePhoneInput,
  resolveAuthIdentifier,
} from '../lib/authHelpers';
import { VALIDATION_LIMITS } from '../types';

interface AndroidBridgeResult {
  email?: string;
  accessToken?: string;
  cancelled?: boolean;
  error?: string;
}

declare global {
  interface Window {
    ClaroAndroid?: {
      pickGoogleAccount?: () => void;
      closePopups?: () => void;
      uploadFile?: (
        uploadId: string,
        targetUrl: string,
        bearerToken: string,
        fileName: string,
        mimeType: string,
        base64Data: string
      ) => void;
      setSignedIn?: (signedIn: boolean) => void;
      setAuthSession?: (uid: string, refreshToken: string) => void;
      showIncomingCallNotification?: (
        callId: string,
        callerName: string,
        callType: 'audio' | 'video'
      ) => void;
      dismissIncomingCallNotification?: (callId: string) => void;
      setScreenProtectionEnabled?: (enabled: boolean) => void;
    };
    __onClaroAndroidAccountResult?: (result: AndroidBridgeResult) => void;
    __onClaroAndroidUploadResult?: (uploadId: string, status: number, body: string) => void;
    __onClaroAndroidCallAction?: (callId: string, action: 'answer' | 'decline') => void;
    __onClaroAndroidVisibilityChange?: (inForeground: boolean) => void;
  }
}

export interface PendingProfileMeta {
  fullName?: string;
  username?: string;
  birthYear?: number;
  profilePicture?: string;
  phoneNumber?: string;
}

interface AuthViewProps {
  onPendingProfileMeta: (meta: PendingProfileMeta) => void;
  onVerifiedRefresh?: () => void;
}

type AuthPanelMode = 'signin' | 'signup' | 'reset';

const CURRENT_YEAR = new Date().getFullYear();

function persistPendingMeta(meta: PendingProfileMeta) {
  try {
    localStorage.setItem('voxa_pending_meta', JSON.stringify(meta));
  } catch {
    // Ignore storage quota errors
  }
}

function mapFirebaseAuthError(err: unknown): { error?: string; providerHelp?: string } {
  const code = (err as { code?: string })?.code || '';
  if (code === 'auth/operation-not-allowed') {
    return {
      providerHelp:
        'Firebase Console -> Authentication -> Sign-in method এ গিয়ে Email/Password চালু করুন, তারপর লগইন বা অ্যাকাউন্ট তৈরি করুন।',
    };
  }
  if (code === 'auth/email-already-in-use') {
    return {
      error: 'এই জিমেইল অথবা মোবাইল নাম্বার দিয়ে আগেই একটি অ্যাকাউন্ট তৈরি করা আছে। অনুগ্রহ করে লগইন করুন।',
    };
  }
  if (
    code === 'auth/invalid-credential' ||
    code === 'auth/wrong-password' ||
    code === 'auth/user-not-found'
  ) {
    return {
      error: 'আপনার জিমেইল/মোবাইল নাম্বার অথবা পাসওয়ার্ড সঠিক নয়। আবার যাচাই করুন।',
    };
  }
  if (code === 'auth/weak-password') {
    return {
      error: 'পাসওয়ার্ড কমপক্ষে ৬ অক্ষরের হতে হবে।',
    };
  }
  if (code === 'auth/too-many-requests') {
    return {
      error: 'অনেকবার চেষ্টা করা হয়েছে। কিছুক্ষণ পর আবার চেষ্টা করুন।',
    };
  }
  if (code === 'auth/network-request-failed') {
    return {
      error: 'ইন্টারনেট সংযোগ পাওয়া যাচ্ছে না। আপনার ওয়াই-ফাই বা মোবাইল ডাটা পরীক্ষা করুন।',
    };
  }
  return {
    error: err instanceof Error ? err.message : 'অ্যাকাউন্ট যাচাই করতে সমস্যা হয়েছে।',
  };
}

export const AuthView: React.FC<AuthViewProps> = ({
  onPendingProfileMeta,
  onVerifiedRefresh,
}) => {
  const [panelMode, setPanelMode] = useState<AuthPanelMode>('signin');

  const [fullName, setFullName] = useState('');
  const [birthYear, setBirthYear] = useState('');
  const [username, setUsername] = useState('');
  const [identifier, setIdentifier] = useState('');
  const [countryCode, setCountryCode] = useState('+880');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [avatarDataUrl, setAvatarDataUrl] = useState('');

  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);

  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);
  const [providerHelp, setProviderHelp] = useState<string | null>(null);
  const [needsEmailVerify, setNeedsEmailVerify] = useState(() =>
    Boolean(
      auth.currentUser &&
        !auth.currentUser.emailVerified &&
        !auth.currentUser.phoneNumber &&
        !isInternalPhoneAuthEmail(auth.currentUser.email)
    )
  );

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const showCountrySelector = looksLikePhoneInput(identifier);

  const switchMode = (next: AuthPanelMode) => {
    setPanelMode(next);
    setErrorMsg(null);
    setInfoMsg(null);
    setProviderHelp(null);
  };

  const handleAvatarSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setErrorMsg(null);
    try {
      const compressed = await compressAvatarFile(file);
      setAvatarDataUrl(compressed);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'প্রোফাইল ছবি আপলোড করা যায়নি।');
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setInfoMsg(null);
    setProviderHelp(null);

    const resolved = resolveAuthIdentifier(identifier, countryCode);
    if (resolved.ok === false) {
      setErrorMsg(resolved.error);
      return;
    }

    if (panelMode === 'reset') {
      if (resolved.value.kind !== 'email') {
        setErrorMsg('পাসওয়ার্ড রিসেট করার জন্য আপনার নিবন্ধিত জিমেইল ঠিকানা লিখুন।');
        return;
      }
      setLoading(true);
      try {
        await sendPasswordResetEmail(auth, resolved.value.authEmail);
        setInfoMsg('আপনার জিমেইলে পাসওয়ার্ড রিসেট করার লিংক পাঠানো হয়েছে।');
      } catch (err) {
        const mapped = mapFirebaseAuthError(err);
        if (mapped.providerHelp) setProviderHelp(mapped.providerHelp);
        else setErrorMsg(mapped.error || 'রিসেট লিংক পাঠানো যায়নি।');
      } finally {
        setLoading(false);
      }
      return;
    }

    if (panelMode === 'signup') {
      const cleanName = fullName.trim();
      if (cleanName.length < 1 || cleanName.length > VALIDATION_LIMITS.NAME_MAX) {
        setErrorMsg('অনুগ্রহ করে আপনার পুরো নাম লিখুন।');
        return;
      }

      const parsedYear = Number.parseInt(birthYear.trim(), 10);
      if (!Number.isInteger(parsedYear) || parsedYear < 1920 || parsedYear > CURRENT_YEAR - 8) {
        setErrorMsg(`সঠিক জন্ম সাল লিখুন (১৯২০ থেকে ${CURRENT_YEAR - 8} এর মধ্যে)।`);
        return;
      }

      const cleanUsername = username.trim().replace(/^@/, '');
      if (
        cleanUsername.length < VALIDATION_LIMITS.USERNAME_MIN ||
        cleanUsername.length > VALIDATION_LIMITS.USERNAME_MAX ||
        !VALIDATION_LIMITS.USERNAME_REGEX.test(cleanUsername)
      ) {
        setErrorMsg(
          'সঠিক ইউজার নেম লিখুন (২ থেকে ৪০ অক্ষর, শুধু ইংরেজি অক্ষর, সংখ্যা, _ বা . ব্যবহার করুন)।'
        );
        return;
      }

      if (password.length < 6) {
        setErrorMsg('পাসওয়ার্ড কমপক্ষে ৬ অক্ষরের হতে হবে।');
        return;
      }

      if (password !== confirmPassword) {
        setErrorMsg('পাসওয়ার্ড এবং কনফার্ম পাসওয়ার্ড মেলেনি।');
        return;
      }

      setLoading(true);
      try {
        const meta: PendingProfileMeta = {
          fullName: cleanName,
          username: cleanUsername,
          birthYear: parsedYear,
          profilePicture: avatarDataUrl || undefined,
          phoneNumber: resolved.value.phoneNumber || undefined,
        };
        persistPendingMeta(meta);
        onPendingProfileMeta(meta);

        const cred = await createUserWithEmailAndPassword(auth, resolved.value.authEmail, password);
        await updateProfile(cred.user, { displayName: cleanName });

        if (avatarDataUrl) {
          try {
            localStorage.setItem(`voxa_avatar_${cred.user.uid}`, avatarDataUrl);
          } catch {
            // Ignore localStorage limits
          }
        }

        if (resolved.value.kind === 'email') {
          await sendEmailVerification(cred.user);
          setNeedsEmailVerify(true);
          setInfoMsg(
            'অ্যাকাউন্ট তৈরি হয়েছে! আপনার জিমেইলে পাঠানো ভেরিফিকেশন লিংকে ক্লিক করে নিশ্চিত করুন।'
          );
        }
      } catch (err) {
        const mapped = mapFirebaseAuthError(err);
        if (mapped.providerHelp) setProviderHelp(mapped.providerHelp);
        else setErrorMsg(mapped.error || 'অ্যাকাউন্ট তৈরি করা যায়নি।');
      } finally {
        setLoading(false);
      }
      return;
    }

    // Sign In
    if (password.length < 6) {
      setErrorMsg('সঠিক পাসওয়ার্ড লিখুন (কমপক্ষে ৬ অক্ষর)।');
      return;
    }

    setLoading(true);
    try {
      const cred = await signInWithEmailAndPassword(auth, resolved.value.authEmail, password);
      if (
        resolved.value.kind === 'email' &&
        !cred.user.emailVerified &&
        !isInternalPhoneAuthEmail(cred.user.email)
      ) {
        setNeedsEmailVerify(true);
        setInfoMsg('চালিয়ে যাওয়ার আগে অনুগ্রহ করে আপনার জিমেইল ভেরিফাই করুন।');
      }
    } catch (err) {
      const mapped = mapFirebaseAuthError(err);
      if (mapped.providerHelp) setProviderHelp(mapped.providerHelp);
      else setErrorMsg(mapped.error || 'লগইন করা যায়নি।');
    } finally {
      setLoading(false);
    }
  };

  const handleCheckVerification = async () => {
    if (!auth.currentUser) return;
    setLoading(true);
    setErrorMsg(null);
    try {
      await reload(auth.currentUser);
      await auth.currentUser.getIdToken(true);
      if (auth.currentUser.emailVerified) {
        setNeedsEmailVerify(false);
        onVerifiedRefresh?.();
      } else {
        setErrorMsg('ইমেইল এখনো ভেরিফাই হয়নি। অনুগ্রহ করে ইনবক্সের লিংকে ক্লিক করুন।');
      }
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-[100dvh] bg-slate-50 dark:bg-[#0B1120] relative overflow-y-auto px-4 py-6 sm:px-8 sm:py-10">
      <div
        aria-hidden="true"
        className="pointer-events-none fixed inset-0 bg-[radial-gradient(ellipse_at_top,rgba(21,76,202,0.08),transparent_60%)] dark:bg-[radial-gradient(ellipse_at_top,rgba(37,99,235,0.14),transparent_60%)]"
      />

      <div className="relative z-10 max-w-6xl mx-auto">
        {/* Top Compact Brand Strip */}
        <header className="flex items-center justify-between gap-4 pb-6 sm:pb-8">
          <div className="flex items-center gap-3">
            <img
              src="/src/assets/images/voxa_solid_logo_1795886097171.jpg"
              alt="Voxa logo"
              referrerPolicy="no-referrer"
              className="w-11 h-11 rounded-2xl object-cover ring-1 ring-blue-600/30 shadow-sm"
            />
            <div>
              <span className="font-display font-bold text-xl sm:text-2xl tracking-tight text-slate-900 dark:text-white block leading-none">
                Voxa
              </span>
              <span className="text-xs text-slate-500 dark:text-slate-400">
                প্রাইভেট মেসেজিং · এইচডি কল
              </span>
            </div>
          </div>

          <div className="hidden sm:flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
            <Lock className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400 shrink-0" />
            <span>এন্ড-টু-এন্ড এনক্রিপ্টেড</span>
          </div>
        </header>

        {/* Main 2-Column Layout: Form first on mobile, side-by-side on desktop */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 lg:gap-8 items-start">
          {/* Form Column (Right on Desktop, First on Mobile) */}
          <section className="lg:col-span-6 lg:order-2">
            {needsEmailVerify ? (
              <div className="rounded-3xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-sm p-6 sm:p-8 space-y-4">
                <div className="flex items-center gap-3 text-blue-600 dark:text-blue-400">
                  <CheckCircle2 className="w-6 h-6 shrink-0" />
                  <h2 className="font-display font-bold text-lg text-slate-900 dark:text-white">
                    আপনার জিমেইল ভেরিফাই করুন
                  </h2>
                </div>
                <p className="text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
                  আপনার জিমেইল ইনবক্সে (অথবা Spam ফোল্ডারে) একটি ভেরিফিকেশন লিংক পাঠানো হয়েছে। লিংকটিতে ক্লিক করার পর নিচের বাটনে চাপ দিন।
                </p>

                {errorMsg && (
                  <div className="rounded-xl border border-rose-200 dark:border-rose-900/60 bg-rose-50 dark:bg-rose-950/40 p-3 text-xs text-rose-700 dark:text-rose-300">
                    {errorMsg}
                  </div>
                )}
                {infoMsg && (
                  <div className="rounded-xl border border-blue-200 dark:border-blue-900/60 bg-blue-50 dark:bg-blue-950/40 p-3 text-xs text-blue-700 dark:text-blue-300">
                    {infoMsg}
                  </div>
                )}

                <div className="flex flex-col gap-2.5 pt-2">
                  <button
                    type="button"
                    disabled={loading}
                    onClick={handleCheckVerification}
                    className="w-full min-h-[46px] py-2.5 px-4 rounded-xl bg-blue-600 text-white text-sm font-semibold hover:bg-blue-700 transition-colors disabled:opacity-50"
                  >
                    {loading ? 'যাচাই করা হচ্ছে...' : 'ভেরিফিকেশন সম্পন্ন — প্রবেশ করুন'}
                  </button>
                  <button
                    type="button"
                    disabled={loading}
                    onClick={async () => {
                      if (auth.currentUser) {
                        await sendEmailVerification(auth.currentUser);
                        setInfoMsg('ভেরিফিকেশন ইমেইল পুনরায় পাঠানো হয়েছে।');
                      }
                    }}
                    className="w-full min-h-[44px] py-2.5 px-4 rounded-xl border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 text-sm font-medium hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors"
                  >
                    আবার ভেরিফিকেশন লিংক পাঠান
                  </button>
                  <button
                    type="button"
                    onClick={async () => {
                      await signOut(auth);
                      setNeedsEmailVerify(false);
                    }}
                    className="min-h-[40px] text-xs text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 py-1"
                  >
                    অন্য অ্যাকাউন্ট দিয়ে লগইন করুন
                  </button>
                </div>
              </div>
            ) : (
              <div className="rounded-3xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-sm p-6 sm:p-8 space-y-5">
                <div className="space-y-1">
                  <h1 className="font-display text-xl sm:text-2xl font-bold text-slate-900 dark:text-white text-balance">
                    {panelMode === 'signin'
                      ? 'Voxa-তে লগইন করুন'
                      : panelMode === 'signup'
                        ? 'নতুন Voxa অ্যাকাউন্ট তৈরি করুন'
                        : 'পাসওয়ার্ড রিসেট করুন'}
                  </h1>
                  <p className="text-xs sm:text-sm text-slate-500 dark:text-slate-400">
                    {panelMode === 'signin'
                      ? 'আপনার জিমেইল অথবা মোবাইল নাম্বার এবং পাসওয়ার্ড দিয়ে প্রবেশ করুন'
                      : panelMode === 'signup'
                        ? 'আপনার তথ্য ও প্রোফাইল ছবি দিয়ে ম্যানুয়ালি অ্যাকাউন্ট খুলুন'
                        : 'আপনার নিবন্ধিত জিমেইল ঠিকানায় রিসেট লিংক পাঠানো হবে'}
                  </p>
                </div>

                {/* Two-Tab Switcher: Sign In / Create Account */}
                {panelMode !== 'reset' && (
                  <div className="grid grid-cols-2 gap-1 p-1 bg-slate-100 dark:bg-slate-800 rounded-xl">
                    <button
                      type="button"
                      onClick={() => switchMode('signin')}
                      className={`min-h-[44px] py-2 px-3 rounded-lg text-sm font-semibold transition-colors whitespace-nowrap ${
                        panelMode === 'signin'
                          ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-xs'
                          : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                      }`}
                    >
                      লগইন
                    </button>
                    <button
                      type="button"
                      onClick={() => switchMode('signup')}
                      className={`min-h-[44px] py-2 px-3 rounded-lg text-sm font-semibold transition-colors whitespace-nowrap ${
                        panelMode === 'signup'
                          ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-xs'
                          : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                      }`}
                    >
                      নতুন অ্যাকাউন্ট তৈরি
                    </button>
                  </div>
                )}

                {errorMsg && (
                  <div className="rounded-xl border border-rose-200 dark:border-rose-900/60 bg-rose-50 dark:bg-rose-950/40 p-3 text-xs text-rose-700 dark:text-rose-300 leading-relaxed">
                    {errorMsg}
                  </div>
                )}

                {infoMsg && (
                  <div className="rounded-xl border border-blue-200 dark:border-blue-900/60 bg-blue-50 dark:bg-blue-950/40 p-3 text-xs text-blue-700 dark:text-blue-300 leading-relaxed">
                    {infoMsg}
                  </div>
                )}

                {providerHelp && (
                  <div className="rounded-xl border border-amber-200 dark:border-amber-900/60 bg-amber-50 dark:bg-amber-950/40 p-3 text-xs text-amber-800 dark:text-amber-200 leading-relaxed">
                    {providerHelp}
                  </div>
                )}

                <form onSubmit={handleSubmit} className="space-y-4">
                  {panelMode === 'signup' && (
                    <>
                      {/* Profile Picture Upload */}
                      <div className="flex items-center gap-4 pb-1">
                        <div className="relative w-18 h-18 rounded-2xl overflow-hidden bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 flex items-center justify-center shrink-0">
                          {avatarDataUrl ? (
                            <img
                              src={avatarDataUrl}
                              alt="প্রোফাইল ছবি"
                              className="w-full h-full object-cover"
                            />
                          ) : (
                            <User className="w-8 h-8 text-slate-400" />
                          )}
                        </div>
                        <div className="flex-1 min-w-0 space-y-1.5">
                          <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200">
                            প্রোফাইল পিকচার
                          </label>
                          <div className="flex flex-wrap items-center gap-2">
                            <input
                              ref={fileInputRef}
                              type="file"
                              accept="image/*"
                              onChange={handleAvatarSelected}
                              className="hidden"
                            />
                            <button
                              type="button"
                              onClick={() => fileInputRef.current?.click()}
                              className="inline-flex items-center gap-1.5 min-h-[38px] px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors"
                            >
                              <Camera className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400" />
                              <span>{avatarDataUrl ? 'ছবি পরিবর্তন' : 'ছবি নির্বাচন করুন'}</span>
                            </button>
                            {avatarDataUrl && (
                              <button
                                type="button"
                                onClick={() => setAvatarDataUrl('')}
                                className="inline-flex items-center gap-1 min-h-[38px] px-2.5 py-1.5 rounded-lg text-xs text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 transition-colors"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                                <span>মুছুন</span>
                              </button>
                            )}
                          </div>
                        </div>
                      </div>

                      {/* Full Name */}
                      <div>
                        <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1.5">
                          ব্যক্তির নাম
                        </label>
                        <div className="relative">
                          <User className="w-4 h-4 text-slate-400 absolute left-3.5 top-3.5" />
                          <input
                            type="text"
                            required
                            maxLength={VALIDATION_LIMITS.NAME_MAX}
                            value={fullName}
                            onChange={(e) => setFullName(e.target.value)}
                            placeholder="আপনার পুরো নাম লিখুন"
                            className="w-full min-h-[44px] pl-10 pr-3.5 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500"
                          />
                        </div>
                      </div>

                      {/* Birth Year & Username Grid */}
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                        <div>
                          <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1.5">
                            জন্ম সাল
                          </label>
                          <div className="relative">
                            <Calendar className="w-4 h-4 text-slate-400 absolute left-3.5 top-3.5" />
                            <input
                              type="number"
                              required
                              min={1920}
                              max={CURRENT_YEAR - 8}
                              inputMode="numeric"
                              value={birthYear}
                              onChange={(e) => setBirthYear(e.target.value.slice(0, 4))}
                              placeholder="যেমন: 1998"
                              className="w-full min-h-[44px] pl-10 pr-3.5 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 text-sm tabular-nums text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500"
                            />
                          </div>
                        </div>

                        <div>
                          <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1.5">
                            ইউজার নেম
                          </label>
                          <div className="relative">
                            <AtSign className="w-4 h-4 text-slate-400 absolute left-3.5 top-3.5" />
                            <input
                              type="text"
                              required
                              minLength={VALIDATION_LIMITS.USERNAME_MIN}
                              maxLength={VALIDATION_LIMITS.USERNAME_MAX}
                              pattern="[a-zA-Z0-9_.]+"
                              value={username}
                              onChange={(e) => setUsername(e.target.value.replace(/\s+/g, ''))}
                              placeholder="rahim.ahmed"
                              className="w-full min-h-[44px] pl-10 pr-3.5 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500"
                            />
                          </div>
                        </div>
                      </div>
                    </>
                  )}

                  {/* Gmail OR Mobile Number */}
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1.5">
                      {panelMode === 'reset'
                        ? 'নিবন্ধিত জিমেইল ঠিকানা'
                        : 'জিমেইল অথবা মোবাইল নাম্বার'}
                    </label>
                    <div className="flex gap-2">
                      {panelMode !== 'reset' && showCountrySelector && (
                        <select
                          aria-label="Country Code"
                          value={countryCode}
                          onChange={(e) => setCountryCode(e.target.value)}
                          className="w-32 shrink-0 min-h-[44px] px-2.5 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 text-xs text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500"
                        >
                          {COUNTRY_CODES.map((c) => (
                            <option key={c.code} value={c.code}>
                              {c.label}
                            </option>
                          ))}
                        </select>
                      )}
                      <div className="relative flex-1">
                        {showCountrySelector ? (
                          <Phone className="w-4 h-4 text-slate-400 absolute left-3.5 top-3.5" />
                        ) : (
                          <Mail className="w-4 h-4 text-slate-400 absolute left-3.5 top-3.5" />
                        )}
                        <input
                          type={panelMode === 'reset' ? 'email' : 'text'}
                          required
                          autoComplete={panelMode === 'signin' ? 'username' : 'email'}
                          value={identifier}
                          onChange={(e) => setIdentifier(e.target.value)}
                          placeholder={
                            panelMode === 'reset'
                              ? 'example@gmail.com'
                              : 'example@gmail.com অথবা 01712345678'
                          }
                          className="w-full min-h-[44px] pl-10 pr-3.5 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500"
                        />
                      </div>
                    </div>
                  </div>

                  {/* Password */}
                  {panelMode !== 'reset' && (
                    <div>
                      <div className="flex items-center justify-between mb-1.5">
                        <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                          পাসওয়ার্ড
                        </label>
                        {panelMode === 'signin' && (
                          <button
                            type="button"
                            onClick={() => switchMode('reset')}
                            className="text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline"
                          >
                            পাসওয়ার্ড ভুলে গেছেন?
                          </button>
                        )}
                      </div>
                      <div className="relative">
                        <Lock className="w-4 h-4 text-slate-400 absolute left-3.5 top-3.5" />
                        <input
                          type={showPassword ? 'text' : 'password'}
                          required
                          minLength={6}
                          autoComplete={panelMode === 'signup' ? 'new-password' : 'current-password'}
                          value={password}
                          onChange={(e) => setPassword(e.target.value)}
                          placeholder="কমপক্ষে ৬ অক্ষরের পাসওয়ার্ড"
                          className="w-full min-h-[44px] pl-10 pr-11 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500"
                        />
                        <button
                          type="button"
                          aria-label={showPassword ? 'পাসওয়ার্ড লুকান' : 'পাসওয়ার্ড দেখুন'}
                          onClick={() => setShowPassword((v) => !v)}
                          className="absolute right-1 top-1 min-w-[36px] min-h-[36px] flex items-center justify-center rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                        >
                          {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                        </button>
                      </div>
                    </div>
                  )}

                  {/* Confirm Password (Sign Up) */}
                  {panelMode === 'signup' && (
                    <div>
                      <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1.5">
                        কনফার্ম পাসওয়ার্ড
                      </label>
                      <div className="relative">
                        <Lock className="w-4 h-4 text-slate-400 absolute left-3.5 top-3.5" />
                        <input
                          type={showConfirmPassword ? 'text' : 'password'}
                          required
                          minLength={6}
                          autoComplete="new-password"
                          value={confirmPassword}
                          onChange={(e) => setConfirmPassword(e.target.value)}
                          placeholder="পুনরায় পাসওয়ার্ড লিখুন"
                          className="w-full min-h-[44px] pl-10 pr-11 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500"
                        />
                        <button
                          type="button"
                          aria-label={showConfirmPassword ? 'পাসওয়ার্ড লুকান' : 'পাসওয়ার্ড দেখুন'}
                          onClick={() => setShowConfirmPassword((v) => !v)}
                          className="absolute right-1 top-1 min-w-[36px] min-h-[36px] flex items-center justify-center rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                        >
                          {showConfirmPassword ? (
                            <EyeOff className="w-4 h-4" />
                          ) : (
                            <Eye className="w-4 h-4" />
                          )}
                        </button>
                      </div>
                    </div>
                  )}

                  <button
                    type="submit"
                    disabled={loading}
                    className="w-full min-h-[48px] py-3 px-4 rounded-xl bg-blue-600 text-white text-sm font-semibold hover:bg-blue-700 transition-colors disabled:opacity-50"
                  >
                    {loading
                      ? 'অনুগ্রহ করে অপেক্ষা করুন...'
                      : panelMode === 'signup'
                        ? 'অ্যাকাউন্ট তৈরি করুন'
                        : panelMode === 'reset'
                          ? 'পাসওয়ার্ড রিসেট লিংক পাঠান'
                          : 'লগইন করুন'}
                  </button>

                  {panelMode === 'reset' && (
                    <button
                      type="button"
                      onClick={() => switchMode('signin')}
                      className="w-full min-h-[40px] text-xs font-medium text-slate-500 hover:text-slate-900 dark:hover:text-slate-200"
                    >
                      লগইন পেজে ফিরে যান
                    </button>
                  )}
                </form>
              </div>
            )}
          </section>

          {/* Detailed App Overview & Usage Guide Column */}
          <section className="lg:col-span-6 lg:order-1 space-y-6">
            <div className="rounded-3xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-sm p-6 sm:p-8 space-y-6">
              <div className="space-y-2">
                <h2 className="font-display text-lg sm:text-xl font-bold text-slate-900 dark:text-white text-balance">
                  Voxa কী এবং এর কাজ কী?
                </h2>
                <p className="text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
                  Voxa একটি সম্পূর্ণ প্রাইভেট ও নিরাপদ ব্যক্তিগত যোগাযোগ মাধ্যম। এখানে আপনার পরিচিতজনদের সাথে দ্রুত এনক্রিপ্টেড মেসেজ আদান-প্রদান এবং পরিষ্কার এইচডি অডিও-ভিডিও কলে কথা বলতে পারবেন।
                </p>
              </div>

              <div className="divide-y divide-slate-100 dark:divide-slate-800">
                <div className="py-3.5 first:pt-0 flex items-start gap-3.5">
                  <div className="w-9 h-9 rounded-xl bg-blue-50 dark:bg-blue-950/60 text-blue-600 dark:text-blue-400 flex items-center justify-center shrink-0">
                    <MessageSquare className="w-4 h-4" />
                  </div>
                  <div className="space-y-0.5">
                    <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
                      ব্যক্তিগত চ্যাট ও মিডিয়া শেয়ারিং
                    </h3>
                    <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
                      ১-টু-১ প্রাইভেট চ্যাটে এন্ড-টু-এন্ড এনক্রিপ্টেড মেসেজ, ছবি, ভিডিও, ভয়েস নোট এবং যেকোনো ডকুমেন্ট নিরাপদে পাঠাতে ও ডাউনলোড করতে পারবেন।
                    </p>
                  </div>
                </div>

                <div className="py-3.5 flex items-start gap-3.5">
                  <div className="w-9 h-9 rounded-xl bg-blue-50 dark:bg-blue-950/60 text-blue-600 dark:text-blue-400 flex items-center justify-center shrink-0">
                    <Video className="w-4 h-4" />
                  </div>
                  <div className="space-y-0.5">
                    <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
                      এইচডি অডিও ও ভিডিও কলিং
                    </h3>
                    <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
                      স্বচ্ছ ও উজ্জ্বল ক্যামেরা ফিল্টারসহ এইচডি ভিডিও কল এবং অডিও কল করা যায়; ফোনে ইন্টারনেট চালু থাকলে অ্যাপ বন্ধ অবস্থায়ও ইনকামিং কল নোটিফিকেশন পাবেন।
                    </p>
                  </div>
                </div>

                <div className="py-3.5 flex items-start gap-3.5">
                  <div className="w-9 h-9 rounded-xl bg-blue-50 dark:bg-blue-950/60 text-blue-600 dark:text-blue-400 flex items-center justify-center shrink-0">
                    <Users className="w-4 h-4" />
                  </div>
                  <div className="space-y-0.5">
                    <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
                      কন্টাক্ট সিঙ্ক ও বন্ধু খোঁজা
                    </h3>
                    <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
                      ইউজার নেম, জিমেইল বা মোবাইল নাম্বার দিয়ে সহজেই পরিচিতদের খুঁজে বের করুন অথবা মোবাইলের কন্টাক্ট লিস্ট থেকে Voxa অ্যাকাউন্টগুলো শনাক্ত করুন।
                    </p>
                  </div>
                </div>

                <div className="py-3.5 last:pb-0 flex items-start gap-3.5">
                  <div className="w-9 h-9 rounded-xl bg-blue-50 dark:bg-blue-950/60 text-blue-600 dark:text-blue-400 flex items-center justify-center shrink-0">
                    <ShieldCheck className="w-4 h-4" />
                  </div>
                  <div className="space-y-0.5">
                    <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
                      সর্বোচ্চ গোপনীয়তা ও স্ক্রিন প্রটেকশন
                    </h3>
                    <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
                      গোপনীয়তা রক্ষার জন্য অ্যাডমিন প্যানেল থেকে স্ক্রিনশট ও স্ক্রিন-শেয়ার প্রতিরোধ ব্যবস্থা সক্রিয় রাখা যায়।
                    </p>
                  </div>
                </div>
              </div>

              <div className="border-t border-slate-100 dark:border-slate-800 pt-5 space-y-3">
                <h2 className="font-display text-base font-bold text-slate-900 dark:text-white">
                  কীভাবে ব্যবহার করবেন?
                </h2>
                <ol className="space-y-2.5 text-xs sm:text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
                  <li>
                    <span className="font-semibold text-slate-900 dark:text-white">০১. অ্যাকাউন্ট তৈরি: </span>
                    &ldquo;নতুন অ্যাকাউন্ট তৈরি&rdquo; ট্যাবে গিয়ে আপনার নাম, জন্ম সাল, ইউজার নেম, প্রোফাইল ছবি, জিমেইল অথবা মোবাইল নাম্বার এবং একই পাসওয়ার্ড দু&rsquo;বার লিখে নিবন্ধন করুন।
                  </li>
                  <li>
                    <span className="font-semibold text-slate-900 dark:text-white">০২. লগইন ও যাচাই: </span>
                    মোবাইল নাম্বার দিয়ে অ্যাকাউন্ট খুললে সাথে সাথেই প্রবেশ করতে পারবেন। জিমেইল দিয়ে খুললে ইনবক্সে পাঠানো ভেরিফিকেশন লিংকে ক্লিক করে লগইন সম্পন্ন করুন।
                  </li>
                  <li>
                    <span className="font-semibold text-slate-900 dark:text-white">০৩. কথা বলা ও মেসেজিং: </span>
                    প্রবেশের পর কন্টাক্ট অপশন থেকে বন্ধু যোগ করে নিরাপদে চ্যাট, ফাইল শেয়ার এবং অডিও বা ভিডিও কল শুরু করুন।
                  </li>
                </ol>
              </div>
            </div>
          </section>
        </div>

        <footer className="pt-6 text-center text-xs text-slate-500 dark:text-slate-400">
          Voxa <span aria-hidden="true">·</span> প্রাইভেট ১-টু-১ মেসেজিং ও কলিং প্ল্যাটফর্ম
        </footer>
      </div>
    </div>
  );
};
