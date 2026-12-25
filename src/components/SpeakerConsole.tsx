import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  Bluetooth,
  Link2,
  Play,
  Radio,
  Unplug,
  Volume2,
  VolumeX,
  Wifi,
} from 'lucide-react';
import {
  int16ToFloat32,
  isValidRoomCode,
  normalizeRoomCode,
  optimizeOpusSdpForUltraLowLatency,
} from '../audioEngineLogic';
import { scanNearbyBluetoothDevice } from '../lib/bluetoothTools';
import { decodeSdpToken, encodeSdpToken, getRtcConfig } from '../lib/rtcConfig';
import { createSignalingClient, type SignalingClient, type SignalingMessage } from '../lib/signalingClient';
import type { EngineMode, TransportMode } from './MicrophoneConsole';
import { OscilloscopeCanvas } from './OscilloscopeCanvas';

interface SpeakerConsoleProps {
  transportMode: TransportMode;
  clientId: string;
  initialRoomCode?: string;
}

type RxConnPhase = 'idle' | 'searching' | 'connecting' | 'connected';

export function SpeakerConsole({ transportMode, clientId, initialRoomCode }: SpeakerConsoleProps) {
  const [roomInput, setRoomInput] = useState<string>(initialRoomCode || '');
  const [connPhase, setConnPhase] = useState<RxConnPhase>('idle');
  const [errorMsg, setErrorMsg] = useState<string>('');
  const [volumePct, setVolumePct] = useState<number>(100);
  const [isMuted, setIsMuted] = useState<boolean>(false);
  const [jitterFrames, setJitterFrames] = useState<number>(0);
  const [engineLabel, setEngineLabel] = useState<EngineMode>('raw-pcm');

  // Telemetry
  const [netLatencyText, setNetLatencyText] = useState<string>('-- ms');
  const [hwLatencyText, setHwLatencyText] = useState<string>('-- ms');
  const [pktCount, setPktCount] = useState<number>(0);

  // Bluetooth tools & offline pairing
  const [btStatus, setBtStatus] = useState<string>('جاهز للفحص أو لصق رمز الاقتران المباشر');
  const [btOfferInput, setBtOfferInput] = useState<string>('');
  const [btAnswerToken, setBtAnswerToken] = useState<string>('');

  const samplesRef = useRef<Float32Array>(new Float32Array(256));
  const pktCounterRef = useRef<number>(0);
  const signalingRef = useRef<SignalingClient | null>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const audioDcRef = useRef<RTCDataChannel | null>(null);
  const ctrlDcRef = useRef<RTCDataChannel | null>(null);
  const remoteDescSetRef = useRef<boolean>(false);
  const pendingIceRef = useRef<RTCIceCandidateInit[]>([]);
  const activeHostIdRef = useRef<string>('');
  const useWsRelayRef = useRef<boolean>(false);
  const connPhaseRef = useRef<RxConnPhase>('idle');
  connPhaseRef.current = connPhase;

  const rxCtxRef = useRef<AudioContext | null>(null);
  const rxGainNodeRef = useRef<GainNode | null>(null);
  const rxWorkletNodeRef = useRef<AudioWorkletNode | ScriptProcessorNode | null>(null);
  const fallbackRingRef = useRef<Float32Array>(new Float32Array(16384));
  const fallbackWriteRef = useRef<number>(0);
  const fallbackReadRef = useRef<number>(0);
  const fallbackAvailRef = useRef<number>(0);
  const audioElRef = useRef<HTMLAudioElement | null>(null);

  const joinTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wsRelayTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pingIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const volumePctRef = useRef<number>(volumePct);
  volumePctRef.current = volumePct;
  const isMutedRef = useRef<boolean>(isMuted);
  isMutedRef.current = isMuted;
  const engineLabelRef = useRef<EngineMode>(engineLabel);
  engineLabelRef.current = engineLabel;
  const jitterFramesRef = useRef<number>(jitterFrames);
  jitterFramesRef.current = jitterFrames;

  useEffect(() => {
    if (initialRoomCode) {
      setRoomInput(normalizeRoomCode(initialRoomCode));
    }
  }, [initialRoomCode]);

  const applyRxVolume = useCallback((pct: number, muted: boolean) => {
    const val = muted ? 0 : pct / 100;
    if (rxGainNodeRef.current && rxCtxRef.current) {
      rxGainNodeRef.current.gain.setTargetAtTime(val, rxCtxRef.current.currentTime, 0.005);
    }
    if (audioElRef.current) {
      audioElRef.current.volume = Math.min(1, val);
      audioElRef.current.muted = muted || engineLabelRef.current === 'raw-pcm';
    }
  }, []);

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
    gainNode.gain.value = isMutedRef.current ? 0 : volumePctRef.current / 100;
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

    const baseLat =
      typeof ctx.baseLatency === 'number' ? ctx.baseLatency : 128 / ctx.sampleRate;
    const outLat = typeof ctx.outputLatency === 'number' ? ctx.outputLatency : 0;
    setHwLatencyText(`${((baseLat + outLat) * 1000).toFixed(1)} ms`);
  }, []);

  const pushPcmPacket = useCallback((buffer: ArrayBuffer) => {
    const i16 = new Int16Array(buffer);
    const f32 = int16ToFloat32(i16);
    // CRITICAL: clone BEFORE transferring f32.buffer to AudioWorklet so oscilloscope never gets detached 0-length buffer
    samplesRef.current = new Float32Array(f32);
    pktCounterRef.current += 1;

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

  const clearTimers = useCallback(() => {
    if (joinTimeoutRef.current) {
      clearTimeout(joinTimeoutRef.current);
      joinTimeoutRef.current = null;
    }
    if (wsRelayTimerRef.current) {
      clearTimeout(wsRelayTimerRef.current);
      wsRelayTimerRef.current = null;
    }
    if (pingIntervalRef.current) {
      clearInterval(pingIntervalRef.current);
      pingIntervalRef.current = null;
    }
  }, []);

  const resetPeer = useCallback(() => {
    try {
      audioDcRef.current?.close();
      ctrlDcRef.current?.close();
      pcRef.current?.close();
    } catch {
      // ignore
    }
    audioDcRef.current = null;
    ctrlDcRef.current = null;
    pcRef.current = null;
    remoteDescSetRef.current = false;
    pendingIceRef.current = [];
    useWsRelayRef.current = false;
  }, []);

  const disconnectRoom = useCallback(
    (leaveServer = true) => {
      clearTimers();
      resetPeer();
      if (leaveServer) {
        signalingRef.current?.leave();
      }
      if (audioElRef.current) {
        audioElRef.current.srcObject = null;
      }
      const node = rxWorkletNodeRef.current;
      if (node && 'port' in node) {
        node.port.postMessage({ type: 'reset' });
      }
      samplesRef.current = new Float32Array(256);
      pktCounterRef.current = 0;
      setPktCount(0);
      setNetLatencyText('-- ms');
      setConnPhase('idle');
    },
    [clearTimers, resetPeer]
  );

  const flushPendingIce = useCallback(async () => {
    if (!pcRef.current || !remoteDescSetRef.current) return;
    while (pendingIceRef.current.length > 0) {
      const cand = pendingIceRef.current.shift();
      if (cand) {
        try {
          await pcRef.current.addIceCandidate(cand);
        } catch {
          // ignore stale candidate
        }
      }
    }
  }, []);

  const setupRxPeer = useCallback(
    (sendIceFn?: (cand: RTCIceCandidateInit) => void) => {
      resetPeer();
      const pc = new RTCPeerConnection(getRtcConfig());
      pcRef.current = pc;

      pc.ondatachannel = (ev) => {
        const dc = ev.channel;
        if (dc.label === 'sada-audio-pcm') {
          dc.binaryType = 'arraybuffer';
          audioDcRef.current = dc;
          dc.onopen = () => {
            useWsRelayRef.current = false;
            setConnPhase('connected');
          };
          dc.onmessage = (msgEv) => {
            if (msgEv.data instanceof ArrayBuffer) {
              pushPcmPacket(msgEv.data);
            }
          };
        } else if (dc.label === 'sada-ctrl') {
          ctrlDcRef.current = dc;
          dc.onopen = () => {
            dc.send(JSON.stringify({ type: 'ping', t: performance.now() }));
          };
          dc.onmessage = (msgEv) => {
            try {
              const data = JSON.parse(String(msgEv.data)) as {
                type?: string;
                mode?: EngineMode;
                t?: number;
              };
              if (data.type === 'engine' && data.mode) {
                setEngineLabel(data.mode);
                if (audioElRef.current) {
                  audioElRef.current.muted = isMutedRef.current || data.mode === 'raw-pcm';
                }
              } else if (data.type === 'pong' && typeof data.t === 'number') {
                const oneWay = Math.max(0.05, (performance.now() - data.t) / 2);
                setNetLatencyText(`${oneWay.toFixed(2)} ms`);
                dc.send(JSON.stringify({ type: 'rtt', ms: oneWay }));
              }
            } catch {
              // ignore
            }
          };
        }
      };

      pc.ontrack = (ev) => {
        const receiver = ev.receiver as RTCRtpReceiver & {
          playoutDelayHint?: number;
          jitterBufferTarget?: number;
        };
        if (typeof receiver.playoutDelayHint === 'number') receiver.playoutDelayHint = 0;
        if (typeof receiver.jitterBufferTarget === 'number') receiver.jitterBufferTarget = 0;

        const stream = ev.streams?.[0] || new MediaStream([ev.track]);
        if (audioElRef.current) {
          audioElRef.current.srcObject = stream;
          audioElRef.current.muted = isMutedRef.current || engineLabelRef.current === 'raw-pcm';
          audioElRef.current.play().catch(() => {});
        }
      };

      pc.onicecandidate = (ev) => {
        if (ev.candidate && sendIceFn) {
          sendIceFn(ev.candidate.toJSON());
        }
      };

      return pc;
    },
    [pushPcmPacket, resetPeer]
  );

  // Initialize signaling client once
  useEffect(() => {
    const client = createSignalingClient(
      'receiver',
      clientId,
      (msg: SignalingMessage) => {
        if (msg.type === 'error') {
          clearTimers();
          setErrorMsg(msg.message || 'تعذر الاتصال بالغرفة');
          setConnPhase('idle');
        } else if (msg.type === 'room-joined') {
          if (joinTimeoutRef.current) {
            clearTimeout(joinTimeoutRef.current);
            joinTimeoutRef.current = null;
          }
          activeHostIdRef.current = msg.hostId || '';
          setErrorMsg('');
          setConnPhase('connecting');

          if (wsRelayTimerRef.current) clearTimeout(wsRelayTimerRef.current);
          wsRelayTimerRef.current = setTimeout(() => {
            if (!audioDcRef.current || audioDcRef.current.readyState !== 'open') {
              useWsRelayRef.current = true;
              setConnPhase('connected');
            }
          }, 1600);

          if (pingIntervalRef.current) clearInterval(pingIntervalRef.current);
          const sendRttPing = () => {
            const now = performance.now();
            if (ctrlDcRef.current?.readyState === 'open') {
              ctrlDcRef.current.send(JSON.stringify({ type: 'ping', t: now }));
            } else {
              client.sendRaw({ type: 'relay-ping', t: now });
            }
          };
          sendRttPing();
          pingIntervalRef.current = setInterval(sendRttPing, 900);
        } else if (msg.type === 'relay-pong' && typeof msg.t === 'number') {
          const oneWay = Math.max(0.1, (performance.now() - msg.t) / 2);
          setNetLatencyText(`${oneWay.toFixed(2)} ms`);
          client.sendRaw({ type: 'relay-rtt', ms: oneWay });
        } else if (msg.type === 'signal' && msg.payload) {
          if (msg.payload.type === 'offer' && msg.payload.sdp) {
            const hostTarget = msg.fromId || activeHostIdRef.current;
            const pc = setupRxPeer((cand) => {
              client.sendSignal(hostTarget, { type: 'ice', candidate: cand });
            });
            const offerSdp = { ...msg.payload.sdp };
            offerSdp.sdp = optimizeOpusSdpForUltraLowLatency(offerSdp.sdp || '');
            pc.setRemoteDescription(new RTCSessionDescription(offerSdp))
              .then(() => {
                remoteDescSetRef.current = true;
                return flushPendingIce();
              })
              .then(() => pc.createAnswer())
              .then((answer) => {
                answer.sdp = optimizeOpusSdpForUltraLowLatency(answer.sdp || '');
                return pc.setLocalDescription(answer);
              })
              .then(() => {
                client.sendSignal(hostTarget, {
                  type: 'answer',
                  sdp: pc.localDescription?.toJSON(),
                });
              })
              .catch(() => {});
          } else if (msg.payload.type === 'ice' && msg.payload.candidate) {
            if (pcRef.current && remoteDescSetRef.current && pcRef.current.remoteDescription) {
              pcRef.current.addIceCandidate(msg.payload.candidate).catch(() => {});
            } else {
              pendingIceRef.current.push(msg.payload.candidate);
            }
          }
        } else if (msg.type === 'host-left') {
          disconnectRoom(false);
          setErrorMsg('أغلق المرسل غرفة الميكروفون.');
        }
      },
      () => {},
      (binaryBuf) => {
        if (useWsRelayRef.current || !audioDcRef.current || audioDcRef.current.readyState !== 'open') {
          pushPcmPacket(binaryBuf);
        }
      }
    );

    signalingRef.current = client;

    return () => {
      clearTimers();
      resetPeer();
      if (rxCtxRef.current && rxCtxRef.current.state !== 'closed') {
        rxCtxRef.current.close().catch(() => {});
      }
      client.destroy();
    };
  }, [clearTimers, clientId, disconnectRoom, flushPendingIce, pushPcmPacket, resetPeer, setupRxPeer]);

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
        setErrorMsg(
          'انتهت مهلة البحث عن الغرفة. تأكد من فتح الميكروفون على الجهاز الأول أو أن الجهازين على نفس الشبكة والرابط.'
        );
      }
    }, 5500);

    signalingRef.current?.joinOrCreate(code);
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

  const handleScanBluetooth = async () => {
    setBtStatus('جاري البحث عن أجهزة بلوتوث قريبة...');
    const res = await scanNearbyBluetoothDevice();
    setBtStatus(res.message);
  };

  const handleAcceptBtOffer = async () => {
    try {
      setErrorMsg('');
      await ensureRxAudioEngine();
      const offerDesc = decodeSdpToken(btOfferInput);
      const pc = setupRxPeer();
      await pc.setRemoteDescription(new RTCSessionDescription(offerDesc));
      remoteDescSetRef.current = true;
      const answer = await pc.createAnswer();
      answer.sdp = optimizeOpusSdpForUltraLowLatency(answer.sdp || '');
      await pc.setLocalDescription(answer);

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
        setBtAnswerToken(encodeSdpToken(pc.localDescription.toJSON()));
        setConnPhase('connecting');
      }
    } catch (err) {
      const e = err as Error;
      setErrorMsg(`فشل قراءة رمز الاقتران: ${e?.message || 'تأكد من نسخ الرمز كاملاً'}`);
    }
  };

  const handleSecondTick = useCallback(() => {
    setPktCount(pktCounterRef.current);
  }, []);

  const bufferDelayMs = ((jitterFrames * 128) / 48).toFixed(1);

  const statusMeta: Record<RxConnPhase, { label: string; colorClass: string; showDot?: boolean }> = {
    idle: { label: 'في انتظار إدخال رمز الغرفة...', colorClass: 'text-slate-400' },
    searching: { label: 'جاري البحث عن الغرفة...', colorClass: 'text-amber-300' },
    connecting: { label: 'تم العثور على الغرفة · جاري المزامنة الفورية...', colorClass: 'text-cyan-400' },
    connected: { label: 'متصل ومباشر · استقبال الصوت فوري', colorClass: 'text-emerald-400', showDot: true },
  };

  const currentStatus = statusMeta[connPhase];

  return (
    <section
      aria-label="لوحة تحكم إخراج الصوت المستقبل"
      className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start"
    >
      {/* Left Control Column */}
      <div className="lg:col-span-5 flex flex-col gap-5">
        {transportMode === 'wifi' ? (
          <form
            onSubmit={handleJoinSubmit}
            className="bg-[#10151E] border border-[#1E2838] rounded-xl p-5 flex flex-col gap-4"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-sm font-semibold text-slate-200">
                <Wifi className="w-4 h-4 text-amber-400" />
                <span>الانضمام إلى غرفة الميكروفون (واي فاي)</span>
              </div>
              <span className="text-xs text-amber-400 font-medium">RX Speaker</span>
            </div>

            <div className="bg-[#080B10] border border-[#233044] rounded-xl p-4 flex flex-col gap-3">
              <label htmlFor="rxRoomInput" className="text-xs text-slate-400">
                أدخل رمز الغرفة المعروض على الجهاز الأول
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
                  <span>{connPhase === 'searching' ? 'جاري الاتصال...' : 'اتصال واستقبال الصوت'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => disconnectRoom(true)}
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
        ) : (
          <div className="bg-[#10151E] border border-[#1E2838] rounded-xl p-5 flex flex-col gap-4">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-sm font-semibold text-slate-200">
                <Bluetooth className="w-4 h-4 text-sky-400" />
                <span>استقبال عبر البلوتوث المباشر</span>
              </div>
              <span className="text-xs font-medium text-sky-400">Bluetooth Direct RX</span>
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

              <div className="pt-3 border-t border-[#1E2838] flex flex-col gap-2.5">
                <label className="text-xs text-slate-300 font-medium">
                  1. الصق رمز العرض القادم من جهاز الميكروفون:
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
                  placeholder="انسخ رمز الرد الناتج هنا وألصقه في جهاز الميكروفون..."
                  className="w-full bg-[#06080C] border border-[#1E2838] rounded-lg p-2 text-[11px] font-mono text-slate-300 resize-none focus:outline-none"
                />
              </div>
            </div>
          </div>
        )}

        {/* Output Controls */}
        <div className="bg-[#10151E] border border-[#1E2838] rounded-xl p-5 flex flex-col gap-4">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-slate-200">تحكم مكبر الصوت ومخزن التزامن</h2>
            <span className="text-xs text-slate-400">
              {engineLabel === 'raw-pcm' ? 'Raw PCM' : 'Opus ULL'}
            </span>
          </div>

          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between text-xs">
              <span className="text-slate-400">مستوى صوت الإخراج (Master Volume)</span>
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
                applyRxVolume(v, isMuted);
              }}
              className="w-full accent-amber-400 cursor-pointer"
            />
          </div>

          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between text-xs">
              <span className="text-slate-400">مخزن التقطّع (Jitter Buffer) — 0 للإخراج الفوري</span>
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
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-1">
            <button
              type="button"
              onClick={() => {
                const next = !isMuted;
                setIsMuted(next);
                applyRxVolume(volumePct, next);
              }}
              className={`py-2.5 px-4 rounded-xl border text-xs font-semibold flex items-center justify-center gap-2 transition cursor-pointer ${
                isMuted
                  ? 'bg-rose-500/20 border-rose-500/50 text-rose-300'
                  : 'bg-[#161E2B] hover:bg-[#1E2838] border-[#2B384E] text-slate-200'
              }`}
            >
              {isMuted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
              <span>{isMuted ? 'إلغاء كتم السماعة' : 'كتم السماعة'}</span>
            </button>

            <button
              type="button"
              onClick={handleTestSpeaker}
              className="py-2.5 px-4 rounded-xl bg-[#080B10] hover:bg-[#161E2B] border border-[#233044] text-xs font-medium text-slate-200 flex items-center justify-center gap-2 transition cursor-pointer"
            >
              <Play className="w-3.5 h-3.5 text-amber-400" />
              <span>اختبار السماعة وتنشيطها</span>
            </button>
          </div>

          {errorMsg && (
            <div
              data-testid="rx-error-box"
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
            <h2 className="text-base font-bold text-slate-100">موجة الاستقبال الحيّة (RX Speaker Output)</h2>
            <p className="text-xs text-slate-400">
              مخزن حلقي صفري يخرج العينات فور وصولها مباشرة إلى محوّل الصوت DAC
            </p>
          </div>
          <div
            data-testid="rx-conn-status"
            className={`flex items-center gap-1.5 text-xs font-semibold ${currentStatus.colorClass}`}
          >
            {currentStatus.showDot && (
              <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
            )}
            <Radio className="w-3.5 h-3.5" />
            <span>{currentStatus.label}</span>
          </div>
        </div>

        <OscilloscopeCanvas
          samplesRef={samplesRef}
          strokeColor="#fbbf24"
          modeLabel={
            engineLabel === 'raw-pcm' ? 'Zero-Jitter Ring AudioWorklet' : 'WebRTC Opus Playout=0'
          }
          vuLabel="مستوى الإخراج اللحظي"
          testId="rx-canvas"
          onSecondTick={handleSecondTick}
        />

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-2 border-t border-[#1E2838]">
          <div className="bg-[#080B10] border border-[#1E2838] rounded-lg p-3">
            <div className="text-[11px] text-slate-400 mb-1">زمن النقل الفعلي بالشبكة</div>
            <div
              data-testid="rx-net-latency"
              dir="ltr"
              className="font-mono-tabular text-sm font-bold text-amber-400"
            >
              {netLatencyText}
            </div>
          </div>
          <div className="bg-[#080B10] border border-[#1E2838] rounded-lg p-3">
            <div className="text-[11px] text-slate-400 mb-1">كمون عتاد السماعة (DAC)</div>
            <div dir="ltr" className="font-mono-tabular text-sm font-bold text-emerald-400">
              {hwLatencyText}
            </div>
          </div>
          <div className="bg-[#080B10] border border-[#1E2838] rounded-lg p-3">
            <div className="text-[11px] text-slate-400 mb-1">تأخير المخزن المؤقت</div>
            <div dir="ltr" className="font-mono-tabular text-sm font-bold text-slate-100">
              {bufferDelayMs} ms
            </div>
          </div>
          <div className="bg-[#080B10] border border-[#1E2838] rounded-lg p-3">
            <div className="text-[11px] text-slate-400 mb-1">الحزم الصوتية المستلمة</div>
            <div
              data-testid="rx-pkt-count"
              dir="ltr"
              className="font-mono-tabular text-sm font-bold text-cyan-400"
            >
              {pktCount} pkt
            </div>
          </div>
        </div>

        <audio ref={audioElRef} autoPlay playsInline className="hidden" />
      </div>
    </section>
  );
}
