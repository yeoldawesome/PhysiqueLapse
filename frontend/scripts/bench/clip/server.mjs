// Tiny static server for CLIP micro-benchmarks: node server.mjs <port> <coi:0|1> <dir>...  (dirs are searched in order)
import { createServer } from "node:http";
import { createReadStream, existsSync, statSync } from "node:fs";
import { join, extname, normalize } from "node:path";
const [port, coi, ...dirs] = process.argv.slice(2);
const types = { ".html": "text/html", ".mjs": "text/javascript", ".js": "text/javascript", ".wasm": "application/wasm", ".onnx": "application/octet-stream", ".json": "application/json" };
createServer((req, res) => {
  const p = normalize(decodeURIComponent(new URL(req.url, "http://x").pathname)).replace(/^[\\/]+/, "");
  const dist = join(import.meta.dirname, "..", "..", "..", "node_modules", "onnxruntime-web", "dist");
  const f = [...dirs.map((d) => join(d, p)), join(dist, p.replace(/^ort[\\/]/, ""))].find((x) => existsSync(x) && statSync(x).isFile());
  if (!f) { res.writeHead(404); res.end("nf"); return; }
  const h = { "content-type": types[extname(f)] || "application/octet-stream", "content-length": statSync(f).size, "cache-control": "no-store" };
  if (coi === "1") { h["cross-origin-opener-policy"] = "same-origin"; h["cross-origin-embedder-policy"] = "require-corp"; }
  res.writeHead(200, h);
  createReadStream(f).pipe(res);
}).listen(Number(port), "127.0.0.1", () => console.log("listening", port));
