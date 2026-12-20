import { useEffect, useId, useState } from 'react';
import { ArrowRight, Home as HomeIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { failureText } from '../../core/failure';
import {
  accountApi,
  loginResultText,
  sessionGone,
  signedOutAnswer,
  takeLoginReturn,
  type AccountMe,
  type LoginResult,
} from '../../core/telegram-account';
import { deviceApi, deviceCodeFromAddress, holdDeviceCode } from '../../core/telegram-device';
import { Button, Field, Input, Logo } from '../kit';
import { BootGate } from '../loader/BootGate';
import { DeviceApprove, type DeviceDoorApi } from './DeviceApprove';
import { TelegramButton } from './TelegramButton';
import './device-approve.css';

/** Что на странице: узнаём, кто вошёл; не вошёл — вход; вошёл — поле кода или вопрос о приложении. */
type View =
  | { kind: 'checking' }
  | { kind: 'out' }
  | { kind: 'enter' }
  | { kind: 'ask'; code: string }
  | { kind: 'failed'; message: string };

/** Дверь сайта: спрос и решение под сессией сайта. */
const siteDoor: DeviceDoorApi = {
  look: (code) => deviceApi.look(code),
  confirm: (code, approve, pick) =>
    pick ? deviceApi.confirm(code, approve, pick) : deviceApi.confirm(code, approve),
};

/**
 * Страница `/device` (шаг 6.1) — подтверждение входа приложения Cord для Windows или Android, открытого на другом
 * устройстве: код — в адресе (QR и «Войти через браузер» приложения) или с экрана приложения руками.
 *
 * Своя дверь вне рабочего места, как `/g` и `/download`: без сессии ядра, встречи и кэша запросов. Кто вошёл, спрашивает
 * службу сама (`web/me`), а не по отметке «здесь входили»: сюда приходят и с устройства, где на сайте ещё не входили.
 * Не вошёл — вход через Telegram с возвратом сюда же (`return: "device"`): код ждёт во вкладке (`cord:tg-device:v1`),
 * итог возврата — фразой (`?tg=`). Код не подошёл или устарел — снова поле кода с фразой службы. Решили — код из вкладки
 * забыт. Страница — не в рамке (`X-Frame-Options: DENY` шлюза): «Подтвердить» не подсунуть под чужую кнопку.
 */
export function DevicePage() {
  const { t } = useTranslation();
  const heading = useId();
  const [code, setCode] = useState<string | null>(null);
  const [view, setView] = useState<View>({ kind: 'checking' });
  const [me, setMe] = useState<AccountMe | null>(null);
  const [result, setResult] = useState<LoginResult | null>(null);
  const [typed, setTyped] = useState('');
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);

  // Тему здесь не выбирают, но выбранную в приложении показывают — как у `/download` и `/support`.
  useEffect(() => {
    document.documentElement.dataset.theme = localStorage.getItem('cord:theme') || 'system';
  }, []);

  const check = async (held: string | null) => {
    setView({ kind: 'checking' });
    try {
      setMe(await accountApi.me());
      setView(held ? { kind: 'ask', code: held } : { kind: 'enter' });
    } catch (error) {
      if (signedOutAnswer(error)) setView({ kind: 'out' });
      else setView({ kind: 'failed', message: failureText(error, 'telegram') });
    }
  };

  useEffect(() => {
    // Итог возврата от Telegram — раньше кода: оба параметра уходят из адреса.
    const back = takeLoginReturn().result;
    if (back && back !== 'ok') setResult(back);
    const held = deviceCodeFromAddress();
    setCode(held);
    void check(held);
  }, []);

  const refused = (error: unknown) => {
    if (sessionGone(error)) {
      setMe(null);
      setView({ kind: 'out' });
      return;
    }
    holdDeviceCode(null);
    setCode(null);
    setProblem(failureText(error, 'telegram'));
    setView({ kind: 'enter' });
  };

  const signIn = async () => {
    setBusy(true);
    setProblem('');
    try {
      await accountApi.login('device');
    } catch (error) {
      setBusy(false);
      setProblem(failureText(error, 'telegram'));
    }
  };

  const title = (
    <h1 id={heading} className="device-page__title">
      {t(($) => $.account.approve.page)}
    </h1>
  );
  let body;
  if (view.kind === 'checking')
    body = (
      <>
        {title}
        <p className="device-page__note" role="status">
          {t(($) => $.account.approve.checking)}
        </p>
      </>
    );
  else if (view.kind === 'failed')
    body = (
      <>
        {title}
        <p className="device-page__problem" role="alert">
          {view.message}
        </p>
        <Button onClick={() => void check(code)}>{t(($) => $.account.approve.retry)}</Button>
      </>
    );
  else if (view.kind === 'out')
    body = (
      <>
        {title}
        {result && (
          <p className="device-page__problem" role="status">
            {loginResultText(t, result)}
          </p>
        )}
        <p className="device-page__note">{t(($) => $.account.approve.signInFirst)}</p>
        <TelegramButton busy={busy} onClick={() => void signIn()} />
        {problem && (
          <p className="device-page__problem" role="alert">
            {problem}
          </p>
        )}
      </>
    );
  else if (view.kind === 'enter')
    body = (
      <>
        {title}
        <form
          className="device-page__form"
          onSubmit={(event) => {
            event.preventDefault();
            const next = typed.trim();
            if (!next) return;
            setProblem('');
            holdDeviceCode(next);
            setCode(next);
            setView({ kind: 'ask', code: next });
          }}
        >
          <Field
            label={t(($) => $.account.approve.field)}
            description={problem ? undefined : t(($) => $.account.approve.enter)}
            error={problem || undefined}
          >
            <Input
              value={typed}
              autoComplete="one-time-code"
              autoCapitalize="characters"
              spellCheck={false}
              enterKeyHint="go"
              maxLength={64}
              className="device-page__code"
              onChange={(event) => setTyped(event.target.value)}
            />
          </Field>
          <Button
            type="submit"
            variant="primary"
            size="lg"
            full
            icon={<ArrowRight />}
            disabled={!typed.trim()}
          >
            {t(($) => $.account.approve.next)}
          </Button>
        </form>
      </>
    );
  else
    body = (
      <DeviceApprove
        door={siteDoor}
        code={view.code}
        who={me ? { name: me.name, avatar: me.avatar } : null}
        onRefused={refused}
        // Решили — код во вкладке больше не нужен.
        onDecided={() => holdDeviceCode(null)}
        after={
          <a className="ui-button ui-button--secondary ui-button--md device-page__home" href="/">
            <span className="ui-button__icon" aria-hidden="true">
              <HomeIcon />
            </span>
            <span className="ui-button__label">{t(($) => $.account.approve.home)}</span>
          </a>
        }
      />
    );

  return (
    <main className="device-page">
      <Logo className="device-page__logo" />
      <section className="device-page__card" aria-labelledby={view.kind === 'ask' ? undefined : heading}>
        {body}
      </section>
      <BootGate />
    </main>
  );
}
