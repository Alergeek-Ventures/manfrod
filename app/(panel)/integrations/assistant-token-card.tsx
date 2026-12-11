"use client";

import { useState, useTransition } from "react";
import { BotIcon, CopyIcon } from "lucide-react";
import { toast } from "sonner";
import { ConfirmAction } from "@/components/confirm-action";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Card, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { createAssistantToken, revokeAssistantToken } from "./actions.ts";

export interface AssistantTokenView {
  id: string;
  name: string;
  prefix: string;
  createdAt: string;
  lastUsedAt: string | null;
}

const formatDate = (iso: string) => iso.slice(0, 10);

function CreateTokenDialog() {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [token, setToken] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const close = (next: boolean) => {
    setOpen(next);
    if (!next) {
      setName("");
      setToken(null);
    }
  };

  const copy = async () => {
    await navigator.clipboard.writeText(token ?? "");
    toast.success("Token copied");
  };

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogTrigger render={<Button size="sm" />}>Create token</DialogTrigger>
      <DialogContent>
        {token ? (
          <div className="flex flex-col gap-4">
            <DialogHeader>
              <DialogTitle>Your token</DialogTitle>
              <DialogDescription>Copy it now. It will not be shown again.</DialogDescription>
            </DialogHeader>
            <div className="flex items-center gap-2">
              <Input readOnly value={token} className="font-mono" onFocus={(event) => event.target.select()} />
              <Button type="button" variant="outline" size="icon" aria-label="Copy token" onClick={copy}>
                <CopyIcon />
              </Button>
            </div>
            <DialogFooter>
              <Button type="button" onClick={() => close(false)}>
                Done
              </Button>
            </DialogFooter>
          </div>
        ) : (
          <form
            className="flex flex-col gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              startTransition(async () => {
                const result = await createAssistantToken(name);
                if (result.ok && result.token) setToken(result.token);
                else toast.error(result.message);
              });
            }}
          >
            <DialogHeader>
              <DialogTitle>Create token</DialogTitle>
              <DialogDescription>Name it after the assistant that will use it.</DialogDescription>
            </DialogHeader>
            <Field>
              <FieldLabel htmlFor="assistant-token-name">Name</FieldLabel>
              <Input
                id="assistant-token-name"
                placeholder="e.g. My assistant"
                maxLength={60}
                value={name}
                onChange={(event) => setName(event.target.value)}
                required
              />
            </Field>
            <DialogFooter>
              <Button type="submit" disabled={pending || name.trim() === ""}>
                {pending && <Spinner data-icon="inline-start" />}
                Create
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function AssistantTokenCard({ tokens, mcpUrl }: { tokens: AssistantTokenView[]; mcpUrl: string }) {
  const [, startTransition] = useTransition();

  const revoke = (id: string) =>
    startTransition(async () => {
      const result = await revokeAssistantToken(id);
      if (result.ok) toast.success(result.message);
      else toast.error(result.message);
    });

  return (
    <Card>
      <CardHeader className="flex items-center gap-3">
        <Avatar className="size-10">
          <AvatarFallback>
            <BotIcon className="size-5" />
          </AvatarFallback>
        </Avatar>
        <div className="flex min-w-0 flex-col gap-1">
          <CardTitle>Personal AI assistant (MCP)</CardTitle>
          <CardDescription>Let your own AI assistant talk to Manfrod as you</CardDescription>
        </div>
      </CardHeader>
      <CardFooter className="mt-auto flex-col items-stretch gap-4">
        <p className="text-sm text-muted-foreground">
          Create a token here, then add a remote MCP server (streamable HTTP) in your assistant with the URL below and the header{" "}
          <code>Authorization: Bearer &lt;token&gt;</code>. The assistant can then call <code>ask_manfrod</code>, which acts exactly as you
          would in a DM with Manfrod and with your permissions only. Revoke a token any time.
        </p>
        <code className="break-all rounded-md bg-muted px-2 py-1 text-xs">{mcpUrl}</code>
        {tokens.length > 0 && (
          <ul className="flex flex-col gap-2 text-sm">
            {tokens.map((token) => (
              <li key={token.id} className="flex items-center justify-between gap-2">
                <span className="min-w-0 truncate">
                  {token.name}
                  <span className="text-muted-foreground">
                    {" "}
                    · {token.prefix}… · created {formatDate(token.createdAt)} ·{" "}
                    {token.lastUsedAt ? `used ${formatDate(token.lastUsedAt)}` : "never used"}
                  </span>
                </span>
                <ConfirmAction
                  label="Revoke"
                  title={`Revoke ${token.name}?`}
                  description="Your assistant will lose access to Manfrod right away."
                  confirmLabel="Revoke"
                  onConfirm={() => revoke(token.id)}
                />
              </li>
            ))}
          </ul>
        )}
        <div>
          <CreateTokenDialog />
        </div>
      </CardFooter>
    </Card>
  );
}
