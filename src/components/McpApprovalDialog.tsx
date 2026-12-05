import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { Loader2 } from "./icons.ts";
import { useTranslation } from "react-i18next";
import { Presence } from "./presence";
import Button from "./ui/Button";
import Dialog from "./ui/Dialog";

type CostDisclosure =
  | { kind: "estimated"; amount: string }
  | { kind: "upper_bound"; amount: string }
  | { kind: "provider_may_charge" };

type ApprovalConfirmation =
  | { risk: "irreversible_data"; effect: string; scope: string }
  | {
    risk: "paid_api";
    effect: string;
    scope: string;
    service: string;
    model: string;
    maximum_requests: number;
    cost: CostDisclosure;
  };

interface ApprovalRequest {
  id: string;
  confirmation: ApprovalConfirmation;
}

function costDescription(cost: CostDisclosure, t: (key: string, values?: Record<string, string | number>) => string) {
  switch (cost.kind) {
    case "estimated":
      return t("mcpApproval.cost.estimated", { amount: cost.amount });
    case "upper_bound":
      return t("mcpApproval.cost.upperBound", { amount: cost.amount });
    case "provider_may_charge":
      return t("mcpApproval.cost.providerMayCharge");
  }
}

/**
 * Resolves high-risk requests from MCP clients that do not offer native MCP
 * elicitation. Native confirmations are stored on a separate channel and
 * never reach this component.
 */
export default function McpApprovalDialog() {
  const { t } = useTranslation();
  const [requests, setRequests] = useState<ApprovalRequest[]>([]);
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);
  const [error, setError] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const pending = await invoke<ApprovalRequest[]>("mcp_list_pending_approvals");
      setRequests(pending);
      setError(false);
    } catch {
      // Do not expose backend error text in a confirmation dialog. It can
      // contain implementation details and gives the user no useful remedy.
      setError(true);
    }
  }, []);

  useEffect(() => {
    let disposed = false;
    let unlisten: UnlistenFn | undefined;

    const start = async () => {
      try {
        unlisten = await listen("mcp:approvals-changed", () => {
          void refresh();
        });
      } catch {
        if (!disposed) setError(true);
        return;
      }
      if (disposed) {
        unlisten();
        return;
      }
      void refresh();
    };

    void start();
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [refresh]);

  const request = requests[0];
  const resolve = useCallback(async (decision: "approve" | "reject") => {
    if (!request) return;
    setBusy(decision);
    setError(false);
    try {
      await invoke(
        decision === "approve" ? "mcp_approve_action" : "mcp_reject_action",
        { id: request.id },
      );
      await refresh();
    } catch {
      setError(true);
      await refresh();
    } finally {
      setBusy(null);
    }
  }, [refresh, request]);

  if (!request) return <Presence open={false}>{null}</Presence>;

  const isPaid = request.confirmation.risk === "paid_api";
  const confirmation = request.confirmation;

  return (
    <Presence open>
      <Dialog
        size="md"
        layer="system"
        title={t(isPaid ? "mcpApproval.paidTitle" : "mcpApproval.irreversibleTitle")}
        description={confirmation.effect}
        // Escape is 拒绝, as it always was; a stray click on the backdrop
        // must not answer for the reader, so it does nothing here.
        onClose={() => {
          if (!busy) void resolve("reject");
        }}
        dirty
        footer={(
          <>
            <Button variant="secondary" size="sm" disabled={busy !== null} onClick={() => void resolve("reject")}>
              {busy === "reject" && <Loader2 size={14} className="animate-spin" />}
              {t("mcpApproval.reject")}
            </Button>
            <Button variant={isPaid ? "primary" : "danger"} size="sm" disabled={busy !== null} onClick={() => void resolve("approve")}>
              {busy === "approve" && <Loader2 size={14} className="animate-spin" />}
              {t("mcpApproval.approve")}
            </Button>
          </>
        )}
      >
            <dl className="grid gap-2 rounded-md border border-border bg-bg-muted/40 p-3 text-caption leading-5">
              <div>
                <dt className="font-medium text-text-muted">{t("mcpApproval.scope")}</dt>
                <dd className="break-words text-text-primary">{confirmation.scope}</dd>
              </div>
              {confirmation.risk === "paid_api" && (
                <>
                  <div>
                    <dt className="font-medium text-text-muted">{t("mcpApproval.service")}</dt>
                    <dd className="break-words text-text-primary">{confirmation.service}</dd>
                  </div>
                  <div>
                    <dt className="font-medium text-text-muted">{t("mcpApproval.model")}</dt>
                    <dd className="break-words text-text-primary">{confirmation.model}</dd>
                  </div>
                  <div>
                    <dt className="font-medium text-text-muted">{t("mcpApproval.maximumRequests")}</dt>
                    <dd className="text-text-primary">{confirmation.maximum_requests}</dd>
                  </div>
                  <div>
                    <dt className="font-medium text-text-muted">{t("mcpApproval.cost.label")}</dt>
                    <dd className="text-text-primary">{costDescription(confirmation.cost, t)}</dd>
                  </div>
                </>
          )}
            </dl>

            {requests.length > 1 && (
              <p className="mt-3 text-caption text-text-muted">
                {t("mcpApproval.remaining", { count: requests.length - 1 })}
              </p>
        )}
            {error && <p role="alert" className="mt-3 text-caption text-danger-text">{t("mcpApproval.error")}</p>}

      </Dialog>
    </Presence>
  );
}
