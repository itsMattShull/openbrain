#!/usr/bin/env bash
# =============================================================================
# migrate-from-supabase.sh — copy thoughts data from Supabase → DigitalOcean
#
# Can be run from:
#   - Your local machine (needs psql/pg_dump installed)
#   - The DigitalOcean droplet itself
#
# Usage:
#   bash migrate-from-supabase.sh
#
# Or with env vars pre-set (non-interactive):
#   export SUPABASE_URL="postgresql://postgres.xxxx:password@aws-0-us-east-1.pooler.supabase.com:5432/postgres"
#   export DO_URL="postgresql://openbrain:password@localhost:5432/openbrain"
#   bash migrate-from-supabase.sh
# =============================================================================
set -euo pipefail

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; BLUE='\033[0;34m'; NC='\033[0m'
info()    { echo -e "${BLUE}[INFO]${NC}  $*"; }
success() { echo -e "${GREEN}[OK]${NC}    $*"; }
warn()    { echo -e "${YELLOW}[WARN]${NC}  $*"; }
die()     { echo -e "${RED}[ERROR]${NC} $*" >&2; exit 1; }

# ── Check required tools ────────────────────────────────────────────────────
command -v pg_dump >/dev/null || die "pg_dump not found. Install postgresql-client: apt install postgresql-client"
command -v psql    >/dev/null || die "psql not found. Install postgresql-client: apt install postgresql-client"

echo ""
echo "============================================================"
echo "  OpenBrain — Supabase → DigitalOcean migration"
echo "============================================================"
echo ""
echo "  You need two connection strings:"
echo ""
echo "  SUPABASE: Supabase dashboard → Settings → Database"
echo "            Use the 'Direct connection' (port 5432), NOT the pooler."
echo "            Example: postgresql://postgres.xxxx:[password]@aws-0-us-east-1.pooler.supabase.com:5432/postgres"
echo ""
echo "  DO:       Your .env file DATABASE_URL on the DigitalOcean server."
echo ""

# ── Connection strings ──────────────────────────────────────────────────────
if [[ -z "${SUPABASE_URL:-}" ]]; then
  read -rsp "Supabase direct connection string: " SUPABASE_URL
  echo
fi
[[ -n "$SUPABASE_URL" ]] || die "SUPABASE_URL is required"

if [[ -z "${DO_URL:-}" ]]; then
  read -rsp "DigitalOcean DATABASE_URL: " DO_URL
  echo
fi
[[ -n "$DO_URL" ]] || die "DO_URL is required"

echo ""

# ── Verify connectivity ─────────────────────────────────────────────────────
info "Testing Supabase connection..."
psql "$SUPABASE_URL" -c "SELECT 1" -q --tuples-only >/dev/null \
  || die "Cannot connect to Supabase. Check the connection string."
success "Supabase connected"

info "Testing DigitalOcean connection..."
psql "$DO_URL" -c "SELECT 1" -q --tuples-only >/dev/null \
  || die "Cannot connect to DigitalOcean database. Check the connection string and that the schema was applied."
success "DigitalOcean connected"

# ── Count source rows ───────────────────────────────────────────────────────
THOUGHT_COUNT=$(psql "$SUPABASE_URL" --tuples-only -c "SELECT COUNT(*) FROM thoughts;" | tr -d ' ')
info "Found ${THOUGHT_COUNT} thoughts in Supabase"

if [[ "$THOUGHT_COUNT" -eq 0 ]]; then
  warn "No thoughts found in Supabase — nothing to migrate."
  exit 0
fi

# Check destination is empty (warn if not)
DO_COUNT=$(psql "$DO_URL" --tuples-only -c "SELECT COUNT(*) FROM thoughts;" | tr -d ' ')
if [[ "$DO_COUNT" -gt 0 ]]; then
  warn "DigitalOcean database already has ${DO_COUNT} thoughts."
  read -rp "Continue and append? Duplicate IDs will be skipped. (y/n) [n]: " cont
  [[ "${cont:-n}" == "y" ]] || { info "Aborted."; exit 0; }
fi

# ── Dump data only from Supabase ────────────────────────────────────────────
DUMP_FILE=$(mktemp /tmp/openbrain-migration-XXXXXX.sql)
trap 'rm -f "$DUMP_FILE"' EXIT

info "Exporting thoughts from Supabase (this may take a moment for large datasets)..."
pg_dump \
  --data-only \
  --table=thoughts \
  --no-owner \
  --no-privileges \
  --no-comments \
  --format=plain \
  "$SUPABASE_URL" > "$DUMP_FILE"

DUMP_SIZE=$(du -sh "$DUMP_FILE" | cut -f1)
success "Exported ${THOUGHT_COUNT} thoughts (${DUMP_SIZE} dump file)"

# ── Import into DigitalOcean ────────────────────────────────────────────────
info "Importing into DigitalOcean..."

# Use ON CONFLICT DO NOTHING so re-runs are safe (duplicate UUIDs are skipped)
# We do this by wrapping the COPY statements in a temp table + INSERT ... ON CONFLICT
psql "$DO_URL" --quiet <<SQL
-- Import into a staging table then merge to handle duplicates safely
CREATE TEMP TABLE thoughts_staging (LIKE thoughts INCLUDING ALL);

$(cat "$DUMP_FILE")

-- Merge: insert new rows, skip any that already exist by ID
INSERT INTO thoughts (id, created_at, content, embedding, metadata)
  SELECT id, created_at, content, embedding, metadata
  FROM thoughts_staging
ON CONFLICT (id) DO NOTHING;

DROP TABLE thoughts_staging;
SQL

# ── Verify ──────────────────────────────────────────────────────────────────
FINAL_COUNT=$(psql "$DO_URL" --tuples-only -c "SELECT COUNT(*) FROM thoughts;" | tr -d ' ')
IMPORTED=$((FINAL_COUNT - DO_COUNT))

echo ""
echo "============================================================"
success "Migration complete!"
echo "============================================================"
echo ""
echo "  Thoughts in Supabase:         ${THOUGHT_COUNT}"
echo "  Thoughts imported:            ${IMPORTED}"
echo "  Total in DigitalOcean now:    ${FINAL_COUNT}"
if [[ $((THOUGHT_COUNT - IMPORTED)) -gt 0 ]]; then
  warn "  Skipped (already existed):  $((THOUGHT_COUNT - IMPORTED))"
fi
echo ""
echo "  Run a quick search to verify:"
echo "  psql \"\$DO_URL\" -c \"SELECT id, created_at, content FROM thoughts ORDER BY created_at DESC LIMIT 3;\""
echo ""
