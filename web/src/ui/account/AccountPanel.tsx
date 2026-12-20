import { Send } from 'lucide-react';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { failureText } from '../../core/failure';
import { paint } from '../brands';
import { Button, Dialog, Soon, Switch, useToast } from '../kit';
import { Avatar } from '../primitives';
import { rowDomId } from '../settings/sections';
import { useInvisible, useTelegramAccount } from '../useTelegramAccount';
import { useSignOut } from './actions';
import { TelegramButton, useSignIn } from './TelegramButton';
import './account.css';

/**
 * «Настройки → Аккаунты → Telegram» (шаг 6, spec §7.12) — строка тем же устройством, что у Яндекс Музыки: плашка
 * цвета сервиса, имя, состояние и действие справа.
 *
 * - Не вошёл и вход открыт — «Встречи и беседы — на всех ваших устройствах» и залитая кнопка «Войти через Telegram»
 *   (возврат — сюда же, `signIn('settings')`); во встрече кнопки нет — вход уводит страницу к Telegram и оборвал бы
 *   разговор.
 * - Вошёл — лицо вместо плашки, имя со знаком Telegram, «Выйти» и раскрытая панель под строкой: «Невидимка» (как в
 *   Mini App) и «Удалить мои данные» — только через диалог, где сказано, что сотрётся.
 * - Вход приостановлен (`paused`: отметка «здесь входили» есть, а служба не отвечает «вошёл») — «Выйти» всё равно
 *   есть (M9).
 * - Входа нет (сайт закрыт для входа; в приложениях Windows и Android — служба без входа по коду, шаг 6.1) —
 *   «Скоро», плашка серая, как до шага 6. В приложениях кнопка открывает окно входа по коду — и во встрече тоже.
 * - Каталог ещё не ответил (до 15 с, чаще во встрече) — плашка серая и без действия: ни синего, ни «Скоро» до ответа.
 *
 * Цвет Telegram у строки — только когда она предлагает вход кнопкой или называет вошедшего (знак у имени). Нажатое
 * исчезает («Выйти», удаление) — фокус остаётся на строке, а не падает в начало окна. В узком окне под подпись уходит
 * только длинная кнопка входа (`data-stack`); «Скоро» и короткое «Выйти» остаются справа, как «Подключить» соседа.
 */
export function TelegramAccountRow({ inMeeting = false }: { inMeeting?: boolean }) {
  const { t } = useTranslation();
  const toast = useToast();
  const account = useTelegramAccount();
  const self = useRef<HTMLDivElement>(null);
  const settle = () => requestAnimationFrame(() => self.current?.focus({ preventScroll: true }));
  const signIn = useSignIn('settings');
  const signOut = useSignOut(settle);
  const signOutAll = useSignOut(settle, true);
  const invisible = useInvisible(account.me);
  const [asking, setAsking] = useState(false);
  const [erasing, setErasing] = useState(false);
  const [eraseError, setEraseError] = useState('');
  const name = t(($) => $.accounts.telegram.name);
  const { status, me } = account;

  const erase = async () => {
    setEraseError('');
    setErasing(true);
    try {
      const outcome = await account.erase();
      setAsking(false);
      // Служба ответила «не вошёл» — стирать было нечем: сказать это, а не «Данные удалены».
      toast.add({
        title: outcome === 'erased' ? t(($) => $.account.erase.done) : t(($) => $.account.erase.again),
      });
      settle();
    } catch (problem) {
      setEraseError(failureText(problem, 'telegram'));
    } finally {
      setErasing(false);
    }
  };

  /**
   * Кнопка входа есть на самом деле: вход открыт, человек не вошёл и не во встрече — кроме приложений (шаг 6.1): там
   * вход — окно с кодом, а не уход страницы, и разговор он не обрывает.
   */
  const offering = status === 'out' && account.available && (!inMeeting || !account.leaves);
  const soon = account.ready && status === 'out' && !account.available;
  const painted = offering || status === 'in' || status === 'paused';
  const hint =
    status === 'in'
      ? t(($) => $.account.panel.signedIn)
      : status === 'paused'
        ? t(($) => $.account.paused)
        : status === 'out' && account.available
          ? inMeeting && account.leaves
            ? t(($) => $.account.panel.fromHome)
            : t(($) => $.account.panel.pitch)
          : null;
  return (
    <div
      ref={self}
      tabIndex={-1}
      className="setting-row setting-account account-setting"
      id={rowDomId('account-telegram')}
      data-service="telegram"
      data-stack={offering ? '' : undefined}
      data-state={status}
      aria-busy={status === 'checking' || (status === 'out' && !account.ready) || undefined}
      style={painted ? paint('telegram') : undefined}
    >
      <div className="setting-account__who">
        {status === 'in' && me ? (
          <span className="account-setting__face" aria-hidden="true">
            <Avatar name={me.name} src={me.avatar} />
          </span>
        ) : (
          <span className="setting-account__icon" aria-hidden="true">
            <Send size={20} />
          </span>
        )}
        <div className="setting-row__text">
          <span className="setting-row__label account-setting__name">
            <span className="account-setting__text" title={status === 'in' && me ? me.name : undefined}>
              {status === 'in' && me ? me.name : name}
            </span>
            {status === 'in' && <Send size={12} aria-hidden="true" />}
          </span>
          {hint && <span className="setting-row__hint">{hint}</span>}
        </div>
      </div>
      <div className="setting-row__control">
        {soon ? (
          <Soon />
        ) : status === 'in' || status === 'paused' ? (
          <Button size="sm" variant="quiet" loading={signOut.busy} onClick={() => void signOut.run()}>
            {t(($) => $.account.signOut)}
          </Button>
        ) : (
          offering && <TelegramButton size="sm" busy={signIn.busy} onClick={() => void signIn.start()} />
        )}
      </div>
      {signIn.error && (
        <p className="setting-row__below setting-note" data-tone="danger" role="alert">
          {signIn.error}
        </p>
      )}
      {signIn.dialog}
      {status === 'in' && me && (
        <div className="setting-row__below">
          <div className="account-panel">
            <Switch
              className="account-panel__switch"
              checked={invisible.invisible}
              onCheckedChange={invisible.toggle}
              label={t(($) => $.telegram.hub.profile.invisible.label)}
              description={t(($) => $.telegram.hub.profile.invisible.hint)}
            />
            {invisible.error !== null && (
              <p className="setting-note" data-tone="danger" role="alert">
                {failureText(invisible.error, 'telegram')}
              </p>
            )}
            <div className="account-panel__everywhere">
              <div className="setting-row__text">
                <span className="setting-row__label">{t(($) => $.account.signOutAll)}</span>
                <span className="setting-row__hint">{t(($) => $.account.signOutAllHint)}</span>
              </div>
              <Button size="sm" loading={signOutAll.busy} onClick={() => void signOutAll.run()}>
                {t(($) => $.account.signOutAll)}
              </Button>
            </div>
            <div className="account-panel__foot">
              <Button
                size="sm"
                variant="quiet"
                className="account-panel__erase"
                onClick={() => {
                  setEraseError('');
                  setAsking(true);
                }}
              >
                {t(($) => $.telegram.hub.profile.erase.action)}
              </Button>
            </div>
          </div>
        </div>
      )}
      <Dialog
        open={asking}
        onOpenChange={(open) => {
          // Пока служба стирает, диалог не закрыть: итог — «не вошёл» и тост или причина отказа здесь же.
          if (!erasing) setAsking(open);
        }}
        title={t(($) => $.telegram.hub.profile.erase.title)}
        description={t(($) => $.account.erase.body)}
        size="sm"
        footer={
          <>
            <Button disabled={erasing} onClick={() => setAsking(false)}>
              {t(($) => $.telegram.hub.profile.erase.keep)}
            </Button>
            <Button variant="danger" loading={erasing} onClick={() => void erase()}>
              {t(($) => $.telegram.hub.profile.erase.action)}
            </Button>
            {eraseError && (
              <p className="setting-note account-dialog__error" data-tone="danger" role="alert">
                {eraseError}
              </p>
            )}
          </>
        }
      />
    </div>
  );
}

/**
 * «Настройки → Профиль» (шаг 6): под карточкой — «Войти через Telegram» или «Вы вошли как {{name}}» и «Выйти». Только
 * на сайте и только когда вход открыт (или человек вошёл); во встрече кнопки входа нет — как в «Аккаунтах».
 */
export function ProfileAccountLine({ inMeeting = false }: { inMeeting?: boolean }) {
  const { t } = useTranslation();
  const account = useTelegramAccount();
  const self = useRef<HTMLDivElement>(null);
  const signIn = useSignIn('settings');
  const signOut = useSignOut(() => requestAnimationFrame(() => self.current?.focus({ preventScroll: true })));
  const { status, me } = account;
  const out = status === 'out' && account.available && (!inMeeting || !account.leaves);
  if (!out && status !== 'in' && status !== 'paused') return null;
  return (
    <div
      ref={self}
      tabIndex={-1}
      className="setting-row setting-account account-line"
      data-stack={out ? '' : undefined}
      style={paint('telegram')}
    >
      <div className="setting-row__text">
        <span className="setting-row__label account-setting__name">
          <span className="account-setting__text">
            {status === 'in' && me
              ? t(($) => $.account.signedAs, { name: me.name })
              : t(($) => $.accounts.telegram.name)}
          </span>
          {status === 'in' && <Send size={12} aria-hidden="true" />}
        </span>
        {status !== 'in' && (
          <span className="setting-row__hint">
            {status === 'paused' ? t(($) => $.account.paused) : t(($) => $.account.panel.pitch)}
          </span>
        )}
      </div>
      <div className="setting-row__control">
        {out ? (
          <TelegramButton size="sm" busy={signIn.busy} onClick={() => void signIn.start()} />
        ) : (
          <Button size="sm" variant="quiet" loading={signOut.busy} onClick={() => void signOut.run()}>
            {t(($) => $.account.signOut)}
          </Button>
        )}
      </div>
      {signIn.error && (
        <p className="setting-row__below setting-note" data-tone="danger" role="alert">
          {signIn.error}
        </p>
      )}
      {signIn.dialog}
    </div>
  );
}
