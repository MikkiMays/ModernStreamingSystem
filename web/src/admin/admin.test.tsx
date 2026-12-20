import { within, act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminApp, parseRoute, queryClient } from './AdminApp';
import { adminEnvironment } from './environment';
import { FleetError, failureText } from './api';
import { text } from '../i18n/admin/ru';

/**
 * Пульт флота (R207): вход, каркас, обзор и задачи против подменённой службы `fleet`. Проверяется поведение
 * экранов — состояния «пусто/ошибка», заголовок CSRF на изменяющих запросах, плашка исполнителя, а не вид.
 */
type Route = (url: URL, init: RequestInit) => { status: number; body?: unknown };

function serve(routes: Route) {
  const calls: { method: string; path: string; headers: Record<string, string>; body: unknown }[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const headers = Object.fromEntries(Object.entries((init.headers as Record<string, string>) ?? {}));
    calls.push({
      method: init.method ?? 'GET',
      path: url.pathname + url.search,
      headers,
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    });
    const result = routes(url, init);
    if (result.status === 204) return new Response(null, { status: 204 });
    return new Response(JSON.stringify(result.body ?? {}), {
      status: result.status,
      headers: { 'content-type': 'application/json' },
    });
  });
  vi.stubGlobal('fetch', fetchMock);
  return calls;
}

const me = {
  actor: 'owner',
  since: 1,
  expiresAt: 2,
  allowIps: false,
  executor: { mode: 'dry-run', sshMachines: [] },
  adminHost: null,
  agentOps: ['read'],
};
const machines = [
  {
    id: 'a',
    title: 'A',
    role: 'dev+admin',
    host: '127.0.0.1',
    installDir: '/opt/ModernStreamingSystem',
    ssh: false,
    nodeId: 'fra',
    product: null,
    core: { url: 'http://127.0.0.1:8080', credential: 'password' },
  },
  {
    id: 'meet',
    title: 'meet',
    role: 'product-core',
    host: '108.165.32.23',
    installDir: '/opt/meet/ModernStreamingSystem',
    ssh: true,
    nodeId: 'fra',
    product: 'cord.online',
    core: { url: 'http://127.0.0.1:28080', credential: null },
  },
];
const overview = {
  serverTime: 1,
  machines: [
    {
      ...machines[0],
      metrics: {
        cpu: 0.12,
        steal: 0.01,
        memUsed: 0.4,
        memTotalBytes: 16e9,
        diskFreeBytes: 41e9,
        uplinkMbps: 3,
      },
      status: null,
      now: {
        data: { serverTime: 1, live: 2, waiting: 0, humans: 9, connected: 9, bots: 0, screens: 1, rooms: [] },
        error: null,
      },
      maintenance: { data: { phase: 'none', window: null, closed: null, now: 'x' }, error: null },
    },
    {
      ...machines[1],
      metrics: {
        cpu: null,
        steal: null,
        memUsed: null,
        memTotalBytes: null,
        diskFreeBytes: null,
        uplinkMbps: null,
        error: 'нет',
      },
      status: null,
      now: { data: null, error: { status: 502, code: 'CORE_UNREACHABLE', detail: 'Ядро meet не отвечает' } },
      maintenance: null,
    },
  ],
  alerts: { alerts: [], error: null },
  jobs: [],
  executor: { mode: 'dry-run', sshMachines: [] },
};

let signedIn = false;

function fleetRoutes(url: URL, init: RequestInit): { status: number; body?: unknown } {
  const path = url.pathname;
  if (path === '/api/fleet/auth/login') {
    const body = JSON.parse(String(init.body)) as { password: string; code: string };
    if (body.password === 'secret' && body.code === '123456') {
      signedIn = true;
      return { status: 204 };
    }
    return { status: 401, body: { status: 401, code: 'AUTH_INVALID', detail: 'Неверный пароль или код' } };
  }
  if (!signedIn)
    return { status: 401, body: { status: 401, code: 'AUTH_REQUIRED', detail: 'Войдите в пульт' } };
  if (path === '/api/fleet/auth/me') return { status: 200, body: me };
  if (path === '/api/fleet/auth/logout') {
    signedIn = false;
    return { status: 204 };
  }
  if (path === '/api/fleet/machines') return { status: 200, body: machines };
  if (path === '/api/fleet/overview') return { status: 200, body: overview };
  if (path === '/api/fleet/state')
    return {
      status: 200,
      body: {
        serverTime: 1,
        environments: {
          product: {
            level: 'bad',
            reason: 'Ядро на meet не отвечает пульту',
            since: null,
            problems: [
              {
                level: 'bad',
                kind: 'core',
                summary: 'Ядро на meet не отвечает пульту',
                machine: 'meet',
                since: null,
              },
            ],
            machines: 1,
            online: 1,
          },
          dev: { level: 'ok', reason: null, since: null, problems: [], machines: 1, online: 1 },
        },
        monitoring: { error: null, alerts: null },
      },
    };
  if (path === '/api/fleet/map')
    return {
      status: 200,
      body: {
        serverTime: 1,
        error: null,
        machines: [
          {
            id: 'meet',
            title: 'meet',
            role: 'product-core',
            environment: 'product',
            nodeId: 'fra',
            host: '108.165.32.23',
            online: true,
            sources: { node: true, containers: true, core: false, sfu: true, gateway: true },
            version: '1.4.0',
            hardware: { cores: 6, memTotalBytes: 16e9, diskTotalBytes: 120e9, bootTime: 1 },
            load: { cpu: 0.2, steal: 0.01, memUsed: 0.5, diskUsed: 0.6, netInMbps: 3, netOutMbps: 40 },
            meetings: { live: 2, people: 9 },
            containers: [
              {
                name: 'modern-streaming-core-1',
                service: 'core',
                image: 'core:1.4.0',
                group: 'cord',
                cpu: 0.6,
                cpuShare: 0.1,
                memBytes: 1e9,
                memLimitBytes: 2e9,
                memShare: 0.5,
                diskBytes: 1e8,
                startedAt: 1,
                netInMbps: null,
                netOutMbps: null,
              },
              {
                name: 'kiki-core',
                service: null,
                image: 'kiki:latest',
                group: 'neighbour',
                cpu: 0.3,
                cpuShare: 0.05,
                memBytes: 3e9,
                memLimitBytes: null,
                memShare: 0.19,
                diskBytes: null,
                startedAt: null,
                netInMbps: null,
                netOutMbps: null,
              },
            ],
            neighbours: { count: 1, cpu: 0.3, memBytes: 3e9 },
          },
        ],
      },
    };
  if (path === '/api/fleet/jobs' && init.method === 'POST')
    return {
      status: 200,
      body: {
        id: 'j1',
        kind: 'deploy',
        machine: 'a',
        args: {},
        actor: 'owner',
        dryRun: true,
        status: 'queued',
        createdAt: 1,
        startedAt: null,
        finishedAt: null,
        exitCode: null,
        summary: null,
      },
    };
  if (path === '/api/fleet/jobs') return { status: 200, body: [] };
  if (path === '/api/fleet/jobs/j1')
    return {
      status: 200,
      body: {
        job: {
          id: 'j1',
          kind: 'deploy',
          machine: 'a',
          args: { services: ['core'] },
          actor: 'owner',
          dryRun: true,
          status: 'ok',
          createdAt: 1,
          startedAt: 1,
          finishedAt: 2,
          exitCode: 0,
          summary: 'Сухой прогон: план показан',
        },
        lines: [
          { n: 1, ts: 1, stream: 'info', text: 'СУХОЙ ПРОГОН' },
          { n: 2, ts: 1, stream: 'plan', text: '1. $ backlog/bin/deploy.sh --drain core' },
        ],
      },
    };
  return { status: 404, body: { status: 404, code: 'NOT_FOUND', detail: path } };
}

describe('пульт флота', () => {
  beforeEach(() => {
    signedIn = false;
    history.replaceState(null, '', '/');
    localStorage.clear();
    adminEnvironment.set('product');
    queryClient.clear();
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('маршрут — первый сегмент пути, неизвестный — обзор', () => {
    expect(parseRoute('/')).toEqual({ section: 'overview', rest: [] });
    expect(parseRoute('/jobs/abc')).toEqual({ section: 'jobs', rest: ['abc'] });
    expect(parseRoute('/nope')).toEqual({ section: 'overview', rest: [] });
  });

  it('отказ службы — словами: текст службы, иначе по коду, иначе сеть', () => {
    expect(failureText(new FleetError(409, 'MACHINE_BUSY', 'На машине a уже идёт задача'))).toBe(
      'На машине a уже идёт задача',
    );
    expect(failureText(new FleetError(403, 'FORBIDDEN', ''))).toBe(text.errors.FORBIDDEN);
    expect(failureText(new TypeError('Failed to fetch'))).toBe(text.errors.network);
  });

  it('без сессии — форма входа; неверный код — одна ошибка; верный — обзор с машинами и плашкой исполнителя', async () => {
    const calls = serve(fleetRoutes);
    render(<AdminApp />);
    const password = await screen.findByLabelText(text.login.password);
    fireEvent.change(password, { target: { value: 'secret' } });
    fireEvent.change(screen.getByLabelText(text.login.code), { target: { value: '000000' } });
    fireEvent.click(screen.getByRole('button', { name: text.login.signIn }));
    await screen.findByText('Неверный пароль или код');
    const login = calls.find((c) => c.path === '/api/fleet/auth/login')!;
    expect(login.headers['X-Fleet-Request']).toBe('1');

    fireEvent.change(screen.getByLabelText(text.login.code), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: text.login.signIn }));
    await screen.findByText(text.app.executorDry, {}, { timeout: 10_000 });
    // Ядро meet не отвечает — обзор говорит «Сбой» и называет причину; среды не складываются.
    await screen.findByText(text.pulse.state.bad, {}, { timeout: 10_000 });
    expect(screen.getAllByText('Ядро на meet не отвечает пульту').length).toBeGreaterThan(0);
    // Карта флота: машина с её встречами, свой контейнер по имени службы, чужие — одной плиткой «соседи».
    const machine = await screen.findByRole('region', { name: 'meet' }, { timeout: 10_000 });
    expect(within(machine).getByText('2 комнаты · 9 участников')).toBeInTheDocument();
    expect(within(machine).getByRole('button', { name: /^core/ })).toBeInTheDocument();
    expect(
      within(machine).getByRole('button', { name: new RegExp(text.map.neighbours) }),
    ).toBeInTheDocument();
    // Выбора машины-контекста нет: ядро раздела — ядро выбранной среды (по умолчанию — прод).
    expect(screen.queryByRole('combobox')).toBeNull();
    fireEvent.click(screen.getByRole('link', { name: text.nav.meetings }));
    // У ядра продукта нет учётных данных пульта — разделу ядра показывать нечего, и он так и говорит.
    expect(await screen.findByText(text.env.noCore, {}, { timeout: 10_000 })).toBeInTheDocument();
    expect(screen.queryByRole('combobox')).toBeNull();
    // «Дев» — встречи ядра стенда.
    fireEvent.click(screen.getByRole('radio', { name: /Дев/ }));
    expect(
      await screen.findByText(`${text.meetings.now} — callcord.ru`, {}, { timeout: 10_000 }),
    ).toBeInTheDocument();
  }, 30_000);

  it('экран задачи показывает план сухого прогона и опрашивает хвост', async () => {
    signedIn = true;
    history.replaceState(null, '', '/jobs/j1');
    const calls = serve(fleetRoutes);
    render(<AdminApp />);
    await screen.findByText('1. $ backlog/bin/deploy.sh --drain core', {}, { timeout: 10_000 });
    expect(screen.getByText(text.jobs.ok)).toBeInTheDocument();
    expect(screen.getByText(text.jobs.dry)).toBeInTheDocument();
    expect(calls.some((c) => c.path === '/api/fleet/jobs/j1?after=0')).toBe(true);
  });

  it('выход гасит сессию и возвращает форму входа', async () => {
    signedIn = true;
    const calls = serve(fleetRoutes);
    render(<AdminApp />);
    const out = await screen.findByRole('button', { name: text.app.signOut }, { timeout: 10_000 });
    await act(async () => {
      fireEvent.click(out);
    });
    await waitFor(() => expect(screen.getByLabelText(text.login.password)).toBeInTheDocument(), {
      timeout: 10_000,
    });
    expect(calls.find((c) => c.path === '/api/fleet/auth/logout')?.headers['X-Fleet-Request']).toBe('1');
  });

  it('разделов-заглушек нет: прежний адрес заглушки открывает обзор, в меню — только работающее', async () => {
    signedIn = true;
    history.replaceState(null, '', '/flags');
    serve(fleetRoutes);
    render(<AdminApp />);
    const nav = await screen.findByRole('navigation', { name: text.app.menu }, { timeout: 10_000 });
    expect(within(nav).getByRole('link', { name: text.nav.overview })).toHaveAttribute(
      'aria-current',
      'page',
    );
    expect(within(nav).getByRole('link', { name: text.nav.security })).toBeInTheDocument();
    expect(within(nav).queryByText('В разработке')).toBeNull();
  });
});
