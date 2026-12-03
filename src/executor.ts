import "dotenv/config";
import { EventEmitter } from "node:events";
import vm from "node:vm";
import { cache, hashCacheKey } from "./cache/redis.js";
import { TaskResultFile } from "./db/schema.js";
import {
    createGeminiModel,
    createGroqModel,
    createOllamaModel,
    GEMINI_IMAGE_MODEL,
    GEMINI_MODEL,
    generateImageWithGemini,
    GROQ_FAST_MODEL,
    GROQ_PRO_MODEL,
    isGeminiCoolingDown,
    isGroqCoolingDown,
    isGroqFailoverError,
    markGeminiCooldown,
    markGroqCooldown,
    OLLAMA_MODEL,
} from "./llm/provider.js";
import { getTaskById, TaskRecord, updateTaskExecutionState } from "./services/task.js";

export const taskEvents = new EventEmitter();
taskEvents.setMaxListeners(100);

const runningTasks = new Set<string>();
interface QueuedTaskEntry {
    taskId: string;
    force: boolean;
    priorityScore: number;
    enqueuedAt: number;
}
const pendingQueue: QueuedTaskEntry[] = [];
const PRIORITY_WEIGHT: Record<string, number> = { high: 3, medium: 2, low: 1 };
const DELIVERABLE_CACHE_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days

export interface DeliverablePayload {
    resultType: "html" | "markdown" | "image" | "svg";
    summary: string;
    content: string;
    files: TaskResultFile[];
}

type TaskCategory = "image" | "svg" | "html" | "markdown";
type ProviderTier = "groq" | "gemini" | "ollama";

const DEFAULT_DURATION_MS: Record<ProviderTier, Record<TaskCategory, number>> = {
    groq: { image: 5_000, svg: 5_000, html: 14_000, markdown: 5_000 },
    gemini: { image: 9_000, svg: 8_000, html: 16_000, markdown: 7_500 },
    ollama: { image: 18_000, svg: 15_000, html: 28_000, markdown: 14_000 },
};

const emaDurationCache = new Map<string, number>();

function getActiveProviderTier(): ProviderTier {
    if (process.env.GROQ_API_KEY && !isGroqCoolingDown()) return "groq";
    if (process.env.GOOGLE_API_KEY && !isGeminiCoolingDown()) return "gemini";
    return "ollama";
}

function getTaskCategory(task: TaskRecord): TaskCategory {
    if (isSvgTask(task)) return "svg";
    if (isImageTask(task)) return "image";
    if (isHtmlProjectTask(task)) return "html";
    return "markdown";
}

async function getEstimatedDurationMs(category: TaskCategory, provider: ProviderTier): Promise<number> {
    const key = `${provider}:${category}`;
    const mem = emaDurationCache.get(key);
    if (typeof mem === "number" && mem > 0) return mem;

    const stored = await cache.getJson<number>(`eta:ema:v1:${key}`);
    if (typeof stored === "number" && Number.isFinite(stored) && stored >= 1000) {
        emaDurationCache.set(key, stored);
        return stored;
    }
    return DEFAULT_DURATION_MS[provider][category];
}

async function recordObservedDuration(
    category: TaskCategory,
    provider: ProviderTier,
    durationMs: number,
): Promise<void> {
    const clamped = Math.max(1_500, Math.min(90_000, Math.round(durationMs)));
    const key = `${provider}:${category}`;
    const prev = await getEstimatedDurationMs(category, provider);
    const updated = Math.round(prev * 0.65 + clamped * 0.35);
    emaDurationCache.set(key, updated);
    await cache.setJson(`eta:ema:v1:${key}`, updated, 60 * 60 * 24 * 30).catch(() => {});
}

const IMAGE_TASK_PATTERN =
    /\b(image|photo|picture|portrait|illustration|wallpaper|poster|artwork|banner|thumbnail|sketch|draw|paint|render\s+an?\s+image|logo\s+image|generate\s+.*\s+(image|logo|avatar|art|pic|wallpaper|poster))\b/i;

const SVG_TASK_PATTERN = /\b(svg|vector\s+graphic|vector\s+icon|vector\s+logo|vector\s+diagram)\b/i;

const HTML_PROJECT_PATTERN =
    /\b(game|tic\s*tac\s*toe|snake|tetris|chess|memory|puzzle|quiz|calculator|timer|stopwatch|clock|dashboard|ui|ux|gui|app|web\s*app|website|webpage|page|landing|portfolio|chart|visualizer|kanban|todo|form|widget|animation|canvas|3d|html|tracker|converter|player|editor|simulator|generator|clone|calendar|weather|notes|chat\s*ui|program|script|tool|utility|python|node|java|c\+\+)\b/i;

const DIAGRAM_ONLY_PATTERN = /\b(flowchart|sequence\s*diagram|er\s*diagram|mermaid|class\s*diagram)\b/i;

function isSvgTask(task: TaskRecord): boolean {
    const text = `${task.title} ${task.description}`;
    if (/\b(game|calculator|website|webpage|dashboard|web\s*app)\b/i.test(text)) {
        return false;
    }
    return SVG_TASK_PATTERN.test(text);
}

function isImageTask(task: TaskRecord): boolean {
    if (isSvgTask(task)) return false;
    const text = `${task.title} ${task.description}`;
    if (
        /\b(calculator|tic\s*tac\s*toe|snake|game|website|webpage|dashboard|flowchart|svg)\b/i.test(text) &&
        !/\b(image|photo|picture|wallpaper|poster|illustration)\b/i.test(text)
    ) {
        return false;
    }
    return IMAGE_TASK_PATTERN.test(text);
}

function isHtmlProjectTask(task: TaskRecord): boolean {
    if (isImageTask(task) || isSvgTask(task)) return false;
    const text = `${task.title} ${task.description}`;
    if (DIAGRAM_ONLY_PATTERN.test(text) && !/\b(app|game|calculator|dashboard|website|html|ui|gui)\b/i.test(text)) {
        return false;
    }
    if (HTML_PROJECT_PATTERN.test(text)) return true;
    // Any explicit software build/create action that isn't docs/plan/summary should deliver a live GUI app
    if (
        /\b(build|create|develop|implement|make|design)\b/i.test(text) &&
        !/\b(plan|roadmap|summary|report|doc|documentation|readme|guide|checklist|explain|compare)\b/i.test(text)
    ) {
        return true;
    }
    return false;
}

function selectModelForTask(
    task: TaskRecord,
    isHtmlProject: boolean,
): { modelName: string; tier: "fast" | "pro"; maxTokens: number } {
    if (isHtmlProject) {
        return { modelName: GROQ_PRO_MODEL, tier: "pro", maxTokens: 8192 };
    }
    if (task.priority === "high" || task.description.length > 180) {
        return { modelName: GROQ_PRO_MODEL, tier: "pro", maxTokens: 4096 };
    }
    return { modelName: GROQ_FAST_MODEL, tier: "fast", maxTokens: 1600 };
}

function deliverableCacheKey(task: TaskRecord): string {
    return (
        "llm:deliverable:v4:" +
        hashCacheKey(task.title.trim().toLowerCase(), task.description.trim().toLowerCase())
    );
}

function extractTextContent(content: unknown): string {
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
        return content
            .map((part) => {
                if (typeof part === "string") return part;
                if (part && typeof part === "object" && "text" in part) {
                    return String((part as { text?: unknown }).text ?? "");
                }
                return "";
            })
            .join("\n");
    }
    return String(content ?? "");
}

function inferLanguage(filePath: string, fenceLang?: string): string {
    if (fenceLang?.trim()) return fenceLang.trim().toLowerCase();
    const ext = filePath.split(".").pop()?.toLowerCase() ?? "";
    const map: Record<string, string> = {
        html: "html",
        css: "css",
        js: "javascript",
        ts: "typescript",
        json: "json",
        md: "markdown",
        svg: "xml",
    };
    return map[ext] ?? "plaintext";
}

function bundleFilesIntoPreviewHtml(files: TaskResultFile[], title: string): string {
    const htmlFile = files.find((f) => /\.html?$/i.test(f.path)) ?? files[0];
    let html = htmlFile?.content ?? "";
    if (!html) return "";

    const cssFiles = files.filter((f) => /\.css$/i.test(f.path));
    const jsFiles = files.filter((f) => /\.(m?js)$/i.test(f.path));
    const svgFiles = files.filter((f) => /\.svg$/i.test(f.path));

    // Inline local .svg files referenced in <img src="./name.svg"> so previews work standalone
    for (const svg of svgFiles) {
        const cleanName = svg.path.replace(/^\.?\//, "");
        const escaped = cleanName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const dataUri = `data:image/svg+xml;base64,${Buffer.from(svg.content, "utf-8").toString("base64")}`;
        html = html.replace(
            new RegExp(`(["'])(?:\\.\\/)?${escaped}\\1`, "g"),
            `"${dataUri}"`,
        );
    }

    // Replace local <link href="..."> references if matching CSS file exists, otherwise inject before </head>
    const injectedCss: string[] = [];
    for (const css of cssFiles) {
        const cleanName = css.path.replace(/^\.?\//, "");
        const linkRe = new RegExp(
            `<link[^>]+href=["'](?:\\.\\/)?${cleanName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["'][^>]*>`,
            "i",
        );
        const usesTailwindApply = /@apply\b/i.test(css.content);
        const styleOpen = usesTailwindApply ? '<style type="text/tailwindcss">' : "<style>";
        const tag = `${styleOpen}/* ${cleanName} */\n${css.content}\n</style>`;
        if (linkRe.test(html)) {
            html = html.replace(linkRe, tag);
        } else {
            injectedCss.push(tag);
        }
    }
    if (injectedCss.length > 0) {
        html = /<\/head>/i.test(html)
            ? html.replace(/<\/head>/i, `${injectedCss.join("\n")}\n</head>`)
            : `${injectedCss.join("\n")}\n${html}`;
    }

    // Replace local <script src="..."></script> references if matching JS file exists, otherwise inject before </body>
    const injectedJs: string[] = [];
    for (const js of jsFiles) {
        const cleanName = js.path.replace(/^\.?\//, "");
        const scriptRe = new RegExp(
            `<script[^>]+src=["'](?:\\.\\/)?${cleanName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["'][^>]*>\\s*</script>`,
            "i",
        );
        const tag = `<script>/* ${cleanName} */\n${js.content}\n</script>`;
        if (scriptRe.test(html)) {
            html = html.replace(scriptRe, tag);
        } else {
            injectedJs.push(tag);
        }
    }
    if (injectedJs.length > 0) {
        html = /<\/body>/i.test(html)
            ? html.replace(/<\/body>/i, `${injectedJs.join("\n")}\n</body>`)
            : `${html}\n${injectedJs.join("\n")}`;
    }

    if (!/<!doctype\s+html|<html[\s>]/i.test(html)) {
        return `<!doctype html>
<html lang="en" class="dark">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${title}</title>
  <script src="https://cdn.tailwindcss.com"></script>
</head>
<body class="min-h-screen bg-[#050814] text-slate-100 flex items-center justify-center p-4">
  ${html}
</body>
</html>`;
    }

    return html;
}

function sanitizeSvgMarkup(raw: string, fallbackTitle: string): string {
    const stripped = raw
        .replace(/<script[\s\S]*?<\/script>/gi, "")
        .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "");
    const match = stripped.match(/<svg[\s\S]*?<\/svg>/i);
    if (match?.[0]) {
        let svg = match[0];
        if (!/\bxmlns=/.test(svg)) {
            svg = svg.replace("<svg", '<svg xmlns="http://www.w3.org/2000/svg"');
        }
        return svg;
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 500" width="100%" height="100%">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#050814"/>
      <stop offset="100%" stop-color="#0f1b3d"/>
    </linearGradient>
    <linearGradient id="accent" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="#38bdf8"/>
      <stop offset="100%" stop-color="#818cf8"/>
    </linearGradient>
  </defs>
  <rect width="800" height="500" rx="24" fill="url(#bg)"/>
  <circle cx="400" cy="230" r="110" fill="none" stroke="url(#accent)" stroke-width="6"/>
  <text x="400" y="395" text-anchor="middle" fill="#e2e8f0" font-family="Inter, sans-serif" font-size="22" font-weight="700">${fallbackTitle.replace(/[<>&"]/g, "")}</text>
</svg>`;
}

function parseSvgTaskResponse(rawText: string, task: TaskRecord): DeliverablePayload {
    const summaryMatch = rawText.match(/^SUMMARY:\s*(.+)$/im);
    const svgMatch = rawText.match(/<svg[\s\S]*?<\/svg>/i);
    const svgContent = sanitizeSvgMarkup(svgMatch?.[0] ?? rawText, task.title);
    const slug =
        task.title
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-|-$/g, "") || "vector-graphic";

    return {
        resultType: "svg",
        summary: summaryMatch?.[1]?.trim() || `Vector SVG graphic built for "${task.title}"`,
        content: svgContent,
        files: [{ path: `${slug}.svg`, content: svgContent, language: "image/svg+xml" }],
    };
}

function validateHtmlDeliverableIssues(payload: DeliverablePayload, task: TaskRecord): string[] {
    const issues: string[] = [];
    const jsFiles = payload.files.filter((f) => /\.(m?js)$/i.test(f.path));

    // Check inline <script> blocks if single index.html has inline JS
    const inlineScripts: string[] = [];
    if (jsFiles.length === 0) {
        const htmlContent = payload.files[0]?.content ?? payload.content;
        for (const m of htmlContent.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)) {
            if (m[1]?.trim()) inlineScripts.push(m[1]);
        }
    }

    for (const js of jsFiles) {
        try {
            new vm.Script(js.content);
        } catch (err) {
            issues.push(
                `JavaScript syntax error in ${js.path}: ${err instanceof Error ? err.message : String(err)}`,
            );
        }
        if (/\.replace\(\s*\/e\/g/.test(js.content)) {
            issues.push(
                `${js.path} uses /\.replace(\/e\/g...)\/ which corrupts Math.exp and identifiers containing 'e'. Use /\\be\\b/g instead.`,
            );
        }
    }

    for (let i = 0; i < inlineScripts.length; i++) {
        try {
            new vm.Script(inlineScripts[i]);
        } catch (err) {
            issues.push(
                `Inline <script> syntax error (#${i + 1}): ${err instanceof Error ? err.message : String(err)}`,
            );
        }
    }

    const htmlAll = payload.files
        .filter((f) => /\.html?$/i.test(f.path))
        .map((f) => f.content)
        .join("\n");
    const jsAll = jsFiles.map((f) => f.content).join("\n") + "\n" + inlineScripts.join("\n");
    const taskText = `${task.title} ${task.description}`.toLowerCase();

    // Detect forbidden CLI/terminal build for interactive web apps/games
    const looksCliOnly =
        /\bcommand[-\s]?line\b|\(cli\)|\benter move\b|\btype a command\b/i.test(htmlAll + "\n" + jsAll) &&
        /<pre\b[^>]*id=["']output["']/i.test(htmlAll);
    if (looksCliOnly) {
        issues.push(
            "Build uses a CLI/terminal text console instead of a graphical click-interactive GUI UI. Rebuild with clickable visual buttons/board/canvas.",
        );
    }

    // Specific sanity checks for Calculator apps
    if (/\bcalculator\b/i.test(taskText)) {
        if (/Math\.sin\(|Math\.cos\(|Math\.tan\(|Math\.sqrt\(/i.test(jsAll) && !/>[\s]*\)[\s]*</.test(htmlAll)) {
            issues.push(
                "Scientific calculator inserts opening '(' functions (sin/cos/sqrt/log) without a ')' closing parenthesis button or auto-closing evaluator.",
            );
        }
        if (/constants\s*[:=]\s*\{/.test(jsAll) && /['"]?pi['"]?\s*:/.test(jsAll) && !/['"]π['"]\s*:/.test(jsAll) && /π/.test(htmlAll + jsAll)) {
            issues.push(
                "Calculator constants object defines 'pi' instead of 'π', causing expressions with 'π' to evaluate to NaN/Error. Include both 'π': Math.PI and 'pi': Math.PI.",
            );
        }
        if (/data-value=["']log10\(["']/.test(htmlAll) && !/\blog10\s*:/.test(jsAll)) {
            issues.push("HTML button uses data-value='log10(' but JS functions map only defines 'log'. Match data-value='log(' or add log10 to functions.");
        }
        if (/data-value=["']pow\(["']/.test(htmlAll)) {
            issues.push("Use infix '^' operator (data-value='^') for x^y power button instead of 'pow('.");
        }
        if (/\.repeat\(\s*open\s*-\s*close\s*\)/.test(jsAll)) {
            issues.push("Wrap parenthesis auto-close count in Math.max(0, open - close) so extra ')' never throws RangeError.");
        }
        if (/throw\s+new\s+Error\([^)]*parenthes/i.test(jsAll) && !/Math\.max\(0,\s*open\s*-\s*close\)|unclosed/i.test(jsAll)) {
            issues.push("Auto-close unclosed '(' parentheses before evaluating so clicking sin/sqrt + number + '=' succeeds without throwing Mismatched parentheses.");
        }
        if (/function\s+toRPN|toRPN\s*\(/.test(jsAll) && !/u-|neg|unary/i.test(jsAll)) {
            issues.push("Shunting-yard parser (toRPN) must handle unary negation (e.g. -5 + 2, (-3)) cleanly instead of failing with stack underflow.");
        }
        if (/<!doctype|<html/i.test(htmlAll) && /id=["']display["']/.test(htmlAll) && !/Error/i.test(jsAll)) {
            // noop guard; JS error check already runs above
        }
        if (!/<button\b/i.test(htmlAll)) {
            issues.push("Calculator is missing clickable HTML <button> elements.");
        }
    }

    // Specific sanity checks for Tic-Tac-Toe
    if (/tic[\s-]*tac[\s-]*toe/i.test(taskText)) {
        const buttonCount = (htmlAll.match(/<button\b/gi) ?? []).length;
        const createsButtonsInJs = /createElement\(\s*['"]button['"]\s*\)/i.test(jsAll);
        if (buttonCount < 9 && !createsButtonsInJs) {
            issues.push(
                "Tic-Tac-Toe must render a graphical 3x3 grid of clickable cell buttons or dynamically created buttons immediately on load.",
            );
        }
    }

    // Keybinding verification: if shortcuts or <kbd> are advertised in UI, ensure keydown listener exists
    if (/<kbd\b/i.test(htmlAll) || /\bshortcut|\bhotkey|\bpress\s+[A-Z0-9]\b/i.test(htmlAll)) {
        if (!/addEventListener\(\s*['"]key(down|up)['"]|onkey(down|up)\s*=/i.test(jsAll)) {
            issues.push(
                "UI displays keyboard shortcuts / <kbd> hints without registering a working window keydown event listener in app.js.",
            );
        }
    }

    return issues;
}

function parseHtmlProjectResponse(rawText: string, task: TaskRecord): DeliverablePayload {
    const summaryMatch = rawText.match(/^SUMMARY:\s*(.+)$/im);
    const summary = summaryMatch?.[1]?.trim() || `Interactive web app built for "${task.title}"`;

    // Extract multi-file blocks: FILE: <path> followed by ```lang ... ```
    const fileBlockRe = /FILE:\s*([^\r\n]+)\r?\n```([a-zA-Z0-9_-]*)\r?\n([\s\S]*?)```/gi;
    const files: TaskResultFile[] = [];
    for (const match of rawText.matchAll(fileBlockRe)) {
        const filePath = match[1].trim().replace(/^["'`]|["'`]$/g, "");
        const fenceLang = match[2];
        const fileContent = match[3].trim();
        if (filePath && fileContent) {
            files.push({
                path: filePath,
                content: fileContent,
                language: inferLanguage(filePath, fenceLang),
            });
        }
    }

    if (files.length > 0) {
        const previewHtml = bundleFilesIntoPreviewHtml(files, task.title);
        return {
            resultType: "html",
            summary,
            content: previewHtml,
            files,
        };
    }

    // Fallback: single fenced ```html ... ``` or raw <!doctype html>
    const fencedHtml = rawText.match(/```html\s*\n([\s\S]*?)```/i);
    if (fencedHtml?.[1]) {
        const content = fencedHtml[1].trim();
        return {
            resultType: "html",
            summary,
            content,
            files: [{ path: "index.html", content, language: "html" }],
        };
    }

    const docStart = rawText.search(/<!doctype\s+html|<html[\s>]/i);
    if (docStart >= 0) {
        const htmlSlice = rawText.slice(docStart).replace(/```\s*$/, "").trim();
        return {
            resultType: "html",
            summary,
            content: htmlSlice,
            files: [{ path: "index.html", content: htmlSlice, language: "html" }],
        };
    }

    const wrapped = bundleFilesIntoPreviewHtml(
        [{ path: "index.html", content: rawText.trim(), language: "html" }],
        task.title,
    );
    return {
        resultType: "html",
        summary,
        content: wrapped,
        files: [{ path: "index.html", content: wrapped, language: "html" }],
    };
}

function parseMarkdownOrJsonResponse(rawText: string, task: TaskRecord): DeliverablePayload {
    let cleaned = rawText.trim();
    const jsonFenceMatch = cleaned.match(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i);
    if (jsonFenceMatch) {
        cleaned = jsonFenceMatch[1].trim();
    }

    try {
        const parsed = JSON.parse(cleaned) as Partial<{
            resultType: string;
            summary: string;
            content: string;
            files: TaskResultFile[];
        }>;
        if (parsed && typeof parsed.content === "string" && parsed.content.trim()) {
            const type =
                parsed.resultType === "html"
                    ? "html"
                    : parsed.resultType === "svg"
                      ? "svg"
                      : "markdown";
            const defaultName =
                type === "html" ? "index.html" : type === "svg" ? "diagram.svg" : "result.md";
            const files =
                Array.isArray(parsed.files) && parsed.files.length > 0
                    ? parsed.files
                    : [{ path: defaultName, content: parsed.content.trim(), language: type }];
            return {
                resultType: type,
                summary:
                    typeof parsed.summary === "string" && parsed.summary.trim()
                        ? parsed.summary.trim()
                        : `Completed "${task.title}"`,
                content: parsed.content.trim(),
                files,
            };
        }
    } catch {
        // Fall through
    }

    if (/^\s*(?:<\?xml[\s\S]*?)?<svg[\s>][\s\S]*<\/svg>\s*$/i.test(rawText)) {
        return parseSvgTaskResponse(rawText, task);
    }

    if (/<!doctype\s+html|<html[\s>]/i.test(rawText) || /^FILE:\s+/im.test(rawText)) {
        return parseHtmlProjectResponse(rawText, task);
    }

    const mdContent = rawText.trim() || `Task "${task.title}" completed.`;
    return {
        resultType: "markdown",
        summary: `Completed "${task.title}"`,
        content: mdContent,
        files: [{ path: "result.md", content: mdContent, language: "markdown" }],
    };
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function emitProgress(
    taskId: string,
    progress: number,
    progressStage: string,
    extra: Partial<TaskRecord> = {},
): Promise<TaskRecord | undefined> {
    const updated = await updateTaskExecutionState(taskId, {
        progress,
        progressStage,
        ...extra,
    });
    if (updated) {
        taskEvents.emit("task-update", updated);
    }
    return updated;
}

async function generateDeliverableWithFailover(
    task: TaskRecord,
): Promise<DeliverablePayload & { providerUsed: string; providerTier: ProviderTier }> {
    if (isSvgTask(task)) {
        const svgSystem = `You are a Principal SVG & Vector Designer crafting clean, crisp, dark-mode SVG graphics.
Output format (STRICT):
SUMMARY: <1 sentence description>
\`\`\`svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 900 560" width="100%" height="100%">
  ...rich multi-layer vector geometry, gradients, labels, glow filters, no external images, NO <script> tags...
</svg>
\`\`\`
Use deep dark background (#050814 / #0b1329) with vibrant cyan (#38bdf8), indigo (#818cf8), emerald (#10b981), amber (#f59e0b) vector styling.`;

        const svgMessages = [
            { role: "system" as const, content: svgSystem },
            { role: "user" as const, content: `Create a high-craft SVG for:\nTitle: ${task.title}\nDetails: ${task.description}` },
        ];

        if (process.env.GROQ_API_KEY && !isGroqCoolingDown()) {
            try {
                const m = createGroqModel({ tier: "pro", temperature: 0.25, maxTokens: 4096 });
                const res = await m.invoke(svgMessages);
                return {
                    ...parseSvgTaskResponse(extractTextContent(res.content), task),
                    providerUsed: "groq",
                    providerTier: "groq",
                };
            } catch (error) {
                if (!isGroqFailoverError(error)) throw error;
                markGroqCooldown(error);
            }
        }
        if (process.env.GOOGLE_API_KEY && !isGeminiCoolingDown()) {
            try {
                cache.recordGeminiFallback();
                const geminiEst = await getEstimatedDurationMs("svg", "gemini");
                await emitProgress(task.id, 42, `Switching to Gemini (${GEMINI_MODEL})...`, {
                    etaAt: new Date(Date.now() + geminiEst),
                });
                const m = createGeminiModel({ temperature: 0.25, maxOutputTokens: 4096 });
                const res = await m.invoke(svgMessages);
                return {
                    ...parseSvgTaskResponse(extractTextContent(res.content), task),
                    providerUsed: `gemini:${GEMINI_MODEL}`,
                    providerTier: "gemini",
                };
            } catch (error) {
                markGeminiCooldown(error);
            }
        }
        cache.recordOllamaFallback();
        const ollamaEst = await getEstimatedDurationMs("svg", "ollama");
        await emitProgress(task.id, 48, `Using local Ollama (${OLLAMA_MODEL})...`, {
            etaAt: new Date(Date.now() + ollamaEst),
        });
        const m = createOllamaModel({ temperature: 0.2, numPredict: 3072 });
        const res = await m.invoke(svgMessages);
        return {
            ...parseSvgTaskResponse(extractTextContent(res.content), task),
            providerUsed: `ollama:${OLLAMA_MODEL}`,
            providerTier: "ollama",
        };
    }

    if (isImageTask(task)) {
        const imgEst = await getEstimatedDurationMs("image", "gemini");
        await emitProgress(task.id, 42, `Generating AI image (${GEMINI_IMAGE_MODEL})...`, {
            etaAt: new Date(Date.now() + imgEst),
        });
        const img = await generateImageWithGemini(`${task.title}. ${task.description}`);
        const ext = img.mimeType.includes("svg")
            ? "svg"
            : img.mimeType.includes("jpeg")
              ? "jpg"
              : img.mimeType.includes("webp")
                ? "webp"
                : "png";
        const slug =
            task.title
                .toLowerCase()
                .replace(/[^a-z0-9]+/g, "-")
                .replace(/^-|-$/g, "") || "generated-image";
        return {
            resultType: "image",
            summary: img.caption,
            content: img.dataUrl,
            files: [
                {
                    path: `${slug}.${ext}`,
                    content: img.dataUrl,
                    language: img.mimeType,
                },
            ],
            providerUsed: `gemini:${img.modelUsed}`,
            providerTier: img.modelUsed.includes("SVG fallback") ? getActiveProviderTier() : "gemini",
        };
    }

    const htmlProject = isHtmlProjectTask(task);
    const { tier, maxTokens } = selectModelForTask(task, htmlProject);

    const systemPrompt = htmlProject
        ? `You are a Principal Frontend Engineer building bug-free, visually stunning, 100% graphical dark-mode interactive web applications that run directly inside a sandboxed browser iframe.

Output Format (STRICT — do NOT wrap in JSON):
SUMMARY: <one clear sentence describing what you built>
FILE: index.html
\`\`\`html
<!doctype html>
...HTML referencing ./styles.css and ./app.js...
\`\`\`
FILE: styles.css
\`\`\`css
...pure standard CSS (@keyframes, glassmorphism, glow, responsive layout)...
\`\`\`
FILE: app.js
\`\`\`js
...complete bug-free vanilla JavaScript brain...
\`\`\`

CRITICAL ENGINEERING RULES (MUST FOLLOW OR BUILD FAILS):
1. **100% GRAPHICAL GUI ONLY — NEVER CLI / TERMINAL / COMMAND CONSOLE**:
   - Even if the prompt mentions "CLI", "command line", "Python", or "terminal", ALWAYS build a **clickable, tap-friendly graphical browser UI** (never a <pre> console asking users to type "A1" or commands!).
   - For **Tic-Tac-Toe / Board Games**: Render a prominent, responsive **3x3 grid of clickable <button> cells** immediately on page load (no hidden board, no command typing!), with **2-Player** AND **vs Smart AI** mode toggle, **New Game / Reset** button, scoreboard (X / Draws / O), animated turn indicator, and winning cell highlight.
   - For **Calculators / Scientific Calculators**:
     - Include full clickable keypad: digits \`0-9\`, \`.\`, \`(\`, \`)\`, \`+\`, \`−\`, \`×\`, \`÷\`, \`=\`, \`C\` / \`AC\`, \`⌫\` backspace, \`±\`, \`%\`, plus scientific keys (\`sin\`, \`cos\`, \`tan\`, \`√\`, \`log\`, \`ln\`, \`x²\`, \`xʸ\`, \`π\`, \`e\`, \`!\`).
     - Include **DEG/RAD** toggle for trig functions and a working History panel & Unit Converter tab.
     - **ZERO EVALUATION BUGS**: NEVER use \`.replace(/e/g, ...)\` (it breaks \`Math.exp\` -> \`Math.2.718xp\`). Build a safe recursive-descent or shunting-yard parser where:
       (a) constants map includes BOTH \`'π': Math.PI, 'pi': Math.PI, 'e': Math.E\`;
       (b) unary minus (\`-5 + 2\`, \`2 * -3\`, \`(-3)^2\`) AND implicit multiplication (\`2π\`, \`3(4)\`, \`2sin(30)\`) work accurately;
       (c) clicking \`sin\`, \`cos\`, \`tan\`, \`log\`, \`ln\`, \`√\` inserts \`sin(\`, \`cos(\`, \`tan(\`, \`log(\`, \`ln(\`, \`sqrt(\` (exact keys matching your functions map — do NOT mismatch \`log10(\` vs \`log\`), power button \`xʸ\` MUST insert infix \`^\` (NOT \`pow(\`), and pressing \`=\` auto-closes \`Math.max(0, open - close)\` unclosed \`(\` cleanly;
       (d) clear \`"Error"\` automatically when any key is pressed, chain from the previous numeric result smoothly (\`5 * 2 = 10\`, then \`+ 5 = 15\`), and handle invalid input/div-by-0 cleanly.
2. **NO \`@apply\` IN \`styles.css\`**:
   - We use Tailwind Play CDN (\`<script src="https://cdn.tailwindcss.com"></script>\`). Tailwind utility classes go on HTML elements, while \`styles.css\` MUST use valid pure standard CSS rules and \`@keyframes\` — NEVER \`@apply\` inside \`styles.css\`.
3. **Dark-Mode Palette & Responsive UI**:
   - Deep space navy (\`#050814\`, \`#0b1329\`, \`#0f172a\`), cyan (\`#38bdf8\`), indigo (\`#818cf8\`), emerald (\`#10b981\`), amber (\`#f59e0b\`), rose (\`#f43f5e\`). Works crisply on mobile (360px) to desktop.
4. **JavaScript Stability & 100% Working Key Bindings**:
   - Attach listeners after DOM ready (or via \`defer\`), guard all \`localStorage\` calls in \`try { ... } catch {}\`, and verify every button selector exists.
   - **EVERY keyboard shortcut / keybinding shown or mentioned in the UI MUST ACTUALLY WORK**: bind \`window.addEventListener('keydown', ...)\`, ignore events only when typing inside editable <input>/<textarea>/<select> elements (NOT readonly displays), match keys case-insensitively (\`e.key.toLowerCase()\`), and set \`document.body.tabIndex = -1; document.body.focus();\` on load/click so key presses work immediately inside sandboxed iframes. Never display unimplemented keybinding hints.`
        : `You are an autonomous Task Execution Engine inside Nexora, a dark-mode platform.
Return ONLY valid JSON (no markdown fence around the JSON):
{"resultType":"markdown"|"svg"|"html","summary":"1-2 sentence summary","content":"..."}

Rules:
- For flowcharts/diagrams: use valid \`\`\`mermaid blocks (flowchart TB / flowchart LR / sequenceDiagram). Quote node labels containing parentheses, slashes, commas, or colons (e.g. S["Object Store (GCS / S3)"]). Never reuse a node ID as a subgraph ID.
- For SVG artwork/diagrams: embed clean \`\`\`svg blocks (or return resultType:"svg" with pure <svg> markup and zero <script> tags).
- For checklists, plans, docs, or code answers: return structured GitHub-Flavored Markdown with language-tagged code blocks and tables.`;

    const sanitizedDescription = htmlProject
        ? task.description.replace(/\bwith\s+a\s+command[-\s]?line\s+interface\b/gi, "with an interactive graphical browser UI")
        : task.description;

    const userPrompt = htmlProject
        ? `Build a 100% graphical, click-interactive, bug-free multi-file browser web app (index.html, styles.css, app.js):\nTitle: ${task.title}\nRequirements: ${sanitizedDescription}\nPriority: ${task.priority}\nImportant: Every button, game cell, math operation, and tab must work smoothly inside a sandboxed iframe without errors.`
        : `Task: ${task.title}\nDetails: ${task.description}\nPriority: ${task.priority}`;

    const messages = [
        { role: "system" as const, content: systemPrompt },
        { role: "user" as const, content: userPrompt },
    ];

    const invokeAndValidate = async (
        invokeFn: (msgs: typeof messages) => Promise<string>,
        providerUsed: string,
        providerTier: ProviderTier,
    ): Promise<DeliverablePayload & { providerUsed: string; providerTier: ProviderTier }> => {
        const raw = await invokeFn(messages);
        let parsed = htmlProject
            ? parseHtmlProjectResponse(raw, task)
            : parseMarkdownOrJsonResponse(raw, task);

        if (parsed.resultType === "html") {
            const issues = validateHtmlDeliverableIssues(parsed, task);
            if (issues.length > 0) {
                await emitProgress(task.id, 84, `Auto-fixing ${issues.length} UI/JS issue(s)...`);
                const repairMessages = [
                    ...messages,
                    { role: "user" as const, content: `Fix all of these issues in your generated app and output the complete corrected SUMMARY + FILE blocks (index.html, styles.css, app.js):\n- ${issues.join("\n- ")}` },
                ];
                try {
                    const repairedRaw = await invokeFn(repairMessages);
                    const repaired = parseHtmlProjectResponse(repairedRaw, task);
                    if (validateHtmlDeliverableIssues(repaired, task).length < issues.length || validateHtmlDeliverableIssues(repaired, task).length === 0) {
                        parsed = repaired;
                    }
                } catch {
                    // Keep original parsed output if repair attempt fails
                }
            }
        }

        return { ...parsed, providerUsed, providerTier };
    };

    // Tier 1: Groq
    if (process.env.GROQ_API_KEY && !isGroqCoolingDown()) {
        const chosenGroqModel = tier === "pro" ? GROQ_PRO_MODEL : GROQ_FAST_MODEL;
        try {
            console.log(`[LLM Tier 1 -> Groq] Task "${task.title}" using model: ${chosenGroqModel}`);
            const groqModel = createGroqModel({
                tier,
                temperature: 0.2,
                maxTokens,
            });
            const out = await invokeAndValidate(
                async (msgs) => extractTextContent((await groqModel.invoke(msgs)).content),
                chosenGroqModel,
                "groq",
            );
            console.log(`[LLM Tier 1 -> Groq] Task "${task.title}" completed with ${chosenGroqModel}`);
            return out;
        } catch (error) {
            if (!isGroqFailoverError(error)) {
                throw error;
            }
            markGroqCooldown(error);
        }
    } else {
        console.log(
            `[LLM Tier 1 -> Groq SKIPPED] Cooling down -> Switching task "${task.title}" to Tier 2: Gemini (${GEMINI_MODEL})`,
        );
    }

    // Tier 2: Gemini AI (GOOGLE_API_KEY)
    if (process.env.GOOGLE_API_KEY && !isGeminiCoolingDown()) {
        try {
            cache.recordGeminiFallback();
            console.log(`[LLM Tier 2 -> Gemini] Task "${task.title}" using model: ${GEMINI_MODEL}`);
            // Only mention switch; never increase etaAt so countdown never jumps up
            await emitProgress(task.id, 40, `Switching to Gemini (${GEMINI_MODEL})...`);
            const geminiModel = createGeminiModel({
                temperature: 0.2,
                maxOutputTokens: htmlProject ? 8192 : 4096,
            });
            const out = await invokeAndValidate(
                async (msgs) => extractTextContent((await geminiModel.invoke(msgs)).content),
                GEMINI_MODEL,
                "gemini",
            );
            console.log(`[LLM Tier 2 -> Gemini] Task "${task.title}" completed with ${GEMINI_MODEL}`);
            return out;
        } catch (error) {
            markGeminiCooldown(error);
        }
    } else {
        console.log(
            `[LLM Tier 2 -> Gemini SKIPPED] Cooling down -> Switching task "${task.title}" to Tier 3: Ollama (${OLLAMA_MODEL})`,
        );
    }

    // Tier 3: Local Ollama (qwen3.5:2b-q4_K_M)
    cache.recordOllamaFallback();
    console.log(`[LLM Tier 3 -> Ollama] Task "${task.title}" using local model: ${OLLAMA_MODEL}`);
    await emitProgress(task.id, 45, `Using local Ollama (${OLLAMA_MODEL})...`);

    const ollamaModel = createOllamaModel({
        temperature: htmlProject ? 0.2 : 0.15,
        numPredict: htmlProject ? 6144 : 2048,
    });
    const out = await invokeAndValidate(
        async (msgs) => extractTextContent((await ollamaModel.invoke(msgs)).content),
        OLLAMA_MODEL,
        "ollama",
    );
    console.log(`[LLM Tier 3 -> Ollama] Task "${task.title}" completed with ${OLLAMA_MODEL}`);
    return out;
}

async function runTaskPipeline(
    task: TaskRecord,
    force = false,
    expectedMs = 10_000,
    category: TaskCategory = "html",
): Promise<void> {
    let tickTimer: NodeJS.Timeout | null = null;
    try {
        const key = deliverableCacheKey(task);

        await sleep(160);
        await emitProgress(task.id, 14, "Checking Redis deliverable cache...");

        if (!force) {
            const cachedDeliverable = await cache.getJson<DeliverablePayload>(key);
            if (cachedDeliverable) {
                cache.recordLlmSaved(2400);
                await emitProgress(task.id, 72, "Cache hit! Restoring deliverable...", {
                    etaAt: new Date(Date.now() + 500),
                });
                await sleep(180);
                await emitProgress(task.id, 100, "Completed (Cached — $0 LLM cost)", {
                    status: "completed",
                    etaAt: null,
                    resultType: cachedDeliverable.resultType,
                    resultSummary: cachedDeliverable.summary,
                    resultContent: cachedDeliverable.content,
                    resultFiles: cachedDeliverable.files,
                    errorMessage: null,
                });
                return;
            }
        }

        const aiStartMs = Date.now();
        const activeTierNow = getActiveProviderTier();
        const activeModelLabel =
            activeTierNow === "groq"
                ? (category === "html" ? GROQ_PRO_MODEL : GROQ_FAST_MODEL)
                : activeTierNow === "gemini"
                  ? GEMINI_MODEL
                  : OLLAMA_MODEL;
        await emitProgress(task.id, 24, `Building with ${activeModelLabel}...`);

        const stages = [
            `Designing UI (${activeModelLabel})...`,
            `Writing JS logic & keybindings (${activeModelLabel})...`,
            "Validating syntax & state edge cases...",
            "Packaging deliverable...",
        ];

        tickTimer = setInterval(() => {
            const elapsed = Date.now() - aiStartMs;
            const fraction = elapsed / Math.max(2_500, expectedMs);
            // Smooth asymptotic curve approaching 89% as elapsed nears expected ETA
            const smoothPct = Math.min(89, Math.max(24, Math.round(24 + 65 * (1 - Math.exp(-2.2 * fraction)))));
            const stageIdx = Math.min(stages.length - 1, Math.floor((smoothPct - 24) / 16));
            void emitProgress(task.id, smoothPct, stages[stageIdx]).catch(() => {});
        }, 650);

        const { providerUsed, providerTier, ...deliverable } = await generateDeliverableWithFailover(task);
        const aiDurationMs = Date.now() - aiStartMs;

        if (tickTimer) {
            clearInterval(tickTimer);
            tickTimer = null;
        }

        await recordObservedDuration(category, providerTier, aiDurationMs);
        await cache.setJson(key, deliverable, DELIVERABLE_CACHE_TTL_SECONDS);
        await emitProgress(task.id, 95, "Saving build files & telemetry...");
        await sleep(160);

        const doneStage = `Completed (${providerUsed})`;

        await emitProgress(task.id, 100, doneStage, {
            status: "completed",
            etaAt: null,
            resultType: deliverable.resultType,
            resultSummary: deliverable.summary,
            resultContent: deliverable.content,
            resultFiles: deliverable.files,
            errorMessage: null,
        });
    } catch (error) {
        if (tickTimer) {
            clearInterval(tickTimer);
            tickTimer = null;
        }
        const message = error instanceof Error ? error.message : String(error);
        await emitProgress(task.id, 0, "Failed — click Start to retry", {
            status: "todo",
            etaAt: null,
            errorMessage: message,
        }).catch(() => {});
    } finally {
        runningTasks.delete(task.id);
        void drainPendingQueue();
    }
}

function sortPendingQueue(): void {
    pendingQueue.sort(
        (a, b) => b.priorityScore - a.priorityScore || a.enqueuedAt - b.enqueuedAt,
    );
}

async function refreshQueuedStages(): Promise<void> {
    sortPendingQueue();
    for (let i = 0; i < pendingQueue.length; i++) {
        const item = pendingQueue[i];
        const t = await getTaskById(item.taskId).catch(() => undefined);
        if (!t || t.status === "completed") continue;
        await emitProgress(item.taskId, 0, `Queued (#${i + 1} • ${t.priority} priority) — waiting`, {
            status: "todo",
            etaAt: null,
        }).catch(() => {});
    }
}

async function drainPendingQueue(): Promise<void> {
    if (runningTasks.size > 0) return;
    sortPendingQueue();
    while (pendingQueue.length > 0) {
        const next = pendingQueue.shift()!;
        const fresh = await getTaskById(next.taskId).catch(() => undefined);
        if (!fresh) continue;
        if (fresh.status === "completed" && fresh.resultContent && !next.force) continue;
        await dispatchTaskExecution(fresh, next.force);
        return;
    }
}

async function dispatchTaskExecution(
    existing: TaskRecord,
    force: boolean,
): Promise<{ started: boolean; queued: boolean; task: TaskRecord }> {
    runningTasks.add(existing.id);

    const category = getTaskCategory(existing);
    const activeProvider = getActiveProviderTier();
    const estMs = await getEstimatedDurationMs(category, activeProvider);
    const now = new Date();
    const etaAt = new Date(now.getTime() + estMs);
    const initialModel =
        activeProvider === "groq"
            ? (category === "html" ? GROQ_PRO_MODEL : GROQ_FAST_MODEL)
            : activeProvider === "gemini"
              ? GEMINI_MODEL
              : OLLAMA_MODEL;

    const startedTask = await emitProgress(existing.id, 6, `Starting (${initialModel})...`, {
        status: "in_progress",
        startedAt: now,
        etaAt,
        errorMessage: null,
    });

    const activeTask = startedTask ?? {
        ...existing,
        status: "in_progress",
        progress: 6,
        progressStage: `Starting (${initialModel})...`,
        startedAt: now,
        etaAt,
    };

    void runTaskPipeline(activeTask, force, estMs, category);
    return { started: true, queued: false, task: activeTask };
}

export async function startAutonomousTask(
    taskId: string,
    options: { force?: boolean } = {},
): Promise<{ started: boolean; queued?: boolean; task: TaskRecord }> {
    const existing = await getTaskById(taskId);
    if (!existing) {
        throw new Error(`Task not found for id: ${taskId}`);
    }

    if (runningTasks.has(taskId)) {
        return { started: false, queued: false, task: existing };
    }

    if (existing.status === "completed" && existing.resultContent && !options.force) {
        return { started: false, queued: false, task: existing };
    }

    // Strict single-concurrency priority queue: only 1 task executes at a time; highest priority runs next
    if (runningTasks.size > 0) {
        const score = PRIORITY_WEIGHT[existing.priority] ?? 2;
        const already = pendingQueue.find((q) => q.taskId === taskId);
        if (already) {
            already.force = Boolean(options.force);
            already.priorityScore = score;
        } else {
            pendingQueue.push({
                taskId,
                force: Boolean(options.force),
                priorityScore: score,
                enqueuedAt: Date.now(),
            });
        }
        await refreshQueuedStages();
        const updated = (await getTaskById(taskId)) ?? existing;
        return { started: false, queued: true, task: updated };
    }

    return dispatchTaskExecution(existing, Boolean(options.force));
}

export function isTaskRunning(taskId: string): boolean {
    return runningTasks.has(taskId);
}
