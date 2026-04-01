const fs = require("fs");
const path = require("path");

const rootDir = path.resolve(__dirname, "..");
const publicDir = path.join(rootDir, "public");

const filesToCopy = [
  "kr-delivery.css",
  "kr-delivery.js",
  "order-tracking-map.js",
  "firebase-sdk.js",
  "app-config.js",
  "supabase-config.js",
  "site.webmanifest",
  "Delivery.png",
  "Delivery-192.png",
  "Delivery-512.png"
];

const optionalFiles = [
  "imagem/hamburguer.png",
  "imagem/bebida/heinekenLongNeck.png"
];

if (!fs.existsSync(publicDir)) {
  fs.mkdirSync(publicDir, { recursive: true });
}
for (const fileName of filesToCopy) {
  const src = path.join(rootDir, fileName);
  const dest = path.join(publicDir, fileName);
  const destDir = path.dirname(dest);

  if (!fs.existsSync(src)) {
    throw new Error(`Arquivo obrigatorio nao encontrado: ${fileName}`);
  }

  if (!fs.existsSync(destDir)) {
    fs.mkdirSync(destDir, { recursive: true });
  }

  fs.copyFileSync(src, dest);
}

for (const fileName of optionalFiles) {
  const src = path.join(rootDir, fileName);
  if (!fs.existsSync(src)) continue;
  const dest = path.join(publicDir, fileName);
  const destDir = path.dirname(dest);
  if (!fs.existsSync(destDir)) {
    fs.mkdirSync(destDir, { recursive: true });
  }
  fs.copyFileSync(src, dest);
}
fs.copyFileSync(path.join(rootDir, "kr-delivery.html"), path.join(publicDir, "index.html"));
fs.copyFileSync(path.join(rootDir, "kr-delivery.html"), path.join(publicDir, "kr-delivery.html"));

console.log("Arquivos de hosting preparados em /public.");
