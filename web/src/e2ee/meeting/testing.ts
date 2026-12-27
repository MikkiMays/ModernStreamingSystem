import { ApiError } from '../../api/client';
import type { Command, Snapshot } from '../../api/types';
import type { Wire, WireSignal } from '../../core/e2ee-wire';
import { fromBase64Url, toBase64Url } from '../csk1';
import type { PostCommand, PostKind, TransportEvent } from '../csk1/shell';
import type { Core, CoreTransport } from '../csk1/shell/testing/core';

/**
 * Только для тестов: канал встречи над ядром из стенда оболочки. Говорит, как настоящий: JSON, base64url, `ApiError`.
 * В сборку не попадает.
 */

/** Номер строки участника. */
export const row = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
const text = (bytes: Uint8Array) => toBase64Url(new Uint8Array(bytes));
const bytes = (value: string) => fromBase64Url(value)!;

const seen = ({ seq, rows }: Extract<TransportEvent, { type: 'snapshot' }>) =>
  ({
    sequence: seq,
    participants: rows.map(({ member, inside }) => ({
      ...{ id: member, status: inside ? 'CONNECTED' : 'WAITING', service: null },
    })),
  }) as unknown as Snapshot;

export function wireTo(core: Core, socket: CoreTransport): Wire {
  const { clock } = core;
  const refusals = {
    rate: () => new ApiError(429, 'RATE_LIMITED', 'x'),
    rejected: () => new ApiError(409, 'E2EE_CARD_TAKEN', 'x'),
    lost: () => new TypeError('offline'),
  };
  return {
    async send(command) {
      const { option, data, boxes, only, to, commandId } = JSON.parse(JSON.stringify(command)) as Command;
      const result = await socket.post({
        ...{ kind: option as PostKind, data: bytes(data!) },
        ...(boxes && { boxes: new Map(Object.entries(boxes).map(([to, box]) => [to, bytes(box)])) }),
        ...(only !== undefined && { only }),
        ...(to && { to }),
      } satisfies PostCommand);
      if (result !== 'ok') throw refusals[result]();
      return { commandId, ok: true, sequence: 0, value: null };
    },
    async cards(members) {
      const cards = await socket.readCards(members);
      if (!cards) throw refusals.lost();
      return cards.map(({ member, card }) => ({ member, card: text(card) }));
    },
    // Запрос идёт мимо сокета: ядро читает встречу, когда он дошёл, и ответ возвращается своей дорогой.
    reread: () =>
      new Promise((resolve) =>
        clock.timer(clock.now + core.delay(), () => {
          const snapshot = seen(core.snapshot());
          clock.timer(clock.now + core.delay(), () => resolve(snapshot));
        }),
      ),
    subscribe(listener) {
      const signal = (event: TransportEvent): WireSignal => {
        switch (event.type) {
          case 'snapshot':
            return { type: 'snapshot', snapshot: seen(event) };
          case 'card':
            return { type: 'card', member: event.member, data: text(event.card) };
          case 'packet': {
            const { kind, from, data, box } = event;
            return { type: 'packet', packet: { kind, from, data: text(data), box: box && text(box) } };
          }
          default:
            return event;
        }
      };
      return socket.subscribe((event) => listener(signal(event)));
    },
  };
}
