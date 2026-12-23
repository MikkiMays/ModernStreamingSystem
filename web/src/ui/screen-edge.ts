/**
 * Низ экрана в приложении с экрана «Домой» iPhone — `--edge-cut` и `--edge-reach` на `<html>`.
 *
 * iOS 26 (WebKit 301994) отдаёт такой странице высоту на строку состояния меньше экрана: на 430 × 932 —
 * 873. Жест «домой» при этом лежит уже под страницей, а `env(safe-area-inset-bottom)` остаётся 34 px, и поле
 * под жест складывалось с пустой полосой — под пультом встречи зияло 100 px (владелец, 22.12.2026). Отрезанное
 * вычитается из поля (`--edge-safe`, `styles/tokens.css`).
 *
 * Лежит ли полоса внутри окна страницы, спросить нельзя, а источники расходятся: у одних содержимое до
 * неё достаёт, у других обрезается. Поэтому страница по умолчанию её не занимает — иначе кнопка «Выйти» могла бы
 * оказаться за краем. Доказательство — касание ниже границы: дошло до страницы, значит, полоса её; тогда
 * встреча растягивается на неё, и это помнится на устройстве.
 */
const KEY = 'cord.edge-reached';
/** Больше строки состояния не бывает; больше — окно на iPad или разделённый экран, а не эта ошибка. */
const LARGEST = 80;
/** Касание на самой границе ничего не доказывает. */
const BEYOND = 8;

export function installScreenEdge(
  installed: boolean,
  target: Window = window,
  root: HTMLElement = document.documentElement,
): () => void {
  if (!installed) return () => {};
  let reached = false;
  try {
    reached = target.localStorage.getItem(KEY) === '1';
  } catch {
    /* Хранилище закрыто — узнаем заново. */
  }
  const cut = () => {
    const { width, height } = target.screen;
    // iOS не поворачивает `screen` вместе с экраном.
    const tall = target.innerWidth > target.innerHeight ? Math.min(width, height) : Math.max(width, height);
    const missing = tall - root.clientHeight;
    return missing > 0 && missing <= LARGEST ? missing : 0;
  };
  const update = () => {
    const missing = cut();
    root.style.setProperty('--edge-cut', `${reached ? 0 : missing}px`);
    root.style.setProperty('--edge-reach', `${reached ? missing : 0}px`);
  };
  const touched = (event: TouchEvent) => {
    const y = event.touches[0]?.clientY ?? 0;
    if (reached || !cut() || y < root.clientHeight + BEYOND) return;
    reached = true;
    try {
      target.localStorage.setItem(KEY, '1');
    } catch {
      /* До перезагрузки — и то хорошо. */
    }
    update();
  };
  update();
  target.addEventListener('resize', update);
  target.addEventListener('touchstart', touched, { passive: true });
  return () => {
    target.removeEventListener('resize', update);
    target.removeEventListener('touchstart', touched);
    root.style.removeProperty('--edge-cut');
    root.style.removeProperty('--edge-reach');
  };
}
