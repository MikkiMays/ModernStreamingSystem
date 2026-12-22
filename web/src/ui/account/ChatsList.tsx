import { ContextMenu } from '@base-ui/react/context-menu';
import { ArrowRight, EyeOff, MoreHorizontal, Pencil, Pin, PinOff } from 'lucide-react';
import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { chatAutoJoin, noteChat, shownChats, useChatNotes, type ChatNote } from '../../core/chat-shelf';
import type { AccountHome, AccountPlace } from '../../core/telegram-account';
import type { HubLive } from '../../telegram/api';
import { PlaceSign, placeTitle } from '../../telegram/Place';
import { AutoJoinSwitch } from '../home/AutoJoinSwitch';
import { InlineName } from '../home/InlineName';
import { IconButton, Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger, useToast } from '../kit';
import { Faces, LiveCount } from '../people/Faces';
import './account.css';

/**
 * «Беседы» в панели главной вошедшего (шаг 6, задача 11, выбор владельца П2) — над «Избранным»: места, где человек
 * открывал Cord, свежие сверху (как «Мои беседы» хаба: место, пришедшее только из «Сейчас идут» или от друзей, — не
 * его беседа). Строка — как встреча избранного: знак места 28 (фото беседы или буква, у темы — значок), тема крупно,
 * беседа мелко; идёт — под названием лица сидящих, справа точка и число; встречи нет — «Встречи пока нет», и строка не открывается (создают
 * встречу беседы в Telegram). Нажатие — вход с целью `place`, сразу во встречу, пока автоподключение беседы не
 * выключили. ПКМ, долгое касание и «…» — меню, как у встречи избранного (`core/chat-shelf.ts`). Бесед нет — как сюда попасть.
 *
 * `stage` — те же строки на сцене главной (круг правок 1, Ruling 33.4: владелец с телефона не видел встреч бесед — на
 * узком экране панель спрятана под бургером): раздел «Беседы» карточкой-списком, как «Недавние», после «Сейчас идут» —
 * порядок хаба Mini App на телефоне («Сейчас идут», затем «Мои беседы»). Бесед нет — на сцене раздела нет (как сюда
 * попасть, говорит панель).
 */
export function ChatsList({
  home,
  onEnter,
  stage = false,
}: {
  home: AccountHome;
  onEnter: (place: AccountPlace) => void;
  stage?: boolean;
}) {
  const { t } = useTranslation();
  const title = useId();
  const own = useChatNotes();
  const running = new Map(home.live.map((live) => [live.place, live]));
  const mine = shownChats(home.places, own);
  const rows = mine.map((place) => (
    <ChatRow
      key={place.id}
      place={place}
      live={running.get(place.id)}
      note={own[place.id] ?? {}}
      onEnter={onEnter}
    />
  ));
  if (stage)
    return mine.length ? (
      <section className="home-chats" aria-labelledby={title}>
        <h2 id={title} className="home-live__title">
          {t(($) => $.account.home.chats.title)}
        </h2>
        <ul className="home-nav__rooms home-chats__list">{rows}</ul>
      </section>
    ) : null;
  return (
    <nav className="home-nav__chats" aria-label={t(($) => $.account.home.chats.title)}>
      <div className="home-nav__heading">
        <h2 className="home-nav__title">{t(($) => $.account.home.chats.title)}</h2>
      </div>
      {mine.length ? (
        <ul className="home-nav__rooms">{rows}</ul>
      ) : (
        <p className="home-nav__note home-chats__empty">{t(($) => $.account.home.chats.empty)}</p>
      )}
    </nav>
  );
}

/** Лиц в строке беседы: столько же, сколько в строке хаба, и ещё два — строка сайта шире. */
const ROW_FACES = 5;

interface ChatActions {
  open: () => void;
  rename: (alias: string) => void;
  hide: () => void;
}

/** Меню беседы — ПКМ, долгое касание и «…», как у встречи избранного; кода у встречи беседы нет, копировать нечего. */
function Items({
  place,
  note,
  open,
  actions,
  onRename,
}: {
  place: AccountPlace;
  note: ChatNote;
  open: boolean;
  actions: ChatActions;
  onRename: () => void;
}) {
  const { t } = useTranslation();
  return (
    <>
      <MenuItem icon={<ArrowRight size={16} />} shortcut="Enter" disabled={!open} onClick={actions.open}>
        {t(($) => $.favorites.room.open)}
      </MenuItem>
      <MenuItem icon={<Pencil size={16} />} shortcut="F2" onClick={onRename}>
        {t(($) => $.favorites.room.rename)}
      </MenuItem>
      <MenuItem
        icon={note.pinned ? <PinOff size={16} /> : <Pin size={16} />}
        onClick={() => noteChat(place.id, { pinned: !note.pinned })}
      >
        {note.pinned ? t(($) => $.favorites.room.unpin) : t(($) => $.favorites.room.pin)}
      </MenuItem>
      <AutoJoinSwitch
        initial={() => chatAutoJoin(place.id)}
        onChange={(enabled) => noteChat(place.id, { ask: !enabled })}
      />
      <MenuSeparator />
      <MenuItem icon={<EyeOff size={16} />} shortcut="Del" destructive onClick={actions.hide}>
        {t(($) => $.account.home.chats.hide)}
      </MenuItem>
    </>
  );
}

function ChatRow({
  place,
  live,
  note,
  onEnter,
}: {
  place: AccountPlace;
  live: HubLive | undefined;
  note: ChatNote;
  onEnter: (place: AccountPlace) => void;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const [renaming, setRenaming] = useState(false);
  const { name: title, chat } = placeTitle(t, place);
  const name = note.alias ?? title;
  const people = live?.people ?? 0;
  const open = place.meeting || people > 0;
  const faces = live?.faces ?? [];
  const actions: ChatActions = {
    open: () => {
      if (open) onEnter(place);
    },
    rename: (alias) => noteChat(place.id, { alias }),
    hide: () => {
      noteChat(place.id, { hidden: place.openedAt ?? '' });
      toast.add({ title: t(($) => $.account.home.chats.hidden, { name }) });
    },
  };
  const menu = (
    <Items place={place} note={note} open={open} actions={actions} onRename={() => setRenaming(true)} />
  );
  return (
    <ContextMenu.Root>
      <ContextMenu.Trigger
        render={
          <li
            className="home-room home-chat"
            data-live={people > 0 || undefined}
            data-pinned={note.pinned || undefined}
          />
        }
      >
        {renaming ? (
          <InlineName
            initial={name}
            label={t(($) => $.favorites.room.renameField, { name: title })}
            placeholder={title}
            onCommit={(value) => {
              setRenaming(false);
              actions.rename(value && value !== title ? value : '');
            }}
            onCancel={() => setRenaming(false)}
          />
        ) : (
          <button
            type="button"
            className="home-room__open"
            // Не `disabled`: строку читают и с клавиатуры — «Встречи пока нет» говорит, почему она не открывается.
            aria-disabled={!open || undefined}
            title={name}
            onClick={actions.open}
            onKeyDown={(event) => {
              if (event.key === 'F2') {
                event.preventDefault();
                setRenaming(true);
              }
              if (event.key === 'Delete') {
                event.preventDefault();
                actions.hide();
              }
            }}
          >
            <PlaceSign place={place} size={28} />
            <span className="home-room__text">
              <span className="home-room__name">{name}</span>
              {(chat || !open) && (
                <span className="home-room__code home-chat__sub">
                  {chat}
                  {chat && !open && ' · '}
                  {!open && t(($) => $.telegram.hub.places.noMeeting)}
                </span>
              )}
              {people > 0 && (
                <Faces
                  faces={faces}
                  limit={ROW_FACES}
                  more={Math.max(0, people - Math.min(faces.length, ROW_FACES))}
                  small
                />
              )}
            </span>
            {people > 0 && <LiveCount people={people} />}
          </button>
        )}
        {!renaming && (
          <div className="home-room__actions">
            <IconButton
              label={t(($) => $.favorites.room.pinNamed, { name })}
              title={note.pinned ? t(($) => $.favorites.room.unpin) : t(($) => $.favorites.room.pin)}
              aria-pressed={!!note.pinned}
              size="sm"
              className="home-room__pin"
              onClick={() => noteChat(place.id, { pinned: !note.pinned })}
            >
              <Pin size={16} />
            </IconButton>
            <Menu>
              <MenuTrigger
                render={
                  <IconButton
                    label={t(($) => $.favorites.room.actions, { name })}
                    size="sm"
                    className="home-room__more"
                  >
                    <MoreHorizontal size={16} />
                  </IconButton>
                }
              />
              <MenuContent align="end">{menu}</MenuContent>
            </Menu>
          </div>
        )}
      </ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Positioner className="ui-menu__positioner">
          <ContextMenu.Popup className="ui-menu">{menu}</ContextMenu.Popup>
        </ContextMenu.Positioner>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  );
}
