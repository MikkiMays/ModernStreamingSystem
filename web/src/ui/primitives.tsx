import { Dialog } from '@base-ui/react/dialog';
import { useTranslation } from 'react-i18next';
import { isDesktop } from '../core/desktop';
import { X } from 'lucide-react';
import { useState, useSyncExternalStore, type ReactNode, type ButtonHTMLAttributes } from 'react';
import { avatarSource } from '../core/avatar';
import type { Store } from '../core/store';
import { AppIcon } from './brand/Logo';
import { Slider as KitSlider, type SliderProps } from './kit/Slider';

export { AppIcon, Logo } from './brand/Logo';

/**
 * Ссылка на клиент для Windows.
 *
 * Ведёт на `/download` всегда: если сборки на сервере сейчас нет, страница так и скажет.
 * Скрывается лишь там, где бессмысленна, — внутри самого приложения. Номера версии в подсказке
 * нет (T58): его показывает только «О программе», поэтому и спрашивать манифест здесь незачем.
 */
export function DownloadLink({ className = 'shell-download' }: { className?: string }) {
  const { t } = useTranslation();
  if (isDesktop()) return null;
  return (
    <a className={className} href="/download" title={t(($) => $.app.downloadTitle)}>
      <AppIcon size={22} />
      <span>{t(($) => $.app.downloadLabel)}</span>
    </a>
  );
}

export type Theme = 'system' | 'light' | 'dark';
export function useStore<T>(store: Store<T>): T {
  return useSyncExternalStore(store.subscribe, store.get, store.get);
}
/**
 * Часть хранилища: перерисовка — только когда меняется она, а не что-то рядом. `select` отдаёт простое значение
 * (флаг, число, строку): новый объект на каждый вызов перерисовывал бы всегда.
 */
export function useStoreValue<T, U>(store: Store<T>, select: (value: T) => U): U {
  const read = () => select(store.get());
  return useSyncExternalStore(store.subscribe, read, read);
}
/**
 * Отвечает ли устройство на этот запрос вёрстки прямо сейчас.
 *
 * Для случаев, где одним CSS не обойтись: на телефоне часть кнопок не прячется, а переезжает
 * в меню, и это решает разметка, а не стиль. `useSyncExternalStore` — чтобы не расходиться
 * с серверной отрисовкой и не хранить копию состояния, которое и так есть у браузера.
 */
export function useMediaQuery(query: string): boolean {
  const subscribe = (listener: () => void) => {
    if (typeof matchMedia !== 'function') return () => {};
    const media = matchMedia(query);
    media.addEventListener('change', listener);
    return () => media.removeEventListener('change', listener);
  };
  return useSyncExternalStore(
    subscribe,
    () => typeof matchMedia === 'function' && matchMedia(query).matches,
    () => false,
  );
}
export function IconButton({
  label,
  children,
  className = '',
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { label: string }) {
  return (
    <button type="button" aria-label={label} title={label} className={`icon-button ${className}`} {...props}>
      {children}
    </button>
  );
}
/**
 * Прежнее имя ползунка — тот же `Slider` набора (R14): шаг 1, заливка от значения, запись по
 * отпусканию (`onValueCommitted`). Класс `.slider` остаётся: по нему правила кинозала и столов
 * перекрашивают дорожку на тёмном пульте.
 */
export function Slider({ className, ...props }: SliderProps) {
  return <KitSlider {...props} className={className ? `slider ${className}` : 'slider'} />;
}
export function Modal({
  open,
  onOpenChange,
  title,
  description,
  children,
  wide = false,
  // A dialog that has its own «Закрыть» button must not also have a corner cross called the
  // same thing: two controls, one name, and nothing to tell them apart by ear.
  closeLabel,
}: {
  wide?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  children: ReactNode;
  closeLabel?: string;
}) {
  const { t } = useTranslation();
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Backdrop className="modal-backdrop" />
        <Dialog.Popup className={`modal ${wide ? 'modal-wide' : ''}`}>
          <div className="modal-heading">
            <Dialog.Title>{title}</Dialog.Title>
            <Dialog.Close
              render={
                <IconButton label={closeLabel ?? t(($) => $.common.close)}>
                  <X size={20} />
                </IconButton>
              }
            />
          </div>
          {description && <Dialog.Description className="muted">{description}</Dialog.Description>}
          {children}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
/**
 * Адреса картинок, которые на этой странице не загрузились. Промах по картинке служба Telegram считает в общий
 * предел отказов с адреса человека (31-й за 10 минут — 429), а «картинки нет» не кэшируется: без этой памяти
 * каждая новая аватарка с тем же адресом — список закрыли и открыли, плитка ушла в ленту — спросила бы его снова.
 * Цена: если служба лишь ненадолго не отвечала, фото вернётся с новым адресом или перезагрузкой страницы, а до тех
 * пор — буква.
 */
const unloaded = new Set<string>();

export function Avatar({
  name,
  large = false,
  src = null,
}: {
  name: string;
  large?: boolean;
  src?: string | null;
}) {
  const { t } = useTranslation();
  const color = [...name].reduce((a, c) => a + c.charCodeAt(0), 0) % 5;
  // Картинку называет другой участник через комнату: показывается только то, что пускает `avatarSource`
  // (свой data URI или картинка службы Telegram со своего домена), а не любой адрес.
  const picture = avatarSource(src);
  // Не загрузилась (служба недоступна, картинку уже вычистили) — буква, как без картинки. Новый адрес — новая
  // попытка; тот же — нет, и у новой аватарки тоже (`unloaded`).
  const [failed, setFailed] = useState<string | null>(null);
  const shown = picture && picture !== failed && !unloaded.has(picture) ? picture : null;
  return (
    <span className={`avatar avatar-${color} ${large ? 'avatar-large' : ''}`} aria-hidden="true">
      {shown ? (
        <img
          className="avatar-image"
          alt=""
          // Адрес — только картинке в документе. React готовит дерево заранее и не всякое вставляет (прогрев за
          // Suspense, прерванная отрисовка), а `<img>` с адресом идёт за картинкой и из выброшенной заготовки: на
          // кадрах шага 4а вычищенную картинку спрашивали дважды за вход.
          ref={(image) => {
            if (image && image.getAttribute('src') !== shown) image.setAttribute('src', shown);
          }}
          onError={() => {
            unloaded.add(shown);
            setFailed(shown);
          }}
        />
      ) : (
        name.trim().slice(0, 1).toLocaleUpperCase() || t(($) => $.common.guestInitial)
      )}
    </span>
  );
}
