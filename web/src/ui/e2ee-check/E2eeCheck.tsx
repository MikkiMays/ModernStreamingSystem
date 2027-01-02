import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, Check, Copy, Minus, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { CHECKED, classStanding, devEncryption, setDevEncryption } from '../../core/meeting-encryption';
import type { Item, ItemName, Outcome, Reason, Report } from '../../e2ee/check/judge';
import { runCheck } from '../../e2ee/check/run';
import { locale } from '../../i18n';
import { layerClassOf } from '../../media/layer-class';
import { Button, Switch } from '../kit';
import { Logo } from '../primitives';
import '../shell.css';
import './e2ee-check.css';

/** Пункты — в порядке прогона, а не по номерам отчёта: ход идёт сверху вниз. */
const ORDER: readonly ItemName[] = [
  'environment',
  'vectors',
  'closedFailure',
  'codecs',
  'naming',
  'bypass',
  'order',
  'parameterSets',
  'setsMemory',
  'delay',
  'packetization',
  'noKey',
  'reuse',
  'hold',
  'deadWorker',
  'restart',
  'sendKey',
  'guard',
  'afterEnd',
  'gap',
];
const ICONS = { pass: Check, fail: X, skip: Minus } satisfies Record<Outcome, unknown>;
/** Провалы, о которых сказано своими словами: человек поймёт их и без отчёта. */
const TOLD: readonly (Reason | undefined)[] = ['unnamed', 'open-before-start'];
type State = 'idle' | 'running' | 'done' | 'broken';

/**
 * Самопроверка шифрования (`/e2ee-check`) — как `/support` и `/download`, вне приложения: ни входа, ни сервера, ни камеры
 * с микрофоном. Её открывают на своих устройствах и присылают отчёт. Что и как проверяется — `e2ee/check/run.ts`.
 *
 * `?quick=1` — короткий прогон для сценария `e2e/e2ee-check.spec.ts`.
 */
export function E2eeCheck() {
  const { t } = useTranslation();
  const video = useRef<HTMLVideoElement>(null);
  const abort = useRef<AbortController | null>(null);
  const [state, setState] = useState<State>('idle');
  const [current, setCurrent] = useState<ItemName | null>(null);
  const [items, setItems] = useState<readonly Item[]>([]);
  const [report, setReport] = useState<Report | null>(null);
  const [copied, setCopied] = useState<'done' | 'failed' | null>(null);
  const [dev, setDev] = useState(devEncryption);
  const [name] = useState(() => layerClassOf());

  useEffect(() => () => abort.current?.abort(), []);

  const start = async () => {
    const controller = new AbortController();
    abort.current = controller;
    setState('running');
    setItems([]);
    setReport(null);
    setCopied(null);
    try {
      const result = await runCheck({
        quick: new URLSearchParams(location.search).get('quick') === '1',
        video: video.current!,
        signal: controller.signal,
        onStart: setCurrent,
        onItem: (item) => setItems((known) => [...known, item]),
      });
      setReport(result);
      setState('done');
    } catch {
      setState('broken');
    }
    setCurrent(null);
  };
  const text = report && JSON.stringify(report);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text!);
      setCopied('done');
    } catch {
      setCopied('failed');
    }
  };

  const running = state === 'running';
  // На странице — только шифрование видео; расшифровка и звук — в отчёте.
  const { meanMs = null, maxMs = null } = report?.cost.seal.video ?? {};
  const ms = new Intl.NumberFormat(locale(t), { maximumFractionDigits: 2 });
  // О том, что не проверено, «всё в порядке» не скажешь.
  const verdict =
    state === 'broken' ? 'broken' : report && (!report.ok ? 'issues' : report.whole ? 'ok' : 'partial');
  return (
    <div className="shell-page">
      <header className="shell-header">
        <a className="shell-header__home" href="/" aria-label={t(($) => $.e2eeCheck.home)}>
          <Logo />
        </a>
        <div className="shell-header__end">
          <a className="ui-button ui-button--quiet ui-button--sm" href="/">
            <ArrowLeft size={16} aria-hidden="true" /> {t(($) => $.e2eeCheck.back)}
          </a>
        </div>
      </header>
      <main className="shell-main e2ee-check">
        <header className="e2ee-check__hero">
          <h1>{t(($) => $.e2eeCheck.title)}</h1>
          <p>{t(($) => $.e2eeCheck.lead)}</p>
        </header>

        <section className="e2ee-check__stage" data-running={running || undefined}>
          <div className="e2ee-check__bars" aria-hidden="true">
            {ORDER.slice(0, 9).map((name) => (
              <span key={name} />
            ))}
          </div>
          <video ref={video} muted playsInline aria-label={t(($) => $.e2eeCheck.picture)} />
        </section>

        <div className="e2ee-check__actions">
          <Button
            variant={report ? 'secondary' : 'primary'}
            size="lg"
            loading={running}
            onClick={() => void start()}
          >
            {running
              ? t(($) => $.e2eeCheck.running)
              : state === 'idle'
                ? t(($) => $.e2eeCheck.run)
                : t(($) => $.e2eeCheck.again)}
          </Button>
          {report && (
            <Button
              variant="primary"
              size="lg"
              icon={copied === 'done' ? <Check /> : <Copy />}
              onClick={() => void copy()}
            >
              {copied === 'done' ? t(($) => $.e2eeCheck.copied) : t(($) => $.e2eeCheck.copy)}
            </Button>
          )}
          {!report && <p>{t(($) => $.e2eeCheck.duration)}</p>}
        </div>

        <div className="e2ee-check__verdict" role="status" data-verdict={verdict || undefined}>
          {verdict && (
            <>
              <h2>{t(($) => $.e2eeCheck.verdicts[verdict].title)}</h2>
              <p>{t(($) => $.e2eeCheck.verdicts[verdict].text)}</p>
              {report && report.loops.named > 0 && <p>{t(($) => $.e2eeCheck.loops, report.loops)}</p>}
              {meanMs !== null && maxMs !== null && (
                <p>{t(($) => $.e2eeCheck.cost, { mean: ms.format(meanMs), max: ms.format(maxMs) })}</p>
              )}
            </>
          )}
        </div>
        {copied === 'failed' && (
          <textarea
            className="e2ee-check__report"
            aria-label={t(($) => $.e2eeCheck.report)}
            readOnly
            rows={6}
            value={text ?? ''}
            onFocus={(event) => event.currentTarget.select()}
          />
        )}

        <ul className="e2ee-check__items">
          {ORDER.map((name) => {
            const item = items.find((one) => one.name === name);
            const active = running && !item && current === name;
            const Icon = item && ICONS[item.outcome];
            return (
              <li key={name} data-outcome={item?.outcome} aria-current={active ? 'step' : undefined}>
                <span className="e2ee-check__mark" aria-hidden="true">
                  {Icon ? <Icon size={16} /> : active && <span className="ui-spinner" />}
                </span>
                <span>{t(($) => $.e2eeCheck.items[name])}</span>
                {item && (
                  <span className="e2ee-check__outcome">
                    {item.reason && (item.outcome === 'skip' || TOLD.includes(item.reason))
                      ? t(($) => $.e2eeCheck.reasons[item.reason!])
                      : t(($) => $.e2eeCheck.outcomes[item.outcome])}
                  </span>
                )}
              </li>
            );
          })}
        </ul>

        <section className="e2ee-check__entry">
          <p>{t(($) => $.e2eeCheck.entry[classStanding(name)], { name, ...CHECKED })}</p>
          <Switch
            checked={dev}
            onCheckedChange={(on) => {
              setDevEncryption(on);
              setDev(on);
            }}
            label={t(($) => $.e2eeCheck.entry.dev)}
            description={t(($) => $.e2eeCheck.entry.devHint)}
          />
        </section>
      </main>
    </div>
  );
}
