import type { PropsWithChildren } from 'react';
import { createContext, useContext, useEffect, useState } from 'react';
import { Platform } from 'react-native';

/**
 * Web-only embed mode (`?embed=1`), used when nuclearpasta.com iframes a demo.
 * Chrome (header, source/docs links) is hidden so only the demo shows.
 *
 * The static HTML is rendered without the query string, so +html.tsx runs
 * EMBED_BOOTSTRAP_SCRIPT in <head>: it sets `html[data-embed="1"]` and
 * EMBED_CSS hides every `[data-drax-chrome]` element before first paint.
 * React reads the flag in an effect (never during the first render, which
 * must match the static HTML) and then stops rendering the chrome.
 */

const STORAGE_KEY = 'drax-embed';

/** `?embed=1` turns embed on for the session, `?embed=0` turns it off. */
export const EMBED_BOOTSTRAP_SCRIPT = `(function(){try{var m=/[?&]embed=([^&#]*)/.exec(location.search);if(m){if(m[1]==='1'){sessionStorage.setItem('${STORAGE_KEY}','1')}else{sessionStorage.removeItem('${STORAGE_KEY}')}}if(sessionStorage.getItem('${STORAGE_KEY}')==='1'){document.documentElement.dataset.embed='1'}}catch(e){}})();`;

export const EMBED_CSS = 'html[data-embed="1"] [data-drax-chrome]{display:none!important}';

/** Spread on the root View of app chrome; react-native-web emits data-drax-chrome. */
export const chromeProps: object =
  Platform.OS === 'web' ? { dataSet: { draxChrome: '1' } } : {};

function readEmbedFlag(): boolean {
  if (Platform.OS !== 'web' || typeof document === 'undefined') return false;
  if (document.documentElement.dataset.embed === '1') return true;
  // Fallback in case the bootstrap script did not run.
  try {
    const match = /[?&]embed=([^&#]*)/.exec(window.location.search);
    if (match) {
      if (match[1] === '1') window.sessionStorage.setItem(STORAGE_KEY, '1');
      else window.sessionStorage.removeItem(STORAGE_KEY);
    }
    return window.sessionStorage.getItem(STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

const EmbedModeContext = createContext(false);

export function EmbedModeProvider({ children }: PropsWithChildren) {
  const [embed, setEmbed] = useState(false);
  useEffect(() => {
    if (readEmbedFlag()) {
      document.documentElement.dataset.embed = '1';
      setEmbed(true);
    }
  }, []);
  return <EmbedModeContext value={embed}>{children}</EmbedModeContext>;
}

/** True when the web example runs embedded (`?embed=1` this session). Always false on native. */
export function useEmbedMode(): boolean {
  return useContext(EmbedModeContext);
}
