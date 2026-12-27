// @vitest-environment node
import { createECDH, ECDH } from 'node:crypto';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { type Bytes, concat } from './bytes';
import {
  aesGcmOpen,
  aesGcmSeal,
  generateEcdhPair,
  generateSignPair,
  hkdf,
  hmac,
  hmacVerify,
  importEcdhPublic,
  importSignPublic,
  importTestEcdhPair,
  importTestSignPair,
  isPoint,
  sha256,
  sign,
  verify,
} from './prim';
import { flip, hex, patch, random, sequence, toHex } from './test-kit';

const ascii = (text: string) => new TextEncoder().encode(text);

describe('SHA-256', () => {
  it('известный ответ: FIPS 180-4, пример «abc» (NIST, SHA256.pdf)', async () => {
    expect(toHex(await sha256(ascii('abc')))).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  it('пустой вход', async () => {
    expect(toHex(await sha256(new Uint8Array(0)))).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
  });
});

describe('HMAC-SHA-256', () => {
  const cases = [
    {
      name: 'RFC 4231, §4.2, случай 1',
      key: hex('0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b'),
      data: ascii('Hi There'),
      mac: hex('b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7'),
    },
    {
      name: 'RFC 4231, §4.3, случай 2',
      key: ascii('Jefe'),
      data: ascii('what do ya want for nothing?'),
      mac: hex('5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843'),
    },
  ];

  it.each(cases)('известный ответ: $name', async ({ key, data, mac }) => {
    expect(toHex(await hmac(key, data))).toBe(toHex(mac));
    expect(await hmacVerify(key, data, mac)).toBe(true);
  });

  it('hmacVerify: испорченная, усечённая и удлинённая метка, чужой ключ, другие данные — нет', async () => {
    const { key, data, mac } = cases[0]!;
    expect(await hmacVerify(key, data, flip(mac, 255))).toBe(false);
    expect(await hmacVerify(key, data, mac.slice(0, 16))).toBe(false);
    expect(await hmacVerify(key, data, concat(mac, hex('00')))).toBe(false);
    expect(await hmacVerify(flip(key), data, mac)).toBe(false);
    expect(await hmacVerify(key, flip(data), mac)).toBe(false);
  });
});

describe('HKDF-SHA-256', () => {
  const ikm = hex('0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b');

  it('известный ответ: RFC 5869, A.1, случай 1', async () => {
    const okm = await hkdf(ikm, hex('000102030405060708090a0b0c'), hex('f0f1f2f3f4f5f6f7f8f9'), 42);
    expect(toHex(okm)).toBe(
      '3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865',
    );
  });

  it('известный ответ: RFC 5869, A.3, случай 3 — пустые salt и info', async () => {
    const okm = await hkdf(ikm, new Uint8Array(0), new Uint8Array(0), 42);
    expect(toHex(okm)).toBe(
      '8da4e775a563c18f715f802a063c5a31b8a11f5c5ee1879ec3454e5f3c738d2d9d201395faa4b61a96c8',
    );
  });

  it('по умолчанию 32 байта — начало длинного ответа', async () => {
    const okm = await hkdf(ikm, hex('000102030405060708090a0b0c'), hex('f0f1f2f3f4f5f6f7f8f9'));
    expect(toHex(okm)).toBe('3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf');
  });
});

describe('AES-256-GCM', () => {
  // NIST CAVP, gcmtestvectors.zip, gcmEncryptExtIV256.rsp: IVlen 96, Taglen 128, Count 0 каждого раздела.
  const plain = {
    name: 'NIST CAVP: PTlen 128, AADlen 0',
    key: hex('31bdadd96698c204aa9ce1448ea94ae1fb4a9a0b3c9d773b51bb1822666b8f22'),
    iv: hex('0d18e06c7c725ac9e362e1ce'),
    pt: hex('2db5168e932556f8089a0622981d017d'),
    aad: undefined,
    sealed: hex('fa4362189661d163fcd6a56d8bf0405a d636ac1bbedd5cc3ee727dc2ab4a9489'),
  };
  const withAad = {
    name: 'NIST CAVP: PTlen 408, AADlen 160',
    key: hex('24501ad384e473963d476edcfe08205237acfd49b5b8f33857f8114e863fec7f'),
    iv: hex('9ff18563b978ec281b3f2794'),
    pt: hex(
      '27f348f9cdc0c5bd5e66b1ccb63ad920ff2219d14e8d631b3872265cf117ee86757accb158bd9abb3868fdc0d0b074b5f01b2c',
    ),
    aad: hex('adb5ec720ccf9898500028bf34afccbcaca126ef'),
    sealed: hex(
      `eb7cb754c824e8d96f7c6d9b76c7d26fb874ffbf1d65c6f64a698d839b0b06145dae82057ad55994cf59ad7f67c0fa5e85fab8
       bc95c532fecc594c36d1550286a7a3f0`,
    ),
  };

  it.each([plain, withAad])('известный ответ: $name', async ({ key, iv, pt, aad, sealed }) => {
    expect(toHex(await aesGcmSeal(key, iv, pt, aad))).toBe(toHex(sealed));
    expect(toHex((await aesGcmOpen(key, iv, sealed, aad))!)).toBe(toHex(pt));
  });

  it('пустой открытый текст: одна метка в 16 байт, открывается пустым', async () => {
    const sealed = await aesGcmSeal(plain.key, plain.iv, new Uint8Array(0));
    expect(sealed).toHaveLength(16);
    expect(await aesGcmOpen(plain.key, plain.iv, sealed)).toEqual(new Uint8Array(0));
  });

  it('чужой ключ, другой iv, другие проверяемые данные, испорченный и усечённый шифртекст — null', async () => {
    const { key, iv, aad, sealed } = withAad;
    expect(await aesGcmOpen(flip(key), iv, sealed, aad)).toBeNull();
    expect(await aesGcmOpen(key, flip(iv), sealed, aad)).toBeNull();
    expect(await aesGcmOpen(key, iv, sealed, flip(aad))).toBeNull();
    expect(await aesGcmOpen(key, iv, sealed)).toBeNull();
    expect(await aesGcmOpen(key, iv, flip(sealed), aad)).toBeNull();
    expect(await aesGcmOpen(key, iv, flip(sealed, sealed.length * 8 - 1), aad)).toBeNull();
    expect(await aesGcmOpen(key, iv, sealed.slice(0, -1), aad)).toBeNull();
    expect(await aesGcmOpen(key, iv, sealed.slice(0, 15), aad)).toBeNull();
    expect(await aesGcmOpen(key, iv, new Uint8Array(0), aad)).toBeNull();
  });

  it('ключ не 32 байта и iv не 12 — RangeError и при сборке, и при открытии', async () => {
    const { key, iv, pt, sealed } = plain;
    for (const [wrongKey, wrongIv] of [
      [key.slice(0, 16), iv],
      [concat(key, hex('00')), iv],
      [key, iv.slice(0, 11)],
      [key, concat(iv, hex('00000000'))],
    ] as const) {
      await expect(aesGcmSeal(wrongKey, wrongIv, pt)).rejects.toThrow(RangeError);
      await expect(aesGcmOpen(wrongKey, wrongIv, sealed)).rejects.toThrow(RangeError);
    }
  });
});

describe('пары ключей', () => {
  it('личная часть неизвлекаема, открытая — 65 байт несжатой точки', async () => {
    for (const pair of [await generateSignPair(), await generateEcdhPair()]) {
      expect(pair.privateKey.extractable).toBe(false);
      expect(pair.publicRaw).toHaveLength(65);
      expect(pair.publicRaw[0]).toBe(0x04);
      await expect(crypto.subtle.exportKey('jwk', pair.privateKey)).rejects.toThrow();
    }
  });

  it('назначение ключей: подпись — только подписывать, ECDH — только выводить биты', async () => {
    const signing = await generateSignPair();
    const agreement = await generateEcdhPair();
    expect(signing.privateKey.usages).toEqual(['sign']);
    expect(signing.publicKey.usages).toEqual(['verify']);
    expect(agreement.privateKey.usages).toEqual(['deriveBits']);
    expect(agreement.publicKey.usages).toEqual([]);
  });

  it('две пары подряд — разные', async () => {
    expect(toHex((await generateSignPair()).publicRaw)).not.toBe(toHex((await generateSignPair()).publicRaw));
  });
});

describe('подпись ECDSA P-256', () => {
  const data = ascii('csk1');

  it('64 байта r ‖ s; своя проверяется, в том числе импортированным ключом', async () => {
    const pair = await generateSignPair();
    const signature = await sign(pair.privateKey, data);
    expect(signature).toHaveLength(64);
    expect(await verify(pair.publicKey, signature, data)).toBe(true);
    expect(await verify((await importSignPublic(pair.publicRaw))!, signature, data)).toBe(true);
  });

  it('чужой ключ, испорченный байт подписи, другие данные — нет', async () => {
    const pair = await generateSignPair();
    const signature = await sign(pair.privateKey, data);
    expect(await verify((await generateSignPair()).publicKey, signature, data)).toBe(false);
    for (const bit of [0, 255, 256, 511])
      expect(await verify(pair.publicKey, flip(signature, bit), data)).toBe(false);
    expect(await verify(pair.publicKey, signature, flip(data))).toBe(false);
    expect(await verify(pair.publicKey, new Uint8Array(64), data)).toBe(false);
  });

  it('длина 63, 65 и пустая — нет', async () => {
    const pair = await generateSignPair();
    const signature = await sign(pair.privateKey, data);
    expect(await verify(pair.publicKey, signature.slice(0, 63), data)).toBe(false);
    expect(await verify(pair.publicKey, concat(signature, hex('00')), data)).toBe(false);
    expect(await verify(pair.publicKey, new Uint8Array(0), data)).toBe(false);
  });

  it('движок бросил на подписи — она не годна, как и у aesGcmOpen', async () => {
    const pair = await generateSignPair();
    const signature = await sign(pair.privateKey, sequence(5));
    const engine = vi.spyOn(crypto.subtle, 'verify').mockRejectedValueOnce(new Error('engine'));
    onTestFinished(() => engine.mockRestore());
    expect(await verify(pair.publicKey, signature, sequence(5))).toBe(false);
    expect(engine).toHaveBeenCalledTimes(1);
    expect(await verify(pair.publicKey, signature, sequence(5))).toBe(true);
  });
});

describe('импорт открытого ключа', () => {
  it.each([
    ['importSignPublic', importSignPublic, generateSignPair],
    ['importEcdhPublic', importEcdhPublic, generateEcdhPair],
  ] as const)('%s: только 65 байт с 0x04 и точка на кривой', async (_, load, generate) => {
    const { publicRaw } = await generate();
    expect(await load(publicRaw)).not.toBeNull();
    const compressed = concat(Uint8Array.of(0x02 | (publicRaw[64]! & 1)), publicRaw.slice(1, 33));
    expect(await load(compressed)).toBeNull();
    // Гибридный вид X9.62 (0x06, 0x07) — те же 65 байт, но не вид спецификации.
    expect(await load(patch(publicRaw, 0, [0x06 | (publicRaw[64]! & 1)]))).toBeNull();
    expect(await load(flip(publicRaw, 519))).toBeNull();
    expect(await load(concat(hex('04'), sequence(64, 1)))).toBeNull();
    expect(await load(concat(hex('04'), new Uint8Array(64)))).toBeNull();
    expect(await load(publicRaw.slice(0, 64))).toBeNull();
    expect(await load(concat(publicRaw, hex('00')))).toBeNull();
    expect(await load(new Uint8Array(0))).toBeNull();
    expect(await load(hex('00'))).toBeNull();
  });
});

describe('точка на кривой', () => {
  /** SEC 2, 2.4.2 (FIPS 186-4, D.1.2.3): модуль поля и образующая P-256. */
  const P = hex('ffffffff00000001000000000000000000000000ffffffffffffffffffffffff');
  const [GX, GY] = [
    hex('6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296'),
    hex('4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5'),
  ];
  const point = (x: Bytes, y: Bytes) => concat(hex('04'), x, y);
  /** Число на `by` больше, той же длины. */
  const plus = (bytes: Bytes, by: number) =>
    hex((BigInt(`0x${toHex(bytes)}`) + BigInt(by)).toString(16).padStart(2 * bytes.length, '0'));

  it('образующая и точки, построенные движком, — на кривой', async () => {
    expect(isPoint(point(GX, GY))).toBe(true);
    for (const generate of [generateSignPair, generateEcdhPair, generateEcdhPair, generateEcdhPair])
      expect(isPoint((await generate()).publicRaw)).toBe(true);
  });

  it('нули, переставленные координаты, один бит в x или в y — нет', () => {
    const zero = new Uint8Array(32);
    for (const [x, y] of [
      [zero, zero],
      [GY, GX],
      [GX, zero],
      [zero, GY],
    ] as const)
      expect(isPoint(point(x, y))).toBe(false);
    for (const bit of [0, 7, 128, 254, 255]) {
      expect(isPoint(point(flip(GX, bit), GY))).toBe(false);
      expect(isPoint(point(GX, flip(GY, bit)))).toBe(false);
    }
  });

  it('координата не меньше модуля поля — отказ, а не приведение', () => {
    const number = (value: number) => plus(new Uint8Array(32), value);
    // Точка с малой координатой помещается в те же 32 байта и вторым видом, `x + p` или `y + p`. Свидетель — OpenSSL.
    const root = (x: Bytes) => {
      const whole = ECDH.convertKey(concat(hex('02'), x), 'prime256v1', undefined, undefined, 'uncompressed');
      return new Uint8Array(whole as Buffer).slice(33);
    };
    const wide = hex('6916fac45e568b6b9e2e2ecd611b282e5fcc40a3067d601057f879ce5a8a73cc');
    expect([number(1), plus(P, -1)].map(toHex)).toContain(toHex(root(wide)));
    for (const small of [0, 5]) {
      expect(isPoint(point(number(small), root(number(small))))).toBe(true);
      expect(isPoint(point(plus(P, small), root(number(small))))).toBe(false);
    }
    expect(isPoint(point(wide, number(1)))).toBe(true);
    expect(isPoint(point(wide, plus(P, 1)))).toBe(false);
    const ones = new Uint8Array(32).fill(0xff);
    for (const over of [P, plus(P, 1), ones])
      for (const [a, b] of [
        [over, GY],
        [GX, over],
        [over, over],
      ] as const)
        expect(isPoint(point(a, b))).toBe(false);
  });

  it('другая длина или другой первый байт — нет', () => {
    const whole = point(GX, GY);
    for (const first of [0x00, 0x02, 0x03, 0x05, 0x06, 0x07])
      expect(isPoint(patch(whole, 0, [first]))).toBe(false);
    // Та же точка с лишним нулём перед `y` — тоже другая длина.
    const padded = concat(hex('04'), GX, hex('00'), GY);
    for (const bytes of [new Uint8Array(0), hex('00'), whole.slice(0, 64), concat(whole, hex('00')), padded])
      expect(isPoint(bytes)).toBe(false);
  });

  it('независимый судья — OpenSSL: согласие в каждом из 12 000 случаев', { timeout: 60_000 }, () => {
    const { int, bytes, pick } = random(190);
    const judge = createECDH('prime256v1');
    judge.setPrivateKey(sequence(32, 1));
    const accepted = (raw: Bytes) => {
      try {
        judge.computeSecret(raw);
        return true;
      } catch {
        return false;
      }
    };
    const valid = () => {
      const pair = createECDH('prime256v1');
      pair.setPrivateKey(patch(bytes(32), 0, [int(0, 0x7f)]));
      return new Uint8Array(pair.getPublicKey());
    };
    const honest = Array.from({ length: 1000 }, valid);
    const counts = { on: 0, off: 0 };
    for (let i = 0; i < 12_000; i++) {
      let raw = concat(hex('04'), bytes(64));
      if (i % 3 > 0) raw = pick(honest);
      if (i % 3 === 2) for (let bits = int(1, 3); bits > 0; bits--) raw = flip(raw, int(8, 519));
      const on = accepted(raw);
      if (isPoint(raw) !== on) throw new Error(`disagreement at case ${i}`);
      counts[on ? 'on' : 'off']++;
    }
    expect(counts.on).toBeGreaterThanOrEqual(4000);
    expect(counts.off).toBeGreaterThanOrEqual(7500);
  });

  it.each([
    ['importSignPublic', importSignPublic, generateSignPair],
    ['importEcdhPublic', importEcdhPublic, generateEcdhPair],
  ] as const)('%s: негодная точка до движка не доходит, годную судит и он', async (_, load, generate) => {
    const { publicRaw } = await generate();
    const imported = vi.spyOn(crypto.subtle, 'importKey');
    onTestFinished(() => imported.mockRestore());
    expect(await load(flip(publicRaw, 519))).toBeNull();
    expect(await load(point(P, GY))).toBeNull();
    expect(await load(concat(hex('04'), new Uint8Array(64)))).toBeNull();
    expect(imported).not.toHaveBeenCalled();
    expect(await load(publicRaw)).not.toBeNull();
    expect(imported).toHaveBeenCalledTimes(1);
    imported.mockRejectedValueOnce(new DOMException('refused', 'DataError'));
    expect(await load(publicRaw)).toBeNull();
  });
});

describe('тестовые пары из JWK', () => {
  // RFC 6979, A.2.5 (P-256): личный ключ и открытая точка образца.
  const jwk = {
    kty: 'EC',
    crv: 'P-256',
    d: 'ya-p2EW6dRZrXCFXZ7HWk05Qw9s26JsSe4piKxIPZyE',
    x: 'YP7UuiVanTHJYet0xjVtaMBJuJI7Yfps5mliLmDyn7Y',
    y: 'eQP-EAi4vJmkGunpVii8ZPLxsgwtfp9Rd6PClNRGIpk',
  };

  it('открытая точка — из x и y; подпись сходится', async () => {
    const pair = await importTestSignPair(jwk);
    expect(toHex(pair.publicRaw)).toBe(
      '0460fed4ba255a9d31c961eb74c6356d68c049b8923b61fa6ce669622e60f29fb6' +
        '7903fe1008b8bc99a41ae9e95628bc64f2f1b20c2d7e9f5177a3c294d4462299',
    );
    const signature = await sign(pair.privateKey, sequence(5));
    expect(await verify(pair.publicKey, signature, sequence(5))).toBe(true);
  });

  it('ECDH — та же точка', async () => {
    const pair = await importTestEcdhPair(jwk);
    expect(toHex(pair.publicRaw)).toBe(toHex((await importTestSignPair(jwk)).publicRaw));
    expect(pair.privateKey.usages).toEqual(['deriveBits']);
  });
});
