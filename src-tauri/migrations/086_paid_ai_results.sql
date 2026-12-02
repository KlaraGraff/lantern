-- Paid model results, kept by what was asked (src/ai/grounding/paid.rs).
--
-- A grounding rebuild deletes every chunk and cuts new ones, and everything
-- stored against a chunk went with it: each context line was one model call,
-- each vector one embedding. Chunking is deterministic, so the new chunks are
-- usually the old ones byte for byte, and all of it was bought again.
--
-- Device-local derived data, like the rest of grounding: no sync events, not
-- in snapshots, never in the sync container. No credential, only a model name.
-- Both tables are keyed by book and cleared with it (sync::merge).

-- Text answers, keyed by the hash of the exact messages sent plus the model
-- they were sent to. `kind` is the pass that asked: context_line, summary,
-- person_aliases.
CREATE TABLE ai_result_cache (
  book_id      TEXT NOT NULL,
  kind         TEXT NOT NULL,
  input_sha256 TEXT NOT NULL,
  model        TEXT NOT NULL,
  output       TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  PRIMARY KEY (book_id, kind, input_sha256, model)
);

-- Vectors whose chunk was just rebuilt, waiting to be claimed by the new chunk
-- with the same embedding input. Moved here from book_chunk_embeddings and
-- moved back, so a vector is stored once.
CREATE TABLE book_chunk_vector_pool (
  book_id      TEXT NOT NULL,
  input_sha256 TEXT NOT NULL,
  model        TEXT NOT NULL,
  dimensions   INTEGER NOT NULL,
  embedding    BLOB NOT NULL,
  created_at   INTEGER NOT NULL,
  PRIMARY KEY (book_id, input_sha256, model, dimensions)
);

-- Which cached answer a chunk's context line came from, so the cache can drop
-- the answers no chunk refers to any more.
ALTER TABLE book_chunks ADD COLUMN context_input_sha256 TEXT;

-- The second copy of every chunk vector. Nearest-neighbour search now reads
-- book_chunk_embeddings directly (vec_distance_l2 over one book's rows), which
-- is the same exhaustive scan vec0 ran, minus every other book's vectors.
DROP TABLE IF EXISTS book_chunk_vectors;
