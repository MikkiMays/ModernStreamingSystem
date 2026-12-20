// Прогон внутри netns `cordvoice` (`e2e/media/netns.sh`): своего DNS там нет, имена стенда ведутся на его адрес
// (`STAND_IP`). Сценарий — `e2e/media/pause-resume.spec.ts`.
import base from './playwright.config';
const ip = process.env.STAND_IP!;
const rules = ['callcord.ru', 'rtc.callcord.ru', 'turn.callcord.ru'].map((n) => `MAP ${n} ${ip}`).join(', ');
export default {
  ...base,
  use: {
    ...base.use,
    launchOptions: {
      ...base.use!.launchOptions,
      args: [...(base.use!.launchOptions!.args ?? []), `--host-resolver-rules=${rules}`],
    },
  },
};
