package dev.mikki.stream;

import java.util.concurrent.atomic.AtomicInteger;

/**
 * Адреса людей для тестов: каждый следующий — новый, по счёту, а не наугад.
 *
 * <p>Счётчики пределов живут в памяти контекста Spring, а один контекст делят и тесты класса, и
 * соседние классы. Случайный адрес рано или поздно повторялся — и тест, который тратит предел
 * «свежего» адреса, получал {@code 429} за чужие запросы.
 */
final class FreshAddress {
  /** Сеть 198.18.0.0/15 — для испытаний (RFC 2544); постоянных адресов из неё тесты не берут. */
  private static final int SIZE = 1 << 17;

  private static final AtomicInteger GIVEN = new AtomicInteger();

  private FreshAddress() {}

  /** Адрес, которого ещё не видел ни один тест. */
  static String next() {
    int n = GIVEN.getAndIncrement();
    if (n < 0 || n >= SIZE) throw new IllegalStateException("адреса для тестов кончились");
    return "198." + (18 + (n >> 16)) + "." + (n >> 8 & 255) + "." + (n & 255);
  }
}
