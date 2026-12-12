package dev.mikki.stream.api;

import jakarta.servlet.http.HttpServletRequest;
import org.springframework.http.server.PathContainer;
import org.springframework.http.server.RequestPath;

/**
 * Путь запроса так, как его сопоставит Spring MVC ({@code PathPattern}): %-коды раскрыты, параметры
 * сегментов ({@code ;…}) сняты.
 *
 * <p>ЗАЧЕМ. Сырой {@code getRequestURI()} — не он. {@code /%61pi/v1/rooms/{id}}, {@code
 * /api/v1/%72ooms/{id}} и {@code /api/v1/rooms;x=1/{id}} ведут в ту же ручку, что {@code
 * /api/v1/rooms/{id}}, а шлюз (Caddy) сопоставляет {@code @api} по раскодированному пути и ядру
 * отдаёт сырой (живая проверка 12.12.2026: {@code /%61pi/v1/ping} — 200 ядра). Проверка по сырому
 * пути такой запрос не узнала бы: пароль сервера, блоки владельца, двери службы и предел тела файла
 * доски ({@link RequestGuard}, {@link BlockGuard}) решают по этому пути.
 *
 * <p>ЧЕГО НЕ ДЕЛАЕТ. Не склеивает {@code //} и не разрешает {@code .}/{@code ..}: Spring их тоже не
 * трогает, и такой путь ни в какую ручку не ведёт ({@code 404}); снаружи такие сегменты в любой
 * записи шлюз отвергает сам ({@code @dot_segments} в {@code infra/Caddyfile}). Путь, который не
 * разобрать (испорченный %-код), Spring ни с чем не сопоставит — тогда сырой. Закодированные пути
 * целиком не отвергаются: законные запросы несут %-коды (имена файлов, кириллица). {@code %2F}
 * раскрывается в {@code /} и после склейки от разделителя неотличим: {@code /api%2Fv1/ping} даёт
 * {@code /api/v1/ping}, хотя Spring сегмент {@code api/v1} с {@code api} не сопоставит, — охрана
 * видит такой путь «глубже» маршрута ({@code RoutedPathTest}).
 */
final class RoutedPath {
  private RoutedPath() {}

  static String of(HttpServletRequest request) {
    var uri = request.getRequestURI();
    try {
      var path = new StringBuilder(uri.length());
      for (var element :
          RequestPath.parse(uri, request.getContextPath()).pathWithinApplication().elements())
        path.append(
            element instanceof PathContainer.PathSegment segment
                ? segment.valueToMatch()
                : element.value());
      return path.toString();
    } catch (IllegalArgumentException e) {
      return uri;
    }
  }
}
