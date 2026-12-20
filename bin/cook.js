#!/usr/bin/env node

import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createRequire } from 'node:module';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);
const pkg = require('../package.json');

const buildScript = path.resolve(__dirname, '..', 'scripts', 'build.js');
const devScript = path.resolve(__dirname, '..', 'scripts', 'dev.js');

const [,, command, ...args] = process.argv;

function showHelp() {
  console.log(`
cook-ssg v${pkg.version} — Static site generation the web platform way

Usage:
  cook build          Build the site (production)
  cook dev            Build + live-reload dev server
  cook dev --port N   Dev server on a custom port (default: 3000)
  cook check-layouts  Check src/layouts and src/includes against the layout format
  cook notes          Notes archive: import-twitter / import-mastodon <export folder>, sync, media
  cook --help         Show this help
  cook --version      Show version
`);
}

switch (command) {
  case 'build': {
    const env = { ...process.env, NODE_ENV: process.env.NODE_ENV || 'production' };
    execSync(`node "${buildScript}"`, { stdio: 'inherit', env });
    break;
  }

  case 'dev': {
    // Parse --port flag
    const portIdx = args.indexOf('--port');
    const port = portIdx !== -1 ? args[portIdx + 1] : undefined;
    const env = { ...process.env, NODE_ENV: 'development' };
    if (port) env.COOK_DEV_PORT = port;

    // Run build first, then start dev server
    execSync(`node "${buildScript}"`, { stdio: 'inherit', env });
    execSync(`node "${devScript}"`, { stdio: 'inherit', env });
    break;
  }

  case 'check-layouts': {
    const { listLayouts } = await import('../scripts/layouts.js');
    const { layouts, includes, problems } = await listLayouts(process.cwd());
    let failed = false;
    for (const { file, line, message } of problems) {
      failed = true;
      console.log(`${file}:${line}: ${message}`);
    }
    const report = (dir, items) => {
      for (const item of items) {
        for (const { line, message } of item.problems) {
          failed = true;
          console.log(`src/${dir}/${item.file}:${line}: ${message}`);
        }
      }
    };
    report('layouts', layouts);
    report('includes', includes);
    const plain = layouts.filter(l => l.kind === 'plain').length
      + includes.filter(i => !i.ok && i.problems.length === 0).length;
    const editable = layouts.filter(l => l.editable).length;
    const withProblems = [...layouts, ...includes].filter(i => i.problems.length > 0).length;
    console.log(`${layouts.length} layouts, ${includes.length} includes: ${editable} editable, ${plain} plain, ${withProblems} with problems`);
    process.exit(failed ? 1 : 0);
  }

  case 'notes': {
    const [sub, dir] = args;
    if (sub === 'sync') {
      try {
        const { syncNotes } = await import('../scripts/social/notes/bluesky.js');
        const results = await syncNotes(process.cwd());
        if (results.length === 0) console.log('No Bluesky account is marked "archive": true in config/social.json; nothing to sync.');
        for (const r of results) {
          const who = r.handle ? `${r.handle}: ` : '';
          if (!r.skipped || typeof r.skipped === 'number') {
            const sentNote = r.skipped > 0 ? `, ${r.skipped} skipped (sent from your site)` : '';
            console.log(`${who}${r.added} added, ${r.updated} updated, ${r.removed} removed${sentNote}`);
          }
          if (r.warning) console.log(`${who}${r.warning}`);
        }
      } catch (err) {
        console.log(`Notes sync skipped: ${err.message}`);
      }
      break;
    }
    if (sub === 'media') {
      const rest = args.slice(1);
      const usage = rest[0] === 'upload'
        ? 'Usage: cook notes media upload --bucket <name>'
        : 'Usage: cook notes media [--mastodon <export folder>] [--twitter <export folder>]';
      const flag = (name) => {
        const i = rest.indexOf(name);
        return i === -1 ? undefined : rest[i + 1];
      };
      const upload = rest[0] === 'upload';
      const known = upload ? ['--bucket'] : ['--mastodon', '--twitter'];
      const flags = upload ? rest.slice(1) : rest;
      const bad = flags.length % 2 !== 0 || flags.some((a, i) => (i % 2 === 0 ? !known.includes(a) : a.startsWith('--')));
      if (bad || (upload && !flag('--bucket'))) {
        console.error(usage);
        process.exit(1);
      }
      try {
        const media = await import('../scripts/social/notes/media.js');
        const log = (line) => console.log(line);
        if (upload) {
          const { uploaded, failed } = await media.uploadNotesMedia(process.cwd(), { bucket: flag('--bucket'), log });
          console.log(`${uploaded.length} uploaded, ${failed.length} failed`);
          if (failed.length > 0 && uploaded.length === 0) process.exit(1);
        } else {
          const abs = (d) => (d ? path.resolve(d) : undefined);
          const { added, skipped } = await media.collectNotesMedia(process.cwd(), {
            mastodon: abs(flag('--mastodon')), twitter: abs(flag('--twitter')), log,
          });
          console.log(`${added} added, ${skipped.length} skipped`);
        }
      } catch (err) {
        console.error(err.message);
        process.exit(1);
      }
      break;
    }
    if (sub !== 'import-twitter' && sub !== 'import-mastodon') {
      console.log(`
Usage:

  cook notes import-twitter <export folder>   Add your Twitter export's posts to data/notes
  cook notes import-mastodon <export folder>  Add your Mastodon export's posts to data/notes
  cook notes sync                             Keep your archived Bluesky posts up to date
  cook notes media [--mastodon <folder>] [--twitter <folder>]
                                              Copy your notes' photos, GIFs and videos into .notes-media
  cook notes media upload --bucket <name>     Send the copied files to your R2 bucket
`);
      process.exit(sub === undefined ? 0 : 1);
    }
    if (!dir) {
      console.error(`Usage: cook notes ${sub} <export folder>`);
      process.exit(1);
    }
    try {
      const { added, total, skipped } = sub === 'import-mastodon'
        ? (await import('../scripts/social/notes/mastodon.js')).importMastodon(process.cwd(), path.resolve(dir))
        : (await import('../scripts/social/notes/twitter.js')).importTwitter(process.cwd(), path.resolve(dir));
      const years = Object.keys(added).sort();
      for (const year of years) console.log(`${year}: ${added[year]} added`);
      if (years.length === 0) console.log('Nothing new to add.');
      console.log(`${total} notes in the archive`);
      if (skipped.length > 0) {
        console.log(`${skipped.length} skipped:`);
        for (const { id, why } of skipped) console.log(`  ${id}: ${why}`);
      }
    } catch (err) {
      console.error(err.message);
      process.exit(1);
    }
    break;
  }

  case '--version':
  case '-v':
    console.log(pkg.version);
    break;

  case '--help':
  case '-h':
  case undefined:
    showHelp();
    break;

  default:
    console.error(`Unknown command: ${command}`);
    showHelp();
    process.exit(1);
}
