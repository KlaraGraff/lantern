import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useTranslation } from "react-i18next";
import { Check, Copy, MessageSquareText, ShieldAlert, PenLine } from "lucide-react";
import { COPIED_FEEDBACK_MS } from "../../utils/clipboard";
import Toggle from "../ui/Toggle";
import type { SettingsProps } from "./types";
import Row, { SettingsGroup } from "./SettingsRow";
import Button from "../ui/Button";

interface IntegrationStatus {
  claude_code: boolean;
  codex: boolean;
  write_enabled: boolean;
  binary_path: string;
}

type ClientId = "claude_code" | "codex";

// eslint-disable-next-line @typescript-eslint/no-unused-vars
export default function McpSettings(_props: SettingsProps) {
  const { t } = useTranslation();
  const [status, setStatus] = useState<IntegrationStatus | null>(null);
  const [busy, setBusy] = useState<ClientId | null>(null);
  const [writeBusy, setWriteBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<"prompt" | "json" | null>(null);
  const [snippet, setSnippet] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const [next, snip] = await Promise.all([
        invoke<IntegrationStatus>("mcp_integration_status"),
        invoke<string>("mcp_config_snippet"),
      ]);
      setStatus(next);
      setSnippet(snip);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const onToggle = async (client: ClientId, next: boolean) => {
    setBusy(client);
    setError(null);
    try {
      await invoke("mcp_set_integration", { client, enabled: next });
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const onWriteToggle = async (next: boolean) => {
    setWriteBusy(true);
    setError(null);
    try {
      await invoke("mcp_set_write_access", { enabled: next });
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setWriteBusy(false);
    }
  };

  const onCopy = (which: "prompt" | "json") => {
    if (!snippet) return;
    // The prompt route hands the AI the same facts a human would have to find
    // by hand — where the binary is, and the JSON shape its own client expects.
    const text = which === "json"
      ? snippet
      : t("settings.mcp.setupPrompt", {
          path: status?.binary_path ?? "",
          json: snippet,
        });
    navigator.clipboard.writeText(text).then(() => {
      setCopied(which);
      setTimeout(() => setCopied(null), COPIED_FEEDBACK_MS);
    }).catch((err) => {
      setError(err instanceof Error ? err.message : String(err));
    });
  };

  return (
    <div>
      {/* The two CLIs Lantern can register itself with */}
      <SettingsGroup footnote={t("settings.mcp.autoRegisterHint")}>
        <Row
          title={t("settings.mcp.claudeCode")}
          hint={t("settings.mcp.claudeCodeSub")}
          control={(
            <Toggle
              label={t("settings.mcp.claudeCode")}
              checked={status?.claude_code ?? false}
              onChange={(next) => onToggle("claude_code", next)}
              disabled={status == null || busy === "claude_code"}
            />
          )}
        />
        <Row
          title={t("settings.mcp.codex")}
          hint={t("settings.mcp.codexSub")}
          control={(
            <Toggle
              label={t("settings.mcp.codex")}
              checked={status?.codex ?? false}
              onChange={(next) => onToggle("codex", next)}
              disabled={status == null || busy === "codex"}
            />
          )}
        />
      </SettingsGroup>

      {/* Write access */}
      <SettingsGroup>
        <Row
          title={(
            <span className="inline-flex items-center gap-1.5">
              <PenLine size={14} className="shrink-0 text-amber-500" />
              {t("settings.mcp.writeAccess")}
            </span>
          )}
          hint={t("settings.mcp.writeAccessSub")}
          control={(
            <Toggle
              label={t("settings.mcp.writeAccess")}
              checked={status?.write_enabled ?? false}
              onChange={onWriteToggle}
              disabled={status == null || writeBusy}
            />
          )}
        />
      </SettingsGroup>

      {/* Other AI clients: two routes, both one block */}
      <SettingsGroup label={t("settings.mcp.otherClients")} footnote={t("settings.mcp.otherClientsSub")}>
        {/* Route 1 — hand the whole setup to the AI itself */}
        <Row
          title={t("settings.mcp.promptTitle")}
          hint={t("settings.mcp.promptHint")}
          control={(
            <Button variant="primary" size="sm" onClick={() => onCopy("prompt")} disabled={!snippet}>
              {copied === "prompt" ? <Check size={12} className="motion-check-pop" /> : <MessageSquareText size={12} />}
              {copied === "prompt" ? t("settings.mcp.copied") : t("settings.mcp.copyPrompt")}
            </Button>
          )}
        />
        {/* Route 2 — the raw config, for clients that cannot edit their own files */}
        <Row
          title={t("settings.mcp.manualTitle")}
          hint={t("settings.mcp.manualHint")}
          control={(
            <Button variant="secondary" size="sm" onClick={() => onCopy("json")} disabled={!snippet}>
              {copied === "json" ? <Check size={12} className="motion-check-pop" /> : <Copy size={12} />}
              {copied === "json" ? t("settings.mcp.copied") : t("settings.mcp.copyJson")}
            </Button>
          )}
        >
          {snippet && (
            <pre className="settings-row-extra mb-2.5 overflow-x-auto rounded-md bg-bg-input px-3 py-2.5 font-mono text-caption leading-[1.6] text-text-secondary">
              {snippet}
            </pre>
          )}
        </Row>
      </SettingsGroup>

      {/* Localhost-trust caveat */}
      <div className="flex items-start gap-2.5 bg-accent-bg/40 rounded-lg px-3 py-2.5 mt-4">
        <ShieldAlert size={14} className="text-accent-text shrink-0 mt-0.5" />
        <p className="text-caption text-text-secondary leading-[1.5]">
          {t("settings.mcp.caveat")}
        </p>
      </div>

      {/* Error */}
      {error && (
        <div className="flex items-start gap-2 bg-danger-bg border border-danger-border rounded-lg px-3.5 py-2.5 mt-3">
          <p className="text-caption text-danger-text min-w-0">
            {error}
          </p>
          <button
            type="button"
            className="text-caption font-medium text-danger-text underline cursor-pointer shrink-0"
            onClick={() => {
              setError(null);
              refresh();
            }}
          >
            {t("settings.ai.retry")}
          </button>
        </div>
      )}
    </div>
  );
}
