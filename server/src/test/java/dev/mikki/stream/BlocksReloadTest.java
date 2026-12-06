package dev.mikki.stream;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatCode;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.spy;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import dev.mikki.stream.access.Blocks;
import dev.mikki.stream.access.RateLimits;
import dev.mikki.stream.access.Secrets;
import dev.mikki.stream.activity.Audit;
import dev.mikki.stream.activity.InsightFacts;
import dev.mikki.stream.activity.Metrics;
import dev.mikki.stream.api.BlockGuard;
import dev.mikki.stream.api.ClientAddress;
import dev.mikki.stream.config.StreamProperties;
import jakarta.servlet.FilterChain;
import java.time.Clock;
import java.time.Duration;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.springframework.boot.test.system.CapturedOutput;
import org.springframework.boot.test.system.OutputCaptureExtension;
import org.springframework.dao.DataAccessResourceFailureException;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;

/**
 * Список блоков не перечитался — действует прежний (06.12.2026).
 *
 * <p>Список блоков перечитывается из базы раз в {@link Blocks#CACHE_MS}, и проверка стоит перед
 * каждым запросом API и перед подключением к SFU. Отказ базы при перечитывании выходил из проверки
 * необработанным исключением — 500 на каждое подключение к SFU, пока база не вернётся. Теперь
 * действует прежний список, следующая попытка — не раньше чем через {@link Blocks#RETRY_MS}, и
 * перечитывает один запрос за раз.
 */
@ExtendWith(OutputCaptureExtension.class)
class BlocksReloadTest {
  static final String BLOCKED = "198.51.100.7";
  static final String OPEN = "203.0.113.9";

  final AtomicLong now = new AtomicLong(1_800_000_000_000L);
  final AtomicBoolean failing = new AtomicBoolean();
  final AtomicInteger attempts = new AtomicInteger();

  /** Запрос, который перечитывание ждёт, прежде чем пойти в базу; {@code null} — не ждёт. */
  volatile CountDownLatch hold;

  volatile CountDownLatch entered;

  JdbcClient jdbc;
  Secrets secrets;
  Blocks blocks;

  @BeforeEach
  void setUp() {
    var source =
        new DriverManagerDataSource(
            "jdbc:h2:mem:blocks-" + UUID.randomUUID() + ";MODE=PostgreSQL;DB_CLOSE_DELAY=-1");
    var real = JdbcClient.create(source);
    real.sql(
            "CREATE TABLE blocks (id VARCHAR(36) PRIMARY KEY, kind VARCHAR(8) NOT NULL, subject"
                + " VARCHAR(64) NOT NULL, reason VARCHAR(200), created_at BIGINT NOT NULL,"
                + " expires_at BIGINT NOT NULL, created_by VARCHAR(8) NOT NULL, lifted_at BIGINT)")
        .update();
    jdbc = spy(real);
    doAnswer(
            call -> {
              if (((String) call.getArgument(0)).startsWith("SELECT kind")) {
                attempts.incrementAndGet();
                var gate = hold;
                if (gate != null) {
                  entered.countDown();
                  gate.await(5, TimeUnit.SECONDS);
                }
              }
              if (failing.get()) throw new DataAccessResourceFailureException("database down");
              return call.callRealMethod();
            })
        .when(jdbc)
        .sql(anyString());
    var config = mock(StreamProperties.class);
    when(config.sessionSecret()).thenReturn("a-session-secret-for-tests-only-0123456789");
    secrets = new Secrets(config);
    var clock = mock(Clock.class);
    when(clock.millis()).thenAnswer(_ -> now.get());
    blocks = new Blocks(jdbc, secrets, config, clock, mock(RateLimits.class));
    blocks.block(Blocks.IP, secrets.address(BLOCKED), Duration.ofDays(1), "test", "admin");
    assertThat(blocks.blockedUntil(BLOCKED, null)).isPresent();
    attempts.set(0);
  }

  /** Список устарел, а база отказывает. */
  void stale() {
    now.addAndGet(Blocks.CACHE_MS + 1);
    failing.set(true);
  }

  @Test
  void aFailedReloadKeepsThePreviousListInForce(CapturedOutput output) {
    stale();
    assertThatCode(() -> assertThat(blocks.blockedUntil(OPEN, null)).isEmpty())
        .doesNotThrowAnyException();
    assertThat(blocks.blockedUntil(BLOCKED, null)).isPresent();
    assertThat(attempts.get()).isEqualTo(1);
    assertThat(output).containsOnlyOnce("Block list could not be reloaded");
  }

  @Test
  void reloadsAreRetriedNoMoreOftenThanTheRetryDelay(CapturedOutput output) {
    stale();
    for (int i = 0; i < 10; i++) blocks.blockedUntil(OPEN, null);
    assertThat(attempts.get()).isEqualTo(1);
    now.addAndGet(Blocks.RETRY_MS - 1);
    blocks.blockedUntil(OPEN, null);
    assertThat(attempts.get()).isEqualTo(1);
    now.addAndGet(1);
    for (int i = 0; i < 10; i++) blocks.blockedUntil(OPEN, null);
    assertThat(attempts.get()).isEqualTo(2);
    // Одна строка журнала на весь отказ, а не на каждую попытку.
    assertThat(output).containsOnlyOnce("Block list could not be reloaded");
  }

  @Test
  void whenTheStoreWorksAgainTheListRefreshes() {
    stale();
    blocks.blockedUntil(OPEN, null);
    failing.set(false);
    jdbc.sql(
            "INSERT INTO blocks(id,kind,subject,reason,created_at,expires_at,created_by)"
                + " VALUES(?,?,?,?,?,?,?)")
        .params(
            UUID.randomUUID().toString(),
            Blocks.IP,
            secrets.address(OPEN),
            "test",
            now.get(),
            now.get() + 3_600_000,
            "admin")
        .update();
    assertThat(blocks.blockedUntil(OPEN, null)).isEmpty();
    now.addAndGet(Blocks.RETRY_MS);
    assertThat(blocks.blockedUntil(OPEN, null)).isPresent();
    assertThat(blocks.blockedUntil(BLOCKED, null)).isPresent();
  }

  /** Пока один запрос перечитывает список, остальные не ждут и не идут в базу. */
  @Test
  void oneRequestAtATimeReloads() throws Exception {
    now.addAndGet(Blocks.CACHE_MS + 1);
    hold = new CountDownLatch(1);
    entered = new CountDownLatch(1);
    var reader = new Thread(() -> blocks.blockedUntil(OPEN, null));
    reader.start();
    assertThat(entered.await(5, TimeUnit.SECONDS)).isTrue();
    assertThat(blocks.blockedUntil(BLOCKED, null)).isPresent();
    assertThat(blocks.blockedUntil(OPEN, null)).isEmpty();
    assertThat(attempts.get()).isEqualTo(1);
    hold.countDown();
    reader.join(5_000);
    assertThat(attempts.get()).isEqualTo(1);
  }

  /** У двери: отказ базы не становится ответом на подключение. */
  @Test
  void theGuardLetsAnOpenAddressThroughAndStillRefusesABlockedOne() throws Exception {
    stale();
    var address = mock(ClientAddress.class);
    var guard =
        new BlockGuard(
            blocks,
            address,
            mock(Metrics.class),
            mock(Audit.class),
            secrets,
            mock(InsightFacts.class));

    when(address.entrant(any())).thenReturn(OPEN);
    var chain = mock(FilterChain.class);
    var request = new MockHttpServletRequest("GET", "/internal/signaling-auth");
    var response = new MockHttpServletResponse();
    guard.doFilter(request, response, chain);
    verify(chain).doFilter(request, response);
    assertThat(response.getStatus()).isEqualTo(200);

    when(address.entrant(any())).thenReturn(BLOCKED);
    var refused = new MockHttpServletResponse();
    guard.doFilter(new MockHttpServletRequest("GET", "/internal/signaling-auth"), refused, chain);
    assertThat(refused.getStatus()).isEqualTo(403);
    assertThat(refused.getContentAsString()).contains("BLOCKED");
  }
}
