#!/usr/bin/env bash
# Optional Linux probe workaround. Keep CLI stdin and signal delivery intact.
exec claude "$@" > >(cat)
