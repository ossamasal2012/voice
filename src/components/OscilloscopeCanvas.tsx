import { useEffect, useRef, type MutableRefObject } from 'react';
import { computeAudioLevel } from '../audioEngineLogic';

interface OscilloscopeCanvasProps {
  samplesRef: MutableRefObject<Float32Array>;
  strokeColor: string;
  modeLabel: string;
  vuLabel: string;
  testId: string;
  onSecondTick?: () => void;
}

export function OscilloscopeCanvas({
  samplesRef,
  strokeColor,
  modeLabel,
  vuLabel,
  testId,
  onSecondTick,
}: OscilloscopeCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const dbfsRef = useRef<HTMLSpanElement | null>(null);
  const peakTextRef = useRef<HTMLSpanElement | null>(null);
  const vuBarRef = useRef<HTMLDivElement | null>(null);
  const onSecondTickRef = useRef(onSecondTick);
  onSecondTickRef.current = onSecondTick;

  useEffect(() => {
    let rafId = 0;
    let lastSec = performance.now();

    const draw = () => {
      const now = performance.now();
      if (now - lastSec >= 1000) {
        onSecondTickRef.current?.();
        lastSec = now;
      }

      const samples = samplesRef.current;
      const lvl = computeAudioLevel(samples);
      const peakPct = Math.min(100, Math.round(lvl.peak * 100));

      if (dbfsRef.current) dbfsRef.current.textContent = `${lvl.dbfs.toFixed(1)} dBFS`;
      if (peakTextRef.current) peakTextRef.current.textContent = `${peakPct}%`;
      if (vuBarRef.current) vuBarRef.current.style.width = `${peakPct}%`;

      const canvas = canvasRef.current;
      if (canvas) {
        const rect = canvas.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          const dpr = Math.min(window.devicePixelRatio || 1, 2);
          const w = Math.round(rect.width * dpr);
          const h = Math.round(rect.height * dpr);
          if (canvas.width !== w || canvas.height !== h) {
            canvas.width = w;
            canvas.height = h;
          }
          const ctx = canvas.getContext('2d');
          if (ctx) {
            ctx.clearRect(0, 0, w, h);

            ctx.strokeStyle = 'rgba(148, 163, 184, 0.08)';
            ctx.lineWidth = 1;
            ctx.beginPath();
            for (let g = 1; g < 4; g++) {
              const y = (h / 4) * g;
              ctx.moveTo(0, y);
              ctx.lineTo(w, y);
            }
            for (let gx = 1; gx < 8; gx++) {
              const x = (w / 8) * gx;
              ctx.moveTo(x, 0);
              ctx.lineTo(x, h);
            }
            ctx.stroke();

            ctx.strokeStyle = 'rgba(148, 163, 184, 0.2)';
            ctx.beginPath();
            ctx.moveTo(0, h / 2);
            ctx.lineTo(w, h / 2);
            ctx.stroke();

            ctx.strokeStyle = strokeColor;
            ctx.lineWidth = 2 * dpr;
            ctx.beginPath();
            const len = samples.length;
            for (let i = 0; i < len; i++) {
              const px = (i / Math.max(1, len - 1)) * w;
              const py = h / 2 - samples[i] * (h * 0.42);
              if (i === 0) ctx.moveTo(px, py);
              else ctx.lineTo(px, py);
            }
            ctx.stroke();
          }
        }
      }

      rafId = requestAnimationFrame(draw);
    };

    rafId = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(rafId);
  }, [samplesRef, strokeColor]);

  return (
    <div className="flex flex-col gap-5">
      <div className="relative w-full h-56 sm:h-64 bg-[#06080C] border border-[#1E2838] rounded-xl overflow-hidden">
        <canvas ref={canvasRef} data-testid={testId} className="w-full h-full block" />
        <div className="absolute top-3 left-3.5 right-3.5 flex items-center justify-between pointer-events-none text-xs text-slate-400">
          <span>{modeLabel}</span>
          <span ref={dbfsRef} dir="ltr" className="font-mono-tabular">
            -96.0 dBFS
          </span>
        </div>
      </div>

      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between text-xs font-semibold text-slate-400">
          <span>{vuLabel}</span>
          <span ref={peakTextRef} dir="ltr" className="font-mono-tabular">
            0%
          </span>
        </div>
        <div className="w-full h-2.5 bg-[#0B0F17] border border-[#1E2838] rounded-full overflow-hidden">
          <div
            ref={vuBarRef}
            className="h-full w-0 transition-[width] duration-75 ease-linear bg-gradient-to-r from-cyan-500 via-emerald-500 to-amber-500"
          />
        </div>
      </div>
    </div>
  );
}
