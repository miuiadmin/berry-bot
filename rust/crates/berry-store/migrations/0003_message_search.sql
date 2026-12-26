-- 0003: message full-text search index.
--
-- `message_search` holds extracted plain text for every projected message
-- (derived from `messages.content` JSON by `berry-store::extract_searchable_text`).
-- The FULLTEXT index uses the built-in `ngram` parser so CJK queries match
-- any term of >= 2 characters (MySQL default `ngram_token_size = 2`).
--
-- COLLATE is pinned to utf8mb4_unicode_ci to match every other table in the
-- schema: MySQL 8 would otherwise default a bare `CHARSET=utf8mb4` table to
-- utf8mb4_0900_ai_ci, and joining `message_search.session_id` /
-- `message_id` against `sessions` / `messages` would fail with
-- "Illegal mix of collations".

CREATE TABLE `message_search` (
    `session_id` VARCHAR(64) NOT NULL,
    `message_id` VARCHAR(64) NOT NULL,
    `seq` BIGINT NOT NULL,
    `text` LONGTEXT NOT NULL,
    PRIMARY KEY (`session_id`, `message_id`),
    FULLTEXT KEY `ft_message_search_text` (`text`) WITH PARSER ngram
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;