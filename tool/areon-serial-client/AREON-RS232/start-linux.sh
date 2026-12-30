#!/usr/bin/env bash
cd "$(dirname "$0")"
exec node areon-serial-client.js "$@"
