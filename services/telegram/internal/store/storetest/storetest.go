// Package storetest — базы для тестов службы: на каждый тест своя пустая база на одноразовом сервере Postgres
// (`TELEGRAM_TEST_DATABASE_URL`, его поднимает `services/telegram/test-db.sh`), поэтому тесты не зависят ни друг от
// друга, ни от порядка. Без адреса тест пропускается; в CI (`CI` в окружении) — проваливается: там тесты базы
// обязаны идти, а не молча пропускаться.
package storetest

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"net/url"
	"os"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
)

// Server — адрес одноразового сервера (`postgres://…/postgres`).
func Server(t testing.TB) string {
	t.Helper()
	server := os.Getenv("TELEGRAM_TEST_DATABASE_URL")
	if server == "" {
		if os.Getenv("CI") != "" {
			t.Fatal("в CI тесты базы обязательны, а TELEGRAM_TEST_DATABASE_URL нет")
		}
		t.Skip("нет TELEGRAM_TEST_DATABASE_URL — тест базы пропущен (сервер поднимает services/telegram/test-db.sh)")
	}
	return server
}

// Database — адрес новой пустой базы; после теста она удаляется.
func Database(t testing.TB) string {
	t.Helper()
	address, create := Missing(t)
	create()
	return address
}

// Missing — адрес базы, которой ещё нет, и как её завести: так проверяется служба, что ждёт базу. После теста база
// удаляется, если её завели.
func Missing(t testing.TB) (string, func()) {
	t.Helper()
	server := Server(t)
	random := make([]byte, 8)
	if _, err := rand.Read(random); err != nil {
		t.Fatal(err)
	}
	name := "telegram_test_" + hex.EncodeToString(random)
	address, err := url.Parse(server)
	if err != nil {
		t.Fatalf("TELEGRAM_TEST_DATABASE_URL не разобран: %v", err)
	}
	address.Path = "/" + name

	created := false
	t.Cleanup(func() {
		if created {
			// WITH (FORCE) — и соединения, которые тест не закрыл, не держат базу.
			admin(t, server, "DROP DATABASE IF EXISTS "+name+" WITH (FORCE)")
		}
	})
	return address.String(), func() {
		t.Helper()
		admin(t, server, "CREATE DATABASE "+name)
		created = true
	}
}

// admin выполняет команду на сервере от имени его владельца.
func admin(t testing.TB, server, sql string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	conn, err := pgx.Connect(ctx, server)
	if err != nil {
		t.Fatalf("сервер для тестов не отвечает: %v", err)
	}
	defer conn.Close(ctx)
	if _, err := conn.Exec(ctx, sql); err != nil {
		t.Fatalf("%s: %v", sql, err)
	}
}
