pub mod ai;
pub mod annotations;
pub mod app;
// Desktop-only, like the updater plugin it drives: there is no self-update on
// Apple's mobile platforms and the plugin is not compiled for them.
#[cfg(not(any(target_os = "ios", target_os = "android")))]
pub mod app_update;
pub mod auto_analysis;
pub mod auto_highlights;
pub mod book_difficulty;
pub mod book_difficulty_backfill;
pub mod bookmarks;
pub mod books;
pub mod chats;
pub mod collections;
pub mod coverage;
pub mod dictionary;
pub mod dictionary_glance;
pub mod enhanced_fonts;
pub mod explanations;
pub mod followup_difficulty;
pub mod pregloss;
pub mod pregloss_select;
pub mod fonts;
pub mod language_assessments;
pub mod level_observation;
pub mod level_word_class;
// Desktop-only: it needs a native folder chooser and a folder the user owns.
#[cfg(not(any(target_os = "ios", target_os = "android")))]
pub mod library_backup;
pub mod lookup_history;
pub mod mastery_events;
pub mod mcp;
pub mod notes;
pub mod oauth;
pub mod offline_dictionary;
pub mod profile;
pub mod reader_background;
pub mod reader_exit;
pub mod reader_marks;
pub mod reading_behavior;
pub mod reading_stats;
pub mod review_pile_ai;
pub mod review_piles;
// Split by platform *inside* the module, not here: the OCR *pipeline* is
// desktop-only, but the *resolver* that picks a book's active asset has to
// exist everywhere. See the cfgs in `ocr/mod.rs`.
pub mod ocr;
pub mod sentence_gloss;
pub mod settings;
pub mod speech;
pub mod sync;
pub mod translation;
#[cfg(test)]
pub(crate) mod e2e_seed;
#[cfg(test)]
mod ui_latency_e2e;
pub mod vocab;
pub mod vocab_learning;
pub mod vocab_regloss;
pub mod weave;
pub mod weave_select;
pub mod word_marks;
#[cfg(test)]
mod stamp_order_tests;
