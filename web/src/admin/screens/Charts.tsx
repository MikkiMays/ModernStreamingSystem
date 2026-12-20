import { useQuery } from '@tanstack/react-query';
import { useEffect, useState, type ReactNode } from 'react';
import { ExternalLink } from 'lucide-react';
import { text } from '../../i18n/admin/ru';
import { fleet, type Environment } from '../api';
import type { Console } from '../AdminApp';
import { DASHBOARDS, dashboardUrl, NEW_TAB } from '../grafana';
import { Segmented } from '../kit';
import { CodeName, ErrorLine, Panel, Skeleton, plural } from '../parts';
import {
  BarList,
  Block,
  CohortGrid,
  DataTable,
  Kpi,
  Kpis,
  TimeSeries,
  fmt,
  type BarRow,
  type Format,
  type Series,
} from '../analytics/charts';
import { word } from '../analytics/sections';
import type {
  Acquisition,
  Audience,
  Engagement,
  Errors,
  IntegrationRow,
  Integrations,
  Media,
  Quality,
  Report,
  Retention,
} from '../analytics/types';
import { isoDay } from './Analytics';

const t = text.charts;

type Group =
  'meetings' | 'integrations' | 'audience' | 'acquisition' | 'retention' | 'quality' | 'joins' | 'errors';
const GROUPS: Group[] = [
  'meetings',
  'integrations',
  'quality',
  'joins',
  'errors',
  'audience',
  'acquisition',
  'retention',
];

const SPANS = [7, 28, 90] as const;
type Span = (typeof SPANS)[number];

function readSpan(): Span {
  const value = Number(new URLSearchParams(location.search).get('days'));
  return (SPANS as readonly number[]).includes(value) ? (value as Span) : 28;
}

function shift(days: number): string {
  const date = new Date();
  date.setDate(date.getDate() + days);
  return isoDay(date);
}

/** Ряд пуст, если в нём нет ни одного ненулевого значения: плоская линия по нулю — не график, а «нет данных». */
export function blank(series: { values: (number | null)[] }[]): boolean {
  return series.every((s) => s.values.every((value) => !value));
}

/** Первый день, в котором служба видела хоть кого-то, — «данные с 13 нояб.»: короче период не сравнивать. */
function firstDay(days: { day: string; value: number }[]): string | null {
  return days.find((d) => d.value > 0)?.day ?? null;
}

/**
 * «Графики» (этап 2 пульта): ряды службы аналитики `insight` по дням для владельца — встречи и человеко-часы,
 * музыка/кинозал/игры, качество по узлам, отказы входа, ошибки, аудитория, привлечение, удержание. Только то, что
 * служба уже отдаёт: чего в отчётах нет (пик людей по дням, часы по площадкам по дням), здесь не рисуется.
 * Каждый график — одна ось и одна величина (скилл `dataviz`), у каждого есть вид таблицей и подсказка под
 * указателем; пустой ряд — словами, а не плоской линией. Долгие ряды машин — в Grafana (ссылки внизу).
 */
export function Charts({ console }: { console: Console }) {
  const environment = console.environment;
  const [span, setSpanState] = useState<Span>(readSpan);
  const setSpan = (next: Span) => {
    setSpanState(next);
    const params = new URLSearchParams(location.search);
    if (next === 28) params.delete('days');
    else params.set('days', String(next));
    const query = params.toString();
    history.replaceState(null, '', `${location.pathname}${query ? `?${query}` : ''}${location.hash}`);
  };
  const core = console.machine;
  // Те же параметры, что у «Аналитики»: отчёты делят кэш, переход между разделами не спрашивает службу заново.
  const params = {
    env: environment,
    from: shift(-(span - 1)),
    to: shift(0),
    view: 'period',
    strict: 0,
    compare: 0,
  };
  const engagement = useReport<Engagement>('engagement', params, !!core);
  const integrations = useReport<Integrations>('integrations', params, !!core);
  const quality = useReport<Quality>('quality', params, !!core);
  const errors = useReport<Errors>('errors', params, !!core);
  const audience = useReport<Audience>('audience', params, !!core);
  const acquisition = useReport<Acquisition>('acquisition', params, !!core);
  const retention = useReport<Retention>('retention', params, !!core);

  // Ссылка с якорем (`/charts#quality`) — сразу к группе, когда она отрисовалась.
  useEffect(() => {
    if (!location.hash || !engagement.data) return;
    document.getElementById(`charts-${location.hash.slice(1)}`)?.scrollIntoView();
  }, [engagement.data]);

  const since = engagement.data
    ? firstDay(engagement.data.data.series.map((d) => ({ day: d.day, value: d.meetings })))
    : null;

  return (
    <div className="an charts">
      <div className="charts-bar">
        <p className="charts-bar__lead">{t.lead}</p>
        <div className="charts-bar__controls">
          <Segmented<Span>
            size="sm"
            aria-label={text.analytics.period}
            value={span}
            onValueChange={setSpan}
            options={SPANS.map((value) => ({ value, label: text.analytics[`days${value}`] }))}
          />
          {engagement.data && (
            <span className="an-bar__meta">
              {text.analytics.zone(engagement.data.zone)}
              {since && since !== params.from ? ` · ${t.since(fmt.day(since))}` : ''}
            </span>
          )}
        </div>
        <nav className="charts-jump" aria-label={t.jump}>
          {GROUPS.map((group) => (
            <a key={group} href={`#${group}`} onClick={(event) => jump(event, group)}>
              {t.groups[group]}
            </a>
          ))}
        </nav>
      </div>
      {!core ? (
        <p className="an-note">{t.noCore}</p>
      ) : (
        <>
          <Group id="meetings" query={engagement}>
            {(r) => <MeetingsCharts data={r.data} />}
          </Group>
          <Group id="integrations" query={integrations}>
            {(r) => <IntegrationCharts data={r.data} />}
          </Group>
          <Group id="quality" query={quality}>
            {(r) => <QualityCharts data={r.data} />}
          </Group>
          <Group id="joins" query={quality}>
            {(r) => <JoinCharts data={r.data} />}
          </Group>
          <Group id="errors" query={errors}>
            {(r) => <ErrorCharts data={r.data} />}
          </Group>
          <Group id="audience" query={audience}>
            {(r) => <AudienceCharts data={r.data} />}
          </Group>
          <Group id="acquisition" query={acquisition}>
            {(r) => <AcquisitionCharts data={r.data} />}
          </Group>
          <Group id="retention" query={retention}>
            {(r) => <RetentionCharts data={r.data} />}
          </Group>
        </>
      )}
      <GrafanaLinks environment={environment} />
    </div>
  );
}

/** Отчёт службы аналитики; ключ — как у «Аналитики», так что разделы делят кэш. */
function useReport<T>(section: string, params: Record<string, string | number>, enabled: boolean) {
  return useQuery({
    queryKey: ['insight', section, params],
    queryFn: () => fleet.get<Report<T>>(`/insight/${section}`, params),
    enabled,
    staleTime: 60_000,
    placeholderData: (previous) => previous,
  });
}

function jump(event: React.MouseEvent<HTMLAnchorElement>, group: string) {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
  event.preventDefault();
  history.replaceState(null, '', `${location.pathname}${location.search}#${group}`);
  const target = document.getElementById(`charts-${group}`);
  target?.scrollIntoView({
    behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
  });
  target?.focus({ preventScroll: true });
}

type ReportQuery<T> = {
  data?: Report<T>;
  error: unknown;
  refetch: () => unknown;
};

/** Группа графиков: заголовок-вопрос, пояснение и тело; пока грузится — скелет, отказ — строка с «Повторить». */
function Group<T>({
  id,
  query,
  children,
}: {
  id: Group;
  query: ReportQuery<T>;
  children: (report: Report<T>) => ReactNode;
}) {
  return (
    <section
      className="charts-group"
      id={`charts-${id}`}
      tabIndex={-1}
      aria-labelledby={`charts-${id}-title`}
    >
      <header className="charts-group__head">
        <h2 id={`charts-${id}-title`}>{t.groups[id]}</h2>
        <p>{t.hints[id]}</p>
      </header>
      {query.error && !query.data ? (
        <ErrorLine error={query.error} onRetry={() => void query.refetch()} />
      ) : !query.data ? (
        <Skeleton rows={3} />
      ) : (
        children(query.data)
      )}
    </section>
  );
}

/** Ряд по дням или «нет данных» словами, если за период в нём одни нули. */
function Daily({
  title,
  days,
  series,
  format,
  wide,
}: {
  title: string;
  days: string[];
  series: Series[];
  format?: Format;
  wide?: boolean;
}) {
  return (
    <Block title={title} wide={wide}>
      {blank(series) ? (
        <p className="an-empty">{t.noData}</p>
      ) : (
        <TimeSeries title={title} days={days} series={series} format={format} />
      )}
    </Block>
  );
}

function Bars({ title, rows, format }: { title: string; rows: BarRow[]; format?: Format }) {
  const empty = rows.every((row) => !row.value);
  return (
    <Block title={title}>
      {empty ? <p className="an-empty">{t.noData}</p> : <BarList rows={rows} format={format} />}
    </Block>
  );
}

function MeetingsCharts({ data }: { data: Engagement }) {
  const days = data.series.map((d) => d.day);
  return (
    <>
      <Kpis>
        <Kpi label={t.kpi.meetings} value={fmt.count(data.meetings.count)} />
        <Kpi label={t.kpi.withPeers} value={fmt.count(data.meetings.with_peers)} />
        <Kpi label={t.kpi.personHours} value={fmt.hours(data.meetings.person_hours)} />
        <Kpi label={t.kpi.peak} value={fmt.count(data.meetings.peak_avg)} />
        <Kpi label={t.kpi.median} value={fmt.minutes(data.meetings.median_minutes)} />
      </Kpis>
      <div className="an-grid2">
        <Daily
          title={t.blocks.meetingsPerDay}
          days={days}
          series={[{ key: 'meetings', label: t.series.meetings, values: data.series.map((d) => d.meetings) }]}
        />
        <Daily
          title={t.blocks.personHoursPerDay}
          days={days}
          format={fmt.hours}
          series={[
            { key: 'hours', label: t.series.personHours, values: data.series.map((d) => d.talk_hours) },
          ]}
        />
      </div>
    </>
  );
}

const KINDS = ['music', 'cinema', 'game', 'board'] as const;

const runs = (n: number) => `${fmt.count(n)} ${plural(n, t.runForms)}`;
const people = (n: number) => `${fmt.count(n)} ${plural(n, text.overview.peopleForms)}`;

function place(row: { kind: string; variant: string }): string {
  const kind = word('kind', row.kind);
  if (row.kind === 'game' || row.kind === 'board') return row.variant ? word('game', row.variant) : kind;
  return `${kind} · ${row.variant ? word('platform', row.variant) : t.unknownPlace}`;
}

function IntegrationCharts({ data }: { data: Integrations }) {
  const days = data.series.map((d) => d.day);
  const games = data.by_variant.filter((row) => row.kind === 'game');
  const gameTotal = data.by_kind.find((row) => row.kind === 'game');
  return (
    <>
      <Kpis>
        {KINDS.map((kind) => {
          const row = data.by_kind.find((r) => r.kind === kind);
          return (
            <Kpi
              key={kind}
              label={word('kind', kind)}
              value={fmt.hours(row?.watch_hours ?? 0)}
              note={`${runs(row?.runs ?? 0)} · ${people(row?.people ?? 0)}`}
            />
          );
        })}
      </Kpis>
      <div className="an-grid2">
        <Daily
          title={t.blocks.runsPerDay}
          days={days}
          series={KINDS.map((kind) => ({
            key: kind,
            label: word('kind', kind),
            values: data.series.map((d) => d[kind]),
          }))}
        />
        <Daily
          title={t.blocks.watchPerDay}
          days={days}
          format={fmt.hours}
          series={[
            { key: 'hours', label: t.series.watchHours, values: data.series.map((d) => d.watch_hours) },
          ]}
        />
        <Bars
          title={t.blocks.hoursByPlace}
          format={fmt.hours}
          rows={data.by_variant
            .filter((row) => row.kind === 'music' || row.kind === 'cinema')
            .map((row) => ({
              key: `${row.kind}:${row.variant}`,
              label: place(row),
              value: row.watch_hours,
              note: runs(row.runs),
            }))}
        />
        <Block title={t.blocks.games}>
          {!games.length ? (
            <p className="an-empty">{t.noData}</p>
          ) : (
            <DataTable<IntegrationRow & { kind: string; variant: string }>
              rows={games}
              rowKey={(row) => row.variant}
              columns={[
                { key: 'game', label: t.columns.game, cell: (row) => place(row) },
                { key: 'runs', label: t.columns.runs, numeric: true, cell: (row) => fmt.count(row.runs) },
                {
                  key: 'people',
                  label: t.columns.people,
                  numeric: true,
                  cell: (row) => fmt.count(row.people),
                },
                {
                  key: 'hours',
                  label: t.columns.hours,
                  numeric: true,
                  cell: (row) => fmt.hours(row.watch_hours),
                },
                {
                  key: 'avg',
                  label: t.columns.avg,
                  numeric: true,
                  cell: (row) => fmt.minutes(row.avg_minutes),
                },
              ]}
            />
          )}
          {gameTotal && games.length > 1 && (
            <p className="an-empty">
              {t.kpi.avg}: {fmt.minutes(gameTotal.avg_minutes)}
            </p>
          )}
        </Block>
      </div>
    </>
  );
}

/** Узлы рядом: по графику на величину (одна ось — одна величина), подпись узла — его имя, не цвет. */
function QualityCharts({ data }: { data: Quality }) {
  const nodes = data.media.by_node;
  const rows = (value: (node: Media & { node: string }) => number | null) =>
    nodes.map((node) => ({ key: node.node, label: node.node, value: value(node) }));
  return (
    <div className="an-grid3">
      <Bars title={t.blocks.freezes} rows={rows((n) => n.freezes_per_hour)} />
      <Bars title={t.blocks.reconnects} rows={rows((n) => n.reconnects_per_hour)} />
      <Bars title={t.blocks.rtt} rows={rows((n) => n.rtt_avg_ms)} format={fmt.ms} />
      <Bars title={t.blocks.loss} rows={rows((n) => n.loss_avg)} format={fmt.share} />
      <Bars title={t.blocks.relay} rows={rows((n) => n.relay_share)} format={fmt.share} />
      <Bars
        title={t.blocks.joinTime}
        format={fmt.seconds}
        rows={data.join_time.by_node.map((node) => ({
          key: node.node,
          label: node.node,
          value: node.p50_ms,
          note: `p95 ${fmt.seconds(node.p95_ms)}`,
        }))}
      />
    </div>
  );
}

function JoinCharts({ data }: { data: Quality }) {
  const days = data.series.map((d) => d.day);
  return (
    <>
      <Kpis>
        <Kpi label={t.kpi.joinSuccess} value={fmt.share(data.join.success)} />
        <Kpi label={t.kpi.failed} value={fmt.count(data.join.failed)} />
      </Kpis>
      <div className="an-grid2">
        <Daily
          title={t.blocks.joinsPerDay}
          days={days}
          series={[
            { key: 'joined', label: t.series.joined, values: data.series.map((d) => d.joined) },
            { key: 'failed', label: t.series.failed, values: data.series.map((d) => d.failed) },
          ]}
        />
        <Bars
          title={t.blocks.failures}
          rows={data.join.failures.map((row) => ({
            key: row.code,
            label: <CodeName code={row.code} />,
            value: row.count,
            note: fmt.share(row.share),
          }))}
        />
      </div>
    </>
  );
}

function ErrorCharts({ data }: { data: Errors }) {
  const days = data.series.map((d) => d.day);
  return (
    <>
      <Kpis>
        <Kpi label={t.kpi.errorEvents} value={fmt.count(data.totals.events)} />
        <Kpi
          label={t.kpi.errorPeople}
          value={fmt.count(data.totals.people_affected)}
          note={fmt.share(data.totals.people_share)}
        />
      </Kpis>
      <div className="an-grid2">
        <Daily
          title={t.blocks.errorsPerDay}
          days={days}
          series={[{ key: 'events', label: t.series.events, values: data.series.map((d) => d.events) }]}
        />
        <Bars
          title={t.blocks.byCause}
          rows={data.by_cause.map((row) => ({
            key: row.cause,
            label: word('cause', row.cause),
            value: row.events,
            note: people(row.people),
          }))}
        />
      </div>
    </>
  );
}

function AudienceCharts({ data }: { data: Audience }) {
  const days = data.series.map((d) => d.day);
  const breakdown = (group: string, rows: Audience['by_client']) =>
    rows.map((row) => ({
      key: row.key,
      label: word(group, row.key),
      value: row.people,
      note: `${fmt.count(row.sessions)} ${plural(row.sessions, t.sessionForms)}`,
    }));
  return (
    <div className="an-grid2">
      <Daily
        title={t.blocks.peoplePerDay}
        days={days}
        wide
        series={[
          { key: 'dau', label: t.series.dau, values: data.series.map((d) => d.dau) },
          { key: 'wau', label: t.series.wau, values: data.series.map((d) => d.wau) },
        ]}
      />
      <Bars title={t.blocks.byClient} rows={breakdown('client', data.by_client)} />
      <Bars title={t.blocks.byOs} rows={breakdown('os', data.by_os)} />
      <Bars title={t.blocks.byBrowser} rows={breakdown('browser', data.by_browser)} />
      <Bars title={t.blocks.byCountry} rows={breakdown('country', data.by_country)} />
    </div>
  );
}

function AcquisitionCharts({ data }: { data: Acquisition }) {
  const days = data.series.map((d) => d.day);
  return (
    <div className="an-grid2">
      <Daily
        title={t.blocks.newPerDay}
        days={days}
        series={[
          { key: 'new', label: t.series.newPeople, values: data.series.map((d) => d.new_people) },
          { key: 'invite', label: t.series.byInvite, values: data.series.map((d) => d.by_invite) },
        ]}
      />
      <Bars
        title={t.blocks.bySource}
        rows={data.by_source.map((row) => ({
          key: row.key,
          label: word('landing', row.key),
          value: row.new_people,
          note: fmt.share(row.share),
        }))}
      />
    </div>
  );
}

function RetentionCharts({ data }: { data: Retention }) {
  const curve = data.curve.filter((point) => point.age > 0);
  const cells = (cohort: Retention['total']) => ({
    d1: cohort.d1.share,
    d7: cohort.d7.share,
    d30: cohort.d30.share,
  });
  return (
    <div className="an-grid2">
      <Block title={t.blocks.curve}>
        {blank([{ values: curve.map((p) => p.share) }]) ? (
          <p className="an-empty">{t.noData}</p>
        ) : (
          <TimeSeries
            title={t.blocks.curve}
            format={fmt.share}
            axis={text.analytics.chart.day}
            label={(age) => text.analytics.ageDay(age)}
            days={curve.map((point) => String(point.age))}
            series={[
              { key: 'returned', label: t.series.returned, values: curve.map((point) => point.share) },
            ]}
          />
        )}
      </Block>
      <Block title={t.blocks.cohorts}>
        {!data.cohorts.length ? (
          <p className="an-empty">{t.noData}</p>
        ) : (
          <CohortGrid
            columns={[
              { key: 'd1', label: 'D1' },
              { key: 'd7', label: 'D7' },
              { key: 'd30', label: 'D30' },
            ]}
            rows={data.cohorts.map((cohort) => ({
              key: cohort.cohort,
              label: fmt.day(cohort.cohort),
              size: cohort.size,
              cells: cells(cohort),
            }))}
            total={{ size: data.total.size, cells: cells(data.total) }}
          />
        )}
      </Block>
    </div>
  );
}

/** Grafana пульта — компактным рядом ссылок: долгие ряды машин и журналы живут там. */
/** Дашборды Grafana — только продукта: на стенде это сказано в описании панели (источник отсекает `env="dev"`). */
function GrafanaLinks({ environment }: { environment: Environment }) {
  return (
    <Panel
      title={text.grafana.title}
      description={environment === 'dev' ? text.env.grafanaDevPanel : t.grafana}
      className="charts-grafana"
    >
      <ul className="admin-links admin-links--row">
        {DASHBOARDS.map((uid) => (
          <li key={uid}>
            <a href={dashboardUrl(uid)} {...NEW_TAB}>
              {text.grafana.dashboards[uid] ?? uid}
              <ExternalLink aria-hidden="true" />
            </a>
          </li>
        ))}
      </ul>
    </Panel>
  );
}
