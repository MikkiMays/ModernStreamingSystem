import { sleep } from './loop';

const WIDTH = 1280;
const HEIGHT = 720;
const FPS = 30;

/** Движущийся рисунок и тон. */
export class Source {
  readonly picture: MediaStreamTrack;
  readonly tone: MediaStreamTrack;
  private readonly audio = new AudioContext({ sampleRate: 48_000 });
  private readonly oscillators: OscillatorNode[];
  private readonly timer: ReturnType<typeof setInterval>;

  constructor() {
    const canvas = document.createElement('canvas');
    canvas.width = WIDTH;
    canvas.height = HEIGHT;
    const context = canvas.getContext('2d')!;
    let tick = 0;
    const draw = () => {
      tick++;
      context.fillStyle = `hsl(${222 + 18 * Math.sin(tick / 40)} 62% 20%)`;
      context.fillRect(0, 0, WIDTH, HEIGHT);
      for (let i = 0; i < 9; i++) {
        const phase = tick / 24 + i * 0.7;
        const tall = (0.3 + 0.28 * Math.sin(phase)) * HEIGHT;
        context.fillStyle = `hsl(${212 + i * 7} 86% ${58 + 8 * Math.sin(phase)}%)`;
        context.beginPath();
        context.roundRect(170 + i * 108, (HEIGHT - tall) / 2, 60, tall, 30);
        context.fill();
      }
    };
    draw();
    // Не `requestAnimationFrame`: в скрытой вкладке он встал бы совсем.
    this.timer = setInterval(draw, 1000 / FPS);
    this.picture = canvas.captureStream(FPS).getVideoTracks()[0]!;

    // Каналы разные — иначе Opus сведёт их в моно.
    const merger = new ChannelMergerNode(this.audio, { numberOfInputs: 2 });
    const output = new MediaStreamAudioDestinationNode(this.audio, { channelCount: 2 });
    this.oscillators = [330, 440].map((frequency, i) => {
      const oscillator = new OscillatorNode(this.audio, { frequency });
      oscillator.connect(new GainNode(this.audio, { gain: 0.1 })).connect(merger, 0, i);
      oscillator.start();
      return oscillator;
    });
    merger.connect(output);
    this.tone = output.stream.getAudioTracks()[0]!;
  }
  /** Пошёл ли тон: без устройства вывода часть движков звук страницы не запускает вовсе. */
  async start(): Promise<boolean> {
    await Promise.race([this.audio.resume(), sleep(3000)]);
    return this.audio.state === 'running';
  }
  close(): void {
    clearInterval(this.timer);
    this.picture.stop();
    this.tone.stop();
    for (const oscillator of this.oscillators) oscillator.stop();
    void this.audio.close();
  }
}

/** Играть принятое; вызов ответа — остановить. Часть движков не декодирует то, что никто не играет. */
export function play(video: HTMLVideoElement, tracks: MediaStreamTrack[]): () => void {
  // Звук — отдельно: элемент с видео, которое не началось, молчал бы и о звуке.
  const audio = new Audio();
  // Почти неслышно, но не заглушено: у заглушённого элемента Chromium считает энергию нулём, и «звука нет» не
  // отличалось бы от «звук выключен».
  audio.volume = 0.02;
  video.muted = true;
  video.playsInline = true;
  const elements = [video, audio];
  elements.forEach((element, i) => {
    const mine = tracks.filter(({ kind }) => (kind === 'video') === (i === 0));
    element.srcObject = mine.length ? new MediaStream(mine) : null;
    if (mine.length) void element.play().catch(() => {});
  });
  return () => {
    for (const element of elements) element.srcObject = null;
  };
}

/** Задержка показа: от прихода последнего пакета кадра до кадра на экране, мс. `null` — движок её не говорит. */
export async function measureDelay(video: HTMLVideoElement, ms: number): Promise<number[] | null> {
  if (!('requestVideoFrameCallback' in video)) return null;
  const delays: number[] = [];
  let running = true;
  const next: VideoFrameRequestCallback = (_, { receiveTime, presentationTime }) => {
    if (!running) return;
    if (receiveTime !== undefined) delays.push(presentationTime - receiveTime);
    video.requestVideoFrameCallback(next);
  };
  video.requestVideoFrameCallback(next);
  await sleep(ms);
  running = false;
  return delays.length ? delays : null;
}
