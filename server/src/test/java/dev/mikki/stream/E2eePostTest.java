package dev.mikki.stream;

import static org.assertj.core.api.Assertions.*;

import dev.mikki.stream.room.Contracts.Command;
import dev.mikki.stream.room.E2eePost;
import dev.mikki.stream.shared.Json;
import dev.mikki.stream.shared.Problem;
import java.util.*;
import java.util.function.Consumer;
import java.util.stream.IntStream;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.EnumSource;

/**
 * Виды сообщений шифрования и форма команды под каждый. Что внутри {@code data} и пакетов, ядро не
 * знает: сверяются поля и длина строки.
 */
class E2eePostTest {
  static final String ANNA = "0f8fad5b-d9cb-469f-a165-70867728950e";
  static final String BORIS = "7c9e6679-7425-40de-944b-e07fc1f90ae7";

  /** Команда {@code e2ee.post} по частям: названо только то, что в ней есть. */
  static final class Post {
    private final Map<String, Object> fields = new LinkedHashMap<>();

    Post(E2eePost kind) {
      fields.put("commandId", UUID.randomUUID().toString());
      fields.put("type", "e2ee.post");
      fields.put("option", kind.word);
      fields.put("data", "AAAA");
      switch (kind) {
        case NEED, ASK, HIST -> fields.put("to", List.of(ANNA));
        default -> {}
      }
    }

    Post with(String field, Object value) {
      fields.put(field, value);
      return this;
    }

    Post without(String field) {
      fields.remove(field);
      return this;
    }

    Command command() {
      return Json.read(Json.write(fields), Command.class);
    }
  }

  static void refused(E2eePost kind, Post post, String why) {
    assertThatThrownBy(() -> kind.check(post.command()))
        .as("%s: %s", kind.word, why)
        .isInstanceOfSatisfying(
            Problem.class,
            problem -> {
              assertThat(problem.status()).isEqualTo(400);
              assertThat(problem.code()).isEqualTo("INVALID_COMMAND");
            });
  }

  static List<String> rows(int count) {
    return IntStream.range(0, count).mapToObj(_ -> UUID.randomUUID().toString()).toList();
  }

  static Map<String, String> boxes(int count) {
    var boxes = new LinkedHashMap<String, String>();
    for (var row : rows(count)) boxes.put(row, "AAAA");
    return boxes;
  }

  /** Числа — из договора: предел в байтах {@code N} — это {@code ⌈4N/3⌉} знаков base64url. */
  @ParameterizedTest
  @CsvSource({
    "CARD,    card,    1024,  12",
    "PROFILE, profile, 256,   12",
    "KEY,     key,     2048,  120",
    "NEED,    need,    2048,  60",
    "ASK,     ask,     4096,  60",
    "HIST,    hist,    16384, 60",
    "BEAT,    beat,    128,   20",
  })
  void everyKindHasItsWordAndLimits(E2eePost kind, String word, int bytes, int perMinute) {
    assertThat(kind.word).isEqualTo(word);
    assertThat(kind.maxChars).isEqualTo((4 * bytes + 2) / 3);
    assertThat(kind.perMinute).isEqualTo(perMinute);
    assertThat(E2eePost.of(word)).isSameAs(kind);
  }

  @Test
  void anUnknownWordIsNoKind() {
    assertThat(E2eePost.of(null)).isNull();
    for (var word : new String[] {"", "zzz", "KEY", "key ", "card-key"})
      assertThat(E2eePost.of(word)).as("«%s»", word).isNull();
  }

  /** Хранятся только карточка и запись о картинке: остальное ядро пересылает и забывает. */
  @Test
  void onlyCardAndProfileAreStored() {
    assertThat(Arrays.stream(E2eePost.values()).filter(E2eePost::stored))
        .containsExactly(E2eePost.CARD, E2eePost.PROFILE);
  }

  @ParameterizedTest
  @EnumSource(E2eePost.class)
  void theOrdinaryFormPasses(E2eePost kind) {
    assertThatCode(() -> kind.check(new Post(kind).command())).doesNotThrowAnyException();
  }

  @ParameterizedTest
  @EnumSource(E2eePost.class)
  void dataIsRequiredAndBounded(E2eePost kind) {
    refused(kind, new Post(kind).without("data"), "без data");
    refused(kind, new Post(kind).with("data", ""), "пустая data");
    assertThatCode(
            () -> kind.check(new Post(kind).with("data", "A".repeat(kind.maxChars)).command()))
        .doesNotThrowAnyException();
    refused(
        kind, new Post(kind).with("data", "A".repeat(kind.maxChars + 1)), "data длиннее предела");
  }

  /** Пакеты — только у {@code key}; «только адресатам пакетов» без самих пакетов — нарушение. */
  @ParameterizedTest
  @EnumSource(E2eePost.class)
  void boxesBelongToKeyOnly(E2eePost kind) {
    var boxes = Map.of(ANNA, "AAAA", BORIS, "BBBB");
    refused(kind, new Post(kind).with("only", true), "only без boxes");
    if (kind == E2eePost.KEY) {
      for (Consumer<Post> form :
          List.<Consumer<Post>>of(
              post -> post.with("boxes", boxes),
              post -> post.with("boxes", boxes).with("only", true),
              post -> post.with("boxes", boxes).with("only", false),
              post -> post.with("boxes", boxes(64)))) {
        var post = new Post(kind);
        form.accept(post);
        assertThatCode(() -> kind.check(post.command())).doesNotThrowAnyException();
      }
      var empty = new HashMap<String, String>();
      empty.put(ANNA, null);
      refused(kind, new Post(kind).with("boxes", empty), "пакет без содержимого");
    } else {
      refused(kind, new Post(kind).with("boxes", boxes), "boxes");
      refused(kind, new Post(kind).with("boxes", boxes).with("only", true), "boxes и only");
    }
  }

  @ParameterizedTest
  @EnumSource(E2eePost.class)
  void recipientsAreNamedOnlyWhereTheyBelong(E2eePost kind) {
    switch (kind) {
      case NEED -> {
        refused(kind, new Post(kind).without("to"), "без to");
        refused(kind, new Post(kind).with("to", List.of()), "пустой to");
        assertThatCode(() -> kind.check(new Post(kind).with("to", rows(64)).command()))
            .doesNotThrowAnyException();
        refused(kind, new Post(kind).with("to", rows(65)), "адресатов больше 64");
        refused(kind, new Post(kind).with("to", Collections.singletonList(null)), "пустая строка");
      }
      case ASK, HIST -> {
        refused(kind, new Post(kind).without("to"), "без to");
        refused(kind, new Post(kind).with("to", List.of()), "пустой to");
        refused(kind, new Post(kind).with("to", List.of(ANNA, BORIS)), "два адресата");
        refused(kind, new Post(kind).with("to", Collections.singletonList(null)), "пустая строка");
      }
      default -> refused(kind, new Post(kind).with("to", List.of(ANNA)), "to");
    }
  }

  /** Чужие поля конверта команды у сообщения шифрования — нарушение, а не молчаливый пропуск. */
  @ParameterizedTest
  @EnumSource(E2eePost.class)
  void foreignFieldsAreRefused(E2eePost kind) {
    var foreign = new LinkedHashMap<String, Object>();
    foreign.put("envelope", "e1:AAAA");
    foreign.put("text", "открытый текст");
    foreign.put("targetId", BORIS);
    foreign.put("image", "AAAA");
    foreign.put("provider", "youtube");
    foreign.put("kind", "video");
    foreign.put("contentId", "abc");
    foreign.put("positionMs", 1);
    foreign.put("seat", 1);
    foreign.put("chips", 1);
    foreign.put("card", "As");
    foreign.put("under", "As");
    foreign.forEach((field, value) -> refused(kind, new Post(kind).with(field, value), field));
  }

  /** Команду могут напечатать журнал или отладка — содержимого в напечатанном нет. */
  @Test
  void aPrintedCommandHidesItsContents() {
    var command =
        new Post(E2eePost.KEY)
            .with("data", "SECRETDATA")
            .with("boxes", Map.of(ANNA, "SECRETBOX"))
            .with("envelope", "e1:SECRETENVELOPE")
            .with("text", "тайный текст")
            .with("image", "SECRETIMAGE")
            .command();
    assertThat(command.toString()).contains("e2ee.post", "key").doesNotContain("SECRET", "тайный");
  }

  /**
   * Команда без новых полей пишется в отпечаток расписки ровно так, как писало её ядро до них:
   * повтор команды, начатой до выкатки или отката, — та же команда, а не другая.
   */
  @Test
  void anOrdinaryCommandKeepsItsReceiptFingerprint() {
    var id = UUID.randomUUID();
    assertThat(Json.write(new Command(id, "message.send", "Привет", null, 0)))
        .isEqualTo(
            "{\"commandId\":\""
                + id
                + "\",\"type\":\"message.send\",\"text\":\"Привет\",\"targetId\":null,"
                + "\"generation\":0,\"provider\":null,\"kind\":null,\"contentId\":null,"
                + "\"positionMs\":null,\"option\":null,\"seat\":null,\"chips\":null,"
                + "\"card\":null,\"under\":null,\"image\":null}");
  }
}
