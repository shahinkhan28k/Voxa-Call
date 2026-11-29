import firebaseConfig from '../../firebase-applet-config.json';

export const RENDER_BACKEND_ORIGIN =
  import.meta.env.VITE_BACKEND_ORIGIN ||
  (typeof window !== 'undefined' && window.location.hostname !== 'localhost'
    ? window.location.origin
    : 'https://ais-pre-s2zlsnnzn6n5ykv4mhd2yh-533598165391.asia-southeast1.run.app');
export const FIREBASE_AUTH_HOST =
  firebaseConfig.authDomain || 'ai-studio-applet-webapp-913d5.firebaseapp.com';

export function isAndroidWebViewRuntime(): boolean {
  if (typeof window === 'undefined') return false;
  return (
    window.ClaroAndroid !== undefined ||
    window.location.hostname === FIREBASE_AUTH_HOST
  );
}

export function resolveApiUrl(path: string): string {
  if (!path.startsWith('/')) return path;
  if (isAndroidWebViewRuntime()) {
    return `${RENDER_BACKEND_ORIGIN}${path}`;
  }
  return path;
}

export function resolveWsUrl(): string {
  if (typeof window === 'undefined' || isAndroidWebViewRuntime()) {
    return `${RENDER_BACKEND_ORIGIN.replace(/^http/, 'ws')}/ws`;
  }
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}/ws`;
}

export function resolveMediaUrl(url?: string): string {
  if (!url) return '';
  if (url.startsWith('/uploads/') && isAndroidWebViewRuntime()) {
    return `${RENDER_BACKEND_ORIGIN}${url}`;
  }
  return url;
}
