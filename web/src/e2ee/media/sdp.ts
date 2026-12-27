/**
 * H.264 — только с нарезкой на пакеты (`packetization-mode=1`). Шифрованный кадр едет одной единицей NAL
 * (`cfe1-wire.md` §5.2), а в режиме 0 единица обязана поместиться в пакет: кодировщик работал бы, и у получателя не
 * собиралось бы ничего. Поэтому режим 0 убирается из чужого описания до того, как движок его увидит: не согласован —
 * не может быть и выбран. Других кодеков это правило не касается (`docs/codecs.md`).
 */

const FMTP_MODE = 'packetization-mode=';
/** Режим назван, и это режим 1. Не назван — нулевой. */
function sliced(fmtp: string): boolean {
  const modes = fmtp.split(';').flatMap((one) => (one.trim().startsWith(FMTP_MODE) ? [one.trim()] : []));
  return modes.length > 0 && modes.every((mode) => mode === `${FMTP_MODE}1`);
}
/** H.264 в режиме 0 — по словам статистики движка. */
export function singleNal(mimeType: unknown, fmtp: unknown): boolean {
  return (
    typeof mimeType === 'string' && mimeType.toLowerCase() === 'video/h264' && !sliced(String(fmtp ?? ''))
  );
}

/** Повторы и избыточность: сами по себе картины не несут. */
const auxiliary = (name: string | undefined) =>
  name === undefined || /^(rtx|red|ulpfec|flexfec.*)$/.test(name);

/** Описание без H.264 в режиме 0. Чего разобрать не удалось и что иначе осталось бы без кодека — как было, до байта. */
export function withoutSingleNal(sdp: string): string {
  return sdp
    .split(/^(?=m=)/m)
    .map((section) => filtered(section) ?? section)
    .join('');
}

/** Секция видео без него; `null` — не видео, непонятное или убирать нечего. */
function filtered(section: string): string | null {
  // Вместе с концами строк: чьи они были, такими и останутся.
  const [head, ...lines] = section.split(/(?<=\n)/) as [string, ...string[]];
  const media = /^(m=video \S+ \S+)((?: \d+)+)(\r?\n?)$/.exec(head);
  if (!media) return null;
  const payloads = media[2]!.trim().split(' ');
  if (new Set(payloads).size !== payloads.length) return null;

  const names = new Map<string, string>();
  const params = new Map<string, string>();
  for (const line of lines) {
    const [, attribute, rest] = /^a=(rtpmap|fmtp|rid):(.*)/.exec(line) ?? [];
    if (attribute === 'rid' && /[ ;]pt=/.test(rest!)) return null;
    if (!attribute || attribute === 'rid') continue;
    const [, payload, value] = /^(\d+) (.+)$/.exec(rest!) ?? [];
    if (!payload || !value) return null;
    if (attribute === 'fmtp') params.set(payload, [params.get(payload), value].filter(Boolean).join(';'));
    else if (names.has(payload)) return null;
    else names.set(payload, value.split('/')[0]!.toLowerCase());
  }

  const out = new Set(
    payloads.filter((payload) => names.get(payload) === 'h264' && !sliced(params.get(payload) ?? '')),
  );
  if (out.size === 0) return null;
  for (const payload of payloads)
    if (
      names.get(payload) === 'rtx' &&
      out.has(/(?:^|;)\s*apt=(\d+)/.exec(params.get(payload) ?? '')?.[1] ?? '')
    )
      out.add(payload);
  const left = payloads.filter((payload) => !out.has(payload));
  if (left.every((payload) => auxiliary(names.get(payload)))) return null;
  const about = (line: string) => /^a=(?:rtpmap|fmtp|rtcp-fb):(\d+) /.exec(line)?.[1] ?? '';
  return [`${media[1]} ${left.join(' ')}${media[3]}`, ...lines.filter((line) => !out.has(about(line)))].join(
    '',
  );
}
