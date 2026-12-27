import { ArrowLeft, ShieldAlert } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import type { ModeRefusal } from '../../core/meeting-mode';
import { refusalReason } from '../../core/wrong-meeting';
import { Logo } from '../brand/Logo';
import { Button } from '../kit';

/**
 * Сервер открыл не ту встречу — или назвал открытой ту, что здесь ждали шифрованной. Страница, а не окно: закрыть нечего,
 * и «всё равно войти» не предлагается. Фокус — на заголовке; больше им ничего не подписано, чтобы диктор не повторял его
 * вторым именем.
 */
export function EntryRefusal({ kind, onHome }: { kind: ModeRefusal; onHome: () => void }) {
  const { t } = useTranslation();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus({ preventScroll: true }), []);
  return (
    <div className="prejoin-page">
      <header className="app-header">
        <Logo />
      </header>
      <main className="entry-refusal">
        <div className="entry-refusal__words" role="alert">
          <ShieldAlert aria-hidden="true" />
          <h1 ref={heading} tabIndex={-1}>
            {t(($) => $.meeting.entry.downgrade.title)}
          </h1>
          <p>{refusalReason(kind)}</p>
        </div>
        <Button variant="primary" size="lg" icon={<ArrowLeft />} onClick={onHome}>
          {t(($) => $.prejoin.home)}
        </Button>
      </main>
    </div>
  );
}
