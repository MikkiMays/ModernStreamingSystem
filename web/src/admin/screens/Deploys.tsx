import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Button, Field, Input, Switch } from '../kit';
import { text } from '../../i18n/admin/ru';
import { fleet, type Job, type Machine, type Now } from '../api';
import type { Console } from '../AdminApp';
import { environmentOf } from '../environment';
import { Rocket } from 'lucide-react';
import { Confirm, DryRunNote, Empty, ErrorLine, MachineName, Panel, Skeleton, plural, when } from '../parts';
import { JobsTable } from './Jobs';

const SERVICES = ['gateway', 'core', 'services'] as const;

/**
 * Коммит сборки, которая отдала эту страницу (`<meta name="cord-build">`, его же сверяет `deploy.sh`). Пульт живёт
 * на шлюзе машины ядра — значит, это коммит веба и шлюза на ней. Других машин он не касается.
 */
export function servedBuild(doc: Document = document): string | null {
  return doc.querySelector('meta[name="cord-build"]')?.getAttribute('content')?.trim() || null;
}

const servesConsole = (m: Machine) => m.host === '127.0.0.1' || m.host === 'localhost';

/**
 * Выкатки и откаты (§8.6): машины выбранной среды — что стоит (из последнего `status`), история, выкатить/откатить.
 * Вживую на продукте главная кнопка ждёт, пока напечатан его сайт (`Confirm guard`).
 */
export function Deploys({ console }: { console: Console }) {
  const client = useQueryClient();
  const environment = console.environment;
  const history = useQuery({
    queryKey: ['jobs', 'deploy', environment],
    queryFn: () => fleet.get<Job[]>('/jobs', { kind: 'deploy', limit: 50, env: environment }),
  });
  const rollbacks = useQuery({
    queryKey: ['jobs', 'rollback', environment],
    queryFn: () => fleet.get<Job[]>('/jobs', { kind: 'rollback', limit: 50, env: environment }),
  });
  const [target, setTarget] = useState<{ machine: Machine; mode: 'deploy' | 'rollback' } | null>(null);
  const [ref, setRef] = useState('');
  const [commit, setCommit] = useState('');
  const [services, setServices] = useState<string[]>(['gateway', 'core']);
  const [drain, setDrain] = useState(true);
  const [force, setForce] = useState(false);
  const start = useMutation({
    mutationFn: (dryRun: boolean) => {
      if (!target) throw new Error();
      const args =
        target.mode === 'deploy' ? { services, ref: ref || undefined, drain, force } : { services, commit };
      return fleet.post<Job>('/jobs', { kind: target.mode, machine: target.machine.id, args, dryRun });
    },
    onSuccess: (job) => {
      setTarget(null);
      void client.invalidateQueries({ queryKey: ['jobs'] });
      console.go(`/jobs/${job.id}`);
    },
  });
  const machines = console.scope.filter((m) => m.role !== 'media-node');
  const build = servedBuild();
  const now = useQuery({
    queryKey: ['now', target?.machine.id ?? ''],
    queryFn: () => fleet.get<Now>(`/core/${target!.machine.id}/now`),
    enabled: !!target?.machine.core?.credential,
  });
  const live = (m: Machine) =>
    console.me.executor.mode === 'ssh' && console.me.executor.sshMachines.includes(m.id);
  const all = [...(history.data ?? []), ...(rollbacks.data ?? [])].sort((a, b) => b.createdAt - a.createdAt);
  const lastOf = (id: string) => all.find((j) => j.machine === id && !j.dryRun && j.status === 'ok');
  const toggle = (service: string) =>
    setServices((s) => (s.includes(service) ? s.filter((x) => x !== service) : [...s, service]));
  return (
    <div className="admin-stack">
      <Panel title={text.deploys.title} description={text.deploys.warning} flush>
        {machines
          .filter((m) => !live(m))
          .map((m) => (
            <DryRunNote key={m.id} machine={m.id} />
          ))}
        <div className="admin-table-wrap">
          <table className="admin-table" data-stack>
            <thead>
              <tr>
                <th>{text.deploys.machine}</th>
                <th>{text.deploys.stands}</th>
                <th>{text.deploys.lastDeploy}</th>
                <th>
                  <span className="sr-only">{text.nodes.actions}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {machines.map((m) => {
                const last = lastOf(m.id);
                return (
                  <tr key={m.id}>
                    <td data-primary>
                      <MachineName machine={m} />
                      <span className="admin-sub">{m.installDir}</span>
                    </td>
                    <td data-label={text.deploys.stands}>
                      {servesConsole(m) && build ? (
                        <span title={text.deploys.buildHint}>
                          <code>{build}</code>
                          <span className="admin-sub">{text.deploys.buildWhat}</span>
                        </span>
                      ) : (
                        <span className="admin-hint">{text.deploys.unknownBuild}</span>
                      )}
                    </td>
                    <td data-label={text.deploys.lastDeploy} className="admin-hint">
                      {last
                        ? `${when(last.createdAt, true)} · ${String(last.args.ref ?? last.args.commit ?? '')} ${(last.args.services as string[] | undefined)?.join(' ') ?? ''}`
                        : text.deploys.none}
                    </td>
                    <td data-actions data-num>
                      <div className="admin-actions">
                        <Button
                          variant={live(m) ? 'primary' : 'secondary'}
                          size="sm"
                          onClick={() => setTarget({ machine: m, mode: 'deploy' })}
                        >
                          {live(m) ? text.deploys.deploy : text.deploys.deployDry}
                        </Button>
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => setTarget({ machine: m, mode: 'rollback' })}
                        >
                          {text.deploys.rollback}
                        </Button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Panel>
      <Panel title={text.deploys.history} flush>
        <ErrorLine error={history.error ?? rollbacks.error} onRetry={() => void history.refetch()} />
        {history.isPending && <Skeleton />}
        {history.data && all.length === 0 && <Empty icon={<Rocket />}>{text.deploys.noHistory}</Empty>}
        {all.length > 0 && <JobsTable jobs={all} console={console} />}
      </Panel>
      <Confirm
        open={target !== null}
        onOpenChange={(open) => !open && setTarget(null)}
        title={
          target
            ? `${target.mode === 'deploy' ? text.deploys.deployTitle : text.deploys.rollbackTitle}: ${target.machine.id}`
            : ''
        }
        warning={
          target && !live(target.machine)
            ? text.app.dryRunNote(target.machine.id)
            : `${text.deploys.warning} ${
                now.data
                  ? now.data.live
                    ? text.deploys.liveNow(
                        `${now.data.live} ${plural(now.data.live, text.overview.meetingForms)}`,
                        `${now.data.humans} ${plural(now.data.humans, text.overview.peopleForms)}`,
                      )
                    : text.maintenance.noLive
                  : ''
              }`
        }
        danger={!!target && live(target.machine)}
        environment={target ? environmentOf(target.machine) : undefined}
        guard={!!target && live(target.machine)}
        confirmWord={target && live(target.machine) && force ? target.machine.id : undefined}
        confirmLabel={target && live(target.machine) ? text.app.live : text.app.dryRun}
        dryRun={target && live(target.machine) ? () => start.mutate(true) : undefined}
        busy={start.isPending}
        error={start.error}
        onConfirm={() => target && start.mutate(!live(target.machine))}
      >
        {target?.mode === 'deploy' ? (
          <Field label={text.deploys.ref}>
            <Input
              value={ref}
              onChange={(e) => setRef(e.target.value)}
              placeholder="release/1.2"
              autoComplete="off"
            />
          </Field>
        ) : (
          <Field label={text.deploys.commit}>
            <Input
              value={commit}
              onChange={(e) => setCommit(e.target.value)}
              placeholder="5b4718f"
              autoComplete="off"
            />
          </Field>
        )}
        <fieldset className="admin-fieldset">
          <legend>{text.deploys.services}</legend>
          {SERVICES.map((service) => (
            <Switch
              key={service}
              checked={services.includes(service)}
              onCheckedChange={() => toggle(service)}
              label={service}
            />
          ))}
        </fieldset>
        {target?.mode === 'deploy' && (
          <>
            <Switch checked={drain} onCheckedChange={setDrain} label={text.deploys.drain} />
            <Switch
              checked={force}
              onCheckedChange={setForce}
              label={text.deploys.force}
              description={text.deploys.forceHint}
            />
          </>
        )}
      </Confirm>
    </div>
  );
}
