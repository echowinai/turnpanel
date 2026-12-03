/**
 * Turns the browser's accessibility tree into the outline agents read (browser.md section 4): one
 * element per line, with a number on every element they can act on. Numbers belong to the page's
 * element (its backend node id), so an element keeps its number across snapshots for as long as it
 * stays on the page.
 */

export interface AxValue {
  type?: string;
  value?: unknown;
}

export interface AxNode {
  nodeId: string;
  ignored?: boolean;
  role?: AxValue;
  name?: AxValue;
  value?: AxValue;
  description?: AxValue;
  properties?: { name: string; value: AxValue }[];
  childIds?: string[];
  parentId?: string;
  backendDOMNodeId?: number;
}

/** The numbers handed out so far for one tab. */
export class RefTable {
  private readonly byBackend = new Map<number, number>();
  private readonly byRef = new Map<number, number>();
  private next = 1;

  refFor(backendNodeId: number): number {
    let ref = this.byBackend.get(backendNodeId);
    if (ref === undefined) {
      ref = this.next++;
      this.byBackend.set(backendNodeId, ref);
      this.byRef.set(ref, backendNodeId);
    }
    return ref;
  }

  backendNode(ref: number): number | undefined {
    return this.byRef.get(ref);
  }

  /** Forgets every number: after a navigation the old elements are gone. */
  clear(): void {
    this.byBackend.clear();
    this.byRef.clear();
  }
}

const ACTIONABLE = new Set([
  "link",
  "button",
  "textbox",
  "searchbox",
  "combobox",
  "checkbox",
  "radio",
  "switch",
  "slider",
  "spinbutton",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "tab",
  "option",
  "treeitem",
  "listbox",
  "DisclosureTriangle",
  "PopUpButton",
  "ColorWell",
  "DateTime",
  "Date",
]);

/** Roles whose own words are in their line already, so their text children are left out. */
const OWN_TEXT = new Set([
  "link",
  "button",
  "textbox",
  "searchbox",
  "combobox",
  "option",
  "tab",
  "menuitem",
  "checkbox",
  "radio",
  "switch",
  "listbox",
  "Date",
  "DateTime",
  "Time",
]);

/** Roles that only group things: their children are printed in their place. */
const TRANSPARENT = new Set([
  "generic",
  "none",
  "presentation",
  "InlineTextBox",
  "LineBreak",
  "paragraph",
  "Section",
  "group",
  "RootWebArea",
  "WebArea",
  "Pre",
  "DescriptionListDetail",
  "LayoutTable",
  "LayoutTableRow",
  "LayoutTableCell",
  "ListMarker",
]);

const MAX_NAME = 200;
export const SNAPSHOT_MAX_CHARS = 40_000;

const str = (v: AxValue | undefined): string =>
  v?.value === undefined || v.value === null ? "" : String(v.value);
const clip = (s: string, n: number): string => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n)}...` : t;
};

function prop(node: AxNode, name: string): unknown {
  return node.properties?.find((p) => p.name === name)?.value.value;
}

export interface Snapshot {
  text: string;
  truncated: boolean;
  /** How many elements got a number. */
  elements: number;
}

export function renderSnapshot(
  nodes: readonly AxNode[],
  refs: RefTable,
  maxChars = SNAPSHOT_MAX_CHARS,
): Snapshot {
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  const root = nodes.find((n) => !n.parentId) ?? nodes[0];
  const lines: string[] = [];
  let size = 0;
  let truncated = false;
  let elements = 0;

  const emit = (line: string): void => {
    if (truncated) return;
    if (size + line.length + 1 > maxChars) {
      truncated = true;
      return;
    }
    lines.push(line);
    size += line.length + 1;
  };

  const visit = (node: AxNode, depth: number, parentName: string): void => {
    if (truncated) return;
    const role = str(node.role);
    const name = clip(str(node.name), MAX_NAME);
    let childDepth = depth;
    let childParentName = parentName;

    // A label's words become the name of the control it labels; a control inside the label stays.
    if (role === "LabelText") {
      for (const id of node.childIds ?? []) {
        const child = byId.get(id);
        if (child && str(child.role) !== "StaticText" && str(child.role) !== "InlineTextBox")
          visit(child, depth, parentName);
      }
      return;
    }
    if (!node.ignored && !TRANSPARENT.has(role)) {
      if (role === "StaticText") {
        // A link's or heading's own words are already in its line.
        if (name && !parentName?.includes(name)) emit(`${"  ".repeat(depth)}- text "${name}"`);
      } else if (role) {
        const actionable = ACTIONABLE.has(role) && node.backendDOMNodeId !== undefined;
        const bits = [role];
        if (name) bits.push(`"${name}"`);
        const attrs: string[] = [];
        if (role === "heading") attrs.push(`level=${String(prop(node, "level") ?? 2)}`);
        for (const flag of [
          "checked",
          "selected",
          "expanded",
          "pressed",
          "disabled",
          "required",
          "invalid",
        ]) {
          const v = prop(node, flag);
          if (v === true || v === "true" || v === "mixed") attrs.push(v === "mixed" ? `${flag}=mixed` : flag);
        }
        const value = clip(str(node.value), 120);
        if (value && role !== "heading" && role !== "link") attrs.push(`value="${value}"`);
        const url = prop(node, "url");
        if (role === "link" && typeof url === "string") attrs.push(`url=${clip(url, 160)}`);
        if (actionable) {
          attrs.push(`ref=${refs.refFor(node.backendDOMNodeId as number)}`);
          elements++;
        }
        if (
          name ||
          actionable ||
          attrs.length > 0 ||
          role === "heading" ||
          role === "image" ||
          role === "list"
        ) {
          emit(`${"  ".repeat(depth)}- ${bits.join(" ")}${attrs.length ? ` [${attrs.join("] [")}]` : ""}`);
          childDepth = depth + 1;
          childParentName = name || parentName;
          // Everything inside these is their own value or label; the line says it.
          if (OWN_TEXT.has(role) && role !== "listbox" && role !== "combobox") return;
        }
      }
    }

    for (const id of node.childIds ?? []) {
      const child = byId.get(id);
      if (child) visit(child, childDepth, childParentName);
    }
  };

  if (root) visit(root, 0, "");
  return {
    text:
      lines.join("\n") + (truncated ? "\n... (cut here; scroll or ask for a screenshot to see more)" : ""),
    truncated,
    elements,
  };
}
