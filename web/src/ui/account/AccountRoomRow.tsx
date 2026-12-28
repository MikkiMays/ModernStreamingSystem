import { ContextMenu } from '@base-ui/react/context-menu';
import { ArrowRight, CloudOff, Copy, MoreHorizontal, Pencil, Pin, PinOff } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { ShelfEntry } from '../../core/account-shelf';
import { formatCode } from '../../core/invitation';
import { Badge, IconButton, Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from '../kit';
import { AutoJoinSwitch } from '../home/AutoJoinSwitch';
import { autoJoinEnabled, setAutoJoin } from '../../core/favorites';
import { InlineName } from '../home/InlineName';
import { MeetingName } from '../encryption/MeetingName';
import { LiveCount } from '../people/Faces';
import './account.css';

/** Что умеет строка встречи аккаунта в «Избранном» (задача 11). `rename('')` снимает своё название. */
export interface AccountRoomActions {
  open: (entry: ShelfEntry) => void;
  rename: (entry: ShelfEntry, alias: string) => void;
  togglePin: (entry: ShelfEntry) => void;
  copyCode: (entry: ShelfEntry) => void;
  remove: (entry: ShelfEntry) => void;
}

/** Своё название — если есть, иначе название встречи (у аккаунта — последнее известное службе). */
export const entryName = (entry: Pick<ShelfEntry, 'alias' | 'title'>) => entry.alias ?? entry.title;

/**
 * Меню встречи аккаунта — то же, что у встречи устройства, без групп (групп и ручного порядка у
 * полки аккаунта нет — решение 23): «Открыть», «Переименовать у себя», «Закрепить», «Скопировать код» и «Убрать из
 * аккаунта» последним.
 */
function Items({
  entry,
  actions,
  onRename,
}: {
  entry: ShelfEntry;
  actions: AccountRoomActions;
  onRename: () => void;
}) {
  const { t } = useTranslation();
  return (
    <>
      <MenuItem icon={<ArrowRight size={16} />} shortcut="Enter" onClick={() => actions.open(entry)}>
        {t(($) => $.favorites.room.open)}
      </MenuItem>
      <MenuItem icon={<Pencil size={16} />} shortcut="F2" onClick={onRename}>
        {t(($) => $.favorites.room.rename)}
      </MenuItem>
      <MenuItem
        icon={entry.pinned ? <PinOff size={16} /> : <Pin size={16} />}
        onClick={() => actions.togglePin(entry)}
      >
        {entry.pinned ? t(($) => $.favorites.room.unpin) : t(($) => $.favorites.room.pin)}
      </MenuItem>
      <MenuItem icon={<Copy size={16} />} onClick={() => actions.copyCode(entry)}>
        {t(($) => $.favorites.room.copy)}
      </MenuItem>
      <AutoJoinSwitch
        initial={() => autoJoinEnabled(entry.roomId)}
        onChange={(enabled) => setAutoJoin(entry.roomId, enabled)}
      />
      <MenuSeparator />
      <MenuItem
        icon={<CloudOff size={16} />}
        shortcut="Del"
        destructive
        onClick={() => actions.remove(entry)}
      >
        {t(($) => $.account.home.shelf.remove)}
      </MenuItem>
    </>
  );
}

/**
 * Встреча только с полки аккаунта в «Избранном» вошедшего (шаг 6, задача 11) — строкой того же облика, что встреча
 * устройства (`RoomRow`): плитка с буквой, название и код, «Закрепить» и «…» справа. Нажатие — вход из аккаунта
 * (`destinationOf`: цель `room`). Идёт — точка и число; встреча в соседней вкладке — «вы здесь». Клавиатура — как у
 * встречи устройства: Enter открывает, F2 — своё название, Delete — «Убрать из аккаунта»; переставлять нечего.
 */
export function AccountRoomRow({
  entry,
  here,
  actions,
  encrypted,
}: {
  entry: ShelfEntry;
  here: boolean;
  actions: AccountRoomActions;
  /** Устройство помнит эту встречу шифрованной. */
  encrypted: boolean;
}) {
  const { t } = useTranslation();
  const [renaming, setRenaming] = useState(false);
  const name = entryName(entry);
  const live = entry.state === 'live' && entry.people > 0;
  let body: ReactNode;
  if (renaming)
    body = (
      <InlineName
        initial={name}
        label={t(($) => $.favorites.room.renameField, { name: entry.title })}
        placeholder={entry.title}
        onCommit={(value) => {
          setRenaming(false);
          const alias = value && value !== entry.title ? value : '';
          if (alias !== (entry.alias ?? '')) actions.rename(entry, alias);
        }}
        onCancel={() => setRenaming(false)}
      />
    );
  else
    body = (
      <button
        type="button"
        className="home-room__open"
        onClick={() => actions.open(entry)}
        onKeyDown={(event) => {
          if (event.key === 'F2') {
            event.preventDefault();
            setRenaming(true);
          }
          if (event.key === 'Delete') {
            event.preventDefault();
            actions.remove(entry);
          }
        }}
      >
        <span className="home-room__tile" aria-hidden="true">
          {name.trim().slice(0, 1).toLocaleUpperCase() || '·'}
        </span>
        <span className="home-room__text">
          <MeetingName className="home-room__name" {...{ name, encrypted }} />
          <span className="home-room__code">{formatCode(entry.code)}</span>
        </span>
        {here ? (
          <Badge variant="accent" className="home-room__here">
            {t(($) => $.favorites.room.here)}
          </Badge>
        ) : (
          live && <LiveCount people={entry.people} />
        )}
      </button>
    );
  return (
    <ContextMenu.Root>
      <ContextMenu.Trigger
        render={
          <li
            className="home-room"
            data-account-room-id={entry.roomId}
            data-here={here || undefined}
            data-pinned={entry.pinned || undefined}
          />
        }
      >
        {body}
        {!renaming && (
          <div className="home-room__actions">
            <IconButton
              label={t(($) => $.favorites.room.pinNamed, { name })}
              title={entry.pinned ? t(($) => $.favorites.room.unpin) : t(($) => $.favorites.room.pin)}
              aria-pressed={entry.pinned}
              size="sm"
              className="home-room__pin"
              onClick={() => actions.togglePin(entry)}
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
              <MenuContent align="end">
                <Items entry={entry} actions={actions} onRename={() => setRenaming(true)} />
              </MenuContent>
            </Menu>
          </div>
        )}
      </ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Positioner className="ui-menu__positioner">
          <ContextMenu.Popup className="ui-menu">
            <Items entry={entry} actions={actions} onRename={() => setRenaming(true)} />
          </ContextMenu.Popup>
        </ContextMenu.Positioner>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  );
}
