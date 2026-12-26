package dev.mikki.stream.media;

import java.util.HashMap;
import java.util.Map;
import java.util.Set;

/**
 * Сколько запасной путь открытия показа ждёт отправителя.
 *
 * <p>ЗАЧЕМ. Показ виден зрителям после кадра целевого качества (T48), и фиксирует этот кадр
 * отправитель — командой {@code screen.started}. {@link MediaReconciler} же открывал показ сам, как
 * только видел дорожку экрана у SFU: это запасной путь для клиентов старее самой команды, но он
 * срабатывал через две секунды — раньше любого отправителя, и выдержка пропадала. Теперь запасной
 * путь ждёт окно разгона ({@code stream.media.quality.settle}) с момента, когда дорожку впервые
 * увидели; тот, кто шлёт команду сам, успевает первым.
 *
 * <p>Тем же отсчётом сверка терпит мгновенное нарушение в дорожках показа (Р-175, {@link
 * MediaReconciler#REMOVE_GRACE_MS}). Там срока мало: проходы бывают и реже окна, и второй же взгляд
 * закрывал бы его. Поэтому нарушение должны увидеть ещё и несколько проходов подряд; открытию
 * показа хватает одного.
 *
 * <p>Память — в самом реконсайлере, а не в {@code RoomState}: это не состояние встречи, а отсчёт
 * одного наблюдателя, и после перезапуска ядра он честно начинается заново.
 */
public final class ScreenGrace {
  /** С какого прохода это видят и сколько проходов подряд. */
  private record Seen(long since, int passes) {}

  private final Map<String, Seen> seen = new HashMap<>();
  private final long windowMs;
  private final int passes;

  public ScreenGrace(long windowMs) {
    this(windowMs, 1);
  }

  /**
   * @param passes сколько проходов подряд должны это увидеть — вместе с окном, а не вместо него
   */
  public ScreenGrace(long windowMs, int passes) {
    this.windowMs = windowMs;
    this.passes = passes;
  }

  /**
   * Проход это видит; пора ли действовать — открывать показ, удалять. Зовётся раз за проход.
   *
   * @param key комната, участник и сессия SFU: новая сессия — новая дорожка и новое окно
   * @param now часы ядра, миллисекунды
   */
  public boolean due(String key, long now) {
    var s = seen.merge(key, new Seen(now, 1), (was, one) -> new Seen(was.since, was.passes + 1));
    return s.passes >= passes && now - s.since >= windowMs;
  }

  /** Сколько мс подряд это видят; сам вопрос взглядом не считается. */
  public long lasted(String key, long now) {
    var s = seen.get(key);
    return s == null ? 0 : now - s.since;
  }

  /** Забыть всё, чего в этом проходе у SFU не видели: исчезнувшая дорожка окна не наследует. */
  public void keepOnly(Set<String> present) {
    seen.keySet().retainAll(present);
  }
}
