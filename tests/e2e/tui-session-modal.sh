#!/usr/bin/env bash
# Session list: open, navigate, switch and delete.
source "$(dirname "$0")/lib/e2e-framework.sh"
init_e2e "session-modal" "$@"
start_app

# Setup: create some history
send_text "say exactly: chat A for modal tests"
wait_and_capture "$WAIT_RESPONSE" "setup-chatA.log"
send_keys C-n
sleep "$WAIT_MEDIUM"
send_text "say exactly: chat B for modal tests"
wait_and_capture "$WAIT_RESPONSE" "setup-chatB.log"

# ── T-04: Session List Open/Close ──
echo "T-04: Session List Navigation"
send_keys C-s
wait_and_capture 1 "T-04a-modal-open.log"
assert_contains "T-04a-modal-open.log" "esc close" "T-04a-open" || true

send_keys Escape
wait_and_capture 1 "T-04c-modal-close.log"
assert_not_contains "T-04c-modal-close.log" "esc close" "T-04c-closed" || true

# ── T-06: Switch to Background Session ──
echo "T-06: Switch to Background Session"
send_keys C-n
sleep "$WAIT_MEDIUM"
send_keys C-s
sleep 1
capture "T-06a-modal.log"
# Date-grouped session modal should show the current-day group and prior chats.
assert_contains "T-06a-modal.log" "chat" "T-06a-chat-row" || true
assert_contains "T-06a-modal.log" "Today" "T-06a-prior-chat-visible" || true

# Switch to a background session (navigate down to an older chat)
send_keys Down; sleep 0.3
send_keys Down; sleep 0.3
send_keys Enter
wait_and_capture "$WAIT_SHORT" "T-06b-switched.log"
# Switched session should show the old chat content
assert_contains "T-06b-switched.log" "Send a message" "T-06b-prompt" || true
assert_contains "T-06b-switched.log" "modal tests" "T-06b-old-content" || true

# ── T-07: Delete Session ──
echo "T-07: Delete Session"
send_keys C-s
sleep 1
send_keys Up; sleep 0.3
send_keys Up; sleep 0.3
capture "T-07a-before-delete.log"

send_keys C-d; sleep 0.5
capture "T-07b-confirm-prompt.log"
assert_contains "T-07b-confirm-prompt.log" "esc close" "T-07b-still-open" || true

send_keys C-d; sleep 1
capture "T-07c-after-delete.log" 0
assert_contains "T-07c-after-delete.log" "Session deleted:" "T-07c-deleted" || true
send_keys Escape; sleep 1

# ── T-34: Open the session list via command palette ──
echo "T-34: Session list via command palette"
send_text "/help"
wait_and_capture "$WAIT_SHORT" "T-34a-palette-open.log"
assert_contains "T-34a-palette-open.log" "Commands" "T-34a-palette" || true
send_keys Down; sleep 0.2
send_keys Down; sleep 0.2
send_keys Enter
wait_and_capture 1 "T-34b-sessions-via-palette.log"
assert_contains "T-34b-sessions-via-palette.log" "ctrl+d delete" "T-34b-sessions-opened" || true
assert_not_contains "T-34b-sessions-via-palette.log" "Commands" "T-34b-palette-closed" || true
send_keys Escape; sleep 1

stop_app
finish_e2e
