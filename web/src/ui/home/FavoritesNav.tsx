import { ContextMenu } from '@base-ui/react/context-menu';
import { ChevronRight, FolderMinus, MoreHorizontal, Pencil, Pin, Plus, Star } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  useEffect,
  useId,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { destinationOf, mergeShelves, type ShelfEntry } from '../../core/account-shelf';
import { autoJoinEnabled, setAutoJoin } from '../../core/favorites';
import {
  GROUPS_MAX,
  nudge,
  roomName,
  type FavoriteGroup,
  type SavedRoom,
  type Section,
  type SectionKey,
} from '../../core/favorite-groups';
import { formatCode, type Destination } from '../../core/invitation';
import type { AccountHome } from '../../core/telegram-account';
import {
  Button,
  Dialog,
  IconButton,
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
  useToast,
} from '../kit';
import { useFavoritesLimit } from '../useFavorites';
import { useFavoriteShelf } from '../useFavoriteShelf';
import { useAccountShelf } from '../useTelegramAccount';
import { AccountRoomRow, entryName, type AccountRoomActions } from '../account/AccountRoomRow';
import { ImportShelf } from '../account/ImportShelf';
import { RemoveFromAccountDialog, removingEjects } from '../account/RemoveFromAccount';
import { useRemembered } from '../encryption/use-remembered';
import { InlineName } from './InlineName';
import { RoomRow, type DragHandlers, type RoomActions } from './RoomRow';
import { failureText } from '../../core/failure';

const DRAG_THRESHOLD = 5;

/** Вопрос «Убрать из аккаунта?»: встреча, её имя, с обеих ли полок и выйдет ли из неё эта вкладка (I1). */
interface Unlinking {
  roomId: string;
  name: string;
  both: boolean;
  ejects: boolean;
}

interface DragState {
  roomId: string;
  pointerId: number;
  x: number;
  y: number;
  active: boolean;
  target: SectionKey | null;
  index: number;
}

/**
 * Избранное в боковой панели главной (T40): закреплённые, группы и остальные комнаты, как проекты
 * и чаты в ChatGPT. ПКМ и «…» — управление комнатой и группой, перетаскивание мышью — перенос между
 * группами и порядок, Alt+↑/↓ — то же с клавиатуры. Счётчик «N из 10» виден всегда (П3).
 *
 * Вошедший через Telegram (шаг 6, задача 11, выбор владельца П2; `account` — ответ `web/home`): встречи устройства
 * и аккаунта одним списком без повторов (`mergeShelves`). Группы и ручной порядок — только у встреч устройства (Ruling
 * задачи 11 сверки): встречи только аккаунта стоят после них — закреплённые в «Закреплено», прочие в общем списке, по
 * последнему входу, — не перетаскиваются и в запрос порядка (`PUT /favorites/order`) не идут. Встреча обеих полок —
 * строкой устройства (её группа и место), а входит аккаунтом (решение 23), и «Убрать из избранного» убирает её с обеих
 * полок; у встречи только устройства — тихий знак и «Добавить встречи устройства в аккаунт…». Встреча, которую главная
 * показывает беседой, здесь не повторяется. Счётчика «N из 10» нет: звезда вошедшего кладёт в аккаунт, без предела. Не
 * вошёл — список прежний.
 */
export function FavoritesNav({
  onJoin,
  here,
  account = null,
}: {
  onJoin: (destination: Destination) => void;
  /** Комнаты, где встреча идёт в соседней вкладке (T52). */
  here: ReadonlySet<string>;
  /** Главная вошедшего (`web/home`); `null` — не вошёл или ответа ещё нет. */
  account?: AccountHome | null;
}) {
  const { t } = useTranslation();
  const id = useId();
  const shelf = useFavoriteShelf();
  const sealed = useRemembered();
  const limit = useFavoritesLimit();
  const toast = useToast();
  const [drafting, setDrafting] = useState<{ moveRoomId?: string } | null>(null);
  const [renamingGroup, setRenamingGroup] = useState<string | null>(null);
  const [removing, setRemoving] = useState<SavedRoom | null>(null);
  const accountShelf = useAccountShelf();
  const [importing, setImporting] = useState(false);
  /**
   * Встреча вопроса «Убрать из аккаунта?» (`both` — «Убрать из избранного» у встречи обеих полок: уходит с обеих, решение
   * 23); после ответа помнится, пока окно уходит, — заголовок не меняется.
   */
  const [unlinking, setUnlinking] = useState<Unlinking | null>(null);
  const [unlinkOpen, setUnlinkOpen] = useState(false);
  const [unlinkBusy, setUnlinkBusy] = useState(false);
  const [drag, setDrag] = useState<DragState | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const justDragged = useRef(false);
  /*
    Комната, которую сдвинули с клавиатуры. Шаг вниз React делает переносом самого узла строки, и
    фокус с её кнопки падает в body — второе Alt+↓ было бы уже некуда нажать. После отрисовки фокус
    возвращается туда, где он был.
  */
  const refocus = useRef<string | null>(null);
  useEffect(() => {
    const roomId = refocus.current;
    const lost = !document.activeElement || document.activeElement === document.body;
    if (!roomId || !lost) return;
    document.querySelector<HTMLElement>(`[data-room-id="${roomId}"] .home-room__open`)?.focus();
    refocus.current = null;
  });

  const fail = (error: unknown) =>
    toast.add({
      title: failureText(
        error,
        'favorites',
        t(($) => $.favorites.nav.failedAction),
      ),
      type: 'danger',
    });
  const run = (work: Promise<unknown>) => void work.catch(fail);

  /** Общая полка вошедшего; не вошёл — `null`, и список строится как прежде. */
  const entries = account ? mergeShelves(shelf.rooms, account.shelf, account.places) : null;
  const entryOf = new Map(entries?.map((entry) => [entry.roomId, entry]));
  /**
   * Встречи бесед: запись избранного их создателя в общей полке остаётся (путь ведущего), но в аккаунт перенос её не
   * берёт (встреча закрыта местом) — у такой строки нет ни знака «только здесь», ни «Добавить…» (Ruling 33.2).
   */
  const chatRooms = new Set(account?.places.flatMap((place) => (place.roomId ? [place.roomId] : [])));
  /** Сколько встреч устройства перенос правда добавит: только устройства, не беседы, и встреча помнит участника. */
  const addable =
    entries?.filter(
      (entry) => entry.source === 'device' && !chatRooms.has(entry.roomId) && entry.device?.canJoin,
    ).length ?? 0;
  const copy = (code: string) =>
    void navigator.clipboard
      .writeText(formatCode(code))
      .then(() => toast.add({ title: t(($) => $.favorites.nav.copied), type: 'success' }))
      .catch(() => toast.add({ title: t(($) => $.favorites.nav.copyFailed), type: 'danger' }));
  const failAccount = (error: unknown) =>
    toast.add({ title: failureText(error, 'telegram'), type: 'danger' });

  const actions: RoomActions = {
    open: (room) => {
      const entry = entryOf.get(room.roomId);
      onJoin(entry ? destinationOf(entry) : { kind: 'favorite', favorite: room });
    },
    rename: (room, alias) => run(shelf.updateRoom(room.roomId, { alias })),
    togglePin: (room) => run(shelf.updateRoom(room.roomId, { pinned: !room.pinned })),
    // Группа и закрепление — разные вещи (R86): «Группа ›» меняет группу и закрепления не снимает.
    moveTo: (room, groupId) => run(shelf.updateRoom(room.roomId, { groupId })),
    newGroupWith: (room) => setDrafting({ moveRoomId: room.roomId }),
    copyCode: (room) => copy(room.code),
    autojoin: (room) => autoJoinEnabled(room.roomId),
    setAutojoin: (room, enabled) => setAutoJoin(room.roomId, enabled),
    // Встреча и в аккаунте: «Убрать из избранного» (и Delete) убирает её с обеих полок — иначе она тут же вернулась бы
    // строкой аккаунта (решение 23: снятие звезды — с обеих).
    remove: (room) =>
      entryOf.get(room.roomId)?.source === 'both'
        ? ask({ roomId: room.roomId, name: roomName(room), both: true })
        : setRemoving(room),
    nudge: (room, step) => {
      const placement = nudge(shelf.rooms, shelf.groups, room.roomId, step);
      if (!placement) return;
      const section = shelf.sections.find((candidate) =>
        candidate.rooms.some((item) => item.roomId === room.roomId),
      )!;
      const index = section.rooms.findIndex((item) => item.roomId === room.roomId) + step;
      refocus.current = room.roomId;
      // Возвращать фокус можно только сразу после шага: позже он ушёл бы туда, куда его увели сами.
      setTimeout(() => {
        if (refocus.current === room.roomId) refocus.current = null;
      }, 1000);
      run(shelf.placeRoom(room.roomId, section.key, index));
    },
    addToAccount: () => setImporting(true),
    removeFromAccount: (room) => ask({ roomId: room.roomId, name: roomName(room), both: false }),
  };
  const accountActions: AccountRoomActions = {
    open: (entry) => onJoin(destinationOf(entry)),
    rename: (entry, alias) => void accountShelf.edit(entry.roomId, { alias }).catch(failAccount),
    togglePin: (entry) => void accountShelf.edit(entry.roomId, { pinned: !entry.pinned }).catch(failAccount),
    copyCode: (entry) => copy(entry.code),
    remove: (entry) => ask({ roomId: entry.roomId, name: entryName(entry), both: false }),
  };
  function ask(target: Omit<Unlinking, 'ejects'>) {
    // Вкладка входила в эту встречу из аккаунта — последствие I1: «вы сразу из неё выйдете».
    setUnlinking({ ...target, ejects: removingEjects(target.roomId) });
    setUnlinkOpen(true);
  }
  /*
    С обеих полок — по очереди (M2 итоговой проверки волны Б): сначала аккаунт, избранное устройства — только после его
    успеха. Разом аккаунт мог отказать, а запись устройства уже ушла бы: встреча осталась бы строкой аккаунта, а путь
    этого устройства (создателю — путь ведущего) пропал бы молча.
  */
  const unlink = async () => {
    if (!unlinking) return;
    setUnlinkBusy(true);
    try {
      await accountShelf.remove(unlinking.roomId);
      if (unlinking.both) await shelf.removeRoom(unlinking.roomId).catch(fail);
    } catch (error) {
      failAccount(error);
    }
    setUnlinkBusy(false);
    setUnlinkOpen(false);
  };

  /* Перетаскивание. Только мышь и перо: на касании палец листает список, а переносят там через
     меню «Группа ›». Цель ищется по точке под указателем — раздел (`data-drop`) и строка в нём. */
  const locate = (x: number, y: number, roomId: string) => {
    const zone = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-drop]');
    const target = (zone?.dataset.drop as SectionKey | undefined) ?? null;
    if (!zone || !target) return { target: null, index: 0 };
    const rows = [...zone.querySelectorAll<HTMLElement>('[data-room-id]')].filter(
      (row) => row.dataset.roomId !== roomId,
    );
    const index = rows.findIndex((row) => {
      const box = row.getBoundingClientRect();
      return y < box.top + box.height / 2;
    });
    return { target, index: index < 0 ? rows.length : index };
  };
  const update = (next: DragState | null) => {
    dragRef.current = next;
    setDrag(next);
  };
  const dragHandlers: DragHandlers = {
    onPointerDown(event: ReactPointerEvent<HTMLElement>, room: SavedRoom) {
      // Начатое, но не ставшее перетаскиванием нажатие (указатель ушёл, отпустили мимо) не держит
      // место: новое нажатие его заменяет, иначе перетаскивание умерло бы до перезагрузки.
      if (event.button !== 0 || event.pointerType === 'touch' || dragRef.current?.active) return;
      dragRef.current = {
        roomId: room.roomId,
        pointerId: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        active: false,
        target: null,
        index: 0,
      };
    },
    onPointerMove(event) {
      const current = dragRef.current;
      if (!current || current.pointerId !== event.pointerId) return;
      if ((event.buttons & 1) === 0) {
        update(null);
        return;
      }
      if (!current.active) {
        if (Math.hypot(event.clientX - current.x, event.clientY - current.y) < DRAG_THRESHOLD) return;
        event.currentTarget.setPointerCapture(event.pointerId);
      }
      update({ ...current, active: true, ...locate(event.clientX, event.clientY, current.roomId) });
    },
    onPointerUp(event) {
      const current = dragRef.current;
      if (!current || current.pointerId !== event.pointerId) return;
      update(null);
      if (!current.active) return;
      justDragged.current = true;
      if (current.target) run(shelf.placeRoom(current.roomId, current.target, current.index));
    },
    onPointerCancel() {
      update(null);
    },
    consumeDrag() {
      const dragged = justDragged.current;
      justDragged.current = false;
      return dragged;
    },
  };

  const insertionFor = (section: Section, room: SavedRoom): 'before' | 'after' | null => {
    if (!drag?.active || drag.target !== section.key || room.roomId === drag.roomId) return null;
    const visible = section.rooms.filter((item) => item.roomId !== drag.roomId);
    const at = visible.findIndex((item) => item.roomId === room.roomId);
    if (at === drag.index) return 'before';
    if (at === visible.length - 1 && drag.index >= visible.length) return 'after';
    return null;
  };

  const rooms = shelf.favorites.data ?? [];
  /*
    Вошедший: встречи устройства — те, что остались в общей полке (беседой показанная ушла в «Беседы»), встречи только
    аккаунта — после них, закреплённые и прочие (их порядок — `mergeShelves`: по последнему входу).
  */
  const shown = (room: Pick<SavedRoom, 'roomId'>) => !entries || entryOf.has(room.roomId);
  const onlyAccount = entries?.filter((entry) => entry.source === 'account') ?? [];
  const extra = (section: Section): ShelfEntry[] =>
    section.kind === 'pinned'
      ? onlyAccount.filter((entry) => entry.pinned)
      : section.kind === 'loose'
        ? onlyAccount.filter((entry) => !entry.pinned)
        : [];
  const sectionList: Section[] = shelf.sections.map((section) =>
    entries ? { ...section, rooms: section.rooms.filter(shown) } : section,
  );
  if (onlyAccount.some((entry) => entry.pinned) && sectionList[0]?.kind !== 'pinned')
    sectionList.unshift({ key: 'pinned', kind: 'pinned', rooms: [], pinned: 0 });
  const total = entries ? rooms.filter(shown).length + onlyAccount.length : rooms.length;
  const groupsFull = shelf.groups.length >= GROUPS_MAX;

  const renderRooms = (section: Section) => (
    <ul className="home-nav__rooms" id={`${id}-${section.key}`}>
      {section.rooms.map((room) => {
        const entry = entryOf.get(room.roomId);
        return (
          <RoomRow
            key={room.roomId}
            room={room}
            groups={shelf.groups}
            here={here.has(room.roomId)}
            encrypted={sealed.has(room.roomId)}
            actions={actions}
            drag={dragHandlers}
            dragging={drag?.active === true && drag.roomId === room.roomId}
            insertion={insertionFor(section, room)}
            {...(entry && !chatRooms.has(entry.roomId)
              ? {
                  shelf: entry.source === 'device' ? 'device' : 'both',
                  people: entry.state === 'live' ? entry.people : 0,
                }
              : {})}
          />
        );
      })}
      {extra(section).map((entry) => (
        <AccountRoomRow
          key={entry.roomId}
          entry={entry}
          here={here.has(entry.roomId)}
          encrypted={sealed.has(entry.roomId)}
          actions={accountActions}
        />
      ))}
    </ul>
  );

  return (
    <nav
      className="home-nav__favorites"
      aria-label={t(($) => $.favorites.nav.title)}
      data-dragging={drag?.active || undefined}
    >
      <div className="home-nav__heading" data-tour="favorites">
        <h2 className="home-nav__title">{t(($) => $.favorites.nav.title)}</h2>
        {!entries && (
          <span
            className="home-nav__count"
            data-full={total >= limit || undefined}
            aria-label={t(($) => $.favorites.nav.countLabel, { n: total, count: limit })}
            title={t(($) => $.favorites.nav.countLabel, { n: total, count: limit })}
          >
            {t(($) => $.favorites.nav.count, { n: total, max: limit })}
          </span>
        )}
        <button
          type="button"
          className="home-nav__new-group"
          aria-label={t(($) => $.favorites.nav.newGroupLabel)}
          title={
            groupsFull
              ? t(($) => $.favorites.nav.groupsFull, { max: GROUPS_MAX })
              : t(($) => $.favorites.nav.newGroupLabel)
          }
          aria-disabled={groupsFull || undefined}
          onClick={() => {
            if (!groupsFull) setDrafting({});
          }}
        >
          <Plus size={12} aria-hidden="true" />
          <span>{t(($) => $.favorites.nav.newGroup)}</span>
        </button>
      </div>

      {drafting && (
        <div className="home-group-draft">
          <span className="home-group__chevron" aria-hidden="true">
            <ChevronRight size={16} />
          </span>
          <InlineName
            initial=""
            label={t(($) => $.favorites.nav.groupField)}
            placeholder={t(($) => $.favorites.nav.groupPlaceholder)}
            onCommit={(title) => {
              const moveRoomId = drafting.moveRoomId;
              setDrafting(null);
              if (title) run(shelf.createGroup(title, moveRoomId));
            }}
            onCancel={() => setDrafting(null)}
          />
        </div>
      )}

      {sectionList.map((section) => {
        if (section.kind === 'pinned')
          return section.rooms.length || extra(section).length ? (
            <section key={section.key} className="home-nav__section" data-drop={section.key}>
              <h3 className="home-nav__label">{t(($) => $.favorites.nav.pinned)}</h3>
              {renderRooms(section)}
            </section>
          ) : null;
        if (section.kind === 'group' && section.group)
          return (
            <GroupSection
              key={section.key}
              section={section}
              group={section.group}
              listId={`${id}-${section.key}`}
              collapsed={shelf.collapsed.has(section.group.id)}
              renaming={renamingGroup === section.group.id}
              dropping={drag?.active === true && drag.target === section.key}
              onToggle={() => shelf.toggleCollapsed(section.group!.id)}
              onRename={() => setRenamingGroup(section.group!.id)}
              onRenamed={(title) => {
                setRenamingGroup(null);
                if (title) run(shelf.renameGroup(section.group!.id, title));
              }}
              onRemove={() => {
                const title = section.group!.title;
                void shelf
                  .removeGroup(section.group!.id)
                  .then(() =>
                    toast.add({ title: t(($) => $.favorites.nav.groupRemoved, { title }), type: 'info' }),
                  )
                  .catch(fail);
              }}
            >
              {renderRooms(section)}
            </GroupSection>
          );
        if (!section.rooms.length && !extra(section).length && !(drag?.active && shelf.groups.length))
          return null;
        return (
          <section
            key={section.key}
            className="home-nav__section"
            data-drop={section.key}
            data-dropping={(drag?.active && drag.target === section.key) || undefined}
          >
            {(shelf.groups.length > 0 || sectionList[0]?.kind === 'pinned') && (
              <h3 className="home-nav__label">{t(($) => $.favorites.nav.loose)}</h3>
            )}
            {renderRooms(section)}
          </section>
        );
      })}

      {!total && shelf.favorites.isPending && (
        <p className="home-nav__note" role="status">
          {t(($) => $.favorites.nav.loading)}
        </p>
      )}
      {!total && !shelf.favorites.isPending && !shelf.favorites.isError && (
        <div className="home-nav__empty">
          <Star size={20} aria-hidden="true" />
          <strong>{t(($) => $.favorites.nav.emptyTitle)}</strong>
          <p>{t(($) => $.favorites.nav.emptyText)}</p>
        </div>
      )}
      {shelf.favorites.isError && (
        <p className="home-nav__note" role="status">
          {t(($) => $.favorites.nav.failed)}{' '}
          <button
            type="button"
            className="home-nav__retry"
            disabled={shelf.favorites.isFetching}
            onClick={() => void shelf.favorites.refetch()}
          >
            {t(($) => $.favorites.nav.retry)}
          </button>
        </p>
      )}

      <Dialog
        open={!!removing}
        onOpenChange={(open) => {
          if (!open) setRemoving(null);
        }}
        size="sm"
        closeLabel={t(($) => $.favorites.nav.cancel)}
        title={removing ? t(($) => $.favorites.nav.removeTitle, { name: roomName(removing) }) : ''}
        description={t(($) => $.favorites.nav.removeText)}
        footer={
          <>
            <Button variant="quiet" onClick={() => setRemoving(null)}>
              {t(($) => $.favorites.nav.cancel)}
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                const room = removing;
                setRemoving(null);
                if (room) run(shelf.removeRoom(room.roomId));
              }}
            >
              {t(($) => $.favorites.nav.removeConfirm)}
            </Button>
          </>
        }
      />
      {entries && (
        <>
          <RemoveFromAccountDialog
            open={unlinkOpen}
            ejects={unlinking?.ejects ?? false}
            both={unlinking?.both ?? false}
            name={unlinking?.name ?? ''}
            busy={unlinkBusy}
            onOpenChange={setUnlinkOpen}
            onConfirm={() => void unlink()}
          />
          {/* Вопрос — о том, что перенос правда добавит (Ruling 33.1), а не обо всём избранном устройства. */}
          <ImportShelf
            count={addable}
            question={t(($) => $.account.home.shelf.question, { count: addable })}
            open={importing}
            onDone={() => setImporting(false)}
          />
        </>
      )}
    </nav>
  );
}

function GroupSection({
  section,
  group,
  listId,
  collapsed,
  renaming,
  dropping,
  onToggle,
  onRename,
  onRenamed,
  onRemove,
  children,
}: {
  section: Section;
  group: FavoriteGroup;
  listId: string;
  collapsed: boolean;
  renaming: boolean;
  dropping: boolean;
  onToggle: () => void;
  onRename: () => void;
  onRenamed: (title: string) => void;
  onRemove: () => void;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const items = (
    <>
      <MenuItem icon={<Pencil size={16} />} shortcut="F2" onClick={onRename}>
        {t(($) => $.favorites.nav.renameGroup)}
      </MenuItem>
      <MenuItem icon={<ChevronRight size={16} />} onClick={onToggle}>
        {collapsed ? t(($) => $.favorites.nav.expand) : t(($) => $.favorites.nav.collapse)}
      </MenuItem>
      <MenuSeparator />
      <MenuItem icon={<FolderMinus size={16} />} destructive onClick={onRemove}>
        {t(($) => $.favorites.nav.removeGroup)}
      </MenuItem>
    </>
  );
  return (
    <section
      className="home-group"
      data-drop={section.key}
      data-collapsed={collapsed || undefined}
      data-dropping={dropping || undefined}
    >
      <ContextMenu.Root>
        <ContextMenu.Trigger className="home-group__head">
          {renaming ? (
            <>
              <span className="home-group__chevron" aria-hidden="true">
                <ChevronRight size={16} />
              </span>
              <InlineName
                initial={group.title}
                label={t(($) => $.favorites.nav.renameGroupField, { title: group.title })}
                onCommit={onRenamed}
                onCancel={() => onRenamed('')}
              />
            </>
          ) : (
            <>
              <button
                type="button"
                className="home-group__toggle"
                aria-expanded={!collapsed}
                aria-controls={collapsed ? undefined : listId}
                onKeyDown={(event) => {
                  if (event.key === 'F2') {
                    event.preventDefault();
                    onRename();
                  }
                }}
                onClick={onToggle}
              >
                <span className="home-group__chevron" aria-hidden="true">
                  <ChevronRight size={16} />
                </span>
                <span className="home-group__title">{group.title}</span>
                {/* Закреплённые из группы стоят выше, но группа считает и их (R86). */}
                <span
                  className="home-group__count"
                  title={
                    section.pinned
                      ? t(($) => $.favorites.nav.pinnedInGroup, { n: section.pinned })
                      : undefined
                  }
                >
                  {section.pinned > 0 && <Pin size={12} aria-hidden="true" />}
                  {section.rooms.length + section.pinned}
                </span>
              </button>
              <Menu>
                <MenuTrigger
                  render={
                    <IconButton
                      label={t(($) => $.favorites.nav.groupActions, { title: group.title })}
                      size="sm"
                      className="home-group__more"
                    >
                      <MoreHorizontal size={16} />
                    </IconButton>
                  }
                />
                <MenuContent align="end">{items}</MenuContent>
              </Menu>
            </>
          )}
        </ContextMenu.Trigger>
        <ContextMenu.Portal>
          <ContextMenu.Positioner className="ui-menu__positioner">
            <ContextMenu.Popup className="ui-menu">{items}</ContextMenu.Popup>
          </ContextMenu.Positioner>
        </ContextMenu.Portal>
      </ContextMenu.Root>
      {!collapsed &&
        (section.rooms.length ? (
          children
        ) : (
          <p className="home-group__empty" id={listId}>
            {section.pinned ? t(($) => $.favorites.nav.allPinned) : t(($) => $.favorites.nav.emptyGroup)}
          </p>
        ))}
    </section>
  );
}
