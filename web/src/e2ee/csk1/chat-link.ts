import type { Bytes } from './bytes';
import { assertUnwipedKey, chatChainNext, chatKey, generationContext, wipe } from './derive';

/**
 * Звено цепочки чата автора: `CC[e]` и чья она (§4). Кроме него здесь нет ничего: ни `GS`, ни ключей медиа, и вывести их
 * отсюда нельзя. Поэтому историю чата можно хранить и отдавать отдельно от звука и картинки (§10.4).
 */
export interface ChatLink {
  readonly room: Bytes;
  /** `helloId` карточки автора. */
  readonly sender: Bytes;
  readonly e: number;
  /** `CC[e]`. */
  readonly cc: Bytes;
}

/**
 * Звено поколения `g ≥ e` того же отрезка. Что `g` — того же отрезка, знает вызывающий: за концом отрезка цепочка идёт
 * дальше, но ключей автора в ней нет. Ответ — своя память, прежнее звено остаётся вызывающему.
 */
export async function laterChatLink({ room, sender, e, cc }: ChatLink, g: number): Promise<ChatLink> {
  assertUnwipedKey(cc);
  if (g < e) throw new RangeError('csk1: the chat chain only goes forward');
  const own = { room: room.slice(), sender: sender.slice() };
  let link = cc.slice();
  try {
    for (let at = e + 1; at <= g; at++) {
      const next = await chatChainNext(link, await generationContext(own.room, own.sender, at));
      wipe(link);
      link = next;
    }
    return { ...own, e: g, cc: link };
  } catch (error) {
    wipe(link);
    throw error;
  }
}

/** `CK[e]` — ключ сообщений поколения этого звена. */
export async function chatLinkKey({ room, sender, e, cc }: ChatLink): Promise<Bytes> {
  assertUnwipedKey(cc);
  const own = cc.slice();
  try {
    return await chatKey(own, await generationContext(room, sender, e));
  } finally {
    wipe(own);
  }
}
