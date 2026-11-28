export type CameraEnhancePreset = 's26_ultra' | 'night_bright' | 'vivid_hdr' | 'natural';

export interface EnhancedVideoController {
  stream: MediaStream;
  videoTrack: MediaStreamTrack | null;
  setPreset: (preset: CameraEnhancePreset) => void;
  swapSourceStream: (newSourceStream: MediaStream) => Promise<void>;
  setEnabled: (enabled: boolean) => void;
  stop: () => void;
}

const PRESET_CONFIG: Record<
  CameraEnhancePreset,
  {
    baseBrightness: number;
    maxLowLightBoost: number;
    contrast: number;
    saturate: number;
    hdrScreenOpacity: number;
    warmTintOpacity: number;
  }
> = {
  s26_ultra: {
    baseBrightness: 1.12,
    maxLowLightBoost: 0.24,
    contrast: 1.13,
    saturate: 1.18,
    hdrScreenOpacity: 0.08,
    warmTintOpacity: 0.03,
  },
  night_bright: {
    baseBrightness: 1.24,
    maxLowLightBoost: 0.34,
    contrast: 1.16,
    saturate: 1.14,
    hdrScreenOpacity: 0.14,
    warmTintOpacity: 0.02,
  },
  vivid_hdr: {
    baseBrightness: 1.1,
    maxLowLightBoost: 0.18,
    contrast: 1.18,
    saturate: 1.28,
    hdrScreenOpacity: 0.1,
    warmTintOpacity: 0.04,
  },
  natural: {
    baseBrightness: 1.0,
    maxLowLightBoost: 0.0,
    contrast: 1.0,
    saturate: 1.0,
    hdrScreenOpacity: 0,
    warmTintOpacity: 0,
  },
};

export async function applyCameraHardwareTuning(track?: MediaStreamTrack): Promise<void> {
  if (!track || track.kind !== 'video' || !track.applyConstraints) return;
  try {
    await track.applyConstraints({
      advanced: [
        {
          exposureMode: 'continuous',
          whiteBalanceMode: 'continuous',
          focusMode: 'continuous',
        } as MediaTrackConstraintSet,
      ],
    });
  } catch {
    // Hardware capabilities vary across cameras; ignore unsupported constraints
  }
}

export async function createEnhancedVideoPipeline(
  initialSourceStream: MediaStream,
  initialPreset: CameraEnhancePreset = 's26_ultra'
): Promise<EnhancedVideoController> {
  let sourceStream = initialSourceStream;
  let currentPreset = initialPreset;
  let enabled = true;
  let stopped = false;
  let rafId = 0;

  const rawVideoTrack = sourceStream.getVideoTracks()[0] || null;
  await applyCameraHardwareTuning(rawVideoTrack || undefined);

  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
  const captureSupported = typeof canvas.captureStream === 'function' && Boolean(ctx);

  if (!captureSupported || !rawVideoTrack) {
    return {
      stream: sourceStream,
      videoTrack: rawVideoTrack,
      setPreset: (preset) => {
        currentPreset = preset;
      },
      swapSourceStream: async (nextStream) => {
        sourceStream = nextStream;
      },
      setEnabled: (next) => {
        enabled = next;
        sourceStream.getVideoTracks().forEach((t) => {
          t.enabled = next;
        });
      },
      stop: () => {
        sourceStream.getTracks().forEach((t) => t.stop());
      },
    };
  }

  const probeCanvas = document.createElement('canvas');
  probeCanvas.width = 24;
  probeCanvas.height = 14;
  const probeCtx = probeCanvas.getContext('2d', { willReadFrequently: true });

  const sourceVideo = document.createElement('video');
  sourceVideo.muted = true;
  sourceVideo.playsInline = true;
  sourceVideo.autoplay = true;
  sourceVideo.srcObject = sourceStream;

  const syncDimensions = () => {
    const vw = sourceVideo.videoWidth || rawVideoTrack.getSettings().width || 1280;
    const vh = sourceVideo.videoHeight || rawVideoTrack.getSettings().height || 720;
    // Cap canvas processing up to 1280px long edge for smooth 30fps mobile WebRTC encoding
    const maxEdge = 1280;
    const scale = Math.min(1, maxEdge / Math.max(vw, vh));
    const targetW = Math.max(2, Math.round((vw * scale) / 2) * 2);
    const targetH = Math.max(2, Math.round((vh * scale) / 2) * 2);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
  };

  await sourceVideo.play().catch(() => {});
  syncDimensions();

  let adaptiveLift = 0;
  let smoothedBoost = 0;
  let lastProbeMs = 0;

  const renderFrame = (now: number) => {
    if (stopped) return;
    syncDimensions();
    const w = canvas.width;
    const h = canvas.height;

    if (!enabled) {
      ctx!.filter = 'none';
      ctx!.fillStyle = '#090F1E';
      ctx!.fillRect(0, 0, w, h);
    } else if (sourceVideo.readyState >= 2) {
      const cfg = PRESET_CONFIG[currentPreset];

      // Sample average scene luminance every ~450ms for Galaxy S26 Ultra adaptive brightening
      if (probeCtx && cfg.maxLowLightBoost > 0 && now - lastProbeMs > 450) {
        lastProbeMs = now;
        try {
          probeCtx.drawImage(sourceVideo, 0, 0, probeCanvas.width, probeCanvas.height);
          const pixels = probeCtx.getImageData(0, 0, probeCanvas.width, probeCanvas.height).data;
          let sum = 0;
          for (let i = 0; i < pixels.length; i += 4) {
            sum += pixels[i] * 0.299 + pixels[i + 1] * 0.587 + pixels[i + 2] * 0.114;
          }
          const avgLuma = sum / (pixels.length / 4);
          if (avgLuma < 118) {
            const darknessRatio = Math.min(1, (118 - avgLuma) / 88);
            adaptiveLift = darknessRatio * cfg.maxLowLightBoost;
          } else if (avgLuma > 168) {
            // Protect highlights in bright daylight
            adaptiveLift = -0.05;
          } else {
            adaptiveLift = 0;
          }
        } catch {
          adaptiveLift = 0;
        }
      } else if (cfg.maxLowLightBoost === 0) {
        adaptiveLift = 0;
      }

      smoothedBoost = smoothedBoost * 0.85 + adaptiveLift * 0.15;
      const effectiveBrightness = Math.max(0.96, cfg.baseBrightness + smoothedBoost);

      ctx!.save();
      ctx!.filter =
        currentPreset === 'natural'
          ? 'none'
          : `brightness(${effectiveBrightness.toFixed(3)}) contrast(${cfg.contrast}) saturate(${cfg.saturate})`;
      ctx!.drawImage(sourceVideo, 0, 0, w, h);

      // Subtle Galaxy HDR screen highlight polish & warm natural skin balance
      if (cfg.hdrScreenOpacity > 0) {
        ctx!.filter = 'none';
        ctx!.globalCompositeOperation = 'screen';
        ctx!.globalAlpha = cfg.hdrScreenOpacity;
        ctx!.drawImage(sourceVideo, 0, 0, w, h);
      }

      if (cfg.warmTintOpacity > 0) {
        ctx!.globalCompositeOperation = 'soft-light';
        ctx!.globalAlpha = cfg.warmTintOpacity;
        ctx!.fillStyle = '#FFE4C4';
        ctx!.fillRect(0, 0, w, h);
      }
      ctx!.restore();
    }

    rafId = window.requestAnimationFrame(renderFrame);
  };

  rafId = window.requestAnimationFrame(renderFrame);

  const enhancedStream = canvas.captureStream(30);
  sourceStream.getAudioTracks().forEach((audioTrack) => {
    enhancedStream.addTrack(audioTrack);
  });
  const enhancedVideoTrack = enhancedStream.getVideoTracks()[0] || rawVideoTrack;

  return {
    stream: enhancedStream,
    videoTrack: enhancedVideoTrack,
    setPreset: (preset) => {
      currentPreset = preset;
    },
    swapSourceStream: async (nextSourceStream) => {
      const nextTrack = nextSourceStream.getVideoTracks()[0];
      await applyCameraHardwareTuning(nextTrack);
      sourceStream.getVideoTracks().forEach((t) => {
        if (t !== nextTrack) t.stop();
      });
      const existingAudio = sourceStream.getAudioTracks();
      sourceStream = new MediaStream([
        ...existingAudio,
        ...(nextTrack ? [nextTrack] : []),
      ]);
      sourceVideo.srcObject = sourceStream;
      await sourceVideo.play().catch(() => {});
      syncDimensions();
    },
    setEnabled: (next) => {
      enabled = next;
      sourceStream.getVideoTracks().forEach((t) => {
        t.enabled = next;
      });
      if (enhancedVideoTrack) {
        enhancedVideoTrack.enabled = next;
      }
    },
    stop: () => {
      stopped = true;
      if (rafId) window.cancelAnimationFrame(rafId);
      sourceVideo.srcObject = null;
      sourceStream.getTracks().forEach((t) => t.stop());
      enhancedStream.getTracks().forEach((t) => t.stop());
    },
  };
}
