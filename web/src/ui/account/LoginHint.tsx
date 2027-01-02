import { Send, X } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { onboarding } from '../../core/onboarding';
import { hideLoginHint, loginHintHidden } from '../../core/telegram-account';
import { paint } from '../brands';
import { IconButton } from '../kit';
import { useStore } from '../primitives';
import { useTelegramAccount } from '../useTelegramAccount';
import { TelegramButton, useSignIn } from './TelegramButton';
import './account.css';

/**
 * Одноразовая подсказка под «Недавними» (выбор владельца В1, рекомендация для телефона: вход в панели там спрятан под
 * бургером). Видна и при пустых «Недавних» — только когда вход открыт, человек не вошёл и на этом устройстве ещё не
 * входили; закрытие помнится (`cord:tg-hint:v1`), после первого входа не возвращается — та же отметка устройства,
 * «Выйти» её не снимает.
 *
 * Первый заход: подсказка ждёт конца знакомства (`HomeTour`, «Готово» или «Пропустить») — его пузырь «1 из 5» у
 * «Новой встречи» ложился на её карточку (задача 11). Закрыли знакомство мимо его кнопок (`later`) — подсказка ждёт
 * следующего открытия главной: от неё страница по центру поднимается, и кнопка уходила из-под нажатия, которым
 * знакомство и закрыли, — первое «Присоединиться» гостя пропадало (02.01.2027).
 */
export function LoginHint({ later }: { later: boolean }) {
  const { t } = useTranslation();
  const account = useTelegramAccount();
  const signIn = useSignIn('home');
  const [hidden, setHidden] = useState(loginHintHidden);
  const toured = useStore(onboarding).tour;
  const title = useId();
  const signedIn = account.status === 'in';
  useEffect(() => {
    if (signedIn) {
      hideLoginHint('signed');
      setHidden(true);
    }
  }, [signedIn]);
  // Окно входа по коду (приложения, шаг 6.1) живёт и после входа — до «Готово», когда подсказки уже нет.
  if (hidden || later || !toured || account.status !== 'out' || !account.available) return signIn.dialog;
  return (
    <section className="account-hint" aria-labelledby={title} style={paint('telegram')}>
      <span className="account-hint__plate" aria-hidden="true">
        <Send size={20} />
      </span>
      <div className="account-hint__text">
        <h2 className="account-hint__title" id={title}>
          {t(($) => $.account.hint.title)}
        </h2>
        <p className="account-hint__body">{t(($) => $.account.hint.body)}</p>
      </div>
      <TelegramButton className="account-hint__go" busy={signIn.busy} onClick={() => void signIn.start()} />
      <IconButton
        label={t(($) => $.account.hint.close)}
        size="sm"
        className="account-hint__close"
        onClick={() => {
          hideLoginHint('closed');
          setHidden(true);
        }}
      >
        <X size={16} />
      </IconButton>
      {signIn.error && (
        <p className="account-hint__error" role="alert">
          {signIn.error}
        </p>
      )}
      {signIn.dialog}
    </section>
  );
}
