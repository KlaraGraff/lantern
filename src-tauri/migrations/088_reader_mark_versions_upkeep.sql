-- Cheaper upkeep for the reader's mark versions (087). A row written to one
-- of the seven tables now costs one UPDATE of an existing version row,
-- instead of an INSERT … ON CONFLICT DO UPDATE (two for an update): applying
-- a large sync snapshot through the 087 triggers took about a third longer
-- than with none.
--
-- A book's version row is created with the book and outlives it, so the
-- version of a book id only ever goes up: a book deleted and imported again
-- (same id) carries on from where it was, and a page that remembers an older
-- revision never mistakes a new one for it. A book written again (upsert,
-- INSERT OR REPLACE) keeps its version. A row whose book has
-- no version row moves nothing, which is right, since no reader can have
-- that book open.
--
-- Nobody reads these versions in a scratch database (sync compaction folds
-- one in memory), so `Db::run_migrations_on_scratch` drops the triggers there.
DROP TRIGGER IF EXISTS reader_mark_version_highlights_insert;
DROP TRIGGER IF EXISTS reader_mark_version_highlights_update;
DROP TRIGGER IF EXISTS reader_mark_version_highlights_delete;
DROP TRIGGER IF EXISTS reader_mark_version_vocab_words_insert;
DROP TRIGGER IF EXISTS reader_mark_version_vocab_words_update;
DROP TRIGGER IF EXISTS reader_mark_version_vocab_words_delete;
DROP TRIGGER IF EXISTS reader_mark_version_lookup_occurrence_marks_insert;
DROP TRIGGER IF EXISTS reader_mark_version_lookup_occurrence_marks_update;
DROP TRIGGER IF EXISTS reader_mark_version_lookup_occurrence_marks_delete;
DROP TRIGGER IF EXISTS reader_mark_version_notes_insert;
DROP TRIGGER IF EXISTS reader_mark_version_notes_update;
DROP TRIGGER IF EXISTS reader_mark_version_notes_delete;
DROP TRIGGER IF EXISTS reader_mark_version_word_mark_rules_insert;
DROP TRIGGER IF EXISTS reader_mark_version_word_mark_rules_update;
DROP TRIGGER IF EXISTS reader_mark_version_word_mark_rules_delete;
DROP TRIGGER IF EXISTS reader_mark_version_word_mark_exceptions_insert;
DROP TRIGGER IF EXISTS reader_mark_version_word_mark_exceptions_update;
DROP TRIGGER IF EXISTS reader_mark_version_word_mark_exceptions_delete;
DROP TRIGGER IF EXISTS reader_mark_version_word_forms_insert;
DROP TRIGGER IF EXISTS reader_mark_version_word_forms_update;
DROP TRIGGER IF EXISTS reader_mark_version_word_forms_delete;
DROP TABLE IF EXISTS reader_mark_versions;

CREATE TABLE reader_mark_versions (
    scope TEXT PRIMARY KEY NOT NULL,
    version INTEGER NOT NULL
) WITHOUT ROWID;

INSERT INTO reader_mark_versions (scope, version) SELECT id, 0 FROM books;
INSERT INTO reader_mark_versions (scope, version) VALUES ('*', 0);

CREATE TRIGGER reader_mark_versions_book_insert
AFTER INSERT ON books
BEGIN
    -- Not INSERT OR IGNORE: the statement that fired a trigger imposes its
    -- own conflict policy on the trigger's body, so an INSERT OR REPLACE
    -- of the book would turn it into a REPLACE and reset the version.
    INSERT INTO reader_mark_versions (scope, version)
    SELECT NEW.id, 0
    WHERE NOT EXISTS (SELECT 1 FROM reader_mark_versions WHERE scope = NEW.id);
END;

CREATE TRIGGER reader_mark_versions_highlights_insert
AFTER INSERT ON highlights
BEGIN
    UPDATE reader_mark_versions SET version = version + 1 WHERE scope = NEW.book_id;
END;

CREATE TRIGGER reader_mark_versions_highlights_update
AFTER UPDATE ON highlights
BEGIN
    UPDATE reader_mark_versions SET version = version + 1 WHERE scope IN (NEW.book_id, OLD.book_id);
END;

CREATE TRIGGER reader_mark_versions_highlights_delete
AFTER DELETE ON highlights
BEGIN
    UPDATE reader_mark_versions SET version = version + 1 WHERE scope = OLD.book_id;
END;

CREATE TRIGGER reader_mark_versions_vocab_words_insert
AFTER INSERT ON vocab_words
BEGIN
    UPDATE reader_mark_versions SET version = version + 1 WHERE scope = NEW.book_id;
END;

CREATE TRIGGER reader_mark_versions_vocab_words_update
AFTER UPDATE ON vocab_words
BEGIN
    UPDATE reader_mark_versions SET version = version + 1 WHERE scope IN (NEW.book_id, OLD.book_id);
END;

CREATE TRIGGER reader_mark_versions_vocab_words_delete
AFTER DELETE ON vocab_words
BEGIN
    UPDATE reader_mark_versions SET version = version + 1 WHERE scope = OLD.book_id;
END;

CREATE TRIGGER reader_mark_versions_lookup_occurrence_marks_insert
AFTER INSERT ON lookup_occurrence_marks
BEGIN
    UPDATE reader_mark_versions SET version = version + 1 WHERE scope = NEW.book_id;
END;

CREATE TRIGGER reader_mark_versions_lookup_occurrence_marks_update
AFTER UPDATE ON lookup_occurrence_marks
BEGIN
    UPDATE reader_mark_versions SET version = version + 1 WHERE scope IN (NEW.book_id, OLD.book_id);
END;

CREATE TRIGGER reader_mark_versions_lookup_occurrence_marks_delete
AFTER DELETE ON lookup_occurrence_marks
BEGIN
    UPDATE reader_mark_versions SET version = version + 1 WHERE scope = OLD.book_id;
END;

CREATE TRIGGER reader_mark_versions_notes_insert
AFTER INSERT ON notes
BEGIN
    UPDATE reader_mark_versions SET version = version + 1 WHERE scope = NEW.book_id;
END;

CREATE TRIGGER reader_mark_versions_notes_update
AFTER UPDATE ON notes
BEGIN
    UPDATE reader_mark_versions SET version = version + 1 WHERE scope IN (NEW.book_id, OLD.book_id);
END;

CREATE TRIGGER reader_mark_versions_notes_delete
AFTER DELETE ON notes
BEGIN
    UPDATE reader_mark_versions SET version = version + 1 WHERE scope = OLD.book_id;
END;

CREATE TRIGGER reader_mark_versions_word_mark_rules_insert
AFTER INSERT ON word_mark_rules
BEGIN
    UPDATE reader_mark_versions SET version = version + 1 WHERE scope = NEW.book_id;
END;

CREATE TRIGGER reader_mark_versions_word_mark_rules_update
AFTER UPDATE ON word_mark_rules
BEGIN
    UPDATE reader_mark_versions SET version = version + 1 WHERE scope IN (NEW.book_id, OLD.book_id);
END;

CREATE TRIGGER reader_mark_versions_word_mark_rules_delete
AFTER DELETE ON word_mark_rules
BEGIN
    UPDATE reader_mark_versions SET version = version + 1 WHERE scope = OLD.book_id;
END;

CREATE TRIGGER reader_mark_versions_word_mark_exceptions_insert
AFTER INSERT ON word_mark_exceptions
BEGIN
    UPDATE reader_mark_versions SET version = version + 1 WHERE scope = NEW.book_id;
END;

CREATE TRIGGER reader_mark_versions_word_mark_exceptions_update
AFTER UPDATE ON word_mark_exceptions
BEGIN
    UPDATE reader_mark_versions SET version = version + 1 WHERE scope IN (NEW.book_id, OLD.book_id);
END;

CREATE TRIGGER reader_mark_versions_word_mark_exceptions_delete
AFTER DELETE ON word_mark_exceptions
BEGIN
    UPDATE reader_mark_versions SET version = version + 1 WHERE scope = OLD.book_id;
END;

CREATE TRIGGER reader_mark_versions_word_forms_insert
AFTER INSERT ON word_forms
BEGIN
    UPDATE reader_mark_versions SET version = version + 1 WHERE scope = '*';
END;

CREATE TRIGGER reader_mark_versions_word_forms_update
AFTER UPDATE ON word_forms
BEGIN
    UPDATE reader_mark_versions SET version = version + 1 WHERE scope = '*';
END;

CREATE TRIGGER reader_mark_versions_word_forms_delete
AFTER DELETE ON word_forms
BEGIN
    UPDATE reader_mark_versions SET version = version + 1 WHERE scope = '*';
END;
