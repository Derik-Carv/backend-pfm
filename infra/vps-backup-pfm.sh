#!/usr/bin/env bash
set -euo pipefail
umask 077

# Automated PFM backup script (PostgreSQL logical dump + nf_archives volume).
# IMPORTANT: Intentionally excludes .env and SMTP_ENCRYPTION_KEY so encryption
# keys remain in separate custody from database backups.

if [[ "${EUID}" -ne 0 ]]; then
    echo "Error: run this script as root." >&2
    exit 1
fi

if [[ -f /etc/pfm-backup.env ]]; then
    # shellcheck disable=SC1091
    source /etc/pfm-backup.env
fi

BACKUP_DIR="${BACKUP_DIR:-/var/backups/pfm}"
RETENTION_DAYS="${RETENTION_DAYS:-14}"
POSTGRES_CONTAINER="${POSTGRES_CONTAINER:-bun_postgres_db}"
ARCHIVES_VOLUME="${ARCHIVES_VOLUME:-backend-pfm_nf_archives}"
RCLONE_REMOTE="${RCLONE_REMOTE:-}"

TIMESTAMP="$(date -u +%Y%m%d-%H%M%S)"
mkdir -p "${BACKUP_DIR}"
chmod 700 "${BACKUP_DIR}"

DB_TMP="${BACKUP_DIR}/.db-${TIMESTAMP}.sql.gz.tmp"
DB_FILE="${BACKUP_DIR}/db-${TIMESTAMP}.sql.gz"
ARCHIVES_TMP="${BACKUP_DIR}/.archives-${TIMESTAMP}.tar.gz.tmp"
ARCHIVES_FILE="${BACKUP_DIR}/archives-${TIMESTAMP}.tar.gz"

cleanup() {
    rm -f "${DB_TMP}" "${ARCHIVES_TMP}"
}
trap cleanup EXIT

echo "==> [1/4] Dumping PostgreSQL from container '${POSTGRES_CONTAINER}'..."
docker exec "${POSTGRES_CONTAINER}" sh -c \
    'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" --no-owner --no-acl' \
    | gzip -9 > "${DB_TMP}"

if [[ ! -s "${DB_TMP}" ]] || ! gzip -t "${DB_TMP}"; then
    echo "Error: PostgreSQL backup verification failed (${DB_TMP})." >&2
    exit 1
fi
mv "${DB_TMP}" "${DB_FILE}"
chmod 600 "${DB_FILE}"
echo "PostgreSQL backup OK: ${DB_FILE} ($(du -h "${DB_FILE}" | awk '{print $1}'))"

echo "==> [2/4] Archiving volume '${ARCHIVES_VOLUME}'..."
ARCHIVES_DATA="/var/lib/docker/volumes/${ARCHIVES_VOLUME}/_data"
if [[ -d "${ARCHIVES_DATA}" ]]; then
    tar -C "${ARCHIVES_DATA}" -czf "${ARCHIVES_TMP}" .
    if [[ ! -s "${ARCHIVES_TMP}" ]] || ! gzip -t "${ARCHIVES_TMP}"; then
        echo "Error: Archives backup verification failed (${ARCHIVES_TMP})." >&2
        exit 1
    fi
    mv "${ARCHIVES_TMP}" "${ARCHIVES_FILE}"
    chmod 600 "${ARCHIVES_FILE}"
    echo "Archives backup OK: ${ARCHIVES_FILE} ($(du -h "${ARCHIVES_FILE}" | awk '{print $1}'))"
else
    echo "Warning: volume path '${ARCHIVES_DATA}' not found; skipping archives." >&2
fi

echo "==> [3/4] Pruning backups older than ${RETENTION_DAYS} days..."
find "${BACKUP_DIR}" -maxdepth 1 -type f \
    \( -name 'db-*.sql.gz' -o -name 'archives-*.tar.gz' \) \
    -mtime "+${RETENTION_DAYS}" -delete

echo "==> [4/4] Checking off-VPS sync..."
if [[ -n "${RCLONE_REMOTE}" ]]; then
    if command -v rclone >/dev/null 2>&1; then
        rclone copy "${BACKUP_DIR}" "${RCLONE_REMOTE}" --transfers 2
        echo "Off-VPS rclone sync completed to '${RCLONE_REMOTE}'."
    else
        echo "Warning: RCLONE_REMOTE is set ('${RCLONE_REMOTE}') but 'rclone' is not installed." >&2
    fi
else
    echo "Local backup succeeded. Set RCLONE_REMOTE in /etc/pfm-backup.env for automatic off-VPS sync."
fi
