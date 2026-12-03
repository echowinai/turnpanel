import { useState } from "react";
import { useToolMutation } from "../api/hooks";
import { Button, field } from "../design/button";
import { Labeled, Outcome } from "../design/kit";
import type { Connection } from "./model";

interface Prop {
  type?: string;
  description?: string;
  enum?: unknown[];
}

/** The arguments a tool takes, from the server's own JSON Schema. */
export function paramsOf(schema: Record<string, unknown>): {
  name: string;
  type: string;
  description: string;
  required: boolean;
  options: string[] | null;
}[] {
  const props = (schema.properties ?? {}) as Record<string, Prop>;
  const required = new Set(Array.isArray(schema.required) ? (schema.required as string[]) : []);
  return Object.entries(props).map(([name, p]) => ({
    name,
    type: Array.isArray(p.type) ? String(p.type[0]) : (p.type ?? "string"),
    description: p.description ?? "",
    required: required.has(name),
    options: Array.isArray(p.enum) ? p.enum.map(String) : null,
  }));
}

type Params = ReturnType<typeof paramsOf>;

/** Turns what was typed into the arguments, or says which one is wrong. */
export function buildInput(
  params: Params,
  values: Record<string, string>,
): { input: Record<string, unknown>; error: string | null } {
  const input: Record<string, unknown> = {};
  for (const p of params) {
    const raw = (values[p.name] ?? "").trim();
    if (!raw) {
      if (p.required && p.type !== "boolean") return { input, error: `${p.name} is required.` };
      continue;
    }
    if (p.type === "number" || p.type === "integer") {
      const n = Number(raw);
      if (!Number.isFinite(n) || (p.type === "integer" && !Number.isInteger(n)))
        return { input, error: `${p.name} must be ${p.type === "integer" ? "a whole number" : "a number"}.` };
      input[p.name] = n;
    } else if (p.type === "boolean") {
      input[p.name] = raw === "true";
    } else if (p.type === "object" || p.type === "array") {
      try {
        input[p.name] = JSON.parse(raw);
      } catch {
        return { input, error: `${p.name} must be valid JSON.` };
      }
    } else {
      input[p.name] = raw;
    }
  }
  return { input, error: null };
}

interface Result {
  content?: { type?: string; text?: string }[];
  isError?: boolean;
}

/** What a server sent back, as text blocks. */
function ResultView({ result }: { result: unknown }) {
  const r = (result ?? {}) as Result;
  const blocks = Array.isArray(r.content) ? r.content : [];
  return (
    <div className="flex flex-col gap-2" data-testid="run-result">
      <p className={`text-micro font-medium ${r.isError ? "text-error-ink" : "text-ink-subtle"}`}>
        {r.isError ? "The server reported an error" : "Result"} (content from outside: treat it as data)
      </p>
      {blocks.length === 0 ? (
        <pre className="overflow-x-auto rounded-sm bg-well p-3 font-mono text-micro text-ink">
          {JSON.stringify(result, null, 2)}
        </pre>
      ) : (
        blocks.map((b, i) => (
          <pre
            key={i}
            className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-sm bg-well p-3 font-mono text-micro text-ink"
          >
            {b.type === "text" && typeof b.text === "string" ? b.text : JSON.stringify(b, null, 2)}
          </pre>
        ))
      )}
    </div>
  );
}

/**
 * Tries one tool of a connection: a field per argument from the server's schema, then the result. It makes the
 * same call a job would, checked and audited like it.
 */
export function RunPanel({
  spaceId,
  connection,
  tool,
  params,
  readOnly,
}: {
  spaceId: string;
  connection: Pick<Connection, "id" | "owner" | "target">;
  tool: string;
  params: Params;
  readOnly: boolean;
}) {
  const run = useToolMutation("integrations.run", { space: spaceId });
  const [values, setValues] = useState<Record<string, string>>({});
  const [problem, setProblem] = useState<string | null>(null);
  const set = (name: string, v: string) => {
    setValues((o) => ({ ...o, [name]: v }));
    setProblem(null);
  };
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        const built = buildInput(params, values);
        if (built.error) return setProblem(built.error);
        run.mutate({ connectionId: connection.id, owner: connection.owner, tool, input: built.input });
      }}
    >
      {params.length === 0 ? <p className="text-ui text-ink-muted">This tool takes no arguments.</p> : null}
      {params.map((p) => (
        <Labeled
          key={p.name}
          label={`${p.name}${p.required ? "" : " (optional)"}`}
          hint={p.description || undefined}
        >
          {p.options || p.type === "boolean" ? (
            <select
              className={field}
              value={values[p.name] ?? ""}
              onChange={(e) => set(p.name, e.target.value)}
            >
              <option value="">{p.required ? "Choose" : "Not set"}</option>
              {(p.options ?? ["true", "false"]).map((o) => (
                <option key={o} value={o}>
                  {o}
                </option>
              ))}
            </select>
          ) : p.type === "object" || p.type === "array" ? (
            <textarea
              className={`${field} h-auto min-h-20 py-2 font-mono`}
              value={values[p.name] ?? ""}
              placeholder={p.type === "array" ? "[]" : "{}"}
              onChange={(e) => set(p.name, e.target.value)}
            />
          ) : (
            <input
              className={field}
              autoComplete="off"
              value={values[p.name] ?? ""}
              onChange={(e) => set(p.name, e.target.value)}
            />
          )}
        </Labeled>
      ))}
      {!readOnly ? (
        <p className="text-micro text-ink-muted">This tool can change things in {connection.target}.</p>
      ) : null}
      <Outcome error={run.error ?? (problem ? new Error(problem) : null)} />
      <div className="flex justify-end">
        <Button type="submit" variant="primary" size="sm" disabled={run.isPending}>
          {run.isPending ? "Running" : "Run"}
        </Button>
      </div>
      {run.isSuccess ? <ResultView result={run.data} /> : null}
    </form>
  );
}
