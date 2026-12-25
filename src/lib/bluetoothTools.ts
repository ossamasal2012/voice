export interface BluetoothScanResult {
  ok: boolean;
  message: string;
  deviceName?: string;
  deviceId?: string;
}

export function isWebBluetoothSupported(): boolean {
  return typeof navigator !== 'undefined' && 'bluetooth' in navigator;
}

export async function scanNearbyBluetoothDevice(): Promise<BluetoothScanResult> {
  const nav = navigator as Navigator & {
    bluetooth?: {
      requestDevice: (opts: {
        acceptAllDevices: boolean;
        optionalServices: string[];
      }) => Promise<{ name?: string; id: string }>;
    };
  };

  if (!nav.bluetooth) {
    return {
      ok: false,
      message:
        'متصفحك الحالي لا يدعم Web Bluetooth API (يتطلب Chrome أو Edge على سطح المكتب أو Android). استخدم «رمز الاقتران المباشر» أدناه للربط عبر Bluetooth PAN أو هوتسبوت.',
    };
  }

  try {
    const device = await nav.bluetooth.requestDevice({
      acceptAllDevices: true,
      optionalServices: ['generic_access', 'device_information', 'battery_service'],
    });
    return {
      ok: true,
      deviceName: device.name || 'جهاز بلوتوث غير مسمى',
      deviceId: device.id,
      message: `تم رصد الجهاز: ${device.name || 'جهاز بلوتوث'} (${device.id}). يمكنك الآن استخدام الاقتران المباشر لنقل حزم الصوت.`,
    };
  } catch (err) {
    const e = err as Error;
    if (e?.name === 'NotFoundError') {
      return { ok: false, message: 'تم إلغاء اختيار جهاز البلوتوث.' };
    }
    return {
      ok: false,
      message: `تعذر إكمال الفحص: ${e?.message || 'تحقق من تشغيل البلوتوث في النظام.'}`,
    };
  }
}
