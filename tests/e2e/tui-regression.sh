#!/usr/bin/env bash
#
# Cross-session deletion and workflow controls in the isolated workflow project.
source "$(dirname "$0")/lib/e2e-framework.sh"
init_e2e "tui-regression" "$@"
install_e2e_workflow

start_app

# T-12: Delete a background chat without replacing the foreground chat
echo "T-12: Delete a background chat"

# First, create an inactive session
send_text "say exactly: marker for T12"
wait_and_capture "$WAIT_RESPONSE" "T-12-setup.log"
send_keys C-n
sleep "$WAIT_MEDIUM"

# Send a message to identify the current chat
send_text "Reply only with the words active, chat, T12 separated by spaces."
wait_and_capture "$WAIT_RESPONSE" "T-12a-active.log"

# Open modal and delete a non-foreground session
send_keys C-s
sleep 1
send_keys Down; sleep 0.3  # select second session
send_keys C-d; sleep 0.3
send_keys C-d
capture "T-12b-after-delete.log"
assert_contains "T-12b-after-delete.log" "Session deleted:" "T-12b-deleted" || true
send_keys Escape; sleep 1

# Foreground chat should still work after deletion
send_text "Reply only with the words still, alive, T12 separated by spaces."
wait_and_capture "$WAIT_RESPONSE" "T-12c-still-works.log"
assert_contains "T-12c-still-works.log" "active chat T12" "T-12c-same-chat" || true
assert_contains "T-12c-still-works.log" "still alive T12" "T-12c-alive" || true

echo "T-W07: Interrupt and resume the chat waiting on a workflow"
send_keys C-n
sleep "$WAIT_MEDIUM"
check_interrupted_workflow T-W07 resume

# T-BUG1: Stale Sessions After Restart (regression for BUG-1 fix)
echo "T-BUG1: Stale Session Recovery After Restart"

# The deletion and workflow scenarios already left two durable chats.
restart_app
capture "T-BUG1a-after-restart.log"

# Check chat history after a restart with a workflow in the project.
send_keys C-s
wait_and_capture 1 "T-BUG1b-modal.log"
send_keys Escape
sleep 1

assert_contains "T-BUG1b-modal.log" "esc close" "T-BUG1b-history-open" || true
assert_contains "T-BUG1b-modal.log" "Today" "T-BUG1b-has-recovered-sessions" || true

stop_app
finish_e2e
