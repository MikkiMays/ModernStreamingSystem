package dev.mikki.stream.access;

import dev.mikki.stream.config.StreamProperties;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.Arrays;
import java.util.Base64;
import java.util.HexFormat;
import javax.crypto.Cipher;
import javax.crypto.Mac;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;
import org.springframework.stereotype.Component;

@Component
public class Secrets {
  /** Вид печати: по нему запечатанное отличают от открытого текста прежних записей. */
  private static final String SEAL = "s1:";

  private static final int NONCE_BYTES = 12;
  private static final int TAG_BYTES = 16;

  private final byte[] key;
  private final SecureRandom random = new SecureRandom();

  public Secrets(StreamProperties properties) {
    key = properties.sessionSecret().getBytes(StandardCharsets.UTF_8);
  }

  public String derive(String scope) {
    return Base64.getUrlEncoder().withoutPadding().encodeToString(mac(scope));
  }

  private byte[] mac(String scope) {
    try {
      var mac = Mac.getInstance("HmacSHA256");
      mac.init(new SecretKeySpec(key, "HmacSHA256"));
      return mac.doFinal(scope.getBytes(StandardCharsets.UTF_8));
    } catch (Exception e) {
      throw new IllegalStateException(e);
    }
  }

  /**
   * Запечатать текст, который ядро кладёт в базу для себя самого: AES-256-GCM ключом, выведенным из
   * секрета сервера для назначения {@code scope}. {@code aad} — к чему печать привязана (строка
   * таблицы): переставленная в чужую строку она не откроется. Вид — {@code s1:} и base64url от
   * разового числа, шифртекста и метки; один и тот же текст каждый раз запечатан иначе.
   */
  public String seal(String scope, String aad, String plaintext) {
    var nonce = new byte[NONCE_BYTES];
    random.nextBytes(nonce);
    try {
      var sealed =
          cipher(Cipher.ENCRYPT_MODE, scope, aad, nonce)
              .doFinal(plaintext.getBytes(StandardCharsets.UTF_8));
      var whole = Arrays.copyOf(nonce, NONCE_BYTES + sealed.length);
      System.arraycopy(sealed, 0, whole, NONCE_BYTES, sealed.length);
      return SEAL + Base64.getUrlEncoder().withoutPadding().encodeToString(whole);
    } catch (GeneralSecurityException e) {
      throw new IllegalStateException(e);
    }
  }

  /** Запечатан ли текст {@link #seal} — или это открытая запись прежнего вида. */
  public static boolean sealed(String text) {
    return text.startsWith(SEAL);
  }

  /** Открыть запечатанное {@link #seal}: не печать, чужая или испорченная — отказ. */
  public String open(String scope, String aad, String sealed) {
    if (!sealed(sealed)) throw new IllegalStateException("Не запечатано");
    try {
      var whole = Base64.getUrlDecoder().decode(sealed.substring(SEAL.length()));
      if (whole.length < NONCE_BYTES + TAG_BYTES) throw new IllegalStateException("Печать коротка");
      var nonce = Arrays.copyOf(whole, NONCE_BYTES);
      return new String(
          cipher(Cipher.DECRYPT_MODE, scope, aad, nonce)
              .doFinal(whole, NONCE_BYTES, whole.length - NONCE_BYTES),
          StandardCharsets.UTF_8);
    } catch (GeneralSecurityException | IllegalArgumentException e) {
      throw new IllegalStateException("Печать не открывается", e);
    }
  }

  private Cipher cipher(int mode, String scope, String aad, byte[] nonce)
      throws GeneralSecurityException {
    var cipher = Cipher.getInstance("AES/GCM/NoPadding");
    cipher.init(
        mode,
        new SecretKeySpec(mac("seal:" + scope), "AES"),
        new GCMParameterSpec(TAG_BYTES * 8, nonce));
    cipher.updateAAD(aad.getBytes(StandardCharsets.UTF_8));
    return cipher;
  }

  /**
   * Отпечаток ключа адреса (IPv4, сеть /64 или актор службы): HMAC секретом сервера (П8).
   *
   * <p>Один на всё ядро: им комната помнит, откуда создана ({@code createdFrom}), им пишется адрес
   * в журнал аудита и им же блокирует владелец сервера. Поэтому «заблокировать создателя этой
   * встречи» и «заблокировать адрес из этой строки журнала» — одно и то же, а сам адрес не хранится
   * нигде. Обычный хэш с солью здесь не годится: адресов IPv4 всего 2³², и он перебирается за
   * минуты.
   */
  public String address(String key) {
    return key == null ? null : derive("origin:" + key);
  }

  public static String hash(String secret) {
    try {
      return HexFormat.of()
          .formatHex(
              MessageDigest.getInstance("SHA-256").digest(secret.getBytes(StandardCharsets.UTF_8)));
    } catch (Exception e) {
      throw new IllegalStateException(e);
    }
  }

  public static boolean equal(String a, String b) {
    return a != null
        && b != null
        && MessageDigest.isEqual(
            a.getBytes(StandardCharsets.UTF_8), b.getBytes(StandardCharsets.UTF_8));
  }
}
