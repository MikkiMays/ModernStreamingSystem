package dev.mikki.stream.events;

/** Рассылки встреч — тестам других пакетов: {@link RoomSocket#quiet} видит только свой. */
public final class Deliveries {
  private Deliveries() {}

  /** Дождаться, пока всё зафиксированное разослано и ушло в сеть: поздних проходов уже не будет. */
  public static void settled(RoomSocket socket) {
    RoomSocketStallTest.until(socket::quiet, 10_000, "рассылка кончилась");
  }
}
