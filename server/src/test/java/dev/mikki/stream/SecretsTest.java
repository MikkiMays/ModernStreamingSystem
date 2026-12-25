package dev.mikki.stream;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.Mockito.*;

import dev.mikki.stream.access.Secrets;
import dev.mikki.stream.config.StreamProperties;
import java.util.Base64;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

/** Печать ключом сервера: открывается только с тем же назначением, привязкой и секретом. */
class SecretsTest {
  static final String TEXT = "{\"credential\":\"пропуск\"}";

  static Secrets secrets(String key) {
    var config = mock(StreamProperties.class);
    when(config.sessionSecret()).thenReturn(key);
    return new Secrets(config);
  }

  final Secrets secrets = secrets("a-test-session-secret-of-32-chars+");

  @Test
  void sealedTextOpensWithSameScopeAndAad() {
    var one = secrets.seal("receipt", "комната:1", TEXT);
    var two = secrets.seal("receipt", "комната:1", TEXT);
    assertThat(secrets.open("receipt", "комната:1", one)).isEqualTo(TEXT);
    assertThat(secrets.open("receipt", "комната:1", two)).isEqualTo(TEXT);
    assertThat(one).startsWith("s1:").doesNotContain("credential").isNotEqualTo(two);
    // Разовое число (12 байт), текст и метка (16 байт) — ничего сверх.
    assertThat(Base64.getUrlDecoder().decode(one.substring(3)))
        .hasSize(12 + TEXT.getBytes(java.nio.charset.StandardCharsets.UTF_8).length + 16);
  }

  @Test
  void sealedTextRejectsOtherAadScopeOrBit() {
    var sealed = secrets.seal("receipt", "комната:1", TEXT);
    refused(secrets, "receipt", "комната:2", sealed);
    refused(secrets, "invite", "комната:1", sealed);
    refused(secrets("another-session-secret-of-32-chars"), "receipt", "комната:1", sealed);
    for (int at : new int[] {3, sealed.length() / 2, sealed.length() - 2}) {
      var changed = new StringBuilder(sealed);
      changed.setCharAt(at, sealed.charAt(at) == 'A' ? 'B' : 'A');
      refused(secrets, "receipt", "комната:1", changed.toString());
    }
  }

  @ParameterizedTest
  @ValueSource(
      strings = {
        "",
        TEXT,
        "s1:",
        "s1:AAAA",
        "s1:не base64",
        "s2:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
      })
  void onlyASealIsOpened(String text) {
    refused(secrets, "receipt", "комната:1", text);
  }

  static void refused(Secrets secrets, String scope, String aad, String sealed) {
    assertThatThrownBy(() -> secrets.open(scope, aad, sealed))
        .isInstanceOf(IllegalStateException.class);
  }
}
