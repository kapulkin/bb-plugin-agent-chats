// The chat's permission mode in the chat header's context menu: the client's
// modes as radio items, the chat's current one selected.
import { useCallback, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import type { ChatClient, ChatPermissions } from "../shared/contract";
import type { rpcContract } from "../server";
import { errorMessage } from "../shared/text";
import { ContextMenuLabel, ContextMenuRadioGroup, ContextMenuRadioItem } from "@/components/ui/context-menu";

/** The chat's permissions, loaded when `load` is called (the menu opens), and a setter. */
export function usePermissions(client: ChatClient, id: string, onChanged: (message: string) => void, onError: (message: string) => void) {
  const rpc = useRpc<typeof rpcContract>();
  const [permissions, setPermissions] = useState<ChatPermissions | null>(null);
  const load = useCallback(() => {
    rpc.call("chat_permissions", { client, id }).then(setPermissions, (cause: unknown) => onError(errorMessage(cause)));
  }, [rpc, client, id, onError]);
  const set = useCallback(
    (mode: string) => {
      rpc.call("chat_set_permissions", { client, id, mode }).then(
        (next) => {
          setPermissions(next);
          const label = next.modes.find((candidate) => candidate.id === mode)?.label ?? mode;
          onChanged(next.note === null ? `Permissions: ${label}` : `Permissions: ${label} · ${next.note}`);
        },
        (cause: unknown) => onError(errorMessage(cause)),
      );
    },
    [rpc, client, id, onChanged, onError],
  );
  return { permissions, load, set };
}

/** The permission modes as menu radio items, each with its description. */
export function PermissionItems({ permissions, onPick }: { permissions: ChatPermissions | null; onPick: (mode: string) => void }) {
  return (
    <>
      <ContextMenuLabel className="text-xs font-normal text-muted-foreground">Permissions</ContextMenuLabel>
      {permissions === null ? (
        <p className="px-2 pb-1 text-xs text-muted-foreground">Loading…</p>
      ) : (
        <ContextMenuRadioGroup value={permissions.mode ?? ""} onValueChange={onPick} aria-label="Permissions">
          {permissions.modes.map((mode) => (
            <ContextMenuRadioItem key={mode.id} value={mode.id} className="items-start" title={mode.description}>
              <span className="flex flex-col">
                <span>{mode.label}</span>
                <span className="text-[10px] leading-tight text-muted-foreground">{mode.description}</span>
              </span>
            </ContextMenuRadioItem>
          ))}
        </ContextMenuRadioGroup>
      )}
      {permissions !== null && permissions.mode === null ? (
        <p className="px-2 pb-1 text-[10px] text-muted-foreground">Now: as the client's settings say</p>
      ) : null}
    </>
  );
}
