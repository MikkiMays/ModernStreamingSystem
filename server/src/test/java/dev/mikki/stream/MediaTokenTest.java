package dev.mikki.stream;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.*;

import com.fasterxml.jackson.databind.JsonNode;
import dev.mikki.stream.config.StreamProperties;
import dev.mikki.stream.media.MediaGateway;
import dev.mikki.stream.nodes.MediaNode;
import dev.mikki.stream.nodes.MediaNodes;
import dev.mikki.stream.room.RoomRepository;
import dev.mikki.stream.room.RoomState;
import dev.mikki.stream.shared.Json;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import org.junit.jupiter.api.Test;

/** Права в токене SFU: у человека — разговор целиком, у бота музыки — одна дорожка звука. */
class MediaTokenTest {
  /** Заявка {@code video} токена, каким его получит участник. */
  static JsonNode grants(String service, boolean screen) {
    var config = mock(StreamProperties.class);
    when(config.livekitKey()).thenReturn("a-test-key");
    when(config.livekitSecret()).thenReturn("a-test-livekit-secret-of-32-chars+");
    var node = mock(MediaNode.class);
    when(node.rtcUrl()).thenReturn("wss://meet.example.com");
    var nodes = mock(MediaNodes.class);
    when(nodes.resolve(any())).thenReturn(node);
    var room = new RoomState();
    room.id = "комната";
    room.e2ee = 0;
    var member = new RoomState.Member();
    member.id = "участник";
    member.name = "Имя";
    member.service = service;
    member.screen = screen;
    var token =
        new MediaGateway(config, nodes, mock(RoomRepository.class)).token(room, member).token();
    var claims = Base64.getUrlDecoder().decode(token.split("\\.")[1]);
    return Json.tree(new String(claims, StandardCharsets.UTF_8)).path("video");
  }

  static List<String> sources(JsonNode grants) {
    var names = new ArrayList<String>();
    grants.path("canPublishSources").forEach(source -> names.add(source.asText()));
    return names;
  }

  @Test
  void musicBotOnlyPublishesSound() {
    var bot = grants("music", false);
    assertThat(bot.path("roomJoin").asBoolean()).isTrue();
    assertThat(bot.path("canPublish").asBoolean()).isTrue();
    assertThat(bot.path("canSubscribe").isBoolean()).isTrue();
    assertThat(bot.path("canSubscribe").asBoolean()).isFalse();
    assertThat(sources(bot)).containsExactly("microphone");
    assertThat(bot.path("canPublishData").isBoolean()).isTrue();
    assertThat(bot.path("canPublishData").asBoolean()).isFalse();
  }

  @Test
  void personHearsAndIsSeen() {
    var person = grants(null, false);
    assertThat(person.path("canSubscribe").asBoolean()).isTrue();
    assertThat(sources(person)).containsExactly("camera", "microphone");
    assertThat(person.path("canPublishData").asBoolean()).isFalse();
    assertThat(sources(grants(null, true)))
        .containsExactly("camera", "microphone", "screen_share", "screen_share_audio");
  }
}
