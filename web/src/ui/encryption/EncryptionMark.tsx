import { KeyRound, Lock } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { withChat, type EncryptionState } from '../../core/meeting-encryption';
import type { Meeting } from '../../core/meeting';
import type { Translate } from '../../i18n';
import { Popover } from '../kit';
import { useStore } from '../primitives';
import type { Desk, Moments } from './desk';
import { EncryptionPanel } from './EncryptionPanel';
import type { Named } from './names';
import { useEncryption } from './use-encryption';
import { heard, markOf, type MarkKind } from './view';
import '../meeting-header.css';

/** Предупреждение — только исключение: пожелтеть навсегда знак не должен, иначе жёлтое перестанет что-то значить. */
const TONES: Partial<Record<MarkKind, 'progress' | 'warning'>> = {
  mixed: 'warning',
  nokey: 'warning',
  settling: 'progress',
  asking: 'progress',
};

/** Полная фраза знака: на телефоне надписи нет, а диктору её не хватило бы и на компьютере. */
const phraseOf = (t: Translate, kind: MarkKind) =>
  kind === 'secured'
    ? t(($) => $.encryption.mark.securedLabel)
    : kind === 'mixed'
      ? t(($) => $.encryption.mark.mixedLabel)
      : kind === 'unchecked'
        ? t(($) => $.encryption.mark.uncheckedLabel)
        : t(($) => $.encryption.mark[kind]);

/** Знак в шапке встречи: зашифрована ли она и все ли проверены. Открытая встреча знака не имеет. */
export function EncryptionMark({ meeting, onPeople }: { meeting: Meeting; onPeople?: () => void }) {
  const encryption = useEncryption(meeting);
  if (!encryption) return null;
  return <MeetingMark {...encryption} meeting={meeting} onPeople={onPeople} />;
}

function MeetingMark({
  state,
  moments,
  desk,
  meeting,
  onPeople,
}: {
  state: EncryptionState;
  moments: Moments;
  desk: Desk;
  meeting: Meeting;
  onPeople?: () => void;
}) {
  const { participants } = useStore(meeting.snapshot);
  const open = useStore(desk.panel);
  return (
    <Mark
      state={state}
      moments={moments}
      people={participants}
      chat={withChat(meeting.admission)}
      open={open}
      onOpenChange={(next) => desk.panel.set(next)}
      onAdmit={(id) => desk.admit(id)}
      onPeople={() => {
        desk.panel.set(false);
        onPeople?.();
      }}
    />
  );
}

/** Знак и его панель по готовому состоянию — встрече и витрине. */
export function Mark({
  state,
  moments,
  people,
  chat,
  open,
  onOpenChange,
  onAdmit,
  onPeople,
}: {
  state: EncryptionState;
  moments: Moments;
  people: readonly Named[];
  chat?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAdmit: (id: string) => void;
  onPeople: () => void;
}) {
  const { t } = useTranslation();
  const mark = markOf(state, moments.elapsed);
  const [said, setSaid] = useState<MarkKind | null>(null);
  const next = heard(said, mark && !mark.quiet ? mark.kind : null);
  if (next !== said) setSaid(next);
  if (!mark) return null;

  const tone = mark.quiet ? undefined : TONES[mark.kind];
  const Icon = mark.kind === 'nokey' ? KeyRound : Lock;
  return (
    <>
      <Popover
        trigger={
          <button
            type="button"
            className="encryption-mark"
            data-tone={tone}
            aria-label={mark.quiet ? t(($) => $.encryption.panel.title) : phraseOf(t, mark.kind)}
          >
            <Icon aria-hidden="true" />
            {tone && <span className="meeting-header__dot" aria-hidden="true" />}
            {!mark.quiet && (
              <span className="encryption-mark__label" key={mark.kind}>
                {t(($) => $.encryption.mark[mark.kind])}
              </span>
            )}
          </button>
        }
        title={t(($) => $.encryption.panel.title)}
        open={open}
        onOpenChange={onOpenChange}
        align="start"
        width={360}
        className="encryption-popover"
      >
        <EncryptionPanel
          state={state}
          moments={moments}
          people={people}
          chat={chat}
          onAdmit={onAdmit}
          onPeople={onPeople}
        />
      </Popover>
      <span className="stage-announce" role="status">
        {said && t(($) => $.encryption.mark[said])}
      </span>
    </>
  );
}
