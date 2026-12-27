import {
  devEncryption,
  type EncryptionDebug,
  type EncryptionDebugState,
  type EncryptionState,
} from '../../core/meeting-encryption';
import type { Store } from '../../core/store';

type Numbers = Readonly<Record<string, number>>;
interface Parts {
  session: { metrics(): Numbers };
  transport: { stats(): Numbers };
  media: { stats(): Promise<Numbers> };
}

const NAME = '__cordE2ee';

/**
 * Служебные сведения о шифровании встречи — в `window.__cordE2ee`, только под флагом разработчика и только на чтение
 * (Р-194). Имён, отпечатков, ключей, секрета и байтов карточек здесь нет: участники — номерами строк, остальное — слова и
 * числа; поля вида названы поимённо, чтобы новое не попало сюда само. Возвращает, чем это снять.
 */
export function exposeDebug(store: Store<EncryptionState | null>, parts: Parts): () => void {
  if (!devEncryption()) return () => {};
  const debug: EncryptionDebug = Object.freeze({
    state: () => told(store.get()),
    metrics: async () => ({
      ...named('session', parts.session.metrics()),
      ...named('transport', parts.transport.stats()),
      ...named('media', await parts.media.stats()),
    }),
    approve: (member: string) => store.get()?.approve(member),
    rejoin: () => store.get()?.rejoin(),
  });
  const page = window as unknown as Record<string, unknown>;
  Object.defineProperty(page, NAME, { value: debug, configurable: true, enumerable: false, writable: false });
  return () => {
    // Встреча могла вернуться новой строкой: её сведения не наши.
    if (page[NAME] === debug) delete page[NAME];
  };
}

const named = (part: string, numbers: Numbers) =>
  Object.fromEntries(Object.entries(numbers).map(([name, value]) => [`${part}.${name}`, value]));

function told(state: EncryptionState | null): EncryptionDebugState | null {
  if (!state) return null;
  const { phase, failure, hasLink, telegram, elders, view } = state;
  return { phase, failure, hasLink, telegram, elders: [...elders], view: view && shown(view) };
}

const shown = (view: NonNullable<EncryptionState['view']>): NonNullable<EncryptionDebugState['view']> => ({
  phase: view.phase,
  publish: view.publish,
  send: view.send && { built: view.send.built, active: view.send.active, run: view.send.run },
  hold: view.hold,
  rcp: [...view.rcp],
  ask: [...view.ask],
  tiles: view.tiles.map(({ member, tile }) => ({ member, tile })),
  overall: view.overall,
  warnings: view.warnings.map(({ sender, reason }) => ({ sender, reason })),
  warningsMore: view.warningsMore,
  overflow: view.overflow,
});
