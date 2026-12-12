import { sendFailures } from '../api/client';
import { startFailureReports, watchFailures } from '../core/failure';
import { forgoDeviceProfile } from '../core/identity';
import { startInsight } from '../core/insight';

/**
 * Счёт ошибок (R180) и аналитика (R239) Mini App — без профиля устройства (шаг 3).
 *
 * Человек беседы входит личностью через службу Telegram, и профиль устройства ему ни к чему: он завёл бы
 * «устройство» с недавними, избранным и одной встречей на профиль — всем тем, чего у встречи беседы нет. Но
 * Mini App — тоже Cord: его сбои и путь входа владельцу нужны. Поэтому отчёты остаются, а профиль из них
 * уходит раньше первого запроса: ни заголовка `X-Cord-Profile`, ни поля `profile`, ни `cord:profile:v1`.
 * Платформа Telegram к этому времени уже в `dataset` — клиент назовётся `telegram`.
 */
export function startReports(): void {
  forgoDeviceProfile();
  watchFailures();
  startFailureReports(sendFailures);
  startInsight();
}
