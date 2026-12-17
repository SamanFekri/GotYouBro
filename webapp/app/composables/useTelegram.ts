interface TelegramWebApp {
  initData: string;
  colorScheme: 'light' | 'dark';
  ready(): void;
  expand(): void;
  showConfirm(message: string, callback: (ok: boolean) => void): void;
  showAlert(message: string, callback?: () => void): void;
  openTelegramLink(url: string): void;
  openLink(url: string): void;
  /** Bot API 8.0+: native "save file" prompt. */
  downloadFile?(params: { url: string; file_name: string }, callback?: (accepted: boolean) => void): void;
  HapticFeedback?: { notificationOccurred(type: 'error' | 'success' | 'warning'): void; impactOccurred(style: 'light' | 'medium'): void };
  BackButton: { show(): void; hide(): void; onClick(cb: () => void): void; offClick(cb: () => void): void };
  isVersionAtLeast(version: string): boolean;
  onEvent?(event: 'themeChanged', cb: () => void): void;
}

declare global {
  interface Window {
    Telegram?: { WebApp?: TelegramWebApp };
  }
}

/** Thin, SSR-safe wrapper around window.Telegram.WebApp with browser fallbacks. */
export function useTelegram() {
  const webApp = import.meta.client ? window.Telegram?.WebApp : undefined;
  const inTelegram = !!webApp?.initData;

  function confirm(message: string): Promise<boolean> {
    if (inTelegram && webApp?.isVersionAtLeast('6.2')) {
      return new Promise((resolve) => webApp.showConfirm(message, resolve));
    }
    return Promise.resolve(window.confirm(message));
  }

  function haptic(type: 'error' | 'success' | 'warning') {
    webApp?.HapticFeedback?.notificationOccurred(type);
  }

  /** Save a file from an absolute URL: Telegram's native download, else the browser's. */
  function download(url: string, filename: string) {
    if (inTelegram && webApp?.downloadFile && webApp.isVersionAtLeast('8.0')) {
      webApp.downloadFile({ url, file_name: filename });
    } else if (inTelegram) {
      webApp?.openLink(url); // older Telegram apps: the system browser downloads it
    } else {
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
    }
  }

  return { webApp, inTelegram, initData: webApp?.initData ?? '', confirm, haptic, download };
}
