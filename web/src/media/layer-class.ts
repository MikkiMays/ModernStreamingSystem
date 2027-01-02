import { desktopShell } from '../core/desktop';
import type { LayerClass } from './capabilities';
import { currentPlatform, isFirefox, type Platform } from './platform';

/**
 * Класс клиента для флага слоёв камеры (`capabilities.quality.cameraLayers`, медиа-волна 2): Mini App, телефон
 * (и приложение для Android), клиент Windows (`windows`: флаг включает ему только VP9/AV1 по rid, H.264 слоями всегда —
 * Р-36), Safari и Firefox на ПК; всё прочее на ПК — Chromium (Chrome, Edge, Opera, Яндекс).
 *
 * Отдельно от проб кодеков: о классе спрашивает и проверка умения шифровать (Р-197), а она идёт на главной, где SDK медиа
 * ещё не грузят.
 */
export function layerClassOf(
  platform: Platform = currentPlatform(),
  userAgent: string = typeof navigator === 'undefined' ? '' : navigator.userAgent,
  shell: ReturnType<typeof desktopShell> = desktopShell(),
): LayerClass {
  if (platform.telegram) return 'telegram';
  if (platform.mobile || platform.app) return 'mobile';
  if (shell === 'electron') return 'windows';
  if (platform.desktopSafari) return 'safari';
  return isFirefox(userAgent) ? 'firefox' : 'chromium';
}
