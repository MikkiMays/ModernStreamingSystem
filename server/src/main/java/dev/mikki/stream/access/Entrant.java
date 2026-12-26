package dev.mikki.stream.access;

import java.util.Set;

/**
 * Кто входит во встречу — то, что ядро знает о нём помимо тела запроса.
 *
 * <p>{@code profileHash} — профиль устройства, хэш секрета из {@code X-Cord-Profile} ({@link
 * Identity}). У старого клиента и у служб его нет, и тогда правило одной встречи на профиль (T52) к
 * ним не применяется: это удобство, а не защита (П13).
 *
 * <p>{@code leave} — встреча из {@code X-Cord-Leave}: человек увидел «Вы уже во встрече…» и ответил
 * «Выйти оттуда и войти сюда». Ядро закрывает прежнее участие и пускает в том же запросе — или не
 * делает ни того, ни другого.
 *
 * <p>{@code address} — ключ пределов антибота (E11): IPv4, сеть /64 или актор службы ({@code
 * ClientAddress}). У внутренних вызовов служб без актора и у тестов его нет — тогда пределы на
 * адрес к ним не применяются.
 *
 * <p>{@code caps} — что умеет клиент этого запроса ({@link ClientCaps}); не назвал ничего — пусто,
 * а не {@code null}. В шифрованную встречу входит только тот, кто умеет её шифровать (Р-176).
 */
public record Entrant(String profileHash, String leave, String address, Set<String> caps) {
  /** Вход без профиля и адреса: служба, тест. */
  public static final Entrant UNKNOWN = new Entrant(null, null, null);

  public Entrant {
    caps = caps == null ? Set.of() : Set.copyOf(caps);
  }

  public Entrant(String profileHash, String leave, String address) {
    this(profileHash, leave, address, Set.of());
  }

  public Entrant(String profileHash, String leave) {
    this(profileHash, leave, null);
  }

  /** Тот же входящий, пришедший с этого адреса. */
  public Entrant from(String address) {
    return new Entrant(profileHash, leave, address, caps);
  }

  /** Тот же входящий с этими умениями клиента. */
  public Entrant able(Set<String> caps) {
    return new Entrant(profileHash, leave, address, caps);
  }

  public boolean can(String cap) {
    return caps.contains(cap);
  }
}
