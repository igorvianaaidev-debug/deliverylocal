const fs = require("fs");
const path = require("path");
const dotenv = require("dotenv");

const rootDir = path.resolve(__dirname, "..");
const envPath = path.join(rootDir, ".env");

dotenv.config({ path: envPath });

function env(name, fallback = "") {
  const raw = process.env[name];
  return typeof raw === "string" ? raw.trim() : fallback;
}

const appConfigJs = `window.KR_SHEETS_CONFIG = {
  WEB_APP_URL: ${JSON.stringify(env("VITE_SHEETS_WEB_APP_URL"))}
};
`;

fs.writeFileSync(path.join(rootDir, "app-config.js"), appConfigJs, "utf8");
console.log("app-config.js gerado com sucesso.");

const supabaseUrl = env("VITE_SUPABASE_URL");
const supabaseAnonKey = env("VITE_SUPABASE_ANON_KEY");

if (supabaseUrl && supabaseAnonKey) {
  const supabaseConfigJs = `window.KR_SUPABASE_CONFIG = {
  URL: ${JSON.stringify(supabaseUrl)},
  ANON_KEY: ${JSON.stringify(supabaseAnonKey)}
};
`;

  fs.writeFileSync(path.join(rootDir, "supabase-config.js"), supabaseConfigJs, "utf8");
  console.log("supabase-config.js gerado com sucesso.");
} else {
  console.warn("VITE_SUPABASE_URL/VITE_SUPABASE_ANON_KEY ausentes. supabase-config.js mantido sem alteracoes.");
}
