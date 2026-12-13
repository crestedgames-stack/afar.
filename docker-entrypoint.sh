#!/bin/sh
set -e
mkdir -p "${DATA_DIR:-/data}"
chown -R afar:afar "${DATA_DIR:-/data}" || true
exec su-exec afar node dist/server.js
