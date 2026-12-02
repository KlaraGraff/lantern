-- What the reader draws from a book (highlights, saved words, lookup marks,
-- note anchors, word-mark rules and exceptions, word forms) has a version
-- number per book that every insert, update and delete moves, whoever writes:
-- a command, sync replay, a restored backup or the `lantern mcp` process.
--
-- It replaces a revision summed from `updated_at`, which stood still when a
-- row was added and changed within the same millisecond: the page then kept
-- drawing the old list. Local only: never synced, never backed up — a fresh
-- database starts every book at no row, which reads as version 0.
--
-- `scope` is a book id, or '*' for `word_forms`, which belongs to no book.
CREATE TABLE IF NOT EXISTS reader_mark_versions (
    scope TEXT PRIMARY KEY NOT NULL,
    version INTEGER NOT NULL
);

CREATE TRIGGER IF NOT EXISTS reader_mark_version_highlights_insert
AFTER INSERT ON highlights WHEN NEW.book_id IS NOT NULL
BEGIN
    INSERT INTO reader_mark_versions (scope, version) VALUES (NEW.book_id, 1)
        ON CONFLICT(scope) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER IF NOT EXISTS reader_mark_version_highlights_update
AFTER UPDATE ON highlights
BEGIN
    INSERT INTO reader_mark_versions (scope, version)
        SELECT NEW.book_id, 1 WHERE NEW.book_id IS NOT NULL
        ON CONFLICT(scope) DO UPDATE SET version = version + 1;
    INSERT INTO reader_mark_versions (scope, version)
        SELECT OLD.book_id, 1 WHERE OLD.book_id IS NOT NULL AND OLD.book_id IS NOT NEW.book_id
        ON CONFLICT(scope) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER IF NOT EXISTS reader_mark_version_highlights_delete
AFTER DELETE ON highlights WHEN OLD.book_id IS NOT NULL
BEGIN
    INSERT INTO reader_mark_versions (scope, version) VALUES (OLD.book_id, 1)
        ON CONFLICT(scope) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER IF NOT EXISTS reader_mark_version_vocab_words_insert
AFTER INSERT ON vocab_words WHEN NEW.book_id IS NOT NULL
BEGIN
    INSERT INTO reader_mark_versions (scope, version) VALUES (NEW.book_id, 1)
        ON CONFLICT(scope) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER IF NOT EXISTS reader_mark_version_vocab_words_update
AFTER UPDATE ON vocab_words
BEGIN
    INSERT INTO reader_mark_versions (scope, version)
        SELECT NEW.book_id, 1 WHERE NEW.book_id IS NOT NULL
        ON CONFLICT(scope) DO UPDATE SET version = version + 1;
    INSERT INTO reader_mark_versions (scope, version)
        SELECT OLD.book_id, 1 WHERE OLD.book_id IS NOT NULL AND OLD.book_id IS NOT NEW.book_id
        ON CONFLICT(scope) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER IF NOT EXISTS reader_mark_version_vocab_words_delete
AFTER DELETE ON vocab_words WHEN OLD.book_id IS NOT NULL
BEGIN
    INSERT INTO reader_mark_versions (scope, version) VALUES (OLD.book_id, 1)
        ON CONFLICT(scope) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER IF NOT EXISTS reader_mark_version_lookup_occurrence_marks_insert
AFTER INSERT ON lookup_occurrence_marks WHEN NEW.book_id IS NOT NULL
BEGIN
    INSERT INTO reader_mark_versions (scope, version) VALUES (NEW.book_id, 1)
        ON CONFLICT(scope) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER IF NOT EXISTS reader_mark_version_lookup_occurrence_marks_update
AFTER UPDATE ON lookup_occurrence_marks
BEGIN
    INSERT INTO reader_mark_versions (scope, version)
        SELECT NEW.book_id, 1 WHERE NEW.book_id IS NOT NULL
        ON CONFLICT(scope) DO UPDATE SET version = version + 1;
    INSERT INTO reader_mark_versions (scope, version)
        SELECT OLD.book_id, 1 WHERE OLD.book_id IS NOT NULL AND OLD.book_id IS NOT NEW.book_id
        ON CONFLICT(scope) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER IF NOT EXISTS reader_mark_version_lookup_occurrence_marks_delete
AFTER DELETE ON lookup_occurrence_marks WHEN OLD.book_id IS NOT NULL
BEGIN
    INSERT INTO reader_mark_versions (scope, version) VALUES (OLD.book_id, 1)
        ON CONFLICT(scope) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER IF NOT EXISTS reader_mark_version_notes_insert
AFTER INSERT ON notes WHEN NEW.book_id IS NOT NULL
BEGIN
    INSERT INTO reader_mark_versions (scope, version) VALUES (NEW.book_id, 1)
        ON CONFLICT(scope) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER IF NOT EXISTS reader_mark_version_notes_update
AFTER UPDATE ON notes
BEGIN
    INSERT INTO reader_mark_versions (scope, version)
        SELECT NEW.book_id, 1 WHERE NEW.book_id IS NOT NULL
        ON CONFLICT(scope) DO UPDATE SET version = version + 1;
    INSERT INTO reader_mark_versions (scope, version)
        SELECT OLD.book_id, 1 WHERE OLD.book_id IS NOT NULL AND OLD.book_id IS NOT NEW.book_id
        ON CONFLICT(scope) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER IF NOT EXISTS reader_mark_version_notes_delete
AFTER DELETE ON notes WHEN OLD.book_id IS NOT NULL
BEGIN
    INSERT INTO reader_mark_versions (scope, version) VALUES (OLD.book_id, 1)
        ON CONFLICT(scope) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER IF NOT EXISTS reader_mark_version_word_mark_rules_insert
AFTER INSERT ON word_mark_rules WHEN NEW.book_id IS NOT NULL
BEGIN
    INSERT INTO reader_mark_versions (scope, version) VALUES (NEW.book_id, 1)
        ON CONFLICT(scope) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER IF NOT EXISTS reader_mark_version_word_mark_rules_update
AFTER UPDATE ON word_mark_rules
BEGIN
    INSERT INTO reader_mark_versions (scope, version)
        SELECT NEW.book_id, 1 WHERE NEW.book_id IS NOT NULL
        ON CONFLICT(scope) DO UPDATE SET version = version + 1;
    INSERT INTO reader_mark_versions (scope, version)
        SELECT OLD.book_id, 1 WHERE OLD.book_id IS NOT NULL AND OLD.book_id IS NOT NEW.book_id
        ON CONFLICT(scope) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER IF NOT EXISTS reader_mark_version_word_mark_rules_delete
AFTER DELETE ON word_mark_rules WHEN OLD.book_id IS NOT NULL
BEGIN
    INSERT INTO reader_mark_versions (scope, version) VALUES (OLD.book_id, 1)
        ON CONFLICT(scope) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER IF NOT EXISTS reader_mark_version_word_mark_exceptions_insert
AFTER INSERT ON word_mark_exceptions WHEN NEW.book_id IS NOT NULL
BEGIN
    INSERT INTO reader_mark_versions (scope, version) VALUES (NEW.book_id, 1)
        ON CONFLICT(scope) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER IF NOT EXISTS reader_mark_version_word_mark_exceptions_update
AFTER UPDATE ON word_mark_exceptions
BEGIN
    INSERT INTO reader_mark_versions (scope, version)
        SELECT NEW.book_id, 1 WHERE NEW.book_id IS NOT NULL
        ON CONFLICT(scope) DO UPDATE SET version = version + 1;
    INSERT INTO reader_mark_versions (scope, version)
        SELECT OLD.book_id, 1 WHERE OLD.book_id IS NOT NULL AND OLD.book_id IS NOT NEW.book_id
        ON CONFLICT(scope) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER IF NOT EXISTS reader_mark_version_word_mark_exceptions_delete
AFTER DELETE ON word_mark_exceptions WHEN OLD.book_id IS NOT NULL
BEGIN
    INSERT INTO reader_mark_versions (scope, version) VALUES (OLD.book_id, 1)
        ON CONFLICT(scope) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER IF NOT EXISTS reader_mark_version_word_forms_insert
AFTER INSERT ON word_forms
BEGIN
    INSERT INTO reader_mark_versions (scope, version) VALUES ('*', 1)
        ON CONFLICT(scope) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER IF NOT EXISTS reader_mark_version_word_forms_update
AFTER UPDATE ON word_forms
BEGIN
    INSERT INTO reader_mark_versions (scope, version) VALUES ('*', 1)
        ON CONFLICT(scope) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER IF NOT EXISTS reader_mark_version_word_forms_delete
AFTER DELETE ON word_forms
BEGIN
    INSERT INTO reader_mark_versions (scope, version) VALUES ('*', 1)
        ON CONFLICT(scope) DO UPDATE SET version = version + 1;
END;
