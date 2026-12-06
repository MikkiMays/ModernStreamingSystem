import { lazy, type ComponentType, type LazyExoticComponent } from 'react';
import { RefreshCw } from 'lucide-react';
import { Button } from '../../ui/kit/Button';
import { text } from '../../i18n/admin/ru';

/**
 * Раздел пульта, который грузится по требованию. После выкатки имена модулей меняются, и вкладка, открытая до неё,
 * просит модуль по старому имени: тогда страница один раз перезагружается сама (не чаще раза в 30 с — круга не
 * будет), а если и это не помогло — на месте раздела строка с кнопкой «Обновить страницу». Своя копия
 * `ui/lazy-part`: та говорит словами приложения через `react-i18next`, который в пульте не поднимается.
 */
const RELOADED_AT = 'cord:admin:reloaded-for-build';
const GAP_MS = 30_000;

export const screenPage = { reload: () => location.reload() };

function reloadOnce(now = Date.now()): boolean {
  try {
    const last = Number(sessionStorage.getItem(RELOADED_AT) ?? 0);
    if (now - last < GAP_MS) return false;
    sessionStorage.setItem(RELOADED_AT, String(now));
  } catch {
    return false;
  }
  screenPage.reload();
  return true;
}

function StaleScreen() {
  return (
    <div className="admin-empty" role="status">
      <p>{text.app.stale}</p>
      <Button size="sm" icon={<RefreshCw size={16} />} onClick={() => screenPage.reload()}>
        {text.app.reload}
      </Button>
    </div>
  );
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- та же граница типов, что у React.lazy
export function lazyScreen<T extends ComponentType<any>>(
  load: () => Promise<{ default: T }>,
): LazyExoticComponent<T> {
  return lazy(async () => {
    try {
      return await load();
    } catch (error) {
      if (reloadOnce()) return new Promise<never>(() => {});
      console.warn('[cord] admin screen failed to load', error);
      return { default: StaleScreen as unknown as T };
    }
  });
}
