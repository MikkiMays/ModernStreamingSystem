import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from 'react';

/** Ближе к концу — человек читает новое. Столько же у открытого чата. */
const NEAR_END = 80;

interface Place {
  /** Самая дальняя прокрутка — на тот же миг, что и места строк. */
  max: number;
  /** Строки, которые были на экране, и место каждой в ленте. */
  rows: { row: Element; at: number }[];
}

const NOWHERE: Place = { max: -Infinity, rows: [] };

/**
 * Место в ленте чата. Внизу человек остаётся внизу — пришло новое, строка открылась и выросла, поле отъело высоту. Выше —
 * видит те же строки там же, сколько бы ни добавилось сверху или ни открылось между.
 *
 * Сам браузер этого не держит: у верхнего края (а «Показать раньше» нажимают там) прокрутку он не поправляет вовсе, а
 * Safari — никогда. Поэтому его правка выключена (`overflow-anchor`), и место возвращается здесь: сразу после
 * отрисовки, до кадра. Где человек был, решает прокрутка на этот миг, а не последнее событие о ней: оно опаздывает.
 */
export function useKeptPlace(box: RefObject<HTMLElement | null>, list: RefObject<HTMLElement | null>) {
  const place = useRef(NOWHERE);

  const note = useCallback(() => {
    const [view, rows] = [box.current, list.current];
    if (!view || !rows) return;
    const { top, bottom } = view.getBoundingClientRect();
    const { children } = rows;
    // Первая видимая — делением пополам: строк сотни, а прокрутка говорит о себе каждый кадр.
    let [from, to] = [0, children.length];
    while (from < to) {
      const middle = (from + to) >> 1;
      if (children[middle]!.getBoundingClientRect().bottom <= top) from = middle + 1;
      else to = middle;
    }
    const seen: Place['rows'] = [];
    for (let at = from; at < children.length; at++) {
      const row = children[at]!;
      const edge = row.getBoundingClientRect().top;
      if (edge >= bottom) break;
      seen.push({ row, at: edge - top + view.scrollTop });
    }
    place.current = { max: view.scrollHeight - view.clientHeight, rows: seen };
  }, [box, list]);

  const settle = useCallback(() => {
    const view = box.current;
    if (!view) return;
    const { max, rows } = place.current;
    if (max - view.scrollTop < NEAR_END) view.scrollTop = view.scrollHeight;
    else {
      // Сама строка могла уйти — слиться с соседней в одну: держится следующая.
      const kept = rows.find(({ row }) => row.isConnected);
      const now =
        kept && kept.row.getBoundingClientRect().top - view.getBoundingClientRect().top + view.scrollTop;
      if (kept && Math.abs(now! - kept.at) >= 1) view.scrollTop += now! - kept.at;
    }
    note();
  }, [box, note]);

  useLayoutEffect(settle);
  // Высота меняется и без новых строк: ширина панели, растущее поле, догрузившийся шрифт.
  useEffect(() => {
    if (typeof ResizeObserver === 'undefined' || !box.current || !list.current) return;
    const observer = new ResizeObserver(settle);
    observer.observe(box.current);
    observer.observe(list.current);
    return () => observer.disconnect();
  }, [box, list, settle]);

  const toEnd = useCallback(() => {
    place.current = NOWHERE;
    settle();
  }, [settle]);
  return { note, toEnd };
}
