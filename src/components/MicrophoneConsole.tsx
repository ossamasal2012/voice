import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Bluetooth,
  Check,
  Copy,
  Mic,
  MicOff,
  Radio,
  RefreshCw,
  Square,
  Volume2,
  VolumeX,
  Wifi,
} from 'lucide-react';
import {
  float32ToInt16,
  generateRoomCode,
  optimizeOpusSdpForUltraLowLatency,
} from '../audioEngineLogic';
import { scanNearbyBluetoothDevice } from '../lib/bluetoothTools';
import { decodeSdpToken, encodeSdpToken, getRtcConfig } from '../lib/rtcConfig';
import { createSignalingClient, type SignalingClient, type SignalingMessage } from '../lib/signalingClient';
import { OscilloscopeCanvas } from './OscilloscopeCanvas';
import { RoomQrCode } from './RoomQrCode';

export type TransportMode = 'wifi' | 'bluetooth';
export type EngineMode = 'raw-pcm' | 'opus-ull';

interface MicrophoneConsoleProps {
  transportMode: TransportMode;
  clientId: string;
}

interface TxPeer {
  id: string;
  pc: RTCPeerConnection;
  audioDc: RTCDataChannel | null;
  ctrlDc: RTCDataChannel | null;
  remoteDescriptionSet: boolean;
  pendingIce: RTCIceCandidateInit[];
}

export function MicrophoneConsole({ transportMode, clientId }: MicrophoneConsoleProps) {
  const [roomCode, setRoomCode] = useState<string>(() => generateRoomCode(6));
  const [receiverCount, setReceiverCount] = useState<number>(0);
  const [signalingLabel, setSignalingLabel] = useState<string>('جاري التهيئة...');
  const [signalingOk, setSignalingOk] = useState<boolean>(false);

  const [isMicActive, setIsMicActive] = useState<boolean>(false);
  const [isToneActive, setIsToneActive] = useState<boolean>(false);
  const [isMuted, setIsMuted] = useState<boolean>(false);
  const [gainPct, setGainPct] = useState<number>(100);
  const [engineMode, setEngineMode] = useState<EngineMode>('raw-pcm');
  const [micDevices, setMicDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedMicId, setSelectedMicId] = useState<string>('');
  const [errorMsg, setErrorMsg] = useState<string>('');

  const [copiedCode, setCopiedCode] = useState<boolean>(false);
  const [copiedLink, setCopiedLink] = useState<boolean>(false);

  // Telemetry
  const [quantumMsText, setQuantumMsText] = useState<string>('2.67 ms');
  const [rttText, setRttText] = useState<string>('-- ms');
  const [pps, setPps] = useState<number>(0);

  // Bluetooth tools & offline pairing
  const [btStatus, setBtStatus] = useState<string>('جاهز للفحص أو الاقتران المباشر بدون إنترنت');
  const [btOfferToken, setBtOfferToken] = useState<string>('');
  const [btAnswerInput, setBtAnswerInput] = useState<string>('');
  const [btStatusBadge, setBtStatusBadge] = useState<string>('');

  // Mutable refs for audio graph & real-time zero-re-render loops
  const samplesRef = useRef<Float32Array>(new Float32Array(256));
  const ppsCounterRef = useRef<number>(0);
  const signalingRef = useRef<SignalingClient | null>(null);
  const peersRef = useRef<Map<string, TxPeer>>(new Map());
  const btPeerRef = useRef<TxPeer | null>(null);

  const txCtxRef = useRef<AudioContext | null>(null);
  const txStreamRef = useRef<MediaStream | null>(null);
  const txOscRef = useRef<OscillatorNode | null>(null);
  const txGainNodeRef = useRef<GainNode | null>(null);
  const txWorkletNodeRef = useRef<AudioNode | null>(null);
  const txAudioDestRef = useRef<MediaStreamAudioDestinationNode | null>(null);

  const transportModeRef = useRef<TransportMode>(transportMode);
  transportModeRef.current = transportMode;
  const engineModeRef = useRef<EngineMode>(engineMode);
  engineModeRef.current = engineMode;
  const gainPctRef = useRef<number>(gainPct);
  gainPctRef.current = gainPct;
  const isMutedRef = useRef<boolean>(isMuted);
  isMutedRef.current = isMuted;

  const isDevSandboxHost = useMemo(() => {
    if (typeof window === 'undefined') return false;
    return window.location.hostname.startsWith('ais-dev-');
  }, []);

  const joinUrl = useMemo(() => {
    if (typeof window === 'undefined') return '';
    return `${window.location.origin}${window.location.pathname}?join=${roomCode}`;
  }, [roomCode]);

  const refreshMicDevices = useCallback(async () => {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) return;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      setMicDevices(devices.filter((d) => d.kind === 'audioinput'));
    } catch {
      // ignore permission-gated device names
    }
  }, []);

  const applyTxGain = useCallback((pct: number, muted: boolean) => {
    if (txGainNodeRef.current && txCtxRef.current) {
      txGainNodeRef.current.gain.setTargetAtTime(
        muted ? 0 : pct / 100,
        txCtxRef.current.currentTime,
        0.005
      );
    }
  }, []);

  const closePeer = useCallback((peer: TxPeer) => {
    try {
      peer.audioDc?.close();
      peer.ctrlDc?.close();
      peer.pc.close();
    } catch {
      // ignore
    }
  }, []);

  const handlePcmFrame = useCallback((samples: Float32Array) => {
    samplesRef.current = samples;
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
      peersRef.current.size > 0 &&
      signalingRef.current
    ) {
      if (signalingRef.current.sendBinary(pcm.buffer.slice(0) as ArrayBuffer)) {
        sentPacket = true;
      }
    }

    if (sentPacket) {
      ppsCounterRef.current += 1;
    }
  }, []);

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
    gainNode.gain.value = isMutedRef.current ? 0 : gainPctRef.current / 100;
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
          handlePcmFrame(ev.data);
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
        handlePcmFrame(copy);
      };
      gainNode.connect(scriptProc);
      scriptProc.connect(silentGain);
      txWorkletNodeRef.current = scriptProc;
    }

    const qMs = ((quantumSamples / ctx.sampleRate) * 1000).toFixed(2);
    setQuantumMsText(`${qMs} ms`);

    // Add tracks to any already-waiting peers
    for (const peer of peersRef.current.values()) {
      const existingTrackIds = new Set(
        peer.pc.getSenders().map((s) => s.track?.id).filter(Boolean)
      );
      for (const track of audioDest.stream.getTracks()) {
        if (!existingTrackIds.has(track.id)) {
          peer.pc.addTrack(track, audioDest.stream);
        }
      }
    }
  }, [handlePcmFrame]);

  const flushPendingIce = useCallback(async (peer: TxPeer) => {
    if (!peer.remoteDescriptionSet) return;
    while (peer.pendingIce.length > 0) {
      const cand = peer.pendingIce.shift();
      if (cand) {
        try {
          await peer.pc.addIceCandidate(cand);
        } catch {
          // ignore stale candidate
        }
      }
    }
  }, []);

  const setupCtrlChannel = useCallback((peer: TxPeer, dc: RTCDataChannel) => {
    peer.ctrlDc = dc;
    dc.onopen = () => {
      dc.send(JSON.stringify({ type: 'engine', mode: engineModeRef.current }));
    };
    dc.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as { type?: string; t?: number; ms?: number };
        if (msg.type === 'ping') {
          dc.send(JSON.stringify({ type: 'pong', t: msg.t }));
        } else if (msg.type === 'rtt' && typeof msg.ms === 'number') {
          setRttText(`${msg.ms.toFixed(2)} ms`);
        }
      } catch {
        // ignore
      }
    };
  }, []);

  const createPeerForReceiver = useCallback(
    async (receiverId: string) => {
      const existing = peersRef.current.get(receiverId);
      if (existing) closePeer(existing);

      const pc = new RTCPeerConnection(getRtcConfig());
      const peer: TxPeer = {
        id: receiverId,
        pc,
        audioDc: null,
        ctrlDc: null,
        remoteDescriptionSet: false,
        pendingIce: [],
      };
      peersRef.current.set(receiverId, peer);

      const audioDc = pc.createDataChannel('sada-audio-pcm', {
        ordered: false,
        maxRetransmits: 0,
      });
      audioDc.binaryType = 'arraybuffer';
      peer.audioDc = audioDc;

      const ctrlDc = pc.createDataChannel('sada-ctrl', { ordered: true });
      setupCtrlChannel(peer, ctrlDc);

      if (txAudioDestRef.current) {
        for (const track of txAudioDestRef.current.stream.getTracks()) {
          pc.addTrack(track, txAudioDestRef.current.stream);
        }
      } else {
        pc.addTransceiver('audio', { direction: 'sendonly' });
      }

      pc.onicecandidate = (ev) => {
        if (ev.candidate) {
          signalingRef.current?.sendSignal(receiverId, {
            type: 'ice',
            candidate: ev.candidate.toJSON(),
          });
        }
      };

      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
          if (peersRef.current.get(receiverId) === peer) {
            closePeer(peer);
            peersRef.current.delete(receiverId);
          }
        }
      };

      const offer = await pc.createOffer({ offerToReceiveAudio: false });
      offer.sdp = optimizeOpusSdpForUltraLowLatency(offer.sdp || '');
      await pc.setLocalDescription(offer);
      signalingRef.current?.sendSignal(receiverId, {
        type: 'offer',
        sdp: pc.localDescription?.toJSON(),
      });
    },
    [closePeer, setupCtrlChannel]
  );

  // Initialize signaling client once
  useEffect(() => {
    const client = createSignalingClient(
      'host',
      clientId,
      (msg: SignalingMessage) => {
        if (msg.type === 'room-created') {
          setReceiverCount(msg.receiverCount || 0);
        } else if (msg.type === 'peer-joined' && msg.clientId) {
          setReceiverCount(msg.receiverCount ?? peersRef.current.size + 1);
          void createPeerForReceiver(msg.clientId);
        } else if (msg.type === 'peer-left' && msg.clientId) {
          const peer = peersRef.current.get(msg.clientId);
          if (peer) {
            closePeer(peer);
            peersRef.current.delete(msg.clientId);
          }
          setReceiverCount(msg.receiverCount ?? peersRef.current.size);
        } else if (msg.type === 'signal' && msg.fromId && msg.payload) {
          const peer = peersRef.current.get(msg.fromId);
          if (!peer) return;
          if (msg.payload.type === 'answer' && msg.payload.sdp) {
            const answerSdp = { ...msg.payload.sdp };
            answerSdp.sdp = optimizeOpusSdpForUltraLowLatency(answerSdp.sdp || '');
            peer.pc
              .setRemoteDescription(new RTCSessionDescription(answerSdp))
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
        } else if (msg.type === 'relay-ping' && msg.fromId) {
          client.sendRaw({ type: 'relay-pong', targetId: msg.fromId, t: msg.t });
        } else if (msg.type === 'relay-rtt' && typeof msg.ms === 'number') {
          setRttText(`${msg.ms.toFixed(2)} ms`);
        } else if (msg.type === 'bc-host-ready' || msg.type === 'error') {
          if (msg.type === 'error' && msg.message) {
            setErrorMsg(msg.message);
          }
        }
      },
      (connected, label) => {
        setSignalingOk(connected);
        setSignalingLabel(label);
      }
    );

    signalingRef.current = client;
    void refreshMicDevices();

    return () => {
      for (const peer of peersRef.current.values()) {
        closePeer(peer);
      }
      peersRef.current.clear();
      if (btPeerRef.current) {
        closePeer(btPeerRef.current);
        btPeerRef.current = null;
      }
      if (txOscRef.current) {
        try {
          txOscRef.current.stop();
          txOscRef.current.disconnect();
        } catch {
          // ignore
        }
      }
      txStreamRef.current?.getTracks().forEach((t) => t.stop());
      if (txCtxRef.current && txCtxRef.current.state !== 'closed') {
        txCtxRef.current.close().catch(() => {});
      }
      client.destroy();
    };
  }, [clientId, closePeer, createPeerForReceiver, flushPendingIce, refreshMicDevices]);

  // Publish active room whenever roomCode changes
  useEffect(() => {
    for (const peer of peersRef.current.values()) {
      closePeer(peer);
    }
    peersRef.current.clear();
    setReceiverCount(0);
    setRttText('-- ms');
    signalingRef.current?.joinOrCreate(roomCode);
  }, [roomCode, closePeer]);

  // Sync engine mode to receivers over control channel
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

  const stopAllSources = useCallback(() => {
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
    samplesRef.current = new Float32Array(256);
    setIsMicActive(false);
    setIsToneActive(false);
  }, []);

  const handleToggleMic = async () => {
    setErrorMsg('');
    if (isMicActive) {
      stopAllSources();
      return;
    }

    stopAllSources();
    if (!navigator.mediaDevices?.getUserMedia) {
      setErrorMsg('الوصول للميكروفون يتطلب اتصالاً آمناً (HTTPS أو localhost). يمكنك تجربة نغمة الفحص 440Hz.');
      return;
    }

    try {
      await ensureTxAudioGraph();
      const audioConstraints: MediaTrackConstraints = {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 1,
        sampleRate: 48000,
        ...(selectedMicId ? { deviceId: { exact: selectedMicId } } : {}),
      };
      // Include Chromium low-latency hint cleanly
      (audioConstraints as MediaTrackConstraints & { latency?: number }).latency = 0;

      const stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints });
      txStreamRef.current = stream;

      if (txCtxRef.current && txGainNodeRef.current) {
        const src = txCtxRef.current.createMediaStreamSource(stream);
        src.connect(txGainNodeRef.current);
      }

      setIsMicActive(true);
      await refreshMicDevices();
    } catch (err) {
      const e = err as Error;
      setErrorMsg(
        `تعذر تشغيل الميكروفون: ${e?.message || 'تم رفض الإذن أو لا يوجد ميكروفون متصل'}. يمكنك اختبار البث فوراً عبر زر نغمة الفحص.`
      );
    }
  };

  const handleToggleTone = async () => {
    setErrorMsg('');
    if (isToneActive) {
      stopAllSources();
      return;
    }

    stopAllSources();
    try {
      await ensureTxAudioGraph();
      const ctx = txCtxRef.current;
      const gainNode = txGainNodeRef.current;
      if (!ctx || !gainNode) return;

      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.value = 440;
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

  const handleScanBluetooth = async () => {
    setBtStatus('جاري البحث عن أجهزة بلوتوث قريبة...');
    const res = await scanNearbyBluetoothDevice();
    setBtStatus(res.message);
  };

  const handleCreateBtOffer = async () => {
    try {
      setBtStatusBadge('جاري التوليد...');
      if (btPeerRef.current) closePeer(btPeerRef.current);

      const pc = new RTCPeerConnection(getRtcConfig());
      const peer: TxPeer = {
        id: 'bt-direct',
        pc,
        audioDc: null,
        ctrlDc: null,
        remoteDescriptionSet: false,
        pendingIce: [],
      };
      btPeerRef.current = peer;

      const audioDc = pc.createDataChannel('sada-audio-pcm', {
        ordered: false,
        maxRetransmits: 0,
      });
      audioDc.binaryType = 'arraybuffer';
      peer.audioDc = audioDc;

      const ctrlDc = pc.createDataChannel('sada-ctrl', { ordered: true });
      setupCtrlChannel(peer, ctrlDc);

      if (txAudioDestRef.current) {
        for (const t of txAudioDestRef.current.stream.getTracks()) {
          pc.addTrack(t, txAudioDestRef.current.stream);
        }
      }

      const offer = await pc.createOffer({ offerToReceiveAudio: false });
      offer.sdp = optimizeOpusSdpForUltraLowLatency(offer.sdp || '');
      await pc.setLocalDescription(offer);

      await new Promise<void>((resolve) => {
        if (pc.iceGatheringState === 'complete') {
          resolve();
          return;
        }
        const timer = setTimeout(resolve, 1800);
        pc.onicegatheringstatechange = () => {
          if (pc.iceGatheringState === 'complete') {
            clearTimeout(timer);
            resolve();
          }
        };
      });

      if (pc.localDescription) {
        setBtOfferToken(encodeSdpToken(pc.localDescription.toJSON()));
        setBtStatusBadge('انسخ الرمز إلى الجهاز الثاني ثم الصق ردّه');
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
      setBtStatusBadge('تم الربط المباشر عبر البلوتوث/الشبكة المحلية');
    } catch (err) {
      const e = err as Error;
      setBtStatusBadge(`فشل تطبيق الرد: ${e?.message || 'رمز غير صالح'}`);
    }
  };

  const handleSecondTick = useCallback(() => {
    setPps(ppsCounterRef.current);
    ppsCounterRef.current = 0;
  }, []);

  const isStreaming = isMicActive || isToneActive;

  return (
    <section
      aria-label="لوحة تحكم الميكروفون المرسل"
      className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start"
    >
      {/* Left Control Column */}
      <div className="lg:col-span-5 flex flex-col gap-5">
        {transportMode === 'wifi' ? (
          <div className="bg-[#10151E] border border-[#1E2838] rounded-xl p-5 flex flex-col gap-4">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-sm font-semibold text-slate-200">
                <Wifi className="w-4 h-4 text-cyan-400" />
                <span>غرفة البث الفوري (واي فاي)</span>
              </div>
              <span
                className={`text-xs font-medium ${
                  signalingOk ? 'text-emerald-400' : 'text-amber-400'
                }`}
              >
                {signalingLabel}
              </span>
            </div>

            <div className="bg-[#080B10] border border-[#233044] rounded-xl p-4 flex flex-col gap-3">
              <div className="flex items-center justify-between text-xs text-slate-400">
                <span>رمز الغرفة (أدخله في جهاز الإخراج)</span>
                <span>
                  المستقبلون المتصلون:{' '}
                  <strong className="text-cyan-400 font-mono-tabular">{receiverCount}</strong>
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
                  {copiedCode ? (
                    <Check className="w-3.5 h-3.5 text-emerald-400" />
                  ) : (
                    <Copy className="w-3.5 h-3.5 text-cyan-400" />
                  )}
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
                  «مشاركة التطبيق» (Shared App URL) ليتمكن أي هاتف آخر من فتح الغرفة مباشرة.
                </p>
              )}
            </div>
          </div>
        ) : (
          <div className="bg-[#10151E] border border-[#1E2838] rounded-xl p-5 flex flex-col gap-4">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-sm font-semibold text-slate-200">
                <Bluetooth className="w-4 h-4 text-sky-400" />
                <span>اتصال البلوتوث المباشر (Bluetooth Direct)</span>
              </div>
              <span className="text-xs font-medium text-sky-400">Web Bluetooth + PAN</span>
            </div>

            <div className="bg-[#080B10] border border-[#233044] rounded-xl p-4 flex flex-col gap-3">
              <p className="text-xs text-slate-400 leading-relaxed">
                ابحث عن أجهزة البلوتوث القريبة عبر المتصفح، أو أنشئ رمز اقتران محلي مضغوط لنقل
                الصوت عبر شبكة البلوتوث الشخصية (Bluetooth PAN / Hotspot) بدون خادم.
              </p>
              <button
                type="button"
                onClick={handleScanBluetooth}
                className="w-full py-2.5 px-4 rounded-lg bg-sky-500/15 hover:bg-sky-500/25 border border-sky-500/40 text-sky-300 text-sm font-semibold flex items-center justify-center gap-2 transition cursor-pointer"
              >
                <Bluetooth className="w-4 h-4" />
                <span>البحث عن أجهزة بلوتوث قريبة</span>
              </button>
              <p className="text-xs text-slate-400 leading-relaxed">{btStatus}</p>

              <div className="pt-3 border-t border-[#1E2838] flex flex-col gap-2.5">
                <div className="flex items-center justify-between text-xs text-slate-300 font-medium">
                  <span>الاقتران المباشر (بدون إنترنت / خادم)</span>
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
                  placeholder="سيظهر رمز الاقتران هنا لنسخه إلى جهاز الإخراج..."
                  className="w-full bg-[#06080C] border border-[#1E2838] rounded-lg p-2 text-[11px] font-mono text-slate-300 resize-none focus:outline-none"
                />
                <div className="flex gap-2">
                  <input
                    type="text"
                    dir="auto"
                    value={btAnswerInput}
                    onChange={(e) => setBtAnswerInput(e.target.value)}
                    placeholder="2. الصق رمز الرد القادم من جهاز الإخراج..."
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
            </div>
          </div>
        )}

        {/* Audio Source & DSP Settings */}
        <div className="bg-[#10151E] border border-[#1E2838] rounded-xl p-5 flex flex-col gap-4">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-slate-200">مصدر الصوت وإعدادات الكمون</h2>
            {isStreaming && (
              <span className="flex items-center gap-1.5 text-xs font-semibold text-emerald-400">
                <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
                <span>بث حي مباشر</span>
              </span>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="flex flex-col gap-1.5">
              <label htmlFor="micSelect" className="text-xs text-slate-400">
                جهاز الميكروفون
              </label>
              <select
                id="micSelect"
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
              <label htmlFor="txProtocol" className="text-xs text-slate-400">
                بروتوكول نقل الصوت
              </label>
              <select
                id="txProtocol"
                value={engineMode}
                onChange={(e) => setEngineMode(e.target.value as EngineMode)}
                className="bg-[#080B10] border border-[#233044] rounded-lg px-3 py-2 text-xs text-slate-200 focus:outline-none focus:border-cyan-500"
              >
                <option value="raw-pcm">PCM خام 128 عينة (2.6ms)</option>
                <option value="opus-ull">WebRTC Opus منخفض الكمون (10ms)</option>
              </select>
            </div>
          </div>

          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between text-xs">
              <span className="text-slate-400">حساسية الكسب (Input Gain)</span>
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
                applyTxGain(v, isMuted);
              }}
              className="w-full accent-cyan-400 cursor-pointer"
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-1">
            <button
              type="button"
              onClick={handleToggleMic}
              data-testid="toggle-mic-btn"
              className={`py-3 px-4 rounded-xl text-sm font-bold flex items-center justify-center gap-2 transition cursor-pointer ${
                isMicActive
                  ? 'bg-rose-600 hover:bg-rose-500 text-white'
                  : 'bg-cyan-500 hover:bg-cyan-400 text-slate-950'
              }`}
            >
              {isMicActive ? <MicOff className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
              <span>{isMicActive ? 'إيقاف الميكروفون' : 'تشغيل الميكروفون المباشر'}</span>
            </button>

            <button
              type="button"
              onClick={() => {
                const next = !isMuted;
                setIsMuted(next);
                applyTxGain(gainPct, next);
              }}
              className={`py-3 px-4 rounded-xl border text-sm font-semibold flex items-center justify-center gap-2 transition cursor-pointer ${
                isMuted
                  ? 'bg-amber-500/20 border-amber-500/50 text-amber-300'
                  : 'bg-[#161E2B] hover:bg-[#1E2838] border-[#2B384E] text-slate-200'
              }`}
            >
              {isMuted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
              <span>{isMuted ? 'إلغاء الكتم' : 'كتم مؤقت'}</span>
            </button>
          </div>

          <button
            type="button"
            onClick={handleToggleTone}
            data-testid="toggle-tone-btn"
            className={`w-full py-2.5 px-4 rounded-lg border text-xs font-medium flex items-center justify-center gap-2 transition cursor-pointer ${
              isToneActive
                ? 'bg-amber-500/20 hover:bg-amber-500/30 border-amber-500/50 text-amber-300'
                : 'bg-[#080B10] hover:bg-[#161E2B] border-[#233044] text-slate-300'
            }`}
          >
            {isToneActive ? <Square className="w-3.5 h-3.5" /> : <Activity className="w-3.5 h-3.5 text-amber-400" />}
            <span>
              {isToneActive ? 'إيقاف نغمة الفحص (440Hz)' : 'بث نغمة فحص استوديو (440Hz) لاختبار الجهاز الآخر'}
            </span>
          </button>

          {errorMsg && (
            <div className="bg-rose-500/10 border border-rose-500/30 rounded-lg p-3 text-xs text-rose-300 leading-relaxed flex items-start gap-2">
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
            <h2 className="text-base font-bold text-slate-100">موجة الإرسال الحيّة (TX Oscilloscope)</h2>
            <p className="text-xs text-slate-400">
              التقاط مباشر بـ 48kHz بدون معالجة DSP لمنع أي تأخير إضافي
            </p>
          </div>
          <span className="text-xs text-cyan-400 font-semibold">
            {engineMode === 'raw-pcm' ? 'Raw PCM · 128-Sample' : 'Opus ULL · 10ms'}
          </span>
        </div>

        <OscilloscopeCanvas
          samplesRef={samplesRef}
          strokeColor="#22d3ee"
          modeLabel={engineMode === 'raw-pcm' ? 'RAW PCM / AudioWorklet' : 'WebRTC Opus 10ms'}
          vuLabel="مستوى الدخل اللحظي"
          testId="tx-canvas"
          onSecondTick={handleSecondTick}
        />

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-2 border-t border-[#1E2838]">
          <div className="bg-[#080B10] border border-[#1E2838] rounded-lg p-3">
            <div className="text-[11px] text-slate-400 mb-1">الهدف النظري المطلوب</div>
            <div dir="ltr" className="font-mono-tabular text-sm font-bold text-cyan-400">
              0.0001 ms
            </div>
          </div>
          <div className="bg-[#080B10] border border-[#1E2838] rounded-lg p-3">
            <div className="text-[11px] text-slate-400 mb-1">تأخير إطار المعالجة</div>
            <div dir="ltr" className="font-mono-tabular text-sm font-bold text-emerald-400">
              {quantumMsText}
            </div>
          </div>
          <div className="bg-[#080B10] border border-[#1E2838] rounded-lg p-3">
            <div className="text-[11px] text-slate-400 mb-1">الزمن المقاس بالشبكة (RTT/2)</div>
            <div dir="ltr" className="font-mono-tabular text-sm font-bold text-slate-100">
              {rttText}
            </div>
          </div>
          <div className="bg-[#080B10] border border-[#1E2838] rounded-lg p-3">
            <div className="text-[11px] text-slate-400 mb-1">حزم الإرسال / ثانية</div>
            <div dir="ltr" className="font-mono-tabular text-sm font-bold text-amber-400">
              {pps} pkt/s
            </div>
          </div>
        </div>

        <p className="text-[11px] leading-relaxed text-slate-400 bg-[#080B10] border border-[#1E2838] rounded-lg p-3">
          <strong className="text-slate-300">ملاحظة هندسية دقيقة:</strong> يعالج محرك Web Audio الصوت
          في إطارات صلبة بحجم 128 عينة (2.67ms عند 48kHz) — وهو الحد الأدنى الفيزيائي في المتصفحات
          الحديثة مقارنة بالهدف النظري (0.0001ms). تم تعطيل مانع الصدى وتقليل المخزن المؤقت للصفر
          للوصول إلى أسرع استجابة لحظية ممكنة.
        </p>
      </div>
    </section>
  );
}
