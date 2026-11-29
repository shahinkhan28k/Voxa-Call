import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const ANDROID_DIR = path.resolve(ROOT, 'android-source');
const ASSETS_WWW_DIR = path.resolve(ANDROID_DIR, 'app', 'src', 'main', 'assets', 'www');
const DIST_DIR = path.resolve(ROOT, 'dist');
const RELEASES_DIR = path.resolve(ROOT, 'android-releases');
const PARTS_DIR = path.resolve(RELEASES_DIR, 'parts');
const DATA_DIR = path.resolve(ROOT, '.data');
const KEYSTORE_PATH = path.resolve(DATA_DIR, 'voxa-android-signing-release.jks');
const PASS_PATH = path.resolve(DATA_DIR, 'voxa-android-signing-pass.txt');
const BUILD_INFO_PATH = path.resolve(RELEASES_DIR, 'build-info.json');
const VERSION_PROPS_PATH = path.resolve(ANDROID_DIR, 'version.properties');
const TWA_MANIFEST_PATH = path.resolve(ANDROID_DIR, 'twa-manifest.json');
const KEYSTORE_PROPS_PATH = path.resolve(ANDROID_DIR, 'keystore.properties');
const LOCAL_PROPS_PATH = path.resolve(ANDROID_DIR, 'local.properties');
const ASSETLINKS_PATH = path.resolve(ROOT, 'public', '.well-known', 'assetlinks.json');

const CHUNK_SIZE_BYTES = 1_700_000;
const BASE_VERSION_CODE_1_5 = 25;
const force = process.argv.includes('--force');

function findTool(candidates) {
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return null;
}

function resolveToolchain() {
  const sdkDir =
    findTool([process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT, '/opt/android-sdk']) || '';
  const gradleBin =
    findTool(['/opt/gradle/gradle-8.10.2/bin/gradle', '/usr/local/bin/gradle', '/usr/bin/gradle']) ||
    '';
  const javaHome =
    findTool([
      process.env.JAVA_HOME,
      '/usr/lib/jvm/java-17-openjdk-amd64',
      '/usr/lib/jvm/java-17-openjdk',
    ]) || '';

  if (!sdkDir || !gradleBin || !javaHome) {
    return null;
  }
  return { sdkDir, gradleBin, javaHome };
}

function hashFile(filePath, hash) {
  if (!fs.existsSync(filePath)) return;
  hash.update(filePath + ':');
  hash.update(fs.readFileSync(filePath));
}

function hashDir(
  dirPath,
  hash,
  ignoreNames = new Set(['node_modules', 'dist', '.gradle', 'build', 'www'])
) {
  if (!fs.existsSync(dirPath)) return;
  const entries = fs.readdirSync(dirPath, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name)
  );
  for (const entry of entries) {
    if (ignoreNames.has(entry.name)) continue;
    const full = path.resolve(dirPath, entry.name);
    if (entry.isDirectory()) {
      hashDir(full, hash, ignoreNames);
    } else if (entry.isFile()) {
      if (
        entry.name === 'version.properties' ||
        entry.name === 'keystore.properties' ||
        entry.name === 'local.properties'
      ) {
        continue;
      }
      hashFile(full, hash);
    }
  }
}

function computeWebsiteFingerprint() {
  const hash = crypto.createHash('sha256');
  hashFile(path.resolve(ROOT, 'index.html'), hash);
  hashFile(path.resolve(ROOT, 'package.json'), hash);
  hashFile(path.resolve(ROOT, 'firebase-applet-config.json'), hash);
  hashDir(path.resolve(ROOT, 'src'), hash);
  hashDir(path.resolve(ANDROID_DIR, 'app', 'src'), hash);
  hashFile(path.resolve(ANDROID_DIR, 'app', 'build.gradle.kts'), hash);
  return hash.digest('hex').slice(0, 16);
}

function readVersionProps() {
  const result = { versionCode: BASE_VERSION_CODE_1_5, versionName: '1.5.0', websiteHash: '' };
  if (!fs.existsSync(VERSION_PROPS_PATH)) return result;
  const lines = fs.readFileSync(VERSION_PROPS_PATH, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const [k, v] = line.split('=');
    if (!k || v === undefined) continue;
    if (k.trim() === 'VERSION_CODE') result.versionCode = Number(v.trim()) || BASE_VERSION_CODE_1_5;
    if (k.trim() === 'VERSION_NAME') result.versionName = v.trim() || '1.5.0';
    if (k.trim() === 'WEBSITE_HASH') result.websiteHash = v.trim();
  }
  return result;
}

function syncDistToAssets() {
  if (force || !fs.existsSync(path.resolve(DIST_DIR, 'index.html'))) {
    console.log('[build-android] Building fresh web bundle (vite build)...');
    execFileSync(path.resolve(ROOT, 'node_modules', '.bin', 'vite'), ['build'], {
      cwd: ROOT,
      stdio: 'inherit',
    });
  }

  fs.rmSync(ASSETS_WWW_DIR, { recursive: true, force: true });
  fs.mkdirSync(ASSETS_WWW_DIR, { recursive: true });

  const copyFiltered = (srcDir, destDir) => {
    const entries = fs.readdirSync(srcDir, { withFileTypes: true });
    for (const entry of entries) {
      const srcPath = path.resolve(srcDir, entry.name);
      const destPath = path.resolve(destDir, entry.name);
      const rel = path.relative(DIST_DIR, srcPath).replace(/\\/g, '/');

      if (
        rel === 'assets/aistudio' ||
        rel.startsWith('assets/aistudio/') ||
        rel === '.well-known' ||
        rel.startsWith('.well-known/') ||
        rel === 'sw.js' ||
        rel === 'registerSW.js' ||
        /^workbox-.*\.js$/.test(entry.name)
      ) {
        continue;
      }

      if (entry.isDirectory()) {
        fs.mkdirSync(destPath, { recursive: true });
        copyFiltered(srcPath, destPath);
      } else if (entry.isFile()) {
        fs.copyFileSync(srcPath, destPath);
      }
    }
  };

  copyFiltered(DIST_DIR, ASSETS_WWW_DIR);
}

function ensureKeystore(javaHome) {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  let pass = '';
  if (fs.existsSync(PASS_PATH)) {
    pass = fs.readFileSync(PASS_PATH, 'utf8').trim();
  }
  if (!pass) {
    pass = crypto.randomBytes(24).toString('hex');
    fs.writeFileSync(PASS_PATH, pass, { mode: 0o600 });
  }

  const keytool = path.resolve(javaHome, 'bin', 'keytool');
  if (!fs.existsSync(KEYSTORE_PATH)) {
    execFileSync(
      keytool,
      [
        '-genkeypair',
        '-v',
        '-keystore',
        KEYSTORE_PATH,
        '-alias',
        'voxa_release',
        '-keyalg',
        'RSA',
        '-keysize',
        '2048',
        '-validity',
        '10000',
        '-storepass',
        pass,
        '-keypass',
        pass,
        '-dname',
        'CN=Voxa, OU=Mobile, O=Voxa, L=Dhaka, ST=Dhaka, C=BD',
      ],
      { stdio: 'inherit' }
    );
  }

  let sha256 = '';
  try {
    const out = execFileSync(
      keytool,
      ['-list', '-v', '-keystore', KEYSTORE_PATH, '-alias', 'voxa_release', '-storepass', pass],
      { encoding: 'utf8' }
    );
    const match = out.match(/SHA256:\s*([A-F0-9:]+)/i);
    if (match) sha256 = match[1].toUpperCase();
  } catch {
    // Non-fatal
  }

  if (sha256 && fs.existsSync(path.dirname(ASSETLINKS_PATH))) {
    const assetLinks = [
      {
        relation: ['delegate_permission/common.handle_all_urls'],
        target: {
          namespace: 'android_app',
          package_name: 'com.claro.app',
          sha256_cert_fingerprints: [sha256],
        },
      },
    ];
    fs.writeFileSync(ASSETLINKS_PATH, JSON.stringify(assetLinks, null, 2) + '\n', 'utf8');
  }

  return { pass, sha256 };
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function splitBinaryIntoParts(sourcePath, prefix) {
  const data = fs.readFileSync(sourcePath);
  const parts = [];
  for (let offset = 0, index = 0; offset < data.length; offset += CHUNK_SIZE_BYTES, index += 1) {
    const chunk = data.subarray(offset, Math.min(offset + CHUNK_SIZE_BYTES, data.length));
    const partName = `${prefix}.part.${String(index).padStart(3, '0')}`;
    fs.writeFileSync(path.resolve(PARTS_DIR, partName), chunk);
    parts.push(partName);
  }
  return parts;
}

function syncTwaManifestVersion(versionCode, versionName) {
  if (!fs.existsSync(TWA_MANIFEST_PATH)) return;
  try {
    const raw = JSON.parse(fs.readFileSync(TWA_MANIFEST_PATH, 'utf8'));
    raw.appVersionCode = versionCode;
    raw.appVersionName = versionName;
    raw.appVersion = versionName;
    fs.writeFileSync(TWA_MANIFEST_PATH, JSON.stringify(raw, null, 2) + '\n', 'utf8');
  } catch {
    // Non-fatal if manifest is unreadable
  }
}

function main() {
  if (process.env.VOXA_SKIP_ANDROID_POSTBUILD === '1') {
    process.exit(0);
  }

  const toolchain = resolveToolchain();
  if (!toolchain) {
    console.log('[build-android] Android SDK / JDK / Gradle not present in runtime; skipping native build.');
    process.exit(0);
  }

  const websiteHash = computeWebsiteFingerprint();
  const apkOut = path.resolve(RELEASES_DIR, 'voxa-release.apk');
  const aabOut = path.resolve(RELEASES_DIR, 'voxa-release.aab');

  let prevInfo = null;
  if (fs.existsSync(BUILD_INFO_PATH)) {
    try {
      prevInfo = JSON.parse(fs.readFileSync(BUILD_INFO_PATH, 'utf8'));
    } catch {
      prevInfo = null;
    }
  }

  if (
    !force &&
    prevInfo &&
    prevInfo.websiteHash === websiteHash &&
    fs.existsSync(apkOut) &&
    fs.existsSync(aabOut) &&
    sha256File(apkOut) === prevInfo.apk?.sha256 &&
    sha256File(aabOut) === prevInfo.aab?.sha256 &&
    fs.statSync(apkOut).size > 100_000 &&
    fs.statSync(aabOut).size > 100_000
  ) {
    console.log(`[build-android] APK & AAB already up-to-date for website hash ${websiteHash}.`);
    process.exit(0);
  }

  const lockPath = path.resolve(DATA_DIR, 'android-build.lock');
  if (fs.existsSync(lockPath)) {
    const ageMs = Date.now() - fs.statSync(lockPath).mtimeMs;
    if (ageMs < 10 * 60 * 1000) {
      console.log('[build-android] Another Android build is already running; skipping duplicate run.');
      process.exit(0);
    }
    fs.rmSync(lockPath, { force: true });
  }
  fs.writeFileSync(lockPath, String(process.pid), 'utf8');

  try {
    syncDistToAssets();

    const ver = readVersionProps();
    const prevCode = Number(prevInfo?.versionCode || 0);
    const nextVersionCode =
      prevCode >= ver.versionCode
        ? Math.max(prevCode + 1, BASE_VERSION_CODE_1_5)
        : Math.max(ver.versionCode, BASE_VERSION_CODE_1_5);
    const patchVer = Math.max(0, nextVersionCode - BASE_VERSION_CODE_1_5);
    const nextVersionName = `1.5.${patchVer}`;

    fs.writeFileSync(
      VERSION_PROPS_PATH,
      `VERSION_CODE=${nextVersionCode}\nVERSION_NAME=${nextVersionName}\nWEBSITE_HASH=${websiteHash}\n`,
      'utf8'
    );
    syncTwaManifestVersion(nextVersionCode, nextVersionName);

    const { pass, sha256: certSha256 } = ensureKeystore(toolchain.javaHome);

    fs.writeFileSync(LOCAL_PROPS_PATH, `sdk.dir=${toolchain.sdkDir}\n`, 'utf8');
    fs.writeFileSync(
      KEYSTORE_PROPS_PATH,
      `storeFile=${KEYSTORE_PATH}\nstorePassword=${pass}\nkeyAlias=voxa_release\nkeyPassword=${pass}\n`,
      'utf8'
    );

    const kotlinCacheDir = path.resolve(ANDROID_DIR, 'app', 'build', 'kotlin');
    if (fs.existsSync(kotlinCacheDir)) {
      fs.rmSync(kotlinCacheDir, { recursive: true, force: true });
    }

    console.log(`[build-android] Building signed APK & Play Store AAB v${nextVersionName} (${nextVersionCode})...`);
    execFileSync(
      toolchain.gradleBin,
      ['assembleRelease', 'bundleRelease', '--no-daemon'],
      {
        cwd: ANDROID_DIR,
        stdio: 'inherit',
        env: {
          ...process.env,
          JAVA_HOME: toolchain.javaHome,
          ANDROID_HOME: toolchain.sdkDir,
          ANDROID_SDK_ROOT: toolchain.sdkDir,
        },
      }
    );

    const builtApk = path.resolve(ANDROID_DIR, 'app', 'build', 'outputs', 'apk', 'release', 'app-release.apk');
    const builtAab = path.resolve(ANDROID_DIR, 'app', 'build', 'outputs', 'bundle', 'release', 'app-release.aab');

    if (!fs.existsSync(builtApk) || !fs.existsSync(builtAab)) {
      throw new Error('Gradle completed without producing app-release.apk and app-release.aab');
    }

    if (!fs.existsSync(RELEASES_DIR)) fs.mkdirSync(RELEASES_DIR, { recursive: true });
    fs.copyFileSync(builtApk, apkOut);
    fs.copyFileSync(builtAab, aabOut);

    fs.rmSync(PARTS_DIR, { recursive: true, force: true });
    fs.mkdirSync(PARTS_DIR, { recursive: true });
    const apkParts = splitBinaryIntoParts(apkOut, 'apk');
    const aabParts = splitBinaryIntoParts(aabOut, 'aab');

    const info = {
      appName: 'Voxa',
      packageName: 'com.claro.app',
      versionName: nextVersionName,
      versionCode: nextVersionCode,
      minSdk: 24,
      targetSdk: 35,
      androidRange: 'Android 7.0 (API 24) – Android 15+ (API 35)',
      websiteHash,
      builtAt: new Date().toISOString(),
      signingCertSha256: certSha256,
      liveAppUrl: 'https://ais-pre-s2zlsnnzn6n5ykv4mhd2yh-533598165391.asia-southeast1.run.app',
      apk: {
        filename: `voxa-v${nextVersionName}-android.apk`,
        sizeBytes: fs.statSync(apkOut).size,
        sha256: sha256File(apkOut),
        parts: apkParts,
      },
      aab: {
        filename: `voxa-v${nextVersionName}-playstore.aab`,
        sizeBytes: fs.statSync(aabOut).size,
        sha256: sha256File(aabOut),
        parts: aabParts,
      },
    };

    fs.writeFileSync(BUILD_INFO_PATH, JSON.stringify(info, null, 2) + '\n', 'utf8');
    console.log(
      `[build-android] Built v${nextVersionName} (${nextVersionCode}) — APK (${info.apk.sizeBytes} B, ${apkParts.length} parts) & AAB (${info.aab.sizeBytes} B, ${aabParts.length} parts).`
    );
  } finally {
    fs.rmSync(lockPath, { force: true });
  }
}

main();
