#!/usr/bin/env node
/**
 * The site for the bucket (docs/DEPLOY.md, "Hosting"; src/pages/site.js).
 *
 *   node scripts/build-site.js --build <commit> --out dist/site
 *     Builds the pages, their scripts and stylesheet under /b/<build>/, and the signing guard's pins, from the
 *     repository and the committed public settings (deploy/public-settings.json), never from a running service.
 *     Writes four folders, uploaded in this order (cloudbuild.yaml), each with its own headers:
 *       assets  b/<build>/…   kept for good (public, max-age=31536000, immutable); old builds are never deleted
 *       files   icons, images, the manifest, robots.txt (10 minutes)
 *       worker  sw.js, the service worker (it must sit at the root; no-cache)
 *       pages   index.html, 404.html and each page at its address, no extension (text/html, no-cache): last
 *     and headers.json, what the load balancer must add to each backend's responses.
 *
 *   node scripts/build-site.js --check-lb <dir>
 *     Checks the load balancer adds those headers: <dir>/<backend>.json is `gcloud compute backend-buckets describe`
 *     (or backend-services, for rektbull-api) --format=json for each backend. Fails, naming what's missing or
 *     different; CI runs it before it uploads the pages.
 *
 *   node scripts/build-site.js --lb-commands
 *     Prints the gcloud commands that set them (docs/DEPLOY.md, "Hosting").
 */
const fs = require('fs');
const path = require('path');
const site = require('../src/pages/site');

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : null;
}
const isApi = name => name === 'rektbull-api';
const parse = h => { const i = h.indexOf(':'); return [h.slice(0, i).trim().toLowerCase(), h.slice(i + 1).trim()]; };

function build() {
  const id = arg('build');
  const out = path.resolve(arg('out') || 'dist/site');
  if (!id || !/^[a-z0-9]{6,40}$/.test(id)) throw new Error('--build <commit> (6 to 40 lowercase letters and digits) is needed');
  const built = site.withSettings(site.committed(), e => site.build({ e, id }));
  fs.rmSync(out, { recursive: true, force: true });
  const groups = { asset: 'assets', file: 'files', page: 'pages' };
  const counts = { assets: 0, files: 0, pages: 0 };
  for (const [name, f] of built.files) {
    const file = path.join(out, name === 'sw.js' ? 'worker' : groups[f.kind], name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, f.body);
    counts[groups[f.kind]] += 1;
  }
  fs.writeFileSync(path.join(out, 'headers.json'), JSON.stringify(site.LB_HEADERS, null, 2));
  console.log(`built ${built.id}: ${counts.assets} files under ${built.prefix}/, ${counts.files} others, ${counts.pages} pages, in ${out}`);
}

function checkLb(dir) {
  const wrong = [];
  for (const [name, want] of Object.entries(site.LB_HEADERS)) {
    const file = path.join(dir, `${name}.json`);
    if (!fs.existsSync(file)) { wrong.push(`${name}: not read`); continue; }
    const have = new Map((JSON.parse(fs.readFileSync(file, 'utf8')).customResponseHeaders || []).map(parse));
    for (const [k, v] of want.map(parse)) {
      if (!have.has(k)) wrong.push(`${name}: no ${k}`);
      else if (have.get(k) !== v) wrong.push(`${name}: ${k} is "${have.get(k)}", not "${v}"`);
    }
  }
  if (wrong.length) throw new Error(`the load balancer's headers aren't as built (docs/DEPLOY.md, "Hosting"; node scripts/build-site.js --lb-commands):\n  ${wrong.join('\n  ')}`);
  console.log('the load balancer adds the headers the site was built for');
}

function lbCommands() {
  const q = s => `'${s.replace(/'/g, "'\\''")}'`;
  for (const [name, headers] of Object.entries(site.LB_HEADERS)) {
    console.log(`gcloud compute ${isApi(name) ? 'backend-services' : 'backend-buckets'} update ${name}${isApi(name) ? ' --global' : ''} \\`);
    console.log(headers.map(h => `  --custom-response-header=${q(h)}`).join(' \\\n'));
  }
}

try {
  if (process.argv.includes('--lb-commands')) lbCommands();
  else if (arg('check-lb')) checkLb(arg('check-lb'));
  else build();
} catch (err) { console.error(`build-site: ${err.message}`); process.exit(1); }
