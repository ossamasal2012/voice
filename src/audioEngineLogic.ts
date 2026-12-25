export function normalizeRoomCode(raw: string): string {
  const arabicDigits = '٠١٢٣٤٥٦٧٨٩';
  const normalizedDigits = raw.replace(/[٠-٩]/g, (d) => String(arabicDigits.indexOf(d)));
  return normalizedDigits
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 12);
}

export function isValidRoomCode(raw: string): boolean {
  const code = normalizeRoomCode(raw);
  return code.length >= 4 && code.length <= 12;
}

export function generateRoomCode(length = 6, randomFn: () => number = Math.random): string {
  const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  let result = '';
  for (let i = 0; i < length; i++) {
    const idx = Math.floor(randomFn() * alphabet.length);
    result += alphabet[idx];
  }
  return result;
}

/**
 * Munge WebRTC SDP to minimize Opus frame packetization (10ms) and disable
 * extra FEC/DTX buffering for lowest possible audio latency.
 */
export function optimizeOpusSdpForUltraLowLatency(sdp: string, maxBitrateBps = 128000): string {
  if (!sdp || !sdp.includes('opus/48000')) return sdp;

  const opusMatch = sdp.match(/a=rtpmap:(\d+)\s+opus\/48000/i);
  if (!opusMatch) return sdp;
  const pt = opusMatch[1];

  const desiredParams = `minptime=10;ptime=10;useinbandfec=0;usedtx=0;cbr=1;maxaveragebitrate=${maxBitrateBps}`;
  const fmtpRegex = new RegExp(`a=fmtp:${pt}\\s+([^\\r\\n]+)`, 'i');

  if (fmtpRegex.test(sdp)) {
    return sdp.replace(fmtpRegex, (_full, existing) => {
      const cleaned = existing
        .split(';')
        .map((p: string) => p.trim())
        .filter(
          (p: string) =>
            p &&
            !p.startsWith('minptime=') &&
            !p.startsWith('ptime=') &&
            !p.startsWith('useinbandfec=') &&
            !p.startsWith('usedtx=') &&
            !p.startsWith('cbr=') &&
            !p.startsWith('maxaveragebitrate=')
        );
      return `a=fmtp:${pt} ${[...cleaned, desiredParams].join(';')}`;
    });
  }

  return sdp.replace(
    new RegExp(`(a=rtpmap:${pt}\\s+opus\\/48000[^\\r\\n]*\\r?\\n)`, 'i'),
    `$1a=fmtp:${pt} ${desiredParams}\r\n`
  );
}

/**
 * Convert Float32 [-1..1] samples to Int16 PCM buffer with symmetric clamping.
 */
export function float32ToInt16(input: Float32Array): Int16Array {
  const output = new Int16Array(input.length);
  for (let i = 0; i < input.length; i++) {
    const s = Math.max(-1, Math.min(1, input[i]));
    output[i] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
  }
  return output;
}

/**
 * Convert Int16 PCM samples back to Float32 [-1..1].
 */
export function int16ToFloat32(input: Int16Array): Float32Array {
  const output = new Float32Array(input.length);
  for (let i = 0; i < input.length; i++) {
    const v = input[i];
    output[i] = v < 0 ? v / 32768 : v / 32767;
  }
  return output;
}

/**
 * Calculate audio RMS amplitude [0..1] and dBFS [-96..0].
 */
export function computeAudioLevel(samples: Float32Array): { rms: number; peak: number; dbfs: number } {
  if (samples.length === 0) {
    return { rms: 0, peak: 0, dbfs: -96 };
  }
  let sumSq = 0;
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const abs = Math.abs(samples[i]);
    if (abs > peak) peak = abs;
    sumSq += samples[i] * samples[i];
  }
  const rms = Math.sqrt(sumSq / samples.length);
  const dbfs = rms > 1e-5 ? Math.max(-96, 20 * Math.log10(rms)) : -96;
  return { rms, peak, dbfs };
}

/**
 * Calculate buffer latency in milliseconds for a given sample count and sample rate.
 */
export function samplesToLatencyMs(samples: number, sampleRate = 48000): number {
  if (sampleRate <= 0 || samples <= 0) return 0;
  return (samples / sampleRate) * 1000;
}

/**
 * Format Arabic status label for camera + microphone availability.
 */
export function formatMediaStatusLabel(cameraOn: boolean, micOn: boolean): string {
  if (cameraOn && micOn) return 'كاميرا + ميكروفون';
  if (cameraOn) return 'كاميرا فقط';
  if (micOn) return 'ميكروفون فقط';
  return 'مكتوم / صامت';
}

const SDV1_MAGIC = [0x53, 0x44, 0x56, 0x31]; // "SDV1"

/**
 * Wrap encoded JPEG frame bytes with a 4-byte "SDV1" header for multiplexed WS/DataChannel relay.
 */
export function encodeVideoRelayPacket(jpegBytes: Uint8Array): ArrayBuffer {
  const out = new Uint8Array(4 + jpegBytes.byteLength);
  out[0] = SDV1_MAGIC[0];
  out[1] = SDV1_MAGIC[1];
  out[2] = SDV1_MAGIC[2];
  out[3] = SDV1_MAGIC[3];
  out.set(jpegBytes, 4);
  return out.buffer;
}

/**
 * Check whether an ArrayBuffer starts with the 4-byte "SDV1" video frame header.
 */
export function isVideoRelayPacket(buf: ArrayBuffer): boolean {
  if (buf.byteLength < 5) return false;
  const view = new Uint8Array(buf, 0, 4);
  return (
    view[0] === SDV1_MAGIC[0] &&
    view[1] === SDV1_MAGIC[1] &&
    view[2] === SDV1_MAGIC[2] &&
    view[3] === SDV1_MAGIC[3]
  );
}

/**
 * Extract JPEG payload bytes from an "SDV1" binary frame packet, or null if not video.
 */
export function extractVideoRelayPayload(buf: ArrayBuffer): Uint8Array | null {
  if (!isVideoRelayPacket(buf)) return null;
  return new Uint8Array(buf, 4);
}
