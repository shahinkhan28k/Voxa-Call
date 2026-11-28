import React, { useEffect, useRef, useState } from 'react';
import { EyeOff, ShieldAlert } from 'lucide-react';

interface ScreenPrivacyGuardProps {
  enabled: boolean;
  userLabel?: string;
}

export const ScreenPrivacyGuard: React.FC<ScreenPrivacyGuardProps> = ({
  enabled,
  userLabel = 'PRIVATE',
}) => {
  const [isBlurred, setIsBlurred] = useState(false);
  const [captureAlert, setCaptureAlert] = useState<string | null>(null);
  const alertTimerRef = useRef<number | null>(null);

  const origGetDisplayMediaRef = useRef<
    ((constraints?: DisplayMediaStreamOptions) => Promise<MediaStream>) | null
  >(null);
  const origGetUserMediaRef = useRef<
    ((constraints?: MediaStreamConstraints) => Promise<MediaStream>) | null
  >(null);

  const triggerBlackoutAlert = (reason: string, durationMs = 2800) => {
    setCaptureAlert(reason);
    if (alertTimerRef.current) {
      window.clearTimeout(alertTimerRef.current);
    }
    alertTimerRef.current = window.setTimeout(() => {
      setCaptureAlert(null);
    }, durationMs);
  };

  // Sync native Android FLAG_SECURE and DOM CSS body lock
  useEffect(() => {
    window.ClaroAndroid?.setScreenProtectionEnabled?.(enabled);
    document.body.classList.toggle('voxa-screen-protected', enabled);

    if (enabled && document.pictureInPictureElement) {
      void document.exitPictureInPicture().catch(() => {});
    }

    return () => {
      document.body.classList.remove('voxa-screen-protected');
      window.ClaroAndroid?.setScreenProtectionEnabled?.(false);
    };
  }, [enabled]);

  // Block navigator.mediaDevices.getDisplayMedia & screen-capture getUserMedia
  useEffect(() => {
    const md = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
    if (!md) return;

    if (!enabled) {
      if (origGetDisplayMediaRef.current) {
        try {
          Object.defineProperty(md, 'getDisplayMedia', {
            configurable: true,
            writable: true,
            value: origGetDisplayMediaRef.current,
          });
        } catch {
          md.getDisplayMedia = origGetDisplayMediaRef.current;
        }
        origGetDisplayMediaRef.current = null;
      }
      if (origGetUserMediaRef.current) {
        try {
          Object.defineProperty(md, 'getUserMedia', {
            configurable: true,
            writable: true,
            value: origGetUserMediaRef.current,
          });
        } catch {
          md.getUserMedia = origGetUserMediaRef.current;
        }
        origGetUserMediaRef.current = null;
      }
      return;
    }

    if (typeof md.getDisplayMedia === 'function' && !origGetDisplayMediaRef.current) {
      origGetDisplayMediaRef.current = md.getDisplayMedia.bind(md);
    }
    if (typeof md.getUserMedia === 'function' && !origGetUserMediaRef.current) {
      origGetUserMediaRef.current = md.getUserMedia.bind(md);
    }

    const blockedDisplayMedia = async (): Promise<MediaStream> => {
      triggerBlackoutAlert('Screen sharing is blocked by Voxa administrator policy.');
      throw new DOMException(
        'Screen sharing and display capture are disabled by administrator security policy.',
        'NotAllowedError'
      );
    };

    const guardedUserMedia = async (
      constraints?: MediaStreamConstraints
    ): Promise<MediaStream> => {
      const videoCfg = constraints?.video;
      if (videoCfg && typeof videoCfg === 'object') {
        const raw = JSON.stringify(videoCfg).toLowerCase();
        if (
          raw.includes('chromemediasource') &&
          (raw.includes('screen') ||
            raw.includes('desktop') ||
            raw.includes('window') ||
            raw.includes('tab'))
        ) {
          triggerBlackoutAlert('Screen capture streams are blocked by Voxa.');
          throw new DOMException(
            'Screen capture is disabled by administrator security policy.',
            'NotAllowedError'
          );
        }
        if (raw.includes('displaysurface')) {
          triggerBlackoutAlert('Display capture is blocked by Voxa.');
          throw new DOMException(
            'Display capture is disabled by administrator security policy.',
            'NotAllowedError'
          );
        }
      }
      if (!origGetUserMediaRef.current) {
        throw new DOMException('Media devices unavailable.', 'NotSupportedError');
      }
      return origGetUserMediaRef.current(constraints);
    };

    try {
      Object.defineProperty(md, 'getDisplayMedia', {
        configurable: true,
        writable: true,
        value: blockedDisplayMedia,
      });
    } catch {
      md.getDisplayMedia = blockedDisplayMedia;
    }

    try {
      Object.defineProperty(md, 'getUserMedia', {
        configurable: true,
        writable: true,
        value: guardedUserMedia,
      });
    } catch {
      md.getUserMedia = guardedUserMedia;
    }

    return () => {
      if (origGetDisplayMediaRef.current) {
        try {
          Object.defineProperty(md, 'getDisplayMedia', {
            configurable: true,
            writable: true,
            value: origGetDisplayMediaRef.current,
          });
        } catch {
          md.getDisplayMedia = origGetDisplayMediaRef.current;
        }
        origGetDisplayMediaRef.current = null;
      }
      if (origGetUserMediaRef.current) {
        try {
          Object.defineProperty(md, 'getUserMedia', {
            configurable: true,
            writable: true,
            value: origGetUserMediaRef.current,
          });
        } catch {
          md.getUserMedia = origGetUserMediaRef.current;
        }
        origGetUserMediaRef.current = null;
      }
    };
  }, [enabled]);

  // Global keyboard, print, copy, contextmenu & focus/visibility curtains
  useEffect(() => {
    if (!enabled) {
      setIsBlurred(false);
      setCaptureAlert(null);
      return;
    }

    const isEditableTarget = (target: EventTarget | null): boolean => {
      if (!(target instanceof HTMLElement)) return false;
      const tag = target.tagName;
      return tag === 'INPUT' || tag === 'TEXTAREA' || target.isContentEditable;
    };

    const handleKey = (e: KeyboardEvent) => {
      const keyLower = (e.key || '').toLowerCase();
      const isPrintScreen =
        e.key === 'PrintScreen' || e.keyCode === 44 || e.code === 'PrintScreen';
      const isMacScreenshot =
        e.metaKey && e.shiftKey && ['3', '4', '5', '6', 's'].includes(keyLower);
      const isWinSnipOrRecord =
        (e.metaKey && e.shiftKey && keyLower === 's') ||
        (e.metaKey && e.altKey && keyLower === 'r') ||
        (e.metaKey && keyLower === 'g');
      const isPrintOrSave =
        (e.ctrlKey || e.metaKey) && ['p', 's'].includes(keyLower);

      if (isPrintScreen || isMacScreenshot || isWinSnipOrRecord || isPrintOrSave) {
        e.preventDefault();
        e.stopPropagation();
        if (isPrintScreen && navigator.clipboard?.writeText) {
          void navigator.clipboard.writeText('').catch(() => {});
        }
        triggerBlackoutAlert(
          isPrintOrSave
            ? 'Printing and saving pages are disabled by Voxa Screen Protection.'
            : 'Screenshots & screen recording are blocked by Voxa Screen Protection.'
        );
      }
    };

    const handleContextMenu = (e: MouseEvent) => {
      if (!isEditableTarget(e.target)) {
        e.preventDefault();
      }
    };

    const handleDragStart = (e: DragEvent) => {
      e.preventDefault();
    };

    const handleCopyOrCut = (e: ClipboardEvent) => {
      if (!isEditableTarget(e.target)) {
        e.preventDefault();
        triggerBlackoutAlert('Copying protected content is disabled by Voxa.', 1800);
      }
    };

    const handleBeforePrint = (e: Event) => {
      e.preventDefault?.();
      triggerBlackoutAlert('Printing and PDF capture are blocked by Voxa.', 3000);
    };

    const handleBlur = () => {
      setIsBlurred(true);
    };

    const handleFocus = () => {
      if (!document.hidden) {
        setIsBlurred(false);
      }
    };

    const handleVisibility = () => {
      if (document.hidden) {
        setIsBlurred(true);
      } else if (document.hasFocus()) {
        setIsBlurred(false);
      }
    };

    window.addEventListener('keydown', handleKey, true);
    window.addEventListener('keyup', handleKey, true);
    window.addEventListener('contextmenu', handleContextMenu, true);
    window.addEventListener('dragstart', handleDragStart, true);
    window.addEventListener('copy', handleCopyOrCut, true);
    window.addEventListener('cut', handleCopyOrCut, true);
    window.addEventListener('beforeprint', handleBeforePrint, true);
    window.addEventListener('blur', handleBlur);
    window.addEventListener('focus', handleFocus);
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      window.removeEventListener('keydown', handleKey, true);
      window.removeEventListener('keyup', handleKey, true);
      window.removeEventListener('contextmenu', handleContextMenu, true);
      window.removeEventListener('dragstart', handleDragStart, true);
      window.removeEventListener('copy', handleCopyOrCut, true);
      window.removeEventListener('cut', handleCopyOrCut, true);
      window.removeEventListener('beforeprint', handleBeforePrint, true);
      window.removeEventListener('blur', handleBlur);
      window.removeEventListener('focus', handleFocus);
      document.removeEventListener('visibilitychange', handleVisibility);
      if (alertTimerRef.current) {
        window.clearTimeout(alertTimerRef.current);
      }
    };
  }, [enabled]);

  if (!enabled) return null;

  const cleanWatermark = `${userLabel.replace(/[^a-zA-Z0-9_@. -]/g, '').slice(0, 24) || 'PRIVATE'}`;

  return (
    <>
      {/* Subtle forensic anti-photo watermark */}
      <div
        aria-hidden="true"
        className="fixed inset-0 z-[95] pointer-events-none select-none overflow-hidden opacity-[0.045] dark:opacity-[0.06]"
      >
        <div className="w-[160%] h-[160%] -ml-[30%] -mt-[30%] -rotate-24 grid grid-cols-3 gap-16 place-items-center">
          {Array.from({ length: 12 }).map((_, idx) => (
            <span
              key={idx}
              className="font-mono text-xs font-bold tracking-widest uppercase text-slate-900 dark:text-white whitespace-nowrap"
            >
              VOXA PRIVATE · {cleanWatermark} · NO CAPTURE
            </span>
          ))}
        </div>
      </div>

      {/* Blackout curtain when screenshot/capture attempt or window blur/switch happens */}
      {(isBlurred || captureAlert) && (
        <div
          onClick={() => {
            if (!captureAlert && !document.hidden) {
              setIsBlurred(false);
            }
          }}
          className="fixed inset-0 z-[220] bg-[#040812] text-white flex flex-col items-center justify-center p-6 text-center select-none"
        >
          <div className="w-16 h-16 rounded-2xl bg-rose-500/20 border border-rose-400/40 flex items-center justify-center mb-4">
            {captureAlert ? (
              <ShieldAlert className="w-8 h-8 text-rose-400" />
            ) : (
              <EyeOff className="w-8 h-8 text-blue-400" />
            )}
          </div>
          <h2 className="font-display text-xl font-bold tracking-tight">
            {captureAlert ? 'Capture & Screen Share Blocked' : 'Voxa Privacy Shield Active'}
          </h2>
          <p className="text-sm text-slate-300 mt-2 max-w-md leading-relaxed">
            {captureAlert ||
              'Screen content, chats, and active calls are hidden while the window is inactive or a capture overlay is open.'}
          </p>
          {!captureAlert && (
            <button
              type="button"
              onClick={() => setIsBlurred(false)}
              className="mt-5 px-5 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-xs font-semibold text-white transition-colors"
            >
              Return to Voxa
            </button>
          )}
        </div>
      )}
    </>
  );
};
