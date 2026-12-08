import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Button, Logo } from '../ui/kit';
import { BootGate } from '../ui/loader/BootGate';
import type { TelegramShell } from './sdk';

/**
 * Mini App Telegram (`tg.html`): кнопка меню «Cord» и «Открыть Cord» в личке бота открывают его на весь экран.
 *
 * Встреч бесед здесь пока нет: прежний вход E09 (`initData` → служба → приглашение во встречу беседы) снят
 * вместе со старым ботом, а новый придёт шагом 3 (`docs/superpowers/specs/2026-12-08-telegram-online-design.md`).
 * До тех пор — спокойный экран «скоро» и «Закрыть», без запросов к службе и серверу. Оболочка Telegram (тема,
 * отступы, полный экран, `ready()`) уже запущена в `main.tsx` до React.
 */
export function TelegramApp({ shell }: { shell: TelegramShell | null }) {
  return shell ? <Soon shell={shell} /> : <Outside />;
}

function Soon({ shell }: { shell: TelegramShell }) {
  const { t } = useTranslation();
  return (
    <Screen title={t(($) => $.telegram.soon.title)} body={t(($) => $.telegram.soon.body)}>
      <Button variant="primary" size="lg" onClick={() => shell.close()}>
        {t(($) => $.common.close)}
      </Button>
    </Screen>
  );
}

/** Страница открыта не из Telegram: объяснить, откуда она открывается, и дать дорогу в Cord. */
function Outside() {
  const { t } = useTranslation();
  return (
    <Screen title={t(($) => $.telegram.outside.title)} body={t(($) => $.telegram.outside.body)}>
      <a className="ui-button ui-button--primary ui-button--lg" href="/">
        {t(($) => $.telegram.outside.home)}
      </a>
    </Screen>
  );
}

function Screen({ title, body, children }: { title: string; body: string; children: ReactNode }) {
  return (
    <main className="tg-screen">
      <Logo className="tg-screen__logo" />
      <section className="tg-screen__card" aria-labelledby="tg-screen-title">
        <h1 id="tg-screen-title">{title}</h1>
        <p>{body}</p>
        <div className="tg-screen__actions">{children}</div>
      </section>
      <BootGate />
    </main>
  );
}
