import { ExclamationTriangleIcon, LinkIcon } from "@heroicons/react/24/outline";
import {
  forPerson,
  type McpContent,
  type McpToolResult,
  orderMcpContent,
  readMcpContent,
} from "@turnpanel/api";
import { type ReactNode, useState } from "react";
import { formatBytes } from "../design/format";

/**
 * An MCP tool's result as a person reads it (job-events.md, "Tools"): structured content as labelled values and
 * tables rather than JSON, then the server's content blocks in its priority order (text, images, audio, embedded
 * resources, links to resources). Blocks meant only for the agent are folded away, an error result says so, and a
 * block of a type TurnPanel doesn't know yet is shown by its type with the raw block beside it, never dropped.
 */

const WELL = "rounded-lg bg-well p-3";
const PRE =
  "max-h-64 overflow-auto whitespace-pre-wrap rounded-lg bg-well p-3 font-mono text-micro text-ink-muted [overflow-wrap:anywhere]";
/** Image types a browser draws without running anything; an SVG could carry script in other contexts, so it is a file. */
const SAFE_IMAGES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/bmp",
]);
const SAFE_AUDIO = /^audio\/(mpeg|mp3|wav|x-wav|ogg|webm|aac|mp4|flac)$/;

/** `snake_case` or `camelCase` as words: `room_name` and `roomName` read "Room name". */
export function words(key: string): string {
  const spaced = key
    .replace(/[_-]+/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .trim()
    .toLowerCase();
  return spaced ? spaced.charAt(0).toUpperCase() + spaced.slice(1) : key;
}

type Schema = Record<string, unknown> | undefined;
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const propSchema = (schema: Schema, key: string): Schema => {
  const props = schema && isObj(schema.properties) ? schema.properties : undefined;
  const p = props?.[key];
  return isObj(p) ? p : undefined;
};
const itemSchema = (schema: Schema): Schema => (schema && isObj(schema.items) ? schema.items : undefined);
const titleOf = (schema: Schema, key: string): string => {
  const t = propSchema(schema, key)?.title;
  return typeof t === "string" && t ? t : words(key);
};

function scalar(value: unknown): string {
  if (value === null || value === undefined) return "None";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "number") return value.toLocaleString();
  return String(value);
}

const isScalar = (v: unknown) => v === null || ["string", "number", "boolean"].includes(typeof v);

/** A table for a list of records that share their keys; null when the list isn't one. */
function asTable(list: unknown[], schema: Schema): ReactNode {
  if (list.length === 0 || !list.every(isObj)) return null;
  const keys = [...new Set(list.flatMap((r) => Object.keys(r)))];
  if (keys.length === 0 || keys.length > 8) return null;
  if (!list.every((r) => Object.values(r).every(isScalar))) return null;
  const shown = list.slice(0, 50);
  const columns = itemSchema(schema);
  return (
    <div className="flex flex-col gap-1">
      <div className="max-w-full overflow-x-auto">
        <table className="w-full border-collapse text-left text-micro">
          <thead>
            <tr>
              {keys.map((k) => (
                <th
                  key={k}
                  scope="col"
                  className="border-b border-line px-2 py-1 font-semibold text-ink-muted"
                >
                  {titleOf(columns, k)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {shown.map((row, i) => (
              <tr key={i}>
                {keys.map((k) => (
                  <td
                    key={k}
                    className="border-b border-line px-2 py-1 align-top text-ink [overflow-wrap:anywhere]"
                  >
                    {k in row ? scalar(row[k]) : ""}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {list.length > shown.length ? (
        <p className="text-micro text-ink-subtle">
          Showing {shown.length} of {list.length} rows. The raw result has them all.
        </p>
      ) : null}
    </div>
  );
}

/** A value as labelled fields, lists and tables, nested up to a few levels; deeper than that it is JSON. */
export function StructuredValue({
  value,
  schema,
  depth = 0,
}: {
  value: unknown;
  schema?: Schema;
  depth?: number;
}): ReactNode {
  if (isScalar(value) || value === undefined) {
    return <span className="text-ink [overflow-wrap:anywhere]">{scalar(value)}</span>;
  }
  if (depth > 3) return <pre className={PRE}>{JSON.stringify(value, null, 2)}</pre>;
  if (Array.isArray(value)) {
    if (value.length === 0) return <span className="text-ink-subtle">None</span>;
    const table = asTable(value, schema);
    if (table) return table;
    if (value.every(isScalar)) return <span className="text-ink">{value.map(scalar).join(", ")}</span>;
    return (
      <ol className="flex list-decimal flex-col gap-2 pl-5">
        {value.slice(0, 50).map((v, i) => (
          <li key={i}>
            <StructuredValue value={v} schema={itemSchema(schema)} depth={depth + 1} />
          </li>
        ))}
      </ol>
    );
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0) return <span className="text-ink-subtle">Nothing</span>;
  return (
    <dl className="grid grid-cols-[minmax(6rem,max-content)_1fr] gap-x-3 gap-y-1 text-micro">
      {entries.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="font-medium text-ink-muted [overflow-wrap:anywhere]">{titleOf(schema, k)}</dt>
          <dd className="min-w-0">
            <StructuredValue value={v} schema={propSchema(schema, k)} depth={depth + 1} />
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** Structured content in its readable form, with the raw JSON one click away. */
export function StructuredView({ value, schema }: { value: unknown; schema?: Schema }) {
  const [raw, setRaw] = useState(false);
  return (
    <div className="flex flex-col gap-1" data-structured>
      {raw ? (
        <pre className={PRE}>{JSON.stringify(value, null, 2)}</pre>
      ) : (
        <div className={`${WELL} max-h-80 overflow-auto`}>
          <StructuredValue value={value} schema={schema} />
        </div>
      )}
      <button
        type="button"
        onClick={() => setRaw(!raw)}
        className="self-start rounded-sm text-micro text-ink-subtle underline-offset-2 hover:text-ink hover:underline focus-visible:outline-2 focus-visible:outline-primary"
      >
        {raw ? "Show as fields" : "Show raw JSON"}
      </button>
    </div>
  );
}

const webLink = (uri: string): string | undefined => {
  try {
    const u = new URL(uri);
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : undefined;
  } catch {
    return undefined;
  }
};

function Block({ content }: { content: McpContent }) {
  switch (content.type) {
    case "text":
      return <pre className={PRE}>{content.text}</pre>;
    case "image":
      if (content.data && SAFE_IMAGES.has(content.mimeType)) {
        return (
          <img
            src={`data:${content.mimeType};base64,${content.data}`}
            alt="Returned by the tool"
            className="max-h-80 max-w-full self-start rounded-lg bg-well object-contain"
          />
        );
      }
      return (
        <p className={`${WELL} text-micro text-ink-muted`}>
          An image ({content.mimeType}
          {content.omittedBytes ? `, ${formatBytes(content.omittedBytes)}, too large to keep here` : ""}).
        </p>
      );
    case "audio":
      if (content.data && SAFE_AUDIO.test(content.mimeType)) {
        return (
          // biome-ignore lint/a11y/useMediaCaption: a tool's audio comes with no captions to offer
          <audio controls src={`data:${content.mimeType};base64,${content.data}`} className="max-w-full">
            Audio the tool returned
          </audio>
        );
      }
      return (
        <p className={`${WELL} text-micro text-ink-muted`}>
          Audio ({content.mimeType}
          {content.omittedBytes ? `, ${formatBytes(content.omittedBytes)}, too large to keep here` : ""}).
        </p>
      );
    case "resource_link": {
      const href = webLink(content.uri);
      const name = content.title ?? content.name;
      return (
        <div className={`${WELL} flex flex-col gap-1 text-micro`}>
          <span className="flex items-center gap-2 font-medium text-ink">
            <LinkIcon aria-hidden="true" className="size-3.5 shrink-0" />
            {href ? (
              <a
                href={href}
                target="_blank"
                rel="noopener noreferrer"
                className="underline-offset-2 hover:underline"
              >
                {name}
              </a>
            ) : (
              name
            )}
          </span>
          {content.description ? <span className="text-ink-muted">{content.description}</span> : null}
          <span className="font-mono text-ink-subtle break-all">
            {content.uri}
            {content.mimeType ? ` · ${content.mimeType}` : ""}
            {content.size !== undefined ? ` · ${formatBytes(content.size)}` : ""}
          </span>
        </div>
      );
    }
    case "resource": {
      const r = content.resource;
      return (
        <div className="flex flex-col gap-1">
          <span className="font-mono text-micro text-ink-subtle break-all">
            {r.uri}
            {r.mimeType ? ` · ${r.mimeType}` : ""}
          </span>
          {"text" in r ? (
            <pre className={PRE}>{r.text}</pre>
          ) : (
            <p className={`${WELL} text-micro text-ink-muted`}>
              A file the tool attached
              {r.omittedBytes
                ? `, ${formatBytes(r.omittedBytes)}, too large to keep here`
                : r.blob
                  ? `, ${formatBytes(Math.floor((r.blob.length * 3) / 4))}`
                  : ""}
              .
            </p>
          )}
        </div>
      );
    }
    case "unknown":
      return <UnknownBlock raw={content.raw} />;
  }
}

/** A block of a kind TurnPanel doesn't know yet: named by its type, its raw form one click away. */
function UnknownBlock({ raw }: { raw: Record<string, unknown> }) {
  const [open, setOpen] = useState(false);
  const type = typeof raw.type === "string" ? raw.type : "unknown";
  return (
    <div className={`${WELL} flex flex-col gap-2 text-micro`} data-unknown-block>
      <span className="text-ink-muted">
        A "{type}" block TurnPanel can't show yet.{" "}
        <button
          type="button"
          onClick={() => setOpen(!open)}
          className="rounded-sm text-ink underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-primary"
        >
          {open ? "Hide what it sent" : "Show what it sent"}
        </button>
      </span>
      {open ? <pre className={PRE}>{JSON.stringify(raw, null, 2)}</pre> : null}
    </div>
  );
}

/** The text a server sent beside its structured content, which is that content as JSON again (MCP asks for it). */
function echoesStructured(text: string, structured: unknown): boolean {
  try {
    return JSON.stringify(JSON.parse(text)) === JSON.stringify(structured);
  } catch {
    return false;
  }
}

export function McpResultView({ result }: { result: McpToolResult }) {
  const blocks = orderMcpContent(result.content.map(readMcpContent)).filter(
    (b) =>
      !(
        b.type === "text" &&
        result.structuredContent !== undefined &&
        echoesStructured(b.text, result.structuredContent)
      ),
  );
  const forYou = blocks.filter(forPerson);
  const forAgent = blocks.filter((b) => !forPerson(b));
  return (
    <div className="flex flex-col gap-2" data-mcp-result>
      {result.isError ? (
        <p className="flex items-center gap-2 text-micro font-medium text-error-ink">
          <ExclamationTriangleIcon aria-hidden="true" className="size-4 shrink-0" />
          {result.server ? `${result.server} reported an error.` : "The tool reported an error."}
        </p>
      ) : null}
      {result.structuredContent !== undefined ? (
        <StructuredView value={result.structuredContent} schema={result.outputSchema} />
      ) : null}
      {forYou.map((b, i) => (
        <Block key={i} content={b} />
      ))}
      {forAgent.length ? (
        <details className="text-micro text-ink-subtle">
          <summary className="cursor-pointer">
            {forAgent.length === 1
              ? "1 part meant for the agent"
              : `${forAgent.length} parts meant for the agent`}
          </summary>
          <div className="mt-2 flex flex-col gap-2">
            {forAgent.map((b, i) => (
              <Block key={i} content={b} />
            ))}
          </div>
        </details>
      ) : null}
      {result.uiResourceUri ? (
        <p className="text-micro text-ink-subtle">
          The tool also offers an interactive view ({result.uiResourceUri}).
        </p>
      ) : null}
    </div>
  );
}

/** A tool's text output as structured content, when it is a JSON object or list (what TurnPanel's own tools return). */
export function jsonOutput(text: string): unknown {
  const t = text.trim();
  if (!(t.startsWith("{") && t.endsWith("}")) && !(t.startsWith("[") && t.endsWith("]"))) return undefined;
  try {
    return JSON.parse(t);
  } catch {
    return undefined;
  }
}
