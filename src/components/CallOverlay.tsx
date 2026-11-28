import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  collection,
  doc,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';
import {
  Mic,
  MicOff,
  Phone,
  PhoneOff,
  PictureInPicture2,
  RefreshCw,
  Shield,
  Sparkles,
  SwitchCamera,
  Video,
  VideoOff,
  Volume2,
  VolumeX,
  Wifi,
} from 'lucide-react';
import { auth, db, handleFirestoreError, OperationType } from '../firebase';
import { resolveApiUrl } from '../lib/backend';
import {
  CameraEnhancePreset,
  createEnhancedVideoPipeline,
  EnhancedVideoController,
} from '../lib/cameraEnhance';
import { sendCallPushNotification } from '../lib/pushNotifications';
import { startRingtone, stopRingtone } from '../lib/sound';
import type { CallDoc, UserDirectoryEntry } from '../types';
import { Avatar } from './Avatar';

interface CallOverlayProps {
  activeCall: CallDoc;
  currentUid: string;
  peer: UserDirectoryEntry | null;
  autoAccept?: boolean;
  screenProtectionEnabled?: boolean;
  onClose: () => void;
  sendWsSignal?: (to: string, payload: unknown) => void;
}

type QualityTier = 'auto' | 'hd' | 'saver';

// 1x1 transparent GIF prevents Android WebView from drawing its giant default black/grey play-button poster
const TRANSPARENT_POSTER =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

const DEFAULT_ICE_SERVERS: RTCIceServer[] = [
  {
    urls: [
      'stun:stun.l.google.com:19302',
      'stun:stun1.l.google.com:19302',
      'stun:stun2.l.google.com:19302',
      'stun:stun.cloudflare.com:3478',
    ],
  },
];

let cachedIceServers: RTCIceServer[] | null = null;
let iceFetchPromise: Promise<RTCIceServer[]> | null = null;

export async function preloadIceServers(): Promise<RTCIceServer[]> {
  if (cachedIceServers) return cachedIceServers;
  if (iceFetchPromise) return iceFetchPromise;

  iceFetchPromise = (async () => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 1200);
    try {
      const res = await fetch(resolveApiUrl('/api/ice-servers'), {
        signal: controller.signal,
      });
      if (res.ok) {
        const data = (await res.json()) as { iceServers?: RTCIceServer[] };
        if (data.iceServers?.length) {
          cachedIceServers = [...data.iceServers, ...DEFAULT_ICE_SERVERS];
          return cachedIceServers;
        }
      }
    } catch {
      // Fast fallback to multi-region STUN servers when backend is slow/waking
    } finally {
      window.clearTimeout(timer);
      iceFetchPromise = null;
    }
    return DEFAULT_ICE_SERVERS;
  })();

  return iceFetchPromise;
}

export const CallOverlay: React.FC<CallOverlayProps> = ({
  activeCall,
  currentUid,
  peer,
  autoAccept = false,
  screenProtectionEnabled = false,
  onClose,
  sendWsSignal,
}) => {
  const isCaller = activeCall.callerId === currentUid;
  const isVideo = activeCall.callType === 'video';

  const [callState, setCallState] = useState<CallDoc>(activeCall);
  const [micMuted, setMicMuted] = useState(false);
  const [camOff, setCamOff] = useState(false);
  const [speakerMuted, setSpeakerMuted] = useState(false);
  const [facingMode, setFacingMode] = useState<'user' | 'environment'>('user');
  const [isSwitchingCamera, setIsSwitchingCamera] = useState(false);
  const [qualityTier, setQualityTier] = useState<QualityTier>('auto');
  const [cameraPreset, setCameraPreset] = useState<CameraEnhancePreset>('s26_ultra');
  const [networkState, setNetworkState] = useState<'connecting' | 'good' | 'reconnecting'>('connecting');
  const [elapsedSec, setElapsedSec] = useState(0);
  const [mediaError, setMediaError] = useState<string | null>(null);
  const [hasRemoteVideo, setHasRemoteVideo] = useState(false);
  const [hasLocalVideo, setHasLocalVideo] = useState(false);

  const pcRef = useRef<RTCPeerConnection | null>(null);
  const pcPromiseRef = useRef<Promise<RTCPeerConnection> | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const rawStreamRef = useRef<MediaStream | null>(null);
  const enhancerRef = useRef<EnhancedVideoController | null>(null);
  const remoteStreamRef = useRef<MediaStream | null>(null);
  const localVideoRef = useRef<HTMLVideoElement | null>(null);
  const remoteVideoRef = useRef<HTMLVideoElement | null>(null);
  const remoteAudioRef = useRef<HTMLAudioElement | null>(null);
  const addedCandidatesRef = useRef<Set<string>>(new Set());
  const pendingIceRef = useRef<RTCIceCandidateInit[]>([]);
  const answeredRef = useRef(false);
  const answerSentRef = useRef(false);
  const offerSentRef = useRef(false);
  const connectedAtRef = useRef<number | null>(null);
  const currentDeviceIdRef = useRef<string | null>(null);
  const facingModeRef = useRef<'user' | 'environment'>('user');
  const callStateRef = useRef<CallDoc>(activeCall);
  callStateRef.current = callState;

  const cleanupMedia = useCallback(() => {
    if (enhancerRef.current) {
      enhancerRef.current.stop();
      enhancerRef.current = null;
    }
    if (rawStreamRef.current) {
      rawStreamRef.current.getTracks().forEach((t) => t.stop());
      rawStreamRef.current = null;
    }
    if (localStreamRef.current) {
      localStreamRef.current.getTracks().forEach((t) => t.stop());
      localStreamRef.current = null;
    }
    if (pcRef.current) {
      pcRef.current.close();
      pcRef.current = null;
    }
    pcPromiseRef.current = null;
  }, []);

  // Sync live call document updates
  useEffect(() => {
    const unsub = onSnapshot(
      doc(db, 'calls', activeCall.callId),
      (snap) => {
        if (snap.exists()) {
          const data = snap.data() as CallDoc;
          setCallState(data);
          callStateRef.current = data;
          if (data.callStatus === 'ended' || data.callStatus === 'rejected' || data.callStatus === 'missed') {
            stopRingtone();
            window.ClaroAndroid?.dismissIncomingCallNotification?.(activeCall.callId);
            cleanupMedia();
            onClose();
          }
        }
      },
      (err) => {
        if (!auth.currentUser) return;
        handleFirestoreError(err, OperationType.GET, `calls/${activeCall.callId}`);
      }
    );
    return () => unsub();
  }, [activeCall.callId, cleanupMedia, onClose]);

  // Ringtone for incoming ringing call
  useEffect(() => {
    if (!isCaller && callState.callStatus === 'ringing') {
      startRingtone();
    } else {
      stopRingtone();
    }
    return () => stopRingtone();
  }, [isCaller, callState.callStatus]);

  // Call duration timer
  useEffect(() => {
    if (callState.callStatus !== 'connected') return;
    if (!connectedAtRef.current) connectedAtRef.current = Date.now();
    const timer = window.setInterval(() => {
      if (connectedAtRef.current) {
        setElapsedSec(Math.floor((Date.now() - connectedAtRef.current) / 1000));
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [callState.callStatus]);

  const applyAdaptiveBitrate = useCallback(async (tier: QualityTier) => {
    const pc = pcRef.current;
    if (!pc) return;
    let maxBitrate = 2_500_000;
    if (tier === 'saver') {
      maxBitrate = 350_000;
    } else if (tier === 'auto') {
      const nav = navigator as unknown as { connection?: { effectiveType?: string } };
      const net = nav.connection?.effectiveType;
      if (net === '2g' || net === 'slow-2g') maxBitrate = 220_000;
      else if (net === '3g') maxBitrate = 650_000;
      else maxBitrate = 1_800_000;
    }

    for (const sender of pc.getSenders()) {
      if (sender.track?.kind === 'video') {
        const params = sender.getParameters();
        if (!params.encodings || params.encodings.length === 0) {
          params.encodings = [{}];
        }
        params.encodings[0].maxBitrate = maxBitrate;
        try {
          await sender.setParameters(params);
        } catch {
          // Some browsers restrict setParameters before negotiation completes
        }
      }
    }
  }, []);

  const createPeerConnection = useCallback(async (): Promise<RTCPeerConnection> => {
    if (pcRef.current) return pcRef.current;
    if (pcPromiseRef.current) return pcPromiseRef.current;

    pcPromiseRef.current = (async () => {
      // Run ICE config lookup (fast 1200ms timeout / cached) & camera/mic capture in parallel
      const [iceServers, mediaResult] = await Promise.all([
        preloadIceServers(),
        navigator.mediaDevices
          .getUserMedia({
            audio: {
              echoCancellation: true,
              noiseSuppression: true,
              autoGainControl: true,
            },
            video: isVideo
              ? {
                  facingMode: facingModeRef.current,
                  width: { ideal: 1280, min: 480 },
                  height: { ideal: 720, min: 360 },
                  frameRate: { ideal: 30 },
                }
              : false,
          })
          .then((stream) => ({ stream, err: null as unknown }))
          .catch((err: unknown) => ({ stream: null as MediaStream | null, err })),
      ]);

      const pc = new RTCPeerConnection({
        iceServers,
        iceCandidatePoolSize: 4,
      });
      pcRef.current = pc;

      const remoteStream = new MediaStream();
      remoteStreamRef.current = remoteStream;

      pc.ontrack = (event) => {
        const streamTracks = event.streams[0]?.getTracks() || [event.track];
        streamTracks.forEach((track) => {
          if (!remoteStream.getTracks().some((t) => t.id === track.id)) {
            remoteStream.addTrack(track);
          }
          if (track.kind === 'video') {
            track.onunmute = () => {
              if (remoteVideoRef.current && remoteVideoRef.current.videoWidth > 0) {
                setHasRemoteVideo(true);
              }
            };
          }
        });
        if (remoteVideoRef.current) {
          remoteVideoRef.current.srcObject = remoteStream;
          void remoteVideoRef.current.play().catch(() => {});
        }
        if (remoteAudioRef.current) {
          remoteAudioRef.current.srcObject = remoteStream;
          void remoteAudioRef.current.play().catch(() => {});
        }
      };

      pc.onicecandidate = async (event) => {
        if (!event.candidate) return;
        const candidateId = `${currentUid}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const json = JSON.stringify(event.candidate.toJSON());
        try {
          await setDoc(doc(db, 'calls', activeCall.callId, 'candidates', candidateId), {
            candidateId,
            senderId: currentUid,
            participantIds: activeCall.participantIds,
            candidateJson: json,
            createdAt: serverTimestamp(),
          });
          sendWsSignal?.(isCaller ? activeCall.receiverId : activeCall.callerId, {
            callId: activeCall.callId,
            type: 'ice',
          });
        } catch {
          // Ignore late candidates after call closes
        }
      };

      const handleConnCheck = async () => {
        const iceState = pc.iceConnectionState;
        const connState = pc.connectionState;
        if (
          iceState === 'connected' ||
          iceState === 'completed' ||
          connState === 'connected'
        ) {
          setNetworkState('good');
        } else if (
          iceState === 'disconnected' ||
          iceState === 'failed' ||
          connState === 'disconnected' ||
          connState === 'failed'
        ) {
          setNetworkState('reconnecting');
          if (isCaller && (iceState === 'failed' || connState === 'failed')) {
            try {
              const offer = await pc.createOffer({ iceRestart: true });
              await pc.setLocalDescription(offer);
              await updateDoc(doc(db, 'calls', activeCall.callId), {
                offerSdp: JSON.stringify(offer),
                updatedAt: serverTimestamp(),
              });
            } catch {
              // Reconnection attempt failed
            }
          }
        }
      };

      pc.oniceconnectionstatechange = () => {
        void handleConnCheck();
      };
      pc.onconnectionstatechange = () => {
        void handleConnCheck();
      };

      if (mediaResult.stream) {
        const rawStream = mediaResult.stream;
        rawStreamRef.current = rawStream;
        const initialVideoTrack = rawStream.getVideoTracks()[0];
        if (initialVideoTrack) {
          currentDeviceIdRef.current = initialVideoTrack.getSettings().deviceId || null;
        }

        let activeStream = rawStream;
        if (isVideo && initialVideoTrack) {
          try {
            const enhancer = await createEnhancedVideoPipeline(rawStream, cameraPreset);
            enhancerRef.current = enhancer;
            activeStream = enhancer.stream;
          } catch {
            activeStream = rawStream;
          }
        }

        localStreamRef.current = activeStream;
        if (localVideoRef.current) {
          localVideoRef.current.srcObject = activeStream;
          void localVideoRef.current.play().catch(() => {});
        }
        activeStream.getTracks().forEach((track) => pc.addTrack(track, activeStream));
        void applyAdaptiveBitrate(qualityTier);
      } else {
        setMediaError(
          mediaResult.err instanceof Error
            ? `Microphone/Camera access error: ${mediaResult.err.message}`
            : 'Could not access microphone or camera.'
        );
      }

      return pc;
    })();

    return pcPromiseRef.current;
  }, [
    activeCall.callId,
    activeCall.callerId,
    activeCall.participantIds,
    activeCall.receiverId,
    applyAdaptiveBitrate,
    cameraPreset,
    currentUid,
    isCaller,
    isVideo,
    qualityTier,
    sendWsSignal,
  ]);

  // Listen for remote ICE candidates
  useEffect(() => {
    const q = query(
      collection(db, 'calls', activeCall.callId, 'candidates'),
      where('participantIds', 'array-contains', currentUid)
    );
    const unsub = onSnapshot(
      q,
      (snap) => {
        snap.docChanges().forEach((change) => {
          if (change.type !== 'added') return;
          const data = change.doc.data() as {
            candidateId: string;
            senderId: string;
            candidateJson: string;
          };
          if (data.senderId === currentUid || addedCandidatesRef.current.has(data.candidateId)) {
            return;
          }
          addedCandidatesRef.current.add(data.candidateId);
          try {
            const candidateInit = JSON.parse(data.candidateJson) as RTCIceCandidateInit;
            const pc = pcRef.current;
            if (pc && pc.remoteDescription) {
              void pc.addIceCandidate(new RTCIceCandidate(candidateInit));
            } else {
              pendingIceRef.current.push(candidateInit);
            }
          } catch {
            // Invalid candidate JSON
          }
        });
      },
      () => {
        // Ignore candidate listener cleanup errors when call is deleted
      }
    );
    return () => unsub();
  }, [activeCall.callId, currentUid]);

  // Caller: initialize offer immediately
  useEffect(() => {
    if (!isCaller || offerSentRef.current) return;
    offerSentRef.current = true;
    (async () => {
      const pc = await createPeerConnection();
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      try {
        await updateDoc(doc(db, 'calls', activeCall.callId), {
          offerSdp: JSON.stringify(offer),
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `calls/${activeCall.callId}`);
      }
    })();
  }, [activeCall.callId, createPeerConnection, isCaller]);

  // Caller: apply remote answer when receiver accepts
  useEffect(() => {
    if (!isCaller || !callState.answerSdp) return;
    const pc = pcRef.current;
    if (!pc || pc.currentRemoteDescription) return;
    (async () => {
      try {
        const answer = JSON.parse(callState.answerSdp!) as RTCSessionDescriptionInit;
        await pc.setRemoteDescription(new RTCSessionDescription(answer));
        while (pendingIceRef.current.length > 0) {
          const c = pendingIceRef.current.shift();
          if (c) await pc.addIceCandidate(new RTCIceCandidate(c));
        }
      } catch {
        // Ignore duplicate answer set
      }
    })();
  }, [callState.answerSdp, isCaller]);

  const sendAnswerIfOfferReady = useCallback(
    async (pc: RTCPeerConnection, offerJson?: string) => {
      if (!offerJson || answerSentRef.current || pc.currentRemoteDescription) return;
      answerSentRef.current = true;
      try {
        const offer = JSON.parse(offerJson) as RTCSessionDescriptionInit;
        await pc.setRemoteDescription(new RTCSessionDescription(offer));
        while (pendingIceRef.current.length > 0) {
          const c = pendingIceRef.current.shift();
          if (c) await pc.addIceCandidate(new RTCIceCandidate(c));
        }
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        await updateDoc(doc(db, 'calls', activeCall.callId), {
          answerSdp: JSON.stringify(answer),
          callStatus: 'connected',
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        answerSentRef.current = false;
        handleFirestoreError(err, OperationType.UPDATE, `calls/${activeCall.callId}`);
      }
    },
    [activeCall.callId]
  );

  // Receiver: accept call
  const handleAcceptCall = useCallback(async () => {
    if (answeredRef.current) return;
    answeredRef.current = true;
    stopRingtone();
    window.ClaroAndroid?.dismissIncomingCallNotification?.(activeCall.callId);
    const pc = await createPeerConnection();
    const liveOffer = callStateRef.current.offerSdp;
    if (liveOffer) {
      await sendAnswerIfOfferReady(pc, liveOffer);
    }
  }, [activeCall.callId, createPeerConnection, sendAnswerIfOfferReady]);

  // If receiver tapped Accept before offerSdp finished arriving, answer immediately once offerSdp arrives
  useEffect(() => {
    if (!isCaller && answeredRef.current && !answerSentRef.current && callState.offerSdp && pcRef.current) {
      void sendAnswerIfOfferReady(pcRef.current, callState.offerSdp);
    }
  }, [callState.offerSdp, isCaller, sendAnswerIfOfferReady]);

  // Auto-accept when answered directly from push/Android notification popup
  useEffect(() => {
    if (autoAccept && !isCaller && callState.callStatus === 'ringing' && callState.offerSdp && !answeredRef.current) {
      void handleAcceptCall();
    }
  }, [autoAccept, callState.callStatus, callState.offerSdp, handleAcceptCall, isCaller]);

  const handleEndOrReject = async () => {
    stopRingtone();
    window.ClaroAndroid?.dismissIncomingCallNotification?.(activeCall.callId);
    const isUnansweredIncoming = !isCaller && callState.callStatus === 'ringing';
    const isUnansweredOutgoing = isCaller && callState.callStatus === 'ringing';
    const nextStatus = isUnansweredIncoming
      ? 'rejected'
      : isUnansweredOutgoing
        ? 'missed'
        : 'ended';

    cleanupMedia();

    try {
      const peerId = isCaller ? activeCall.receiverId : activeCall.callerId;
      sendWsSignal?.(peerId, {
        kind: 'call_ended',
        callId: activeCall.callId,
      });

      if (isUnansweredOutgoing) {
        void auth.currentUser?.getIdToken().then((idToken) =>
          sendCallPushNotification({
            idToken,
            receiverId: peerId,
            callId: activeCall.callId,
            callType: activeCall.callType,
            callerName: peer?.fullName || 'Voxa',
            kind: 'call_ended',
          })
        );
      }

      await updateDoc(doc(db, 'calls', activeCall.callId), {
        callStatus: nextStatus,
        endedAt: serverTimestamp(),
        duration: elapsedSec,
        updatedAt: serverTimestamp(),
      });

      if (nextStatus === 'missed') {
        const notifId = `missed_${activeCall.callId}`;
        await setDoc(doc(db, 'notifications', notifId), {
          notificationId: notifId,
          userId: activeCall.receiverId,
          title: `Missed ${activeCall.callType} call`,
          body: `You missed a ${activeCall.callType} call.`,
          type: 'missed_call',
          relatedId: activeCall.callId,
          readStatus: false,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
    } catch {
      // Call document may already have ended
    }
    onClose();
  };

  const toggleMic = () => {
    const stream = localStreamRef.current;
    if (!stream) return;
    const next = !micMuted;
    stream.getAudioTracks().forEach((t) => {
      t.enabled = !next;
    });
    setMicMuted(next);
  };

  const toggleCam = () => {
    const next = !camOff;
    if (enhancerRef.current) {
      enhancerRef.current.setEnabled(!next);
    } else {
      localStreamRef.current?.getVideoTracks().forEach((t) => {
        t.enabled = !next;
      });
    }
    setCamOff(next);
  };

  const handlePresetChange = (preset: CameraEnhancePreset) => {
    setCameraPreset(preset);
    enhancerRef.current?.setPreset(preset);
  };

  const switchCamera = async () => {
    if (!isVideo || !pcRef.current || isSwitchingCamera) return;
    setIsSwitchingCamera(true);
    setMediaError(null);
    const prevMode = facingModeRef.current;
    const nextMode: 'user' | 'environment' = prevMode === 'user' ? 'environment' : 'user';

    try {
      let videoInputs: MediaDeviceInfo[] = [];
      try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        videoInputs = devices.filter((d) => d.kind === 'videoinput');
      } catch {
        // Ignore enumerate errors
      }

      const currentId =
        currentDeviceIdRef.current ||
        rawStreamRef.current?.getVideoTracks()[0]?.getSettings().deviceId ||
        null;

      const labelPattern =
        nextMode === 'environment'
          ? /back|rear|environment|world/i
          : /front|user|selfie|face/i;

      let targetDevice = videoInputs.find((d) => labelPattern.test(d.label));
      if (!targetDevice && videoInputs.length > 1) {
        targetDevice = videoInputs.find((d) => d.deviceId && d.deviceId !== currentId);
      }

      // Stop existing raw camera tracks FIRST so mobile hardware lock is released cleanly
      rawStreamRef.current?.getVideoTracks().forEach((t) => t.stop());

      const attempts: MediaTrackConstraints[] = [];
      if (targetDevice?.deviceId) {
        attempts.push({
          deviceId: { exact: targetDevice.deviceId },
          width: { ideal: 1280, min: 480 },
          height: { ideal: 720, min: 360 },
          frameRate: { ideal: 30 },
        });
      }
      attempts.push({
        facingMode: { exact: nextMode },
        width: { ideal: 1280, min: 480 },
        height: { ideal: 720, min: 360 },
        frameRate: { ideal: 30 },
      });
      attempts.push({ facingMode: { exact: nextMode } });
      attempts.push({ facingMode: nextMode });

      let newStream: MediaStream | null = null;
      for (const videoConstraint of attempts) {
        try {
          newStream = await navigator.mediaDevices.getUserMedia({ video: videoConstraint });
          if (newStream.getVideoTracks().length > 0) break;
        } catch {
          // Try next constraint
        }
      }

      if (!newStream || newStream.getVideoTracks().length === 0) {
        const fallbackStream = await navigator.mediaDevices
          .getUserMedia({ video: { facingMode: prevMode } })
          .catch(() => null);
        if (fallbackStream) {
          const fallbackTrack = fallbackStream.getVideoTracks()[0];
          if (enhancerRef.current) {
            await enhancerRef.current.swapSourceStream(fallbackStream);
          } else {
            const sender = pcRef.current.getSenders().find((s) => s.track?.kind === 'video');
            if (sender && fallbackTrack) await sender.replaceTrack(fallbackTrack);
          }
        }
        setMediaError('Rear/front camera could not be switched on this device.');
        return;
      }

      const newTrack = newStream.getVideoTracks()[0];
      newTrack.enabled = !camOff;
      currentDeviceIdRef.current = newTrack.getSettings().deviceId || targetDevice?.deviceId || null;

      if (enhancerRef.current) {
        await enhancerRef.current.swapSourceStream(newStream);
        enhancerRef.current.setEnabled(!camOff);
        rawStreamRef.current = newStream;
      } else {
        const sender = pcRef.current.getSenders().find((s) => s.track?.kind === 'video');
        if (sender) {
          await sender.replaceTrack(newTrack);
          void applyAdaptiveBitrate(qualityTier);
        }
        const audioTracks = localStreamRef.current?.getAudioTracks() || [];
        const combined = new MediaStream([...audioTracks, newTrack]);
        rawStreamRef.current = newStream;
        localStreamRef.current = combined;
        if (localVideoRef.current) {
          localVideoRef.current.srcObject = combined;
          await localVideoRef.current.play().catch(() => {});
        }
      }

      facingModeRef.current = nextMode;
      setFacingMode(nextMode);
    } catch {
      setMediaError('Could not switch camera.');
    } finally {
      setIsSwitchingCamera(false);
    }
  };

  const toggleSpeaker = () => {
    const next = !speakerMuted;
    setSpeakerMuted(next);
    if (remoteAudioRef.current) remoteAudioRef.current.muted = next;
    if (remoteVideoRef.current) remoteVideoRef.current.muted = next;
  };

  useEffect(() => {
    if (screenProtectionEnabled && document.pictureInPictureElement) {
      void document.exitPictureInPicture().catch(() => {});
    }
  }, [screenProtectionEnabled]);

  const togglePiP = async () => {
    if (screenProtectionEnabled) return;
    const vid = remoteVideoRef.current;
    if (!vid || !document.pictureInPictureEnabled) return;
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
      } else {
        await vid.requestPictureInPicture();
      }
    } catch {
      // PiP unavailable
    }
  };

  const formatTimer = (sec: number) => {
    const m = Math.floor(sec / 60).toString().padStart(2, '0');
    const s = (sec % 60).toString().padStart(2, '0');
    return `${m}:${s}`;
  };

  useEffect(() => {
    return () => {
      stopRingtone();
      cleanupMedia();
    };
  }, [cleanupMedia]);

  const showAuroraBackdrop = !isVideo || callState.callStatus !== 'connected' || !hasRemoteVideo;

  const statusHeadline =
    networkState === 'good'
      ? 'HD Encrypted Stream'
      : networkState === 'reconnecting'
        ? 'Reconnecting...'
        : callState.callStatus === 'ringing'
          ? isCaller
            ? 'Ringing...'
            : 'Incoming Call'
          : 'Connecting WebRTC...';

  return (
    <div className="fixed inset-0 z-50 bg-[#0B1228] text-white flex flex-col justify-between overflow-hidden">
      {/* Remote Audio element for audio-only & background audio playback */}
      <audio ref={remoteAudioRef} autoPlay playsInline className="hidden" />

      {/* Vibrant Multi-Color Aurora Backdrop (visible while ringing, connecting, or on audio calls) */}
      <div
        aria-hidden="true"
        className={`absolute inset-0 pointer-events-none transition-opacity duration-500 ${
          showAuroraBackdrop ? 'opacity-100' : 'opacity-0'
        }`}
      >
        <div className="absolute inset-0 bg-gradient-to-br from-[#1E1B4B] via-[#4C1D95] to-[#0E7490]" />
        <div className="absolute -top-24 -left-20 w-80 h-80 rounded-full bg-fuchsia-500/40 blur-3xl animate-pulse" />
        <div className="absolute top-1/4 -right-20 w-80 h-80 rounded-full bg-cyan-400/35 blur-3xl animate-pulse" />
        <div className="absolute bottom-10 left-1/4 w-96 h-96 rounded-full bg-rose-500/30 blur-3xl" />
        <div className="absolute -bottom-16 -right-10 w-72 h-72 rounded-full bg-amber-400/25 blur-3xl" />
      </div>

      {/* Remote Video Surface (hidden until real video frames arrive so Android WebView never shows black play icon) */}
      {isVideo && (
        <video
          ref={remoteVideoRef}
          autoPlay
          playsInline
          controls={false}
          poster={TRANSPARENT_POSTER}
          disablePictureInPicture={screenProtectionEnabled}
          disableRemotePlayback={screenProtectionEnabled}
          controlsList={screenProtectionEnabled ? 'nodownload noremoteplayback' : undefined}
          draggable={false}
          onLoadedData={(e) => {
            if (e.currentTarget.videoWidth > 0) setHasRemoteVideo(true);
          }}
          onPlaying={(e) => {
            if (e.currentTarget.videoWidth > 0) setHasRemoteVideo(true);
          }}
          onResize={(e) => {
            if (e.currentTarget.videoWidth > 0) setHasRemoteVideo(true);
          }}
          onContextMenu={(e) => {
            if (screenProtectionEnabled) e.preventDefault();
          }}
          className={`absolute inset-0 w-full h-full object-cover select-none transition-opacity duration-300 ${
            hasRemoteVideo && callState.callStatus === 'connected'
              ? 'opacity-100'
              : 'opacity-0 pointer-events-none'
          }`}
        />
      )}

      {/* Subtle gradient scrim for top/bottom button legibility */}
      <div
        className={`absolute inset-0 pointer-events-none ${
          showAuroraBackdrop
            ? 'bg-gradient-to-b from-black/25 via-transparent to-black/45'
            : 'bg-gradient-to-b from-slate-950/70 via-transparent to-slate-950/75'
        }`}
      />

      {/* Top Status Bar */}
      <div className="relative z-10 flex flex-wrap items-center justify-between gap-2 px-4 sm:px-6 py-4 sm:py-5">
        <div className="flex items-center gap-2.5 min-w-0">
          <Wifi className="w-4 h-4 text-cyan-300 shrink-0" />
          <span className="text-xs font-medium text-white/95 whitespace-nowrap">
            {statusHeadline}
          </span>
          <span aria-hidden="true" className="text-white/40">·</span>
          <span className="font-mono text-xs text-white/85 tabular-nums whitespace-nowrap">
            {callState.callStatus === 'connected' ? formatTimer(elapsedSec) : callState.callStatus}
          </span>
          {screenProtectionEnabled && (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-white/15 border border-white/25 text-[10px] font-semibold text-white whitespace-nowrap">
              <Shield className="w-3 h-3" />
              <span>No Screenshot / Share</span>
            </span>
          )}
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          {isVideo && (
            <>
              <div className="flex items-center gap-1.5 bg-white/15 border border-white/20 rounded-lg px-2 py-1 text-xs text-white backdrop-blur-sm">
                <Sparkles className="w-3.5 h-3.5 text-amber-300 shrink-0" />
                <select
                  aria-label="Camera clarity filter"
                  value={cameraPreset}
                  onChange={(e) => handlePresetChange(e.target.value as CameraEnhancePreset)}
                  className="bg-transparent text-xs text-white focus:outline-none cursor-pointer"
                >
                  <option value="s26_ultra" className="text-slate-900">S26 Ultra Pro</option>
                  <option value="night_bright" className="text-slate-900">Night Bright</option>
                  <option value="vivid_hdr" className="text-slate-900">Vivid HDR</option>
                  <option value="natural" className="text-slate-900">Natural</option>
                </select>
              </div>

              <select
                aria-label="Video quality"
                value={qualityTier}
                onChange={(e) => {
                  const tier = e.target.value as QualityTier;
                  setQualityTier(tier);
                  void applyAdaptiveBitrate(tier);
                }}
                className="bg-white/15 border border-white/20 rounded-lg px-2.5 py-1.5 text-xs text-white focus:outline-none backdrop-blur-sm"
              >
                <option value="auto" className="text-slate-900">Adaptive</option>
                <option value="hd" className="text-slate-900">Ultra HD</option>
                <option value="saver" className="text-slate-900">Data Saver</option>
              </select>

              {!screenProtectionEnabled && document.pictureInPictureEnabled && (
                <button
                  type="button"
                  onClick={togglePiP}
                  aria-label="Picture in Picture"
                  className="w-9 h-9 rounded-xl bg-white/15 hover:bg-white/25 flex items-center justify-center transition-colors"
                >
                  <PictureInPicture2 className="w-4 h-4" />
                </button>
              )}
            </>
          )}
        </div>
      </div>

      {/* Center Peer Identity (visible during audio calls, ringing, or until remote video frame arrives) */}
      <div className="relative z-10 flex flex-col items-center justify-center text-center px-6">
        {showAuroraBackdrop && (
          <>
            <div className="relative">
              <div
                aria-hidden="true"
                className="absolute -inset-3 rounded-full bg-gradient-to-tr from-pink-500/50 via-purple-400/40 to-cyan-400/50 blur-xl animate-pulse"
              />
              <div className="relative rounded-full ring-2 ring-white/40 shadow-2xl">
                <Avatar
                  name={peer?.fullName || 'Contact'}
                  src={peer?.profilePicture}
                  size="xl"
                />
              </div>
            </div>
            <h2 className="font-display text-2xl font-bold mt-5 text-white drop-shadow-sm">
              {peer?.fullName || 'Private Contact'}
            </h2>
            <p className="text-sm text-white/85 mt-1.5 font-medium">
              {callState.callStatus === 'ringing'
                ? isCaller
                  ? `Calling (${activeCall.callType})...`
                  : `Incoming ${activeCall.callType} call`
                : isVideo && !hasRemoteVideo
                  ? `Connecting video · ${formatTimer(elapsedSec)}`
                  : formatTimer(elapsedSec)}
            </p>
          </>
        )}

        {mediaError && (
          <div className="mt-4 max-w-md rounded-xl bg-rose-500/25 border border-rose-300/40 px-4 py-2.5 text-xs text-white backdrop-blur-sm">
            {mediaError}
          </div>
        )}

        {networkState === 'reconnecting' && (
          <div className="mt-4 flex items-center gap-2 text-xs text-amber-200 bg-black/30 px-3 py-1.5 rounded-xl">
            <RefreshCw className="w-3.5 h-3.5 animate-spin" />
            <span>Network interruption detected. Attempting ICE recovery...</span>
          </div>
        )}
      </div>

      {/* Local Video Preview (PiP Corner) */}
      {isVideo && (
        <div className="relative z-10 self-end mx-6 mb-4 w-28 sm:w-36 aspect-[3/4] rounded-2xl overflow-hidden border border-white/30 bg-gradient-to-br from-indigo-900/90 via-purple-900/90 to-cyan-900/90 shadow-xl backdrop-blur-md">
          <video
            ref={localVideoRef}
            autoPlay
            muted
            playsInline
            controls={false}
            poster={TRANSPARENT_POSTER}
            disablePictureInPicture={screenProtectionEnabled}
            disableRemotePlayback={screenProtectionEnabled}
            draggable={false}
            onLoadedData={(e) => {
              if (e.currentTarget.videoWidth > 0) setHasLocalVideo(true);
            }}
            onPlaying={(e) => {
              if (e.currentTarget.videoWidth > 0) setHasLocalVideo(true);
            }}
            onResize={(e) => {
              if (e.currentTarget.videoWidth > 0) setHasLocalVideo(true);
            }}
            onContextMenu={(e) => {
              if (screenProtectionEnabled) e.preventDefault();
            }}
            className={`w-full h-full object-cover select-none transition-opacity duration-200 ${
              facingMode === 'user' ? '-scale-x-100' : ''
            } ${camOff || !hasLocalVideo ? 'opacity-0 pointer-events-none' : 'opacity-100'}`}
          />
          {!camOff && !hasLocalVideo && (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-1.5 text-[11px] text-white/80">
              <Video className="w-5 h-5 text-cyan-300 animate-pulse" />
              <span>Camera...</span>
            </div>
          )}
          {!camOff && hasLocalVideo && cameraPreset !== 'natural' && (
            <div className="absolute bottom-1.5 left-1.5 px-1.5 py-0.5 rounded bg-slate-950/70 text-[9px] font-medium text-sky-300 pointer-events-none">
              {cameraPreset === 's26_ultra'
                ? 'S26 Ultra'
                : cameraPreset === 'night_bright'
                  ? 'Night'
                  : 'HDR'}
            </div>
          )}
          {camOff && (
            <div className="absolute inset-0 flex items-center justify-center text-xs text-white/75">
              Camera off
            </div>
          )}
        </div>
      )}

      {/* Bottom Call Controls */}
      <div className="relative z-10 pb-8 px-6 flex items-center justify-center gap-4">
        {!isCaller && callState.callStatus === 'ringing' ? (
          <>
            <button
              type="button"
              onClick={handleEndOrReject}
              className="w-16 h-16 rounded-full bg-rose-600 hover:bg-rose-700 flex items-center justify-center shadow-lg transition-colors"
              aria-label="Reject call"
            >
              <PhoneOff className="w-7 h-7" />
            </button>
            <button
              type="button"
              onClick={handleAcceptCall}
              className="w-16 h-16 rounded-full bg-emerald-600 hover:bg-emerald-700 flex items-center justify-center shadow-lg transition-colors"
              aria-label="Accept call"
            >
              <Phone className="w-7 h-7" />
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              onClick={toggleMic}
              aria-label={micMuted ? 'Unmute microphone' : 'Mute microphone'}
              className={`w-12 h-12 rounded-full flex items-center justify-center transition-colors backdrop-blur-sm ${
                micMuted ? 'bg-white text-slate-900' : 'bg-white/20 hover:bg-white/30 text-white'
              }`}
            >
              {micMuted ? <MicOff className="w-5 h-5" /> : <Mic className="w-5 h-5" />}
            </button>

            <button
              type="button"
              onClick={toggleSpeaker}
              aria-label={speakerMuted ? 'Unmute speaker' : 'Mute speaker'}
              className={`w-12 h-12 rounded-full flex items-center justify-center transition-colors backdrop-blur-sm ${
                speakerMuted ? 'bg-white text-slate-900' : 'bg-white/20 hover:bg-white/30 text-white'
              }`}
            >
              {speakerMuted ? <VolumeX className="w-5 h-5" /> : <Volume2 className="w-5 h-5" />}
            </button>

            {isVideo && (
              <>
                <button
                  type="button"
                  onClick={toggleCam}
                  aria-label={camOff ? 'Turn camera on' : 'Turn camera off'}
                  className={`w-12 h-12 rounded-full flex items-center justify-center transition-colors backdrop-blur-sm ${
                    camOff ? 'bg-white text-slate-900' : 'bg-white/20 hover:bg-white/30 text-white'
                  }`}
                >
                  {camOff ? <VideoOff className="w-5 h-5" /> : <Video className="w-5 h-5" />}
                </button>
                <button
                  type="button"
                  disabled={isSwitchingCamera}
                  onClick={() => void switchCamera()}
                  aria-label="Switch front or rear camera"
                  className="w-12 h-12 rounded-full bg-white/20 hover:bg-white/30 text-white flex items-center justify-center transition-colors disabled:opacity-50 backdrop-blur-sm"
                >
                  <SwitchCamera className={`w-5 h-5 ${isSwitchingCamera ? 'animate-spin' : ''}`} />
                </button>
              </>
            )}

            <button
              type="button"
              onClick={handleEndOrReject}
              aria-label="End call"
              className="w-14 h-14 rounded-full bg-rose-600 hover:bg-rose-700 text-white flex items-center justify-center shadow-lg transition-colors"
            >
              <PhoneOff className="w-6 h-6" />
            </button>
          </>
        )}
      </div>
    </div>
  );
};
