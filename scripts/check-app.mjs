// Comprobación de la página /app sin desplegar: ids usados en JS existen en el
// HTML y el script servido tiene sintaxis válida. Nació tras romper el login
// tres veces con escapes e inserciones perdidas en la plantilla.
import { readFileSync } from "node:fs";
import { Script } from "node:vm";

const t = readFileSync(new URL("../src/app.ts", import.meta.url), "utf8");
const page = t.slice(t.indexOf("function page()"));
const idsHtml = new Set([...page.matchAll(/id="([\w-]+)"/g)].map((m) => m[1]));
const idsJs = new Set([...page.matchAll(/\$\("([\w-]+)"\)/g)].map((m) => m[1]));
const missing = [...idsJs].filter((id) => !idsHtml.has(id));
if (missing.length) {
  console.error("Ids usados en JS sin HTML:", missing.join(", "));
  process.exit(1);
}
// Reconstruye el script tal como lo sirve la plantilla: dentro de page() el
// HTML vive en un template literal, así que \\ en el fuente es \ en el navegador.
const scriptStart = page.indexOf("<script>") + "<script>".length;
const scriptEnd = page.indexOf("</script>");
const raw = page.slice(scriptStart, scriptEnd);
const served = raw.replace(/\\\\/g, "\\").replace(/\\\$\{/g, "${");
new Script(served);
console.log("check-app OK:", idsJs.size, "ids, script válido");
