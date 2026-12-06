package dev.mikki.stream;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.anyBoolean;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.doThrow;

import com.auth0.jwt.JWT;
import com.auth0.jwt.algorithms.Algorithm;
import dev.mikki.stream.config.StreamProperties;
import dev.mikki.stream.media.MediaGateway;
import dev.mikki.stream.room.RoomRepository;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.util.HashMap;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.core.env.Environment;
import org.springframework.dao.DataAccessResourceFailureException;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.bean.override.mockito.MockitoSpyBean;

/**
 * Ручка пропуска сигналинга по настоящему HTTP, со всеми фильтрами и разбором ошибок контейнера
 * (06.12.2026). MockMvc ответа контейнера на необработанное исключение не строит, поэтому то, что
 * видит шлюз, — статус и заголовок {@code X-Cord-Core}, — проверяется здесь: ошибка в самой
 * проверке — 500 без пометки, сбой базы — 503 с пометкой.
 */
@SpringBootTest(
    webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
    properties = {
      "spring.datasource.url=jdbc:h2:mem:signaling-errors;MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
      "stream.scheduling-enabled=false",
      "stream.files-root=./.local/test-uploads"
    })
@ActiveProfiles("local")
class SignalingErrorPathTest {
  @Autowired StreamProperties config;
  @Autowired Environment environment;
  @MockitoSpyBean RoomRepository repository;

  String token() {
    var video = new HashMap<String, Object>();
    video.put("roomJoin", true);
    video.put("room", UUID.randomUUID().toString());
    video.put("canPublishSources", MediaGateway.sources(false));
    return JWT.create()
        .withIssuer(config.livekitKey())
        .withSubject("p1")
        .withClaim("video", video)
        .sign(Algorithm.HMAC256(config.livekitSecret()));
  }

  HttpResponse<String> pass() throws Exception {
    var port = environment.getRequiredProperty("local.server.port");
    var request =
        HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + "/internal/signaling-auth"))
            .header("X-Internal-Secret", config.internalSecret())
            .header("X-Media-Token", token())
            .GET()
            .build();
    return HttpClient.newHttpClient().send(request, HttpResponse.BodyHandlers.ofString());
  }

  @Test
  void aBugInTheCheckIsAPlain500WithoutTheMarker() throws Exception {
    doThrow(new NullPointerException("bug")).when(repository).get(anyString(), anyBoolean());
    var response = pass();
    assertThat(response.statusCode()).isEqualTo(500);
    assertThat(response.headers().firstValue("X-Cord-Core")).isEmpty();
  }

  @Test
  void aDatabaseFailureIsA503WithTheMarker() throws Exception {
    doThrow(new DataAccessResourceFailureException("db down"))
        .when(repository)
        .get(anyString(), anyBoolean());
    var response = pass();
    assertThat(response.statusCode()).isEqualTo(503);
    assertThat(response.headers().firstValue("X-Cord-Core")).contains("unavailable");
    assertThat(response.body()).contains("MEDIA_UNAVAILABLE");
  }
}
