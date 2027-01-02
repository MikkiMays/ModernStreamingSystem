import { useEffect, useState } from 'react';
import type { Admission } from '../api/types';
import { DesktopHome } from './DesktopHome';
import { hasFeature } from '../core/desktop';
import { HomeShell } from './home/HomeShell';
import { Settings } from './Settings';
import { HomeTour } from './onboarding/Onboarding';
import type { Theme } from './primitives';
import type { Destination } from '../core/invitation';
import type { MeetingKind } from '../core/meeting-mode';
import type { LoginResult } from '../core/telegram-account';
import { AccountGreeting } from './account/AccountGreeting';
import { ToastProvider } from './kit';
export { formatCode, openInvite, parseInvite, type Destination } from '../core/invitation';
export { type Theme } from './primitives';
interface HomeProps {
  onCreate: (kind: MeetingKind) => void;
  onJoin: (destination: Destination) => void;
  /** Вернуться во встречу, идущую в соседней вкладке (T52). */
  onResume?: (admission: Admission) => void;
  /** Тема живёт в настройках (T41): главная только передаёт её туда. */
  theme: Theme;
  setTheme: (theme: Theme) => void;
  /** A settings section the host asked to open, and the way to say it has been closed. */
  section?: string;
  onSectionClosed?: () => void;
  /** Итог возврата от Telegram (`?tg=`, шаг 6) — тостом на главной; `onLoginShown` — сказано, итог можно забыть. */
  login?: LoginResult | null;
  /** Вход по коду в приложении (шаг 6.1): «Вы вошли как …» уже сказало окно входа — главная только спросит о полке. */
  loginQuiet?: boolean;
  onLoginShown?: () => void;
}
export function Home(props: HomeProps) {
  const [settings, setSettings] = useState(false);
  // Раздел, с которого открыться. Просит либо оболочка, либо ссылка «О программе» внизу страницы.
  const [section, setSection] = useState<string | undefined>(undefined);
  // Знакомство закрыли мимо его кнопок: подсказка о входе ждёт следующего открытия главной (`LoginHint`).
  const [hintLater, setHintLater] = useState(false);
  // The host can ask for a section by name — the profile block in its sidebar opens the page's
  // own profile settings, because that is where the picture lives.
  useEffect(() => {
    if (props.section) setSettings(true);
  }, [props.section]);
  const open = (named?: string) => {
    setSection(named);
    setSettings(true);
  };
  // Тосты — на всю главную: и панель, и окно настроек («Выйти» в «Аккаунтах»), и итог входа через Telegram.
  return (
    <ToastProvider>
      {/* Оболочка со своей боковой панелью (WinUI) получает узкую главную; Electron — всю главную веба. */}
      {hasFeature('sidebar') ? (
        <DesktopHome onCreate={props.onCreate} onJoin={props.onJoin} onSettings={() => open()} />
      ) : (
        <HomeShell
          onCreate={props.onCreate}
          onJoin={props.onJoin}
          onSettings={open}
          onResume={(admission) => props.onResume?.(admission)}
          hintLater={hintLater}
        />
      )}
      {/* Знакомство (T34) ждёт, пока окно настроек закрыто: «Пройти знакомство» в нём его и запускает. */}
      <HomeTour paused={settings} onEnd={(finished) => setHintLater(!finished)} />
      <Settings
        open={settings}
        section={props.section ?? section}
        theme={props.theme}
        setTheme={props.setTheme}
        onOpenChange={(shown) => {
          setSettings(shown);
          if (!shown) {
            setSection(undefined);
            props.onSectionClosed?.();
          }
        }}
      />
      {/* Только с итогом входа в адресе: иначе ему нечего сказать, а избранное он спросил бы и в клиенте Windows. */}
      {props.login && (
        <AccountGreeting
          result={props.login}
          quiet={props.loginQuiet}
          paused={settings}
          onShown={() => props.onLoginShown?.()}
        />
      )}
    </ToastProvider>
  );
}
