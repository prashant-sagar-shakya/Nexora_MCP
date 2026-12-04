import mermaid from "mermaid";
import React, { createContext, useContext, useEffect, useId, useRef, useState } from "react";
import { createRoot, Root } from "react-dom/client";
import ReactMarkdown, { Components } from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import remarkGfm from "remark-gfm";

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const KnownTasksContext = createContext<{ loaded: boolean; ids: Set<string> }>({
    loaded: false,
    ids: new Set(),
});

function ChatMarkdownImage({ src, alt }: { src?: string; alt?: string }) {
    const known = useContext(KnownTasksContext);
    const [broken, setBroken] = useState(false);

    const taskRawMatch = src?.match(/^\/api\/tasks\/([^/]+)\/raw(?:[?#].*)?$/i);
    if (taskRawMatch) {
        const rawId = taskRawMatch[1];
        if (!UUID_V4_RE.test(rawId) || (known.loaded && !known.ids.has(rawId))) {
            return (
                <div className="md-img-missing">
                    Image unavailable{alt ? ` (${alt})` : ""} — task was deleted or invalid.
                </div>
            );
        }
        if (!known.loaded) {
            return <div className="md-img-missing">Checking image...</div>;
        }
    }

    if (!src || broken) {
        return <div className="md-img-missing">Image unavailable{alt ? `: ${alt}` : ""}</div>;
    }

    return <img src={src} alt={alt ?? "Image"} onError={() => setBroken(true)} />;
}

export interface ChatMessageItem {
    id: string;
    dbId?: string;
    role: "user" | "assistant";
    text: string;
    pending?: boolean;
    model?: string;
    timestamp?: string;
}

export interface ChatThreadCallbacks {
    onEditMessage?: (msg: ChatMessageItem, nextText: string) => Promise<boolean> | boolean | void;
    onDeleteMessage?: (msg: ChatMessageItem) => Promise<void> | void;
}

let mermaidInitialized = false;
function ensureMermaidInit() {
    if (mermaidInitialized) return;
    mermaidInitialized = true;
    mermaid.initialize({
        startOnLoad: false,
        theme: "base",
        securityLevel: "loose",
        themeVariables: {
            darkMode: true,
            background: "#070d1f",
            primaryColor: "#132142",
            primaryBorderColor: "#38bdf8",
            primaryTextColor: "#f8fafc",
            secondaryColor: "#1e1b4b",
            secondaryBorderColor: "#818cf8",
            secondaryTextColor: "#e2e8f0",
            tertiaryColor: "#0f172a",
            tertiaryBorderColor: "#334155",
            tertiaryTextColor: "#cbd5e1",
            lineColor: "#38bdf8",
            textColor: "#f1f5f9",
            edgeLabelBackground: "#0b1329",
            clusterBkg: "#0b142c",
            clusterBorder: "#38bdf8",
            fontFamily: "Inter, Segoe UI, system-ui, sans-serif",
            fontSize: "14px",
        },
        flowchart: {
            curve: "basis",
            htmlLabels: true,
            padding: 18,
            nodeSpacing: 42,
            rankSpacing: 52,
            useMaxWidth: true,
        },
        sequence: {
            actorBkg: "#132142",
            actorBorder: "#38bdf8",
            actorTextColor: "#f8fafc",
            signalColor: "#7dd3fc",
            signalTextColor: "#f8fafc",
            labelBoxBkgColor: "#0b1329",
            labelBoxBorderColor: "#38bdf8",
            noteBkgColor: "#1e293b",
            noteBorderColor: "#818cf8",
            noteTextColor: "#f8fafc",
        },
    });
}

const MERMAID_START_RE =
    /^(flowchart\s+(?:TB|TD|BT|RL|LR)|graph\s+(?:TB|TD|BT|RL|LR)|sequenceDiagram|stateDiagram(?:-v2)?|classDiagram|erDiagram|gantt|pie|mindmap|gitGraph)\b/;

/**
 * Automatically wraps raw pasted Mermaid diagrams (when the user or LLM omits ```mermaid fences)
 * so they execute and render as live visual flowcharts.
 */
function autoFenceMermaidBlocks(markdown: string): string {
    const lines = String(markdown ?? "").split(/\r?\n/);
    const out: string[] = [];
    let inFence = false;
    let inAutoMermaid = false;
    let subgraphDepth = 0;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const trimmed = line.trim();

        if (/^```/.test(trimmed)) {
            if (inAutoMermaid) {
                out.push("```");
                inAutoMermaid = false;
                subgraphDepth = 0;
            }
            inFence = !inFence;
            out.push(line);
            continue;
        }

        if (!inFence && !inAutoMermaid && MERMAID_START_RE.test(trimmed)) {
            inAutoMermaid = true;
            subgraphDepth = 0;
            out.push("```mermaid");
            out.push(line);
            continue;
        }

        if (inAutoMermaid) {
            if (/^subgraph\b/i.test(trimmed)) subgraphDepth++;
            else if (trimmed === "end" && subgraphDepth > 0) subgraphDepth--;

            const looksLikeMermaidLine =
                trimmed === "" ||
                subgraphDepth > 0 ||
                /^(subgraph|end|style|classDef|class|linkStyle|click|direction|participant|actor|Note|loop|alt|else|opt|par|activate|deactivate|state|section|title)\b/i.test(
                    trimmed,
                ) ||
                /(-->|---|-\.-|-\.->|==>|-.->|--\||::|\[\[|\[|\(\(|\(|\{\{|\{)/.test(trimmed);

            if (!looksLikeMermaidLine) {
                out.push("```");
                inAutoMermaid = false;
                out.push(line);
            } else {
                out.push(line);
            }
            continue;
        }

        out.push(line);
    }

    if (inAutoMermaid) {
        out.push("```");
    }

    return out.join("\n");
}

/**
 * Normalizes common LLM/user Mermaid syntax pitfalls:
 * 1. Quotes unquoted node labels containing parentheses, slashes, commas, or colons (e.g. S[Object Store (e.g., GCS/ S3)]).
 * 2. Renames subgraph IDs that collide with a node ID inside the same diagram (e.g. subgraph CDN + CDN[Edge CDN Nodes]).
 */
function sanitizeMermaidChart(raw: string): string {
    const lines = raw.trim().split(/\r?\n/);

    // Collect node IDs defined with brackets/shapes so we can detect subgraph ID collisions
    const nodeIds = new Set<string>();
    for (const line of lines) {
        const matches = line.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[|\(|\{)/g);
        for (const m of matches) {
            nodeIds.add(m[1]);
        }
    }

    // Track colliding subgraph names -> safe subgraph alias
    const collidingSubgraphs = new Map<string, string>();
    for (const line of lines) {
        const subMatch = line.trim().match(/^subgraph\s+([A-Za-z_][A-Za-z0-9_]*)\s*$/);
        if (subMatch && nodeIds.has(subMatch[1])) {
            collidingSubgraphs.set(subMatch[1], `sg_${subMatch[1]}`);
        }
    }

    return lines
        .map((line) => {
            let fixed = line;

            // Fix colliding subgraph declaration & style references
            const subMatch = fixed.match(/^(\s*)subgraph\s+([A-Za-z_][A-Za-z0-9_]*)\s*$/);
            if (subMatch && collidingSubgraphs.has(subMatch[2])) {
                const safeId = collidingSubgraphs.get(subMatch[2])!;
                fixed = `${subMatch[1]}subgraph ${safeId}["${subMatch[2]}"]`;
            }

            const styleSubMatch = fixed.match(/^(\s*style\s+)([A-Za-z_][A-Za-z0-9_]*)(\s+.*)$/);
            if (styleSubMatch && collidingSubgraphs.has(styleSubMatch[2])) {
                const safeId = collidingSubgraphs.get(styleSubMatch[2])!;
                fixed = `${styleSubMatch[1]}${safeId}${styleSubMatch[3]}`;
            }

            // Quote unquoted [...] labels containing parentheses, slashes, commas, or dots
            // Ignore [(...)] database cylinders, [[...]] subroutines, and already-quoted ["..."]
            fixed = fixed.replace(
                /(\b[A-Za-z_][A-Za-z0-9_]*)\[(?!\[|\(|")([^\]\n"]*[(),/:][^\]\n"]*)\]/g,
                (_, id: string, label: string) => `${id}["${label.replaceAll('"', "'")}"]`,
            );

            return fixed;
        })
        .join("\n");
}

function extractTextFromChildren(node: React.ReactNode): string {
    if (typeof node === "string" || typeof node === "number") return String(node);
    if (Array.isArray(node)) return node.map(extractTextFromChildren).join("");
    if (React.isValidElement(node)) {
        const props = node.props as { children?: React.ReactNode };
        return extractTextFromChildren(props.children);
    }
    return "";
}

function MermaidBlock({ chart }: { chart: string }) {
    const reactId = useId();
    const [svg, setSvg] = useState<string>("");
    const [error, setError] = useState<string>("");
    const [viewMode, setViewMode] = useState<"diagram" | "code">("diagram");
    const [expanded, setExpanded] = useState(false);
    const [zoom, setZoom] = useState(1);
    const [copied, setCopied] = useState(false);

    const normalizedChart = sanitizeMermaidChart(chart);

    useEffect(() => {
        let cancelled = false;
        ensureMermaidInit();
        const safeId = `mmd_${reactId.replace(/[^a-zA-Z0-9_-]/g, "")}_${Date.now()}`;

        mermaid
            .render(safeId, normalizedChart)
            .then(({ svg: renderedSvg }) => {
                if (!cancelled) {
                    setSvg(renderedSvg);
                    setError("");
                }
            })
            .catch((err) => {
                if (!cancelled) {
                    setError(err instanceof Error ? err.message : "Unable to render diagram");
                    setSvg("");
                }
            });

        return () => {
            cancelled = true;
        };
    }, [normalizedChart, reactId]);

    const handleCopy = async () => {
        try {
            await navigator.clipboard.writeText(chart.trim());
            setCopied(true);
            setTimeout(() => setCopied(false), 1600);
        } catch {
            // ignore clipboard error
        }
    };

    const handleDownloadSvg = () => {
        if (!svg) return;
        const blob = new Blob([svg], { type: "image/svg+xml;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = "flowchart.svg";
        a.click();
        URL.revokeObjectURL(url);
    };

    return (
        <>
            <div className="md-mermaid-block">
                <div className="md-code-header">
                    <span className="md-code-lang">Flowchart</span>
                    <div className="md-mermaid-actions">
                        {svg && (
                            <button
                                type="button"
                                className="md-copy-btn md-expand-btn"
                                onClick={() => {
                                    setZoom(1);
                                    setExpanded(true);
                                }}
                            >
                                Expand
                            </button>
                        )}
                        <button
                            type="button"
                            className="md-copy-btn"
                            onClick={() => setViewMode((m) => (m === "diagram" ? "code" : "diagram"))}
                        >
                            {viewMode === "diagram" ? "Code" : "Diagram"}
                        </button>
                        <button
                            type="button"
                            className={`md-copy-btn${copied ? " copied" : ""}`}
                            onClick={() => void handleCopy()}
                        >
                            {copied ? "Copied!" : "Copy"}
                        </button>
                        {svg && (
                            <button
                                type="button"
                                className="md-copy-btn"
                                onClick={handleDownloadSvg}
                            >
                                SVG
                            </button>
                        )}
                    </div>
                </div>

                {error && <div className="md-mermaid-error">Mermaid syntax issue: {error}</div>}

                {viewMode === "diagram" && svg ? (
                    <div
                        className="md-mermaid-canvas"
                        onClick={() => {
                            setZoom(1);
                            setExpanded(true);
                        }}
                        title="Click to expand flowchart"
                        dangerouslySetInnerHTML={{ __html: svg }}
                    />
                ) : (
                    <pre className="md-pre">
                        <code className="hljs language-mermaid">{chart.trim()}</code>
                    </pre>
                )}
            </div>

            {expanded && svg && (
                <div
                    className="md-mermaid-lightbox"
                    role="dialog"
                    aria-modal="true"
                    onClick={(e) => {
                        if (e.target === e.currentTarget) setExpanded(false);
                    }}
                >
                    <div className="md-mermaid-lightbox-card glass-panel">
                        <div className="md-code-header">
                            <span className="md-code-lang">Interactive Flowchart View</span>
                            <div className="md-mermaid-actions">
                                <button
                                    type="button"
                                    className="md-copy-btn"
                                    onClick={() => setZoom((z) => Math.max(0.5, +(z - 0.2).toFixed(2)))}
                                >
                                    &minus;
                                </button>
                                <span className="md-zoom-label">{Math.round(zoom * 100)}%</span>
                                <button
                                    type="button"
                                    className="md-copy-btn"
                                    onClick={() => setZoom((z) => Math.min(2.5, +(z + 0.2).toFixed(2)))}
                                >
                                    +
                                </button>
                                <button
                                    type="button"
                                    className="md-copy-btn"
                                    onClick={() => setZoom(1)}
                                >
                                    Reset
                                </button>
                                <button
                                    type="button"
                                    className="md-copy-btn"
                                    onClick={handleDownloadSvg}
                                >
                                    Download SVG
                                </button>
                                <button
                                    type="button"
                                    className="md-copy-btn"
                                    onClick={() => setExpanded(false)}
                                >
                                    Close
                                </button>
                            </div>
                        </div>
                        <div className="md-mermaid-lightbox-body">
                            <div
                                className="md-mermaid-zoom-stage"
                                style={{ transform: `scale(${zoom})`, transformOrigin: "top center" }}
                                dangerouslySetInnerHTML={{ __html: svg }}
                            />
                        </div>
                    </div>
                </div>
            )}
        </>
    );
}

function sanitizeSvgElementHtml(rawSvg: string): string {
    const match = rawSvg.match(/<svg[\s\S]*?<\/svg>/i);
    const source = match ? match[0] : rawSvg;
    if (typeof DOMParser === "undefined") return "";
    const doc = new DOMParser().parseFromString(source, "image/svg+xml");
    const parseErr = doc.querySelector("parsererror");
    if (parseErr || !doc.documentElement || doc.documentElement.tagName.toLowerCase() !== "svg") {
        return "";
    }
    const svgEl = doc.documentElement;
    if (!svgEl.getAttribute("xmlns")) {
        svgEl.setAttribute("xmlns", "http://www.w3.org/2000/svg");
    }
    svgEl.querySelectorAll("script, foreignObject").forEach((node) => node.remove());
    const walk = [svgEl, ...Array.from(svgEl.querySelectorAll("*"))];
    for (const node of walk) {
        for (const attr of Array.from(node.attributes)) {
            const name = attr.name.toLowerCase();
            if (name.startsWith("on") || (name.endsWith("href") && /^\s*javascript:/i.test(attr.value))) {
                node.removeAttribute(attr.name);
            }
        }
    }
    return new XMLSerializer().serializeToString(svgEl);
}

function SvgPreviewBlock({ markup }: { markup: string }) {
    const [viewMode, setViewMode] = useState<"preview" | "code">("preview");
    const [expanded, setExpanded] = useState(false);
    const [zoom, setZoom] = useState(1);
    const [copied, setCopied] = useState(false);

    const safeSvg = sanitizeSvgElementHtml(markup);

    const handleCopy = async () => {
        try {
            await navigator.clipboard.writeText(markup.trim());
            setCopied(true);
            setTimeout(() => setCopied(false), 1600);
        } catch {
            // ignore
        }
    };

    const handleDownloadSvg = () => {
        if (!safeSvg) return;
        const blob = new Blob([safeSvg], { type: "image/svg+xml;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = "graphic.svg";
        a.click();
        URL.revokeObjectURL(url);
    };

    return (
        <>
            <div className="md-mermaid-block">
                <div className="md-code-header">
                    <span className="md-code-lang">SVG Vector</span>
                    <div className="md-mermaid-actions">
                        {safeSvg && (
                            <button
                                type="button"
                                className="md-copy-btn md-expand-btn"
                                onClick={() => {
                                    setZoom(1);
                                    setExpanded(true);
                                }}
                            >
                                Expand
                            </button>
                        )}
                        <button
                            type="button"
                            className="md-copy-btn"
                            onClick={() => setViewMode((m) => (m === "preview" ? "code" : "preview"))}
                        >
                            {viewMode === "preview" ? "Code" : "Preview"}
                        </button>
                        <button
                            type="button"
                            className={`md-copy-btn${copied ? " copied" : ""}`}
                            onClick={() => void handleCopy()}
                        >
                            {copied ? "Copied!" : "Copy"}
                        </button>
                        {safeSvg && (
                            <button type="button" className="md-copy-btn" onClick={handleDownloadSvg}>
                                SVG
                            </button>
                        )}
                    </div>
                </div>

                {!safeSvg && (
                    <div className="md-mermaid-error">Invalid SVG XML markup — showing source code.</div>
                )}

                {viewMode === "preview" && safeSvg ? (
                    <div
                        className="md-mermaid-canvas md-svg-canvas"
                        onClick={() => {
                            setZoom(1);
                            setExpanded(true);
                        }}
                        title="Click to expand SVG"
                        dangerouslySetInnerHTML={{ __html: safeSvg }}
                    />
                ) : (
                    <pre className="md-pre">
                        <code className="hljs language-xml">{markup.trim()}</code>
                    </pre>
                )}
            </div>

            {expanded && safeSvg && (
                <div
                    className="md-mermaid-lightbox"
                    role="dialog"
                    aria-modal="true"
                    onClick={(e) => {
                        if (e.target === e.currentTarget) setExpanded(false);
                    }}
                >
                    <div className="md-mermaid-lightbox-card glass-panel">
                        <div className="md-code-header">
                            <span className="md-code-lang">Interactive SVG Viewer</span>
                            <div className="md-mermaid-actions">
                                <button
                                    type="button"
                                    className="md-copy-btn"
                                    onClick={() => setZoom((z) => Math.max(0.4, +(z - 0.2).toFixed(2)))}
                                >
                                    &minus;
                                </button>
                                <span className="md-zoom-label">{Math.round(zoom * 100)}%</span>
                                <button
                                    type="button"
                                    className="md-copy-btn"
                                    onClick={() => setZoom((z) => Math.min(3.0, +(z + 0.2).toFixed(2)))}
                                >
                                    +
                                </button>
                                <button type="button" className="md-copy-btn" onClick={() => setZoom(1)}>
                                    Reset
                                </button>
                                <button type="button" className="md-copy-btn" onClick={handleDownloadSvg}>
                                    Download SVG
                                </button>
                                <button type="button" className="md-copy-btn" onClick={() => setExpanded(false)}>
                                    Close
                                </button>
                            </div>
                        </div>
                        <div className="md-mermaid-lightbox-body">
                            <div
                                className="md-mermaid-zoom-stage"
                                style={{ transform: `scale(${zoom})`, transformOrigin: "top center" }}
                                dangerouslySetInnerHTML={{ __html: safeSvg }}
                            />
                        </div>
                    </div>
                </div>
            )}
        </>
    );
}

function CodeBlock({
    className,
    children,
}: {
    className?: string;
    children: React.ReactNode;
}) {
    const [copied, setCopied] = useState(false);
    const rawCode = extractTextFromChildren(children).replace(/\n$/, "");
    const cleanedClass = (className ?? "").replace(/\bmd-inline-code\b/g, "").trim();
    const langMatch = /language-([\w-]+)/.exec(cleanedClass);
    const language = (langMatch?.[1] ?? "code").toLowerCase();

    if (language === "mermaid" || (language === "code" && MERMAID_START_RE.test(rawCode.trim()))) {
        return <MermaidBlock chart={rawCode} />;
    }

    if (
        (language === "svg" || (language === "xml" && /<svg[\s>]/i.test(rawCode))) &&
        /<svg[\s>][\s\S]*<\/svg>/i.test(rawCode)
    ) {
        return <SvgPreviewBlock markup={rawCode} />;
    }

    const finalClass = cleanedClass.includes("hljs") ? cleanedClass : `hljs ${cleanedClass}`.trim();

    const handleCopy = async () => {
        try {
            await navigator.clipboard.writeText(rawCode);
            setCopied(true);
            setTimeout(() => setCopied(false), 1600);
        } catch {
            // ignore clipboard failure
        }
    };

    return (
        <div className="md-code-block">
            <div className="md-code-header">
                <span className="md-code-lang">{language}</span>
                <button
                    type="button"
                    className={`md-copy-btn${copied ? " copied" : ""}`}
                    onClick={() => void handleCopy()}
                >
                    {copied ? "Copied!" : "Copy"}
                </button>
            </div>
            <pre className="md-pre">
                <code className={finalClass}>{children}</code>
            </pre>
        </div>
    );
}

const markdownComponents: Components = {
    pre({ children }) {
        const firstChild = Array.isArray(children) ? children[0] : children;
        if (React.isValidElement(firstChild)) {
            const props = firstChild.props as {
                className?: string;
                children?: React.ReactNode;
            };
            return <CodeBlock className={props.className}>{props.children}</CodeBlock>;
        }
        return <pre className="md-pre">{children}</pre>;
    },
    code({ className, children, ...rest }) {
        const isBlock = Boolean(className && /(^|\s)(language-|hljs)/.test(className));
        if (isBlock) {
            return (
                <code className={className} {...rest}>
                    {children}
                </code>
            );
        }
        return (
            <code className="md-inline-code" {...rest}>
                {children}
            </code>
        );
    },
    table({ children }) {
        return (
            <div className="md-table-wrap">
                <table>{children}</table>
            </div>
        );
    },
    a({ href, children }) {
        return (
            <a href={href} target="_blank" rel="noopener noreferrer">
                {children}
            </a>
        );
    },
    img({ src, alt }) {
        return <ChatMarkdownImage src={src} alt={alt} />;
    },
};

export function MarkdownContent({ text }: { text: string }) {
    const preparedText = autoFenceMermaidBlocks(text);
    return (
        <div className="md-content">
            <ReactMarkdown
                remarkPlugins={[remarkGfm]}
                rehypePlugins={[[rehypeHighlight, { detect: true, ignoreMissing: true }]]}
                components={markdownComponents}
            >
                {preparedText}
            </ReactMarkdown>
        </div>
    );
}

function ChatThread({
    messages,
    callbacks,
}: {
    messages: ChatMessageItem[];
    callbacks?: ChatThreadCallbacks;
}) {
    const endRef = useRef<HTMLDivElement | null>(null);
    const [editingId, setEditingId] = useState<string | null>(null);
    const [draftText, setDraftText] = useState<string>("");
    const [savingEdit, setSavingEdit] = useState(false);

    useEffect(() => {
        endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
    }, [messages]);

    const handleStartEdit = (msg: ChatMessageItem) => {
        setEditingId(msg.id);
        setDraftText(msg.text);
    };

    const handleCancelEdit = () => {
        setEditingId(null);
        setDraftText("");
    };

    const handleSaveEdit = async (msg: ChatMessageItem) => {
        const trimmed = draftText.trim();
        if (!trimmed || !callbacks?.onEditMessage) return;
        setSavingEdit(true);
        try {
            const ok = await callbacks.onEditMessage(msg, trimmed);
            if (ok !== false) {
                setEditingId(null);
                setDraftText("");
            }
        } finally {
            setSavingEdit(false);
        }
    };

    return (
        <>
            {messages.map((msg) => {
                const isEditing = editingId === msg.id;
                return (
                    <div key={msg.id} className={`msg msg-${msg.role}${msg.pending ? " msg-pending" : ""}`}>
                        <div className="msg-meta-row">
                            <span className="msg-meta">
                                {msg.role === "user" ? "You" : "Nexora AI"}
                            </span>
                            {msg.model && <span className="msg-model-tag">{msg.model}</span>}
                            {msg.timestamp && <span className="msg-time">{msg.timestamp}</span>}
                            {!msg.pending && (
                                <span className="msg-crud-actions">
                                    {callbacks?.onEditMessage && msg.dbId && !isEditing && (
                                        <button
                                            type="button"
                                            className="msg-crud-btn"
                                            onClick={() => handleStartEdit(msg)}
                                            title="Edit message"
                                        >
                                            Edit
                                        </button>
                                    )}
                                    {callbacks?.onDeleteMessage && (
                                        <button
                                            type="button"
                                            className="msg-crud-btn del"
                                            onClick={() => void callbacks.onDeleteMessage?.(msg)}
                                            title="Delete message"
                                        >
                                            &times;
                                        </button>
                                    )}
                                </span>
                            )}
                        </div>
                        <div className="msg-body">
                            {msg.pending ? (
                                <div className="typing-indicator" aria-label="Thinking">
                                    <span></span>
                                    <span></span>
                                    <span></span>
                                    <em>{msg.text}</em>
                                </div>
                            ) : isEditing ? (
                                <div className="msg-edit-box">
                                    <textarea
                                        className="msg-edit-input"
                                        rows={3}
                                        value={draftText}
                                        onChange={(e) => setDraftText(e.target.value)}
                                        onKeyDown={(e) => {
                                            if (e.key === "Escape") {
                                                e.preventDefault();
                                                handleCancelEdit();
                                            } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                                                e.preventDefault();
                                                void handleSaveEdit(msg);
                                            }
                                        }}
                                        autoFocus
                                    />
                                    <div className="msg-edit-actions">
                                        <button
                                            type="button"
                                            className="msg-crud-btn"
                                            disabled={savingEdit}
                                            onClick={() => void handleSaveEdit(msg)}
                                        >
                                            {savingEdit ? "Saving..." : "Save"}
                                        </button>
                                        <button
                                            type="button"
                                            className="msg-crud-btn"
                                            disabled={savingEdit}
                                            onClick={handleCancelEdit}
                                        >
                                            Cancel
                                        </button>
                                    </div>
                                </div>
                            ) : (
                                <MarkdownContent text={msg.text} />
                            )}
                        </div>
                    </div>
                );
            })}
            <div ref={endRef} />
        </>
    );
}

export function mountChat(
    container: HTMLElement,
    initialMessages: ChatMessageItem[] = [],
    callbacks?: ChatThreadCallbacks,
): { update: (messages: ChatMessageItem[], validTaskIds?: string[] | null) => void } {
    const root: Root = createRoot(container);
    const render = (messages: ChatMessageItem[], validTaskIds?: string[] | null) => {
        const ctxVal = {
            loaded: Array.isArray(validTaskIds),
            ids: new Set(validTaskIds ?? []),
        };
        root.render(
            <KnownTasksContext.Provider value={ctxVal}>
                <ChatThread messages={messages} callbacks={callbacks} />
            </KnownTasksContext.Provider>,
        );
    };
    render(initialMessages, null);
    return { update: render };
}

const markdownRoots = new WeakMap<HTMLElement, Root>();

export function renderMarkdownInto(container: HTMLElement, markdown: string): void {
    let root = markdownRoots.get(container);
    if (!root) {
        root = createRoot(container);
        markdownRoots.set(container, root);
    }
    root.render(<MarkdownContent text={markdown} />);
}

const codeRoots = new WeakMap<HTMLElement, Root>();

export function renderCodeBlockInto(
    container: HTMLElement,
    code: string,
    language = "plaintext",
): void {
    let root = codeRoots.get(container);
    if (!root) {
        root = createRoot(container);
        codeRoots.set(container, root);
    }
    const normalizedLang = language === "image/svg+xml" ? "svg" : language;
    const fenced = "```" + normalizedLang + "\n" + code + "\n```";
    root.render(<MarkdownContent text={fenced} />);
}

const svgRoots = new WeakMap<HTMLElement, Root>();

export function renderSvgInto(container: HTMLElement, svgMarkup: string): void {
    let root = svgRoots.get(container);
    if (!root) {
        root = createRoot(container);
        svgRoots.set(container, root);
    }
    root.render(<SvgPreviewBlock markup={svgMarkup} />);
}
