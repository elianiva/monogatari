import { defineConfig } from '@pandacss/dev'

/**
 * Monogatari's look, ported from the Go app's `app.css`: a soda-light
 * background in hard bands, white solids with a side face, and one outline
 * around every raised part. The palette is Ramune: pink is sakura, blue
 * ramune, green matcha, yellow yuzu, purple ube, orange peach, red ichigo.
 */
export default defineConfig({
  presets: ['@pandacss/preset-base', '@pandacss/preset-panda'],
  preflight: true,
  optimize: { removeUnusedTokens: true, removeUnusedKeyframes: true },
  include: ['./src/**/*.ts'],
  exclude: [],
  outdir: 'styled-system',
  // The app imports the generated code as `#styled-system/*` (see `imports` in package.json).
  importMap: '#styled-system',
  globalCss: {
    html: {
      color: 'ink',
      bg: 'bg',
      fontFamily: 'sans',
      fontSynthesis: 'none',
      textRendering: 'optimizeLegibility',
    },
    body: {
      m: 0,
      minW: '320px',
      minH: '100vh',
      fontWeight: '500',
      fontSize: '17px',
      lineHeight: '1.5',
      WebkitFontSmoothing: 'antialiased',
      background:
        'radial-gradient(120% 70% at 50% -10%, var(--mood-a) 0 36%, color-mix(in srgb, var(--mood-a) 45%, var(--mood-b)) 36% 52%, var(--mood-b) 52%) fixed, var(--panda-colors-bg)',
    },
    'h1, h2, p': { m: 0 },
    h1: { fontSize: '40px', fontWeight: '700', lineHeight: '1.15', letterSpacing: '-0.01em' },
    h2: { fontSize: '17px', fontWeight: '600' },
    a: { color: 'inherit', textDecoration: 'none' },
    rt: {
      fontSize: 'max(0.45em, 11px)',
      fontWeight: '700',
      color: 'pink.dark',
      letterSpacing: '0.05em',
    },
    '::selection': { bg: 'pink.soft' },
    ':focus-visible': { outline: '3px solid', outlineColor: 'blue', outlineOffset: '3px' },
    '*, *::before, *::after': { boxSizing: 'border-box' },
    // Cel shading, shared by every raised part. One light from the top: a
    // raised part is one solid with its top face, a side face of color --side
    // below it, and one outline around both. Each part sets --d0 and --side
    // and uses box-shadow: var(--sit).
    ':root': {
      '--ease': 'cubic-bezier(0.34, 1.56, 0.64, 1)',
      '--gloss': 'rgb(255 255 255 / 0.75)',
    },
    '*': {
      '--ow': '2.5px',
      '--d': 'var(--d0, 5px)',
      '--side': '#e4d0de',
      '--ol': 'color-mix(in srgb, var(--side) 35%, #2b1b3a)',
      '--sit':
        '0 var(--d) 0 0 var(--side), 0 0 0 var(--ow) var(--ol), 0 var(--d) 0 var(--ow) var(--ol)',
      '--shade': 'color-mix(in oklab, var(--c, #fff) 45%, var(--side))',
    },
  },
  theme: {
    extend: {
      tokens: {
        colors: {
          bg: { value: '#fff8f1' },
          bg2: { value: '#fbeee4' },
          surface: { value: '#fff' },
          ink: { value: '#3b2a4a' },
          inkSoft: { value: '#7a6888' },
          faint: { value: '#b4a7be' },
          line: { value: '#f1e4da' },
          pink: {
            DEFAULT: { value: '#ff7eb6' },
            soft: { value: '#ffe6f1' },
            dark: { value: '#e0558e' },
            side: { value: '#b5479b' },
            sideSoft: { value: '#eeb2d9' },
          },
          blue: {
            DEFAULT: { value: '#3cc8e0' },
            soft: { value: '#dcf6fb' },
            dark: { value: '#1d9fb8' },
            side: { value: '#2a7fc4' },
            sideSoft: { value: '#a6d3f0' },
          },
          green: {
            DEFAULT: { value: '#7fcf7a' },
            soft: { value: '#e4f6e0' },
            dark: { value: '#4a9f46' },
            side: { value: '#3b9478' },
            sideSoft: { value: '#a6dabf' },
          },
          yellow: {
            DEFAULT: { value: '#ffd23f' },
            soft: { value: '#fff4c9' },
            dark: { value: '#b98d00' },
            side: { value: '#f0922a' },
            sideSoft: { value: '#ffcf8a' },
          },
          purple: {
            DEFAULT: { value: '#a98bff' },
            soft: { value: '#efe9ff' },
            dark: { value: '#7a5bd9' },
            side: { value: '#6450d0' },
            sideSoft: { value: '#c6b6f6' },
          },
          orange: {
            DEFAULT: { value: '#ff9f6b' },
            soft: { value: '#ffeadd' },
            dark: { value: '#d9703d' },
            side: { value: '#dd5a4a' },
            sideSoft: { value: '#ffbfa6' },
          },
          red: {
            DEFAULT: { value: '#ff6b7a' },
            soft: { value: '#ffe3e6' },
            dark: { value: '#d9404f' },
            side: { value: '#c23463' },
            sideSoft: { value: '#f5a7bd' },
          },
          sideWhite: { value: '#e4d0de' },
          sideMilk: { value: '#e3c8c2' },
        },
        fonts: {
          sans: { value: '"Fredoka", "M PLUS Rounded 1c", ui-rounded, system-ui, sans-serif' },
          jp: { value: '"M PLUS Rounded 1c", "Fredoka", ui-rounded, sans-serif' },
          mono: { value: 'ui-monospace, "SF Mono", Menlo, monospace' },
        },
        easings: {
          jelly: { value: 'cubic-bezier(0.34, 1.56, 0.64, 1)' },
        },
        animations: {
          rise: { value: 'rise 0.3s cubic-bezier(0.34, 1.56, 0.64, 1)' },
          pulse: { value: 'pulse 1.6s infinite' },
        },
      },
      keyframes: {
        rise: {
          from: { opacity: '0', translate: '0 8px' },
          to: { opacity: '1', translate: '0 0' },
        },
        pulse: {
          '0%, 100%': { opacity: '1' },
          '50%': { opacity: '0.4' },
        },
      },
    },
  },
})
