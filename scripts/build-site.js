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
 *   node scripts/build-site.js --check-lb <dir> --region <region>
 *     Checks the load balancer adds those headers: <dir>/<backend>.json is `gcloud compute backend-buckets describe`
 *     (or backend-services, for rektbull-api) --format=json for each backend. And that rektbull-api's backends are
 *     serverless NEGs in <region> for the Cloud Run service rektbull-api, the one this build deploys:
 *     <dir>/negs/*.json is `gcloud compute network-endpoint-groups describe` --format=json for each. Fails, naming
 *     what's missing or different; CI runs it before it deploys the API or uploads the pages.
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

function checkLb(dir, region) {
  if (!region || !/^[a-z]+-[a-z]+[0-9]+$/.test(region)) throw new Error('--region <region> (the build\'s _REGION) is needed');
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
  wrong.push(...apiBackends(dir, region));
  if (wrong.length) throw new Error(`the load balancer isn't as built (docs/DEPLOY.md, "Hosting"; node scripts/build-site.js --lb-commands):\n  ${wrong.join('\n  ')}`);
  console.log(`the load balancer adds the headers the site was built for, and sends the API to rektbull-api in ${region}`);
}

// The API the pages reach must be the one this build deploys: every backend of rektbull-api a serverless NEG in the
// build's region for the Cloud Run service rektbull-api. Otherwise the pages would go live against another region's.
function apiBackends(dir, region) {
  const file = path.join(dir, 'rektbull-api.json');
  if (!fs.existsSync(file)) return [];
  const inRegion = url => typeof url === 'string' && url.includes(`/regions/${region}/`);
  const groups = (JSON.parse(fs.readFileSync(file, 'utf8')).backends || []).map(b => b.group);
  if (!groups.length) return ['rektbull-api: no backends'];
  const wrong = groups.filter(g => !inRegion(g) || !/\/networkEndpointGroups\//.test(g)).map(g => `rektbull-api: backend ${g} isn't a network endpoint group in ${region}`);
  const negDir = path.join(dir, 'negs');
  const negs = fs.existsSync(negDir) ? fs.readdirSync(negDir).filter(f => f.endsWith('.json')).map(f => JSON.parse(fs.readFileSync(path.join(negDir, f), 'utf8'))) : [];
  for (const g of groups) {
    const neg = negs.find(n => n.selfLink === g);
    if (!neg) { wrong.push(`rektbull-api: backend ${g} not read`); continue; }
    const negRegion = String(neg.region || '').split('/').pop() || 'no region';
    if (neg.networkEndpointType !== 'SERVERLESS' || negRegion !== region || (neg.cloudRun || {}).service !== 'rektbull-api') {
      wrong.push(`rektbull-api: backend ${g} is ${neg.networkEndpointType || 'unknown'} in ${negRegion} for ${(neg.cloudRun || {}).service || 'no Cloud Run service'}, not serverless for rektbull-api in ${region}`);
    }
  }
  return wrong;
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
  else if (arg('check-lb')) checkLb(arg('check-lb'), arg('region'));
  else build();
} catch (err) { console.error(`build-site: ${err.message}`); process.exit(1); }
