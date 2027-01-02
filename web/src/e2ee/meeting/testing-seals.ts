import { label } from '../csk1/bytes';

/**
 * Только для тестов: чем и под каким номером на этой странице запечатан каждый кусок каждого файла — «ключ номер». Один и
 * тот же дважды — и содержимое обоих раскрыто, какой бы дорогой до этого ни дошло.
 */
export interface Seals {
  readonly pairs: string[];
  readonly keys: Set<string>;
  stop(): void;
}

const hex = (bytes: BufferSource) => Buffer.from(bytes as Uint8Array).toString('hex');
const FILE = hex(label('csk1 file'));

/** Звать раньше `openRoom`: её часы ждут и этой криптографии. */
export function watchSeals(): Seals {
  const { subtle } = crypto;
  const raw = new WeakMap<CryptoKey, string>();
  const seals: Seals = { pairs: [], keys: new Set(), stop: () => {} };
  const own = subtle as unknown as Record<string, unknown>;
  const [importKey, encrypt] = [subtle.importKey.bind(subtle), subtle.encrypt.bind(subtle)];
  own.importKey = async (...args: Parameters<SubtleCrypto['importKey']>) => {
    const key = await importKey(...args);
    if (args[0] === 'raw') raw.set(key, hex(args[1] as BufferSource));
    return key;
  };
  own.encrypt = async (...args: Parameters<SubtleCrypto['encrypt']>) => {
    const { iv, additionalData } = args[0] as AesGcmParams;
    if (additionalData && hex(additionalData).startsWith(FILE)) {
      seals.keys.add(raw.get(args[1])!);
      seals.pairs.push(`${raw.get(args[1])} ${hex(iv)}`);
    }
    return encrypt(...args);
  };
  seals.stop = () => {
    delete own.importKey;
    delete own.encrypt;
  };
  return seals;
}
