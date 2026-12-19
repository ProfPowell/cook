/**
 * @file syndication.js
 * @description Read data/syndication.json, the list of Bluesky posts the site
 * itself sent. Cook leaves those posts out of the notes archive so a post never
 * shows twice. Node only.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * @param {string} rootDir
 * @returns {Set<string>} every `uri` under `bluesky`; empty when the file is missing
 * @throws {Error} `Could not read data/syndication.json: <reason>` when it is not valid JSON
 */
export function readSyndicatedUris(rootDir) {
  let text;
  try {
    text = readFileSync(join(rootDir, 'data', 'syndication.json'), 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return new Set();
    throw new Error(`Could not read data/syndication.json: ${err.message}`);
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new Error(`Could not read data/syndication.json: ${err.message}`);
  }
  const list = data && Array.isArray(data.bluesky) ? data.bluesky : [];
  return new Set(list.map((e) => e && e.uri).filter((u) => typeof u === 'string' && u));
}
