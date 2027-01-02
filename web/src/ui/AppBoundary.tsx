import { Component, useEffect, useRef, type ReactNode } from 'react';
import { notifyDesktop } from '../core/desktop';
import { noteFailure } from '../core/failure';
import { applyTheme, readTheme } from '../core/theme';
import { t } from '../i18n';
import { Logo } from './brand/Logo';
import { Button } from './kit';
import { page } from './lazy-part';
import { dismissBoot } from './loader/boot';

/**
 * Последняя граница (Р-213): упавшая страница не остаётся пустой.
 *
 * Исключение в отрисовке или эффекте, которое никто не поймал, React считает концом всего дерева: `#root` пустел, и
 * человек видел голый фон — ни слов, ни кнопки. Здесь он видит, что случилось и что сделать. Экран, который упал, снят,
 * а с ним и встреча: камера и микрофон под надписью не работают. Перезагружает страницу человек: сама она ушла бы в
 * круг, если падает при загрузке.
 *
 * Части, которым есть что показать вместо себя, ловят своё раньше (`board/BoardBoundary.tsx`, `lazy-part.tsx`).
 */
export class AppBoundary extends Component<{ children: ReactNode }, { broken: boolean }> {
  state = { broken: false };

  static getDerivedStateFromError() {
    return { broken: true };
  }

  componentDidCatch(error: unknown) {
    // Один раз: пойманное границей React окну не отдаёт, и `watchFailures` его не слышит.
    noteFailure('app', 'bug', error);
  }

  render() {
    return this.state.broken ? <AppBroken /> : this.props.children;
  }
}

/**
 * Опирается на самое малое — что упало, неизвестно. Переводы — без хука: язык здесь уже не сменят, а русский встроен в
 * сборку и отвечает, когда другого нет. Облик — страницы отказа во входе (`encryption/EntryRefusal.tsx`).
 */
function AppBroken() {
  const reload = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    // Упасть можно и до первого кадра: тему страница берёт своим эффектом, и без неё экран вышел бы светлым; загрузка
    // ещё закрывает страницу, `#root` под ней — `inert`, а клиент Windows держит заставку (`loader/BootGate.tsx`).
    if (!document.documentElement.dataset.theme) applyTheme(readTheme());
    void dismissBoot();
    notifyDesktop('app.ready');
    reload.current?.focus({ preventScroll: true });
  }, []);
  return (
    <div className="prejoin-page">
      <header className="app-header">
        <Logo />
      </header>
      <main className="entry-refusal">
        <div className="entry-refusal__words" role="alert">
          <h1>{t(($) => $.app.broken.title)}</h1>
          <p>{t(($) => $.app.broken.text)}</p>
        </div>
        <Button ref={reload} variant="primary" size="lg" onClick={() => page.reload()}>
          {t(($) => $.app.broken.reload)}
        </Button>
      </main>
    </div>
  );
}
