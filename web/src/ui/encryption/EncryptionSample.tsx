import { useState, type CSSProperties, type ReactNode } from 'react';
import type { EncryptionState } from '../../core/meeting-encryption';
import { Store } from '../../core/store';
import { useTranslation } from 'react-i18next';
import { MonitorUp } from 'lucide-react';
import { IntegrationShelf } from '../IntegrationShelf';
import { ChatOff } from './ChatOff';
import type { Moments } from './desk';
import { Mark } from './EncryptionMark';
import { EncryptionPanel } from './EncryptionPanel';
import { EncryptionSwitch } from './EncryptionSwitch';
import { EntryLabel } from './EntryLabel';
import { KeysOutage, Notices } from './KeyNotices';
import { LinkQuestion } from './LinkQuestion';
import { CardName, PeerName, type Named } from './names';
import { ServerSound } from './ServerSound';
import { encryptionState, quietMoments, tilesOf } from './testing';
import { KeyNote, UnverifiedSign } from './TileNote';
import { WaitingScreen } from './WaitingForKeys';

/**
 * Интерфейс шифрования на образцах — раздел страницы набора `/kit`: ни встречи, ни ключей, ни сети. Те же компоненты,
 * что во встрече, во всех состояниях знака, плиток, плашек и двери. Кадры — `scripts/shots.mjs --screens
 * kit-encryption`.
 */
const PEOPLE: Named[] = [
  { id: 'anya', name: 'Аня' },
  { id: 'mama', name: 'Мама' },
  { id: 'boris', name: 'Борис Константинопольский-Задунайский' },
  { id: 'vera', name: 'Вера' },
  { id: 'gleb', name: 'Глеб' },
  { id: 'dina', name: 'Дина' },
  { id: 'egor', name: 'Егор' },
  { id: 'guest', name: 'Маша' },
];
const linked = (name: string) => ({ name, linked: true });
const coded = (name: string) => ({ name, linked: false });
const PAIR = {
  peers: { anya: linked('Аня'), mama: linked('Мама') },
  view: { rcp: ['anya', 'mama'], tiles: tilesOf({ anya: 'ok', mama: 'ok' }) },
};
const CODES = { ...PAIR, peers: { anya: coded('Аня'), mama: coded('Мама') } };
/** Мама просится, Борис и Вера ещё входят: карточка первого уже пришла, имя второй — со слов сервера. */
const DOOR = {
  peers: { anya: linked('Аня'), mama: coded('Мама'), boris: coded(PEOPLE[2]!.name), vera: coded('Вера') },
  view: {
    rcp: ['anya'],
    ask: ['mama', 'boris', 'vera'],
    tiles: tilesOf({ anya: 'ok', mama: 'waiting', boris: 'waiting', vera: 'waiting' }),
  },
};
const HIDDEN = {
  ...PAIR,
  view: {
    ...PAIR.view,
    warnings: [
      { sender: 'mama', hid: 'h1', reason: 'departed' as const, name: 'Глеб' },
      { sender: 'mama', hid: 'h2', reason: 'unknown' as const, name: null },
    ],
  },
};

/** Мама ещё шифрует для Глеба, а он только что вышел. */
const PARTED = {
  ...PAIR,
  view: {
    ...PAIR.view,
    warnings: [
      { sender: 'mama', hid: 'h1', reason: 'departed' as const, name: 'Глеб', recent: true as const },
    ],
  },
};

const STATES = {
  secured: encryptionState(PAIR),
  mixed: encryptionState({
    peers: {
      ...PAIR.peers,
      boris: coded(PEOPLE[2]!.name),
      vera: linked('Вера'),
      gleb: linked('Глеб'),
      dina: linked('Дина'),
      egor: linked('Егор'),
    },
    view: {
      rcp: ['anya', 'mama', 'boris', 'vera', 'gleb', 'dina', 'egor'],
      ask: ['guest'],
      tiles: tilesOf({
        anya: 'ok',
        mama: 'ok',
        boris: 'ok',
        vera: 'ok',
        gleb: 'ok',
        dina: 'ok',
        egor: 'ok',
        guest: 'waiting',
      }),
    },
  }),
  unchecked: encryptionState({ ...CODES, hasLink: false }),
  telegram: encryptionState({ ...CODES, hasLink: false, telegram: true }),
  settling: encryptionState({ phase: 'starting', view: null }),
  // Аня и Мама вошли раньше и могут впустить меня, Маша — позже.
  asking: encryptionState({
    ...CODES,
    hasLink: false,
    elders: new Set(['anya', 'mama']),
    view: {
      overall: 'waiting',
      ask: ['anya', 'mama', 'guest'],
      tiles: tilesOf({ anya: 'waiting', mama: 'waiting', guest: 'waiting' }),
    },
  }),
  nokey: encryptionState({
    ...PAIR,
    view: { ...PAIR.view, overall: 'no-key', tiles: tilesOf({ anya: 'no-key', mama: 'no-key' }) },
  }),
  hidden: encryptionState(HIDDEN),
  parted: encryptionState(PARTED),
  alone: encryptionState({ hasLink: false }),
  door: encryptionState(DOOR),
  oneAsks: encryptionState({
    ...DOOR,
    view: { ...DOOR.view, ask: ['mama'], tiles: tilesOf({ anya: 'ok', mama: 'waiting' }) },
  }),
  plainDoor: encryptionState({ ...DOOR, hasLink: false, view: { ...DOOR.view, ask: ['mama'] } }),
  rejoining: encryptionState({ ...PAIR, phase: 'rejoining', view: null }),
  overflow: encryptionState({ ...PAIR, view: { ...PAIR.view, overflow: true } }),
} satisfies Record<string, EncryptionState>;

/** Всё, чего ждут по срокам, уже наступило. */
const later = (more: Partial<Moments> = {}) =>
  quietMoments({
    elapsed: new Set([
      'entry',
      'settling',
      'hidden:mama:h1',
      'hidden:mama:h2',
      ...PEOPLE.map(({ id }) => `name:${id}`),
    ]),
    ...more,
  });
const nothing = () => {};
const LINKED = { kind: 'invite', roomId: 'sample', invite: '', secret: { k: '', kg: null } } as const;

/** Плитки образца смотрят на своё хранилище; просящихся в нём нет — иначе витрина стучала бы в дверь. */
const TILES = {
  encryption: new Store<EncryptionState | null>(
    encryptionState({
      peers: { anya: linked('Аня'), boris: coded(PEOPLE[2]!.name) },
      view: { rcp: ['anya', 'boris'], tiles: tilesOf({ anya: 'ok', boris: 'ok', guest: 'waiting' }) },
    }),
  ),
};

export function EncryptionSample() {
  const { t } = useTranslation();
  return (
    <div className="kit-encryption">
      <Group title="Новая встреча" shot="create">
        <div className="kit-encryption__row">
          <Frame title="Выключено">
            <EncryptionSwitch on={false} cannot={false} onChange={nothing} />
          </Frame>
          <Frame title="Включено">
            <EncryptionSwitch on cannot={false} onChange={nothing} />
          </Frame>
          <Frame title="Браузер не умеет">
            <EncryptionSwitch on={false} cannot onChange={nothing} />
          </Frame>
          <Frame title="Ссылка с секретом">
            <div className="prejoin-form">
              <h1>{t(($) => $.prejoin.ready)}</h1>
              <EntryLabel destination={LINKED} />
            </div>
          </Frame>
        </div>
      </Group>
      <Group title="Ссылка меняет, кому доверяет устройство" shot="link">
        <div className="kit-encryption__row">
          <Frame title="Секрет другой: войдём с прежним">
            <LinkQuestion dispute="other" disabled={false} onTake={nothing} />
          </Frame>
          <Frame title="Вошёл по коду, ссылка предлагает секрет">
            <LinkQuestion dispute="asks" disabled={false} onTake={nothing} />
          </Frame>
        </div>
      </Group>
      <Group title="Знак в шапке" shot="mark">
        <div className="kit__row">
          <SampleMark state={STATES.secured} />
          <SampleMark state={STATES.mixed} />
          <SampleMark state={STATES.unchecked} />
          <SampleMark state={STATES.settling} />
          <SampleMark state={STATES.asking} />
          <SampleMark state={STATES.nokey} />
          <SampleMark state={STATES.secured} moments={quietMoments()} />
        </div>
      </Group>
      <Group title="Панель «Шифрование»">
        <div className="kit-encryption__row">
          <SamplePanel shot="panel-secured" title="Все по ссылке" state={STATES.secured} />
          <SamplePanel shot="panel-mixed" title="Один вошёл по коду, гость просится" state={STATES.mixed} />
          <SamplePanel shot="panel-code" title="Я вошёл по коду" state={STATES.unchecked} />
          <SamplePanel shot="panel-telegram" title="Встреча беседы Telegram" state={STATES.telegram} />
          <SamplePanel shot="panel-hidden" title="Скрытый получатель" state={STATES.hidden} />
          <SamplePanel shot="panel-parted" title="Получатель только что вышел" state={STATES.parted} />
          <SamplePanel shot="panel-waiting" title="Меня ещё не впустили" state={STATES.asking} />
          <SamplePanel shot="panel-nokey" title="Нет ключа" state={STATES.nokey} />
          <SamplePanel shot="panel-alone" title="Один во встрече" state={STATES.alone} />
        </div>
      </Group>
      <Group title="Плитки" shot="tiles">
        <div className="kit-encryption__tiles media-stage">
          {(['asks', 'quiet', 'nokey', 'reconnect', 'renewing', 'hidden'] as const).map((kind) => (
            <Tile key={kind} id="anya" name="Аня" note={<KeyNote kind={kind} />} />
          ))}
          <Tile id="boris" name="Борис" />
          <Tile id="guest" name="Маша" />
          <Tile id="guest" name={'\u2800'} />
          <div className="person-tile">
            <div className="screen-preview" data-neutral />
            <span className="watch-stream">
              <MonitorUp size={16} aria-hidden="true" />
              <span>{t(($) => $.stage.watch)}</span>
              <span className="live-badge">LIVE</span>
            </span>
          </div>
        </div>
      </Group>
      <Group title="На сцене" shot="stage">
        <div className="kit-encryption__row">
          <Stage title="Гость просится">
            <SampleNotices state={STATES.oneAsks} />
          </Stage>
          <Stage title="Проверить не могу">
            <SampleNotices state={STATES.plainDoor} />
          </Stage>
          <Stage title="Впускаем одного, другого не вышло, третий ждёт" tall>
            <SampleNotices
              state={STATES.door}
              moments={later({ admitting: new Set(['mama']), failed: new Set(['boris']) })}
            />
          </Stage>
          <Stage title="Скрытый получатель">
            <SampleNotices state={STATES.hidden} />
          </Stage>
          <Stage title="Получатель только что вышел">
            <SampleNotices state={STATES.parted} />
          </Stage>
          <Stage title="Связи с сервером нет, кого-то не слышно">
            <KeysOutage />
          </Stage>
          <Stage title="Обновляем ключи">
            <SampleNotices state={STATES.rejoining} />
          </Stage>
          <Stage title="Нет ключа">
            <SampleNotices state={STATES.nokey} />
          </Stage>
          <Stage title="Слишком много смен">
            <SampleNotices state={STATES.overflow} />
          </Stage>
          <Stage title="Вошёл по коду первым">
            <SampleNotices state={STATES.alone} />
          </Stage>
          <Stage title="Меня ещё не впустили">
            <WaitingScreen unheard />
          </Stage>
        </div>
      </Group>
      <Group title="Чего в такой встрече нет" shot="off">
        <div className="kit-encryption__row">
          <Frame title="Чат">
            <ChatOff />
          </Frame>
          <Frame title="Доска">
            <IntegrationShelf off={{ board: t(($) => $.encryption.off.board) }} onOpen={nothing} />
          </Frame>
          <Frame title="Музыка">
            <ServerSound />
          </Frame>
        </div>
      </Group>
      <Group title="Имена" shot="names">
        <p className="kit__muted">Из карточки, со слов сервера, пустое.</p>
        <div className="kit__row">
          <CardName state={STATES.secured} moments={later()} id="anya" name="Аня" />
          <CardName state={STATES.mixed} moments={later()} id="guest" name="Маша" />
          <CardName state={STATES.mixed} moments={later()} id="guest" name={'\u2800'} />
        </div>
      </Group>
    </div>
  );
}

/** Группа образцов; `shot` — имя снимка в `scripts/shots.mjs`. Панели снимаются по одной: вместе они выше предела. */
function Group({ title, shot, children }: { title: string; shot?: string; children: ReactNode }) {
  return (
    <section className="kit-encryption__group" data-shot={shot}>
      <h3>{title}</h3>
      {children}
    </section>
  );
}

function SampleMark({ state, moments = later() }: { state: EncryptionState; moments?: Moments }) {
  const [open, setOpen] = useState(false);
  return (
    <span className="kit-encryption__mark">
      <Mark
        state={state}
        moments={moments}
        people={PEOPLE}
        open={open}
        onOpenChange={setOpen}
        onAdmit={nothing}
        onPeople={nothing}
      />
    </span>
  );
}

function SampleNotices({ state, moments = later() }: { state: EncryptionState; moments?: Moments }) {
  return (
    <Notices
      state={state}
      moments={moments}
      people={PEOPLE}
      onAdmit={nothing}
      onRefuse={nothing}
      onPanel={nothing}
      onPeople={nothing}
    />
  );
}

function SamplePanel({ shot, title, state }: { shot: string; title: string; state: EncryptionState }) {
  return (
    <Frame title={title} shot={shot} popover>
      <EncryptionPanel
        chat
        state={state}
        moments={later()}
        people={PEOPLE}
        onAdmit={nothing}
        onPeople={nothing}
      />
    </Frame>
  );
}

/** Рамка в ширину панели; `popover` — на подложке всплывающей. */
function Frame({
  title,
  shot,
  popover = false,
  children,
}: {
  title: string;
  shot?: string;
  popover?: boolean;
  children: ReactNode;
}) {
  return (
    <figure
      className="kit-encryption__sample"
      data-shot={shot}
      style={{ '--frame': '360px' } as CSSProperties}
    >
      <figcaption className="kit__muted">{title}</figcaption>
      <div className="kit-encryption__frame" data-popover={popover || undefined}>
        {children}
      </div>
    </figure>
  );
}

/** Сцена образца: плашки стоят в ней на своём месте, как во встрече. */
function Stage({ title, tall = false, children }: { title: string; tall?: boolean; children: ReactNode }) {
  return (
    <figure className="kit-encryption__sample" style={{ '--frame': '640px' } as CSSProperties}>
      <figcaption className="kit__muted">{title}</figcaption>
      <div className="kit-encryption__stage media-stage" data-tall={tall || undefined}>
        {children}
      </div>
    </figure>
  );
}

function Tile({ id, name, note }: { id: string; name: string; note?: ReactNode }) {
  return (
    <div className="person-tile">
      {note}
      <div className="person-caption">
        <span>
          <PeerName meeting={TILES} id={id} name={name} />
        </span>
        <UnverifiedSign meeting={TILES} id={id} />
      </div>
    </div>
  );
}
