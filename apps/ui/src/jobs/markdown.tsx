import { CheckIcon, ClipboardDocumentIcon } from "@heroicons/react/24/outline";
import {
  Children,
  type ComponentProps,
  isValidElement,
  memo,
  type ReactNode,
  type RefObject,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import Markdown, {
  type Components,
  defaultUrlTransform,
  type ExtraProps,
  type Options,
} from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { writeClipboard } from "../design/clipboard";
import { toast } from "../design/toast";
import { Diagram } from "./diagram";

/**
 * Assistant markdown, as v1 drew it: GFM tables, lists, headings, blockquotes, links, inline code and citation
 * pills, plus highlighted code blocks with a language label and a copy button, math (KaTeX) and mermaid
 * diagrams. Nothing is injected as raw HTML from the model: markup in the text is shown as text, remote images
 * are links (an image URL in a reply would otherwise fetch from a third party), and links open in a new tab
 * without a referrer.
 */

/** Inline references support the answer instead of competing with it: [bracketed] sources become quiet pills. */
const CITATION_RE = /(\[[^\]\n]+\]|\([^()\n]+\))/g;

function styleCitations(children: ReactNode): ReactNode {
  return Children.map(children, (child) => {
    if (typeof child !== "string") return child;
    const parts = child.split(CITATION_RE);
    if (parts.length === 1) return child;
    // With one capture group, odd indices are the matches.
    return parts.map((part, i) => {
      if (i % 2 === 0) return part;
      return part.startsWith("[") ? (
        <span
          key={i}
          className="break-words rounded-full bg-well px-2 py-px font-mono text-micro text-ink-muted"
        >
          {part}
        </span>
      ) : (
        <span key={i} className="text-ink-muted">
          {part}
        </span>
      );
    });
  });
}

function textOf(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) return textOf(node.props.children);
  return "";
}

/** Copies text and says so. A check mark shows for a moment; a refusal (no clipboard) is a toast. */
export function CopyButton({
  text,
  label = "Copy",
  className = "",
}: {
  text: string;
  label?: string;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      data-find-skip
      onClick={() => {
        writeClipboard(text).then(
          () => setCopied(true),
          () => toast({ title: "Couldn't copy", body: "The browser didn't allow it.", tone: "error" }),
        );
      }}
      className={`inline-flex size-7 items-center justify-center rounded-sm text-ink-subtle transition-[background-color,color,transform] duration-100 hover:bg-wash hover:text-ink active:scale-[.97] coarse:size-11 ${className}`}
    >
      {copied ? (
        <CheckIcon aria-hidden="true" className="size-3.5 text-accent-deep" />
      ) : (
        <ClipboardDocumentIcon aria-hidden="true" className="size-3.5" />
      )}
    </button>
  );
}

const LANGUAGE_NAMES: Record<string, string> = {
  js: "JavaScript",
  javascript: "JavaScript",
  ts: "TypeScript",
  typescript: "TypeScript",
  tsx: "TSX",
  jsx: "JSX",
  py: "Python",
  python: "Python",
  sh: "Shell",
  bash: "Shell",
  zsh: "Shell",
  shell: "Shell",
  json: "JSON",
  yaml: "YAML",
  yml: "YAML",
  html: "HTML",
  css: "CSS",
  sql: "SQL",
  rs: "Rust",
  rust: "Rust",
  go: "Go",
  md: "Markdown",
  markdown: "Markdown",
  diff: "Diff",
  toml: "TOML",
  text: "Text",
  txt: "Text",
  mermaid: "Diagram",
};

const languageLabel = (language: string): string => LANGUAGE_NAMES[language.toLowerCase()] ?? language;

/** One shared IntersectionObserver for all CodeBlocks so a long thread doesn't allocate dozens of observers. */
const nearCallbacks = new WeakMap<Element, () => void>();
let sharedNearObserver: IntersectionObserver | null = null;
function getNearObserver(): IntersectionObserver {
  sharedNearObserver ??= new IntersectionObserver(
    (entries, observer) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        observer.unobserve(entry.target);
        const cb = nearCallbacks.get(entry.target);
        if (cb) {
          nearCallbacks.delete(entry.target);
          cb();
        }
      }
    },
    { rootMargin: "800px 0px" },
  );
  return sharedNearObserver;
}

/**
 * Whether an element has come near the view (within a screen or so), and stays true once it has. Work only worth
 * doing for what the person can see, such as colouring code, waits for it (ticket #112). True at once where there is
 * no IntersectionObserver.
 */
function useNearView(ref: RefObject<Element | null>): boolean {
  const [near, setNear] = useState(() => typeof IntersectionObserver === "undefined");
  useEffect(() => {
    const el = ref.current;
    if (near || !el) return;
    const observer = getNearObserver();
    nearCallbacks.set(el, () => setNear(true));
    observer.observe(el);
    return () => {
      nearCallbacks.delete(el);
      observer.unobserve(el);
    };
  }, [ref, near]);
  return near;
}

/** A fenced code block: language label and copy in a quiet header, the code coloured once the grammar loads. */
export function CodeBlock({
  code,
  language,
  streaming,
}: {
  code: string;
  language: string;
  streaming: boolean;
}) {
  const [html, setHtml] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);
  // Coloured once it comes near the view: a long thread's code above the fold costs nothing until scrolled to.
  const near = useNearView(box);
  useEffect(() => {
    if (!language || streaming || !near) {
      setHtml(null);
      return;
    }
    let live = true;
    import("./highlight").then(
      (m) => {
        if (live) setHtml(m.highlightCode(code, language));
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, [code, language, streaming, near]);
  return (
    <div ref={box} className="group/code my-2 overflow-hidden rounded-md border border-line bg-frame/90">
      <div className="flex min-h-9 items-center justify-between gap-2 border-b border-line pr-2 pl-4 coarse:min-h-14">
        <span className="font-mono text-micro text-ink-subtle">
          {language ? languageLabel(language) : "Code"}
        </span>
        <CopyButton text={code} label="Copy code" />
      </div>
      <pre className="whitespace-pre-wrap px-4 py-3 font-mono text-ui leading-relaxed [overflow-wrap:anywhere]">
        {html !== null ? (
          <code className="hljs" dangerouslySetInnerHTML={{ __html: html }} />
        ) : (
          <code>{code}</code>
        )}
      </pre>
    </div>
  );
}

const MATH_RE = /\$\$[\s\S]+?\$\$|(^|[^\\$])\$[^\s$][^$\n]*[^\s$\\]\$(?!\d)|\\\(|\\\[/;

function usesMath(text: string): boolean {
  return MATH_RE.test(text);
}

type PluggableList = NonNullable<Options["remarkPlugins"]>;
type RehypePlugin = typeof import("rehype-katex").default;
let katexLoad: Promise<RehypePlugin> | null = null;
/** KaTeX and its stylesheet load the first time a message has maths in it. */
function loadKatex(): Promise<RehypePlugin> {
  katexLoad ??= (async () => {
    const [{ default: rehypeKatex }] = await Promise.all([
      import("rehype-katex"),
      import("katex/dist/katex.min.css"),
    ]);
    return rehypeKatex;
  })();
  return katexLoad;
}

/** A `<br>` tag on its own, the only HTML models write often (in table cells, or as a whole interim message). */
const BREAK_TAG = /^<br\s*\/?>$/i;

type MdNode = { type: string; value?: string; children?: MdNode[] };
/**
 * Raw HTML is shown as text, never run, but a `<br>` becomes a real line break rather than the literal tag. Other
 * tags stay as written.
 */
function remarkBreakTags() {
  const walk = (node: MdNode) => {
    if (!node.children) return;
    node.children = node.children.map((child) =>
      child.type === "html" && BREAK_TAG.test(child.value?.trim() ?? "") ? { type: "break" } : child,
    );
    for (const child of node.children) walk(child);
  };
  return walk;
}

const REMARK: PluggableList = [remarkGfm, remarkBreakTags, [remarkMath, { singleDollarTextMath: true }]];
const REMARK_NO_MATH: PluggableList = [remarkGfm, remarkBreakTags];

/**
 * Live elements placed in the text (the inline tags of surfaces.md section 1). The caller writes each as an empty
 * link whose href it can recognise; markdown then lays the text out whole, so a tag in a table cell or a list item
 * stays in it. A paragraph of nothing but embeds is theirs to lay out as a block.
 */
export interface Embeds {
  /** The embed a link stands for, if it is one. */
  indexOf: (href: string | undefined) => number | undefined;
  pathLink?: (href: string, children: ReactNode) => ReactNode;
  /** One embed in a line of text, a table cell or a list item. */
  inline: (index: number) => ReactNode;
  /** A paragraph of embeds only. */
  block: (indexes: number[]) => ReactNode;
}

interface Mode {
  streaming: boolean;
  embeds: Embeds | undefined;
}

type HastNode = {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
};

/** The embeds a paragraph holds, and whether it holds nothing else. */
function embedsIn(node: HastNode | undefined, embeds: Embeds): { indexes: number[]; only: boolean } {
  const indexes: number[] = [];
  let only = true;
  const walk = (n: HastNode, top: boolean) => {
    if (n.type === "element" && n.tagName === "a") {
      const i = embeds.indexOf(typeof n.properties?.href === "string" ? n.properties.href : undefined);
      if (i !== undefined) {
        indexes.push(i);
        return;
      }
    }
    if (top && !(n.type === "text" && !n.value?.trim())) only = false;
    for (const c of n.children ?? []) walk(c, false);
  };
  for (const c of node?.children ?? []) walk(c, true);
  return { indexes, only: only && indexes.length > 0 };
}

function components({ streaming, embeds }: Mode): Components {
  return {
    // Fenced blocks arrive as <pre><code class="language-x">; the pre owns the frame, so the code element
    // below only has to be the inline form.
    pre: ({ children }) => {
      const child = Children.toArray(children)[0];
      if (!isValidElement<{ className?: string; children?: ReactNode }>(child)) return <pre>{children}</pre>;
      const language = /language-([^\s]+)/.exec(child.props.className ?? "")?.[1] ?? "";
      const code = textOf(child.props.children).replace(/\n$/, "");
      if (language === "mermaid") {
        return (
          <Diagram
            source={code}
            fallback={<CodeBlock code={code} language="mermaid" streaming={streaming} />}
          />
        );
      }
      return <CodeBlock code={code} language={language} streaming={streaming} />;
    },
    code: ({ children, className }: ComponentProps<"code"> & ExtraProps) => (
      <code
        className={
          className?.includes("language-math")
            ? className
            : "rounded-xs bg-well px-1.5 py-0.5 font-mono text-ui text-ink"
        }
      >
        {children}
      </code>
    ),
    p: ({ children, node }) => {
      const found = embeds ? embedsIn(node as HastNode | undefined, embeds) : undefined;
      if (embeds && found?.only) return embeds.block(found.indexes);
      // An embed is drawn with block elements, which a <p> can't hold.
      if (found?.indexes.length) return <div className="mb-2 last:mb-0">{styleCitations(children)}</div>;
      return <p className="mb-2 last:mb-0">{styleCitations(children)}</p>;
    },
    ul: ({ children, className }) => (
      <ul
        className={
          className?.includes("contains-task-list") ? "mb-2 pl-1 last:mb-0" : "mb-2 list-disc pl-5 last:mb-0"
        }
      >
        {children}
      </ul>
    ),
    ol: ({ children }) => <ol className="mb-2 list-decimal pl-5 last:mb-0">{children}</ol>,
    li: ({ children }) => <li className="mb-0.5">{styleCitations(children)}</li>,
    strong: ({ children }) => <strong className="font-semibold text-ink">{styleCitations(children)}</strong>,
    em: ({ children }) => <em className="italic">{styleCitations(children)}</em>,
    a: ({ children, href }) => {
      const embed = embeds?.indexOf(href);
      if (embeds && embed !== undefined) return embeds.inline(embed);
      const pathLink = href && embeds?.pathLink?.(href, children);
      if (pathLink) return pathLink;
      return (
        <a
          href={href?.startsWith("file:") ? undefined : href}
          target="_blank"
          rel="noreferrer noopener"
          title={href}
          className="text-splash-ink hover:underline focus-visible:underline"
        >
          {children}
        </a>
      );
    },
    // A reply's image would load from wherever its URL points, so it is shown as a link to it.
    img: ({ src, alt }) =>
      src ? (
        <a href={src} target="_blank" rel="noreferrer noopener" className="text-splash-ink hover:underline">
          {alt || "Image"}
        </a>
      ) : null,
    // GFM tables: one well ground with soft row rules, sentence-case header labels, mono tabular cells.
    table: ({ children }) => (
      <div className="my-2 overflow-x-auto rounded-lg bg-well">
        <table className="w-auto min-w-[50%] border-collapse text-ui">{children}</table>
      </div>
    ),
    thead: ({ children }) => <thead>{children}</thead>,
    th: ({ children, style }) => (
      <th
        style={style}
        className="break-words px-4 pt-3 pb-2 text-left text-micro font-semibold text-ink-muted [overflow-wrap:anywhere]"
      >
        {children}
      </th>
    ),
    td: ({ children, style }) => (
      <td
        style={style}
        className="break-words border-t border-line px-4 py-2 align-top font-mono text-ui tabular-nums [overflow-wrap:anywhere]"
      >
        {styleCitations(children)}
      </td>
    ),
    del: ({ children }) => <del className="opacity-60">{children}</del>,
    hr: () => <hr className="my-3 border-line" />,
    blockquote: ({ children }) => (
      <blockquote className="my-2 border-l-2 border-line pl-4 text-ink-muted">{children}</blockquote>
    ),
    h1: ({ children }) => (
      <h3 className="mt-4 mb-2 font-display text-h3 font-semibold text-ink">{children}</h3>
    ),
    // 17px: the rung between the 20px h3 and the 15px body that an in-message heading ladder needs.
    h2: ({ children }) => (
      <h3 className="mt-4 mb-2 font-display text-[17px] leading-[1.3] font-semibold text-ink">{children}</h3>
    ),
    h3: ({ children }) => (
      <h4 className="mt-3 mb-1.5 font-display text-body leading-[1.3] font-semibold text-ink">{children}</h4>
    ),
    h4: ({ children }) => (
      <h5 className="mt-3 mb-1.5 font-display text-body leading-[1.3] font-semibold text-ink-muted">
        {children}
      </h5>
    ),
    input: ({ checked, type }) =>
      type === "checkbox" ? (
        <input
          type="checkbox"
          checked={checked}
          disabled
          readOnly
          className="mr-2 size-3.5 accent-[var(--color-primary)] align-[-2px]"
        />
      ) : null,
  };
}

/**
 * Splits long streaming markdown into independent top-level blocks at safe blank-line boundaries (outside
 * code fences and display math) so completed blocks stay memoized and only the active tail re-parses per flush.
 */
const REF_DEF_RE = /^\[[^\]]+\]:/m;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;
const INDENT_RE = /^(?: {2,}|\t)/;
const LIST_RE = /^ {0,3}(?:[-*+]\s|\d+[.)]\s)/;
const QUOTE_RE = /^ {0,3}>/;
const TABLE_RE = /^ {0,3}\|/;

function continuesPrevious(prevLine: string, nextLine: string): boolean {
  if (INDENT_RE.test(nextLine)) return true;
  if (LIST_RE.test(nextLine) && (LIST_RE.test(prevLine) || INDENT_RE.test(prevLine))) return true;
  if (QUOTE_RE.test(nextLine) && QUOTE_RE.test(prevLine)) return true;
  if (TABLE_RE.test(nextLine) && TABLE_RE.test(prevLine)) return true;
  return false;
}

export function splitStreamingBlocks(text: string): string[] {
  if (text.length < 600 || REF_DEF_RE.test(text)) return [text];
  const lines = text.split("\n");
  const blocks: string[] = [];
  let start = 0;
  let fence: string | null = null;
  let inMath = false;
  let blankAt = -1;
  let lastContentLine = "";

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();

    if (fence) {
      if (
        trimmed.startsWith(fence[0] as string) &&
        new RegExp(`^${fence[0]}{${fence.length},}$`).test(trimmed)
      ) {
        fence = null;
      }
      blankAt = -1;
      lastContentLine = line;
      continue;
    }

    if (trimmed === "$$") {
      if (!inMath && blankAt > start) {
        blocks.push(lines.slice(start, blankAt).join("\n"));
        start = i;
      }
      inMath = !inMath;
      blankAt = -1;
      lastContentLine = line;
      continue;
    }
    if (inMath) {
      blankAt = -1;
      lastContentLine = line;
      continue;
    }

    const f = FENCE_RE.exec(line);
    if (f) {
      if (blankAt > start) {
        blocks.push(lines.slice(start, blankAt).join("\n"));
        start = i;
      }
      fence = f[1] as string;
      blankAt = -1;
      lastContentLine = line;
      continue;
    }

    if (trimmed === "") {
      if (blankAt === -1) blankAt = i;
      continue;
    }

    if (blankAt > start && !continuesPrevious(lastContentLine, line)) {
      blocks.push(lines.slice(start, blankAt).join("\n"));
      start = i;
    }
    blankAt = -1;
    lastContentLine = line;
  }

  if (start < lines.length) blocks.push(lines.slice(start).join("\n"));
  return blocks.length > 0 ? blocks : [text];
}

const MarkdownChunk = memo(function MarkdownChunk({
  content,
  remarkPlugins,
  rehypePlugins,
  componentsMap,
  hasPathLinks,
}: {
  content: string;
  remarkPlugins: PluggableList;
  rehypePlugins: NonNullable<Options["rehypePlugins"]>;
  componentsMap: Components;
  hasPathLinks: boolean;
}) {
  return (
    <Markdown
      remarkPlugins={remarkPlugins}
      rehypePlugins={rehypePlugins}
      components={componentsMap}
      urlTransform={(url, key) =>
        hasPathLinks && key === "href" && url.startsWith("file:///") ? url : defaultUrlTransform(url)
      }
    >
      {content}
    </Markdown>
  );
});

export const MessageMarkdown = memo(function MessageMarkdown({
  children,
  streaming = false,
  embeds,
}: {
  children: string;
  streaming?: boolean;
  embeds?: Embeds;
}) {
  const math = usesMath(children);
  const [katex, setKatex] = useState<RehypePlugin | null>(null);
  useEffect(() => {
    if (!math || katex) return;
    let live = true;
    loadKatex().then(
      (plugin) => {
        if (live) setKatex(() => plugin);
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, [math, katex]);
  // New components would be new element types, remounting the whole message; the embeds are read through a ref so
  // a caller's new host or tags redraw it in place.
  const embedsRef = useRef(embeds);
  embedsRef.current = embeds;
  const hasEmbeds = embeds !== undefined;
  const hasPathLinks = embeds?.pathLink !== undefined;
  const map = useMemo(() => {
    const live: Embeds | undefined = hasEmbeds
      ? {
          indexOf: (href) => embedsRef.current?.indexOf(href),
          inline: (i) => embedsRef.current?.inline(i),
          pathLink: (href, children) => embedsRef.current?.pathLink?.(href, children),
          block: (indexes) => embedsRef.current?.block(indexes),
        }
      : undefined;
    return components({ streaming, embeds: live });
  }, [streaming, hasEmbeds]);
  const rehype = useMemo<NonNullable<Options["rehypePlugins"]>>(
    () => (katex ? [[katex, { throwOnError: false, strict: false, output: "htmlAndMathml" }]] : []),
    [katex],
  );
  const remarkPlugins = math ? REMARK : REMARK_NO_MATH;
  const blocks = useMemo(() => (streaming ? splitStreamingBlocks(children) : null), [streaming, children]);
  if (blocks && blocks.length > 1) {
    return (
      <>
        {blocks.map((block, i) => (
          <MarkdownChunk
            // Index is stable for completed prefix blocks while only the final block grows.
            key={i}
            content={block}
            remarkPlugins={remarkPlugins}
            rehypePlugins={rehype}
            componentsMap={map}
            hasPathLinks={hasPathLinks}
          />
        ))}
      </>
    );
  }
  return (
    <MarkdownChunk
      content={children}
      remarkPlugins={remarkPlugins}
      rehypePlugins={rehype}
      componentsMap={map}
      hasPathLinks={hasPathLinks}
    />
  );
});
