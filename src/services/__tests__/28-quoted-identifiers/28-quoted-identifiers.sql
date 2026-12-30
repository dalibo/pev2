--
-- Quoted identifiers in text-format EXPLAIN plans.
--
-- PostgreSQL quotes an identifier that contains spaces or upper-case letters.
-- These statements and the plans in this directory were produced on PostgreSQL
-- 17.12 (the official postgres:17 Docker image) and posted on
-- https://github.com/dalibo/pev2/issues/980.
--
-- Each EXPLAIN below corresponds to a .plan file in this directory. All of
-- them are plain EXPLAIN except the last one, which is EXPLAIN VERBOSE.
--

BEGIN;

DROP TABLE IF EXISTS "My Table";

CREATE TABLE "My Table" (id int, "Weird Name" text, "Col" int);
INSERT INTO "My Table" SELECT g, (g%7)::text, g%3 FROM generate_series(1,50000) g;
CREATE INDEX "my idx" ON "My Table"(id);
ANALYZE "My Table";

-- 28-quoted-identifiers-group-by.plan
EXPLAIN SELECT "Weird Name", count(*) FROM "My Table" GROUP BY "Weird Name";

-- 28-quoted-identifiers-order-by.plan
EXPLAIN SELECT * FROM "My Table" "m t" ORDER BY "Col";

-- Sequential and bitmap scans are disabled so the planner uses the index.
-- 28-quoted-identifiers-index-scan.plan
SET enable_seqscan = off;
SET enable_bitmapscan = off;
EXPLAIN SELECT * FROM "My Table" WHERE id = 5;
RESET enable_seqscan;
RESET enable_bitmapscan;

-- 28-quoted-identifiers-sample-scan.plan
EXPLAIN SELECT * FROM "My Table" TABLESAMPLE SYSTEM (10);

-- 28-quoted-identifiers-values-scan.plan
EXPLAIN SELECT * FROM (VALUES (1),(2)) v;

-- json_table() is available since PostgreSQL 17.
-- 28-quoted-identifiers-table-function-scan.plan
EXPLAIN SELECT * FROM json_table(jsonb '[1,2]', '$[*]' COLUMNS (x int PATH '$')) jt;

-- 28-quoted-identifiers-verbose.plan
EXPLAIN VERBOSE SELECT t2.id, t2."Weird Name" FROM "My Table" t2 WHERE id < 3;

ROLLBACK;
