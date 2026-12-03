import {
  BoldIcon,
  CodeBracketIcon,
  H1Icon,
  ItalicIcon,
  LinkIcon,
  ListBulletIcon,
  NumberedListIcon,
  TableCellsIcon,
} from "@heroicons/react/24/outline";
import CodeBlockLowlight from "@tiptap/extension-code-block-lowlight";
import { TableKit } from "@tiptap/extension-table";
import { Markdown } from "@tiptap/markdown";
import { EditorContent, useEditor, useEditorState } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { common, createLowlight } from "lowlight";
import { useEffect, useState } from "react";
import { Button, field } from "../design/button";
import { FormDialog, Labeled } from "../design/kit";
import "./rich-skill-editor.css";

const extensions = [
  StarterKit.configure({ codeBlock: false, link: { openOnClick: false } }),
  CodeBlockLowlight.configure({ lowlight: createLowlight(common) }),
  Markdown.configure({ markedOptions: { gfm: true } }),
  TableKit,
];

export default function RichSkillEditor({
  value,
  onChange,
  readOnly,
}: {
  value: string;
  onChange: (text: string) => void;
  readOnly: boolean;
}) {
  const [link, setLink] = useState<string | null>(null);
  const editor = useEditor({
    extensions,
    content: value,
    contentType: "markdown",
    editable: !readOnly,
    editorProps: {
      attributes: { role: "textbox", "aria-label": "Rich Markdown editor", "aria-multiline": "true" },
    },
    onUpdate: ({ editor }) => onChange(editor.getMarkdown()),
  });
  useEffect(() => {
    if (editor && !editor.isDestroyed && editor.getMarkdown() !== value)
      editor.commands.setContent(value, { contentType: "markdown", emitUpdate: false });
  }, [editor, value]);
  useEffect(() => {
    if (editor && !editor.isDestroyed) editor.setEditable(!readOnly, false);
  }, [editor, readOnly]);
  const toolbar = useEditorState({
    editor,
    selector: ({ editor }) => ({
      bold: editor.isActive("bold"),
      italic: editor.isActive("italic"),
      heading: editor.isActive("heading", { level: 2 }),
      bullet: editor.isActive("bulletList"),
      ordered: editor.isActive("orderedList"),
      code: editor.isActive("code"),
      block: editor.isActive("codeBlock"),
      table: editor.isActive("table"),
      link: editor.isActive("link"),
    }),
  });
  if (!editor) return null;
  const actions = [
    {
      label: "Heading",
      icon: H1Icon,
      active: toolbar?.heading,
      apply: () => editor.chain().focus().toggleHeading({ level: 2 }).run(),
    },
    {
      label: "Bold",
      icon: BoldIcon,
      active: toolbar?.bold,
      apply: () => editor.chain().focus().toggleBold().run(),
    },
    {
      label: "Italic",
      icon: ItalicIcon,
      active: toolbar?.italic,
      apply: () => editor.chain().focus().toggleItalic().run(),
    },
    {
      label: "Bulleted list",
      icon: ListBulletIcon,
      active: toolbar?.bullet,
      apply: () => editor.chain().focus().toggleBulletList().run(),
    },
    {
      label: "Numbered list",
      icon: NumberedListIcon,
      active: toolbar?.ordered,
      apply: () => editor.chain().focus().toggleOrderedList().run(),
    },
    {
      label: "Inline code",
      icon: CodeBracketIcon,
      active: toolbar?.code,
      apply: () => editor.chain().focus().toggleCode().run(),
    },
    {
      label: "Code block",
      icon: CodeBracketIcon,
      active: toolbar?.block,
      apply: () => editor.chain().focus().toggleCodeBlock().run(),
    },
    {
      label: "Insert table",
      icon: TableCellsIcon,
      active: undefined,
      apply: () => editor.chain().focus().insertTable({ rows: 3, cols: 3 }).run(),
    },
    {
      label: "Link",
      icon: LinkIcon,
      active: toolbar?.link,
      apply: () => setLink(editor.getAttributes("link").href ?? ""),
    },
  ];
  return (
    <div className="overflow-hidden rounded-sm bg-well">
      {!readOnly ? (
        <div className="flex flex-wrap gap-0.5 bg-wash p-1">
          {actions.map(({ label, icon: Icon, active, apply }) => (
            <Button
              key={label}
              size="sm"
              variant={active ? "tonal" : "ghost"}
              aria-label={label}
              aria-pressed={active}
              title={label}
              onClick={apply}
            >
              <Icon className="size-4" aria-hidden="true" />
            </Button>
          ))}
          {toolbar?.table ? (
            <>
              <Button size="sm" onClick={() => editor.chain().focus().addRowAfter().run()}>
                Add row
              </Button>
              <Button size="sm" onClick={() => editor.chain().focus().addColumnAfter().run()}>
                Add column
              </Button>
              <Button size="sm" onClick={() => editor.chain().focus().deleteTable().run()}>
                Remove table
              </Button>
            </>
          ) : null}
        </div>
      ) : null}
      <EditorContent editor={editor} className="rich-skill-editor" />
      <FormDialog
        open={link !== null}
        onOpenChange={(open) => {
          if (!open) setLink(null);
        }}
        title="Edit link"
      >
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            const url = link?.trim() ?? "";
            const chain = editor.chain().focus().extendMarkRange("link");
            if (url) chain.setLink({ href: url }).run();
            else chain.unsetLink().run();
            setLink(null);
          }}
        >
          <Labeled label="Link address">
            <input className={field} value={link ?? ""} onChange={(event) => setLink(event.target.value)} />
          </Labeled>
          <Button type="submit" variant="primary" className="self-end">
            Apply link
          </Button>
        </form>
      </FormDialog>
    </div>
  );
}
