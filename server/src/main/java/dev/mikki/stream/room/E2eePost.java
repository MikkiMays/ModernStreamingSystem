package dev.mikki.stream.room;

import dev.mikki.stream.shared.Problem;
import java.nio.ByteBuffer;
import java.util.Base64;
import java.util.Collection;
import java.util.Objects;
import java.util.UUID;

/**
 * Виды сообщений шифрования (команда {@code e2ee.post}, вид — в {@code option}) и их пределы: здесь
 * и больше нигде.
 *
 * <p>ЯДРО — ПОЧТАЛЬОН. Что внутри {@code data}, пакетов и конвертов, оно не знает и знать не
 * должно: сверяет форму команды и длину строки, а разбирают и проверяют содержимое устройства
 * участников.
 */
public enum E2eePost {
  /** Карточка участника: одна на строку, хранится до конца встречи. */
  CARD("card", 1366, 12),
  /** Запись о картинке участника: хранится рядом с его карточкой. */
  PROFILE("profile", 342, 12),
  /** Ключ отправителя: общее тело — всем во встрече, каждому адресату — его пакет. */
  KEY("key", 2731, 120),
  /** Просьба о ключе — названным строкам. */
  NEED("need", 2731, 60),
  /** Просьба о ключах прежнего содержимого — одной строке. */
  ASK("ask", 5462, 60),
  /** Ответ на неё — одной строке. */
  HIST("hist", 21846, 60),
  /** Отметка «я здесь» — всем во встрече; важна только последняя. */
  BEAT("beat", 171, 20);

  /** Больше адресатов у одного сообщения не бывает. */
  static final int MAX_TO = 64;

  /** Слово вида на проводе. */
  public final String word;

  /** Сколько знаков base64url помещается в {@code data}: {@code ⌈4N/3⌉} от предела в байтах. */
  public final int maxChars;

  /** Сколько таких сообщений участник шлёт за минуту ({@code RateLimits.command}). */
  public final int perMinute;

  E2eePost(String word, int maxChars, int perMinute) {
    this.word = word;
    this.maxChars = maxChars;
    this.perMinute = perMinute;
  }

  /** Вид по слову команды; незнакомое слово или его нет — {@code null}. */
  public static E2eePost of(String option) {
    for (var kind : values()) if (kind.word.equals(option)) return kind;
    return null;
  }

  /** Хранит ли ядро такое сообщение. Остальные оно пересылает и забывает. */
  public boolean stored() {
    return this == CARD || this == PROFILE;
  }

  /** Форма команды под этот вид; нарушение — {@code 400 INVALID_COMMAND}. */
  public void check(Contracts.Command command) {
    var data = command.data();
    boolean fits =
        data != null
            && !data.isEmpty()
            && data.length() <= maxChars
            && boxesFit(command)
            && recipientsFit(command.to())
            && nothingForeign(command);
    if (!fits) throw invalid();
  }

  /** Где в карточке номер строки её участника: 16 байт после начала в 21 байт. */
  private static final int CARD_ROW = 21;

  /**
   * Карточка ли это участника {@code memberId}: раскодировалась, и номер строки в ней — его.
   *
   * <p>Единственное, что ядро читает в теле сообщения. Место карточки принадлежит строке, и занять
   * его можно только карточкой на своё имя: чужую клиенты отвергли бы, а строка осталась бы без
   * ключей до конца встречи. Начало карточки, ключи и подпись сверяют клиенты. Текст исключения
   * декодера называет знаки присланного, поэтому дальше этого места он не идёт.
   */
  static boolean cardOf(String data, String memberId) {
    byte[] card;
    try {
      card = Base64.getUrlDecoder().decode(data);
    } catch (IllegalArgumentException e) {
      return false;
    }
    if (card.length < CARD_ROW + 2 * Long.BYTES) return false;
    var row = ByteBuffer.wrap(card, CARD_ROW, 2 * Long.BYTES);
    return new UUID(row.getLong(), row.getLong()).toString().equals(memberId);
  }

  /** Есть ли в команде поля шифрования — им место только в шифрованной встрече. */
  static boolean marked(Contracts.Command command) {
    return command.data() != null
        || command.boxes() != null
        || command.only() != null
        || command.to() != null
        || command.envelope() != null;
  }

  /** Отказ сообщению шифрования: одной фразой на все причины и без единого слова из него. */
  static Problem invalid() {
    return new Problem(400, "INVALID_COMMAND", "Это действие сейчас недоступно. Обновите страницу");
  }

  /** Пакеты несёт только ключ; «только адресатам пакетов» без самих пакетов не бывает. */
  private boolean boxesFit(Contracts.Command command) {
    var boxes = command.boxes();
    if (boxes == null) return command.only() == null;
    return this == KEY && noGaps(boxes.values());
  }

  private boolean recipientsFit(Collection<String> to) {
    return switch (this) {
      case NEED -> to != null && !to.isEmpty() && to.size() <= MAX_TO && noGaps(to);
      case ASK, HIST -> to != null && to.size() == 1 && noGaps(to);
      default -> to == null;
    };
  }

  private static boolean noGaps(Collection<String> values) {
    return values.stream().noneMatch(Objects::isNull);
  }

  /** У команды одна форма на все типы: поля чата, просмотра и игр здесь не к месту. */
  private static boolean nothingForeign(Contracts.Command command) {
    return command.envelope() == null
        && command.text() == null
        && command.targetId() == null
        && command.image() == null
        && command.provider() == null
        && command.kind() == null
        && command.contentId() == null
        && command.positionMs() == null
        && command.seat() == null
        && command.chips() == null
        && command.card() == null
        && command.under() == null;
  }
}
