import { randomBytes } from "node:crypto";
import { access, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

/**
 * Стенд разработки, НТ и ПСИ `callcord.ru` на машине пульта (Hetzner; слово владельца 20.12.2026: «callcord.ru будет
 * как ДЕВ стенд… разделить ПРОД и ДЕВ»).
 *
 *   node scripts/stand.mjs env [--product-env=/opt/cord-standby/ru/config/env]   .env установки → .env стенда
 *   node scripts/stand.mjs check [--product-env=…]                                 стенд ли это и чист ли он
 *   node scripts/stand.mjs product-env --from=<.env продукта> --out=<файл>         .env продукта для этой машины
 *
 * ЗАЧЕМ. До переезда ядра в Москву Hetzner был продуктом, и в `.env` его установки остались ключи продукта: ими
 * подписываются сессии устройств, токены SFU, ключ пульта, вход владельца. Стенд с этими ключами умел бы выпускать
 * токены продукта, а `docker compose up -d` на этой машине поднял бы второе ядро продукта. `env` заменяет все такие
 * ключи новыми (`STAND_SECRETS`), ставит стенду среду `dev`, свои тома (`compose.stand.yaml`), закрытую паролем дверь
 * (`infra/stand/door.sh`) и пределы для e2e; ключи машины — пульт, мониторинг ядра за туннелем, прокси, память — не
 * трогает. Адресные ключи (`APP_HOST`, `PUBLIC_URL`, `LIVEKIT_URL`…) выводит затем `configure.mjs --refresh` с именами
 * стенда. Значения в вывод не попадают — только имена ключей.
 *
 * `product-env` — обратный путь для аварийного подъёма (`infra/standby/promote.sh`): `.env` продукта из копии резерва с
 * ключами этой машины (адрес, пульт, память) и без всего, что относится к стенду или к мониторингу чужого ядра.
 */

export const PRODUCT_HOST = "cord.online";

/** Ключи, которыми продукт выпускает сессии, токены и входы: на стенде все новые. */
export const STAND_SECRETS = [
  "SESSION_SECRET",
  "INTERNAL_SECRET",
  "DATABASE_PASSWORD",
  "REDIS_PASSWORD",
  "LIVEKIT_API_KEY",
  "LIVEKIT_API_SECRET",
  "LIVEKIT_METRICS_PASSWORD",
  "ANALYTICS_PROBE_KEY",
  "FLEET_KEY",
  "ADMIN_PASSWORD",
];

/**
 * Настройки стенда. Дверь (`ACCESS_PASSWORD`) — отдельно: её значение случайное. Пределы — для e2e: сценарии создают
 * встречи с одного адреса машины, и прежние 10 в час на адрес кончались посреди прогона.
 */
const STAND_SETTINGS = {
  CORD_ENV: "dev",
  COMPOSE_FILE: "compose.yaml:compose.stand.yaml",
  ADMISSION_OPEN: "true",
  // Медиаузлов у стенда нет: его единственный узел — неявный, из `LIVEKIT_URL`.
  CSP_NODES: "",
  ABUSE_IP_ROOMS_CREATED: "200 per hour",
  ABUSE_IP_OPEN_ROOMS: "40",
  ABUSE_PROFILE_ROOMS_CREATED: "60 per hour",
};

/** Бот стенда выключен: обращения поддержки стенда владельцу не идут. */
const STAND_DROPPED = ["SUPPORT_TELEGRAM_CHAT_ID"];

/** Ключи машины, которые продукт при подъёме на ней берёт у неё, а не у копии. */
const MACHINE_KEYS = [
  "PUBLIC_IP",
  "ADMIN_HOST",
  "GRAFANA_PASSWORD",
  "PG_SHARED_BUFFERS",
  "PG_EFFECTIVE_CACHE_SIZE",
  "SFU_MEMORY",
  "SFU_GOMEMLIMIT",
  "CINEMA_PROXY_YOUTUBE",
];

/** Чего у продукта на машине пульта быть не должно: стенд и мониторинг ядра за туннелем. */
const NOT_FOR_PRODUCT = /^(MONITORING_\w+|HUB_MACHINE|FLEET_NODES_DIR|COMPOSE_FILE|CORD_ENV|PRODUCT_LIVEKIT_METRICS_PASSWORD)$/;

const hex = () => randomBytes(32).toString("hex");
/** Те же генераторы, что у `configure.mjs`: ключ LiveKit — `API` и 9 байт, ключ проб — base64url. */
const GENERATORS = {
  LIVEKIT_API_KEY: () => `API${randomBytes(9).toString("hex")}`,
  ANALYTICS_PROBE_KEY: () => randomBytes(32).toString("base64url"),
  ADMIN_PASSWORD: () => randomBytes(18).toString("base64url"),
  ACCESS_PASSWORD: () => randomBytes(18).toString("base64url"),
};
const generate = (key) => (GENERATORS[key] ?? hex)();

/** Ключи `.env` по порядку; строки без `КЛЮЧ=` (комментарии) не входят. */
export function parseEnv(text) {
  const out = new Map();
  for (const line of text.split("\n")) {
    const match = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line);
    if (match) out.set(match[1], match[2]);
  }
  return out;
}

/** Поставить ключ на месте (или в конец), остальные строки — байт в байт. */
function put(text, key, value) {
  const line = new RegExp(`^${key}=.*$`, "m");
  if (line.test(text)) return text.replace(line, `${key}=${value}`);
  return `${text.endsWith("\n") || text === "" ? text : text + "\n"}${key}=${value}\n`;
}

function drop(text, pattern) {
  return text
    .split("\n")
    .filter((line) => {
      const match = /^([A-Z_][A-Z0-9_]*)=/.exec(line);
      return !(match && pattern.test(match[1]));
    })
    .join("\n");
}

/** `.env` стенда из `.env` установки машины пульта. */
export function standEnv(text, { productEnv } = {}, rand = generate) {
  const env = parseEnv(text);
  if (env.get("APP_HOST") === PRODUCT_HOST)
    throw new Error(`Эта установка называется ${PRODUCT_HOST}: продукт стендом не делается.`);
  if (env.get("CORD_ENV") === "dev")
    throw new Error("Эта установка уже стенд: секреты стенда не вращаются (его база открыта прежним паролем).");
  const productMetrics =
    (productEnv && parseEnv(productEnv).get("LIVEKIT_METRICS_PASSWORD")) ||
    env.get("PRODUCT_LIVEKIT_METRICS_PASSWORD") ||
    env.get("LIVEKIT_METRICS_PASSWORD") ||
    "";
  let out = drop(text, new RegExp(`^(${STAND_DROPPED.join("|")})$`));
  for (const key of STAND_SECRETS) out = put(out, key, rand(key));
  // Метрики SFU продукта (ядро за туннелем) пульт читает паролем продукта: свой пароль стенда SFU продукта не примет.
  out = put(out, "PRODUCT_LIVEKIT_METRICS_PASSWORD", productMetrics);
  for (const [key, value] of Object.entries(STAND_SETTINGS)) out = put(out, key, value);
  return put(out, "ACCESS_PASSWORD", rand("ACCESS_PASSWORD"));
}

/** Проверки стенда: `{name, ok}` по одной на условие. Без копии продукта ключи не сверить — это тоже провал. */
export function checkStand(text, productText) {
  const env = parseEnv(text);
  const checks = [
    { name: "среда dev (CORD_ENV)", ok: env.get("CORD_ENV") === "dev" },
    { name: `имя стенда — не ${PRODUCT_HOST}`, ok: !!env.get("APP_HOST") && env.get("APP_HOST") !== PRODUCT_HOST },
    { name: "тома стенда (COMPOSE_FILE с compose.stand.yaml)", ok: (env.get("COMPOSE_FILE") ?? "").split(":").includes("compose.stand.yaml") },
  ];
  if (!productText) {
    checks.push({ name: "ключи сверены с копией продукта (--product-env)", ok: false });
    return checks;
  }
  const product = parseEnv(productText);
  for (const key of STAND_SECRETS)
    if (product.get(key)) checks.push({ name: `ключ ${key} — не продукта`, ok: !!env.get(key) && env.get(key) !== product.get(key) });
  return checks;
}

/** `.env` продукта для подъёма на машине стенда (`promote.sh --go`). */
export function productEnvForHub(productText, standText) {
  const product = parseEnv(productText);
  if (product.get("APP_HOST") !== PRODUCT_HOST)
    throw new Error(`Копия называется ${product.get("APP_HOST") ?? "(без имени)"}, а не ${PRODUCT_HOST}: это не .env продукта.`);
  const machine = parseEnv(standText);
  let out = drop(productText, NOT_FOR_PRODUCT);
  for (const key of MACHINE_KEYS) if (machine.has(key)) out = put(out, key, machine.get(key));
  // Пульт и мониторинг остаются на этой машине; `monitoring` включает и экспортёры продукта.
  return put(out, "COMPOSE_PROFILES", "admin,monitoring");
}

// ── Командная строка ───────────────────────────────────────────────────────────────────────────────────────────────
async function writeSecret(path, text) {
  const tmp = `${path}.new`;
  await writeFile(tmp, text, { mode: 0o600 });
  await rename(tmp, path);
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const flags = Object.fromEntries(rest.map((arg) => {
    const bare = arg.replace(/^--/, "");
    const at = bare.indexOf("=");
    return at < 0 ? [bare, "true"] : [bare.slice(0, at), bare.slice(at + 1)];
  }));
  const productEnv = flags["product-env"] ? await readFile(flags["product-env"], "utf8") : null;
  if (command === "env") {
    const before = await readFile(".env", "utf8");
    const after = standEnv(before, { productEnv: productEnv ?? undefined });
    await mkdir(".local/stand", { recursive: true, mode: 0o700 });
    await writeSecret(".local/stand/access-password", parseEnv(after).get("ACCESS_PASSWORD") + "\n");
    await writeSecret(".env", after);
    const was = parseEnv(before);
    const now = parseEnv(after);
    const changed = [...now.keys()].filter((k) => was.get(k) !== now.get(k));
    const removed = [...was.keys()].filter((k) => !now.has(k));
    console.log(`.env стенда записан (значения не печатаются). Изменены: ${changed.join(" ")}`);
    if (removed.length) console.log(`Убраны: ${removed.join(" ")}`);
    console.log(`Дальше — имена стенда: node scripts/configure.mjs --refresh --mode=strict --app=callcord.ru \\
  --rtc=rtc.callcord.ru --turn=turn.callcord.ru --ip=${now.get("PUBLIC_IP")} --admin=${now.get("ADMIN_HOST") || "<пульт>"}`);
    return;
  }
  if (command === "check") {
    const checks = checkStand(await readFile(".env", "utf8"), productEnv);
    const bot = await access(".local/telegram-online.env").then(() => true, () => false);
    checks.push({ name: "бот выключен (нет .local/telegram-online.env)", ok: !bot });
    for (const c of checks) console.log(`${c.ok ? "OK  " : "FAIL"} ${c.name}`);
    process.exitCode = checks.every((c) => c.ok) ? 0 : 1;
    return;
  }
  if (command === "product-env") {
    if (!flags.from || !flags.out) throw new Error("product-env --from=<.env продукта> --out=<файл>");
    await writeSecret(flags.out, productEnvForHub(await readFile(flags.from, "utf8"), await readFile(".env", "utf8")));
    console.log(`.env продукта для этой машины — ${flags.out} (0600).`);
    return;
  }
  console.error("Команда: env | check | product-env (см. шапку scripts/stand.mjs)");
  process.exitCode = 2;
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
