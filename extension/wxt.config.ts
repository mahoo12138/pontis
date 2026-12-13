import { defineConfig } from 'wxt';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveBuildMetadata } from '../scripts/build-metadata.mjs';

const extensionRoot = dirname(fileURLToPath(import.meta.url));
const buildMetadata = resolveBuildMetadata({
  root: dirname(extensionRoot),
  version: JSON.parse(readFileSync(join(extensionRoot, 'package.json'), 'utf8')).version,
});

// E2E-only build switch (scripts/e2e-dual-profile.mjs sets these).
//
// Pairing asks Chrome for the server's host permission, and that grant bubble
// is browser UI: no automation can click it, so a clean-profile end-to-end run
// cannot get past pairing unless the origin is already in the manifest. The
// switch puts it in `host_permissions` for that one build and writes it to a
// separate directory, so `.output/chrome-mv3` — the artifact people load by hand
// and the one that ships — is never the permissive build.
const e2eOrigin = process.env.PONTIS_E2E_ORIGIN;

/**
 * New-tab takeover is a build choice, not a setting.
 *
 * `chrome_url_overrides` is read when the extension installs, and no API
 * changes it afterwards — so "use Pontis as my new tab" cannot be a toggle
 * inside the standard extension. It is a second artifact, built from the same
 * code and the same start-page component (start-page doc §9.1, §9.3).
 *
 * The default build drops the entrypoint entirely: a `newtab` directory left in
 * the source tree would make every ordinary upgrade of the sync extension start
 * owning the new tab, which is exactly what §9.2 forbids.
 */
const newtabBuild = process.env.PONTIS_NEWTAB === '1';

export default defineConfig({
  srcDir: 'src',
  // Separate output directories, so installing one never looks like an update
  // of the other and the two cannot overwrite each other's artifact.
  outDir: newtabBuild ? '.output-newtab' : e2eOrigin ? '.e2e-output' : '.output',
  modules: ['@wxt-dev/module-react'],
  // The release build names its own ZIP instead of inheriting
  // `{{name}}-{{version}}-{{browser}}`, which is derived from the package name
  // and so came out as `pontisextension-0.1.0-chrome.zip`. Staging has to open
  // a known path, and "glob the output dir and take the newest" silently ships
  // a stale or wrong-variant package (distribution doc §5).
  zip: {
    // Keep the existing Chromium archive name intact for release staging,
    // and emit distinct pontis-firefox-*.zip archives when targeting Firefox.
    artifactTemplate:
      process.env.PONTIS_BROWSER === 'firefox'
        ? newtabBuild
          ? 'pontis-firefox-newtab-{{version}}.zip'
          : 'pontis-firefox-{{version}}.zip'
        : newtabBuild
          ? 'pontis-chromium-newtab-{{version}}.zip'
          : 'pontis-chromium-{{version}}.zip',
    // Sources are only zipped for Firefox targets by default; a sources
    // archive is exactly the "extra file mixed into the release" staging is
    // told to refuse (doc §5 step 7).
    zipSources: false,
  },
  hooks: {
    'entrypoints:resolved'(_wxt, entrypoints) {
      if (newtabBuild) return;
      // The standard package ships neither the override page nor the start page
      // it renders. Dropping `newtab` alone would leave `start-page.html` in the
      // bundle with nothing linking to it — the settings tab that used to be the
      // only entry is hidden in this build — so an ordinary install would carry
      // a page it can never show.
      for (const name of ['newtab', 'start-page']) {
        const at = entrypoints.findIndex((e) => e.name === name);
        if (at >= 0) entrypoints.splice(at, 1);
      }
    },
    // The settings page says which of the two this build is. A reader cannot
    // tell from the icon, and §8.3 refuses a label that guesses.
    'vite:build:extendConfig'(_entrypoints, config) {
      config.define = {
        ...config.define,
        __PONTIS_NEWTAB_BUILD__: JSON.stringify(newtabBuild),
        __PONTIS_BUILD_METADATA__: JSON.stringify(buildMetadata),
      };
    },
    'build:done'(wxt) {
      // Included in the ZIP and compared by staging with the catalog identity.
      writeFileSync(join(wxt.config.outDir, 'pontis-build.json'), `${JSON.stringify(buildMetadata, null, 2)}\n`);
    },
  },
  manifest: ({ browser }) => ({
    name: e2eOrigin ? 'Pontis (E2E)' : newtabBuild ? 'Pontis (起始页)' : 'Pontis',
    description: 'Pontis self-hosted bookmark sync — browser replica',
    ...(browser === 'firefox'
      ? {
          browser_specific_settings: {
            gecko: {
              id: newtabBuild ? 'pontis-newtab@pontis.local' : 'pontis@pontis.local',
              strict_min_version: '128.0',
              data_collection_permissions: {
                required: ['none'],
              },
            },
          },
        }
      : {}),
    // `search` is here for one call: handing a typed query to the browser's
    // own default search provider. It is not a site-access permission, and the
    // start page asks for nothing else (§16.4).
    //
    // `tabs` is here for one reader: the activity tracker (core/activity) needs
    // the active tab's url/title to attribute dwell time. `idle` feeds it the
    // idle/locked signal so "the browser sat open all night" is not counted as
    // browsing. Neither permission grants site access — no host permission is
    // requested — and both only ever feed the local database; uploading is a
    // setting the person turns on themselves, and the payload is domain-level
    // aggregates, never a URL.
    permissions: ['bookmarks', 'storage', 'alarms', 'search', 'tabs', 'idle'],
    optional_host_permissions: ['http://*/*', 'https://*/*'],
    // `notifications` is OPTIONAL on purpose, and this is the whole answer to
    // "why does a bookmark tool want to show notifications": it is never part
    // of the install-time grant, a person who never sets a daily limit is
    // never asked for it, and the one runtime request happens inside the click
    // that adds the first limit — after the settings page has spelled out the
    // single purpose: a system notification when a host's day budget is
    // reached. It blocks no website, collects nothing, and reports nothing.
    optional_permissions: ['notifications'],
    ...(e2eOrigin ? { host_permissions: [e2eOrigin] } : {}),
  }),
});
