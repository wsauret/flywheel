/** @jsxImportSource @opentui/solid */
import { currentOf, shownOf } from "../../../protocol/client/reading.js"
import type { TuiControllerHost } from "../../tui-module.js"
import type { ModalContext } from "../../components/modal-stack.js"
import { UsageModal } from "./modal.js"
import { useUsageModal, type UsageModalView } from "./use-usage-modal.js"

type Host = Pick<TuiControllerHost, "modal" | "foregroundId" | "auth"> & { readonly client: Pick<TuiControllerHost["client"], "query" | "dispatch"> }

export function createUsageSurface(host: Host, initialView: UsageModalView = "accounts") {
  const currentAuth = () => currentOf(host.auth())?.value
  const usageModal = useUsageModal({
    initialView,
    modal: host.modal,
    appService: host.client,
    foregroundId: host.foregroundId,
    effectiveProfileId: () => currentAuth()?.profile.id,
    auth: currentAuth,
    renderModal: (back) => (
      <UsageModal
        onBack={back}
        view={usageModal.usageView()}
        auth={shownOf(host.auth())}
        accounts={usageModal.usageAccounts()}
        selectedModel={usageModal.selectedModel()}
        onSpendSelect={usageModal.selectSpendRow}
        spend={usageModal.usageSpend()}
        history={usageModal.usageHistory()}
        loading={usageModal.usageLoading()}
        failure={usageModal.usageFailure()}
        selectedSourceId={usageModal.selectedSourceId()}
        spendRange={usageModal.usageSpendRange()}
        historyRange={usageModal.usageHistoryRange()}
        showDetailMetrics={usageModal.usageShowDetailMetrics()}
        resetAttempt={usageModal.resetAttempt()}
        currentScroll={usageModal.currentScroll}
        spendScroll={usageModal.spendScroll}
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
  return (_argument?: string, push?: ModalContext["push"]) => usageModal.openUsageModal(push)
}
