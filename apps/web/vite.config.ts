import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { defineConfig } from 'vite';
import viteReact from '@vitejs/plugin-react';
import { tanstackStart } from '@tanstack/react-start/plugin/vite';

import Icons from 'unplugin-icons/vite';
import UnoCSS from 'unocss/vite';
import Info from 'unplugin-info/vite';
import Analytics from 'unplugin-analytics/vite';
import Inline from 'vite-plugin-inline';

import { bold, green, cyan } from 'breadc';

const KNOWN_ENV = {
  APP_HOST: 'animes.garden',
  FEED_HOST: 'api.animes.garden',
  WEB_SERVER_URL: 'https://api.animes.garden/',
  KEEPSHARE_ID: 'gv78k1oi',
  UMAMI_HOST: 'umami.animes.garden',
  UMAMI_ID: 'bcff225d-6590-498e-9b39-3a5fc5c2b4d1'
};

const { APP_HOST, FEED_HOST, WEB_SERVER_URL, KEEPSHARE_ID, UMAMI_HOST, UMAMI_ID } =
  Object.fromEntries(
    Object.entries(KNOWN_ENV).map(([key, value]) => [key, process.env[key] ?? value])
  ) as typeof KNOWN_ENV;

/** Use the deployment date supplied by Fly's caller, even when redeploying an old commit. */
function getUmamiTag(releaseDate?: string, commit?: string) {
  if (!releaseDate || !/^\d{8}$/.test(releaseDate)) return undefined;
  if (!commit || !/^[a-f0-9]{7,40}$/i.test(commit)) return undefined;
  return `web-${releaseDate}-${commit.slice(0, 7).toLowerCase()}`;
}

function publishAgentSkills(outDir: string) {
  const skillName = 'animegarden';
  const source = path.resolve(import.meta.dirname, '../../skills', skillName);
  const targetRoot = path.resolve(outDir, '.well-known/agent-skills');
  const target = path.join(targetRoot, skillName);
  const skillPath = path.join(target, 'SKILL.md');

  fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(targetRoot, { recursive: true });
  fs.cpSync(source, target, { recursive: true });

  const skill = fs.readFileSync(skillPath, 'utf8');
  const name = skill.match(/^name:\s*(.+)$/m)?.[1].trim();
  const description = skill.match(/^description:\s*(.+)$/m)?.[1].trim();

  if (!name || !description) {
    throw new Error(`Missing name or description in ${skillPath}`);
  }

  fs.writeFileSync(
    path.join(targetRoot, 'index.json'),
    `${JSON.stringify(
      {
        $schema: 'https://schemas.agentskills.io/discovery/0.2.0/schema.json',
        skills: [
          {
            name,
            type: 'skill-md',
            description,
            url: `/.well-known/agent-skills/${name}/SKILL.md`,
            digest: `sha256:${crypto.createHash('sha256').update(skill).digest('hex')}`
          }
        ]
      },
      null,
      2
    )}\n`
  );
}

export default defineConfig({
  resolve: {
    tsconfigPaths: true,
    mainFields: ['browser', 'module', 'main'],
    alias: { '@': path.resolve(import.meta.dirname, './src') }
  },
  build: {
    minify: true,
    target: 'es2022'
  },
  optimizeDeps: {
    exclude: ['@animegarden/server', '@node-rs/jieba', '@node-rs/jieba-wasm32-wasi']
  },
  plugins: [
    Info({
      env: {
        /**
         * Keepshare id
         */
        KEEPSHARE_ID,
        /**
         * The host of app
         */
        APP_HOST,
        /**
         * The host of feed.xml
         */
        FEED_HOST,
        /**
         * The URL of API server
         */
        WEB_SERVER_URL
      },
      cloudflare: false
    }),
    Analytics({
      analytics: {
        umami: {
          src: UMAMI_HOST,
          id: UMAMI_ID,
          tag: getUmamiTag(process.env.VITE_WEB_RELEASE_DATE, process.env.VITE_WEB_COMMIT_SHA)
        }
        // plausible: {
        //   domain: PLAUSIBLE_HOST
        // },
        // clarity: {
        //   id: CLARITY
        // },
        // cloudflare: {
        //   beacon: CF_BEACON
        // }
      }
    }),
    UnoCSS(),
    tanstackStart(),
    viteReact(),
    Icons({ compiler: 'jsx', jsx: 'react' }),
    Inline(),
    {
      name: 'animegarden-web:agent-skills',
      apply: 'build',
      writeBundle(options) {
        const outDir = options.dir ? path.resolve(options.dir) : undefined;
        if (outDir?.endsWith(path.join('dist', 'client'))) {
          publishAgentSkills(outDir);
        }
      }
    },
    {
      name: 'animegarden-web:print',
      buildStart() {
        const symbol = '__PRINT_ANIMEGARDEN_WEB_ENV__';
        // @ts-expect-error
        if (!globalThis[symbol]) {
          // @ts-expect-error
          globalThis[symbol] = true;
          console.log(`  ${bold(green('➜'))}  ${bold('App')}:     ${cyan(APP_HOST)}`);
          console.log(`  ${bold(green('➜'))}  ${bold('Feed')}:    ${cyan(FEED_HOST)}`);
          console.log(`  ${bold(green('➜'))}  ${bold('Server')}:  ${cyan(WEB_SERVER_URL)}`);
        }
      }
    }
  ]
});
