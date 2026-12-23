import React, { useId, useState } from "react";
import { useWebhooks } from "../hooks/use-webhooks.js";
import { useMessages } from "../hooks/use-messages.js";
import { useStratum } from "../provider.js";
import { ConfirmAction } from "./ConfirmAction.js";
import { TableSkeleton } from "./TableSkeleton.js";

// The secret lengths that the control plane accepts.
const SECRET_MIN = 16;
const SECRET_MAX = 255;

function generateSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export interface WebhookEditorProps {
  className?: string;
}

export function WebhookEditor({ className }: WebhookEditorProps) {
  const { webhooks, loading, error, createWebhook, deleteWebhook, testWebhook } = useWebhooks();
  const { toast } = useStratum();
  const { t } = useMessages();
  const [newUrl, setNewUrl] = useState("");
  const [newEvents, setNewEvents] = useState("tenant.created,tenant.updated,config.updated");
  const [newSecret, setNewSecret] = useState("");
  const [secretGenerated, setSecretGenerated] = useState(false);
  const secretHintId = useId();
  const [testResults, setTestResults] = useState<Record<string, { success: boolean; message: string }>>({});

  if (loading) {
    return (
      <div className={`stratum-webhook-editor ${className || ""}`}>
        <TableSkeleton rows={3} columns={4} />
      </div>
    );
  }

  if (error) {
    return <div className={className}>Failed to load webhooks: {error.message}</div>;
  }

  const handleCreate = async () => {
    if (!newUrl.trim() || newSecret.length < SECRET_MIN) return;
    try {
      const events = newEvents.split(",").map((e) => e.trim()).filter(Boolean);
      await createWebhook(newUrl.trim(), events, newSecret);
      toast.success("Webhook created");
      setNewUrl("");
      setNewSecret("");
      setSecretGenerated(false);
    } catch (err) {
      toast.error(t("webhookEditor.createFailed"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleDelete = async (id: string) => {
    try {
      await deleteWebhook(id);
      toast.success("Webhook deleted");
    } catch (err) {
      toast.error(t("webhookEditor.deleteFailed"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleTest = async (id: string) => {
    try {
      const result = await testWebhook(id);
      setTestResults((prev) => ({
        ...prev,
        [id]: {
          success: result.success,
          message: result.success ? `OK (${result.response_code})` : (result.error || "Failed"),
        },
      }));
    } catch (err) {
      setTestResults((prev) => ({
        ...prev,
        [id]: { success: false, message: err instanceof Error ? err.message : "Failed" },
      }));
    }
  };

  return (
    <div className={`stratum-webhook-editor ${className || ""}`}>
      <div className="stratum-table-scroll">
        <table className="stratum-webhook-editor__table">
          <thead>
            <tr>
              <th>URL</th>
              <th>Events</th>
              <th>Status</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {webhooks.map((wh) => (
              <tr key={wh.id}>
                <td><code>{wh.url}</code></td>
                <td>{wh.events.join(", ")}</td>
                <td>
                  <span className={`stratum-badge stratum-badge--${wh.active ? "own" : "locked"}`}>
                    {wh.active ? "Active" : "Inactive"}
                  </span>
                  {testResults[wh.id] && (
                    <span className={`stratum-badge stratum-badge--${testResults[wh.id].success ? "own" : "locked"}`}>
                      {testResults[wh.id].message}
                    </span>
                  )}
                </td>
                <td>
                  <button type="button" onClick={() => handleTest(wh.id)}>Test</button>
                  <ConfirmAction
                    label={t("webhookEditor.deleteButton")}
                    prompt={t("webhookEditor.deletePrompt")}
                    confirmLabel={t("webhookEditor.confirmDeleteButton")}
                    cancelLabel={t("webhookEditor.keepButton")}
                    onConfirm={() => handleDelete(wh.id)}
                  />
                </td>
              </tr>
            ))}
            {webhooks.length === 0 && (
              <tr>
                <td colSpan={4} style={{ textAlign: "center", padding: "16px" }}>
                  No webhooks configured. Add one below.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <div className="stratum-webhook-editor__add">
        <input
          type="url"
          value={newUrl}
          onChange={(e: React.ChangeEvent<HTMLInputElement>) => setNewUrl(e.target.value)}
          placeholder="https://example.com/webhook"
          aria-label="Webhook URL"
        />
        <input
          type="text"
          value={newEvents}
          onChange={(e: React.ChangeEvent<HTMLInputElement>) => setNewEvents(e.target.value)}
          placeholder="Events (comma-separated)"
          aria-label="Webhook events"
        />
        <input
          type="text"
          value={newSecret}
          onChange={(e: React.ChangeEvent<HTMLInputElement>) => {
            setNewSecret(e.target.value);
            setSecretGenerated(false);
          }}
          maxLength={SECRET_MAX}
          autoComplete="off"
          placeholder={t("webhookEditor.secretPlaceholder")}
          aria-label={t("webhookEditor.secretLabel")}
          aria-describedby={secretGenerated ? secretHintId : undefined}
        />
        <button
          type="button"
          onClick={() => {
            setNewSecret(generateSecret());
            setSecretGenerated(true);
          }}
        >
          {t("webhookEditor.generateSecretButton")}
        </button>
        <button type="button" onClick={handleCreate} disabled={!newUrl.trim() || newSecret.length < SECRET_MIN}>
          Add Webhook
        </button>
        {secretGenerated && (
          <p id={secretHintId} className="stratum-webhook-editor__secret-hint" role="status">
            {t("webhookEditor.secretHint")}
          </p>
        )}
      </div>
    </div>
  );
}
