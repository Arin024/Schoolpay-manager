import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import App from './App.tsx';
import './index.css';

// Global resilience: Intercept unhandled HTML responses and prevent raw "<!doctype ... is not valid JSON" errors
if (typeof window !== 'undefined' && window.Response) {
  const origJson = Response.prototype.json;
  Response.prototype.json = async function () {
    try {
      return await origJson.apply(this);
    } catch (err: any) {
      if (
        err?.message?.includes('JSON') ||
        err?.message?.includes('token') ||
        err?.message?.includes('doctype') ||
        err?.message?.includes('<')
      ) {
        throw new Error(
          'The server is temporarily initializing or returned an unexpected response. Please try again shortly.'
        );
      }
      throw err;
    }
  };
}

// Render React immediately before any background PWA registration so first paint is instant
createRoot(document.getElementById('root')!).render(<App />);

// Defer PWA Service Worker registration until after initial load/idle so it never competes with hydration
if (typeof window !== 'undefined' && 'serviceWorker' in navigator) {
  const initPwaRegistration = () => {
    registerSW({
      onNeedRefresh() {
        // PWAUpdateNotification detects the waiting worker and lets the user reload cleanly without mid-load interruptions
        console.log('[PWA] New version ready in background.');
      },
      onOfflineReady() {
        console.log('[PWA] App is ready for offline caching.');
      },
      onRegisteredSW(_swUrl, registration) {
        if (!registration) return;
        let lastCheck = Date.now();
        const checkForUpdate = () => {
          const now = Date.now();
          if (now - lastCheck < 60_000) return;
          lastCheck = now;
          registration.update().catch(() => {});
        };
        window.addEventListener('online', checkForUpdate);
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible') checkForUpdate();
        });
      },
    });
  };

  const schedulePwa = () => {
    const ric = (window as any).requestIdleCallback;
    if (typeof ric === 'function') {
      ric(initPwaRegistration, { timeout: 3000 });
    } else {
      window.setTimeout(initPwaRegistration, 1500);
    }
  };

  if (document.readyState === 'complete') {
    schedulePwa();
  } else {
    window.addEventListener('load', schedulePwa, { once: true });
  }
}
