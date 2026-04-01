import type { Config } from "tailwindcss";

const config: Config = {
  content: ["./app/**/*.{js,ts,jsx,tsx,mdx}", "./components/**/*.{js,ts,jsx,tsx,mdx}"],
  theme: {
    extend: {
      colors: {
        surface: "#fff9ef",
        ink: "#21180f",
        brand: {
          DEFAULT: "#e4572e",
          dark: "#b83d1a",
          soft: "#ffedd6",
        },
        accent: "#0f766e",
      },
      boxShadow: {
        card: "0 12px 28px rgba(33, 24, 15, 0.08)",
      },
      keyframes: {
        fadeUp: {
          "0%": { opacity: "0", transform: "translateY(12px)" },
          "100%": { opacity: "1", transform: "translateY(0)" },
        },
      },
      animation: {
        fadeUp: "fadeUp 320ms ease-out",
      },
    },
  },
  plugins: [],
};

export default config;