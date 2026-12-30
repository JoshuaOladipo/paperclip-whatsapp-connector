import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/api/client";
import type { ChatEndpoint, ChatEndpointSetupAction } from "@/api/chatEndpoints";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

type Pairing = { state: "starting" | "pairing" | "connected" | "reconnecting" | "disconnected" | "attention"; qrDataUrl?: string; qrExpiresAt?: number; account?: string; error?: string };
export function WhatsAppPairing({ endpointId }: { endpointId: string }) {
  const pairing = useQuery({
    queryKey: ["whatsapp-pairing", endpointId],
    queryFn: ({ signal }) => api.get<Pairing>(`/chat-endpoints/${endpointId}/whatsapp/pairing`, { signal, cache: "no-store" }),
    gcTime: 0, retry: false,
    refetchInterval: query => query.state.data?.state === "connected" ? 15_000 : query.state.data?.state === "attention" ? false : 2_000,
    refetchIntervalInBackground: false,
  });
  const status = pairing.data;
  const showQr = status?.qrDataUrl?.startsWith("data:image/png;base64,") && (status.qrExpiresAt ?? 0) > Date.now();
  return <section className="space-y-3 rounded-lg border p-4" aria-label="WhatsApp pairing">
    <h2 className="text-lg font-semibold">WhatsApp connection</h2>
    <p role="status" className="text-sm">{pairing.isPending ? "Starting WhatsApp…" : status?.state === "connected" ? "Connected" : status?.state === "pairing" ? "Scan the QR code to pair" : status?.state === "reconnecting" ? "Reconnecting…" : status?.state === "attention" ? "Reconnect required" : "Waiting for WhatsApp"}</p>
    {showQr && <img src={status!.qrDataUrl} alt="WhatsApp linked-device pairing QR code" className="size-64" />}
    {status?.state === "pairing" && <p className="text-sm text-muted-foreground">On your phone, open WhatsApp → Linked devices → Link a device. Keep this QR code private. It refreshes automatically.</p>}
    {status?.state === "connected" && <p className="text-sm text-muted-foreground">Send a fresh direct text from an allowed number to test the connection.</p>}
    {(pairing.isError || status?.error) && <p role="alert" className="text-sm text-destructive">{status?.error ?? "Connection status is unavailable. Check your connection permissions and use Reconnect if needed."}</p>}
    <Button variant="outline" disabled={pairing.isFetching} onClick={() => void pairing.refetch()}>Refresh status</Button>
  </section>;
}
export function WhatsAppConnectStep({ endpoint, pending, repairing, onAction }: {
  endpoint: ChatEndpoint; pending: boolean; repairing: boolean;
  onAction(action: ChatEndpointSetupAction, values?: Record<string, string>): void;
}) {
  const [allowFrom, setAllowFrom] = useState("");
  return <div className="space-y-5">
    <h1 className="text-xl font-bold">Connect WhatsApp</h1>
    <p className="text-sm text-muted-foreground">Pair a WhatsApp account as a linked device. Only direct text messages from the numbers below can reach {endpoint.assignedAgentName}. Group chats and media are not supported.</p>
    <label className="grid gap-2 text-sm font-medium">Allowed sender numbers
      <Input value={allowFrom} onChange={event => setAllowFrom(event.target.value)} disabled={pending} autoComplete="off" placeholder="+15551234567, +447700900123" />
    </label>
    <p className="text-sm text-muted-foreground">Use full international phone numbers, separated by commas.{repairing ? " Leave blank to retain the current list; entering numbers replaces it." : " At least one sender is required."}</p>
    <p className="text-sm text-muted-foreground">This uses the unofficial Baileys linked-device protocol. Pair an account you control and follow WhatsApp’s terms. Pairing data stays encrypted on the server.</p>
    <div className="flex items-center justify-end gap-2">
      <Button disabled={pending || (!repairing && !allowFrom.trim())} onClick={() => onAction(repairing ? "reconnect" : "configure", allowFrom.trim() ? { allowFrom: allowFrom.trim() } : undefined)}>{pending ? "Connecting…" : repairing ? "Reconnect WhatsApp" : "Start pairing"}</Button>
    </div>
  </div>;
}
