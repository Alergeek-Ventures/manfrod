"use client";

import { useState, useTransition } from "react";
import { CalendarIcon, PlusIcon, SlidersHorizontalIcon } from "lucide-react";
import { toast } from "sonner";
import { ConfirmAction } from "@/components/confirm-action";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Field, FieldContent, FieldDescription, FieldGroup, FieldLabel, FieldLegend, FieldSet } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { authClient } from "@/lib/auth-client";
import type { AccountStatus as GithubStatus } from "@/lib/github/connect.ts";
import type { CalendarStatus } from "@/lib/google.ts";
import type { ChannelAudience } from "@/lib/memory/access.ts";
import { AssistantTokenCard, type AssistantTokenView } from "./assistant-token-card.tsx";
import {
  addCustomProvider,
  disconnectProvider,
  githubDisconnect,
  kalafiorniaDisconnect,
  kalafiorniaSendPin,
  kalafiorniaVerifyPin,
  removeCustomProvider,
  saveProviderToken,
  updateCustomProviderSettings,
  type ActionResult,
} from "./actions.ts";

interface ProviderView {
  id: string;
  name: string;
  mock: boolean;
  logoUrl: string | null;
  custom: boolean;
  authHeader: string | null;
  availability: ChannelAudience[];
}

const AUDIENCES: { value: ChannelAudience; label: string; short: string; description: string }[] = [
  { value: "dm", label: "Direct messages", short: "DMs", description: "Your DMs with Manfrod." },
  {
    value: "internal",
    label: "Internal channels",
    short: "Internal",
    description: "The team's own channels, including internal project channels.",
  },
  {
    value: "external",
    label: "Client channels",
    short: "Client",
    description: "Channels shared with a client. The client sees whatever Manfrod posts there.",
  },
];

const DEFAULT_AVAILABILITY: ChannelAudience[] = ["dm", "internal"];

const availabilitySummary = (availability: ChannelAudience[]) =>
  AUDIENCES.filter((audience) => availability.includes(audience.value))
    .map((audience) => audience.short)
    .join(" · ");

type Run = (action: () => Promise<ActionResult>, onSuccess?: () => void) => void;

function ProviderLogo({ provider }: { provider: ProviderView }) {
  return (
    <Avatar className="size-10 rounded-lg">
      {provider.logoUrl && <AvatarImage src={provider.logoUrl} alt="" />}
      <AvatarFallback className="rounded-lg">{(provider.name || "?").charAt(0).toUpperCase()}</AvatarFallback>
    </Avatar>
  );
}

function StatusBadge({ status, mock }: { status: string | undefined; mock: boolean }) {
  if (mock) return <Badge variant="outline">Coming soon</Badge>;
  if (status === "connected") return <Badge>Connected</Badge>;
  if (status === "expired") return <Badge variant="destructive">Expired</Badge>;
  return <Badge variant="outline">Not connected</Badge>;
}

function AvailabilityField({
  idPrefix,
  value,
  onChange,
}: {
  idPrefix: string;
  value: ChannelAudience[];
  onChange: (value: ChannelAudience[]) => void;
}) {
  return (
    <FieldSet>
      <FieldLegend variant="label">Available in</FieldLegend>
      <FieldDescription>
        Manfrod uses this server only where you write to it. Everyone in the conversation sees replies built from its data.
      </FieldDescription>
      <FieldGroup data-slot="checkbox-group">
        {AUDIENCES.map((audience) => (
          <Field key={audience.value} orientation="horizontal">
            <Checkbox
              id={`${idPrefix}-${audience.value}`}
              checked={value.includes(audience.value)}
              onCheckedChange={(checked) =>
                onChange(checked ? [...value, audience.value] : value.filter((current) => current !== audience.value))
              }
            />
            <FieldContent>
              <FieldLabel htmlFor={`${idPrefix}-${audience.value}`}>{audience.label}</FieldLabel>
              <FieldDescription>{audience.description}</FieldDescription>
            </FieldContent>
          </Field>
        ))}
      </FieldGroup>
    </FieldSet>
  );
}

function ProviderSettingsDialog({ provider, run, pending }: { provider: ProviderView; run: Run; pending: boolean }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(provider.name);
  const [availability, setAvailability] = useState(provider.availability);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next) {
          setName(provider.name);
          setAvailability(provider.availability);
        }
        setOpen(next);
      }}
    >
      <DialogTrigger render={<Button size="icon-sm" variant="ghost" aria-label="Settings" title="Settings" />}>
        <SlidersHorizontalIcon />
      </DialogTrigger>
      <DialogContent>
        <form
          className="flex flex-col gap-6"
          onSubmit={(event) => {
            event.preventDefault();
            run(
              () => updateCustomProviderSettings(provider.id, name, availability),
              () => setOpen(false),
            );
          }}
        >
          <DialogHeader>
            <DialogTitle>{provider.name} settings</DialogTitle>
            <DialogDescription>Rename the server and choose where Manfrod can use it for you.</DialogDescription>
          </DialogHeader>
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor={`mcp-${provider.id}-name`}>Name</FieldLabel>
              <Input id={`mcp-${provider.id}-name`} value={name} onChange={(event) => setName(event.target.value)} required />
            </Field>
            <AvailabilityField idPrefix={`mcp-${provider.id}`} value={availability} onChange={setAvailability} />
          </FieldGroup>
          <DialogFooter>
            <Button type="submit" disabled={pending || name.trim() === "" || availability.length === 0}>
              {pending && <Spinner data-icon="inline-start" />}
              Save
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function TokenField({ header, value, onChange }: { header: string; value: string; onChange: (value: string) => void }) {
  return (
    <Field>
      <FieldLabel htmlFor="mcp-token">Token</FieldLabel>
      <Input
        id="mcp-token"
        type="password"
        autoComplete="off"
        placeholder={header.toLowerCase() === "authorization" ? "Bearer …" : "…"}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        required
      />
      <FieldDescription>
        Sent as the {header || "header"} header on every request to this server. For Authorization, a bare token is sent as Bearer
        &lt;token&gt;. Stored encrypted and never shown again.
      </FieldDescription>
    </Field>
  );
}

function TokenDialog({ provider, active, run, pending }: { provider: ProviderView; active: boolean; run: Run; pending: boolean }) {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState("");
  const header = provider.authHeader ?? "";
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setValue("");
        setOpen(next);
      }}
    >
      <DialogTrigger render={<Button size="sm" variant={active ? "outline" : "default"} />}>
        {active ? "Reconnect" : "Connect"}
      </DialogTrigger>
      <DialogContent>
        <form
          className="flex flex-col gap-6"
          onSubmit={(event) => {
            event.preventDefault();
            run(
              () => saveProviderToken(provider.id, value),
              () => setOpen(false),
            );
          }}
        >
          <DialogHeader>
            <DialogTitle>{provider.name} token</DialogTitle>
            <DialogDescription>Paste a new token for this server. Manfrod checks it before saving.</DialogDescription>
          </DialogHeader>
          <TokenField header={header} value={value} onChange={setValue} />
          <DialogFooter>
            <Button type="submit" disabled={pending || value.trim() === ""}>
              {pending && <Spinner data-icon="inline-start" />}
              Save
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function ProviderCard({
  provider,
  status,
  deletable,
  run,
  pending,
}: {
  provider: ProviderView;
  status: string | undefined;
  deletable: boolean;
  run: Run;
  pending: boolean;
}) {
  const active = status === "connected" || status === "expired";
  return (
    <Card>
      <CardHeader className="flex items-center gap-3">
        <ProviderLogo provider={provider} />
        <div className="flex min-w-0 flex-col gap-1">
          <CardTitle className="truncate">{provider.name}</CardTitle>
          <CardDescription className="truncate">
            {provider.custom ? availabilitySummary(provider.availability) || "Not available anywhere" : "MCP server"}
          </CardDescription>
        </div>
        <CardAction className="ml-auto shrink-0">
          <StatusBadge status={status} mock={provider.mock} />
        </CardAction>
      </CardHeader>
      {!provider.mock && (
        <CardFooter className="mt-auto gap-2">
          {provider.authHeader ? (
            <TokenDialog provider={provider} active={active} run={run} pending={pending} />
          ) : (
            <Button
              size="sm"
              variant={active ? "outline" : "default"}
              nativeButton={false}
              render={<a href={`/mcp/${provider.id}/connect`} />}
            >
              {active ? "Reconnect" : "Connect"}
            </Button>
          )}
          {active && (
            <ConfirmAction
              label="Disconnect"
              title={`Disconnect ${provider.name}?`}
              description="Manfrod will lose access to this account until you connect it again."
              confirmLabel="Disconnect"
              onConfirm={() => run(() => disconnectProvider(provider.id))}
            />
          )}
          {deletable && (
            <div className="ml-auto flex gap-1">
              <ProviderSettingsDialog provider={provider} run={run} pending={pending} />
              <ConfirmAction
                label="Remove"
                title={`Remove ${provider.name}?`}
                description="The server is removed for everyone who added it."
                confirmLabel="Remove"
                onConfirm={() => run(() => removeCustomProvider(provider.id))}
              />
            </div>
          )}
        </CardFooter>
      )}
    </Card>
  );
}

function AddProviderDialog({ run, pending }: { run: Run; pending: boolean }) {
  const [open, setOpen] = useState(false);
  const [url, setUrl] = useState("");
  const [name, setName] = useState("");
  const [scope, setScope] = useState("");
  const [auth, setAuth] = useState<"oauth" | "header">("oauth");
  const [header, setHeader] = useState("Authorization");
  const [token, setToken] = useState("");
  const [availability, setAvailability] = useState(DEFAULT_AVAILABILITY);
  const reset = () => {
    setUrl("");
    setName("");
    setScope("");
    setAuth("oauth");
    setHeader("Authorization");
    setToken("");
    setAvailability(DEFAULT_AVAILABILITY);
  };
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger render={<Button variant="outline" className="h-full min-h-24 border-dashed" />}>
        <PlusIcon data-icon="inline-start" />
        Add MCP server
      </DialogTrigger>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-3xl">
        <form
          className="flex flex-col gap-6"
          onSubmit={(event) => {
            event.preventDefault();
            run(
              () => addCustomProvider(url, name, scope, availability, auth === "header" ? { header, value: token } : null),
              () => {
                setOpen(false);
                reset();
              },
            );
          }}
        >
          <DialogHeader>
            <DialogTitle>Add custom MCP server</DialogTitle>
            <DialogDescription>
              Manfrod tries to detect the server&apos;s name and logo — if it can&apos;t, name it yourself.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-6 md:grid-cols-2">
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="mcp-url">MCP URL</FieldLabel>
                <Input
                  id="mcp-url"
                  placeholder="https://mcp.example.com/mcp"
                  value={url}
                  onChange={(event) => setUrl(event.target.value)}
                  required
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="mcp-name">Name</FieldLabel>
                <Input id="mcp-name" placeholder="e.g. Acme MCP" value={name} onChange={(event) => setName(event.target.value)} />
                <FieldDescription>Optional — auto-detected if left blank.</FieldDescription>
              </Field>
              <Field>
                <FieldLabel>Authentication</FieldLabel>
                <ToggleGroup
                  variant="outline"
                  size="sm"
                  value={[auth]}
                  onValueChange={(values) => setAuth((values[0] as "oauth" | "header" | undefined) ?? auth)}
                >
                  <ToggleGroupItem value="oauth">Sign in (OAuth)</ToggleGroupItem>
                  <ToggleGroupItem value="header">API token</ToggleGroupItem>
                </ToggleGroup>
              </Field>
              {auth === "oauth" ? (
                <Field>
                  <FieldLabel htmlFor="mcp-scope">OAuth scope</FieldLabel>
                  <Input
                    id="mcp-scope"
                    placeholder="e.g. mcp read write"
                    value={scope}
                    onChange={(event) => setScope(event.target.value)}
                  />
                  <FieldDescription>Optional — only if the server requires specific scopes.</FieldDescription>
                </Field>
              ) : (
                <>
                  <Field>
                    <FieldLabel htmlFor="mcp-header">Header</FieldLabel>
                    <Input id="mcp-header" value={header} onChange={(event) => setHeader(event.target.value)} required />
                  </Field>
                  <TokenField header={header} value={token} onChange={setToken} />
                </>
              )}
            </FieldGroup>
            <FieldGroup>
              <AvailabilityField idPrefix="mcp-new" value={availability} onChange={setAvailability} />
            </FieldGroup>
          </div>
          <DialogFooter>
            <Button
              type="submit"
              disabled={pending || url === "" || availability.length === 0 || (auth === "header" && (header === "" || token.trim() === ""))}
            >
              {pending && <Spinner data-icon="inline-start" />}
              Add
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function KalafiorniaCard({
  connection,
  defaultEmail,
  run,
  pending,
}: {
  connection: { email: string } | null;
  defaultEmail: string;
  run: Run;
  pending: boolean;
}) {
  const [step, setStep] = useState<"status" | "email" | "pin">("status");
  const [email, setEmail] = useState(defaultEmail);
  const [pin, setPin] = useState("");
  return (
    <Card>
      <CardHeader className="flex items-center gap-3">
        <Avatar className="size-10 rounded-lg">
          <AvatarImage src="/images/mcp/kalafiornia.svg" alt="" className="object-contain p-1.5" />
          <AvatarFallback className="rounded-lg">K</AvatarFallback>
        </Avatar>
        <div className="flex min-w-0 flex-col gap-1">
          <CardTitle>Kalafiornia App</CardTitle>
          <CardDescription className="truncate" title={connection?.email}>
            {connection ? `Connected as ${connection.email}` : "Office door access"}
          </CardDescription>
        </div>
        <CardAction className="ml-auto shrink-0">
          {connection ? <Badge>Connected</Badge> : <Badge variant="outline">Not connected</Badge>}
        </CardAction>
      </CardHeader>
      <CardFooter className="mt-auto flex-col items-stretch gap-4">
        {step === "status" && (
          <div className="flex gap-2">
            <Button size="sm" variant={connection ? "outline" : "default"} onClick={() => setStep("email")}>
              {connection ? "Reconnect" : "Connect"}
            </Button>
            {connection && (
              <ConfirmAction
                label="Disconnect"
                title="Disconnect Kalafiornia?"
                confirmLabel="Disconnect"
                onConfirm={() => run(kalafiorniaDisconnect)}
              />
            )}
          </div>
        )}
        {step !== "status" && (
          <form
            className="flex flex-col gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              if (step === "email") {
                run(
                  () => kalafiorniaSendPin(email),
                  () => {
                    setStep("pin");
                    setPin("");
                  },
                );
              } else {
                run(
                  () => kalafiorniaVerifyPin(email, pin),
                  () => {
                    setStep("status");
                    setPin("");
                  },
                );
              }
            }}
          >
            <FieldGroup>
              {step === "email" ? (
                <Field>
                  <FieldLabel htmlFor="kalafiornia-email">Email</FieldLabel>
                  <Input id="kalafiornia-email" type="email" value={email} onChange={(event) => setEmail(event.target.value)} required />
                </Field>
              ) : (
                <Field>
                  <FieldLabel htmlFor="kalafiornia-pin">PIN</FieldLabel>
                  <Input
                    id="kalafiornia-pin"
                    inputMode="numeric"
                    placeholder="1234"
                    value={pin}
                    onChange={(event) => setPin(event.target.value)}
                    required
                  />
                  <FieldDescription>Sent to {email}</FieldDescription>
                </Field>
              )}
            </FieldGroup>
            <div className="flex gap-2">
              <Button type="submit" size="sm" disabled={pending}>
                {pending && <Spinner data-icon="inline-start" />}
                {step === "email" ? "Send PIN" : "Verify"}
              </Button>
              <Button type="button" size="sm" variant="ghost" onClick={() => setStep("status")}>
                Cancel
              </Button>
            </div>
          </form>
        )}
      </CardFooter>
    </Card>
  );
}

const CALENDAR_STATES: Record<CalendarStatus, { badge: React.ReactNode; description: (email: string | null) => string }> = {
  connected: { badge: <Badge>Connected</Badge>, description: (email) => `Connected as ${email ?? "your Google account"}` },
  expired: {
    badge: <Badge variant="destructive">Expired</Badge>,
    description: () => "Access expired, reconnect to keep it working",
  },
  missing_scope: {
    badge: <Badge variant="destructive">No calendar access</Badge>,
    description: () => "Calendar access wasn't granted",
  },
  not_connected: { badge: <Badge variant="outline">Not connected</Badge>, description: () => "Lets Manfrod read your calendar" },
};

function GoogleCalendarCard({ status, email }: { status: CalendarStatus; email: string | null }) {
  const [pending, setPending] = useState(false);
  const state = CALENDAR_STATES[status];
  return (
    <Card>
      <CardHeader className="flex items-center gap-3">
        <Avatar className="size-10 rounded-lg">
          <AvatarImage src="/images/integrations/google-calendar.png" alt="" className="object-contain p-1.5" />
          <AvatarFallback className="rounded-lg">
            <CalendarIcon />
          </AvatarFallback>
        </Avatar>
        <div className="flex min-w-0 flex-col gap-1">
          <CardTitle>Google Calendar</CardTitle>
          <CardDescription className="truncate" title={state.description(email)}>
            {state.description(email)}
          </CardDescription>
        </div>
        <CardAction className="ml-auto shrink-0">{state.badge}</CardAction>
      </CardHeader>
      <CardFooter className="mt-auto">
        <Button
          size="sm"
          variant={status === "connected" ? "outline" : "default"}
          disabled={pending}
          onClick={async () => {
            setPending(true);
            await authClient.signIn.social({ provider: "google", callbackURL: "/integrations", errorCallbackURL: "/integrations" });
          }}
        >
          {pending && <Spinner data-icon="inline-start" />}
          {status === "not_connected" ? "Connect" : "Reconnect"}
        </Button>
      </CardFooter>
    </Card>
  );
}

interface GithubInstallationView {
  id: number;
  login: string;
  organization: boolean;
  suspended: boolean;
  repositories: number;
}

interface GithubView {
  status: GithubStatus;
  login: string | null;
  installations: GithubInstallationView[];
}

const GITHUB_STATES: Record<GithubStatus, { badge: React.ReactNode; description: (login: string | null) => string }> = {
  connected: { badge: <Badge>Connected</Badge>, description: (login) => `Connected as @${login}` },
  expired: {
    badge: <Badge variant="destructive">Expired</Badge>,
    description: () => "Access expired, reconnect to keep it working",
  },
  not_connected: {
    badge: <Badge variant="outline">Not connected</Badge>,
    description: () => "Lets Manfrod see your commits and repositories",
  },
};

const repositoryCount = (count: number) => `${count} ${count === 1 ? "repository" : "repositories"}`;

function GithubCard({ github, run }: { github: GithubView; run: Run }) {
  const state = GITHUB_STATES[github.status];
  return (
    <Card>
      <CardHeader className="flex items-center gap-3">
        <Avatar className="size-10">
          <AvatarFallback>
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" className="size-5" aria-hidden="true">
              <path
                d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12"
                fill="currentColor"
              />
            </svg>
          </AvatarFallback>
        </Avatar>
        <div className="flex min-w-0 flex-col gap-1">
          <CardTitle>GitHub</CardTitle>
          <CardDescription className="truncate" title={state.description(github.login)}>
            {state.description(github.login)}
          </CardDescription>
        </div>
        <CardAction className="ml-auto shrink-0">{state.badge}</CardAction>
      </CardHeader>
      <CardFooter className="mt-auto flex-col items-stretch gap-4">
        {github.installations.length > 0 ? (
          <ul className="flex flex-col gap-1 text-sm">
            {github.installations.map((installation) => (
              <li key={installation.id} className="flex items-center justify-between gap-2">
                <span className="truncate">
                  {installation.login}
                  <span className="text-muted-foreground"> · {installation.organization ? "Organization" : "Account"}</span>
                </span>
                {installation.suspended ? (
                  <Badge variant="outline">Suspended</Badge>
                ) : (
                  <span className="shrink-0 text-muted-foreground">{repositoryCount(installation.repositories)}</span>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">The Manfrod app isn&apos;t installed on any GitHub account yet.</p>
        )}
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            variant={github.status === "connected" ? "outline" : "default"}
            nativeButton={false}
            render={<a href="/github/connect" />}
          >
            {github.status === "not_connected" ? "Connect" : "Reconnect"}
          </Button>
          {github.status === "connected" && (
            <Button size="sm" variant="outline" nativeButton={false} render={<a href="/github/install" />}>
              Add repositories
            </Button>
          )}
          {github.status !== "not_connected" && (
            <ConfirmAction
              label="Disconnect"
              title="Disconnect GitHub?"
              description="Manfrod will no longer link your commits to you until you connect again."
              confirmLabel="Disconnect"
              onConfirm={() => run(githubDisconnect)}
            />
          )}
        </div>
      </CardFooter>
    </Card>
  );
}

function SectionTitle({ title, description }: { title: string; description?: string }) {
  return (
    <div className="flex flex-col gap-1">
      <h2 className="text-sm font-medium">{title}</h2>
      {description && <p className="text-sm text-muted-foreground">{description}</p>}
    </div>
  );
}

export function IntegrationsClient({
  builtin,
  custom,
  connections,
  kalafiornia,
  calendar,
  github,
  assistantTokens,
  mcpUrl,
  defaultEmail,
}: {
  builtin: ProviderView[];
  custom: ProviderView[];
  connections: Record<string, string>;
  kalafiornia: { email: string } | null;
  calendar: { status: CalendarStatus; email: string | null };
  github: GithubView;
  assistantTokens: AssistantTokenView[];
  mcpUrl: string;
  defaultEmail: string;
}) {
  const [pending, startTransition] = useTransition();

  const run: Run = (action, onSuccess) =>
    startTransition(async () => {
      const result = await action();
      if (result.ok) {
        toast.success(result.message);
        onSuccess?.();
      } else {
        toast.error(result.message);
      }
    });

  return (
    <div className="flex flex-col gap-8">
      <section className="flex flex-col gap-4">
        <SectionTitle title="MCP · Built-in" />
        <div className="grid grid-cols-1 gap-4 @xl/main:grid-cols-2 @4xl/main:grid-cols-3">
          {builtin.map((provider) => (
            <ProviderCard
              key={provider.id}
              provider={provider}
              status={connections[provider.id]}
              deletable={false}
              run={run}
              pending={pending}
            />
          ))}
        </div>
      </section>
      <section className="flex flex-col gap-4">
        <SectionTitle title="MCP · Custom" description="Add any MCP server by URL." />
        <div className="grid grid-cols-1 gap-4 @xl/main:grid-cols-2 @4xl/main:grid-cols-3">
          {custom.map((provider) => (
            <ProviderCard key={provider.id} provider={provider} status={connections[provider.id]} deletable run={run} pending={pending} />
          ))}
          <AddProviderDialog run={run} pending={pending} />
        </div>
      </section>
      <section className="flex flex-col gap-4">
        <SectionTitle title="Other integrations" />
        <div className="grid grid-cols-1 gap-4 @xl/main:grid-cols-2 @4xl/main:grid-cols-3">
          <GoogleCalendarCard status={calendar.status} email={calendar.email} />
          <GithubCard github={github} run={run} />
          <KalafiorniaCard connection={kalafiornia} defaultEmail={defaultEmail} run={run} pending={pending} />
          <AssistantTokenCard tokens={assistantTokens} mcpUrl={mcpUrl} />
        </div>
      </section>
    </div>
  );
}
