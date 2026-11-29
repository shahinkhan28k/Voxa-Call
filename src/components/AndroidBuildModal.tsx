import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Download,
  Package,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  X,
} from 'lucide-react';
import { auth } from '../firebase';
import { resolveApiUrl } from '../lib/backend';

interface ArtifactInfo {
  filename: string;
  sizeBytes: number;
  sha256: string;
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
  apk?: ArtifactInfo;
  aab?: ArtifactInfo;
}

interface AndroidStatusResponse {
  apkReady: boolean;
  aabReady: boolean;
  building: boolean;
  canRebuildOnServer: boolean;
  buildInfo: AndroidBuildInfo | null;
}

interface AndroidBuildModalProps {
  onClose: () => void;
}

function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return '—';
  const mb = bytes / (1024 * 1024);
  if (mb >= 1) return `${mb.toFixed(2)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

export const AndroidBuildModal: React.FC<AndroidBuildModalProps> = ({ onClose }) => {
  const [status, setStatus] = useState<AndroidStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [downloadingType, setDownloadingType] = useState<'apk' | 'aab' | null>(null);
  const [rebuilding, setRebuilding] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  const loadStatus = useCallback(async (isActive: () => boolean) => {
    if (isActive()) {
      setLoading(true);
      setErrorMsg(null);
    }
    try {
      const token = await auth.currentUser?.getIdToken();
      if (!token) {
        if (isActive()) setErrorMsg('অ্যাপ ডাউনলোড করতে আগে সাইন ইন করুন।');
        return;
      }

      const res = await fetch(resolveApiUrl(`/api/android/status?t=${Date.now()}`), {
        cache: 'no-store',
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) {
        if (isActive()) setErrorMsg(`অ্যান্ড্রয়েড বিল্ড স্ট্যাটাস লোড করা যায়নি (${res.status})।`);
        return;
      }
      const data = (await res.json()) as AndroidStatusResponse;
      if (isActive()) {
        setStatus(data);
      }
    } catch {
      if (isActive()) setErrorMsg('সার্ভারের সাথে সংযোগ করা যায়নি। আবার চেষ্টা করুন।');
    } finally {
      if (isActive()) setLoading(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    void loadStatus(() => active);
    return () => {
      active = false;
    };
  }, [loadStatus]);

  const handleDownload = async (type: 'apk' | 'aab') => {
    setErrorMsg(null);
    setSuccessMsg(null);
    setDownloadingType(type);
    try {
      const token = await auth.currentUser?.getIdToken();
      if (!token) {
        setErrorMsg('দয়া করে আগে সাইন ইন করুন।');
        return;
      }
      const cacheTag = status?.buildInfo?.versionCode || Date.now();
      const endpoint =
        type === 'apk'
          ? `/api/download-android/apk?v=${cacheTag}&t=${Date.now()}`
          : `/api/download-android/aab?v=${cacheTag}&t=${Date.now()}`;
      const res = await fetch(resolveApiUrl(endpoint), {
        cache: 'no-store',
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) {
        setErrorMsg(
          type === 'apk'
            ? `APK ফাইল ডাউনলোড করা যায়নি (${res.status})।`
            : `Play Store AAB ফাইল ডাউনলোড করা যায়নি (${res.status})।`
        );
        return;
      }

      const fallbackName =
        type === 'apk'
          ? status?.buildInfo?.apk?.filename || 'voxa-release.apk'
          : status?.buildInfo?.aab?.filename || 'voxa-playstore.aab';

      const disp = res.headers.get('Content-Disposition') || '';
      const nameMatch = disp.match(/filename="?([^"]+)"?/i);
      const filename = nameMatch?.[1] || fallbackName;

      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setSuccessMsg(`${filename} সফলভাবে ডাউনলোড শুরু হয়েছে।`);
    } catch {
      setErrorMsg('ডাউনলোডের সময় নেটওয়ার্ক সমস্যা হয়েছে। আবার চেষ্টা করুন।');
    } finally {
      setDownloadingType(null);
    }
  };

  const handleRebuild = async () => {
    setErrorMsg(null);
    setSuccessMsg(null);
    setRebuilding(true);
    try {
      const token = await auth.currentUser?.getIdToken();
      if (!token) {
        setErrorMsg('দয়া করে আগে সাইন ইন করুন।');
        return;
      }
      const res = await fetch(resolveApiUrl('/api/android/rebuild'), {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        setErrorMsg(body.error || `নতুন বিল্ড তৈরি করা যায়নি (${res.status})।`);
        return;
      }
      await loadStatus(() => true);
      setSuccessMsg('নতুন .APK এবং Play Store .AAB বিল্ড সফলভাবে আপডেট হয়েছে।');
    } catch {
      setErrorMsg('রিবিল্ড করার সময় সার্ভার এরর হয়েছে।');
    } finally {
      setRebuilding(false);
    }
  };

  const info = status?.buildInfo;

  return (
    <div className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl w-full max-w-2xl overflow-hidden shadow-xl">
        {/* Header */}
        <div className="flex items-center justify-between gap-3 px-6 py-4 border-b border-slate-200 dark:border-slate-800">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-emerald-600/10 text-emerald-600 dark:text-emerald-400 flex items-center justify-center">
              <Smartphone className="w-5 h-5" />
            </div>
            <div>
              <h3 className="font-display font-semibold text-base text-slate-900 dark:text-white">
                Voxa Android App Download (.APK &amp; .AAB)
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                {info?.packageName || 'com.claro.app'} · v{info?.versionName || '1.5.0'} (Build{' '}
                {info?.versionCode || 25}) · {info?.androidRange || 'Android 7.0 – Android 15+'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="w-10 h-10 rounded-xl flex items-center justify-center text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Body */}
        <div className="p-6 space-y-4">
          {errorMsg && (
            <div className="rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 px-3.5 py-2.5 text-xs text-rose-700 dark:text-rose-300 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{errorMsg}</span>
              </div>
              <button
                type="button"
                onClick={() => void loadStatus(() => true)}
                className="shrink-0 font-semibold underline hover:no-underline"
              >
                Retry
              </button>
            </div>
          )}

          {successMsg && (
            <div className="rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 px-3.5 py-2.5 text-xs text-emerald-700 dark:text-emerald-300 flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              <span>{successMsg}</span>
            </div>
          )}

          <div className="rounded-xl border border-emerald-200 dark:border-emerald-900/60 bg-emerald-50/70 dark:bg-emerald-950/30 p-3.5 text-xs text-emerald-900 dark:text-emerald-200 leading-relaxed flex items-start gap-2.5">
            <ShieldCheck className="w-4 h-4 shrink-0 mt-0.5 text-emerald-600 dark:text-emerald-400" />
            <div>
              <p className="font-semibold">
                অটোমেটিক ওয়েবসাইট সিঙ্ক + Google Play Store রেডি (Android 7 থেকে Android 15+)
              </p>
              <p className="mt-1 opacity-90">
                এই অ্যাপটি সরাসরি আপনার লাইভ ওয়েবসাইটের সাথে যুক্ত—তাই ওয়েবসাইট আপডেট করলেই ইনস্টল করা অ্যাপে নতুন আপডেট অটোমেটিক চলে আসবে। এছাড়া ওয়েবসাইট বিল্ড হলে এখানকার <code className="font-mono">.APK</code> ও <code className="font-mono">.AAB</code> ফাইলও স্বয়ংক্রিয়ভাবে আপডেট হয়।
              </p>
            </div>
          </div>

          {loading ? (
            <div className="py-8 text-center text-xs text-slate-500">
              অ্যান্ড্রয়েড অ্যাপ বিল্ড তথ্য লোড হচ্ছে...
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              {/* Direct APK Card */}
              <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-950/50 p-4 flex flex-col justify-between gap-4">
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 font-semibold text-sm text-slate-900 dark:text-white">
                      <Smartphone className="w-4 h-4 text-emerald-600" />
                      Android .APK (v{info?.versionName || '1.5.0'})
                    </span>
                    <span className="text-[11px] font-mono text-slate-500">
                      {formatBytes(info?.apk?.sizeBytes)}
                    </span>
                  </div>
                  <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
                    যেকোনো Android 7.0 – 15+ ফোনে সরাসরি ইনস্টল করার জন্য সাইনড রিলিজ APK ({info?.apk?.filename || `voxa-v${info?.versionName || '1.5.0'}-android.apk`})।
                  </p>
                </div>
                <button
                  type="button"
                  disabled={!status?.apkReady || downloadingType !== null || rebuilding}
                  onClick={() => void handleDownload('apk')}
                  className="w-full py-2.5 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold flex items-center justify-center gap-2 transition-colors disabled:opacity-50"
                >
                  <Download className="w-4 h-4" />
                  <span>
                    {downloadingType === 'apk'
                      ? 'Downloading .APK...'
                      : status?.apkReady
                      ? `Download .APK (v${info?.versionName || '1.5.0'})`
                      : 'APK Building...'}
                  </span>
                </button>
              </div>

              {/* Google Play Store AAB Card */}
              <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-950/50 p-4 flex flex-col justify-between gap-4">
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 font-semibold text-sm text-slate-900 dark:text-white">
                      <Package className="w-4 h-4 text-blue-600" />
                      Play Store .AAB (v{info?.versionName || '1.5.0'})
                    </span>
                    <span className="text-[11px] font-mono text-slate-500">
                      {formatBytes(info?.aab?.sizeBytes)}
                    </span>
                  </div>
                  <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
                    Google Play Console-এ সরাসরি আপলোড করার জন্য সাইনড App Bundle ({info?.aab?.filename || `voxa-v${info?.versionName || '1.5.0'}-playstore.aab`})।
                  </p>
                </div>
                <button
                  type="button"
                  disabled={!status?.aabReady || downloadingType !== null || rebuilding}
                  onClick={() => void handleDownload('aab')}
                  className="w-full py-2.5 px-4 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold flex items-center justify-center gap-2 transition-colors disabled:opacity-50"
                >
                  <Download className="w-4 h-4" />
                  <span>
                    {downloadingType === 'aab'
                      ? 'Downloading .AAB...'
                      : status?.aabReady
                      ? `Download .AAB (v${info?.versionName || '1.5.0'})`
                      : 'AAB Building...'}
                  </span>
                </button>
              </div>
            </div>
          )}

          {/* Build metadata footer */}
          <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-200 dark:border-slate-800 text-[11px] text-slate-500 dark:text-slate-400">
            <div className="space-y-0.5">
              <div>
                <span>minSdk 24 (Android 7.0) · targetSdk 35 (Android 15+)</span>
                {info?.builtAt && (
                  <span> · Updated {new Date(info.builtAt).toLocaleString()}</span>
                )}
              </div>
              {info?.signingCertSha256 && (
                <div className="font-mono text-[10px] truncate max-w-md">
                  SHA-256: {info.signingCertSha256}
                </div>
              )}
            </div>

            {status?.canRebuildOnServer && (
              <button
                type="button"
                disabled={rebuilding || status.building}
                onClick={() => void handleRebuild()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 font-medium disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${rebuilding ? 'animate-spin' : ''}`} />
                <span>{rebuilding ? 'Rebuilding...' : 'Rebuild APK & AAB'}</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
