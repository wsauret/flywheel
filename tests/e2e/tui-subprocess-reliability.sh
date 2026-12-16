#!/usr/bin/env bash
# Module: Subprocess Reliability — native verification,
# observer wiring (repetition guard, tool failure, no-action), post-turn hook
source "$(dirname "$0")/lib/e2e-framework.sh"
init_e2e "subprocess-reliability" "$@"
install_e2e_workflow
start_app

echo "SR-01: A follow-up after interrupt can collect the running workflow's result"
check_interrupted_workflow SR-01 follow-up

send_keys C-n; sleep "$WAIT_MEDIUM"

# ── SR-02: Chat with observers — no false positives ──
echo "SR-02: Chat with Observers Active"
send_text "Reply only with sr02, chat and ok joined by hyphens."
wait_and_capture "$WAIT_RESPONSE" "SR-02a-chat.log"
assert_contains "SR-02a-chat.log" "sr02-chat-ok" "SR-02a-chat-message" || true

# No observer noise in chat mode (observers are workflow-only)
assert_not_contains "SR-02a-chat.log" "Doom loop" "SR-02b-no-doom-loop" || true
assert_not_contains "SR-02a-chat.log" "No tool calls were made" "SR-02c-no-observer-noise" || true

assert_not_contains_regex "SR-02a-chat.log" "running|⠖|⠲|⠴|⠦" "SR-02d-no-workflow-leaks" || true

stop_app
finish_e2e
