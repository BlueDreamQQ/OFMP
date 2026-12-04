/**
 * Build the portable desktop package without Emscripten and without
 * @electron/packager's zip extraction.
 *
 * Why this exists:
 *  - The compiled C++ geometry layer is committed under src/geometry-native/wasm/
 *    and is byte-identical to the artifact shipped in the released build, so
 *    re-running emsdk only costs a large download.
 *  - @electron/packager extracts the Electron archive with extract-zip, whose
 *    promise never settles on Node 26, so packaging silently stops after the
 *    first unpacked entry. fflate already ships with the app, so unpacking it
 *    here avoids the broken path.
 *
 * The produced tree mirrors `build-native-package.mjs`: the Electron
 * distribution, electron.exe renamed to OFMP.exe, win32 icon and version
 * metadata, and the runtime files under resources/app.
 *
 * Usage: node scripts/build/package-prebuilt.mjs [win32|linux] [stagingName]
 */
import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { unzipSync } from 'fflate';

const require = createRequire(import.meta.url);
const root = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));
process.chdir(root);

const platform = process.argv[2] || process.platform;
if (!['win32', 'linux'].includes(platform)) throw Error('Expected target platform win32 or linux');
const stagingName = process.argv[3] || 'native';
if (!/^[a-z0-9-]+$/.test(stagingName)) throw Error('Expected a staging directory name inside release/');
const arch = process.arch;

// 1. The wasm geometry layer must already be built and committed.
const geometryDir = 'src/geometry-native/wasm';
for (const artifact of [`${geometryDir}/geometry.wasm`, `${geometryDir}/geometry.mjs`]) await fs.access(artifact);
console.log('Using committed geometry artifacts:', `${geometryDir}/geometry.wasm`);

// 2. Same runtime file selection as build-native-package.mjs.
const { directories, files } = JSON.parse(await fs.readFile('scripts/build/runtime-exclusions.json', 'utf8'));
const excluded = new Set(files);
const runtimeModules = new Set(['geotiff', '@petamoriken', 'lerc', 'pako',
  'parse-headers', 'quick-lru', 'web-worker', 'xml-utils', 'zstddec']);
const allowed = new Set(['src', 'electron', 'assets', 'node_modules', 'index.html', 'package.json', 'LICENSE']);
const ignored = file => {
  const normalized = file.replaceAll('\\', '/').replace(/^\/+/, '');
  const [top, module] = normalized.split('/');
  return Boolean(normalized) && (!allowed.has(top) || excluded.has(normalized) ||
    (top === 'node_modules' && module && !runtimeModules.has(module)) ||
    directories.some(directory => normalized === directory || normalized.startsWith(directory + '/')));
};

// 3. Locate the Electron archive. A local cache hit avoids any download.
const pkg = JSON.parse(await fs.readFile('package.json', 'utf8'));
const electronVersion = JSON.parse(await fs.readFile('node_modules/electron/package.json', 'utf8')).version;
const zipName = `electron-v${electronVersion}-${platform}-${arch}.zip`;
let zipPath = process.env.ELECTRON_ZIP_DIR ? path.join(process.env.ELECTRON_ZIP_DIR, zipName) : null;
if (!zipPath && process.env.LOCALAPPDATA) {
  const cache = path.join(process.env.LOCALAPPDATA, 'electron/Cache');
  for (const entry of await fs.readdir(cache).catch(() => [])) {
    const candidate = path.join(cache, entry, zipName);
    if (await fs.access(candidate).then(() => true, () => false)) { zipPath = candidate; break; }
  }
}
if (!zipPath) {
  zipPath = path.join(process.env.OFMP_TMPDIR || root, zipName);
  console.log(`No cached ${zipName}; downloading it to`, zipPath);
  const response = await fetch(process.env.ELECTRON_MIRROR
    ? `${process.env.ELECTRON_MIRROR.replace(/\/+$/, '')}/v${electronVersion}/${zipName}`
    : `https://github.com/electron/electron/releases/download/v${electronVersion}/${zipName}`);
  if (!response.ok) throw Error(`Cannot download ${zipName}: ${response.status} ${response.statusText}`);
  await fs.writeFile(zipPath, Buffer.from(await response.arrayBuffer()));
}
console.log('Electron archive:', zipPath);

// 4. Unpack it ourselves. extract-zip never resolves on Node 26.
const archive = unzipSync(new Uint8Array(readFileSync(zipPath)));

const outputRoot = path.resolve(root, 'release', stagingName);
const appOutput = path.join(outputRoot, `OFMP-${platform}-${arch}`);
if (!appOutput.startsWith(root + path.sep)) throw Error('Build output must remain inside this project');

// Nothing can be running from a destination that does not exist yet.
const previousExe = path.join(appOutput, 'OFMP.exe');
if (platform === 'win32' && platform === process.platform) {
  const previous = await fs.access(previousExe).then(() => true, () => false);
  if (previous) {
    const { spawnSync } = await import('node:child_process');
    const query = spawnSync('powershell.exe', ['-NoProfile', '-Command',
      "@(Get-CimInstance Win32_Process -Filter \"Name='OFMP.exe'\" | Where-Object { $_.ExecutablePath -eq $env:OFMP_BUILD_TARGET }).Count"],
      { encoding: 'utf8', windowsHide: true, env: { ...process.env, OFMP_BUILD_TARGET: previousExe } });
    if (query.error) {
      // A restricted environment may forbid the query. Overwriting a running
      // executable fails loudly on Windows, so continue with a warning.
      console.warn('Could not check whether OFMP.exe is running:', query.error.code || query.error.message);
    } else if (query.status !== 0) {
      throw Error('Cannot verify whether the build destination is running; no files were replaced');
    } else if (Number(String(query.stdout).trim()) > 0) {
      throw Error('请先保存并退出 release/native 中的 OFMP，再重新打包。');
    }
  }
}

await fs.rm(appOutput, { recursive: true, force: true });
await fs.mkdir(appOutput, { recursive: true });
for (const [name, bytes] of Object.entries(archive)) {
  const target = path.join(appOutput, name);
  if (!target.startsWith(appOutput + path.sep) && target !== appOutput) throw Error('Archive entry escapes the output directory: ' + name);
  if (name.endsWith('/')) { await fs.mkdir(target, { recursive: true }); continue; }
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, bytes);
}
console.log('Unpacked', Object.keys(archive).length, 'entries into', appOutput);

// 5. Rename the launcher and drop the default app, as the packager does.
const electronExe = path.join(appOutput, 'electron.exe');
const appExe = path.join(appOutput, 'OFMP.exe');
if (platform === 'win32') {
  await fs.rename(electronExe, appExe);
}
await fs.rm(path.join(appOutput, 'resources', 'default_app.asar'), { force: true });

// 6. Copy the runtime files under resources/app. Each allowed top-level entry is
//    copied on its own: fs.cp refuses to copy a directory into itself, and the
//    output lives inside the project.
const resourcesApp = path.join(appOutput, 'resources', 'app');
await fs.mkdir(resourcesApp, { recursive: true });
const keep = source => {
  const relative = path.relative(root, source).replaceAll('\\', '/');
  if (!relative) return true;
  const [top] = relative.split('/');
  if (!allowed.has(top)) return false;
  return !ignored(relative);
};
for (const entry of ['src', 'electron', 'assets', 'index.html', 'package.json', 'LICENSE']) {
  const source = path.join(root, entry);
  if (!(await fs.access(source).then(() => true, () => false))) continue;
  await fs.cp(source, path.join(resourcesApp, entry), { recursive: true, filter: keep });
}
// The renderer uses vendored copies; only the main-process GeoTIFF chain needs npm modules.
for (const module of runtimeModules) {
  const source = path.join(root, 'node_modules', module);
  if (!(await fs.access(source).then(() => true, () => false))) continue;
  await fs.cp(source, path.join(resourcesApp, 'node_modules', module), { recursive: true });
}

// 7. Icon and version metadata, matching @electron/packager's win32 defaults.
if (platform === 'win32') {
  const resedit = await require('resedit/cjs').load();
  const exe = resedit.NtExecutable.from(readFileSync(appExe));
  const res = resedit.NtExecutableResource.from(exe);
  const iconPath = path.join(root, 'assets', 'ofmp.ico');
  if (await fs.access(iconPath).then(() => true, () => false)) {
    const groups = resedit.Resource.IconGroupEntry.fromEntries(res.entries);
    if (groups.length !== 1) throw Error('Failed to locate the existing icon group in OFMP.exe');
    const iconFile = resedit.Data.IconFile.from(readFileSync(iconPath));
    resedit.Resource.IconGroupEntry.replaceIconsForResource(res.entries, groups[0].id, groups[0].lang, iconFile.icons.map(item => item.data));
  }
  const versionInfo = resedit.Resource.VersionInfo.fromEntries(res.entries);
  if (versionInfo.length !== 1) throw Error('Failed to locate the existing version info in OFMP.exe');
  const version = pkg.version.split('.').map(Number);
  versionInfo[0].setFileVersion(...version);
  versionInfo[0].setProductVersion(...version);
  const [language] = versionInfo[0].getAllLanguagesForStringValues();
  versionInfo[0].setStringValues(language, {
    FileDescription: 'OFMP',
    InternalName: 'OFMP',
    OriginalFilename: 'OFMP.exe',
    ProductName: 'OFMP',
    FileVersion: pkg.version,
    ProductVersion: pkg.version,
  });
  versionInfo[0].outputToResourceEntries(res.entries);
  res.outputResource(exe);
  await fs.writeFile(appExe, Buffer.from(exe.generate()));
}

// 8. Trim Chromium locales the app never offers (it only ships Chinese and
//    English) and drop the team-facing extras next to the executable.
const keepLocales = new Set(['zh-CN.pak', 'zh-TW.pak', 'en-US.pak', 'en-GB.pak']);
const localesDir = path.join(appOutput, 'locales');
for (const file of await fs.readdir(localesDir).catch(() => [])) {
  if (!keepLocales.has(file)) await fs.rm(path.join(localesDir, file), { force: true });
}
for (const [source, target] of [
  ['docs/TEAM-GUIDE.md', 'README.md'],
  ['docs/QUICK-START.txt', 'README.txt'],
  ['scripts/build/diagnose.cmd', 'diagnose.cmd'],
  ['scripts/build/diagnose.ps1', 'diagnose.ps1'],
  ['scripts/build/Start-OFMP.cmd', 'Start-OFMP.cmd'],
]) {
  await fs.copyFile(path.join(root, source), path.join(appOutput, target)).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    console.warn('missing optional file:', source);
  });
}

const size = (await fs.stat(appExe)).size;
console.log(`Build completed: ${appExe} (${(size / 1048576).toFixed(1)} MB)`);
console.log('Electron version:', electronVersion);
