// The app's colours, in one place. Tailwind reads this (bg-ops-red,
// text-ops-green-300, bg-ops-surface...), the CSS variables in styles.css are
// generated from it (var(--red)), and map code that writes colours into
// Leaflet popups and lines imports it directly.
//
// Each brand colour has lighter shades (100-400) for text and borders on the
// dark background, worked out by mixing the brand colour with white, so they
// stay the same hue. 700 is the brand colour mixed with black.
//
// Not here on purpose: alarm level colours (alarm-levels.js), the per-zone and
// per-radio palettes, and the heatmap gradient. Those mean something specific.

export const COLORS = {
  // Page background, and the panel / drawer / popover background above it.
  bg: "#0a0a0a",
  surface: "#0b0d0c",
  // The translucent glass panel and its red-tinted border.
  glass: "rgba(0, 0, 0, 0.88)",
  line: "rgba(255, 68, 68, 0.36)",

  // Main accent: actions, alerts, SOS.
  red: { DEFAULT: "#ff4444", 100: "#ffdddd", 200: "#ffbebe", 300: "#ff9898", 400: "#ff7373", 700: "#b23030" },
  // Online, moving, saved; the Devices page accent.
  green: { DEFAULT: "#00cc66", 100: "#d1f6e3", 200: "#a6edc9", 300: "#73e3ab", 400: "#40d98c", 700: "#008f47", 950: "#022c1a" },
  // Warnings, stale data, amber alarms. 900 and 950 are amber-tinted dark
  // backgrounds for the SOS reminder pill.
  amber: {
    DEFAULT: "#ffb300",
    100: "#fff1d1",
    200: "#ffe4a6",
    300: "#ffd573",
    400: "#ffc640",
    700: "#b27d00",
    900: "#2a200c",
    950: "#1a1408",
  },
  teal: "#00bbaa",
  orange: "#ff6600",
  blue: "#3399ff",
};

/** "#ff4444" -> "255 68 68", for rgb(var(--red-rgb) / 0.5) in CSS. */
export function rgbChannels(hex) {
  const value = hex.replace("#", "");
  return [0, 2, 4].map((index) => parseInt(value.slice(index, index + 2), 16)).join(" ");
}
