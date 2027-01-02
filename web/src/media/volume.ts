/**
 * Громкость, выставленная сразу, а не через 100 мс (T49).
 *
 * LiveKit (`RemoteAudioTrack`, livekit-client 2.22–2.26) меняет громкость не мгновенно, а плавно:
 * `gain.setTargetAtTime(volume, 0, 0.1)` — экспонента с постоянной 100 мс. Для ползунка это хорошо,
 * а для только что подключённой дорожки — нет: узел усиления рождается на 1, и музыка, которую
 * слушатель убавил до нуля, первые 100–300 мс звучит в полную силу. До 2.26 нулевую громкость SDK
 * при подключении пропускал вовсе (`if (this.elementVolume)` ложно для 0); с 2.26 ставит, но так же
 * плавно (`!== undefined`, та же экспонента).
 *
 * Здесь громкость запоминается обычным `setVolume` (чтобы SDK знал её для новых элементов), а
 * усиление переставляется на месте — до того как аудиопоток отрисует первый отсчёт.
 */
export function applyVolumeNow(
  track: { setVolume(volume: number): void; gainNode?: GainNode },
  volume: number,
) {
  setTrackVolume(track, volume);
  const gain = track.gainNode?.gain;
  if (!gain) return;
  gain.cancelScheduledValues(0);
  gain.value = volume;
}

/** Дорожки, которые WebAudio не взял: их играет сам элемент ({@link playOnElement}). */
const onElement = new WeakSet<object>();

/**
 * Громкость дорожки — и той, что идёт через узел усиления, и той, что играет сам элемент. У элемента громче
 * единицы не бывает: `volume = 1.7` — исключение, а не «погромче».
 */
export function setTrackVolume(track: { setVolume(volume: number): void }, volume: number) {
  track.setVolume(onElement.has(track) ? Math.min(1, volume) : volume);
}

/**
 * Звук, который WebAudio не взял, играет сам элемент (Р-213).
 *
 * `RemoteAudioTrack.attach` (livekit-client 2.26) отдаёт элементу поток, глушит его — играть будет WebAudio — и
 * только потом зовёт `createMediaStreamSource`. Бросил он (Firefox до 148 и контекст на чужой частоте) — и элемент
 * остаётся при потоке, но немым. `setAudioContext(undefined)` — обратный ход самого SDK: снимает граф, сколько его
 * успело собраться, и возвращает элементу голос. Громкость он берёт последнюю названную, а та бывает и выше единицы,
 * — поэтому сперва называем свою.
 *
 * Контекста у дорожки больше нет, и комната его не вернёт: его получают только новые. Поэтому второй раз та же дорожка не
 * упадёт, и сосчитан сбой один раз.
 */
export function playOnElement(
  track: { setVolume(volume: number): void; setAudioContext(context: undefined): void },
  volume: number,
) {
  onElement.add(track);
  setTrackVolume(track, volume);
  track.setAudioContext(undefined);
}
