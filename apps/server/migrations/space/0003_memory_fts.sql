-- Keyword side of memory search. Rebuilt from the memory files together with memory_index
-- (docs/specs/memory-and-skills.md section 3); the files are the truth.
create virtual table memory_fts using fts5(
  path unindexed,
  name,
  description,
  body,
  tokenize = 'unicode61 remove_diacritics 2'
);
