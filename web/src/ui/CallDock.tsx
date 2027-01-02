import {
  Activity,
  HeadphoneOff,
  Headphones,
  Maximize2,
  MessageSquare,
  Mic,
  MicOff,
  Minimize2,
  MonitorUp,
  MonitorX,
  MoreHorizontal,
  Pencil,
  PhoneOff,
  PictureInPicture2,
  Puzzle,
  Settings2,
  SwitchCamera,
  Users,
  Video,
  VideoOff,
} from 'lucide-react';
import { Tooltip } from '@base-ui/react/tooltip';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { desktopCaptureAudio, desktopPicker, selectCaptureSource } from '../core/desktop-capture';
import type { Meeting } from '../core/meeting';
import { encrypted, withChat } from '../core/meeting-encryption';
import { humans } from '../core/people';
import { CapturePicker, type CaptureChoice } from './CapturePicker';
import { deviceCapture } from '../media/capture';
import { screenLimit } from '../media/capabilities';
import { IconButton, Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from './kit';
import { useMediaQuery, useStore } from './primitives';
import { useNames } from './encryption/use-names';
import { CameraFlip } from './CameraMenu';
import { LayoutChoices, LayoutMenu } from './LayoutMenu';
import type { Panel } from './Sidebar';
import { shareRequests } from './useDesktopOverlay';

/** Больше девяти — «9+»: кружок не растягивается в пилюлю из трёх цифр. */
const unreadText = (count: number) => (count > 9 ? '9+' : String(count));

/** Красный кружок с числом на правом верхнем углу кнопки; для диктора число — в имени кнопки. */
function UnreadBadge({ count }: { count: number }) {
  return (
    <span className="dock-badge" aria-hidden="true">
      {unreadText(count)}
    </span>
  );
}

export interface CallDockProps {
  meeting: Meeting;
  /** Телефон (`COMPACT`): правая группа и инструменты сцены уходят в «ещё». */
  compact: boolean;
  ended: boolean;
  panel: Panel | null;
  togglePanel: (panel: Panel) => void;
  /** Люди без ботов — число на кнопке «Участники». */
  people: number;
  fullscreen: boolean;
  toggleFullscreen: () => void;
  onLeave: () => void;
  onSettings: () => void;
  onDiagnostics: () => void;
  /** Есть права — пункты ведущего; нет — их нет вовсе, а не серые. */
  onMeetingSettings?: () => void;
  onCloseForAll?: () => void;
}

/**
 * Пульт звонка — три отдельные группы (T22, П6).
 *
 * Слева то, чем человек присутствует: микрофон, камера и экран (на касании — переворот камеры:
 * экран с телефона не показывают). В центре — «ещё» и «выйти». Справа — то, что открывает панель:
 * чат, участники, интеграции. Группы — плашки на сцене с зазором между ними, как у Discord: так
 * «выйти» не стоит вплотную к камере, а чат не путается с микрофоном. Расположение участников и
 * полный экран — тихими значками справа, отдельно от групп (референс владельца IMG_5883).
 *
 * На телефоне — две группы в одну строку от 320 px; правая группа, расположение и полный экран
 * уходят в «ещё», где у каждого пункта есть название.
 */
export function CallDock({
  meeting,
  compact,
  ended,
  panel,
  togglePanel,
  people,
  fullscreen,
  toggleFullscreen,
  onLeave,
  onSettings,
  onDiagnostics,
  onMeetingSettings,
  onCloseForAll,
}: CallDockProps) {
  const { t } = useTranslation();
  const media = useStore(meeting.media.state);
  const deafened = useStore(meeting.media.deafened);
  /*
    Кнопка микрофона показывает намерение сразу по нажатию (R160): первое включение — захват и
    публикация, сотни миллисекунд, и без этого нажатие выглядело несработавшим, а второе нажатие
    в это время молча пропадало. Не получилось — кнопка вернётся, ошибку скажет строка внизу.
  */
  const micHeading = useStore(meeting.media.micHeading);
  const micOn = micHeading ?? media.microphone;
  // Камера — так же (R163): нажатие видно сразу, а не когда захват и публикация закончатся.
  const cameraHeading = useStore(meeting.media.cameraHeading);
  const cameraOn = cameraHeading ?? media.camera;
  const narrow = useMediaQuery('(max-width: 374px)');
  const tiny = useMediaQuery('(max-width: 359px)');
  const outbound = useStore(meeting.media.outbound);
  const preferences = useStore(meeting.media.preferences);
  const profile = preferences.screen;
  /** Своя камера — в «Устройствах» окна показа её нет. */
  const camera = preferences.devices?.camera;
  /** «Свернуть в окно» (E12): только когда есть чья-то картинка и браузер умеет. */
  const pip = useStore(meeting.media.pip.state);
  /** Касание: третья кнопка слева — переворот камеры, а показ экрана — в «ещё». */
  const coarse = useMediaQuery('(pointer: coarse)');
  const live = !ended && media.status === 'connected';
  /*
    Показ один на встречу (R202): пока предел занят чужими показами, кнопка недоступна и говорит, кто показывает
    (наведение — подсказка, касание в «ещё» — подпись пункта), а не отказывает после нажатия. Ядро держит тот же
    предел (`SCREEN_LIMIT`) — на случай гонки двух нажатий.
  */
  const limit = useStore(screenLimit);
  const { room: snapshot } = useNames(meeting);
  const me = meeting.admission.participantId;
  const presenters = humans(snapshot.participants).filter((person) => person.screen && person.id !== me);
  const shareBusy = !media.screen && presenters.length >= limit;
  const presenterNames = presenters.map((person) => person.name).join(', ');
  /** Есть ли пункты над группами «ещё» — переворот, показ, «свернуть в окно». */
  const leading = coarse || pip.available || pip.active;
  /** Непрочитанные в чате (R87) — кружком на кнопке чата, на телефоне — на «ещё». */
  const count = useStore(meeting.unread);
  // В зашифрованной встрече без чата звать туда не с чем.
  const sealed = encrypted(meeting.admission);
  const unread = sealed && !withChat(meeting.admission) ? 0 : count;
  /*
    Показ экрана. В клиенте на Electron источник выбирают в нашем окне (E01-B2): выбор уходит
    оболочке запросом с ответом, и только потом `getDisplayMedia` — оболочка отдаст ровно его.
    Остановить показ и браузер — как раньше, прямо из нажатия. Звук приложения и «система кроме
    Cord» (E01-B3) приходят от оболочки отдельной дорожкой — встреча подписывается на неё сама.
  */
  const [picking, setPicking] = useState(false);
  const share = () => {
    if (!media.screen && desktopPicker()) {
      setPicking(true);
      return;
    }
    meeting.media.share(profile);
  };
  // «Показать экран» из мини-окна звонка (R93): окно Cord уже впереди — то же, что нажатие на пульте.
  const shareLatest = useRef(share);
  useLayoutEffect(() => {
    shareLatest.current = share;
  });
  useEffect(() => shareRequests.subscribe(() => shareLatest.current()), []);
  const shareChosen = async (choice: CaptureChoice) => {
    setPicking(false);
    // Выбор окна показа помнится (R60): следующий показ откроется с тем же режимом, качеством и звуком.
    meeting.media.saveSettings({ screen: choice.profile });
    if (choice.kind === 'device') {
      // Карта захвата или виртуальная камера — своим захватом, дальше тот же путь показа.
      meeting.media.share(choice.profile, undefined, () =>
        deviceCapture(choice.deviceId, choice.profile, choice.sound),
      );
      return;
    }
    await selectCaptureSource(choice.id, choice.audio);
    meeting.media.share(choice.profile, desktopCaptureAudio(choice.audio));
  };
  // Что уходит в сеть прямо сейчас — подсказкой у «Диагностики»: раньше это была метка в пульте.
  // «720p» — короткая сторона, как в настройках: портрет 720×1280 — это 720p, а не 1280p.
  const sending =
    outbound && outbound.width > 0
      ? `${Math.min(outbound.width, outbound.height)}p · ${outbound.fps} fps`
      : null;
  /*
    «Звук встречи» — своя одинокая плашка слева от микрофона (R156, владелец 31.10), как наушники у
    Discord. Пульт телефона и так занимает 282 из 304 px на 320: уже 375 px плашка встаёт первой
    кнопкой в группу микрофона, уже 360 — туда же, а «перевернуть камеру» уходит в «ещё».
  */
  const deafenButton = (
    <IconButton
      tone="stage"
      size="lg"
      className="dock-button"
      label={deafened ? t(($) => $.dock.undeafen) : t(($) => $.dock.deafen)}
      aria-pressed={!deafened}
      onClick={() => void meeting.media.setDeafened(!deafened)}
    >
      {deafened ? <HeadphoneOff size={24} /> : <Headphones size={24} />}
    </IconButton>
  );
  return (
    <footer id="meeting-controls" className="call-footer media-stage" data-compact={compact || undefined}>
      <div className="call-dock">
        {!narrow && (
          <div className="dock-group dock-group--solo" role="group" aria-label={t(($) => $.dock.sound)}>
            {deafenButton}
          </div>
        )}
        <div className="dock-group" role="group" aria-label={t(($) => $.dock.media)}>
          {narrow && deafenButton}
          <IconButton
            tone="stage"
            size="lg"
            className="dock-button"
            label={micOn ? t(($) => $.dock.micOn) : t(($) => $.dock.micOff)}
            aria-pressed={micOn}
            disabled={!live}
            onClick={() => void meeting.media.toggle('microphone')}
          >
            {micOn ? <Mic size={24} /> : <MicOff size={24} />}
          </IconButton>
          <IconButton
            tone="stage"
            size="lg"
            className="dock-button"
            label={cameraOn ? t(($) => $.dock.cameraOn) : t(($) => $.dock.cameraOff)}
            aria-pressed={cameraOn}
            disabled={!live}
            onClick={() => void meeting.media.toggle('camera')}
          >
            {cameraOn ? <Video size={24} /> : <VideoOff size={24} />}
          </IconButton>
          {coarse ? (
            !tiny && <CameraFlip meeting={meeting} disabled={!!ended} />
          ) : media.screen ? (
            /* Идёт показ — красная кнопка с крестиком (R77): остановить видно издалека, нажатие
               снимает показ сразу и у всех (R81). */
            <IconButton
              variant="danger"
              size="lg"
              className="dock-button dock-stop"
              label={t(($) => $.dock.unshare)}
              disabled={!live}
              onClick={share}
            >
              <MonitorX size={24} />
            </IconButton>
          ) : shareBusy ? (
            /* `aria-disabled`, а не `disabled`: недоступная кнопка не получает наведения, а подсказка нужна именно на нём. */
            <Tooltip.Root>
              <Tooltip.Trigger
                delay={150}
                render={
                  <IconButton
                    tone="stage"
                    size="lg"
                    className="dock-button dock-toggle dock-busy"
                    label={t(($) => $.dock.share)}
                    title=""
                    pressed={false}
                    aria-disabled="true"
                    aria-describedby="dock-share-busy"
                    onClick={(event) => event.preventDefault()}
                  >
                    <MonitorUp size={24} />
                  </IconButton>
                }
              />
              <Tooltip.Portal>
                <Tooltip.Positioner className="ui-hint__layer" side="top" sideOffset={8}>
                  <Tooltip.Popup className="ui-hint__popup">
                    {t(($) => $.dock.shareBusy, { names: presenterNames })}
                  </Tooltip.Popup>
                </Tooltip.Positioner>
              </Tooltip.Portal>
              <span id="dock-share-busy" hidden>
                {t(($) => $.dock.shareBusy, { names: presenterNames })}
              </span>
            </Tooltip.Root>
          ) : (
            <IconButton
              tone="stage"
              size="lg"
              className="dock-button dock-toggle"
              label={t(($) => $.dock.share)}
              pressed={false}
              disabled={!live}
              onClick={share}
            >
              <MonitorUp size={24} />
            </IconButton>
          )}
        </div>
        <div className="dock-group" role="group" aria-label={t(($) => $.dock.call)}>
          <Menu>
            <MenuTrigger
              render={
                <IconButton tone="stage" size="lg" className="dock-button" label={t(($) => $.dock.more)}>
                  <MoreHorizontal size={24} />
                  {/* На телефоне чат — в «ещё»: кружок непрочитанных переезжает сюда (R87). */}
                  {compact && unread > 0 && <UnreadBadge count={unread} />}
                </IconButton>
              }
            />
            <MenuContent side="top" align="center" sideOffset={12} className="dock-menu">
              {/* Разделитель — только между группами: без «Камеры» (R170) меню может начинаться с «Настроек». */}
              {coarse && tiny && (
                <MenuItem
                  icon={<SwitchCamera />}
                  disabled={!!ended}
                  onClick={() => void meeting.media.flipCamera()}
                >
                  {t(($) => $.devices.camera.flip)}
                </MenuItem>
              )}
              {coarse && (
                <MenuItem icon={<MonitorUp />} disabled={!live || shareBusy} onClick={share}>
                  {media.screen
                    ? t(($) => $.dock.unshare)
                    : shareBusy
                      ? t(($) => $.dock.shareBusyShort, { names: presenterNames })
                      : t(($) => $.dock.share)}
                </MenuItem>
              )}
              {(pip.available || pip.active) && (
                <MenuItem icon={<PictureInPicture2 />} onClick={() => meeting.media.pip.toggle()}>
                  {pip.active ? t(($) => $.dock.pipClose) : t(($) => $.dock.pip)}
                </MenuItem>
              )}
              {compact && (
                <>
                  {leading && <MenuSeparator />}
                  <MenuItem
                    icon={<MessageSquare />}
                    shortcut={unread > 0 ? unreadText(unread) : undefined}
                    onClick={() => togglePanel('chat')}
                  >
                    {sealed ? t(($) => $.dock.chat) : t(($) => $.dock.chatAndFiles)}
                  </MenuItem>
                  <MenuItem icon={<Users />} shortcut={String(people)} onClick={() => togglePanel('people')}>
                    {t(($) => $.dock.people)}
                  </MenuItem>
                  <MenuItem icon={<Puzzle />} onClick={() => togglePanel('services')}>
                    {t(($) => $.dock.integrations)}
                  </MenuItem>
                  <MenuSeparator />
                  <LayoutChoices meeting={meeting} />
                  <MenuItem icon={fullscreen ? <Minimize2 /> : <Maximize2 />} onClick={toggleFullscreen}>
                    {fullscreen ? t(($) => $.dock.windowed) : t(($) => $.dock.fullscreen)}
                  </MenuItem>
                </>
              )}
              {(leading || compact) && <MenuSeparator />}
              <MenuItem icon={<Settings2 />} onClick={onSettings}>
                {t(($) => $.dock.settings)}
              </MenuItem>
              <MenuItem icon={<Activity />} shortcut={sending ?? undefined} onClick={onDiagnostics}>
                {t(($) => $.dock.diagnostics)}
              </MenuItem>
              {onMeetingSettings && (
                <MenuItem icon={<Pencil />} onClick={onMeetingSettings}>
                  {t(($) => $.dock.meetingSettings)}
                </MenuItem>
              )}
              {onCloseForAll && (
                <>
                  <MenuSeparator />
                  <MenuItem icon={<PhoneOff />} destructive onClick={onCloseForAll}>
                    {t(($) => $.dock.closeForAll)}
                  </MenuItem>
                </>
              )}
            </MenuContent>
          </Menu>
          <IconButton
            variant="danger"
            size="lg"
            className="dock-button dock-hangup"
            label={t(($) => $.dock.leave)}
            disabled={ended}
            onClick={onLeave}
          >
            <PhoneOff size={24} />
          </IconButton>
        </div>
        {!compact && (
          <div className="dock-group" role="group" aria-label={t(($) => $.dock.panels)}>
            <IconButton
              tone="stage"
              size="lg"
              className="dock-button dock-toggle"
              label={unread > 0 ? t(($) => $.dock.chatUnread, { count: unread }) : t(($) => $.dock.chat)}
              pressed={panel === 'chat'}
              onClick={() => togglePanel('chat')}
            >
              <MessageSquare size={24} />
              {unread > 0 && <UnreadBadge count={unread} />}
            </IconButton>
            <IconButton
              tone="stage"
              size="lg"
              className="dock-button dock-toggle"
              label={t(($) => $.dock.people)}
              pressed={panel === 'people'}
              onClick={() => togglePanel('people')}
            >
              <Users size={24} />
              <span className="dock-count" aria-hidden="true">
                {people}
              </span>
            </IconButton>
            <IconButton
              tone="stage"
              size="lg"
              className="dock-button dock-toggle"
              label={t(($) => $.dock.integrations)}
              pressed={panel === 'services'}
              onClick={() => togglePanel('services')}
            >
              <Puzzle size={24} />
            </IconButton>
          </div>
        )}
      </div>
      {!compact && (
        <div className="dock-tools">
          <LayoutMenu meeting={meeting} />
          <IconButton
            tone="stage"
            className="dock-tool"
            label={fullscreen ? t(($) => $.dock.windowed) : t(($) => $.dock.fullscreen)}
            onClick={toggleFullscreen}
          >
            {fullscreen ? <Minimize2 size={20} /> : <Maximize2 size={20} />}
          </IconButton>
        </div>
      )}
      <CapturePicker
        open={picking}
        onOpenChange={setPicking}
        onChoose={(choice) => void shareChosen(choice)}
        initial={profile}
        camera={camera}
      />
    </footer>
  );
}
