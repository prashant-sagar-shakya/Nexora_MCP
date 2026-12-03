import esbuild from "esbuild";
import { copyFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const OUT_DIR = path.join(ROOT, "public", "vendor");

await mkdir(OUT_DIR, { recursive: true });

await esbuild.build({
    entryPoints: [path.join(ROOT, "ui", "chat-markdown.tsx")],
    outfile: path.join(OUT_DIR, "chat-renderer.js"),
    bundle: true,
    format: "esm",
    platform: "browser",
    target: ["es2022"],
    jsx: "automatic",
    minify: true,
    define: {
        "process.env.NODE_ENV": '"production"',
    },
});

await copyFile(
    path.join(ROOT, "node_modules", "highlight.js", "styles", "github-dark.min.css"),
    path.join(OUT_DIR, "hljs-dark.css"),
);

console.log("Bundled public/vendor/chat-renderer.js and copied hljs-dark.css");
