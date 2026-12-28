package dev.mikki.stream.room;

import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.regex.Pattern;

/**
 * Место в переписке, с которого читают дальше в прошлое, — указатель {@code older} страницы и
 * {@code before} следующей (Р-202).
 *
 * <p>Место — время и номер сообщения, а не «пропустить столько-то» и не само сообщение: пока
 * человек листает, новые приходят, а старейшие уходят из кольца, и страница за вытесненным
 * сообщением всё равно начинается ровно за ним. Номер нужен там, где время одинаковое.
 *
 * <p>Клиенту указатель непрозрачен: он возвращает его, как получил. Подобранный ничего не открывает
 * — чужую встречу по нему не прочесть, право и встреча берутся из пропуска.
 */
record HistoryPosition(long at, String id) {
  private static final Pattern FORM = Pattern.compile("(\\d{1,18})\\.([0-9a-f-]{36})");

  static HistoryPosition of(RoomState.Message message) {
    return new HistoryPosition(message.createdAt(), message.id());
  }

  /** Указатель не по форме — {@link IllegalArgumentException}: ответ 400 и без его повторения. */
  static HistoryPosition parse(String cursor) {
    var text = new String(Base64.getUrlDecoder().decode(cursor), StandardCharsets.ISO_8859_1);
    var form = FORM.matcher(text);
    if (!form.matches()) throw new IllegalArgumentException("before");
    return new HistoryPosition(Long.parseLong(form.group(1)), form.group(2));
  }

  String cursor() {
    return Base64.getUrlEncoder()
        .withoutPadding()
        .encodeToString((at + "." + id).getBytes(StandardCharsets.ISO_8859_1));
  }
}
