import { useEffect, useState } from 'react';
import QRCode from 'qrcode';

interface RoomQrCodeProps {
  joinUrl: string;
}

export function RoomQrCode({ joinUrl }: RoomQrCodeProps) {
  const [dataUrl, setDataUrl] = useState<string>('');

  useEffect(() => {
    let active = true;
    QRCode.toDataURL(joinUrl, {
      width: 148,
      margin: 1,
      color: {
        dark: '#06b6d4',
        light: '#0b0f17',
      },
    })
      .then((url) => {
        if (active) setDataUrl(url);
      })
      .catch(() => {
        if (active) setDataUrl('');
      });
    return () => {
      active = false;
    };
  }, [joinUrl]);

  if (!dataUrl) return null;

  return (
    <div className="flex items-center gap-3.5 pt-2 border-t border-[#1E2838]">
      <img
        src={dataUrl}
        alt="رمز QR للانضمام السريع من الهاتف"
        width={92}
        height={92}
        className="rounded-lg border border-[#2B384E] shrink-0 bg-[#0B0F17]"
      />
      <div className="text-xs text-slate-400 leading-relaxed">
        <p className="font-semibold text-slate-200 mb-1">امسح الرمز بكاميرا الجهاز الثاني</p>
        <p>سيفتح تبويب الشخص الثاني مباشرة مع إدخال رمز الغرفة تلقائياً.</p>
      </div>
    </div>
  );
}
