import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeRoomCode,
  isValidRoomCode,
  generateRoomCode,
  optimizeOpusSdpForUltraLowLatency,
  float32ToInt16,
  int16ToFloat32,
  computeAudioLevel,
  samplesToLatencyMs,
  formatMediaStatusLabel,
  encodeVideoRelayPacket,
  isVideoRelayPacket,
  extractVideoRelayPayload,
} from './audioEngineLogic';

test('room code normalization and validation', () => {
  assert.equal(normalizeRoomCode('  ab-92 1x '), 'AB921X');
  assert.equal(normalizeRoomCode('١٢٣٤٥٦'), '123456');
  assert.equal(isValidRoomCode('ab-92'), true);
  assert.equal(isValidRoomCode('123'), false);
  assert.equal(isValidRoomCode(''), false);
});

test('room code generator produces expected length and valid charset', () => {
  const code = generateRoomCode(6, () => 0);
  assert.equal(code, '222222');
  assert.equal(isValidRoomCode(code), true);
});

test('Opus SDP optimization sets minptime=10 and disables FEC/DTX', () => {
  const sampleSdp = [
    'v=0',
    'm=audio 9 UDP/TLS/RTP/SAVPF 111',
    'a=rtpmap:111 opus/48000/2',
    'a=fmtp:111 minptime=20;useinbandfec=1',
  ].join('\r\n');

  const optimized = optimizeOpusSdpForUltraLowLatency(sampleSdp, 128000);
  assert.ok(optimized.includes('minptime=10'));
  assert.ok(optimized.includes('ptime=10'));
  assert.ok(optimized.includes('useinbandfec=0'));
  assert.ok(optimized.includes('usedtx=0'));
  assert.ok(optimized.includes('cbr=1'));
  assert.ok(!optimized.includes('useinbandfec=1'));
});

test('Float32 <-> Int16 PCM roundtrip stays accurate within 16-bit quantization', () => {
  const input = new Float32Array([-1.0, -0.5, 0, 0.5, 1.0]);
  const encoded = float32ToInt16(input);
  assert.equal(encoded[0], -32768);
  assert.equal(encoded[2], 0);
  assert.equal(encoded[4], 32767);

  const decoded = int16ToFloat32(encoded);
  for (let i = 0; i < input.length; i++) {
    assert.ok(Math.abs(decoded[i] - input[i]) < 0.0001);
  }
});

test('audio level computation and sample-to-ms latency math', () => {
  const silence = new Float32Array(128);
  assert.equal(computeAudioLevel(silence).rms, 0);
  assert.equal(computeAudioLevel(silence).dbfs, -96);

  const fullScale = new Float32Array([1, -1, 1, -1]);
  const level = computeAudioLevel(fullScale);
  assert.equal(level.rms, 1);
  assert.equal(level.dbfs, 0);

  const quantumMs = samplesToLatencyMs(128, 48000);
  assert.ok(Math.abs(quantumMs - 2.6666667) < 0.001);
});

test('formatMediaStatusLabel reports accurate camera and mic states', () => {
  assert.equal(formatMediaStatusLabel(true, true), 'كاميرا + ميكروفون');
  assert.equal(formatMediaStatusLabel(true, false), 'كاميرا فقط');
  assert.equal(formatMediaStatusLabel(false, true), 'ميكروفون فقط');
  assert.equal(formatMediaStatusLabel(false, false), 'مكتوم / صامت');
});

test('SDV1 video relay packet wraps and extracts JPEG payloads without colliding with PCM', () => {
  const fakeJpeg = new Uint8Array([0xff, 0xd8, 0x01, 0x02, 0xff, 0xd9]);
  const packet = encodeVideoRelayPacket(fakeJpeg);
  assert.equal(isVideoRelayPacket(packet), true);
  assert.deepEqual(extractVideoRelayPayload(packet), fakeJpeg);

  const pcmSample = float32ToInt16(new Float32Array(128)).buffer as ArrayBuffer;
  assert.equal(isVideoRelayPacket(pcmSample), false);
  assert.equal(extractVideoRelayPayload(pcmSample), null);
});
