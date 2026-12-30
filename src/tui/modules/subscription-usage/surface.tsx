/** @jsxImportSource @opentui/solid */
import { createMemo } from "solid-js"
import type { RuntimeAuthView } from "../../../protocol/auth/auth-status-protocol-types.js"
import { usageAuthOf } from "../../../protocol/modules/subscription-usage.js"
import { shownOf } from "../../../protocol/runtime/reading.js"
import type { TuiControllerHost } from "../../tui-module.js"
import type { ModalContext } from "../../components/modal-stack.js"
import { UsageModal } from "./modal.js"
import { useUsageModal, type UsageModalView } from "./use-usage-modal.js"

type Host = Pick<TuiControllerHost, "modal" | "foregroundId" | "auth" | "client" | "onLane" | "showToast">

export function createUsageSurface(host: Host, initialView: UsageModalView = "accounts") {
  const usageModal = useUsageModal({
    initialView,
    modal: host.modal,
    client: { query: host.client.query, dispatch: host.client.dispatch, onLane: host.onLane },
    foregroundId: host.foregroundId,
    auth: host.auth,
    showToast: host.showToast,
    renderModal: (back) => (
      <UsageModal
        onBack={back}
        view={usageModal.usageView()}
        shownView={usageModal.usageShownView()}
        body={usageModal.usageBody()}
        selected={usageModal.selectedIn}
        auth={auth()}
        accounts={usageModal.usageAccounts()}
        onSpendSelect={usageModal.selectSpendRow}
        spend={usageModal.usageSpend()}
        history={usageModal.usageHistory()}
        loading={usageModal.usageLoading()}
        waits={usageModal.usageWaits()}
        failure={usageModal.usageFailure()}
        spendRange={usageModal.usageSpendRange()}
        historyRange={usageModal.usageHistoryRange()}
        showDetailMetrics={usageModal.usageShowDetailMetrics()}
        resetAttempt={usageModal.resetAttempt()}
        scrolls={usageModal.scrolls}
        onClose={usageModal.closeUsageModal}
        onRefresh={usageModal.refreshUsage}
        onViewChange={usageModal.setUsageView}
        onSourceChange={usageModal.setSelectedSourceId}
        onSpendRangeChange={usageModal.setSpendRange}
        onHistoryRangeChange={usageModal.setHistoryRange}
        onBeginReset={usageModal.beginApplyReset}
        onConfirmReset={usageModal.confirmApplyReset}
        onCancelReset={usageModal.cancelApplyReset}
      />
    ),
  })
  const auth = createMemo<RuntimeAuthView | undefined>((previous) => usageAuthOf(previous, shownOf(host.auth()), usageModal.usageAccounts()))
  return (_argument?: string, push?: ModalContext["push"]) => usageModal.openUsageModal(push)
}
