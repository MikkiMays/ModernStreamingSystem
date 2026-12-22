import { useQuery } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { CircleCheck, CircleX, ExternalLink, TriangleAlert } from 'lucide-react';
import { capacity as t } from '../../i18n/admin/capacity';
import { text } from '../../i18n/admin/ru';
import { fleet, type Live } from '../api';
import type { Console } from '../AdminApp';
import { NEW_TAB } from '../grafana';
import { Segmented } from '../kit';
import { Panel, Pill, plural, type Tone } from '../parts';
import { POLL } from '../polling';
import {
  CORES_SFU,
  KINDS,
  LATENCY,
  LATENCY_LIMIT,
  PORT,
  PORT_WORK,
  RESOURCES,
  RUNS,
  cost,
  estimate,
  most,
  type Camera,
  type Kind,
  type Plan,
} from '../capacity/model';
import './capacity.css';

const REPORT =
  'https://github.com/MikkiMays/ModernStreamingSystem/blob/main/docs/load/2026-12-20-load-report-ru.md';

const round = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 });
const tenth = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 });
const share = (value: number) => `${round.format(value * 100)} %`;

/**
 * «Ёмкость»: итоги нагрузочного теста московского сервера — что кончается первым, сколько встреч помещается, где
 * узко и какое железо нужно. Числа — из `capacity/model.ts` (сверены тестом с `docs/load/2026-12-20`), живая здесь
 * только строка «Сейчас».
 */
export function Capacity({ console }: { console: Console }) {
  return (
    <div className="admin-stack cap">
      <Verdict console={console} />
      <Resources />
      <Fit />
      <div className="cap-pair">
        <Panel title={t.layers.title} description={t.layers.hint}>
          <LayersChart />
        </Panel>
        <Panel title={t.latency.title} description={t.latency.hint}>
          <LimitBars
            label={t.latency.title}
            max={LATENCY_LIMIT * 1.1}
            limit={LATENCY_LIMIT}
            rows={LATENCY.map((row) => ({
              key: row.id,
              name: t.latency.rows[row.id]!,
              bars: [{ slot: 1, value: row.p95, label: round.format(row.p95) }],
            }))}
          />
        </Panel>
      </div>
      <Grades />
      <Hardware />
      <Panel title={t.steps.title}>
        <ol className="cap-steps">
          {t.steps.rows.map((row) => (
            <li key={row.name}>
              <strong>{row.name}</strong>
              <p>{row.text}</p>
            </li>
          ))}
        </ol>
      </Panel>
      <Runs />
      <Panel title={t.caveats.title}>
        <ul className="cap-caveats">
          {t.caveats.rows.map((row) => (
            <li key={row}>{row}</li>
          ))}
        </ul>
      </Panel>
    </div>
  );
}

function Verdict({ console }: { console: Console }) {
  const product = console.environment === 'product';
  const live = useQuery({
    queryKey: ['live'],
    queryFn: () => fleet.get<Live>('/live'),
    refetchInterval: POLL.live,
    enabled: product,
  });
  const machine = live.data?.machines.find((m) => m.id === console.machine?.id);
  const out = machine?.load.netOutMbps;
  const cpu = machine?.load.cpu;
  const people = machine?.core?.connected;
  const known = typeof out === 'number' && typeof cpu === 'number' && typeof people === 'number';
  return (
    <section className="cap-verdict">
      <h2>{t.verdict.title}</h2>
      <p>{t.verdict.lead}</p>
      <div className="cap-verdict__foot">
        {!product && <span>{t.verdict.dev}</span>}
        {product && known && (
          <span>
            <b>{t.verdict.now}:</b>{' '}
            {t.verdict.nowText(
              `${people} ${plural(people, text.overview.peopleForms)}`,
              tenth.format(out),
              share(out / PORT),
              share(cpu),
            )}
          </span>
        )}
        <a href={REPORT} {...NEW_TAB}>
          {t.verdict.report}
          <ExternalLink size={14} aria-hidden="true" />
        </a>
      </div>
    </section>
  );
}

/** Легенда: метка цветом ряда, слово — цветом текста. */
function Legend({ items }: { items: { slot: string; label: string }[] }) {
  return (
    <div className="cap-legend">
      {items.map((item) => (
        <span key={item.slot}>
          <i data-slot={item.slot} aria-hidden="true" />
          {item.label}
        </span>
      ))}
    </div>
  );
}

function Resources() {
  const r = t.resources;
  return (
    <Panel title={r.title} description={r.hint}>
      <Legend
        items={[
          { slot: 'peak', label: r.peak },
          { slot: 'full', label: r.full },
        ]}
      />
      <ul className="cap-resources">
        {RESOURCES.map(({ id, peak, full: [low, high] }) => {
          const range = low === high ? share(high) : `${round.format(low * 100)}–${share(high)}`;
          return (
            <li key={id}>
              <span className="cap-resources__name">
                {r.names[id]}
                <small>{r.notes[id]}</small>
              </span>
              <span className="cap-resources__track" aria-hidden="true">
                <i data-part="low" style={{ width: `${low * 100}%` }} />
                <i data-part="high" style={{ width: `${high * 100}%` }} />
                <i data-part="peak" style={{ width: `${peak * 100}%` }} />
              </span>
              <span className="cap-resources__value">
                <span className="sr-only">{r.peak}: </span>
                {share(peak)}
                <b>
                  <span className="sr-only">{r.full}: </span>
                  {range}
                </b>
              </span>
            </li>
          );
        })}
      </ul>
    </Panel>
  );
}

const RANGE: Record<Kind, { max: number; step: number }> = {
  call: { max: 400, step: 5 },
  six: { max: 40, step: 1 },
  twenty: { max: 6, step: 1 },
  thirty: { max: 4, step: 1 },
};

const VERDICT = {
  fits: { tone: 'ok', icon: <CircleCheck /> },
  tight: { tone: 'warn', icon: <TriangleAlert /> },
  over: { tone: 'bad', icon: <CircleX /> },
} as const;

function Fit() {
  const f = t.fit;
  const [camera, setCamera] = useState<Camera>('sd');
  const [plan, setPlan] = useState<Plan>({ call: 20, six: 5, twenty: 1, thirty: 0 });
  const result = estimate(plan, camera);
  const verdict = VERDICT[result.verdict];
  return (
    <Panel
      title={f.title}
      description={f.hint}
      actions={
        <Segmented<Camera>
          size="sm"
          aria-label={f.camera}
          value={camera}
          onValueChange={setCamera}
          options={(['sd', 'hd', 'layers'] as const).map((value) => ({ value, label: f.cameras[value] }))}
        />
      }
    >
      <div className="cap-fit">
        <div className="cap-fit__inputs">
          {KINDS.map((kind) => {
            const limit = most(kind, camera);
            return (
              <label key={kind} className="cap-slider">
                <span className="cap-slider__name">
                  {f.kinds[kind]}
                  <small>{limit ? f.most(round.format(limit)) : f.none}</small>
                </span>
                <input
                  type="range"
                  min={0}
                  max={RANGE[kind].max}
                  step={RANGE[kind].step}
                  value={plan[kind]}
                  aria-label={f.kinds[kind]}
                  onChange={(event) => setPlan({ ...plan, [kind]: Number(event.target.value) })}
                />
                <output>{plan[kind]}</output>
              </label>
            );
          })}
        </div>
        <div className="cap-fit__result" data-tone={result.people ? verdict.tone : undefined}>
          <p className="cap-fit__verdict" role="status">
            {result.people ? (
              <>
                {verdict.icon}
                <strong>{f.verdicts[result.verdict]}</strong>
                <span>{f.limits[result.limit]}</span>
              </>
            ) : (
              <span>{f.empty}</span>
            )}
          </p>
          <Gauge label={f.port} note={f.portOf} value={result.mbps} work={PORT_WORK} format={round} />
          <Gauge label={f.cpu} note={f.cpuOf} value={result.cores} work={CORES_SFU} format={tenth} />
          <p className="cap-fit__people">
            {f.people}: <b>{round.format(result.people)}</b>
          </p>
        </div>
      </div>
      {camera === 'layers' && <p className="admin-hint">{f.layers}</p>}
    </Panel>
  );
}

/** Шкала до полутора рабочих пределов; черта — рабочий предел. */
function Gauge({
  label,
  note,
  value,
  work,
  format,
}: {
  label: string;
  note: string;
  value: number;
  work: number;
  format: Intl.NumberFormat;
}) {
  return (
    <div className="cap-gauge" data-over={value > work || undefined}>
      <span className="cap-gauge__label">{label}</span>
      <b>{format.format(value)}</b>
      <span className="cap-track" aria-hidden="true">
        <i style={{ width: `${Math.min(100, (value / (work * 1.5)) * 100)}%` }} />
        <em style={{ left: `${100 / 1.5}%` }} />
      </span>
      <small>{note}</small>
    </div>
  );
}

type LimitRow = { key: string; name: string; bars: { slot: 1 | 2; value: number; label: string }[] };

/** Полосы одной величины с чертой предела; число — у каждой полосы, поэтому цвет не единственный носитель. */
function LimitBars({
  rows,
  max,
  limit,
  label,
}: {
  rows: LimitRow[];
  max: number;
  limit: number;
  label: string;
}) {
  return (
    <ul className="cap-bars" aria-label={label}>
      {rows.map((row) => (
        <li key={row.key}>
          <span>{row.name}</span>
          <div>
            {row.bars.map((bar) => (
              <span key={bar.slot} className="cap-bars__line">
                <span className="cap-track" aria-hidden="true">
                  <i data-slot={bar.slot} style={{ width: `${Math.min(100, (bar.value / max) * 100)}%` }} />
                  <em style={{ left: `${(limit / max) * 100}%` }} />
                </span>
                <b>{bar.label}</b>
              </span>
            ))}
          </div>
        </li>
      ))}
    </ul>
  );
}

function LayersChart() {
  const l = t.layers;
  const rows: [keyof typeof l.rows, Kind, number][] = [
    ['six', 'six', 1],
    ['twenty', 'twenty', 1],
    ['two', 'twenty', 2],
    ['thirty', 'thirty', 1],
  ];
  const bar = (slot: 1 | 2, kind: Kind, count: number, camera: Camera) => {
    const value = (cost(kind, camera).mbps * count) / PORT;
    return { slot, value, label: share(value) };
  };
  return (
    <>
      <Legend
        items={[
          { slot: '1', label: l.single },
          { slot: '2', label: l.layered },
        ]}
      />
      <LimitBars
        label={l.title}
        max={1.1}
        limit={PORT_WORK / PORT}
        rows={rows.map(([id, kind, count]) => ({
          key: id,
          name: l.rows[id],
          bars: [bar(1, kind, count, 'sd'), bar(2, kind, count, 'layers')],
        }))}
      />
      <p className="admin-hint">{l.foot}</p>
    </>
  );
}

const GRADE: Record<'great' | 'good' | 'improve' | 'narrow', Tone> = {
  great: 'ok',
  good: 'neutral',
  improve: 'warn',
  narrow: 'bad',
};

function Grades() {
  return (
    <Panel title={t.grades.title}>
      <ul className="cap-grades">
        {t.grades.rows.map((row) => (
          <li key={row.name}>
            <Pill tone={GRADE[row.level]}>{t.grades.levels[row.level]}</Pill>
            <strong>{row.name}</strong>
            <p>{row.text}</p>
          </li>
        ))}
      </ul>
    </Panel>
  );
}

function Table({
  label,
  head,
  children,
}: {
  label: string;
  head: { label: string; numeric?: boolean }[];
  children: ReactNode;
}) {
  return (
    <div className="admin-table-wrap" tabIndex={0} role="region" aria-label={label}>
      <table className="admin-table" data-stack>
        <thead>
          <tr>
            {head.map((cell) => (
              <th key={cell.label} scope="col" data-num={cell.numeric || undefined}>
                {cell.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

function Hardware() {
  const h = t.hardware;
  return (
    <Panel title={h.title} description={h.hint} flush>
      <Table label={h.title} head={Object.values(h.columns).map((label) => ({ label }))}>
        {h.rows.map((row) => (
          <tr key={row.need} data-current={row.current || undefined}>
            <td data-label={h.columns.need} data-wrap>
              <strong>{row.need}</strong>
            </td>
            <td data-label={h.columns.cpu}>{row.cpu}</td>
            <td data-label={h.columns.memory}>{row.memory}</td>
            <td data-label={h.columns.disk}>{row.disk}</td>
            <td data-label={h.columns.port}>{row.port}</td>
            <td data-label={h.columns.fits} data-wrap>
              {row.fits}
            </td>
          </tr>
        ))}
      </Table>
    </Panel>
  );
}

function Runs() {
  const r = t.runs;
  return (
    <Panel title={r.title} description={r.hint} flush>
      <Table
        label={r.title}
        head={Object.entries(r.columns).map(([key, label]) => ({
          label,
          numeric: key !== 'name' && key !== 'result',
        }))}
      >
        {RUNS.map((run) => (
          <tr key={run.id}>
            <td data-label={r.columns.name}>{r.names[run.id]}</td>
            <td data-label={r.columns.people} data-num>
              {run.people}
            </td>
            <td data-label={r.columns.mbps} data-num>
              {round.format(run.mbps)}
            </td>
            <td data-label={r.columns.sfu} data-num>
              {tenth.format(run.sfu)}
            </td>
            <td data-label={r.columns.host} data-num>
              {run.host} %
            </td>
            <td data-label={r.columns.loss} data-num>
              {tenth.format(run.loss)} %
            </td>
            <td data-label={r.columns.result}>
              <Pill tone={run.loss ? 'warn' : 'ok'}>{run.loss ? r.bench : r.clean}</Pill>
            </td>
          </tr>
        ))}
      </Table>
    </Panel>
  );
}
