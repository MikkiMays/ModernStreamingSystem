import { explainFailure } from '../core/failure';
import { t } from '../i18n';

/**
 * Камера и микрофон в Telegram Web (версии A и K).
 *
 * Там Mini App — iframe, и доступ к устройствам держит клиент: спрашивает человека своим окном и только
 * потом пускает страницу к браузеру. Страница, которая зовёт `getUserMedia` напрямую, получает отказ, хотя
 * человека никто не спрашивал. Поэтому до первого `getUserMedia` (`main.tsx`) между встречей и браузером
 * встаёт прослойка: спросить клиента, дождаться ответа и уже тогда идти в браузер — или отказать тем же
 * именем ошибки, каким отказал бы он, чтобы встреча показала свою обычную фразу.
 *
 * Протокол — как у официального `telegram-web-app.js` (версия 65): его самого мы не грузим (`sdk.ts`), а
 * `@tma.js/sdk` этих событий не знает. В приложениях Telegram (iOS, Android, Desktop) страница — не iframe
 * или с мостом приложения: там ничего не меняется.
 *
 * Мост — свой и узкий, без SDK: сообщения принимаются только от окна-родителя и только с адреса Telegram
 * Web, туда же и уходят (на тот же адрес шлёт всё остальное `@tma.js/sdk`).
 */
export const TELEGRAM_WEB = 'https://web.telegram.org';

const KINDS = ['camera', 'microphone'] as const;
type Kind = (typeof KINDS)[number];
const STATUSES = ['granted', 'denied', 'not_requested', 'unavailable'] as const;
type Status = (typeof STATUSES)[number];
type Wanted = Record<Kind, boolean>;

const isStatus = (value: unknown): value is Status => (STATUSES as readonly unknown[]).includes(value);

/** Состояние клиента — словом браузера: «не спрашивали» — `prompt`, отказ и «устройства нет» — `denied`. */
const permissionState = (status: Status): PermissionState =>
  status === 'granted' ? 'granted' : status === 'not_requested' ? 'prompt' : 'denied';

/**
 * Поставить прослойку, если страница открыта в Telegram Web. Звать только у запущенного из Telegram Mini App
 * (есть `initData`) и до первого `getUserMedia`. @returns поставлена ли.
 */
export function installMediaAccess(scope: Window = window): boolean {
  const media = scope.navigator.mediaDevices as MediaDevices | undefined;
  const native = media?.getUserMedia;
  const parent = scope.parent;
  if (
    !media ||
    typeof native !== 'function' ||
    !parent ||
    parent === scope ||
    // Мост приложения: это WebView Telegram Desktop или телефона, доступ там выдаёт сама система.
    (scope as { TelegramWebviewProxy?: unknown }).TelegramWebviewProxy !== undefined
  )
    return false;

  /** Клиент ответил, что доступ держит он; до ответа и у старых клиентов всё идёт в браузер как раньше. */
  let managed = false;
  /** Доступ выдан в этом сеансе, но iframe получит его только после перезагрузки. */
  let reloadRequired = false;
  const status: Record<Kind, Status> = { camera: 'not_requested', microphone: 'not_requested' };
  const watchers = new Set<() => void>();
  /** Запрос клиенту в пути: ответ приходит без номера, поэтому запросы идут по одному. */
  let asking: Promise<void> | null = null;
  let answered: (() => void) | null = null;

  const post = (eventType: string, eventData: unknown) => {
    try {
      parent.postMessage(JSON.stringify({ eventType, eventData }), TELEGRAM_WEB);
    } catch {
      /* Родитель не принял сообщение — доступ остаётся за браузером. */
    }
  };

  function apply(data: Record<string, unknown>) {
    // Незнакомое слово состояния (новый клиент) прежнего не затирает.
    for (const kind of KINDS) if (isStatus(data[kind])) status[kind] = data[kind];
    reloadRequired = !!data.reload_required;
    watchers.forEach((notify) => notify());
  }

  scope.addEventListener('message', (event: MessageEvent) => {
    if (event.source !== parent || event.origin !== TELEGRAM_WEB) return;
    let message: { eventType?: unknown; eventData?: unknown } | null;
    try {
      message = JSON.parse(String(event.data)) as typeof message;
    } catch {
      return;
    }
    if (!message || typeof message !== 'object') return;
    const data = (
      message.eventData && typeof message.eventData === 'object' ? message.eventData : {}
    ) as Record<string, unknown>;
    if (message.eventType === 'media_access_checked') {
      if (!data.supported) return;
      managed = true;
      apply(data);
    } else if (message.eventType === 'media_access_requested') {
      if (!managed) return;
      apply(data);
      const done = answered;
      asking = answered = null;
      done?.();
    } else if (message.eventType === 'media_access_changed' && managed) apply(data);
  });

  const unasked = (wanted: Wanted) => KINDS.some((kind) => wanted[kind] && status[kind] === 'not_requested');

  /** Спросить клиента о том, о чём человека ещё не спрашивали, и дождаться ответа. */
  async function ask(wanted: Wanted) {
    // Чужой запрос в пути — дождаться его ответа и посмотреть снова: он мог спросить и о нашем.
    while (asking && unasked(wanted)) await asking;
    if (!unasked(wanted)) return;
    asking = new Promise((resolve) => {
      answered = resolve;
    });
    post('web_app_request_media_access', { camera: wanted.camera, microphone: wanted.microphone });
    // Один раз: окно закрыли без ответа («не спрашивали» осталось) — это отказ, а не повод спросить снова.
    await asking;
  }

  /** Чем отказать вместо похода в браузер; `null` — доступ есть, идём. */
  function refusal(wanted: Wanted): DOMException | null {
    const lacking = KINDS.filter((kind) => wanted[kind] && status[kind] !== 'granted');
    if (lacking.some((kind) => status[kind] === 'unavailable'))
      return new DOMException('Requested device not found', 'NotFoundError');
    if (lacking.length) return new DOMException('Permission denied', 'NotAllowedError');
    if (!reloadRequired) return null;
    // Браузер отказал бы молча и тем же именем; человеку говорим, что на самом деле нужно сделать.
    return explainFailure(
      new DOMException('Media access is applied after the Mini App is reloaded', 'NotAllowedError'),
      () => t(($) => $.telegram.mediaReload),
    );
  }

  media.getUserMedia = async function (constraints?: MediaStreamConstraints) {
    const wanted = { camera: !!constraints?.video, microphone: !!constraints?.audio };
    if (!managed || (!wanted.camera && !wanted.microphone)) return native.call(media, constraints);
    await ask(wanted);
    const refused = refusal(wanted);
    if (refused) throw refused;
    return native.call(media, constraints);
  };

  /*
    `permissions.query` камеры и микрофона: браузер внутри iframe ответил бы по своим правилам, а не по
    решению клиента — и сторож камеры (`media/session.ts`) принял бы «не спрашивали» за отозванный доступ.
  */
  const permissions = scope.navigator.permissions as Permissions | undefined;
  const nativeQuery = permissions?.query;
  if (permissions && typeof nativeQuery === 'function')
    permissions.query = function (descriptor: PermissionDescriptor) {
      const kind = KINDS.find((name) => name === (descriptor?.name as string | undefined));
      if (!managed || !kind) return nativeQuery.call(permissions, descriptor);
      return Promise.resolve(watchedStatus(kind));
    };

  /** Свой `PermissionStatus`: состояние — от клиента, перемена — событием `change`, как у настоящего. */
  function watchedStatus(kind: Kind): PermissionStatus {
    const target = new EventTarget() as PermissionStatus;
    let state = permissionState(status[kind]);
    target.onchange = null;
    Object.defineProperties(target, {
      name: { value: kind, enumerable: true },
      state: { get: () => state, enumerable: true },
    });
    // Подписка живёт со страницей, как и сам объект, пока на нём слушатели: запросов — единицы за встречу.
    watchers.add(() => {
      const next = permissionState(status[kind]);
      if (next === state) return;
      state = next;
      const event = new Event('change');
      target.onchange?.(event);
      target.dispatchEvent(event);
    });
    return target;
  }

  // Клиент узнаёт, что прослойка стоит, и отвечает `media_access_checked`.
  post('web_app_check_media_access', { shim_installed: true });
  return true;
}
