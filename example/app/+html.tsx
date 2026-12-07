import { ScrollViewStyleReset, useServerDocumentContext } from 'expo-router/html';
import type { PropsWithChildren } from 'react';
import { EMBED_BOOTSTRAP_SCRIPT, EMBED_CSS } from '../components/EmbedMode';

const TITLE = 'react-native-drax — Live Demo';
const DESCRIPTION =
  'Interactive drag-and-drop examples running in your browser — sortable lists, grids, cross-list reorder, and more.';
const URL = 'https://nuclearpasta.com/react-native-drax/example';
const IMAGE = 'https://nuclearpasta.com/react-native-drax/example/social-card.png';

// Static inline CSS for initial dark mode background (prevents white flash).
const darkModeCSS = `
  body { background-color: #f3f3f0; }
  @media (prefers-color-scheme: dark) {
    body { background-color: #0c0c0e; }
  }
`;

export default function Root({ children }: PropsWithChildren) {
  // Expo SDK 58 renders static HTML through React streaming and hands the
  // bundle <script> tags, CSS links and the react-native-web style element to
  // the custom root through this context. Without headNodes/bodyNodes the
  // exported pages ship no JS and the demo never leaves "Loading...".
  const { htmlAttributes, headNodes, bodyAttributes, bodyNodes } =
    useServerDocumentContext();
  return (
    // The embed bootstrap script sets data-embed on <html> before hydration.
    <html lang="en" {...htmlAttributes} suppressHydrationWarning>
      <head>
        <meta charSet="utf-8" />
        <meta httpEquiv="X-UA-Compatible" content="IE=edge" />
        <meta
          name="viewport"
          content="width=device-width, initial-scale=1, shrink-to-fit=no"
        />

        {/* Primary */}
        <title>{TITLE}</title>
        <meta name="description" content={DESCRIPTION} />
        <meta
          name="keywords"
          content="react-native, drag-and-drop, sortable, drax, examples, demo, reanimated, gesture-handler"
        />
        <meta name="robots" content="index, follow" />
        <meta name="author" content="Nuclear Pasta" />
        <meta
          name="theme-color"
          content="#0c0c0e"
          media="(prefers-color-scheme: dark)"
        />
        <meta
          name="theme-color"
          content="#f3f3f0"
          media="(prefers-color-scheme: light)"
        />
        <link rel="canonical" href={URL} />

        {/* Open Graph */}
        <meta property="og:title" content={TITLE} />
        <meta property="og:description" content={DESCRIPTION} />
        <meta property="og:url" content={URL} />
        <meta property="og:site_name" content="react-native-drax" />
        <meta property="og:type" content="website" />
        <meta property="og:locale" content="en_US" />
        <meta property="og:image" content={IMAGE} />
        <meta property="og:image:type" content="image/png" />
        <meta property="og:image:width" content="1200" />
        <meta property="og:image:height" content="630" />

        {/* Twitter Card */}
        <meta name="twitter:card" content="summary_large_image" />
        <meta name="twitter:title" content={TITLE} />
        <meta name="twitter:description" content={DESCRIPTION} />
        <meta name="twitter:image" content={IMAGE} />

        <link rel="icon" type="image/svg+xml" href="/react-native-drax/example/assets/favicon.svg" />

        {/* Embed mode (?embed=1): flag <html> and hide chrome before first paint. */}
        <script dangerouslySetInnerHTML={{ __html: EMBED_BOOTSTRAP_SCRIPT }} />
        <style dangerouslySetInnerHTML={{ __html: EMBED_CSS }} />
        <ScrollViewStyleReset />
        <style dangerouslySetInnerHTML={{ __html: darkModeCSS }} />
        {headNodes}
      </head>
      <body {...bodyAttributes}>
        {children}
        {bodyNodes}
      </body>
    </html>
  );
}
