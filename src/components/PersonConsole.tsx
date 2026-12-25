import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  Activity,
  AlertTriangle,
  Bluetooth,
  Camera,
  CameraOff,
  Check,
  Copy,
  Link2,
  Mic,
  MicOff,
  Play,
  Radio,
  RefreshCw,
  Square,
  SwitchCamera,
  Unplug,
  Video,
  Volume2,
  VolumeX,
  Wifi,
} from 'lucide-react';
import {
  encodeVideoRelayPacket,
  extractVideoRelayPayload,
  float32ToInt16,
  generateRoomCode,
  int16ToFloat32,
  isValidRoomCode,
  isVideoRelayPacket,
  normalizeRoomCode,
  optimizeOpusSdpForUltraLowLatency,
} from '../audioEngineLogic';
import { scanNearbyBluetoothDevice } from '../lib/bluetoothTools';
import { decodeSdpToken, encodeSdpToken, getRtcConfig } from '../lib/rtcConfig';
import { createSignalingClient, type SignalingClient, type SignalingMessage } from '../lib/signalingClient';
import { OscilloscopeCanvas } from './OscilloscopeCanvas';
import { RoomQrCode } from './RoomQrCode';
import { VideoStage } from './VideoStage';

export type TransportMode = 'wifi' | 'bluetooth';
export type EngineMode = 'raw-pcm' | 'opus-ull';
export type PersonRole = 'host' | 'receiver';

interface PersonConsoleProps {
  role: PersonRole;
  transportMode: TransportMode;
  clientId: string;
  initialRoomCode?: string;
}

interface PeerSlot {
  id: string;
  isBluetooth: boolean;
  pc: RTCPeerConnection;
  audioDc: RTCDataChannel | null;
  ctrlDc: RTCDataChannel | null;
  audioSender: RTCRtpSender | null;
  videoSender: RTCRtpSender | null;
  remoteStream: MediaStream;
  remoteDescriptionSet: boolean;
  pendingIce: RTCIceCandidateInit[];
}

export function PersonConsole({
  role,
  transportMode,
  clientId,
  initialRoomCode,
}: PersonConsoleProps) {
  const isHost = role === 'host';
  const localLabel = isHost ? 'الشخص الأول' : 'الشخص الثاني';
  const remoteLabel = isHost ? 'الشخص الثاني' : 'الشخص الأول';
  const accentColor = isHost ? 'cyan' : 'amber';

  // Connection & Room state
  const [roomCode, setRoomCode] = useState<string>(() => generateRoomCode(6));
  const [roomInput, setRoomInput] = useState<string>(initialRoomCode || '');
  const [peerCount, setPeerCount] = useState<number>(0);
  const [connPhase, setConnPhase] = useState<'idle' | 'searching' | 'connecting' | 'connected'>('idle');
  const [signalingLabel, setSignalingLabel] = useState<string>('جاري التهيئة...');
  const [signalingOk, setSignalingOk] = useState<boolean>(false);
  const [copiedCode, setCopiedCode] = useState<boolean>(false);
  const [copiedLink, setCopiedLink] = useState<boolean>(false);

  // Local Media state (Full-Duplex on BOTH Person 1 & Person 2)
  const [isMicActive, setIsMicActive] = useState<boolean>(false);
  const [isToneActive, setIsToneActive] = useState<boolean>(false);
  const [isMicMuted, setIsMicMuted] = useState<boolean>(false);
  const [gainPct, setGainPct] = useState<number>(100);
  const [engineMode, setEngineMode] = useState<EngineMode>('raw-pcm');
  const [micDevices, setMicDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedMicId, setSelectedMicId] = useState<string>('');

  const [isCamActive, setIsCamActive] = useState<boolean>(false);
  const [isTestCamActive, setIsTestCamActive] = useState<boolean>(false);
  const [camDevices, setCamDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedCamId, setSelectedCamId] = useState<string>('');
  const [facingMode, setFacingMode] = useState<'user' | 'environment'>('user');
  const [localVideoStream, setLocalVideoStream] = useState<MediaStream | null>(null);

  // Speaker Output state
  const [volumePct, setVolumePct] = useState<number>(100);
  const [isRxMuted, setIsRxMuted] = useState<boolean>(false);
  const [jitterFrames, setJitterFrames] = useState<number>(0);
  const [remoteEngineMode, setRemoteEngineMode] = useState<EngineMode>('raw-pcm');

  // Remote Media state
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);
  const [remoteFallbackUrl, setRemoteFallbackUrl] = useState<string>('');
  const [remoteCameraOn, setRemoteCameraOn] = useState<boolean>(false);
  const [remoteMicOn, setRemoteMicOn] = useState<boolean>(false);

  // Telemetry
  const [quantumMsText, setQuantumMsText] = useState<string>('2.67 ms');
  const [hwLatencyText, setHwLatencyText] = useState<string>('-- ms');
  const [rttText, setRttText] = useState<string>('-- ms');
  const [txPps, setTxPps] = useState<number>(0);
  const [rxPkt, setRxPkt] = useState<number>(0);
  const [errorMsg, setErrorMsg] = useState<string>('');

  // Bluetooth tools
  const [btStatus, setBtStatus] = useState<string>('جاهز للفحص أو الاقتران المباشر بدون إنترنت');
  const [btOfferToken, setBtOfferToken] = useState<string>('');
  const [btAnswerInput, setBtAnswerInput] = useState<string>('');
  const [btOfferInput, setBtOfferInput] = useState<string>('');
  const [btAnswerToken, setBtAnswerToken] = useState<string>('');
  const [btStatusBadge, setBtStatusBadge] = useState<string>('');

  // Audio / Video / Signaling Refs
  const txSamplesRef = useRef<Float32Array>(new Float32Array(256));
  const rxSamplesRef = useRef<Float32Array>(new Float32Array(256));
  const txPpsCounterRef = useRef<number>(0);
  const rxPktCounterRef = useRef<number>(0);

  const signalingRef = useRef<SignalingClient | null>(null);
  const peersRef = useRef<Map<string, PeerSlot>>(new Map());
  const btPeerRef = useRef<PeerSlot | null>(null);
  const activeHostIdRef = useRef<string>('');
  const connPhaseRef = useRef(connPhase);
  connPhaseRef.current = connPhase;
  const peerCountRef = useRef(peerCount);
  peerCountRef.current = peerCount;

  // TX Audio Graph
  const txCtxRef = useRef<AudioContext | null>(null);
  const txStreamRef = useRef<MediaStream | null>(null);
  const txOscRef = useRef<OscillatorNode | null>(null);
  const txGainNodeRef = useRef<GainNode | null>(null);
  const txWorkletNodeRef = useRef<AudioNode | null>(null);
  const txAudioDestRef = useRef<MediaStreamAudioDestinationNode | null>(null);

  // RX Audio Graph
  const rxCtxRef = useRef<AudioContext | null>(null);
  const rxGainNodeRef = useRef<GainNode | null>(null);
  const rxWorkletNodeRef = useRef<AudioWorkletNode | ScriptProcessorNode | null>(null);
  const fallbackRingRef = useRef<Float32Array>(new Float32Array(16384));
  const fallbackWriteRef = useRef<number>(0);
  const fallbackReadRef = useRef<number>(0);
  const fallbackAvailRef = useRef<number>(0);
  const audioElRef = useRef<HTMLAudioElement | null>(null);

  // Local Video & Fallback Capture Refs
  const localVideoStreamRef = useRef<MediaStream | null>(null);
  const testCamCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const testCamIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const relayVideoIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const relayEncodeCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const relaySourceVideoRef = useRef<HTMLVideoElement | null>(null);
  const relayBusyRef = useRef<boolean>(false);
  const lastRemoteFallbackUrlRef = useRef<string>('');

  // Timers & synced flags
  const joinTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const relayReadyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pingIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const transportModeRef = useRef(transportMode);
  transportModeRef.current = transportMode;
  const engineModeRef = useRef(engineMode);
  engineModeRef.current = engineMode;
  const gainPctRef = useRef(gainPct);
  gainPctRef.current = gainPct;
  const isMicMutedRef = useRef(isMicMuted);
  isMicMutedRef.current = isMicMuted;
  const volumePctRef = useRef(volumePct);
  volumePctRef.current = volumePct;
  const isRxMutedRef = useRef(isRxMuted);
  isRxMutedRef.current = isRxMuted;
  const remoteEngineRef = useRef(remoteEngineMode);
  remoteEngineRef.current = remoteEngineMode;
  const jitterFramesRef = useRef(jitterFrames);
  jitterFramesRef.current = jitterFrames;

  const localCamOnRef = useRef<boolean>(false);
  localCamOnRef.current = isCamActive || isTestCamActive;
  const localMicOnRef = useRef<boolean>(false);
  localMicOnRef.current = isMicActive || isToneActive;

  const isDevSandboxHost = useMemo(() => {
    if (typeof window === 'undefined') return false;
    return window.location.hostname.startsWith('ais-dev-');
  }, []);

  const joinUrl = useMemo(() => {
    if (typeof window === 'undefined') return '';
    return `${window.location.origin}${window.location.pathname}?join=${roomCode}`;
  }, [roomCode]);

  useEffect(() => {
    if (initialRoomCode && !isHost) {
      setRoomInput(normalizeRoomCode(initialRoomCode));
    }
  }, [initialRoomCode, isHost]);

  const refreshMediaDevices = useCallback(async () => {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) return;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      setMicDevices(devices.filter((d) => d.kind === 'audioinput'));
      setCamDevices(devices.filter((d) => d.kind === 'videoinput'));
    } catch {
      // ignore permission-gated device list
    }
  }, []);

  const broadcastMediaState = useCallback(() => {
    const msg = {
      type: 'media-state',
      camera: localCamOnRef.current,
      mic: localMicOnRef.current,
    };
    for (const peer of peersRef.current.values()) {
      if (peer.ctrlDc?.readyState === 'open') {
        try {
          peer.ctrlDc.send(JSON.stringify(msg));
        } catch {
          // ignore
        }
      }
    }
    if (btPeerRef.current?.ctrlDc?.readyState === 'open') {
      try {
        btPeerRef.current.ctrlDc.send(JSON.stringify(msg));
      } catch {
        // ignore
      }
    }
    signalingRef.current?.sendRaw(msg);
  }, []);

  useEffect(() => {
    broadcastMediaState();
  }, [isCamActive, isTestCamActive, isMicActive, isToneActive, broadcastMediaState]);

  const applyTxGain = useCallback((pct: number, muted: boolean) => {
    if (txGainNodeRef.current && txCtxRef.current) {
      txGainNodeRef.current.gain.setTargetAtTime(
        muted ? 0 : pct / 100,
        txCtxRef.current.currentTime,
        0.005
      );
    }
  }, []);

  const applyRxVolume = useCallback((pct: number, muted: boolean) => {
    const val = muted ? 0 : pct / 100;
    if (rxGainNodeRef.current && rxCtxRef.current) {
      rxGainNodeRef.current.gain.setTargetAtTime(val, rxCtxRef.current.currentTime, 0.005);
    }
    if (audioElRef.current) {
      audioElRef.current.volume = Math.min(1, val);
      audioElRef.current.muted = muted || remoteEngineRef.current === 'raw-pcm';
    }
  }, []);

  const clearTimers = useCallback(() => {
    if (joinTimeoutRef.current) {
      clearTimeout(joinTimeoutRef.current);
      joinTimeoutRef.current = null;
    }
    if (relayReadyTimerRef.current) {
      clearTimeout(relayReadyTimerRef.current);
      relayReadyTimerRef.current = null;
    }
    if (pingIntervalRef.current) {
      clearInterval(pingIntervalRef.current);
      pingIntervalRef.current = null;
    }
  }, []);

  const clearRemoteFallbackUrl = useCallback(() => {
    if (lastRemoteFallbackUrlRef.current) {
      URL.revokeObjectURL(lastRemoteFallbackUrlRef.current);
      lastRemoteFallbackUrlRef.current = '';
    }
    setRemoteFallbackUrl('');
  }, []);

  const closePeerSlot = useCallback((slot: PeerSlot) => {
    try {
      slot.audioDc?.close();
      slot.ctrlDc?.close();
      slot.pc.close();
    } catch {
      // ignore
    }
  }, []);

  // Ensure RX AudioContext & AudioWorklet
  const ensureRxAudioEngine = useCallback(async () => {
    if (rxCtxRef.current) {
      if (rxCtxRef.current.state === 'suspended') {
        await rxCtxRef.current.resume();
      }
      return;
    }

    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) {
      throw new Error('المتصفح لا يدعم Web Audio API');
    }

    let ctx: AudioContext;
    try {
      ctx = new AudioCtx({ latencyHint: 'interactive', sampleRate: 48000 });
    } catch {
      ctx = new AudioCtx({ latencyHint: 'interactive' });
    }
    rxCtxRef.current = ctx;

    if (ctx.state === 'suspended') {
      await ctx.resume();
    }

    const gainNode = ctx.createGain();
    gainNode.gain.value = isRxMutedRef.current ? 0 : volumePctRef.current / 100;
    gainNode.connect(ctx.destination);
    rxGainNodeRef.current = gainNode;

    if (ctx.audioWorklet) {
      await ctx.audioWorklet.addModule('./worklets/sada-rx-worklet.js');
      const node = new AudioWorkletNode(ctx, 'sada-rx-processor', {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [2],
      });
      node.connect(gainNode);
      node.port.postMessage({ type: 'jitter', frames: jitterFramesRef.current });
      rxWorkletNodeRef.current = node;
    } else {
      const proc = ctx.createScriptProcessor(256, 0, 2);
      proc.onaudioprocess = (ev) => {
        const l = ev.outputBuffer.getChannelData(0);
        const r = ev.outputBuffer.getChannelData(1);
        const ring = fallbackRingRef.current;
        for (let i = 0; i < l.length; i++) {
          let s = 0;
          if (fallbackAvailRef.current > 0) {
            s = ring[fallbackReadRef.current];
            fallbackReadRef.current = (fallbackReadRef.current + 1) % ring.length;
            fallbackAvailRef.current -= 1;
          }
          l[i] = s;
          r[i] = s;
        }
      };
      proc.connect(gainNode);
      rxWorkletNodeRef.current = proc;
    }

    const baseLat = typeof ctx.baseLatency === 'number' ? ctx.baseLatency : 128 / ctx.sampleRate;
    const outLat = typeof ctx.outputLatency === 'number' ? ctx.outputLatency : 0;
    setHwLatencyText(`${((baseLat + outLat) * 1000).toFixed(1)} ms`);
  }, []);

  const pushRxPcmPacket = useCallback((buffer: ArrayBuffer) => {
    const i16 = new Int16Array(buffer);
    const f32 = int16ToFloat32(i16);
    // Clone BEFORE transferring f32.buffer to AudioWorklet
    rxSamplesRef.current = new Float32Array(f32);
    rxPktCounterRef.current += 1;

    if (connPhaseRef.current !== 'connected') {
      setConnPhase('connected');
    }

    const node = rxWorkletNodeRef.current;
    if (node && 'port' in node) {
      node.port.postMessage(f32, [f32.buffer]);
    } else {
      const ring = fallbackRingRef.current;
      for (let i = 0; i < f32.length; i++) {
        if (fallbackAvailRef.current < ring.length) {
          ring[fallbackWriteRef.current] = f32[i];
          fallbackWriteRef.current = (fallbackWriteRef.current + 1) % ring.length;
          fallbackAvailRef.current += 1;
        }
      }
    }
  }, []);

  const handleIncomingBinary = useCallback(
    (buffer: ArrayBuffer) => {
      if (isVideoRelayPacket(buffer)) {
        const jpeg = extractVideoRelayPayload(buffer);
        if (!jpeg) return;
        const blobBytes = new Uint8Array(jpeg.byteLength);
        blobBytes.set(jpeg);
        const blob = new Blob([blobBytes], { type: 'image/jpeg' });
        const url = URL.createObjectURL(blob);
        if (lastRemoteFallbackUrlRef.current) {
          URL.revokeObjectURL(lastRemoteFallbackUrlRef.current);
        }
        lastRemoteFallbackUrlRef.current = url;
        setRemoteFallbackUrl(url);
        setRemoteCameraOn(true);
        if (connPhaseRef.current !== 'connected') {
          setConnPhase('connected');
        }
        return;
      }
      pushRxPcmPacket(buffer);
    },
    [pushRxPcmPacket]
  );

  // Send outgoing PCM frame over open DataChannel or WS/PeerJS binary relay
  const handleTxPcmFrame = useCallback((samples: Float32Array) => {
    txSamplesRef.current = samples;
    const pcm = float32ToInt16(samples);
    let sentPacket = false;
    let needsWsRelay = false;

    for (const peer of peersRef.current.values()) {
      if (peer.audioDc && peer.audioDc.readyState === 'open') {
        if (peer.audioDc.bufferedAmount < 4096) {
          try {
            peer.audioDc.send(pcm.buffer as ArrayBuffer);
            sentPacket = true;
          } catch {
            needsWsRelay = true;
          }
        }
      } else {
        needsWsRelay = true;
      }
    }

    if (btPeerRef.current?.audioDc?.readyState === 'open') {
      if (btPeerRef.current.audioDc.bufferedAmount < 4096) {
        try {
          btPeerRef.current.audioDc.send(pcm.buffer as ArrayBuffer);
          sentPacket = true;
        } catch {
          // ignore
        }
      }
    }

    if (
      transportModeRef.current === 'wifi' &&
      needsWsRelay &&
      (peersRef.current.size > 0 || connPhaseRef.current === 'connected') &&
      signalingRef.current
    ) {
      if (signalingRef.current.sendBinary(pcm.buffer.slice(0) as ArrayBuffer)) {
        sentPacket = true;
      }
    }

    if (sentPacket) {
      txPpsCounterRef.current += 1;
    }
  }, []);

  // Ensure TX AudioContext & AudioWorklet
  const ensureTxAudioGraph = useCallback(async () => {
    if (txCtxRef.current) {
      if (txCtxRef.current.state === 'suspended') {
        await txCtxRef.current.resume();
      }
      return;
    }

    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) {
      throw new Error('المتصفح لا يدعم Web Audio API');
    }

    let ctx: AudioContext;
    try {
      ctx = new AudioCtx({ latencyHint: 'interactive', sampleRate: 48000 });
    } catch {
      ctx = new AudioCtx({ latencyHint: 'interactive' });
    }

    txCtxRef.current = ctx;
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }

    const gainNode = ctx.createGain();
    gainNode.gain.value = isMicMutedRef.current ? 0 : gainPctRef.current / 100;
    txGainNodeRef.current = gainNode;

    const audioDest = ctx.createMediaStreamDestination();
    txAudioDestRef.current = audioDest;
    gainNode.connect(audioDest);

    const silentGain = ctx.createGain();
    silentGain.gain.value = 0;
    silentGain.connect(ctx.destination);

    let quantumSamples = 128;
    if (ctx.audioWorklet) {
      await ctx.audioWorklet.addModule('./worklets/sada-tx-worklet.js');
      const workletNode = new AudioWorkletNode(ctx, 'sada-tx-processor', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        channelCount: 1,
      });
      workletNode.port.onmessage = (ev) => {
        if (ev.data instanceof Float32Array) {
          handleTxPcmFrame(ev.data);
        }
      };
      gainNode.connect(workletNode);
      workletNode.connect(silentGain);
      txWorkletNodeRef.current = workletNode;
    } else {
      quantumSamples = 256;
      const scriptProc = ctx.createScriptProcessor(256, 1, 1);
      scriptProc.onaudioprocess = (ev) => {
        const ch = ev.inputBuffer.getChannelData(0);
        const copy = new Float32Array(ch.length);
        copy.set(ch);
        handleTxPcmFrame(copy);
      };
      gainNode.connect(scriptProc);
      scriptProc.connect(silentGain);
      txWorkletNodeRef.current = scriptProc;
    }

    const qMs = ((quantumSamples / ctx.sampleRate) * 1000).toFixed(2);
    setQuantumMsText(`${qMs} ms`);

    const audioTrack = audioDest.stream.getAudioTracks()[0] || null;
    if (audioTrack) {
      for (const peer of peersRef.current.values()) {
        peer.audioSender?.replaceTrack(audioTrack).catch(() => {});
      }
      btPeerRef.current?.audioSender?.replaceTrack(audioTrack).catch(() => {});
    }
  }, [handleTxPcmFrame]);

  const syncLocalVideoTrackToPeers = useCallback((track: MediaStreamTrack | null) => {
    for (const peer of peersRef.current.values()) {
      peer.videoSender?.replaceTrack(track).catch(() => {});
    }
    btPeerRef.current?.videoSender?.replaceTrack(track).catch(() => {});
  }, []);

  const flushPendingIce = useCallback(async (slot: PeerSlot) => {
    if (!slot.remoteDescriptionSet) return;
    while (slot.pendingIce.length > 0) {
      const cand = slot.pendingIce.shift();
      if (cand) {
        try {
          await slot.pc.addIceCandidate(cand);
        } catch {
          // ignore stale ICE
        }
      }
    }
  }, []);

  const wireDataChannel = useCallback(
    (slot: PeerSlot, dc: RTCDataChannel) => {
      if (dc.label === 'sada-audio-pcm') {
        dc.binaryType = 'arraybuffer';
        slot.audioDc = dc;
        dc.onopen = () => {
          setConnPhase('connected');
        };
        dc.onmessage = (msgEv) => {
          if (msgEv.data instanceof ArrayBuffer) {
            handleIncomingBinary(msgEv.data);
          }
        };
      } else if (dc.label === 'sada-ctrl') {
        slot.ctrlDc = dc;
        dc.onopen = () => {
          dc.send(JSON.stringify({ type: 'engine', mode: engineModeRef.current }));
          dc.send(
            JSON.stringify({
              type: 'media-state',
              camera: localCamOnRef.current,
              mic: localMicOnRef.current,
            })
          );
          if (!isHost) {
            dc.send(JSON.stringify({ type: 'ping', t: performance.now() }));
          }
        };
        dc.onmessage = (msgEv) => {
          try {
            const msg = JSON.parse(String(msgEv.data)) as {
              type?: string;
              mode?: EngineMode;
              t?: number;
              ms?: number;
              camera?: boolean;
              mic?: boolean;
            };
            if (msg.type === 'engine' && msg.mode) {
              setRemoteEngineMode(msg.mode);
              if (audioElRef.current) {
                audioElRef.current.muted = isRxMutedRef.current || msg.mode === 'raw-pcm';
              }
            } else if (msg.type === 'media-state') {
              const cam = Boolean(msg.camera);
              setRemoteCameraOn(cam);
              setRemoteMicOn(Boolean(msg.mic));
              if (!cam) clearRemoteFallbackUrl();
            } else if (msg.type === 'ping') {
              dc.send(JSON.stringify({ type: 'pong', t: msg.t }));
            } else if (msg.type === 'pong' && typeof msg.t === 'number') {
              const oneWay = Math.max(0.05, (performance.now() - msg.t) / 2);
              setRttText(`${oneWay.toFixed(2)} ms`);
              dc.send(JSON.stringify({ type: 'rtt', ms: oneWay }));
            } else if (msg.type === 'rtt' && typeof msg.ms === 'number') {
              setRttText(`${msg.ms.toFixed(2)} ms`);
            }
          } catch {
            // ignore
          }
        };
      }
    },
    [clearRemoteFallbackUrl, handleIncomingBinary, isHost]
  );

  const attachTrackListeners = useCallback((slot: PeerSlot) => {
    slot.pc.ontrack = (ev) => {
      const receiver = ev.receiver as RTCRtpReceiver & {
        playoutDelayHint?: number;
        jitterBufferTarget?: number;
      };
      if (typeof receiver.playoutDelayHint === 'number') receiver.playoutDelayHint = 0;
      if (typeof receiver.jitterBufferTarget === 'number') receiver.jitterBufferTarget = 0;

      if (ev.track.kind === 'video') {
        for (const existing of slot.remoteStream.getVideoTracks()) {
          slot.remoteStream.removeTrack(existing);
        }
        slot.remoteStream.addTrack(ev.track);
        setRemoteStream(new MediaStream(slot.remoteStream.getTracks()));
        ev.track.onunmute = () => {
          setRemoteStream(new MediaStream(slot.remoteStream.getTracks()));
        };
      } else if (ev.track.kind === 'audio') {
        for (const existing of slot.remoteStream.getAudioTracks()) {
          slot.remoteStream.removeTrack(existing);
        }
        slot.remoteStream.addTrack(ev.track);
        if (audioElRef.current) {
          audioElRef.current.srcObject = new MediaStream([ev.track]);
          audioElRef.current.muted = isRxMutedRef.current || remoteEngineRef.current === 'raw-pcm';
          audioElRef.current.play().catch(() => {});
        }
      }
    };
  }, []);

  const createFullDuplexPeer = useCallback(
    (remoteId: string, isBluetooth: boolean, sendIceFn?: (cand: RTCIceCandidateInit) => void) => {
      if (!isBluetooth) {
        const existing = peersRef.current.get(remoteId);
        if (existing) closePeerSlot(existing);
      } else if (btPeerRef.current) {
        closePeerSlot(btPeerRef.current);
      }

      const pc = new RTCPeerConnection(getRtcConfig());
      const remoteMediaStream = new MediaStream();

      const slot: PeerSlot = {
        id: remoteId,
        isBluetooth,
        pc,
        audioDc: null,
        ctrlDc: null,
        audioSender: null,
        videoSender: null,
        remoteStream: remoteMediaStream,
        remoteDescriptionSet: false,
        pendingIce: [],
      };

      if (!isBluetooth) {
        peersRef.current.set(remoteId, slot);
      } else {
        btPeerRef.current = slot;
      }

      attachTrackListeners(slot);

      pc.onicecandidate = (ev) => {
        if (ev.candidate && sendIceFn) {
          sendIceFn(ev.candidate.toJSON());
        }
      };

      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'connected') {
          setConnPhase('connected');
        } else if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
          if (!isBluetooth && peersRef.current.get(remoteId) === slot) {
            closePeerSlot(slot);
            peersRef.current.delete(remoteId);
          }
        }
      };

      if (isHost) {
        const audioTrans = pc.addTransceiver('audio', { direction: 'sendrecv' });
        const videoTrans = pc.addTransceiver('video', { direction: 'sendrecv' });
        slot.audioSender = audioTrans.sender;
        slot.videoSender = videoTrans.sender;

        const txAudioTrack = txAudioDestRef.current?.stream.getAudioTracks()[0];
        if (txAudioTrack) {
          void slot.audioSender.replaceTrack(txAudioTrack);
        }
        const txVideoTrack = localVideoStreamRef.current?.getVideoTracks()[0];
        if (txVideoTrack) {
          void slot.videoSender.replaceTrack(txVideoTrack);
        }

        const audioDc = pc.createDataChannel('sada-audio-pcm', {
          ordered: false,
          maxRetransmits: 0,
        });
        wireDataChannel(slot, audioDc);

        const ctrlDc = pc.createDataChannel('sada-ctrl', { ordered: true });
        wireDataChannel(slot, ctrlDc);
      } else {
        pc.ondatachannel = (ev) => {
          wireDataChannel(slot, ev.channel);
        };
      }

      return slot;
    },
    [attachTrackListeners, closePeerSlot, isHost, wireDataChannel]
  );

  // Signaling setup
  useEffect(() => {
    const client = createSignalingClient(
      role,
      clientId,
      (msg: SignalingMessage) => {
        if (msg.type === 'room-created') {
          setPeerCount(msg.receiverCount || 0);
        } else if (msg.type === 'peer-joined' && msg.clientId && isHost) {
          setPeerCount(msg.receiverCount ?? peersRef.current.size + 1);
          setConnPhase('connected');
          // Immediately push current camera/mic state over signaling
          client.sendRaw({
            type: 'media-state',
            camera: localCamOnRef.current,
            mic: localMicOnRef.current,
          });
          // Initiate WebRTC offer
          const slot = createFullDuplexPeer(msg.clientId, false, (cand) => {
            client.sendSignal(msg.clientId!, { type: 'ice', candidate: cand });
          });
          void slot.pc
            .createOffer()
            .then((offer) => {
              offer.sdp = optimizeOpusSdpForUltraLowLatency(offer.sdp || '');
              return slot.pc.setLocalDescription(offer);
            })
            .then(() => {
              client.sendSignal(msg.clientId!, {
                type: 'offer',
                sdp: slot.pc.localDescription?.toJSON(),
              });
            })
            .catch(() => {});
        } else if (msg.type === 'peer-left' && msg.clientId && isHost) {
          const peer = peersRef.current.get(msg.clientId);
          if (peer) {
            closePeerSlot(peer);
            peersRef.current.delete(msg.clientId);
          }
          const remaining = msg.receiverCount ?? peersRef.current.size;
          setPeerCount(remaining);
          if (remaining === 0) {
            setConnPhase('idle');
            setRemoteCameraOn(false);
            setRemoteMicOn(false);
            setRemoteStream(null);
            clearRemoteFallbackUrl();
          }
        } else if (msg.type === 'room-joined' && !isHost) {
          if (joinTimeoutRef.current) {
            clearTimeout(joinTimeoutRef.current);
            joinTimeoutRef.current = null;
          }
          activeHostIdRef.current = msg.hostId || '';
          setErrorMsg('');
          setConnPhase('connecting');
          client.sendRaw({
            type: 'media-state',
            camera: localCamOnRef.current,
            mic: localMicOnRef.current,
          });

          if (relayReadyTimerRef.current) clearTimeout(relayReadyTimerRef.current);
          relayReadyTimerRef.current = setTimeout(() => {
            setConnPhase('connected');
          }, 1200);

          if (pingIntervalRef.current) clearInterval(pingIntervalRef.current);
          const sendPing = () => {
            const now = performance.now();
            const peer = peersRef.current.get(activeHostIdRef.current);
            if (peer?.ctrlDc?.readyState === 'open') {
              peer.ctrlDc.send(JSON.stringify({ type: 'ping', t: now }));
            } else {
              client.sendRaw({ type: 'relay-ping', t: now });
            }
          };
          sendPing();
          pingIntervalRef.current = setInterval(sendPing, 1000);
        } else if (msg.type === 'signal' && msg.payload) {
          if (isHost && msg.fromId) {
            const peer = peersRef.current.get(msg.fromId);
            if (!peer) return;
            if (msg.payload.type === 'answer' && msg.payload.sdp) {
              const ans = { ...msg.payload.sdp };
              ans.sdp = optimizeOpusSdpForUltraLowLatency(ans.sdp || '');
              peer.pc
                .setRemoteDescription(new RTCSessionDescription(ans))
                .then(() => {
                  peer.remoteDescriptionSet = true;
                  return flushPendingIce(peer);
                })
                .catch(() => {});
            } else if (msg.payload.type === 'ice' && msg.payload.candidate) {
              if (peer.remoteDescriptionSet && peer.pc.remoteDescription) {
                peer.pc.addIceCandidate(msg.payload.candidate).catch(() => {});
              } else {
                peer.pendingIce.push(msg.payload.candidate);
              }
            }
          } else if (!isHost) {
            const hostId = msg.fromId || activeHostIdRef.current || 'host';
            if (msg.payload.type === 'offer' && msg.payload.sdp) {
              const slot = createFullDuplexPeer(hostId, false, (cand) => {
                client.sendSignal(hostId, { type: 'ice', candidate: cand });
              });
              const offerSdp = { ...msg.payload.sdp };
              offerSdp.sdp = optimizeOpusSdpForUltraLowLatency(offerSdp.sdp || '');
              slot.pc
                .setRemoteDescription(new RTCSessionDescription(offerSdp))
                .then(() => {
                  slot.remoteDescriptionSet = true;
                  // Attach local audio & video tracks to receiver transceivers
                  const senders = slot.pc.getSenders();
                  const vSender = senders.find((s) => s.track?.kind === 'video' || (!s.track && slot.pc.getTransceivers().find((t) => t.sender === s)?.receiver.track?.kind === 'video'));
                  const aSender = senders.find((s) => s.track?.kind === 'audio' || (!s.track && slot.pc.getTransceivers().find((t) => t.sender === s)?.receiver.track?.kind === 'audio'));
                  slot.videoSender = vSender || null;
                  slot.audioSender = aSender || null;
                  const localVidTrack = localVideoStreamRef.current?.getVideoTracks()[0];
                  if (localVidTrack && slot.videoSender) {
                    void slot.videoSender.replaceTrack(localVidTrack);
                  }
                  const localAudTrack = txAudioDestRef.current?.stream.getAudioTracks()[0];
                  if (localAudTrack && slot.audioSender) {
                    void slot.audioSender.replaceTrack(localAudTrack);
                  }
                  return flushPendingIce(slot);
                })
                .then(() => slot.pc.createAnswer())
                .then((ans) => {
                  ans.sdp = optimizeOpusSdpForUltraLowLatency(ans.sdp || '');
                  return slot.pc.setLocalDescription(ans);
                })
                .then(() => {
                  client.sendSignal(hostId, {
                    type: 'answer',
                    sdp: slot.pc.localDescription?.toJSON(),
                  });
                })
                .catch(() => {});
            } else if (msg.payload.type === 'ice' && msg.payload.candidate) {
              const peer = peersRef.current.get(hostId);
              if (peer && peer.remoteDescriptionSet && peer.pc.remoteDescription) {
                peer.pc.addIceCandidate(msg.payload.candidate).catch(() => {});
              } else if (peer) {
                peer.pendingIce.push(msg.payload.candidate);
              }
            }
          }
        } else if (msg.type === 'media-state') {
          const cam = Boolean(msg.camera);
          setRemoteCameraOn(cam);
          setRemoteMicOn(Boolean(msg.mic));
          if (!cam) clearRemoteFallbackUrl();
        } else if (msg.type === 'relay-ping' && msg.fromId && isHost) {
          client.sendRaw({ type: 'relay-pong', targetId: msg.fromId, t: msg.t });
        } else if (msg.type === 'relay-pong' && typeof msg.t === 'number' && !isHost) {
          const oneWay = Math.max(0.1, (performance.now() - msg.t) / 2);
          setRttText(`${oneWay.toFixed(2)} ms`);
          client.sendRaw({ type: 'relay-rtt', ms: oneWay });
        } else if (msg.type === 'relay-rtt' && typeof msg.ms === 'number' && isHost) {
          setRttText(`${msg.ms.toFixed(2)} ms`);
        } else if (msg.type === 'host-left' && !isHost) {
          clearTimers();
          for (const p of peersRef.current.values()) closePeerSlot(p);
          peersRef.current.clear();
          setConnPhase('idle');
          setRemoteCameraOn(false);
          setRemoteMicOn(false);
          setRemoteStream(null);
          clearRemoteFallbackUrl();
          setErrorMsg('أغلق الشخص الأول الغرفة.');
        } else if (msg.type === 'error' && msg.message) {
          clearTimers();
          setErrorMsg(msg.message);
          if (!isHost) setConnPhase('idle');
        }
      },
      (connected, label) => {
        setSignalingOk(connected);
        setSignalingLabel(label);
      },
      handleIncomingBinary
    );

    signalingRef.current = client;
    void refreshMediaDevices();

    return () => {
      clearTimers();
      for (const peer of peersRef.current.values()) closePeerSlot(peer);
      peersRef.current.clear();
      if (btPeerRef.current) {
        closePeerSlot(btPeerRef.current);
        btPeerRef.current = null;
      }
      if (testCamIntervalRef.current) clearInterval(testCamIntervalRef.current);
      if (relayVideoIntervalRef.current) clearInterval(relayVideoIntervalRef.current);
      if (txOscRef.current) {
        try {
          txOscRef.current.stop();
          txOscRef.current.disconnect();
        } catch {
          // ignore
        }
      }
      txStreamRef.current?.getTracks().forEach((t) => t.stop());
      localVideoStreamRef.current?.getTracks().forEach((t) => t.stop());
      if (txCtxRef.current && txCtxRef.current.state !== 'closed') {
        txCtxRef.current.close().catch(() => {});
      }
      if (rxCtxRef.current && rxCtxRef.current.state !== 'closed') {
        rxCtxRef.current.close().catch(() => {});
      }
      clearRemoteFallbackUrl();
      client.destroy();
    };
  }, [
    clearRemoteFallbackUrl,
    clearTimers,
    clientId,
    closePeerSlot,
    createFullDuplexPeer,
    flushPendingIce,
    handleIncomingBinary,
    isHost,
    refreshMediaDevices,
    role,
  ]);

  // Host publishes room automatically
  useEffect(() => {
    if (!isHost) return;
    for (const peer of peersRef.current.values()) closePeerSlot(peer);
    peersRef.current.clear();
    setPeerCount(0);
    setConnPhase('idle');
    setRttText('-- ms');
    setRemoteCameraOn(false);
    setRemoteMicOn(false);
    setRemoteStream(null);
    clearRemoteFallbackUrl();
    signalingRef.current?.joinOrCreate(roomCode);
  }, [roomCode, isHost, closePeerSlot, clearRemoteFallbackUrl]);

  // Sync engine mode
  useEffect(() => {
    for (const peer of peersRef.current.values()) {
      if (peer.ctrlDc?.readyState === 'open') {
        peer.ctrlDc.send(JSON.stringify({ type: 'engine', mode: engineMode }));
      }
    }
    if (btPeerRef.current?.ctrlDc?.readyState === 'open') {
      btPeerRef.current.ctrlDc.send(JSON.stringify({ type: 'engine', mode: engineMode }));
    }
  }, [engineMode]);

  // SDV1 JPEG Video Fallback Loop (only when local camera is on, peer is connected, and native WebRTC ICE is NOT connected)
  const isConnected = isHost ? peerCount > 0 || connPhase === 'connected' : connPhase === 'connected';
  const isLocalCameraActive = isCamActive || isTestCamActive;

  useEffect(() => {
    if (relayVideoIntervalRef.current) {
      clearInterval(relayVideoIntervalRef.current);
      relayVideoIntervalRef.current = null;
    }
    if (!isLocalCameraActive || !isConnected || !localVideoStream) {
      return;
    }

    if (!relayEncodeCanvasRef.current) {
      const c = document.createElement('canvas');
      c.width = 400;
      c.height = 225;
      relayEncodeCanvasRef.current = c;
    }
    if (!relaySourceVideoRef.current) {
      const v = document.createElement('video');
      v.muted = true;
      v.playsInline = true;
      relaySourceVideoRef.current = v;
    }
    const srcVid = relaySourceVideoRef.current;
    srcVid.srcObject = localVideoStream;
    srcVid.play().catch(() => {});

    relayVideoIntervalRef.current = setInterval(() => {
      if (relayBusyRef.current) return;

      // Yield to native WebRTC UDP video whenever any peer connection reaches connected
      for (const peer of peersRef.current.values()) {
        if (peer.pc.connectionState === 'connected') return;
      }

      const canvas = relayEncodeCanvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      if (isTestCamActive && testCamCanvasRef.current) {
        ctx.drawImage(testCamCanvasRef.current, 0, 0, canvas.width, canvas.height);
      } else if (srcVid.videoWidth > 0) {
        ctx.drawImage(srcVid, 0, 0, canvas.width, canvas.height);
      } else {
        return;
      }

      relayBusyRef.current = true;
      canvas.toBlob(
        async (blob) => {
          try {
            if (!blob) return;
            const buf = await blob.arrayBuffer();
            const pkt = encodeVideoRelayPacket(new Uint8Array(buf));
            let sentViaDc = false;
            for (const peer of peersRef.current.values()) {
              if (peer.audioDc?.readyState === 'open' && peer.audioDc.bufferedAmount < 65536) {
                peer.audioDc.send(pkt);
                sentViaDc = true;
              }
            }
            if (!sentViaDc && transportModeRef.current === 'wifi') {
              signalingRef.current?.sendBinary(pkt);
            }
          } catch {
            // ignore frame encode errors
          } finally {
            relayBusyRef.current = false;
          }
        },
        'image/jpeg',
        0.52
      );
    }, 125);

    return () => {
      if (relayVideoIntervalRef.current) {
        clearInterval(relayVideoIntervalRef.current);
        relayVideoIntervalRef.current = null;
      }
      relayBusyRef.current = false;
    };
  }, [isLocalCameraActive, isConnected, isTestCamActive, localVideoStream]);

  // Audio source controls (TX)
  const stopAudioSources = useCallback(() => {
    if (txOscRef.current) {
      try {
        txOscRef.current.stop();
        txOscRef.current.disconnect();
      } catch {
        // ignore
      }
      txOscRef.current = null;
    }
    if (txStreamRef.current) {
      txStreamRef.current.getTracks().forEach((t) => t.stop());
      txStreamRef.current = null;
    }
    txSamplesRef.current = new Float32Array(256);
    setIsMicActive(false);
    setIsToneActive(false);
  }, []);

  const handleToggleMic = async () => {
    setErrorMsg('');
    if (isMicActive) {
      stopAudioSources();
      return;
    }
    stopAudioSources();
    if (!navigator.mediaDevices?.getUserMedia) {
      setErrorMsg('الوصول للميكروفون يتطلب HTTPS أو localhost. يمكنك تجربة نغمة الفحص 440Hz.');
      return;
    }
    try {
      await ensureTxAudioGraph();
      await ensureRxAudioEngine().catch(() => {});
      const audioConstraints: MediaTrackConstraints = {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 1,
        sampleRate: 48000,
        ...(selectedMicId ? { deviceId: { exact: selectedMicId } } : {}),
      };
      (audioConstraints as MediaTrackConstraints & { latency?: number }).latency = 0;
      const stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints });
      txStreamRef.current = stream;
      if (txCtxRef.current && txGainNodeRef.current) {
        const src = txCtxRef.current.createMediaStreamSource(stream);
        src.connect(txGainNodeRef.current);
      }
      setIsMicActive(true);
      await refreshMediaDevices();
    } catch (err) {
      const e = err as Error;
      setErrorMsg(`تعذر تشغيل الميكروفون: ${e?.message || 'تحقق من الإذن'}. يمكنك تجربة نغمة الفحص.`);
    }
  };

  const handleToggleTone = async () => {
    setErrorMsg('');
    if (isToneActive) {
      stopAudioSources();
      return;
    }
    stopAudioSources();
    try {
      await ensureTxAudioGraph();
      await ensureRxAudioEngine().catch(() => {});
      const ctx = txCtxRef.current;
      const gainNode = txGainNodeRef.current;
      if (!ctx || !gainNode) return;

      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.value = isHost ? 440 : 523.25;
      const oscTrim = ctx.createGain();
      oscTrim.gain.value = 0.16;
      osc.connect(oscTrim);
      oscTrim.connect(gainNode);
      osc.start();

      txOscRef.current = osc;
      setIsToneActive(true);
    } catch (err) {
      const e = err as Error;
      setErrorMsg(`تعذر توليد نغمة الفحص: ${e?.message || 'خطأ في محرك الصوت'}`);
    }
  };

  // Camera controls (Real Camera + Studio Test Camera)
  const stopVideoSources = useCallback(() => {
    if (testCamIntervalRef.current) {
      clearInterval(testCamIntervalRef.current);
      testCamIntervalRef.current = null;
    }
    if (localVideoStreamRef.current) {
      localVideoStreamRef.current.getTracks().forEach((t) => t.stop());
      localVideoStreamRef.current = null;
    }
    syncLocalVideoTrackToPeers(null);
    setLocalVideoStream(null);
    setIsCamActive(false);
    setIsTestCamActive(false);
  }, [syncLocalVideoTrackToPeers]);

  const startRealCamera = async (camIdOverride?: string, facingOverride?: 'user' | 'environment') => {
    setErrorMsg('');
    stopVideoSources();
    if (!navigator.mediaDevices?.getUserMedia) {
      setErrorMsg('الوصول للكاميرا يتطلب HTTPS أو localhost. يمكنك تجربة كاميرا الفحص.');
      return;
    }
    try {
      const camId = camIdOverride !== undefined ? camIdOverride : selectedCamId;
      const facing = facingOverride || facingMode;
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          width: { ideal: 1280 },
          height: { ideal: 720 },
          frameRate: { ideal: 30 },
          ...(camId ? { deviceId: { exact: camId } } : { facingMode: facing }),
        },
      });
      localVideoStreamRef.current = stream;
      setLocalVideoStream(stream);
      setIsCamActive(true);
      const track = stream.getVideoTracks()[0] || null;
      syncLocalVideoTrackToPeers(track);
      await refreshMediaDevices();
    } catch (err) {
      const e = err as Error;
      setErrorMsg(`تعذر تشغيل الكاميرا: ${e?.message || 'لا توجد كاميرا أو تم رفض الإذن'}. يمكنك تجربة كاميرا الفحص.`);
    }
  };

  const handleToggleCamera = async () => {
    if (isCamActive) {
      stopVideoSources();
      return;
    }
    await startRealCamera();
  };

  const handleFlipCamera = async () => {
    const nextFacing = facingMode === 'user' ? 'environment' : 'user';
    setFacingMode(nextFacing);
    setSelectedCamId('');
    if (isCamActive) {
      await startRealCamera('', nextFacing);
    }
  };

  const handleToggleTestCamera = () => {
    setErrorMsg('');
    if (isTestCamActive) {
      stopVideoSources();
      return;
    }
    stopVideoSources();

    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 360;
    testCamCanvasRef.current = canvas;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let frame = 0;
    const drawFrame = () => {
      frame += 1;
      const t = frame * 0.08;

      const grad = ctx.createLinearGradient(0, 0, canvas.width, canvas.height);
      grad.addColorStop(0, isHost ? '#0A192F' : '#1E150A');
      grad.addColorStop(1, '#080B10');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      // Subtle grid
      ctx.strokeStyle = isHost ? 'rgba(34, 211, 238, 0.12)' : 'rgba(251, 191, 36, 0.12)';
      ctx.lineWidth = 1;
      for (let x = 0; x <= canvas.width; x += 40) {
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, canvas.height);
        ctx.stroke();
      }
      for (let y = 0; y <= canvas.height; y += 40) {
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(canvas.width, y);
        ctx.stroke();
      }

      // Moving studio radar ring
      const cx = canvas.width / 2 + Math.cos(t) * 90;
      const cy = canvas.height / 2 + Math.sin(t * 1.3) * 40;
      ctx.beginPath();
      ctx.arc(cx, cy, 42, 0, Math.PI * 2);
      ctx.strokeStyle = isHost ? '#22d3ee' : '#fbbf24';
      ctx.lineWidth = 3;
      ctx.stroke();

      ctx.fillStyle = '#f8fafc';
      ctx.font = 'bold 26px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(localLabel, canvas.width / 2, canvas.height / 2 - 8);

      ctx.fillStyle = isHost ? '#22d3ee' : '#fbbf24';
      ctx.font = '600 15px monospace';
      ctx.fillText(`STUDIO CAM · FRAME ${frame}`, canvas.width / 2, canvas.height / 2 + 24);
    };

    // Draw frame 0 synchronously so captureStream immediately holds active dimensions
    drawFrame();
    const stream = canvas.captureStream(30);
    testCamIntervalRef.current = setInterval(drawFrame, 50);

    localVideoStreamRef.current = stream;
    setLocalVideoStream(stream);
    setIsTestCamActive(true);
    const track = stream.getVideoTracks()[0] || null;
    syncLocalVideoTrackToPeers(track);
  };

  // Receiver room actions
  const handleJoinSubmit = async (ev?: FormEvent) => {
    if (ev) ev.preventDefault();
    setErrorMsg('');
    const code = normalizeRoomCode(roomInput);
    setRoomInput(code);

    if (!isValidRoomCode(code)) {
      setErrorMsg('يرجى إدخال رمز غرفة صحيح مكوّن من 4 إلى 12 حرفاً أو رقماً.');
      return;
    }

    try {
      await ensureRxAudioEngine();
    } catch (err) {
      const e = err as Error;
      setErrorMsg(`تعذر تهيئة مخرج الصوت في جهازك: ${e?.message || 'خطأ في محرك الصوت'}`);
      return;
    }

    setConnPhase('searching');
    clearTimers();

    joinTimeoutRef.current = setTimeout(() => {
      if (connPhaseRef.current === 'searching') {
        setConnPhase('idle');
        setErrorMsg('انتهت مهلة البحث عن الغرفة. تأكد من فتح صفحة الشخص الأول أو أن الجهازين على نفس الشبكة.');
      }
    }, 5500);

    signalingRef.current?.joinOrCreate(code);
  };

  const handleDisconnectReceiver = () => {
    clearTimers();
    for (const p of peersRef.current.values()) closePeerSlot(p);
    peersRef.current.clear();
    signalingRef.current?.leave();
    if (audioElRef.current) audioElRef.current.srcObject = null;
    const node = rxWorkletNodeRef.current;
    if (node && 'port' in node) node.port.postMessage({ type: 'reset' });
    rxSamplesRef.current = new Float32Array(256);
    rxPktCounterRef.current = 0;
    setRxPkt(0);
    setRttText('-- ms');
    setConnPhase('idle');
    setRemoteCameraOn(false);
    setRemoteMicOn(false);
    setRemoteStream(null);
    clearRemoteFallbackUrl();
  };

  const handleTestSpeaker = async () => {
    try {
      await ensureRxAudioEngine();
      const ctx = rxCtxRef.current;
      const gainNode = rxGainNodeRef.current;
      if (!ctx || !gainNode) return;
      const osc = ctx.createOscillator();
      const env = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = 523.25;
      env.gain.setValueAtTime(0.001, ctx.currentTime);
      env.gain.exponentialRampToValueAtTime(0.18, ctx.currentTime + 0.02);
      env.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.35);
      osc.connect(env);
      env.connect(gainNode);
      osc.start();
      osc.stop(ctx.currentTime + 0.36);
    } catch (err) {
      const e = err as Error;
      setErrorMsg(`تعذر اختبار السماعة: ${e?.message || 'خطأ'}`);
    }
  };

  // Bluetooth tools
  const handleScanBluetooth = async () => {
    setBtStatus('جاري البحث عن أجهزة بلوتوث قريبة...');
    const res = await scanNearbyBluetoothDevice();
    setBtStatus(res.message);
  };

  const handleCreateBtOffer = async () => {
    try {
      setBtStatusBadge('جاري التوليد...');
      await ensureRxAudioEngine().catch(() => {});
      const slot = createFullDuplexPeer('bt-direct', true);
      const offer = await slot.pc.createOffer();
      offer.sdp = optimizeOpusSdpForUltraLowLatency(offer.sdp || '');
      await slot.pc.setLocalDescription(offer);

      await new Promise<void>((resolve) => {
        if (slot.pc.iceGatheringState === 'complete') {
          resolve();
          return;
        }
        const timer = setTimeout(resolve, 1800);
        slot.pc.onicegatheringstatechange = () => {
          if (slot.pc.iceGatheringState === 'complete') {
            clearTimeout(timer);
            resolve();
          }
        };
      });

      if (slot.pc.localDescription) {
        setBtOfferToken(encodeSdpToken(slot.pc.localDescription.toJSON()));
        setBtStatusBadge('انسخ الرمز للشخص الثاني ثم الصق ردّه');
      }
    } catch (err) {
      const e = err as Error;
      setBtStatusBadge(`خطأ: ${e?.message || 'تعذر إنشاء رمز الاقتران'}`);
    }
  };

  const handleApplyBtAnswer = async () => {
    try {
      const peer = btPeerRef.current;
      if (!peer) {
        setBtStatusBadge('أنشئ رمز العرض أولاً');
        return;
      }
      const desc = decodeSdpToken(btAnswerInput);
      await peer.pc.setRemoteDescription(new RTCSessionDescription(desc));
      peer.remoteDescriptionSet = true;
      setConnPhase('connected');
      setPeerCount(1);
      setBtStatusBadge('تم الربط المباشر عبر البلوتوث/الشبكة المحلية');
    } catch (err) {
      const e = err as Error;
      setBtStatusBadge(`فشل تطبيق الرد: ${e?.message || 'رمز غير صالح'}`);
    }
  };

  const handleAcceptBtOffer = async () => {
    try {
      setErrorMsg('');
      await ensureRxAudioEngine();
      const offerDesc = decodeSdpToken(btOfferInput);
      const slot = createFullDuplexPeer('bt-direct', true);
      await slot.pc.setRemoteDescription(new RTCSessionDescription(offerDesc));
      slot.remoteDescriptionSet = true;
      const answer = await slot.pc.createAnswer();
      answer.sdp = optimizeOpusSdpForUltraLowLatency(answer.sdp || '');
      await slot.pc.setLocalDescription(answer);

      await new Promise<void>((resolve) => {
        if (slot.pc.iceGatheringState === 'complete') {
          resolve();
          return;
        }
        const timer = setTimeout(resolve, 1800);
        slot.pc.onicegatheringstatechange = () => {
          if (slot.pc.iceGatheringState === 'complete') {
            clearTimeout(timer);
            resolve();
          }
        };
      });

      if (slot.pc.localDescription) {
        setBtAnswerToken(encodeSdpToken(slot.pc.localDescription.toJSON()));
        setConnPhase('connecting');
      }
    } catch (err) {
      const e = err as Error;
      setErrorMsg(`فشل قراءة رمز الاقتران: ${e?.message || 'تأكد من نسخ الرمز كاملاً'}`);
    }
  };

  // Telemetry second ticks
  const handleTxTick = useCallback(() => {
    setTxPps(txPpsCounterRef.current);
    txPpsCounterRef.current = 0;
  }, []);

  const handleRxTick = useCallback(() => {
    setRxPkt(rxPktCounterRef.current);
  }, []);

  const handleCopyCode = () => {
    navigator.clipboard?.writeText(roomCode).catch(() => {});
    setCopiedCode(true);
    setTimeout(() => setCopiedCode(false), 1600);
  };

  const handleCopyLink = () => {
    navigator.clipboard?.writeText(joinUrl).catch(() => {});
    setCopiedLink(true);
    setTimeout(() => setCopiedLink(false), 1800);
  };

  const bufferDelayMs = ((jitterFrames * 128) / 48).toFixed(1);

  return (
    <section
      aria-label={`منصة ${localLabel}`}
      className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start"
    >
      {/* Control Column (Left on LTR, Right on RTL) */}
      <div className="lg:col-span-5 flex flex-col gap-5">
        {/* 1. Connection Card */}
        {transportMode === 'wifi' ? (
          isHost ? (
            <div className="bg-[#10151E] border border-[#1E2838] rounded-xl p-5 flex flex-col gap-4">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-sm font-semibold text-slate-200">
                  <Wifi className="w-4 h-4 text-cyan-400" />
                  <span>غرفة {localLabel} (واي فاي)</span>
                </div>
                <span
                  data-testid="p1-signaling-badge"
                  className={`text-xs font-medium ${signalingOk ? 'text-emerald-400' : 'text-amber-400'}`}
                >
                  {signalingLabel}
                </span>
              </div>

              <div className="bg-[#080B10] border border-[#233044] rounded-xl p-4 flex flex-col gap-3">
                <div className="flex items-center justify-between text-xs text-slate-400">
                  <span>رمز الغرفة (أدخله لدى {remoteLabel})</span>
                  <span>
                    المتصلون: <strong className="text-cyan-400 font-mono-tabular">{peerCount}</strong>
                  </span>
                </div>

                <div className="flex items-center justify-between gap-3">
                  <div
                    data-testid="room-code-display"
                    dir="ltr"
                    className="font-mono-tabular text-3xl sm:text-4xl font-bold tracking-[0.22em] text-cyan-400 select-all"
                  >
                    {roomCode}
                  </div>
                  <button
                    type="button"
                    onClick={() => setRoomCode(generateRoomCode(6))}
                    title="توليد رمز غرفة جديد"
                    className="px-3 py-2 rounded-lg bg-[#161E2B] hover:bg-[#1E2838] border border-[#2B384E] text-xs font-medium text-slate-200 flex items-center gap-1.5 transition cursor-pointer shrink-0"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    <span>تحديث</span>
                  </button>
                </div>

                <div className="flex flex-wrap gap-2 pt-1">
                  <button
                    type="button"
                    onClick={handleCopyCode}
                    className="flex-1 min-w-[120px] px-3 py-2 rounded-lg bg-[#161E2B] hover:bg-[#1E2838] border border-[#2B384E] text-xs font-medium text-slate-200 flex items-center justify-center gap-1.5 transition cursor-pointer"
                  >
                    {copiedCode ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5 text-cyan-400" />}
                    <span>{copiedCode ? 'تم النسخ' : 'نسخ الرمز'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleCopyLink}
                    className="flex-1 min-w-[130px] px-3 py-2 rounded-lg bg-cyan-500/15 hover:bg-cyan-500/25 border border-cyan-500/30 text-xs font-medium text-cyan-300 flex items-center justify-center gap-1.5 transition cursor-pointer"
                  >
                    <Radio className="w-3.5 h-3.5" />
                    <span>{copiedLink ? 'تم نسخ الرابط' : 'نسخ رابط الانضمام'}</span>
                  </button>
                </div>

                <RoomQrCode joinUrl={joinUrl} />

                {isDevSandboxHost && (
                  <p className="text-[11px] leading-relaxed text-amber-300/90 bg-amber-500/10 border border-amber-500/25 rounded-lg px-3 py-2">
                    ملاحظة: رابط المعاينة الحالي يتطلب تسجيل الدخول في الجهاز الثاني. استخدم زر
                    «مشاركة التطبيق» (Shared App URL) ليتمكن أي هاتف آخر من الانضمام مباشرة.
                  </p>
                )}
              </div>
            </div>
          ) : (
            <form
              onSubmit={handleJoinSubmit}
              className="bg-[#10151E] border border-[#1E2838] rounded-xl p-5 flex flex-col gap-4"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-sm font-semibold text-slate-200">
                  <Wifi className="w-4 h-4 text-amber-400" />
                  <span>اتصال {localLabel} بالغرفة (واي فاي)</span>
                </div>
                <span className={`text-xs font-medium ${signalingOk ? 'text-emerald-400' : 'text-amber-400'}`}>
                  {signalingLabel}
                </span>
              </div>

              <div className="bg-[#080B10] border border-[#233044] rounded-xl p-4 flex flex-col gap-3">
                <label htmlFor="rxRoomInput" className="text-xs text-slate-400">
                  أدخل رمز الغرفة المعروض لدى {remoteLabel}
                </label>
                <input
                  id="rxRoomInput"
                  data-testid="rx-room-input"
                  type="text"
                  dir="ltr"
                  maxLength={12}
                  value={roomInput}
                  onChange={(e) => setRoomInput(normalizeRoomCode(e.target.value))}
                  placeholder="مثال: A7K92M"
                  className="w-full bg-[#06080C] border border-[#2B384E] rounded-xl px-4 py-3 text-center font-mono-tabular text-2xl font-bold tracking-[0.22em] text-amber-400 uppercase focus:outline-none focus:border-amber-400"
                />

                <div className="flex gap-2">
                  <button
                    type="submit"
                    data-testid="rx-join-btn"
                    disabled={connPhase === 'searching'}
                    className="flex-1 py-3 px-4 rounded-xl bg-amber-400 hover:bg-amber-300 disabled:opacity-60 text-slate-950 text-sm font-bold flex items-center justify-center gap-2 transition cursor-pointer"
                  >
                    <Link2 className="w-4 h-4" />
                    <span>{connPhase === 'searching' ? 'جاري الاتصال...' : 'اتصال فوري'}</span>
                  </button>
                  <button
                    type="button"
                    data-testid="rx-disconnect-btn"
                    onClick={handleDisconnectReceiver}
                    disabled={connPhase === 'idle'}
                    title="قطع الاتصال"
                    className="px-4 py-3 rounded-xl bg-[#161E2B] hover:bg-[#1E2838] disabled:opacity-40 border border-[#2B384E] text-xs font-semibold text-slate-200 flex items-center justify-center gap-1.5 transition cursor-pointer"
                  >
                    <Unplug className="w-4 h-4" />
                    <span>قطع</span>
                  </button>
                </div>
              </div>
            </form>
          )
        ) : (
          <div className="bg-[#10151E] border border-[#1E2838] rounded-xl p-5 flex flex-col gap-4">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-sm font-semibold text-slate-200">
                <Bluetooth className="w-4 h-4 text-sky-400" />
                <span>اتصال البلوتوث المباشر — {localLabel}</span>
              </div>
              <span className="text-xs font-medium text-sky-400">Direct PAN</span>
            </div>

            <div className="bg-[#080B10] border border-[#233044] rounded-xl p-4 flex flex-col gap-3">
              <button
                type="button"
                onClick={handleScanBluetooth}
                className="w-full py-2.5 px-4 rounded-lg bg-sky-500/15 hover:bg-sky-500/25 border border-sky-500/40 text-sky-300 text-sm font-semibold flex items-center justify-center gap-2 transition cursor-pointer"
              >
                <Bluetooth className="w-4 h-4" />
                <span>البحث عن أجهزة بلوتوث قريبة</span>
              </button>
              <p className="text-xs text-slate-400 leading-relaxed">{btStatus}</p>

              {isHost ? (
                <div className="pt-3 border-t border-[#1E2838] flex flex-col gap-2.5">
                  <div className="flex items-center justify-between text-xs text-slate-300 font-medium">
                    <span>الاقتران المباشر (بدون إنترنت)</span>
                    <button
                      type="button"
                      onClick={handleCreateBtOffer}
                      className="text-cyan-400 hover:text-cyan-300 underline cursor-pointer"
                    >
                      1. إنشاء رمز العرض
                    </button>
                  </div>
                  <textarea
                    value={btOfferToken}
                    readOnly
                    rows={2}
                    dir="auto"
                    placeholder="سيظهر رمز الاقتران هنا..."
                    className="w-full bg-[#06080C] border border-[#1E2838] rounded-lg p-2 text-[11px] font-mono text-slate-300 resize-none focus:outline-none"
                  />
                  <div className="flex gap-2">
                    <input
                      type="text"
                      dir="auto"
                      value={btAnswerInput}
                      onChange={(e) => setBtAnswerInput(e.target.value)}
                      placeholder="2. الصق رمز الرد القادم من الشخص الثاني..."
                      className="flex-1 min-w-0 bg-[#06080C] border border-[#1E2838] rounded-lg px-3 py-1.5 text-xs font-mono text-slate-200 focus:outline-none focus:border-sky-500"
                    />
                    <button
                      type="button"
                      onClick={handleApplyBtAnswer}
                      className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-xs font-semibold text-white transition cursor-pointer shrink-0"
                    >
                      ربط
                    </button>
                  </div>
                  {btStatusBadge && <p className="text-xs text-emerald-400">{btStatusBadge}</p>}
                </div>
              ) : (
                <div className="pt-3 border-t border-[#1E2838] flex flex-col gap-2.5">
                  <label className="text-xs text-slate-300 font-medium">
                    1. الصق رمز العرض القادم من {remoteLabel}:
                  </label>
                  <input
                    type="text"
                    dir="auto"
                    value={btOfferInput}
                    onChange={(e) => setBtOfferInput(e.target.value)}
                    placeholder="الصق الرمز هنا..."
                    className="w-full bg-[#06080C] border border-[#1E2838] rounded-lg px-3 py-2 text-xs font-mono text-slate-200 focus:outline-none focus:border-sky-500"
                  />
                  <button
                    type="button"
                    onClick={handleAcceptBtOffer}
                    className="w-full py-2.5 px-4 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold transition cursor-pointer"
                  >
                    2. قبول الاتصال وتوليد رمز الرد
                  </button>
                  <textarea
                    value={btAnswerToken}
                    readOnly
                    rows={2}
                    dir="auto"
                    placeholder="انسخ رمز الرد وألصقه لدى الشخص الأول..."
                    className="w-full bg-[#06080C] border border-[#1E2838] rounded-lg p-2 text-[11px] font-mono text-slate-300 resize-none focus:outline-none"
                  />
                </div>
              )}
            </div>
          </div>
        )}

        {/* 2. Camera & Microphone Full-Duplex Controls */}
        <div className="bg-[#10151E] border border-[#1E2838] rounded-xl p-5 flex flex-col gap-4">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-slate-200">
              الكاميرا والميكروفون ({localLabel})
            </h2>
            {(isLocalCameraActive || localMicOnRef.current) && (
              <span className="text-xs font-semibold text-emerald-400">بث مباشر نشط</span>
            )}
          </div>

          {/* Camera selector + flip */}
          <div className="flex items-end gap-2">
            <div className="flex-1 flex flex-col gap-1.5">
              <label htmlFor={`camSelect-${role}`} className="text-xs text-slate-400">
                جهاز الكاميرا
              </label>
              <select
                id={`camSelect-${role}`}
                value={selectedCamId}
                onChange={(e) => {
                  const id = e.target.value;
                  setSelectedCamId(id);
                  if (isCamActive) void startRealCamera(id, facingMode);
                }}
                className="bg-[#080B10] border border-[#233044] rounded-lg px-3 py-2 text-xs text-slate-200 focus:outline-none focus:border-cyan-500"
              >
                <option value="">الكاميرا الافتراضية ({facingMode === 'user' ? 'أمامية' : 'خلفية'})</option>
                {camDevices.map((d, i) => (
                  <option key={d.deviceId} value={d.deviceId}>
                    {d.label || `كاميرا ${i + 1}`}
                  </option>
                ))}
              </select>
            </div>
            <button
              type="button"
              data-testid={`flip-cam-btn-${role}`}
              onClick={handleFlipCamera}
              title="تبديل الكاميرا الأمامية / الخلفية"
              className="px-3 py-2 rounded-lg bg-[#080B10] hover:bg-[#161E2B] border border-[#233044] text-xs text-slate-200 flex items-center gap-1.5 transition cursor-pointer shrink-0"
            >
              <SwitchCamera className="w-4 h-4 text-cyan-400" />
              <span>قلب</span>
            </button>
          </div>

          {/* Camera action buttons */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <button
              type="button"
              data-testid={`toggle-cam-btn-${role}`}
              onClick={handleToggleCamera}
              className={`py-2.5 px-3 rounded-xl text-xs sm:text-sm font-bold flex items-center justify-center gap-2 transition cursor-pointer ${
                isCamActive
                  ? 'bg-rose-600 hover:bg-rose-500 text-white'
                  : 'bg-[#161E2B] hover:bg-[#1E2838] border border-[#2B384E] text-slate-100'
              }`}
            >
              {isCamActive ? <CameraOff className="w-4 h-4" /> : <Camera className="w-4 h-4 text-cyan-400" />}
              <span>{isCamActive ? 'إيقاف الكاميرا' : 'تشغيل الكاميرا'}</span>
            </button>

            <button
              type="button"
              data-testid={`toggle-test-cam-btn-${role}`}
              onClick={handleToggleTestCamera}
              className={`py-2.5 px-3 rounded-xl border text-xs font-semibold flex items-center justify-center gap-1.5 transition cursor-pointer ${
                isTestCamActive
                  ? 'bg-emerald-500/20 border-emerald-500/50 text-emerald-300'
                  : 'bg-[#080B10] hover:bg-[#161E2B] border-[#233044] text-slate-300'
              }`}
            >
              <Video className="w-4 h-4" />
              <span>{isTestCamActive ? 'إيقاف كاميرا الفحص' : 'كاميرا فحص الاستوديو'}</span>
            </button>
          </div>

          {/* Mic selector + protocol */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2 border-t border-[#1E2838]">
            <div className="flex flex-col gap-1.5">
              <label htmlFor={`micSelect-${role}`} className="text-xs text-slate-400">
                جهاز الميكروفون
              </label>
              <select
                id={`micSelect-${role}`}
                value={selectedMicId}
                onChange={(e) => setSelectedMicId(e.target.value)}
                className="bg-[#080B10] border border-[#233044] rounded-lg px-3 py-2 text-xs text-slate-200 focus:outline-none focus:border-cyan-500"
              >
                <option value="">الميكروفون الافتراضي للنظام</option>
                {micDevices.map((d, i) => (
                  <option key={d.deviceId} value={d.deviceId}>
                    {d.label || `ميكروفون ${i + 1}`}
                  </option>
                ))}
              </select>
            </div>

            <div className="flex flex-col gap-1.5">
              <label htmlFor={`txProto-${role}`} className="text-xs text-slate-400">
                بروتوكول الصوت
              </label>
              <select
                id={`txProto-${role}`}
                value={engineMode}
                onChange={(e) => setEngineMode(e.target.value as EngineMode)}
                className="bg-[#080B10] border border-[#233044] rounded-lg px-3 py-2 text-xs text-slate-200 focus:outline-none focus:border-cyan-500"
              >
                <option value="raw-pcm">PCM خام 128 عينة (2.6ms)</option>
                <option value="opus-ull">WebRTC Opus منخفض الكمون</option>
              </select>
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between text-xs">
              <span className="text-slate-400">حساسية الميكروفون (Input Gain)</span>
              <span dir="ltr" className="font-mono-tabular text-cyan-400 font-semibold">
                {gainPct}%
              </span>
            </div>
            <input
              type="range"
              min={0}
              max={200}
              step={5}
              value={gainPct}
              onChange={(e) => {
                const v = Number(e.target.value);
                setGainPct(v);
                applyTxGain(v, isMicMuted);
              }}
              className="w-full accent-cyan-400 cursor-pointer"
            />
          </div>

          {/* Mic action buttons */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <button
              type="button"
              data-testid={`toggle-mic-btn-${role}`}
              onClick={handleToggleMic}
              className={`py-2.5 px-3 rounded-xl text-xs sm:text-sm font-bold flex items-center justify-center gap-2 transition cursor-pointer ${
                isMicActive
                  ? 'bg-rose-600 hover:bg-rose-500 text-white'
                  : accentColor === 'cyan'
                  ? 'bg-cyan-500 hover:bg-cyan-400 text-slate-950'
                  : 'bg-amber-400 hover:bg-amber-300 text-slate-950'
              }`}
            >
              {isMicActive ? <MicOff className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
              <span>{isMicActive ? 'إيقاف الميكروفون' : 'تشغيل الميكروفون'}</span>
            </button>

            <button
              type="button"
              data-testid={`mute-mic-btn-${role}`}
              onClick={() => {
                const next = !isMicMuted;
                setIsMicMuted(next);
                applyTxGain(gainPct, next);
              }}
              className={`py-2.5 px-3 rounded-xl border text-xs font-semibold flex items-center justify-center gap-1.5 transition cursor-pointer ${
                isMicMuted
                  ? 'bg-amber-500/20 border-amber-500/50 text-amber-300'
                  : 'bg-[#161E2B] hover:bg-[#1E2838] border-[#2B384E] text-slate-200'
              }`}
            >
              {isMicMuted ? <MicOff className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
              <span>{isMicMuted ? 'إلغاء كتم المايك' : 'كتم المايك مؤقتاً'}</span>
            </button>
          </div>

          <button
            type="button"
            data-testid={`toggle-tone-btn-${role}`}
            onClick={handleToggleTone}
            className={`w-full py-2 px-3 rounded-lg border text-xs font-medium flex items-center justify-center gap-2 transition cursor-pointer ${
              isToneActive
                ? 'bg-amber-500/20 hover:bg-amber-500/30 border-amber-500/50 text-amber-300'
                : 'bg-[#080B10] hover:bg-[#161E2B] border-[#233044] text-slate-300'
            }`}
          >
            {isToneActive ? <Square className="w-3.5 h-3.5" /> : <Activity className="w-3.5 h-3.5 text-amber-400" />}
            <span>
              {isToneActive
                ? 'إيقاف نغمة الفحص الصوتية'
                : `بث نغمة فحص (${isHost ? '440Hz' : '523Hz'}) لاختبار صوت ${remoteLabel}`}
            </span>
          </button>

          {/* Speaker output controls */}
          <div className="pt-3 border-t border-[#1E2838] flex flex-col gap-3">
            <div className="flex items-center justify-between text-xs">
              <span className="text-slate-400">صوت السماعة الوارد من {remoteLabel}</span>
              <span dir="ltr" className="font-mono-tabular text-amber-400 font-semibold">
                {volumePct}%
              </span>
            </div>
            <input
              type="range"
              min={0}
              max={150}
              step={5}
              value={volumePct}
              onChange={(e) => {
                const v = Number(e.target.value);
                setVolumePct(v);
                applyRxVolume(v, isRxMuted);
              }}
              className="w-full accent-amber-400 cursor-pointer"
            />

            <div className="flex items-center justify-between text-xs">
              <span className="text-slate-400">مخزن التقطّع (0 للإخراج الفوري)</span>
              <span dir="ltr" className="font-mono-tabular text-cyan-400 font-semibold">
                {jitterFrames} إطارات ({bufferDelayMs} ms)
              </span>
            </div>
            <input
              type="range"
              min={0}
              max={8}
              step={1}
              value={jitterFrames}
              onChange={(e) => {
                const frames = Number(e.target.value);
                setJitterFrames(frames);
                const node = rxWorkletNodeRef.current;
                if (node && 'port' in node) {
                  node.port.postMessage({ type: 'jitter', frames });
                }
              }}
              className="w-full accent-cyan-400 cursor-pointer"
            />

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <button
                type="button"
                data-testid={`mute-rx-btn-${role}`}
                onClick={() => {
                  const next = !isRxMuted;
                  setIsRxMuted(next);
                  applyRxVolume(volumePct, next);
                }}
                className={`py-2 px-3 rounded-lg border text-xs font-semibold flex items-center justify-center gap-1.5 transition cursor-pointer ${
                  isRxMuted
                    ? 'bg-rose-500/20 border-rose-500/50 text-rose-300'
                    : 'bg-[#161E2B] hover:bg-[#1E2838] border-[#2B384E] text-slate-200'
                }`}
              >
                {isRxMuted ? <VolumeX className="w-3.5 h-3.5" /> : <Volume2 className="w-3.5 h-3.5" />}
                <span>{isRxMuted ? 'إلغاء كتم السماعة' : 'كتم السماعة'}</span>
              </button>

              <button
                type="button"
                data-testid={`test-speaker-btn-${role}`}
                onClick={handleTestSpeaker}
                className="py-2 px-3 rounded-lg bg-[#080B10] hover:bg-[#161E2B] border border-[#233044] text-xs font-medium text-slate-200 flex items-center justify-center gap-1.5 transition cursor-pointer"
              >
                <Play className="w-3.5 h-3.5 text-amber-400" />
                <span>تنشيط وفحص السماعة</span>
              </button>
            </div>
          </div>

          {errorMsg && (
            <div
              data-testid={`error-box-${role}`}
              className="bg-rose-500/10 border border-rose-500/30 rounded-lg p-3 text-xs text-rose-300 leading-relaxed flex items-start gap-2"
            >
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-rose-400" />
              <span>{errorMsg}</span>
            </div>
          )}
        </div>
      </div>

      {/* Right Stage Column */}
      <div className="lg:col-span-7 bg-[#10151E] border border-[#1E2838] rounded-xl p-5 flex flex-col gap-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-bold text-slate-100">
              منصة {localLabel} — بث مرئي وصوتي ثنائي الاتجاه
            </h2>
            <p className="text-xs text-slate-400">
              استقبال وإرسال فوري مع {remoteLabel} عبر مسار 128 عينة (48kHz) وبث فيديو مباشر
            </p>
          </div>
          <span
            data-testid={isHost ? 'p1-status-badge' : 'p2-status-badge'}
            className={`px-2.5 py-1 rounded-lg border text-xs font-semibold ${
              isConnected
                ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                : connPhase === 'searching'
                ? 'bg-amber-500/15 border-amber-500/40 text-amber-300'
                : 'bg-[#080B10] border-[#233044] text-slate-400'
            }`}
          >
            {isConnected
              ? `متصل مع ${remoteLabel}`
              : connPhase === 'searching'
              ? 'جاري البحث عن الغرفة...'
              : `بانتظار ${remoteLabel}`}
          </span>
        </div>

        {/* Live Full-Duplex Video Stage */}
        <VideoStage
          role={role}
          remoteLabel={remoteLabel}
          localLabel={localLabel}
          remoteStream={remoteStream}
          remoteFallbackUrl={remoteFallbackUrl}
          localStream={localVideoStream}
          isConnected={isConnected}
          remoteCameraOn={remoteCameraOn}
          remoteMicOn={remoteMicOn}
          localCameraOn={isLocalCameraActive}
          localMirrored={!isTestCamActive && facingMode === 'user'}
        />

        {/* Dual Live Oscilloscopes: TX & RX */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div className="bg-[#080B10] border border-[#1E2838] rounded-xl p-3">
            <OscilloscopeCanvas
              samplesRef={txSamplesRef}
              strokeColor="#22d3ee"
              modeLabel={`ميكروفون ${localLabel} (TX)`}
              vuLabel="مستوى الإرسال"
              testId={`tx-canvas-${role}`}
              onSecondTick={handleTxTick}
            />
          </div>
          <div className="bg-[#080B10] border border-[#1E2838] rounded-xl p-3">
            <OscilloscopeCanvas
              samplesRef={rxSamplesRef}
              strokeColor="#fbbf24"
              modeLabel={`صوت ${remoteLabel} (RX)`}
              vuLabel="مستوى الاستقبال"
              testId={`rx-canvas-${role}`}
              onSecondTick={handleRxTick}
            />
          </div>
        </div>

        {/* 4 Concise Telemetry Cards */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-2 border-t border-[#1E2838]">
          <div className="bg-[#080B10] border border-[#1E2838] rounded-lg p-3">
            <div className="text-[11px] text-slate-400 mb-1">إطار المعالجة</div>
            <div dir="ltr" className="font-mono-tabular text-sm font-bold text-emerald-400">
              {quantumMsText}
            </div>
          </div>
          <div className="bg-[#080B10] border border-[#1E2838] rounded-lg p-3">
            <div className="text-[11px] text-slate-400 mb-1">زمن الشبكة (RTT/2)</div>
            <div
              data-testid={`telemetry-rtt-${role}`}
              dir="ltr"
              className="font-mono-tabular text-sm font-bold text-slate-100"
            >
              {rttText}
            </div>
          </div>
          <div className="bg-[#080B10] border border-[#1E2838] rounded-lg p-3">
            <div className="text-[11px] text-slate-400 mb-1">حزم الإرسال / ثانية</div>
            <div
              data-testid={`telemetry-tx-${role}`}
              dir="ltr"
              className="font-mono-tabular text-sm font-bold text-cyan-400"
            >
              {txPps} pkt/s
            </div>
          </div>
          <div className="bg-[#080B10] border border-[#1E2838] rounded-lg p-3">
            <div className="text-[11px] text-slate-400 mb-1">الحزم المستلمة</div>
            <div
              data-testid={`telemetry-rx-${role}`}
              dir="ltr"
              className="font-mono-tabular text-sm font-bold text-amber-400"
            >
              {rxPkt} pkt
            </div>
          </div>
        </div>

        <audio ref={audioElRef} autoPlay playsInline className="hidden" />
      </div>
    </section>
  );
}
