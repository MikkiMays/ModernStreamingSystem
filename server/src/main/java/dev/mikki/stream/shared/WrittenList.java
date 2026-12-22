package dev.mikki.stream.shared;

import com.fasterxml.jackson.core.io.SerializedString;
import java.util.AbstractList;
import java.util.List;
import java.util.RandomAccess;

/**
 * Неизменяемый список, который пишется в JSON один раз, сколько бы ответов его ни несли.
 *
 * <p>Люди и переписка — почти весь вес снимка, и у всех, кого во встречу пустили, они одинаковы:
 * снимок комнаты на сорок пять человек сорок пять раз переводил в JSON одно и то же. Остальное в
 * снимке у каждого своё и пишется каждому заново.
 *
 * <p>Для кода это обычный список: отобрать из него часть — получить другой, с собственной записью.
 * Мапперов два — {@link Json} (сокет, расписки) и маппер ответов HTTP, — поэтому и записи две; обе
 * отдают один и тот же JSON.
 */
@com.fasterxml.jackson.databind.annotation.JsonSerialize(using = WrittenList.ForJson.class)
@tools.jackson.databind.annotation.JsonSerialize(using = WrittenList.ForHttp.class)
public final class WrittenList<E> extends AbstractList<E> implements RandomAccess {
  private final List<E> items;
  private volatile Written written;

  /** Готовый JSON для каждого из мапперов: байты UTF-8 обе записи помнят сами. */
  private record Written(SerializedString json, tools.jackson.core.io.SerializedString http) {}

  public WrittenList(List<E> items) {
    this.items = List.copyOf(items);
  }

  @Override
  public E get(int index) {
    return items.get(index);
  }

  @Override
  public int size() {
    return items.size();
  }

  private Written written() {
    var ready = written;
    if (ready == null) {
      // Двое разом напишут дважды одно и то же — это дешевле замка.
      var json = Json.write(items);
      ready =
          new Written(new SerializedString(json), new tools.jackson.core.io.SerializedString(json));
      written = ready;
    }
    return ready;
  }

  static final class ForJson extends com.fasterxml.jackson.databind.JsonSerializer<WrittenList<?>> {
    @Override
    public void serialize(
        WrittenList<?> list,
        com.fasterxml.jackson.core.JsonGenerator out,
        com.fasterxml.jackson.databind.SerializerProvider context)
        throws java.io.IOException {
      out.writeRawValue(list.written().json());
    }
  }

  static final class ForHttp extends tools.jackson.databind.ValueSerializer<WrittenList<?>> {
    @Override
    public void serialize(
        WrittenList<?> list,
        tools.jackson.core.JsonGenerator out,
        tools.jackson.databind.SerializationContext context) {
      out.writeRawValue(list.written().http());
    }
  }
}
