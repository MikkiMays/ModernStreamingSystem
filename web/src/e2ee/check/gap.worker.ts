import type { Transformer } from '../media/engine';

/**
 * Воркер пункта 20: забирает каждый кадр и не отдаёт ни одного. Шифра Cord здесь нет — меряют сам движок.
 *
 * Имя воркера — сколько миллисекунд он «загружается». Стоит он занятым циклом: разбуженный таймером воркер уже считался бы
 * запущенным, и событие о преобразовании пришло бы, когда слушать его ещё некому.
 */
const end = performance.now() + Number(self.name);
while (performance.now() < end);

/** Держим ссылкой: преобразование, которое никто не держит, движок вправе убрать. */
const kept: Transformer[] = [];
(self as unknown as { onrtctransform: (event: { transformer: Transformer }) => void }).onrtctransform = ({
  transformer,
}) => {
  kept.push(transformer);
  const reader = transformer.readable.getReader();
  const swallow = (): Promise<void> => reader.read().then(({ done }) => (done ? undefined : swallow()));
  void swallow().catch(() => {});
};
postMessage('up');
