import { useId, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowLeft, Link2, ScanLine } from 'lucide-react';
import { failureText } from '../../core/failure';
import { Button } from '../../ui/kit';
import type { TelegramPlace } from '../api';
import { PlaceMark } from '../Place';
import { Screen } from '../Screen';
import './bind.css';

/** Знаков в коротком коде: `XXXX-XXXX` (служба: `bindcode`, алфавит без `0 O 1 I L U`). */
const SHORT = 8;
/** Длинный код в QR-ссылке Mini App (`startapp=k…`): `k` и 22 знака base64url. */
const LONG = /^k[A-Za-z0-9_-]{22}$/;

/**
 * Маска короткого кода: только буквы и цифры, не больше восьми, дефис — после четвёртого. Регистр — как ввели: служба
 * сравнивает без учёта регистра, а заглавными код только рисуется (`text-transform`).
 */
export function maskCode(raw: string): string {
  const chars = raw.replace(/[^0-9a-z]/gi, '').slice(0, SHORT);
  return chars.length > 4 ? `${chars.slice(0, 4)}-${chars.slice(4)}` : chars;
}

/** Длинный код из текста QR: ссылка Mini App с `startapp=k…`. Чужой QR, не ссылка, другой параметр — `null`. */
export function longCode(qr: string): string | null {
  try {
    const value = new URL(qr).searchParams.get('startapp');
    return value && LONG.test(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * «Привязать существующую» (шаг 4б): админ беседы привязывает к месту встречу, которая уже есть в Cord. Код выдаёт
 * создатель встречи в Cord (панель «Telegram»): на телефоне его QR берёт сканер Telegram — «Сканировать QR» (из
 * ссылки в QR — длинный код, `via: qr`), на Desktop и в Web сканера нет — только поле. Короткий код — 28 px, как его
 * показывает Cord, две группы по четыре; уходит как введён.
 *
 * `onRedeem` — привязка и вход; отказ, который остаётся на этом экране (код не подошёл, устарел, «слишком часто»,
 * служба не ответила), он бросает — экран говорит его словами под полем. Прочие отказы (не админ, сеанс кончился,
 * у места уже есть встреча) ведут на свои экраны сами.
 */
export function Redeem({
  place,
  scan,
  onRedeem,
  onBack,
}: {
  place: TelegramPlace;
  /** Сканер QR Telegram; нет — не телефон. */
  scan?: (text: string, accept: (qr: string) => boolean) => Promise<string | null>;
  onRedeem: (code: string, via?: 'qr') => Promise<void>;
  onBack: () => void;
}) {
  const { t } = useTranslation();
  const field = useId();
  const hint = useId();
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState<'code' | 'qr' | null>(null);
  const [error, setError] = useState('');
  const full = code.replace('-', '').length === SHORT;

  const redeem = async (value: string, via?: 'qr') => {
    setBusy(via ?? 'code');
    setError('');
    try {
      await onRedeem(value, via);
    } catch (problem) {
      setError(failureText(problem, 'telegram'));
    } finally {
      setBusy(null);
    }
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (full && !busy) void redeem(code);
  };
  const scanQr = async () => {
    if (!scan || busy) return;
    setError('');
    const qr = await scan(
      t(($) => $.telegram.bind.redeem.scanText),
      (text) => longCode(text) !== null,
    );
    const long = qr ? longCode(qr) : null;
    if (long) await redeem(long, 'qr');
  };

  return (
    <Screen
      mark={<PlaceMark place={place} />}
      title={t(($) => $.telegram.bind.redeem.title)}
      body={t(($) => $.telegram.bind.redeem.body)}
    >
      {scan && (
        <Button
          variant="primary"
          size="lg"
          icon={<ScanLine />}
          loading={busy === 'qr'}
          disabled={!!busy}
          onClick={() => void scanQr()}
        >
          {t(($) => $.telegram.bind.redeem.scan)}
        </Button>
      )}
      <form className="tg-bind-code" onSubmit={submit} noValidate>
        <label className="tg-bind-code__label" htmlFor={field}>
          {t(($) => $.telegram.bind.redeem.label)}
        </label>
        <input
          id={field}
          className="tg-bind-code__input"
          value={code}
          onChange={(event) => setCode(maskCode(event.target.value))}
          placeholder="XXXX-XXXX"
          inputMode="text"
          autoCapitalize="characters"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          maxLength={SHORT + 1}
          aria-invalid={!!error || undefined}
          aria-describedby={error ? hint : undefined}
        />
        {error && (
          <p id={hint} className="tg-bind-code__error" role="alert">
            {error}
          </p>
        )}
        <Button
          type="submit"
          variant={scan ? 'secondary' : 'primary'}
          size="lg"
          icon={<Link2 />}
          loading={busy === 'code'}
          disabled={!full || !!busy}
        >
          {t(($) => $.telegram.bind.redeem.submit)}
        </Button>
      </form>
      <Button variant="quiet" size="lg" icon={<ArrowLeft />} onClick={onBack}>
        {t(($) => $.telegram.bind.back)}
      </Button>
    </Screen>
  );
}
