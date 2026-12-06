import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AdminApp } from './AdminApp';
import { text } from '../i18n/admin/ru';

/**
 * Ссылка «Grafana» в шапке — только когда Grafana пульта отвечает (`me.grafana`, служба проверяет её
 * `/api/health`). После переноса пульта Grafana поднималась без подпути и входа по заголовку, и ссылка вела на
 * чужую страницу входа. Отдельный файл: клиент запросов пульта — один на модуль, `me` других проверок мешал бы.
 */
const me = {
  actor: 'owner',
  since: null,
  expiresAt: null,
  allowIps: false,
  executor: { mode: 'dry-run', sshMachines: [] },
  adminHost: 'admin.example.test',
  auth: 'edge-cert',
  agentOps: [],
  grafana: false,
};

describe('ссылка на Grafana', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('Grafana не отвечает — ссылки в шапке нет', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
          'http://x',
        );
        const body =
          url.pathname === '/api/fleet/auth/me' ? me : url.pathname === '/api/fleet/machines' ? [] : {};
        return new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }),
    );
    render(<AdminApp />);
    await screen.findByRole('navigation', { name: text.app.menu }, { timeout: 10_000 });
    expect(screen.queryByRole('link', { name: new RegExp(text.app.grafana) })).toBeNull();
  });
});
