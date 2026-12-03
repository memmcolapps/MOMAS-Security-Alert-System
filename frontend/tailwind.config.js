import { COLORS, rgbChannels } from "./src/lib/theme.js";

// Colours live in src/lib/theme.js; this file only hands them to Tailwind and
// writes the matching CSS variables, so CSS, classes and map code agree.

/** @type {import('tailwindcss').Config} */
export default {
  content: ["./index.html", "./src/**/*.{js,jsx}"],
  theme: {
    extend: {
      colors: {
        ops: { ...COLORS, panel: COLORS.glass },
      },
      fontFamily: {
        sans: [
          "-apple-system",
          "BlinkMacSystemFont",
          "Segoe UI",
          "Roboto",
          "sans-serif",
        ],
      },
    },
  },
  plugins: [
    ({ addBase }) =>
      addBase({
        ":root": {
          "--bg": COLORS.bg,
          "--surface": COLORS.surface,
          "--glass": COLORS.glass,
          "--border": COLORS.line,
          "--red": COLORS.red.DEFAULT,
          "--red-rgb": rgbChannels(COLORS.red.DEFAULT),
          "--green": COLORS.green.DEFAULT,
          "--green-rgb": rgbChannels(COLORS.green.DEFAULT),
          "--amber": COLORS.amber.DEFAULT,
          "--orange": COLORS.orange,
          "--blue": COLORS.blue,
          // "Yellow" incident markers have always been drawn teal.
          "--yellow": COLORS.teal,
        },
      }),
  ],
};
