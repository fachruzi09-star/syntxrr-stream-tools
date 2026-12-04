// Focused tests: Mode B RTMP/stream-key validation must reject values that produce a broken URL.
// Run via: bun run src/services/__tests__/modeBRtmpValidation.test.ts

import { validateModeBRtmpConfig } from '../modeBController';

function assert(condition: unknown, message: string): void {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) {
    throw new Error(`Assertion failed (${message}): expected=${String(expected)} actual=${String(actual)}`);
  }
}

function runRtmpValidationTests(): void {
  // 1. Konfigurasi valid tetap valid dan URL akhir benar.
  const valid = validateModeBRtmpConfig('rtmp://live.twitch.tv/app/', 'live_123456_abc');
  assertEqual(valid.valid, true, '1a: URL RTMP valid diterima');
  assertEqual(valid.rtmpUrl, 'rtmp://live.twitch.tv/app/live_123456_abc', '1b: trailing slash tidak menggandakan /');
  assertEqual(valid.serverError, undefined, '1c: tidak ada error server');
  assertEqual(valid.streamKeyError, undefined, '1d: tidak ada error stream key');

  const validRtmps = validateModeBRtmpConfig('rtmps://a.rtmp.youtube.com/live2', 'abcd-efgh-ijkl');
  assertEqual(validRtmps.valid, true, '1e: RTMPS diterima');

  // 2. Host kosong / URL tidak masuk akal ditolak (sebelumnya lolos regex).
  const emptyHost = validateModeBRtmpConfig('rtmp://?', 'key');
  assertEqual(emptyHost.valid, false, '2a: URL tanpa host ditolak');
  assert(Boolean(emptyHost.serverError), '2b: alasan penolakan host diberikan');
  assertEqual(emptyHost.rtmpUrl, undefined, '2c: URL tidak dibentuk untuk server tidak valid');

  const bareScheme = validateModeBRtmpConfig('rtmp://', 'key');
  assertEqual(bareScheme.valid, false, '2d: skema tanpa host ditolak');

  // 3. Kredensial di URL ditolak agar Stream Key tetap satu-satunya rahasia.
  const credentials = validateModeBRtmpConfig('rtmp://user:pass@live.twitch.tv/app', 'key');
  assertEqual(credentials.valid, false, '3a: URL dengan kredensial ditolak');
  assert(
    (credentials.serverError || '').toLowerCase().includes('username'),
    '3b: alasan penolakan kredensial jelas',
  );

  // 4. Query/fragmen pada server ditolak (akan merusak URL akhir).
  const withQuery = validateModeBRtmpConfig('rtmp://live.twitch.tv/app?x=1', 'key');
  assertEqual(withQuery.valid, false, '4a: query pada URL server ditolak');

  // 5. Stream key dengan spasi/#/? ditolak karena memotong URL RTMP.
  for (const badKey of ['bad key', 'key#fragment', 'key?query', 'key\nnewline']) {
    const result = validateModeBRtmpConfig('rtmp://live.twitch.tv/app', badKey);
    assertEqual(result.valid, false, `5a: stream key "${badKey.replace(/\n/g, '\\n')}" ditolak`);
    assert(Boolean(result.streamKeyError), '5b: alasan penolakan stream key diberikan');
    assertEqual(result.rtmpUrl, undefined, '5c: URL tidak dibentuk dari stream key tidak valid');
  }

  // 6. Stream key kosong tetap ditolak dengan pesan yang jelas.
  const missingKey = validateModeBRtmpConfig('rtmp://live.twitch.tv/app', '   ');
  assertEqual(missingKey.valid, false, '6a: stream key kosong ditolak');
  assertEqual(missingKey.hasStreamKey, false, '6b: hasStreamKey=false untuk key kosong');
  assert(
    (missingKey.summaryError || '').length > 0,
    '6c: ringkasan error tersedia untuk UI',
  );

  // 7. Protokol selain RTMP/RTMPS ditolak.
  const wrongScheme = validateModeBRtmpConfig('https://live.twitch.tv/app', 'key');
  assertEqual(wrongScheme.valid, false, '7a: skema non-RTMP ditolak');

  // 8. Spasi di sekitar nilai dirapikan, bukan dianggap bagian dari key.
  const padded = validateModeBRtmpConfig('  rtmp://live.twitch.tv/app  ', '  live_123  ');
  assertEqual(padded.valid, true, '8a: spasi tepi dirapikan');
  assertEqual(padded.rtmpUrl, 'rtmp://live.twitch.tv/app/live_123', '8b: URL akhir bersih');
}

runRtmpValidationTests();
console.log('modeBRtmpValidation: all assertions passed');
