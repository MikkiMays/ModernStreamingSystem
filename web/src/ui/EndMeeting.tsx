import { useTranslation } from 'react-i18next';
import { Button } from './kit';
import { Modal } from './primitives';

/** «Завершить для всех»: вопрос перед тем, как разговор закроется у каждого. */
export function EndMeeting({
  open,
  onOpenChange,
  onEnd,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onEnd: () => void;
}) {
  const { t } = useTranslation();
  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title={t(($) => $.dock.closeConfirm.title)}
      description={t(($) => $.dock.closeConfirm.description)}
    >
      <div className="end-meeting__actions">
        <Button variant="secondary" onClick={() => onOpenChange(false)}>
          {t(($) => $.dock.closeConfirm.cancel)}
        </Button>
        <Button
          variant="danger"
          onClick={() => {
            onOpenChange(false);
            onEnd();
          }}
        >
          {t(($) => $.dock.closeForAll)}
        </Button>
      </div>
    </Modal>
  );
}
