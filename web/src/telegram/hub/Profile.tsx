import { Suspense, useId, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Check, ChevronRight, Copy, ImageUp, Pencil, RotateCcw, Undo2 } from 'lucide-react';
import { avatarTone, hubAvatarLimits, openPicture, usePicture } from '../../core/avatar';
import { failureMessage, failureText, FriendlyError } from '../../core/failure';
import { AvatarCropper } from '../../ui/AvatarCropper';
import {
  Button,
  Dialog,
  Drawer,
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
  Switch,
  useToast,
} from '../../ui/kit';
import { lazyPart } from '../../ui/lazy-part';
import { Avatar } from '../../ui/primitives';
import type { TelegramApi, TelegramMe } from '../api';
import { MascotWindow } from '../art/Mascot';
import { LOOKS, type Look } from '../look';
import type { TelegramShell } from '../sdk';
// Лицо — класс общих частей (`ui/people/people.css`), размер 96 — `hub.css`.
import '../../ui/people/people.css';

/** Профиль — свой запрос, не часть ответа хаба: он меняется только здесь, и опрашивать его незачем. */
const ME_KEY = ['telegram', 'me'] as const;

// Форма обращения — отдельным чанком: она нужна, только когда «Поддержку» нажали.
const ReportForm = lazyPart(() =>
  import('../../ui/support/ReportForm').then((module) => ({ default: module.ReportForm })),
);

/**
 * «Профиль» хаба (шаг 5): кто я в Cord из Telegram и что Cord обо мне помнит.
 *
 * Шапка по центру — фото 96 px, за ней размытое пятно того же фото (без фото — цвет пары буквы): один личный штрих
 * экрана. На фото — карандаш: выбрать своё фото (кадр 320 px, `hubAvatarLimits`) или вернуть фото из Telegram. Имя —
 * из Telegram и только для чтения (своё имя — отдельным шагом, если понадобится). Номер Cord копируется нажатием: по
 * нему поддержка найдёт человека, у которого нет почты.
 *
 * «Невидимка» переключается сразу, не дожидаясь службы; отказ возвращает переключатель и говорит почему под строкой.
 * «Оформление» — облик Mini App: фирменный «Cord» или «Как в Telegram» (`look.ts`); выбор применяется сразу и помнится
 * на устройстве и в облаке Telegram (`shell.setLook`).
 * «Удалить мои данные» — только через диалог, где сказано, что сотрётся; удалось — `onErased` (экран итога Mini
 * App), нет — диалог открыт и под кнопками причина.
 */
export function Profile({
  api,
  shell,
  onErased,
}: {
  api: TelegramApi;
  shell: TelegramShell;
  /** Служба стёрла человека и отозвала его сессии — хабу больше нечего показать. */
  onErased: () => void;
}) {
  const { t } = useTranslation();
  const {
    data: me,
    error,
    refetch,
    isFetching,
  } = useQuery({
    queryKey: ME_KEY,
    queryFn: () => api.me(),
    // Открыл вкладку — свежий профиль: фото в Telegram могли сменить. Повтор — кнопкой.
    staleTime: 0,
    retry: false,
  });
  if (me) return <ProfileView me={me} api={api} shell={shell} onErased={onErased} />;
  if (!error)
    return (
      <div className="tg-profile" aria-busy="true">
        <div className="tg-profile__head">
          <span className="tg-profile__placeholder" />
        </div>
      </div>
    );
  return (
    <div className="tg-hub__empty">
      <MascotWindow pose="sad" />
      <p role="alert">{failureMessage(error, 'telegram')}</p>
      <Button
        className="tg-hub__empty-action"
        icon={<RotateCcw />}
        loading={isFetching}
        onClick={() => void refetch()}
      >
        {t(($) => $.telegram.actions.retry)}
      </Button>
    </div>
  );
}

function ProfileView({
  me,
  api,
  shell,
  onErased,
}: {
  me: TelegramMe;
  api: TelegramApi;
  shell: TelegramShell;
  onErased: () => void;
}) {
  const { t } = useTranslation();
  const client = useQueryClient();
  const toast = useToast();
  const keep = (answer: TelegramMe) => client.setQueryData(ME_KEY, answer);
  const copyLabel = useId();
  const numberId = useId();
  const lookLabel = useId();
  const look = useSyncExternalStore(shell.onLook, shell.look);
  const chooseLook = (next: Look) => {
    if (next === look) return;
    shell.haptic('select');
    shell.setLook(next);
  };

  // Фото. Пока служба принимает выбранный кадр, в шапке уже он: человек видит, что выбрал, а не прежнее фото.
  const file = useRef<HTMLInputElement>(null);
  const [chosen, setChosen] = useState<ImageBitmap | null>(null);
  const [sending, setSending] = useState<string | null>(null);
  const [photoBusy, setPhotoBusy] = useState(false);
  const [photoError, setPhotoError] = useState('');
  const shown = sending ?? me.avatar;
  const [picture, failed] = usePicture(shown);

  const forget = () => {
    chosen?.close();
    setChosen(null);
  };
  /** Своё фото (data URI) или назад к фото из Telegram (`null`); отказ — прежнее фото и причина под шапкой. */
  const changePhoto = async (avatar: string | null) => {
    setPhotoError('');
    setPhotoBusy(true);
    setSending(avatar);
    try {
      keep(await api.updateMe({ avatar }));
    } catch (problem) {
      setPhotoError(failureText(problem, 'telegram'));
    } finally {
      setSending(null);
      setPhotoBusy(false);
    }
  };

  // «Невидимка»: показывается то, что выбрал человек, пока служба не ответила; ответ — правда службы. Правки идут по
  // очереди: следующая уходит только после ответа на прежнюю — служба одновременные правки не упорядочивает, и
  // последний ответ не обязательно был бы последней записью. Нажали снова до ответа — в очереди только последний
  // выбор (промежуточный не отправляется). Ответы приходят в порядке записей, поэтому каждый ложится в кэш как самая
  // свежая правда учёта: последняя правка не удалась — переключатель покажет то, что записала прежняя, а не то, что
  // было до неё. Выбор человека виден, пока не ответили на последнюю правку.
  const [wanted, setWanted] = useState<boolean | null>(null);
  const [invisibleError, setInvisibleError] = useState('');
  const asked = useRef(0);
  const latest = useRef(false);
  const patching = useRef(false);
  const invisible = wanted ?? me.invisible;
  const send = (mine: number, next: boolean) => {
    patching.current = true;
    api
      .updateMe({ invisible: next })
      .then(keep, (problem: unknown) => {
        if (mine === asked.current) setInvisibleError(failureText(problem, 'telegram'));
      })
      .finally(() => {
        patching.current = false;
        if (mine === asked.current) setWanted(null);
        // Пока правка шла, человек нажал ещё — теперь уходит его последний выбор.
        else send(asked.current, latest.current);
      });
  };
  const toggle = (next: boolean) => {
    shell.haptic('select');
    const mine = ++asked.current;
    latest.current = next;
    setWanted(next);
    setInvisibleError('');
    if (!patching.current) send(mine, next);
  };

  /** Номер Cord — в буфер: им человек называет себя поддержке. */
  const copy = async () => {
    const cannot = t(($) => $.telegram.hub.profile.number.failed);
    try {
      // Буфера нет (старый WebView) — это не сбой Cord: сказать как есть, а не считать ошибкой кода.
      if (!navigator.clipboard?.writeText) throw new FriendlyError(cannot, 'unsupported');
      await navigator.clipboard.writeText(me.cordNo);
      shell.haptic('success');
      toast.add({ title: t(($) => $.telegram.hub.profile.number.copied) });
    } catch (problem) {
      toast.add({ title: failureText(problem, 'telegram', cannot), type: 'danger' });
    }
  };

  // Номер — `#CORD-` и цифры: моноширинные только цифры (`tg-profile__digits`), дефис остаётся узким.
  const [, prefix = me.cordNo, digits = ''] = /^(.*?)(\d+)$/.exec(me.cordNo) ?? [];

  const [support, setSupport] = useState(false);
  // Поддержке — чем найти человека: номер Cord и @username, если он есть.
  const contact = me.username ? `${me.cordNo} · @${me.username}` : me.cordNo;

  const [asking, setAsking] = useState(false);
  const [erasing, setErasing] = useState(false);
  const [eraseError, setEraseError] = useState('');
  const erase = async () => {
    setEraseError('');
    setErasing(true);
    try {
      await api.eraseMe();
      onErased();
      // Человека больше нет: ни его профиля, ни его хаба в памяти страницы (хаб уже уходит с экрана — спрашивать некому).
      client.removeQueries({ queryKey: ['telegram'] });
    } catch (problem) {
      setEraseError(failureText(problem, 'telegram'));
      setErasing(false);
    }
  };

  return (
    <div className="tg-profile">
      <header className="tg-profile__head">
        {/* Пятно за шапкой: то же фото, размытое, а без фото — цвет пары буквы. Только рисунок. */}
        <span
          className="tg-profile__glow"
          aria-hidden="true"
          style={{ '--glow': `var(--avatar-${avatarTone(me.name)}-bg)` } as CSSProperties}
        >
          {picture && (
            <img
              alt=""
              // Адрес — только картинке в документе, как у `Avatar`: из выброшенной заготовки React запроса нет.
              ref={(image) => {
                if (image && image.getAttribute('src') !== picture) image.setAttribute('src', picture);
              }}
              onError={failed}
            />
          )}
        </span>
        <div className="tg-profile__photo">
          <span className="people-face tg-profile__face" aria-busy={photoBusy || undefined}>
            <Avatar name={me.name} src={shown} />
          </span>
          <Menu>
            <MenuTrigger
              disabled={photoBusy}
              render={
                <button
                  type="button"
                  className="tg-profile__edit"
                  aria-label={t(($) => $.telegram.hub.profile.avatar.change)}
                  title={t(($) => $.telegram.hub.profile.avatar.change)}
                >
                  <Pencil size={16} aria-hidden="true" />
                </button>
              }
            />
            <MenuContent align="center">
              <MenuItem icon={<ImageUp />} onClick={() => file.current?.click()}>
                {t(($) => $.telegram.hub.profile.avatar.pick)}
              </MenuItem>
              {me.avatarOwn && (
                <MenuItem icon={<Undo2 />} onClick={() => void changePhoto(null)}>
                  {t(($) => $.telegram.hub.profile.avatar.telegram)}
                </MenuItem>
              )}
            </MenuContent>
          </Menu>
          {photoBusy && <span className="ui-spinner tg-profile__busy" aria-hidden="true" />}
        </div>
        <h2 className="tg-profile__name">{me.name}</h2>
        <span id={copyLabel} hidden>
          {t(($) => $.telegram.hub.profile.number.copy)}
        </span>
        <button
          type="button"
          className="tg-profile__number"
          aria-labelledby={`${copyLabel} ${numberId}`}
          title={t(($) => $.telegram.hub.profile.number.copy)}
          onClick={() => void copy()}
        >
          <span id={numberId}>
            {prefix}
            <span className="tg-profile__digits">{digits}</span>
          </span>
          <Copy size={16} aria-hidden="true" />
        </button>
        {photoError && (
          <p className="tg-profile__alert" role="alert">
            {photoError}
          </p>
        )}
        <input
          ref={file}
          type="file"
          accept="image/*"
          hidden
          aria-label={t(($) => $.telegram.hub.profile.avatar.pick)}
          onChange={async (event) => {
            const picked = event.target.files?.[0];
            event.target.value = '';
            if (!picked) return;
            setPhotoError('');
            try {
              // Кадр выбирается после чтения файла: в кружок попадёт то, что человек увидит в рамке.
              setChosen(await openPicture(picked));
            } catch (problem) {
              setPhotoError(
                failureText(
                  problem,
                  'telegram',
                  t(($) => $.avatar.errors.unreadable),
                ),
              );
            }
          }}
        />
      </header>

      <ul className="tg-hub__group">
        <li className="tg-profile__line">
          <div className="tg-profile__pair">
            <span className="tg-profile__label">{t(($) => $.telegram.hub.profile.name.label)}</span>
            <span className="tg-profile__value">{me.name}</span>
          </div>
          <span className="tg-profile__hint">{t(($) => $.telegram.hub.profile.name.hint)}</span>
        </li>
        <li className="tg-profile__line">
          <Switch
            className="tg-profile__switch"
            checked={invisible}
            onCheckedChange={toggle}
            label={t(($) => $.telegram.hub.profile.invisible.label)}
            description={t(($) => $.telegram.hub.profile.invisible.hint)}
          />
          {invisibleError && (
            <p className="tg-profile__alert" role="alert">
              {invisibleError}
            </p>
          )}
        </li>
      </ul>

      {/* Облик: два образца — каждый нарисован своими цветами (`--look-*`, `look.ts`), выбранный отмечен. */}
      <div className="tg-hub__group tg-look" role="group" aria-labelledby={lookLabel}>
        <span id={lookLabel} className="tg-profile__label">
          {t(($) => $.telegram.hub.profile.look.label)}
        </span>
        <div className="tg-look__options">
          {LOOKS.map((id) => (
            <button
              key={id}
              type="button"
              className="tg-look__option"
              data-sample={id}
              aria-pressed={look === id}
              onClick={() => chooseLook(id)}
            >
              <span className="tg-look__sample" aria-hidden="true">
                <span className="tg-look__sheet">
                  <i />
                  <i />
                </span>
                <span className="tg-look__line" />
              </span>
              <span className="tg-look__name">
                {look === id && <Check size={16} aria-hidden="true" />}
                {t(($) => $.telegram.hub.profile.look[id])}
              </span>
            </button>
          ))}
        </div>
      </div>

      <ul className="tg-hub__group">
        <li>
          <button type="button" className="tg-hub__row tg-profile__go" onClick={() => setSupport(true)}>
            <span className="tg-profile__label">{t(($) => $.telegram.hub.profile.support)}</span>
            <ChevronRight size={20} aria-hidden="true" />
          </button>
        </li>
      </ul>

      <Button
        variant="quiet"
        className="tg-profile__erase"
        onClick={() => {
          setEraseError('');
          setAsking(true);
        }}
      >
        {t(($) => $.telegram.hub.profile.erase.action)}
      </Button>

      <Drawer
        open={support}
        onOpenChange={setSupport}
        title={t(($) => $.telegram.hub.profile.support)}
        height="85"
        className="tg-profile-sheet"
      >
        <Suspense fallback={<div className="tg-profile__wait" aria-busy="true" />}>
          <ReportForm contact={contact} />
        </Suspense>
      </Drawer>

      <Dialog
        open={asking}
        onOpenChange={(open) => {
          // Пока служба стирает, диалог не закрыть: итог — экран «Данные удалены» или причина отказа здесь же.
          if (!erasing) setAsking(open);
        }}
        title={t(($) => $.telegram.hub.profile.erase.title)}
        description={t(($) => $.telegram.hub.profile.erase.body)}
        size="sm"
        className="tg-profile-erase"
        footer={
          <>
            <Button disabled={erasing} onClick={() => setAsking(false)}>
              {t(($) => $.telegram.hub.profile.erase.keep)}
            </Button>
            <Button variant="danger" loading={erasing} onClick={() => void erase()}>
              {t(($) => $.telegram.hub.profile.erase.action)}
            </Button>
            {eraseError && (
              <p className="tg-profile__alert" role="alert">
                {eraseError}
              </p>
            )}
          </>
        }
      />

      {chosen && (
        <AvatarCropper
          bitmap={chosen}
          limits={hubAvatarLimits}
          description={t(($) => $.telegram.hub.profile.avatar.crop)}
          onCancel={forget}
          onSave={(avatar) => {
            forget();
            void changePhoto(avatar);
          }}
        />
      )}
    </div>
  );
}
