import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Адрес медиа SFU в `setup.sh` и `update.sh` (Р-182). Скрипты целиком в тесте не запустить: им нужны root, Docker и
// настоящая установка, — поэтому исполняется вырезанный из скрипта кусок, а команды вокруг него подставные.
const source = (name) => readFile(fileURLToPath(new URL(`../${name}`, import.meta.url)), 'utf8');

/** Кусок скрипта от строки `from` до строки `to` (без неё): пропала граница — провал, а не пустой кусок. */
function cut(text, from, to) {
  const start = text.indexOf(`\n${from}`);
  const end = text.indexOf(`\n${to}`, start + 1);
  assert.ok(start >= 0, `нет строки «${from}»`);
  assert.ok(end > start, `нет строки «${to}»`);
  return text.slice(start + 1, end + 1);
}

/** Запуск куска в bash: `bin` — подставные команды (имя → текст скрипта), они первые в PATH. */
async function bash(script, bin, files = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'cord-setup-'));
  try {
    await mkdir(join(directory, 'bin'));
    await mkdir(join(directory, 'scripts'));
    for (const [name, text] of Object.entries(bin)) await writeFile(join(directory, 'bin', name), text, { mode: 0o755 });
    for (const [name, text] of Object.entries(files)) await writeFile(join(directory, name), text);
    const run = spawnSync('/bin/bash', ['-c', script], {
      cwd: directory, encoding: 'utf8', env: { PATH: `${join(directory, 'bin')}:/usr/bin:/bin` },
    });
    return { status: run.status, output: run.stdout + run.stderr };
  } finally {
    await rm(directory, { recursive: true });
  }
}

// Снято `ip -4 addr show` и `ip -4 -o addr show` (iproute2 5.15), адреса заменены: сеть с широковещательным адресом,
// туннель «точка — точка» и мост, чей адрес содержит в себе другой.
const IP = `#!/bin/bash
[[ "$*" == *-4* && "$*" == *addr* ]] || exit 1
if [[ "$*" == *-o* ]]; then cat <<'OUT'
1: lo    inet 127.0.0.1/8 scope host lo\\       valid_lft forever preferred_lft forever
2: eth0    inet 192.0.2.10/24 brd 192.0.2.255 scope global eth0\\       valid_lft forever preferred_lft forever
3: tun0    inet 198.51.100.1 peer 198.51.100.2/32 scope global tun0\\       valid_lft forever preferred_lft forever
4: br-1    inet 10.121.1.5/16 brd 10.121.255.255 scope global br-1\\       valid_lft forever preferred_lft forever
OUT
else cat <<'OUT'
1: lo: <LOOPBACK,UP,LOWER_UP> mtu 65536 qdisc noqueue state UNKNOWN group default qlen 1000
    inet 127.0.0.1/8 scope host lo
       valid_lft forever preferred_lft forever
2: eth0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc mq state UP group default qlen 1000
    inet 192.0.2.10/24 brd 192.0.2.255 scope global eth0
       valid_lft forever preferred_lft forever
3: tun0: <POINTOPOINT,NOARP,UP,LOWER_UP> mtu 1420 qdisc noqueue state UNKNOWN group default qlen 1000
    inet 198.51.100.1 peer 198.51.100.2/32 scope global tun0
       valid_lft forever preferred_lft forever
4: br-1: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc noqueue state UP group default
    inet 10.121.1.5/16 brd 10.121.255.255 scope global br-1
       valid_lft forever preferred_lft forever
OUT
fi
`;

/** Шаг установки «адрес машины»: `given` — `--ip`, `detected` — ответ службы, которая называет внешний адрес. */
async function address({ given = '', detected = '' }) {
  const setup = await source('setup.sh');
  const script = ['set -euo pipefail', cut(setup, 'die() {', '# SFU media ports'), `PUBLIC_IP=${given}`,
    cut(setup, 'step "Determining the public address"', 'if [[ "$MODE" != ip ]]; then'), 'echo "GOES ON: $PUBLIC_IP"'];
  return bash(script.join('\n'), { ip: IP, curl: `#!/bin/bash\necho '${detected}'\n` });
}

test('setup.sh: адрес на самой машине — установка идёт дальше', async () => {
  for (const own of ['192.0.2.10', '198.51.100.1', '10.121.1.5']) {
    for (const how of [{ given: own }, { detected: own }]) {
      const run = await address(how);
      assert.equal(run.status, 0, run.output);
      assert.match(run.output, new RegExp(`GOES ON: ${own.replaceAll('.', '\\.')}\n`));
    }
  }
});

test('setup.sh: адреса на машине нет — остановка до записи чего-либо; похожий, широковещательный и чужой конец туннеля не в счёт', async () => {
  for (const foreign of ['203.0.113.7', '192.0.2.255', '198.51.100.2', '10.1.1.5', '10.121.1', '192.0.2.1', '2001:db8::7']) {
    const run = await address({ detected: foreign });
    assert.equal(run.status, 1, `${foreign}: ${run.output}`);
    assert.doesNotMatch(run.output, /GOES ON/, foreign);
  }
});

test('setup.sh: остановка не утверждает, что виноват NAT, и подсказывает --ip с адресами этой машины в любом режиме', async () => {
  const { output } = await address({ detected: '203.0.113.7' });
  assert.match(output, /203\.0\.113\.7 is not an address of this machine/);
  assert.match(output, /VPN.*proxy|proxy.*VPN/s);
  assert.doesNotMatch(output, /so this machine is behind NAT/);
  assert.match(output, /--ip <address>/);
  assert.match(output, /192\.0\.2\.10 198\.51\.100\.1 10\.121\.1\.5\n/, 'свои адреса, без петли');
});

/** Проверка сокетов в `update.sh` после перезапуска SFU: `node` — подставной, с готовым ответом. */
async function afterUpdate({ node, restart = 1, keep = 0 }) {
  const update = await source('update.sh');
  const script = ['set -Eeuo pipefail', cut(update, 'die() {', 'while [[ $# -gt 0 ]]; do'),
    `RESTART_MEDIA=${restart} KEEP_CALLS=${keep}`, "trap 'echo ABORTED' ERR",
    cut(update, '# Где SFU слушает медиа', '# Суточная уборка'), 'echo "GOES ON"'];
  return bash(script.join('\n'), { node: node ?? '#!/bin/bash\nexit 127\n' });
}
const says = (line, code) => `#!/bin/bash\n[[ "$*" == 'scripts/sfu-sockets.mjs --wait=30' ]] || exit 9\necho '${line}'\nexit ${code}\n`;

test('update.sh: после перезапуска SFU сокеты проверены; провал и неподнявшийся SFU — громко, но обновление не обрывают', async () => {
  const good = await afterUpdate({ node: says('PASS: SFU слушает', 0) });
  assert.match(good.output, /PASS: SFU слушает/);
  assert.doesNotMatch(good.output, /\x1b\[33m/, 'без предупреждения');
  for (const [line, code] of [['FAIL: на порту медиа 7882 слушают и другие адреса', 1], ['SKIP (no-sfu): SFU не работает', 2]]) {
    const run = await afterUpdate({ node: says(line, code) });
    assert.equal(run.status, 0, run.output);
    assert.ok(run.output.includes(`\x1b[33m${line}`), run.output);
    assert.match(run.output, /\x1b\[33m.*docs\/RELEASE\.md/, 'назван следующий шаг');
    assert.match(run.output, /GOES ON\n$/);
    assert.doesNotMatch(run.output, /ABORTED/);
  }
});

test('update.sh: проверить нечем (нет node, скрипта или ss) — сказано и ничего не сломано; SFU не трогали — не спрошено', async () => {
  for (const [node, words] of [[undefined, /не проверены/], [says('SKIP (no-ss): нет команды ss', 2), /SKIP \(no-ss\)/],
    ['#!/bin/bash\necho "SyntaxError: старый node" >&2\nexit 1\n', /не проверены/]]) {
    const run = await afterUpdate({ node });
    assert.equal(run.status, 0, run.output);
    assert.match(run.output, words);
    assert.match(run.output, /GOES ON\n$/);
    assert.doesNotMatch(run.output, /ABORTED|SyntaxError/);
  }
  for (const untouched of [{ restart: 0 }, { keep: 1 }])
    assert.equal((await afterUpdate({ node: says('FAIL: спрошено', 1), ...untouched })).output, 'GOES ON\n');
});
