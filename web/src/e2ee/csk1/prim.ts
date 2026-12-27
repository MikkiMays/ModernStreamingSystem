import type { Bytes } from './bytes';

/**
 * Примитивы CSK1 (`csk1-wire.md`, §1) — тонкая обёртка над WebCrypto: P-256 (ECDSA, ECDH), HKDF, HMAC, AES-256-GCM,
 * SHA-256. Своей криптографии здесь нет: всё, в чём участвует секрет, считает движок. Сами считаем одно — лежит ли
 * чужая точка на кривой (`isPoint`). Недоверенное (точка, подпись, шифртекст) даёт `null` или `false`; исключение
 * значит ошибку нашего кода.
 */

const { subtle } = globalThis.crypto;

const HMAC = { name: 'HMAC', hash: 'SHA-256' };
const ECDSA = { name: 'ECDSA', namedCurve: 'P-256' };
const ECDSA_SHA256 = { name: 'ECDSA', hash: 'SHA-256' };
const ECDH = { name: 'ECDH', namedCurve: 'P-256' };

const POINT_BYTES = 65;
const COORDINATE_BYTES = 32;
const SIGNATURE_BYTES = 64;

/** Кривая P-256, `y² = x³ − 3x + b` над полем из `p` элементов: SEC 2 v2, §2.4.2; FIPS 186-4, D.1.2.3. */
const P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
const B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn;

/** Пара ECDSA P-256; `publicRaw` — 65 байт несжатой точки, как в карточке (§3.1). */
export interface SignPair {
  publicRaw: Bytes;
  publicKey: CryptoKey;
  privateKey: CryptoKey;
}

/** Пара ECDH P-256. */
export interface EcdhPair {
  publicRaw: Bytes;
  publicKey: CryptoKey;
  privateKey: CryptoKey;
}

export async function sha256(data: Bytes): Promise<Bytes> {
  return new Uint8Array(await subtle.digest('SHA-256', data));
}

/** HMAC-SHA-256, все 32 байта. */
export async function hmac(key: Bytes, data: Bytes): Promise<Bytes> {
  const imported = await subtle.importKey('raw', key, HMAC, false, ['sign']);
  return new Uint8Array(await subtle.sign('HMAC', imported, data));
}

/** Сверка полной метки — средствами WebCrypto, за постоянное время (§1). Метка другой длины не сходится. */
export async function hmacVerify(key: Bytes, data: Bytes, mac: Bytes): Promise<boolean> {
  const imported = await subtle.importKey('raw', key, HMAC, false, ['verify']);
  return subtle.verify('HMAC', imported, mac, data);
}

/** HKDF-SHA-256, извлечение и расширение (§1); выход — `length` байт. */
export async function hkdf(ikm: Bytes, salt: Bytes, info: Bytes, length = 32): Promise<Bytes> {
  return hkdfFrom(await subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']), salt, info, length);
}

/** То же от уже импортированного исходного ключа: парный секрет байтами наружу не выходит (§2). */
export async function hkdfFrom(ikm: CryptoKey, salt: Bytes, info: Bytes, length = 32): Promise<Bytes> {
  return new Uint8Array(
    await subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, ikm, length * 8),
  );
}

/** WebCrypto принял бы и AES-128, и `iv` любой длины; в протоколе — только 32 и 12 байт (§5.2). */
async function aesKey(key: Bytes, iv: Bytes, usage: 'encrypt' | 'decrypt'): Promise<CryptoKey> {
  if (key.length !== 32) throw new RangeError('csk1: AES-GCM key must be 32 bytes');
  if (iv.length !== 12) throw new RangeError('csk1: AES-GCM iv must be 12 bytes');
  return subtle.importKey('raw', key, 'AES-GCM', false, [usage]);
}

const NO_AAD: Bytes = new Uint8Array(0);

/** Шифртекст и за ним метка в 16 байт. */
export async function aesGcmSeal(
  key: Bytes,
  iv: Bytes,
  plaintext: Bytes,
  aad: Bytes = NO_AAD,
): Promise<Bytes> {
  const imported = await aesKey(key, iv, 'encrypt');
  const algorithm = { name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 };
  return new Uint8Array(await subtle.encrypt(algorithm, imported, plaintext));
}

/** Открытый текст или `null`: не тот ключ, `iv`, проверяемые данные либо испорченные байты — различить их нельзя. */
export async function aesGcmOpen(
  key: Bytes,
  iv: Bytes,
  sealed: Bytes,
  aad: Bytes = NO_AAD,
): Promise<Bytes | null> {
  const imported = await aesKey(key, iv, 'decrypt');
  try {
    const algorithm = { name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 };
    return new Uint8Array(await subtle.decrypt(algorithm, imported, sealed));
  } catch {
    return null;
  }
}

async function exported(pair: CryptoKeyPair): Promise<SignPair & EcdhPair> {
  const publicRaw = new Uint8Array(await subtle.exportKey('raw', pair.publicKey));
  return { publicRaw, publicKey: pair.publicKey, privateKey: pair.privateKey };
}

/** Пара подписи строки (`IK`, §2). Личная часть неизвлекаема. */
export async function generateSignPair(): Promise<SignPair> {
  return exported(await subtle.generateKey(ECDSA, false, ['sign', 'verify']));
}

/** Пара согласования строки (`EK`, §2). Личная часть неизвлекаема. */
export async function generateEcdhPair(): Promise<EcdhPair> {
  return exported(await subtle.generateKey(ECDH, false, ['deriveBits']));
}

const integer = (bytes: Bytes) => bytes.reduce((value, byte) => (value << 8n) | BigInt(byte), 0n);

/**
 * Годная ли это точка P-256: 65 байт несжатого вида с `0x04` (§1) — сжатый и гибридный дали бы одному ключу несколько
 * записей; обе координаты меньше модуля поля; уравнение кривой сходится. Кофактор кривой — единица, поэтому большего
 * от точки не нужно, а бесконечность таким видом не записать.
 *
 * Это предикат над открытым значением: секрета в нём нет, и время счёта ничего не говорит.
 */
export function isPoint(raw: Bytes): boolean {
  if (raw.length !== POINT_BYTES || raw[0] !== 0x04) return false;
  const x = integer(raw.subarray(1, 1 + COORDINATE_BYTES));
  const y = integer(raw.subarray(1 + COORDINATE_BYTES));
  return x < P && y < P && (y * y - (x * x * x - 3n * x + B)) % P === 0n;
}

/** Открытый ключ из чужой карточки: первым точку судим сами, движок при импорте — вторым. */
async function importPoint(
  raw: Bytes,
  algorithm: EcKeyImportParams,
  usages: KeyUsage[],
): Promise<CryptoKey | null> {
  if (!isPoint(raw)) return null;
  try {
    return await subtle.importKey('raw', raw, algorithm, true, usages);
  } catch {
    return null;
  }
}

export function importSignPublic(raw: Bytes): Promise<CryptoKey | null> {
  return importPoint(raw, ECDSA, ['verify']);
}

export function importEcdhPublic(raw: Bytes): Promise<CryptoKey | null> {
  return importPoint(raw, ECDH, []);
}

/** 64 байта `r ‖ s` (§1). Каждый вызов даёт другую подпись, поэтому ни в один хэш она не входит. */
export async function sign(privateKey: CryptoKey, data: Bytes): Promise<Bytes> {
  return new Uint8Array(await subtle.sign(ECDSA_SHA256, privateKey, data));
}

/** Подпись чужая: движок, бросивший на ней, — тоже «не годна». */
export async function verify(publicKey: CryptoKey, signature: Bytes, data: Bytes): Promise<boolean> {
  if (signature.length !== SIGNATURE_BYTES) return false;
  try {
    return await subtle.verify(ECDSA_SHA256, publicKey, signature, data);
  } catch {
    return false;
  }
}

async function importTestPair(
  jwk: JsonWebKey,
  algorithm: EcKeyImportParams,
  own: KeyUsage[],
  open: KeyUsage[],
) {
  const { kty, crv, x, y, d } = jwk;
  const privateKey = await subtle.importKey('jwk', { kty, crv, x, y, d }, algorithm, false, own);
  const publicKey = await subtle.importKey('jwk', { kty, crv, x, y }, algorithm, true, open);
  return exported({ privateKey, publicKey });
}

/** Только тестам и векторам: пара из JWK файла векторов (`d`, `x`, `y`). В экспорт модуля (`index.ts`) не входит. */
export function importTestSignPair(jwk: JsonWebKey): Promise<SignPair> {
  return importTestPair(jwk, ECDSA, ['sign'], ['verify']);
}

/** Только тестам и векторам: см. `importTestSignPair`. */
export function importTestEcdhPair(jwk: JsonWebKey): Promise<EcdhPair> {
  return importTestPair(jwk, ECDH, ['deriveBits'], []);
}
