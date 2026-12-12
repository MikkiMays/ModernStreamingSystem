package dev.mikki.stream.api;

import static org.assertj.core.api.Assertions.assertThat;

import org.junit.jupiter.api.Test;
import org.springframework.mock.web.MockHttpServletRequest;

/**
 * Путь, который маршрутизирует Spring (шаг 3.1, задача 3a; итоговая проверка ветки): по нему охрана
 * ядра решает пароль сервера, блоки и двери службы. Поведение через MockMvc закреплено в {@code
 * ServerAccessTest} и {@code TelegramRoomsTest}; здесь — сама функция на краях.
 */
class RoutedPathTest {
  static String routed(String uri) {
    return RoutedPath.of(new MockHttpServletRequest("GET", uri));
  }

  @Test
  void plainPathStaysAsIs() {
    assertThat(routed("/api/v1/rooms/0f8fad5b-d9cb-469f-a165-70867728950e"))
        .isEqualTo("/api/v1/rooms/0f8fad5b-d9cb-469f-a165-70867728950e");
  }

  @Test
  void percentCodesAreDecodedOnce() {
    assertThat(routed("/%61pi/v1/%72ooms/x")).isEqualTo("/api/v1/rooms/x");
    assertThat(routed("/internal/%74elegram/rooms")).isEqualTo("/internal/telegram/rooms");
    // Кириллица в имени файла — законный %-код.
    assertThat(routed("/api/v1/files/%D0%BE%D1%82%D1%87%D1%91%D1%82.pdf"))
        .isEqualTo("/api/v1/files/отчёт.pdf");
    // Один раз: `%252e` — это `%2e` буквами, а не точка.
    assertThat(routed("/api/v1/%252e%252e/x")).isEqualTo("/api/v1/%2e%2e/x");
  }

  @Test
  void segmentParametersAreRemoved() {
    assertThat(routed("/api/v1/rooms;x=1/ping")).isEqualTo("/api/v1/rooms/ping");
    assertThat(routed("/api;a=b/v1;jsessionid=1;c=d/ping")).isEqualTo("/api/v1/ping");
    assertThat(routed("/internal;x/telegram/rooms")).isEqualTo("/internal/telegram/rooms");
  }

  @Test
  void brokenPercentCodeLeavesRawPath() {
    // Испорченный %-код Spring ни с чем не сопоставит — охрана смотрит сырой путь.
    assertThat(routed("/api/v1/rooms/%zz")).isEqualTo("/api/v1/rooms/%zz");
    assertThat(routed("/api/v1/rooms;x=1/%G1")).isEqualTo("/api/v1/rooms;x=1/%G1");
    assertThat(routed("/api/v1/%")).isEqualTo("/api/v1/%");
  }

  @Test
  void encodedSlashIsIndistinguishableFromSeparator() {
    // Как записано в Javadoc: `%2F` раскрывается в `/`, после склейки — как разделитель.
    assertThat(routed("/api%2Fv1%2Fping")).isEqualTo("/api/v1/ping");
    assertThat(routed("/internal%2ftelegram/rooms")).isEqualTo("/internal/telegram/rooms");
  }

  @Test
  void dotSegmentsAndDoubleSlashesAreNotResolved() {
    // Spring их тоже не трогает: такой путь ни в какую ручку не ведёт.
    assertThat(routed("/api/v1/../../internal/telegram/rooms"))
        .isEqualTo("/api/v1/../../internal/telegram/rooms");
    assertThat(routed("/api/v1/%2e%2e/x")).isEqualTo("/api/v1/../x");
    assertThat(routed("/api//v1/ping")).isEqualTo("/api//v1/ping");
  }
}
