/** Таймер, опоздавший на столько, опоздал вместе со страницей: о том, кого ждали, он ничего не говорит. */
const LATE_MS = 500;

/** Делать `step` раз в `ms`. Ждать его незачем: у каждого, кого он спрашивает, свой срок ответа. */
export function every(ms: number, step: () => void): () => void {
  let timer: ReturnType<typeof setTimeout>;
  const next = () => {
    timer = setTimeout(() => {
      next();
      step();
    }, ms);
  };
  next();
  return () => clearTimeout(timer);
}

/** Срок ответа. Опоздавший вместе со страницей таймер даёт ещё один. Возвращённое — ответ пришёл. */
export function deadline(ms: number, expired: () => void): () => void {
  let timer: ReturnType<typeof setTimeout>;
  const wait = (again: boolean) => {
    const due = performance.now() + ms;
    timer = setTimeout(() => {
      if (again && performance.now() - due > LATE_MS) wait(false);
      else expired();
    }, ms);
  };
  wait(true);
  return () => clearTimeout(timer);
}
