// Кадры тем оформления: главная вошедшего и раздел «Оформление» в каждой теме, меню беседы — без продукта.
//
//   npm run build && npx vite preview --port 4327 &
//   node scripts/theme-shots.mjs --base http://127.0.0.1:4327 --out ../../shots [--themes dark,newyear] [--widths 1440,390]
import { chromium } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DEVICE_SHELF, fake, HOME_RICH, ME, prepare } from './account-fakes.mjs';
import { PALETTES } from '../src/core/theme.ts';

const args = Object.fromEntries(
  process.argv.slice(2).flatMap((v, i, all) => (v.startsWith('--') ? [[v.slice(2), all[i + 1]]] : [])),
);
const base = args.base ?? 'http://127.0.0.1:4327';
const out = path.resolve(args.out ?? 'shots');
const themes = (args.themes ?? ['dark', 'light', ...Object.keys(PALETTES)].join(',')).split(',');
const widths = (args.widths ?? '1440,390').split(',').map(Number);
mkdirSync(out, { recursive: true });
const scene = { login: true, me: ME, favorites: DEVICE_SHELF, home: HOME_RICH, quiet: true };
const browser = await chromium.launch();
await Promise.all(
  themes.map(async (theme) => {
    for (const width of widths) {
      const context = await browser.newContext({
        viewport: { width, height: width < 768 ? 844 : 900 },
        locale: 'ru-RU',
        deviceScaleFactor: width < 768 ? 2 : 1,
      });
      const page = await context.newPage();
      await prepare(context, scene);
      await page.addInitScript(
        ([base, palette]) => {
          localStorage.setItem('cord:theme:default', '1');
          localStorage.setItem('cord:theme', base);
          if (palette) localStorage.setItem('cord:palette', palette);
        },
        [PALETTES[theme] ?? theme, theme in PALETTES ? theme : ''],
      );
      await fake(page, scene);
      await page.goto(base);
      await page.getByRole('button', { name: /Новая встреча/ }).waitFor();
      await page.waitForTimeout(700);
      const shot = (name) => page.screenshot({ path: path.join(out, `${name}-${theme}-${width}.png`) });
      await shot('home');
      if (width >= 960) {
        await page.locator('.home-chat').first().click({ button: 'right' });
        await page.getByRole('menu').waitFor();
        await page.waitForTimeout(300);
        await shot('chat-menu');
        await page.keyboard.press('Escape');
        await page.locator('[data-tour="settings"]').click();
        await page
          .getByRole('button', { name: 'Оформление' })
          .or(page.getByRole('tab', { name: 'Оформление' }))
          .first()
          .click();
        await page.waitForTimeout(500);
        await shot('appearance');
      }
      const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      if (wide > 0) console.log(`${theme} ${width}: шире окна на ${wide}px`);
      await context.close();
    }
  }),
);
await browser.close();
console.log(out);
