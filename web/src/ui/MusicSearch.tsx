import { useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ArrowRight, Check, LoaderCircle, Plus, Search, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { musicSourceName, type MusicState, type PlatformTrack, type YandexTrack } from '../core/services';
import { unreachableRefusal } from '../core/cinema/reach';
import { problemNoted } from './cinema/catalog/notes';
import { Button, IconButton } from './kit';
import { MusicCover } from './MusicCover';
import { classifyQuery, formatDuration } from './music-playback';
import { routeQuery, type MusicPlatform } from './music-platforms';
import { failureText } from '../core/failure';

/** Сколько найденного видно сразу: пять строк — ответ, а не простыня; остальное — «Показать ещё». */
export const SHOWN = 5;
/** Больше этого не показываем и по «Показать ещё»: дальше точнее спросить иначе. */
const MOST = 10;

interface Found {
  key: string;
  title: string;
  artist: string;
  duration: number;
  /** Адрес картинки у службы; `null` — знак музыки. */
  picture: string | null;
  /** Почему не добавить, если нельзя: эфир, недоступно аккаунту. */
  refusal: string | null;
  add: () => Promise<MusicState>;
}

interface Results {
  status: 'loading' | 'done' | 'error';
  found: Found[];
  error?: string;
}

/** Что панель умеет искать и добавлять — уже с учётом прав (`you.can`) и того, что включено. */
export interface MusicSearchAbilities {
  /** Площадка поля (T59): поиск и ссылки — только её. */
  platform: MusicPlatform;
  /** Площадки, включённые на этом сервере (`catalog.sources`): ссылка другой из них зовёт туда. */
  offered: readonly MusicPlatform[];
  /** Можно ли искать на YouTube (`music.search`). */
  canSearch: boolean;
  searchPlatform: (source: PlatformTrack['source'], query: string) => Promise<PlatformTrack[]>;
  /** Добавить по ссылке или из найденного (`music.link`); `null` — нельзя. */
  addLink: ((url: string) => Promise<MusicState>) | null;
  /** Яндекс Музыка: `null` — выключена на сервере или нельзя искать. */
  yandex: {
    connected: boolean;
    search: (query: string) => Promise<YandexTrack[]>;
    add: ((trackId: string) => Promise<MusicState>) | null;
  } | null;
}

/**
 * Поле площадки (T59; прежде — одно поле на все источники, T18): название — поиск на этой площадке,
 * её ссылка — сразу в очередь.
 *
 * Ссылку YouTube служба ставит в очередь без лишнего шага; ссылка Яндекс
 * Музыки идёт в его поиск — трек там проверяется на доступность аккаунту, и человек видит его до
 * добавления. Ссылка другой включённой площадки молча не добавляется: под полем — «Перейти» туда,
 * и ссылка переезжает в поле той площадки (`onSwitch`).
 */
export function MusicSearch({
  abilities,
  onAdded,
  onSwitch,
  onUnreachable,
  initialQuery = '',
  children,
}: {
  abilities: MusicSearchAbilities;
  onAdded: (state: MusicState) => void;
  /** Перейти на другую площадку с этим текстом в её поле. */
  onSwitch?: (platform: MusicPlatform, text: string) => void;
  /** Служба отказала: площадка недоступна с этого сервера (`MUSIC_UNREACHABLE`, R112). */
  onUnreachable?: (platform: MusicPlatform) => void;
  /** С чем поле открывается: ссылка, принесённая с другой площадки. */
  initialQuery?: string;
  /** Под полем. */
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const id = useId();
  const [query, setQuery] = useState(initialQuery);
  const [results, setResults] = useState<Results | null>(null);
  const [expanded, setExpanded] = useState(false);
  /** Что из найденного уже добавлено отсюда: на месте «+» — галочка. */
  const [done, setDone] = useState<ReadonlySet<string>>(() => new Set());
  const [adding, setAdding] = useState<string | null>(null);
  const [linking, setLinking] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  /** Ссылка другой площадки — и куда с ней перейти. */
  const [elsewhere, setElsewhere] = useState<{ platform: MusicPlatform; url: string } | null>(null);
  const asked = useRef(0);
  const { platform, offered, canSearch, searchPlatform, addLink, yandex } = abilities;
  const canFind = platform === 'yandex' ? !!yandex?.connected : canSearch;

  const reset = () => {
    asked.current += 1;
    setResults(null);
    setExpanded(false);
    setDone(new Set());
    setError('');
    setElsewhere(null);
  };
  const added = (state: MusicState, title?: string) => {
    onAdded(state);
    setNotice(
      t(($) => $.music.search.added, {
        title: title ?? state.queue.at(-1)?.title ?? t(($) => $.music.search.track),
      }),
    );
  };
  const platformFound = (track: PlatformTrack): Found => ({
    key: track.url,
    title: track.title,
    artist: track.artist,
    duration: track.duration,
    picture: track.thumbnail ?? null,
    refusal: !track.available
      ? t(($) => $.music.search.refusals.unavailable)
      : addLink
        ? null
        : t(($) => $.music.search.refusals.denied),
    add: () => addLink!(track.url),
  });
  const yandexFound = (track: YandexTrack): Found => ({
    key: track.id,
    title: track.title,
    artist: track.artist,
    duration: track.duration,
    picture: track.thumbnail ?? null,
    refusal: !track.available
      ? t(($) => $.music.search.refusals.unavailableYandex)
      : yandex?.add
        ? null
        : t(($) => $.music.search.refusals.denied),
    add: () => yandex!.add!(track.id),
  });
  const run = (text: string) => {
    const ticket = ++asked.current;
    setResults({ status: 'loading', found: [] });
    const work: Promise<Found[]> =
      platform === 'yandex'
        ? yandex!.search(text).then((tracks) => tracks.map(yandexFound))
        : searchPlatform(platform, text).then((tracks) => tracks.map(platformFound));
    void work
      .then((found): Results => ({ status: 'done', found: found.slice(0, MOST) }))
      .catch((e: unknown): Results => {
        // Площадка недоступна отсюда — это знание о площадке, а не об одном вопросе: её вкладка
        // помечается, и вместо поиска встаёт «недоступна с этого сервера» с «Повторить».
        if (unreachableRefusal(e)) onUnreachable?.(platform);
        return { status: 'error', found: [], error: problemNoted(t, e, 'music') };
      })
      .then((result) => {
        if (asked.current === ticket) setResults(result);
      });
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    // Пока трек скачивается, второй Enter — не вторая просьба: та же ссылка встала бы в очередь дважды.
    if (linking || adding) return;
    setNotice('');
    reset();
    const what = routeQuery(classifyQuery(query), platform, offered);
    switch (what.kind) {
      case 'empty':
        return;
      case 'foreign':
        return setError(t(($) => $.music.search.notOurs));
      case 'off':
        return setError(t(($) => $.music.search.sourceOff, { name: musicSourceName(t, what.platform) }));
      case 'elsewhere':
        return setElsewhere({ platform: what.platform, url: what.url });
      case 'search':
        if (platform === 'yandex') {
          if (!yandex?.connected) return setError(t(($) => $.music.search.connectToSearch));
        } else if (!canSearch) return setError(t(($) => $.music.search.locked));
        return run(what.text);
      case 'link':
        if (platform === 'yandex') {
          if (!yandex?.connected) return setError(t(($) => $.music.search.yandexConnect));
          return run(what.url);
        }
        if (!addLink) return setError(t(($) => $.music.search.locked));
        setLinking(true);
        try {
          added(await addLink(what.url));
          setQuery('');
        } catch (e) {
          if (unreachableRefusal(e)) onUnreachable?.(platform);
          setError(problemNoted(t, e, 'music'));
        } finally {
          setLinking(false);
        }
    }
  };

  const add = async (item: Found) => {
    if (linking || adding) return;
    setAdding(item.key);
    setError('');
    setNotice('');
    try {
      added(await item.add(), item.title);
      setDone((current) => new Set(current).add(item.key));
    } catch (e) {
      setError(failureText(e, 'music'));
    } finally {
      setAdding(null);
    }
  };

  return (
    <div className="music-search">
      <form className="music-search__form" role="search" onSubmit={submit}>
        <label className="music-search__label" htmlFor={`${id}-query`}>
          {canFind ? t(($) => $.music.platforms[platform].find) : t(($) => $.music.search.labelLink)}
        </label>
        <div className="music-search__field">
          <Search size={16} className="music-search__icon" aria-hidden="true" />
          <input
            id={`${id}-query`}
            className="music-search__input"
            type="search"
            enterKeyHint="search"
            autoComplete="off"
            maxLength={300}
            value={query}
            // Ссылку, принесённую с другой площадки, добавляют одним Enter: поле ждёт в фокусе.
            autoFocus={!!initialQuery}
            placeholder={
              canFind ? t(($) => $.music.search.placeholderFind) : t(($) => $.music.platforms[platform].link)
            }
            onChange={(e) => {
              setQuery(e.target.value);
              if (!e.target.value) reset();
            }}
          />
          {query && !linking && (
            <IconButton
              size="sm"
              label={t(($) => $.music.search.clear)}
              className="music-search__clear"
              onClick={() => {
                setQuery('');
                reset();
                setNotice('');
              }}
            >
              <X size={16} />
            </IconButton>
          )}
          {linking && (
            <LoaderCircle
              size={16}
              className="spin music-search__busy"
              aria-label={t(($) => $.music.search.adding)}
            />
          )}
        </div>
      </form>
      {children}
      {notice && (
        <p className="music-search__notice" role="status">
          {notice}
        </p>
      )}
      {error && (
        <p className="music-search__error" role="alert">
          {error}
        </p>
      )}
      {elsewhere && (
        <div className="music-search__elsewhere" role="status">
          <p>{t(($) => $.music.search.elsewhere, { name: musicSourceName(t, elsewhere.platform) })}</p>
          {onSwitch && (
            <Button
              size="sm"
              icon={<ArrowRight />}
              onClick={() => onSwitch(elsewhere.platform, elsewhere.url)}
            >
              {t(($) => $.music.search.switchTo, { name: musicSourceName(t, elsewhere.platform) })}
            </Button>
          )}
        </div>
      )}
      {results && (
        <section
          className="music-results"
          aria-label={t(($) => $.music.search.found, { name: musicSourceName(t, platform) })}
          aria-busy={results.status === 'loading' || undefined}
        >
          {results.status === 'loading' ? (
            <div
              className="music-results__list"
              role="status"
              aria-label={t(($) => $.music.search.searching)}
            >
              {[0, 1, 2].map((row) => (
                <div key={row} className="music-results__row music-results__ghost" aria-hidden="true">
                  <span className="music-cover music-cover--sm" />
                  <span className="music-results__text">
                    <i />
                    <i />
                  </span>
                </div>
              ))}
            </div>
          ) : results.status === 'error' ? (
            <p className="music-results__empty">{results.error || t(($) => $.music.search.noAnswer)}</p>
          ) : !results.found.length ? (
            <p className="music-results__empty">{t(($) => $.music.search.nothing)}</p>
          ) : (
            <>
              <ol className="music-results__list">
                {(expanded ? results.found : results.found.slice(0, SHOWN)).map((item) => (
                  <li key={item.key}>
                    <FoundRow
                      item={item}
                      busy={adding === item.key}
                      done={done.has(item.key)}
                      disabled={!!adding || linking}
                      onAdd={() => void add(item)}
                    />
                  </li>
                ))}
              </ol>
              {!expanded && results.found.length > SHOWN && (
                <Button variant="quiet" size="sm" onClick={() => setExpanded(true)}>
                  {t(($) => $.music.search.showMore, { count: results.found.length - SHOWN })}
                </Button>
              )}
            </>
          )}
        </section>
      )}
    </div>
  );
}

/** Найденный трек: картинка, название, исполнитель с длительностью; нажатие по строке — в очередь. */
function FoundRow({
  item,
  busy,
  done,
  disabled,
  onAdd,
}: {
  item: Found;
  busy: boolean;
  done: boolean;
  disabled: boolean;
  onAdd: () => void;
}) {
  const { t } = useTranslation();
  const body = (
    <>
      <MusicCover src={item.picture} />
      <span className="music-results__text">
        <strong>{item.title}</strong>
        <small>
          {[item.artist, item.duration ? formatDuration(item.duration) : ''].filter(Boolean).join(' · ')}
        </small>
      </span>
    </>
  );
  if (item.refusal)
    return (
      <div className="music-results__row music-results__row--off">
        {body}
        <span className="music-results__refusal">{item.refusal}</span>
      </div>
    );
  return (
    <button
      type="button"
      className="music-results__row"
      aria-label={t(($) => $.music.search.add, { title: item.title })}
      aria-busy={busy || undefined}
      disabled={disabled}
      onClick={onAdd}
    >
      {body}
      <span
        className="music-results__mark"
        data-done={(done && !busy) || undefined}
        title={done && !busy ? t(($) => $.music.search.queued) : undefined}
      >
        {busy ? <LoaderCircle size={16} className="spin" /> : done ? <Check size={16} /> : <Plus size={16} />}
      </span>
    </button>
  );
}
