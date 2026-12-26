package api

import (
	"context"
	"net/http"
	"regexp"
)

// capsHeader — что умеет клиент человека (`contracts/headers.md`): `e2ee1` — шифрует встречу сам. Ядро видит запрос
// службы, а не браузера, и без этого заголовка сочло бы, что клиент не умеет ничего.
const capsHeader = "X-Cord-Caps"

// capsForm — форма значения, та же, что у ядра (`access/ClientCaps`): от одного до восьми слов через один пробел.
var capsForm = regexp.MustCompile(`\A[a-z0-9]{1,16}(?: [a-z0-9]{1,16}){0,7}\z`)

// clientCaps — умения клиента из запроса человека, как он их прислал; заголовка нет, их два или он не по форме —
// пусто, и вход от этого не ломается.
func clientCaps(r *http.Request) string {
	if sent := r.Header.Values(capsHeader); len(sent) == 1 && capsForm.MatchString(sent[0]) {
		return sent[0]
	}
	return ""
}

// capsKey — ключ умений в контексте запроса.
type capsKey struct{}

// withCaps — контекст запроса r с умениями клиента: они нужны только у дверей ядра (toCoreAs), и вести их параметром
// через каждый вход незачем. Работа, что переживает запрос (context.WithoutCancel), их сохраняет.
func withCaps(r *http.Request) *http.Request {
	caps := clientCaps(r)
	if caps == "" {
		return r
	}
	return r.WithContext(context.WithValue(r.Context(), capsKey{}, caps))
}

// capsOf — умения клиента из контекста запроса; пусто — не названы.
func capsOf(ctx context.Context) string {
	caps, _ := ctx.Value(capsKey{}).(string)
	return caps
}
