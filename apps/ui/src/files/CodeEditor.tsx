import { HighlightStyle, LanguageDescription, syntaxHighlighting } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { Annotation, Compartment, EditorState } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { tags } from "@lezer/highlight";
import { basicSetup } from "codemirror";
import { useEffect, useRef, useState } from "react";

const externalUpdate = Annotation.define<boolean>();

const colors = HighlightStyle.define([
  { tag: [tags.keyword, tags.controlKeyword, tags.operatorKeyword], color: "var(--color-indigo)" },
  { tag: [tags.string, tags.special(tags.string)], color: "var(--color-accent-deep)" },
  { tag: [tags.number, tags.bool, tags.null], color: "var(--color-warning-ink)" },
  {
    tag: [tags.comment, tags.lineComment, tags.blockComment],
    color: "var(--color-ink-subtle)",
    fontStyle: "italic",
  },
  {
    tag: [tags.function(tags.variableName), tags.function(tags.propertyName)],
    color: "var(--color-swatch-azure-ink)",
  },
  { tag: [tags.typeName, tags.className, tags.namespace], color: "var(--color-swatch-violet-ink)" },
  { tag: [tags.tagName, tags.attributeName], color: "var(--color-swatch-coral-ink)" },
]);

const appearance = EditorView.theme({
  "&": {
    height: "min(60vh, 42rem)",
    minHeight: "20rem",
    backgroundColor: "var(--color-well)",
    color: "var(--color-ink)",
    fontSize: "13px",
  },
  ".cm-scroller": { overflow: "auto", fontFamily: "'IBM Plex Mono', monospace", lineHeight: "1.55" },
  ".cm-content": { padding: "12px 0", caretColor: "var(--color-ink)" },
  ".cm-gutters": {
    backgroundColor: "var(--color-well)",
    color: "var(--color-ink-subtle)",
    borderRight: "1px solid var(--color-line)",
  },
  ".cm-activeLine, .cm-activeLineGutter": { backgroundColor: "var(--color-wash)" },
  ".cm-selectionBackground, &.cm-focused .cm-selectionBackground": {
    backgroundColor: "color-mix(in oklab, var(--color-splash) 25%, transparent)",
  },
  "&.cm-focused": { outline: "none" },
});

export default function CodeEditor({
  path,
  value,
  onChange,
  onSave,
  readOnly = false,
}: {
  path: string;
  value: string;
  onChange: (value: string) => void;
  onSave: () => void;
  readOnly?: boolean;
}) {
  const parent = useRef<HTMLDivElement>(null);
  const editor = useRef<EditorView | null>(null);
  const change = useRef(onChange);
  const save = useRef(onSave);
  const [position, setPosition] = useState("Ln 1, Col 1");
  const [language, setLanguage] = useState("Plain text");
  change.current = onChange;
  save.current = onSave;

  useEffect(() => {
    if (!parent.current) return;
    const extension = new Compartment();
    const view = new EditorView({
      doc: value,
      parent: parent.current,
      extensions: [
        basicSetup,
        EditorState.readOnly.of(readOnly),
        EditorView.editable.of(!readOnly),
        appearance,
        syntaxHighlighting(colors),
        EditorView.contentAttributes.of({
          "aria-label": `Edit ${path.split("/").pop()}`,
          spellcheck: "false",
        }),
        EditorView.updateListener.of((update) => {
          if (update.docChanged && !update.transactions.some((tx) => tx.annotation(externalUpdate)))
            change.current(update.state.doc.toString());
          if (update.selectionSet || update.docChanged) {
            const cursor = update.state.doc.lineAt(update.state.selection.main.head);
            setPosition(`Ln ${cursor.number}, Col ${update.state.selection.main.head - cursor.from + 1}`);
          }
        }),
        keymap.of([
          {
            key: "Mod-s",
            run: () => {
              save.current();
              return true;
            },
          },
        ]),
        extension.of([]),
      ],
    });
    editor.current = view;
    let active = true;
    const description = LanguageDescription.matchFilename(languages, path.split("/").pop() ?? "");
    setLanguage("Plain text");
    if (description) {
      setLanguage(description.name);
      void description
        .load()
        .then((support) => {
          if (active) view.dispatch({ effects: extension.reconfigure(support) });
        })
        .catch(() => {
          if (active) setLanguage("Plain text");
        });
    }
    return () => {
      active = false;
      editor.current = null;
      view.destroy();
    };
    // The file path identifies this editor. Value updates are synchronized below.
  }, [path, readOnly]);

  useEffect(() => {
    const view = editor.current;
    if (view && view.state.doc.toString() !== value)
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: value },
        annotations: externalUpdate.of(true),
      });
  }, [value]);

  return (
    <div className="overflow-hidden rounded-md border border-line focus-within:ring-2 focus-within:ring-splash/50">
      <div ref={parent} />
      <div className="flex justify-between border-t border-line bg-well px-3 py-1 text-micro text-ink-subtle">
        <span>{position}</span>
        <span>{language} · UTF-8</span>
      </div>
    </div>
  );
}
