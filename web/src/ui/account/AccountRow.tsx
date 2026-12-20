import { ChevronsUpDown, EyeOff, LogOut, MonitorSmartphone, Send, UserRound } from 'lucide-react';
import type { RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { failureText } from '../../core/failure';
import { paint } from '../brands';
import {
  Menu,
  MenuContent,
  MenuGroup,
  MenuItem,
  MenuLabel,
  MenuSeparator,
  MenuSwitchItem,
  MenuTrigger,
  useToast,
} from '../kit';
import { Avatar } from '../primitives';
import { useInvisible, useTelegramAccount } from '../useTelegramAccount';
import { useSignOut } from './actions';
import { useSignIn } from './TelegramButton';
import './account.css';

/**
 * Строка аккаунта внизу панели главной (шаг 6, выбор владельца В1) — первая в `home-nav__foot`, над «Настройками»,
 * как аккаунт у ChatGPT и Claude.
 *
 * Не вошёл — тихая строка-ссылка «Войти через Telegram», как соседние «Настройки» и «Помощь», только самолётик цветом
 * марки. Вошёл — лицо, имя со знаком Telegram и шеврон: меню «Невидимка» (переключатель прямо в меню), «Аккаунт»
 * («Настройки → Аккаунты») и «Выйти». Отметка «здесь входили» есть, а служба на «кто вошёл» не отвечает «вошёл»
 * (`paused`: вход выключен ступенью, сбой) — строка остаётся, и в меню есть «Выйти» (M9).
 *
 * Свёрнутая панель — только знак (лицо или самолётик) с подсказкой `title`; выдвижная (под бургером) закрывается перед
 * «Аккаунтом». Входа нет (сайт закрыт для входа, служба без входа в приложениях) и человек не вошёл — строки нет. В
 * приложении Windows или Android (шаг 6.1) строка открывает окно входа по коду.
 * `foot` — подвал панели: после «Выйти» нажатое пропадает вместе с меню, и фокус встаёт на первую кнопку подвала —
 * «Войти через Telegram», если вход открыт, иначе «Настройки».
 */
export function AccountRow(props: AccountRowProps) {
  const toast = useToast();
  const signIn = useSignIn('home', (text) => toast.add({ title: text, type: 'danger' }));
  // Окно входа по коду (приложения, шаг 6.1) — рядом со строкой, а не в ней: оно живёт и после входа, до «Готово»,
  // когда строка уже «вошёл».
  return (
    <>
      <AccountRowLine {...props} signIn={signIn} />
      {signIn.dialog}
    </>
  );
}

interface AccountRowProps {
  collapsed: boolean;
  onSettings: (section?: string) => void;
  /** Закрыть выдвижную панель: «Аккаунт» открывает настройки поверх главной. */
  onLeave: () => void;
  foot: RefObject<HTMLElement | null>;
}

function AccountRowLine({
  collapsed,
  onSettings,
  onLeave,
  foot,
  signIn,
}: AccountRowProps & { signIn: ReturnType<typeof useSignIn> }) {
  const { t } = useTranslation();
  const toast = useToast();
  const account = useTelegramAccount();
  const invisible = useInvisible(account.me, (problem) =>
    toast.add({ title: failureText(problem, 'telegram'), type: 'danger' }),
  );
  const settle = () =>
    requestAnimationFrame(() => foot.current?.querySelector<HTMLElement>('button, a[href]')?.focus());
  const signOut = useSignOut(settle);
  const signOutAll = useSignOut(settle, true);

  const { status, me } = account;
  if (status === 'out') {
    if (!account.available) return null;
    const label = signIn.busy ? t(($) => $.account.opening) : t(($) => $.account.signIn);
    return (
      <button
        type="button"
        className="home-nav__link account-row"
        style={paint('telegram')}
        title={collapsed ? label : undefined}
        aria-busy={signIn.busy || undefined}
        disabled={signIn.busy}
        onClick={() => void signIn.start()}
      >
        <Send size={20} aria-hidden="true" className="account-row__plane" />
        <span className="home-nav__text">{label}</span>
      </button>
    );
  }
  if (status === 'checking')
    return (
      <div className="home-nav__link account-row" aria-busy="true" data-checking="">
        <span className="account-row__face account-row__face--blank" aria-hidden="true" />
        <span className="home-nav__text">{t(($) => $.accounts.telegram.name)}</span>
      </div>
    );

  const name = me?.name ?? t(($) => $.accounts.telegram.name);
  return (
    <Menu>
      <MenuTrigger
        render={
          <button
            type="button"
            className="home-nav__link account-row"
            style={paint('telegram')}
            aria-label={t(($) => $.account.menu, { name })}
            title={collapsed ? name : undefined}
          >
            {me ? (
              <span className="account-row__face">
                <Avatar name={me.name} src={me.avatar} />
              </span>
            ) : (
              <Send size={20} aria-hidden="true" className="account-row__plane" />
            )}
            <span className="home-nav__text account-row__name" title={collapsed ? undefined : name}>
              {name}
            </span>
            {me && <Send size={12} aria-hidden="true" className="account-row__mark" />}
            <ChevronsUpDown size={16} aria-hidden="true" className="account-row__chevron" />
          </button>
        }
      />
      <MenuContent side="top" align="start" className="account-menu">
        {status === 'in' ? (
          <>
            <MenuSwitchItem
              icon={<EyeOff />}
              checked={invisible.invisible}
              onCheckedChange={invisible.toggle}
              hint={t(($) => $.telegram.hub.profile.invisible.hint)}
            >
              {t(($) => $.telegram.hub.profile.invisible.label)}
            </MenuSwitchItem>
            <MenuItem
              icon={<UserRound />}
              onClick={() => {
                onLeave();
                onSettings('accounts');
              }}
            >
              {t(($) => $.account.settings)}
            </MenuItem>
          </>
        ) : (
          <MenuGroup>
            <MenuLabel className="account-menu__note">{t(($) => $.account.paused)}</MenuLabel>
          </MenuGroup>
        )}
        <MenuSeparator />
        <MenuItem icon={<LogOut />} disabled={signOut.busy} onClick={() => void signOut.run()}>
          {t(($) => $.account.signOut)}
        </MenuItem>
        {status === 'in' && (
          <MenuItem
            icon={<MonitorSmartphone />}
            disabled={signOutAll.busy}
            onClick={() => void signOutAll.run()}
          >
            {t(($) => $.account.signOutAll)}
          </MenuItem>
        )}
      </MenuContent>
    </Menu>
  );
}
