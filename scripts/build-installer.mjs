#!/usr/bin/env node
// Builds dist/Nicely-Bridge-<version>.pkg: a one-file macOS installer for the
// bridge, with its own Node runtime, for one user (no admin password).
//
//   node scripts/build-installer.mjs                  arm64 + Intel in one package
//   node scripts/build-installer.mjs --arch arm64     Apple silicon only (smaller)
//   node scripts/build-installer.mjs --node v22.23.5  a fixed Node version
//
// What it does:
//   1. Finds the newest Node 22 LTS on nodejs.org (or uses --node).
//   2. Downloads node-<v>-darwin-<arch>.tar.gz (cached in dist/.cache), checks
//      its SHA-256 against nodejs.org's SHASUMS256.txt, and takes only bin/node.
//      Also checks the binary's chip and its Apple code signature.
//   3. Lays out a scripts-only component package: postinstall, postinstall.js
//      and payload/ (bridge, node-<arch>, uninstaller, README, LICENSE).
//   4. pkgbuild --nopayload, then sets auth="none" in PackageInfo (no admin
//      password), then productbuild with a distribution that allows only
//      "Install for me only" (enable_currentUserHome).
// The package is not signed (no Apple Developer ID yet). See README "Install".
// The staging folder is left in the system temp folder (printed at the end).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const IDENTIFIER = 'com.nicely.bridge';
const DIST = 'https://nodejs.org/dist';
const NODE_TEAM = 'HX7739G8FX';
const ARCH_INFO = { arm64: { lipo: 'arm64', host: 'arm64' }, x64: { lipo: 'x86_64', host: 'x86_64' } };

// ---------- pure helpers (unit tested) ----------

// Newest LTS release of one major line from nodejs.org/dist/index.json.
export function pickLts(index, major = 22) {
  const list = Array.isArray(index) ? index : [];
  const hit = list.find((r) => r && typeof r.version === 'string' && r.version.startsWith(`v${major}.`) && r.lts);
  if (!hit) throw new Error(`No Node ${major} LTS release found in index.json`);
  if (!/^v\d+\.\d+\.\d+$/.test(hit.version)) throw new Error(`Odd version string: ${hit.version}`);
  return hit.version;
}

// The SHA-256 for one file name from SHASUMS256.txt, or throws.
export function shaFor(shasums, file) {
  const hits = String(shasums)
    .split('\n')
    .map((l) => l.trim().match(/^([0-9a-f]{64})\s+\*?(\S+)$/))
    .filter((m) => m && m[2] === file);
  if (hits.length !== 1) throw new Error(`SHASUMS256.txt has ${hits.length} lines for ${file}`);
  return hits[0][1];
}

export function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function tarballName(version, arch) {
  return `node-${version}-darwin-${arch}.tar.gz`;
}

const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// Only "Install for me only": no admin password, files in the user's home.
export function distributionXml({ version, archs, componentFile }) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('bad version');
  const hosts = archs.map((a) => ARCH_INFO[a].host).join(',');
  return `<?xml version="1.0" encoding="utf-8"?>
<installer-gui-script minSpecVersion="2">
    <title>Nicely Bridge</title>
    <welcome file="welcome.html" mime-type="text/html"/>
    <conclusion file="conclusion.html" mime-type="text/html"/>
    <options customize="never" require-scripts="true" hostArchitectures="${xml(hosts)}"/>
    <domains enable_anywhere="false" enable_currentUserHome="true" enable_localSystem="false"/>
    <volume-check>
        <allowed-os-versions><os-version min="11.0"/></allowed-os-versions>
    </volume-check>
    <choices-outline>
        <line choice="default"><line choice="${IDENTIFIER}"/></line>
    </choices-outline>
    <choice id="default"/>
    <choice id="${IDENTIFIER}" visible="false"><pkg-ref id="${IDENTIFIER}"/></choice>
    <pkg-ref id="${IDENTIFIER}" version="${xml(version)}" onConclusion="none">#${xml(componentFile)}</pkg-ref>
</installer-gui-script>
`;
}

// pkgbuild always writes auth="root" (asks for an admin password). This
// package writes only into the user's home, so it needs none.
export function patchAuth(packageInfo) {
  const n = (packageInfo.match(/\bauth="root"/g) || []).length;
  if (n !== 1) throw new Error(`PackageInfo: expected one auth="root", found ${n}`);
  return packageInfo.replace(/\bauth="root"/, 'auth="none"');
}

// ---------- build steps ----------

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts });
}

async function fetchBuf(url) {
  const r = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(300000) });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
}

function parseArgs(argv) {
  const o = { arch: 'both', node: '', out: path.join(ROOT, 'dist') };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--arch') o.arch = argv[++i];
    else if (a === '--node') o.node = argv[++i];
    else if (a === '--out') o.out = path.resolve(argv[++i]);
    else if (a === '--help' || a === '-h') o.help = true;
    else throw new Error(`Unknown option ${a}`);
  }
  if (!['both', 'arm64', 'x64'].includes(o.arch)) throw new Error('--arch must be both, arm64 or x64');
  if (o.node && !/^v22\.\d+\.\d+$/.test(o.node)) throw new Error('--node must look like v22.x.y');
  return o;
}

// Download (or reuse from the cache), verify, extract bin/node, check it.
async function nodeBinary({ version, arch, shasums, cache, work, log }) {
  const file = tarballName(version, arch);
  const want = shaFor(shasums, file);
  fs.mkdirSync(cache, { recursive: true });
  const cached = path.join(cache, file);
  let buf = fs.existsSync(cached) ? fs.readFileSync(cached) : null;
  if (!buf || sha256(buf) !== want) {
    log(`Downloading ${DIST}/${version}/${file}`);
    buf = await fetchBuf(`${DIST}/${version}/${file}`);
  } else log(`Using cached ${file}`);
  const got = sha256(buf);
  if (got !== want) throw new Error(`Checksum mismatch for ${file}: got ${got}, SHASUMS256.txt says ${want}. Not used.`);
  fs.writeFileSync(cached, buf);
  log(`SHA-256 OK ${file} ${got}`);

  const into = path.join(work, `node-${arch}`);
  fs.mkdirSync(into, { recursive: true });
  const inner = `node-${version}-darwin-${arch}/bin/node`;
  run('/usr/bin/tar', ['-xzf', cached, '-C', into, inner]);
  const bin = path.join(into, inner);
  const archs = run('/usr/bin/lipo', ['-archs', bin]).trim();
  if (archs !== ARCH_INFO[arch].lipo) throw new Error(`${file}: bin/node is for "${archs}", expected ${ARCH_INFO[arch].lipo}`);
  // Signed by the Node.js Foundation's Developer ID (team HX7739G8FX), anchored in Apple's CA.
  run('/usr/bin/codesign', ['--verify', '--strict', `-R=anchor apple generic and certificate leaf[subject.OU] = "${NODE_TEAM}"`, bin]);
  // codesign -dvv prints its details on stderr.
  const d = spawnSync('/usr/bin/codesign', ['-dvv', bin], { encoding: 'utf8' });
  const info = `${d.stdout || ''}${d.stderr || ''}`;
  const authority = (info.match(/^Authority=(Developer ID Application:[^\n]+)$/m) || [])[1] || '';
  const team = (info.match(/^TeamIdentifier=(\S+)$/m) || [])[1] || '';
  if (!/Node\.js Foundation/.test(authority)) throw new Error(`${file}: bin/node is not signed by the Node.js Foundation (${authority || 'no Developer ID'})`);
  log(`Signature OK: ${authority} (team ${team})`);
  return { bin, sha: sha256(fs.readFileSync(bin)), size: fs.statSync(bin).size, authority, team };
}

export async function build(argv = process.argv.slice(2), log = (l) => console.log(l)) {
  const o = parseArgs(argv);
  if (o.help) {
    log('Usage: node scripts/build-installer.mjs [--arch both|arm64|x64] [--node v22.x.y] [--out dist]');
    return null;
  }
  for (const t of ['/usr/bin/pkgbuild', '/usr/bin/productbuild', '/usr/sbin/pkgutil', '/usr/bin/lipo', '/usr/bin/codesign']) {
    if (!fs.existsSync(t)) throw new Error(`${t} is missing (macOS developer tools).`);
  }
  const pkgJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const version = pkgJson.version;
  const serverSrc = fs.readFileSync(path.join(ROOT, 'bridge', 'server.js'), 'utf8');
  const sv = (serverSrc.match(/const VERSION = '([^']+)'/) || [])[1];
  if (sv !== version) throw new Error(`package.json version ${version} and bridge VERSION ${sv} differ`);

  const nodeVersion = o.node || pickLts(JSON.parse((await fetchBuf(`${DIST}/index.json`)).toString('utf8')), 22);
  log(`Node ${nodeVersion} (Node 22 LTS)`);
  const shasums = (await fetchBuf(`${DIST}/${nodeVersion}/SHASUMS256.txt`)).toString('utf8');
  const archs = o.arch === 'both' ? ['arm64', 'x64'] : [o.arch];

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'nicely-pkg-'));
  const scripts = path.join(work, 'scripts');
  const payload = path.join(scripts, 'payload');
  fs.mkdirSync(path.join(payload, 'runtime'), { recursive: true });
  const nodes = {};
  for (const arch of archs) {
    const n = await nodeBinary({ version: nodeVersion, arch, shasums, cache: path.join(o.out, '.cache', 'node'), work, log });
    fs.copyFileSync(n.bin, path.join(payload, 'runtime', `node-${arch}`));
    fs.chmodSync(path.join(payload, 'runtime', `node-${arch}`), 0o755);
    nodes[arch] = n;
  }
  // The bridge itself (no tests, no extension, no docs).
  fs.cpSync(path.join(ROOT, 'bridge'), path.join(payload, 'bridge'), { recursive: true, filter: (src) => !/(^|\/)\.DS_Store$/.test(src) });
  for (const f of ['Uninstall Nicely Bridge.command', 'README.txt']) fs.copyFileSync(path.join(ROOT, 'installer', f), path.join(payload, f));
  fs.chmodSync(path.join(payload, 'Uninstall Nicely Bridge.command'), 0o755);
  fs.copyFileSync(path.join(ROOT, 'LICENSE'), path.join(payload, 'LICENSE'));
  fs.writeFileSync(path.join(payload, 'VERSION'), `${version}\nnode ${nodeVersion}\n`);
  fs.copyFileSync(path.join(ROOT, 'installer', 'postinstall'), path.join(scripts, 'postinstall'));
  fs.chmodSync(path.join(scripts, 'postinstall'), 0o755);
  fs.copyFileSync(path.join(ROOT, 'installer', 'postinstall.js'), path.join(scripts, 'postinstall.js'));

  // Component package: scripts only, then no admin password.
  const componentFile = 'nicely-bridge.pkg';
  const raw = path.join(work, 'component-raw.pkg');
  // Drop extended attributes so pkgbuild adds no AppleDouble "._" files.
  // macOS keeps com.apple.provenance on files made by this process, so some
  // "._" files can stay; postinstall.js skips them when it copies.
  try {
    run('/usr/bin/xattr', ['-cr', scripts]);
  } catch {}
  run('/usr/bin/pkgbuild', ['--nopayload', '--scripts', scripts, '--identifier', IDENTIFIER, '--version', version, raw], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
  const expanded = path.join(work, 'component-expanded');
  run('/usr/sbin/pkgutil', ['--expand', raw, expanded]);
  const infoPath = path.join(expanded, 'PackageInfo');
  fs.writeFileSync(infoPath, patchAuth(fs.readFileSync(infoPath, 'utf8')));
  const pkgDir = path.join(work, 'packages');
  fs.mkdirSync(pkgDir);
  run('/usr/sbin/pkgutil', ['--flatten', expanded, path.join(pkgDir, componentFile)], { env: { ...process.env, COPYFILE_DISABLE: '1' } });

  // Product archive.
  const distXml = path.join(work, 'distribution.xml');
  fs.writeFileSync(distXml, distributionXml({ version, archs, componentFile }));
  fs.mkdirSync(o.out, { recursive: true });
  const outName = `Nicely-Bridge-${version}${o.arch === 'both' ? '' : `-${o.arch}`}.pkg`;
  const out = path.join(o.out, outName);
  const tmpOut = path.join(work, outName);
  run('/usr/bin/productbuild', ['--distribution', distXml, '--resources', path.join(ROOT, 'installer', 'resources'), '--package-path', pkgDir, tmpOut]);
  fs.renameSync(tmpOut, out);

  const pkgSha = sha256(fs.readFileSync(out));
  fs.writeFileSync(`${out}.sha256`, `${pkgSha}  ${outName}\n`);
  const size = fs.statSync(out).size;
  log(`Wrote ${out}`);
  log(`  size ${(size / 1e6).toFixed(1)} MB, SHA-256 ${pkgSha}`);
  for (const a of archs) log(`  node-${a}: ${nodeVersion}, ${(nodes[a].size / 1e6).toFixed(1)} MB, SHA-256 ${nodes[a].sha}`);
  log(`  unsigned (no Apple Developer ID). Staging folder left at ${work}`);
  return { out, size, sha256: pkgSha, nodeVersion, archs, nodes, work };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  build().catch((e) => {
    console.error(`Build failed: ${e.message}`);
    process.exit(1);
  });
}
