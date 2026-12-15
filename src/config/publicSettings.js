/**
 * The committed public settings (deploy/public-settings.json): what the site and its signing guard are built from
 * (docs/DEPLOY.md, "Hosting"). The image carries the file, and in production the server fills each of these settings
 * the service doesn't set itself from it before reading its config (src/server.js), so a change to one is a commit and
 * a deploy: the image and its settings arrive together, on one revision. A service that sets one to another value
 * refuses to start (src/pages/site.js, checkSettings).
 */
const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, '..', '..', 'deploy', 'public-settings.json');

/** Name → value, its notes and empty (unset) values left out. */
function read(file = FILE) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  return Object.fromEntries(Object.entries(raw).filter(([k, v]) => /^[A-Z][A-Z0-9_]*$/.test(k) && v !== '').map(([k, v]) => [k, String(v)]));
}

/** Sets each committed setting `target` (process.env) leaves unset or empty; never changes one it sets. */
function fill(target, file = FILE) {
  for (const [k, v] of Object.entries(read(file))) if (target[k] === undefined || target[k] === '') target[k] = v;
  return target;
}

module.exports = { FILE, read, fill };
