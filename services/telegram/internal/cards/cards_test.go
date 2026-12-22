package cards

import (
	"bytes"
	"testing"
)

func TestEveryCardIsEmbedded(t *testing.T) {
	// Карточка есть у приветствия и у каждого вида приглашения, на обоих языках; это JPEG не больше 200 КиБ.
	for _, kind := range append([]string{Welcome}, Kinds...) {
		for language, suffix := range map[string]string{"ru": "-ru", "de": "-en"} {
			card, err := For(kind, language, false)
			if err != nil {
				t.Fatal(err)
			}
			if card.Name != kind+suffix || !bytes.HasPrefix(card.Data, []byte{0xff, 0xd8}) || len(card.Data) > 200<<10 {
				t.Errorf("%s: имя %s, %d байт", kind, card.Name, len(card.Data))
			}
		}
	}
	if _, err := For("casino", "ru", false); err == nil {
		t.Error("незнакомый вид не отвергнут")
	}
}
