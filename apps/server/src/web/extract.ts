import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import TurndownService from "turndown";

/** Below this many characters Readability is judged to have missed, and the whole body is used (as in v1). */
const MIN_ARTICLE_CHARS = 250;

export interface Extracted {
  title: string;
  /** The page reduced to what a person would read, in the requested format. */
  content: string;
  /** True when the page looks like it needs JavaScript to show its content. */
  needsScript: boolean;
}

function markdownService(): TurndownService {
  const td = new TurndownService({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
    bulletListMarker: "-",
    emDelimiter: "_",
  });
  td.remove(["script", "style", "noscript", "template", "iframe", "svg"]);
  return td;
}

function collapse(text: string): string {
  return text
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Reduces an HTML page with Readability, then converts it. Parsing happens in a DOM that never runs
 * scripts or loads anything, so a hostile page can do nothing but be text.
 */
export function extractPage(html: string, pageUrl: string, format: "markdown" | "text" | "html"): Extracted {
  const { document } = parseHTML(html);
  const title = (document.title || "").trim();
  const bodyText = (document.body?.textContent ?? "").replace(/\s+/g, " ").trim();
  const scripts = document.querySelectorAll("script").length;

  // Readability changes its input, so it gets a copy. It resolves relative links against these, which linkedom doesn't set.
  const copy = document.cloneNode(true) as unknown as ConstructorParameters<typeof Readability>[0];
  for (const prop of ["baseURI", "documentURI"]) {
    Object.defineProperty(copy, prop, { value: pageUrl, configurable: true });
  }
  const article = new Readability(copy).parse();
  const useArticle =
    Boolean(article?.content) && (article?.textContent ?? "").trim().length >= MIN_ARTICLE_CHARS;
  let htmlOut: string;
  if (useArticle && article?.content) {
    htmlOut = article.content;
  } else {
    for (const el of document.querySelectorAll("script, style, noscript, template, nav, footer, header")) {
      el.remove();
    }
    htmlOut = document.body?.innerHTML ?? "";
  }

  const pageTitle = (article?.title || title).trim();
  let content: string;
  if (format === "html") content = htmlOut;
  else if (format === "text") {
    const { document: out } = parseHTML(`<!doctype html><body>${htmlOut}</body>`);
    content = collapse((out.body?.textContent ?? "").replace(/\r/g, ""));
  } else {
    content = collapse(markdownService().turndown(htmlOut));
    // Readability drops the heading that repeats the title; keep it so the page reads as a document.
    if (useArticle && pageTitle && !content.startsWith("#")) content = `# ${pageTitle}\n\n${content}`;
  }

  return {
    title: pageTitle,
    content,
    needsScript: bodyText.length < 200 && scripts > 0,
  };
}
