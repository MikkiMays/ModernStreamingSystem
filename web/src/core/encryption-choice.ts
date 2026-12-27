/**
 * Последний выбор человека: создавать ли встречи зашифрованными. Помнит его это устройство, а спрашивают о нём только
 * там, где сервер такие встречи предлагает.
 */
const KEY = 'cord:e2ee:create';

/** Как стоит переключатель, пока его не трогали: прошлый выбор, а не было его — предложение сервера. */
export function createChoice(offer: 'optin' | 'default'): boolean {
  let chosen: string | null = null;
  try {
    chosen = localStorage.getItem(KEY);
  } catch {
    /* Хранилище закрыто: выбора здесь не помнят. */
  }
  return chosen === '1' || (chosen !== '0' && offer === 'default');
}

export function rememberCreateChoice(on: boolean): void {
  try {
    localStorage.setItem(KEY, on ? '1' : '0');
  } catch {
    /* Хранилище закрыто или полно: выбор останется на этот показ. */
  }
}
