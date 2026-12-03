/**
 * The bounds that keep a generated surface a surface (surfaces.md §2). The validator and every renderer
 * read these numbers, so they can't disagree.
 */
export const SURFACE_LIMITS = {
  /** Units in one document, root included. */
  maxUnits: 500,
  /** Nesting depth, the root being depth 1. */
  maxDepth: 12,
  /** Children under one unit. */
  maxChildren: 64,
  /** Characters in one string prop. */
  maxTextLength: 4_000,
  /** Rows in a table, items in a list, options in a select or choice. */
  maxRows: 500,
  maxOptions: 64,
  maxColumns: 12,
  /** Serialised size of the `data` object. */
  maxDataBytes: 256 * 1024,
  /** Characters in an id or an action name. */
  maxIdLength: 64,
  /** Issues one validation reports before it stops. */
  maxIssues: 40,
} as const;

/** Ids and action names: lowercase, so they are safe in a DOM attribute and as a switch case. */
export const ID_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
