import { useEffect, useRef, useState } from 'react';
import { Mic, MicOff, Video, VideoOff } from 'lucide-react';
import { formatMediaStatusLabel } from '../audioEngineLogic';

interface VideoStageProps {
  role: 'host' | 'receiver';
  remoteLabel: string;
  localLabel: string;
  remoteStream: MediaStream | null;
  remoteFallbackUrl: string;
  localStream: MediaStream | null;
  isConnected: boolean;
  remoteCameraOn: boolean;
  remoteMicOn: boolean;
  localCameraOn: boolean;
  localMirrored?: boolean;
}

export function VideoStage({
  role,
  remoteLabel,
  localLabel,
  remoteStream,
  remoteFallbackUrl,
  localStream,
  isConnected,
  remoteCameraOn,
  remoteMicOn,
  localCameraOn,
  localMirrored = true,
}: VideoStageProps) {
  const remoteVideoRef = useRef<HTMLVideoElement | null>(null);
  const localVideoRef = useRef<HTMLVideoElement | null>(null);
  const [hasWebRtcFrames, setHasWebRtcFrames] = useState<boolean>(false);

  useEffect(() => {
    const vid = remoteVideoRef.current;
    if (!vid) return;

    if (!remoteStream) {
      vid.srcObject = null;
      setHasWebRtcFrames(false);
      return;
    }

    vid.srcObject = remoteStream;
    vid.play().catch(() => {});

    const checkFrames = () => {
      const hasLiveVideo =
        vid.videoWidth > 0 &&
        vid.videoHeight > 0 &&
        remoteStream.getVideoTracks().some((t) => t.readyState === 'live' && !t.muted);
      setHasWebRtcFrames(hasLiveVideo);
    };

    checkFrames();
    const timer = setInterval(checkFrames, 400);
    vid.addEventListener('loadeddata', checkFrames);
    vid.addEventListener('resize', checkFrames);

    return () => {
      clearInterval(timer);
      vid.removeEventListener('loadeddata', checkFrames);
      vid.removeEventListener('resize', checkFrames);
    };
  }, [remoteStream]);

  useEffect(() => {
    const vid = localVideoRef.current;
    if (!vid) return;
    if (localStream) {
      vid.srcObject = localStream;
      vid.play().catch(() => {});
    } else {
      vid.srcObject = null;
    }
  }, [localStream]);

  const showWebRtcVideo = remoteCameraOn && hasWebRtcFrames;
  const showFallbackImg = Boolean(remoteFallbackUrl) && !showWebRtcVideo && (remoteCameraOn || isConnected);
  const showRemoteVideo = showWebRtcVideo || showFallbackImg;

  return (
    <div className="relative w-full aspect-video bg-[#06080C] border border-[#1E2838] rounded-xl overflow-hidden">
      {/* Native WebRTC Remote Video */}
      <video
        ref={remoteVideoRef}
        data-testid={`remote-video-${role}`}
        autoPlay
        playsInline
        muted
        className={`w-full h-full object-cover ${showWebRtcVideo ? 'block' : 'hidden'}`}
      />

      {/* Binary SDV1 Relay Fallback Video (used automatically when P2P UDP/ICE is blocked) */}
      {showFallbackImg && (
        <img
          src={remoteFallbackUrl}
          data-testid={`remote-video-fallback-${role}`}
          alt={`بث كاميرا ${remoteLabel}`}
          className="w-full h-full object-cover block"
        />
      )}

      {/* Standby Slate when Remote Camera is Off */}
      {!showRemoteVideo && (
        <div
          data-testid={`remote-standby-${role}`}
          className="absolute inset-0 flex flex-col items-center justify-center gap-3 px-6 text-center bg-gradient-to-b from-[#0A0F18] to-[#06080C]"
        >
          <div className="w-12 h-12 rounded-2xl bg-[#101724] border border-[#233044] flex items-center justify-center text-slate-400">
            <VideoOff className="w-6 h-6" />
          </div>
          <div className="flex flex-col gap-1">
            <p className="text-sm font-semibold text-slate-200">
              {isConnected
                ? remoteCameraOn
                  ? `جاري مزامنة كاميرا ${remoteLabel}...`
                  : `كاميرا ${remoteLabel} متوقفة حالياً`
                : `بانتظار انضمام ${remoteLabel} للغرفة`}
            </p>
            <p className="text-xs text-slate-400">
              {isConnected
                ? 'يمكنك فتح كاميرتك وميكروفونك في أي لحظة للتواصل المرئي والصوتي الفوري'
                : 'بمجرد الاتصال ستظهر صورة وصوت الطرف الآخر هنا فوراً'}
            </p>
          </div>
        </div>
      )}

      {/* Top Overlay: Remote Identity & Camera/Mic Status */}
      <div className="absolute top-3 left-3 right-3 flex items-center justify-between gap-2 pointer-events-none">
        <div className="px-2.5 py-1 rounded-lg bg-[#080B10]/85 border border-[#233044] backdrop-blur-sm flex items-center gap-2 text-xs text-slate-200">
          <span
            className={`w-2 h-2 rounded-full ${
              isConnected ? 'bg-emerald-400' : 'bg-slate-500'
            }`}
          />
          <span className="font-semibold">{remoteLabel}</span>
          {isConnected && (
            <span className="text-slate-400 font-medium">
              · {formatMediaStatusLabel(remoteCameraOn, remoteMicOn)}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <span
            className={`px-2 py-1 rounded-lg bg-[#080B10]/85 border backdrop-blur-sm flex items-center gap-1 text-[11px] font-medium ${
              remoteCameraOn
                ? 'border-emerald-500/40 text-emerald-300'
                : 'border-[#233044] text-slate-400'
            }`}
          >
            {remoteCameraOn ? <Video className="w-3.5 h-3.5" /> : <VideoOff className="w-3.5 h-3.5" />}
          </span>
          <span
            className={`px-2 py-1 rounded-lg bg-[#080B10]/85 border backdrop-blur-sm flex items-center gap-1 text-[11px] font-medium ${
              remoteMicOn
                ? 'border-cyan-500/40 text-cyan-300'
                : 'border-[#233044] text-slate-400'
            }`}
          >
            {remoteMicOn ? <Mic className="w-3.5 h-3.5" /> : <MicOff className="w-3.5 h-3.5" />}
          </span>
        </div>
      </div>

      {/* Bottom Corner Floating Local Camera PiP */}
      {localCameraOn && localStream && (
        <div className="absolute bottom-3 left-3 w-32 sm:w-44 aspect-video rounded-lg overflow-hidden border border-cyan-400/50 bg-[#080B10] shadow-lg">
          <video
            ref={localVideoRef}
            data-testid={`local-video-${role}`}
            autoPlay
            playsInline
            muted
            className={`w-full h-full object-cover ${localMirrored ? '-scale-x-100' : ''}`}
          />
          <span className="absolute bottom-1 right-1.5 px-1.5 py-0.5 rounded bg-[#080B10]/80 text-[10px] font-semibold text-cyan-300 pointer-events-none">
            {localLabel} (أنت)
          </span>
        </div>
      )}
    </div>
  );
}
