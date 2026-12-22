"use client";

import { useState, useTransition } from "react";
import { PencilIcon, PlusIcon, XIcon } from "lucide-react";
import { toast } from "sonner";
import { ConfirmAction } from "@/components/confirm-action";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import type { AccessData } from "@/lib/web/access-data.ts";
import {
  addProject,
  addProjectMember,
  cancelReminder,
  deleteCron,
  deleteMapping,
  deleteVacation,
  removeProjectMember,
  revokeKaneo,
  revokeLinear,
  saveCron,
  saveVacation,
  setMappingStatus,
  setUserAdmin,
  toggleCron,
  uninstallLinear,
  updateVacation,
  type Result,
} from "./actions.ts";
import { AgentTab } from "./agent-tab.tsx";
import type { GithubData } from "./github-data.ts";
import { GithubTab } from "./github-tab.tsx";
import type { Tab } from "./tabs.ts";

export type Run = (action: () => Promise<Result>, onSuccess?: () => void) => void;

const formatStamp = (value: string | null | undefined) => (value ? value.slice(0, 16).replace("T", " ") : "–");

export function Section({
  title,
  description,
  action,
  empty,
  isEmpty,
  children,
}: {
  title: string;
  description?: React.ReactNode;
  action?: React.ReactNode;
  empty: string;
  isEmpty: boolean;
  children: React.ReactNode;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        {description && <CardDescription>{description}</CardDescription>}
        {action && <CardAction>{action}</CardAction>}
      </CardHeader>
      <CardContent>
        {isEmpty ? (
          <Empty>
            <EmptyHeader>
              <EmptyTitle>Nothing here yet</EmptyTitle>
              <EmptyDescription>{empty}</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          children
        )}
      </CardContent>
    </Card>
  );
}

export function FormDialog({
  trigger,
  title,
  description,
  submitLabel,
  pending,
  onSubmit,
  children,
}: {
  trigger: React.ReactNode;
  title: string;
  description?: string;
  submitLabel: string;
  pending: boolean;
  onSubmit: (close: () => void) => void;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger render={<Button size="sm" />}>{trigger}</DialogTrigger>
      <DialogContent>
        <form
          className="flex flex-col gap-6"
          onSubmit={(event) => {
            event.preventDefault();
            onSubmit(() => setOpen(false));
          }}
        >
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            {description && <DialogDescription>{description}</DialogDescription>}
          </DialogHeader>
          <FieldGroup>{children}</FieldGroup>
          <DialogFooter>
            <Button type="submit" disabled={pending}>
              {pending && <Spinner data-icon="inline-start" />}
              {submitLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function ChannelsTab({ data, run }: { data: AccessData; run: Run }) {
  return (
    <Section
      title="Channels"
      description="Slack channels mapped to projects and clients."
      empty="Send a message in a channel — auto-detection will add it."
      isEmpty={data.channels.length === 0}
    >
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Channel</TableHead>
            <TableHead>ID</TableHead>
            <TableHead>Project</TableHead>
            <TableHead>Client ID</TableHead>
            <TableHead>Status</TableHead>
            <TableHead>Source</TableHead>
            <TableHead />
          </TableRow>
        </TableHeader>
        <TableBody>
          {data.channels.map((channel) => (
            <TableRow key={channel.id}>
              <TableCell className="font-medium">{channel.slack_channel_name ? `#${channel.slack_channel_name}` : "–"}</TableCell>
              <TableCell className="font-mono text-xs text-muted-foreground">{channel.slack_channel_id}</TableCell>
              <TableCell>{channel.project_slug ?? "–"}</TableCell>
              <TableCell>{channel.client_id ?? "–"}</TableCell>
              <TableCell>
                <Badge variant={channel.status === "active" ? "default" : "secondary"}>{channel.status}</Badge>
              </TableCell>
              <TableCell className="text-muted-foreground">{channel.source}</TableCell>
              <TableCell>
                <div className="flex justify-end gap-1">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => run(() => setMappingStatus(channel.id, channel.status === "active" ? "pending" : "active"))}
                  >
                    {channel.status === "active" ? "Deactivate" : "Activate"}
                  </Button>
                  <ConfirmAction
                    label="Delete"
                    title="Delete this mapping?"
                    confirmLabel="Delete"
                    onConfirm={() => run(() => deleteMapping(channel.id))}
                  />
                </div>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </Section>
  );
}

function ProjectsTab({ data, run, pending }: { data: AccessData; run: Run; pending: boolean }) {
  const [project, setProject] = useState({ slug: "", name: "" });
  return (
    <Section
      title="Projects"
      empty="No projects yet."
      isEmpty={data.projects.length === 0}
      action={
        <FormDialog
          trigger={
            <>
              <PlusIcon data-icon="inline-start" />
              Add project
            </>
          }
          title="New project"
          submitLabel="Save"
          pending={pending}
          onSubmit={(close) =>
            run(
              () => addProject(project.slug, project.name),
              () => {
                close();
                setProject({ slug: "", name: "" });
              },
            )
          }
        >
          <Field>
            <FieldLabel htmlFor="project-slug">Slug</FieldLabel>
            <Input
              id="project-slug"
              placeholder="client-abc"
              value={project.slug}
              onChange={(event) => setProject({ ...project, slug: event.target.value })}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="project-name">Name</FieldLabel>
            <Input
              id="project-name"
              placeholder="Client ABC Inc."
              value={project.name}
              onChange={(event) => setProject({ ...project, name: event.target.value })}
            />
          </Field>
        </FormDialog>
      }
    >
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Slug</TableHead>
            <TableHead>Name</TableHead>
            <TableHead className="text-right">Channels</TableHead>
            <TableHead className="text-right">Members</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {data.projects.map((row) => (
            <TableRow key={row.id}>
              <TableCell className="font-mono text-xs">{row.slug}</TableCell>
              <TableCell className="font-medium">{row.name}</TableCell>
              <TableCell className="text-right tabular-nums">{row.channel_count}</TableCell>
              <TableCell className="text-right tabular-nums">{row.member_count}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </Section>
  );
}

function MemberProjectPicker({ projects, onPick }: { projects: AccessData["projects"]; onPick: (projectId: string) => void }) {
  const items = projects.map((project) => ({ label: project.name, value: project.id }));
  if (items.length === 0) return null;
  return (
    <Select items={items} value={null} onValueChange={(value) => value && onPick(value as string)}>
      <SelectTrigger size="sm" className="w-40">
        <SelectValue placeholder="Add to project" />
      </SelectTrigger>
      <SelectContent>
        <SelectGroup>
          {items.map((item) => (
            <SelectItem key={item.value} value={item.value}>
              {item.label}
            </SelectItem>
          ))}
        </SelectGroup>
      </SelectContent>
    </Select>
  );
}

function MembersTab({ data, run, currentUserId }: { data: AccessData; run: Run; currentUserId: string }) {
  return (
    <Section
      title="Members"
      description="Who belongs to which project, and who is an admin. Members of a client project can read that client's notes outside its channels, e.g. in DMs; admins can read every client's notes without being members and can open this panel. People are added to projects automatically when they post in a project channel; someone you remove stays removed until you add them back."
      empty="No people yet."
      isEmpty={data.members.length === 0}
    >
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Person</TableHead>
            <TableHead>Slack ID</TableHead>
            <TableHead>Admin</TableHead>
            <TableHead>Projects</TableHead>
            <TableHead />
          </TableRow>
        </TableHeader>
        <TableBody>
          {data.members.map((member) => {
            const joined = new Set(member.memberships.map((membership) => membership.project_id));
            const name = member.user_name ?? member.user_slack_id;
            return (
              <TableRow key={member.user_id}>
                <TableCell className="font-medium">{member.user_name ?? "–"}</TableCell>
                <TableCell className="font-mono text-xs text-muted-foreground">{member.user_slack_id}</TableCell>
                <TableCell>
                  <Switch
                    checked={member.is_admin}
                    disabled={member.user_id === currentUserId}
                    aria-label={`${name} is an admin`}
                    onCheckedChange={(checked) => run(() => setUserAdmin(member.user_id, checked))}
                  />
                </TableCell>
                <TableCell className="whitespace-normal">
                  <div className="flex flex-wrap gap-1">
                    {member.memberships.length === 0 && <span className="text-muted-foreground">–</span>}
                    {member.memberships.map((membership) => (
                      <Badge key={membership.project_id} variant="secondary" className="h-6 pr-0.5" title={membership.source}>
                        {membership.project_name}
                        <ConfirmAction
                          label={<XIcon />}
                          size="icon-xs"
                          title={`Remove ${name} from ${membership.project_name}?`}
                          description="They will no longer read this project's client notes outside its channels, and won't be re-added automatically."
                          confirmLabel="Remove"
                          onConfirm={() => run(() => removeProjectMember(member.user_id, membership.project_id))}
                        />
                      </Badge>
                    ))}
                  </div>
                </TableCell>
                <TableCell>
                  <div className="flex justify-end">
                    <MemberProjectPicker
                      projects={data.projects.filter((project) => !joined.has(project.id))}
                      onPick={(projectId) => run(() => addProjectMember(member.user_id, projectId))}
                    />
                  </div>
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </Section>
  );
}

function VacationsTab({ data, run, pending }: { data: AccessData; run: Run; pending: boolean }) {
  const [vacation, setVacation] = useState({ userId: "", startDate: "", endDate: "", note: "vacation" });
  const [editing, setEditing] = useState<{ id: string; details: string } | null>(null);
  const userItems = data.users.map((user) => ({ label: user.label, value: user.id }));
  return (
    <Section
      title="Vacations"
      description='Saved in absences with access ["internal", "external/all"].'
      empty="No vacations or absences saved."
      isEmpty={data.vacations.length === 0}
      action={
        <FormDialog
          trigger={
            <>
              <PlusIcon data-icon="inline-start" />
              Add vacation
            </>
          }
          title="Add vacation"
          submitLabel="Save"
          pending={pending}
          onSubmit={(close) =>
            run(
              () => saveVacation(vacation.userId, vacation.startDate, vacation.endDate, vacation.note),
              () => {
                close();
                setVacation({ userId: vacation.userId, startDate: "", endDate: "", note: "vacation" });
              },
            )
          }
        >
          <Field>
            <FieldLabel>Person</FieldLabel>
            <Select
              items={userItems}
              value={vacation.userId || null}
              onValueChange={(value) => setVacation({ ...vacation, userId: (value as string) ?? "" })}
            >
              <SelectTrigger className="w-full">
                <SelectValue placeholder="Select a person" />
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  {userItems.map((item) => (
                    <SelectItem key={item.value} value={item.value}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
          </Field>
          <div className="grid grid-cols-2 gap-4">
            <Field>
              <FieldLabel htmlFor="vacation-from">From</FieldLabel>
              <Input
                id="vacation-from"
                type="date"
                value={vacation.startDate}
                onChange={(event) => setVacation({ ...vacation, startDate: event.target.value })}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="vacation-to">To</FieldLabel>
              <Input
                id="vacation-to"
                type="date"
                value={vacation.endDate}
                onChange={(event) => setVacation({ ...vacation, endDate: event.target.value })}
              />
            </Field>
          </div>
          <Field>
            <FieldLabel htmlFor="vacation-note">Description</FieldLabel>
            <Input id="vacation-note" value={vacation.note} onChange={(event) => setVacation({ ...vacation, note: event.target.value })} />
          </Field>
        </FormDialog>
      }
    >
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Person</TableHead>
            <TableHead>Dates</TableHead>
            <TableHead>Details</TableHead>
            <TableHead>Access</TableHead>
            <TableHead>Updated</TableHead>
            <TableHead />
          </TableRow>
        </TableHeader>
        <TableBody>
          {data.vacations.map((row) => (
            <TableRow key={row.id} className="align-top">
              <TableCell>
                <div className="font-medium">{row.user_name ?? "–"}</div>
                <div className="font-mono text-xs text-muted-foreground">{row.user_slack_id ?? "system"}</div>
              </TableCell>
              <TableCell>
                <div className="font-mono text-xs">
                  {row.start_date === row.end_date ? row.start_date : `${row.start_date}..${row.end_date}`}
                </div>
                <Badge variant="secondary" className="mt-1">
                  {row.kind}
                </Badge>
              </TableCell>
              <TableCell className="min-w-80 whitespace-normal">
                {editing?.id === row.id ? (
                  <Textarea value={editing.details} onChange={(event) => setEditing({ id: row.id, details: event.target.value })} />
                ) : (
                  <span className="whitespace-pre-wrap">{row.details || "–"}</span>
                )}
              </TableCell>
              <TableCell>
                <div className="flex flex-wrap gap-1">
                  {(row.access as string[]).map((level) => (
                    <Badge key={level} variant="outline">
                      {level}
                    </Badge>
                  ))}
                </div>
              </TableCell>
              <TableCell className="text-muted-foreground">{formatStamp(row.updated_at ?? row.inserted_at)}</TableCell>
              <TableCell>
                <div className="flex justify-end gap-1">
                  {editing?.id === row.id ? (
                    <>
                      <Button
                        size="sm"
                        onClick={() =>
                          run(
                            () => updateVacation(row.id, editing.details),
                            () => setEditing(null),
                          )
                        }
                      >
                        Save
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>
                        Cancel
                      </Button>
                    </>
                  ) : (
                    <>
                      <Button size="sm" variant="ghost" onClick={() => setEditing({ id: row.id, details: row.details })}>
                        <PencilIcon data-icon="inline-start" />
                        Edit
                      </Button>
                      <ConfirmAction
                        label="Delete"
                        title="Delete this vacation?"
                        confirmLabel="Delete"
                        onConfirm={() => run(() => deleteVacation(row.id))}
                      />
                    </>
                  )}
                </div>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </Section>
  );
}

type CronDraft = { id: string; cron: string; timezone: string; instructions: string };

function CronTab({ data, run }: { data: AccessData; run: Run }) {
  const [editing, setEditing] = useState<CronDraft | null>(null);
  return (
    <Section
      title="Cron skills & recurring reminders"
      description="Cron skills come from SKILL.md frontmatter and are read-only here; recurring reminders are added by people through the agent."
      empty="No scheduled tasks."
      isEmpty={data.cronRows.length === 0}
    >
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Name</TableHead>
            <TableHead>Type</TableHead>
            <TableHead>Cron</TableHead>
            <TableHead>Timezone</TableHead>
            <TableHead>Owner</TableHead>
            <TableHead>Description</TableHead>
            <TableHead>Enabled</TableHead>
            <TableHead />
          </TableRow>
        </TableHeader>
        <TableBody>
          {data.cronRows.map((row) => {
            const draft = row.type === "user" && editing?.id === row.id ? editing : null;
            return (
              <TableRow key={`${row.type}-${row.id ?? row.name}`} className="align-top">
                <TableCell className="font-mono text-xs">{row.name}</TableCell>
                <TableCell>
                  <Badge variant={row.type === "skill" ? "secondary" : "outline"}>{row.type === "skill" ? "Skill" : "User"}</Badge>
                </TableCell>
                <TableCell>
                  {draft ? (
                    <Input
                      className="w-36 font-mono"
                      value={draft.cron}
                      onChange={(event) => setEditing({ ...draft, cron: event.target.value })}
                    />
                  ) : (
                    <span className="font-mono text-xs">{row.cron}</span>
                  )}
                </TableCell>
                <TableCell>
                  {draft ? (
                    <Input
                      className="w-36"
                      value={draft.timezone}
                      onChange={(event) => setEditing({ ...draft, timezone: event.target.value })}
                    />
                  ) : (
                    row.timezone
                  )}
                </TableCell>
                <TableCell>
                  <div>{row.owner_name ?? "–"}</div>
                  {row.owner_slack_id && <div className="font-mono text-xs text-muted-foreground">{row.owner_slack_id}</div>}
                  {row.channel && <div className="font-mono text-xs text-muted-foreground">channel: {row.channel}</div>}
                </TableCell>
                <TableCell className="max-w-xs whitespace-normal text-muted-foreground">
                  {draft ? (
                    <Textarea value={draft.instructions} onChange={(event) => setEditing({ ...draft, instructions: event.target.value })} />
                  ) : (
                    <span className="whitespace-pre-wrap">{row.detail}</span>
                  )}
                </TableCell>
                <TableCell>
                  {row.type === "skill" ? (
                    <span className="text-muted-foreground">–</span>
                  ) : (
                    <Switch checked={row.enabled} onCheckedChange={() => run(() => toggleCron(row.id!))} />
                  )}
                </TableCell>
                <TableCell>
                  {row.type === "user" && (
                    <div className="flex justify-end gap-1">
                      {draft ? (
                        <>
                          <Button
                            size="sm"
                            onClick={() =>
                              run(
                                () => saveCron(draft.id, draft.cron, draft.timezone, draft.instructions),
                                () => setEditing(null),
                              )
                            }
                          >
                            Save
                          </Button>
                          <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>
                            Cancel
                          </Button>
                        </>
                      ) : (
                        <>
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => setEditing({ id: row.id!, cron: row.cron, timezone: row.timezone, instructions: row.detail })}
                          >
                            <PencilIcon data-icon="inline-start" />
                            Edit
                          </Button>
                          <ConfirmAction
                            label="Delete"
                            title="Delete this recurring reminder?"
                            confirmLabel="Delete"
                            onConfirm={() => run(() => deleteCron(row.id!))}
                          />
                        </>
                      )}
                    </div>
                  )}
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </Section>
  );
}

function RemindersTab({ data, run }: { data: AccessData; run: Run }) {
  return (
    <Section
      title="Reminders"
      description="One-time reminders set through the agent. Recurring ones live under Cron skills."
      empty="No pending reminders."
      isEmpty={data.reminderRows.length === 0}
    >
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Message</TableHead>
            <TableHead>Scheduled at</TableHead>
            <TableHead>Owner</TableHead>
            <TableHead>Status</TableHead>
            <TableHead />
          </TableRow>
        </TableHeader>
        <TableBody>
          {data.reminderRows.map((reminder) => (
            <TableRow key={reminder.id} className="align-top">
              <TableCell className="max-w-md whitespace-pre-wrap">{reminder.message}</TableCell>
              <TableCell className="tabular-nums text-muted-foreground">{formatStamp(reminder.scheduled_at)}</TableCell>
              <TableCell>
                <div>{reminder.owner_name ?? "–"}</div>
                {reminder.owner_slack_id && <div className="font-mono text-xs text-muted-foreground">{reminder.owner_slack_id}</div>}
              </TableCell>
              <TableCell>
                <Badge variant="secondary">{reminder.state}</Badge>
              </TableCell>
              <TableCell>
                <div className="flex justify-end">
                  <ConfirmAction
                    label="Cancel"
                    title="Cancel this reminder?"
                    confirmLabel="Cancel reminder"
                    onConfirm={() => run(() => cancelReminder(reminder.id))}
                  />
                </div>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </Section>
  );
}

function TrackersTab({ data, run }: { data: AccessData; run: Run }) {
  return (
    <>
      <Section
        title="Linear workspaces"
        description="Workspaces where the Manfrod app is installed. Projects install it themselves with /manfrod connect in their channel."
        empty="The Manfrod app isn't installed in any Linear workspace yet."
        isEmpty={data.linearInstallations.length === 0}
      >
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Workspace</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Projects</TableHead>
              <TableHead>Installed by</TableHead>
              <TableHead>Updated</TableHead>
              <TableHead />
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.linearInstallations.map((installation) => (
              <TableRow key={installation.id}>
                <TableCell className="font-medium">{installation.organization_name ?? "–"}</TableCell>
                <TableCell>
                  <Badge variant={installation.status === "connected" ? "default" : "destructive"}>{installation.status}</Badge>
                </TableCell>
                <TableCell className="tabular-nums">{installation.projects}</TableCell>
                <TableCell>{installation.installed_by ?? "–"}</TableCell>
                <TableCell className="text-muted-foreground">{formatStamp(installation.updated_at)}</TableCell>
                <TableCell>
                  <div className="flex justify-end">
                    <ConfirmAction
                      label="Uninstall"
                      title={`Uninstall the Linear app from ${installation.organization_name ?? "this workspace"}? Every project using it loses its Linear connection.`}
                      confirmLabel="Uninstall"
                      onConfirm={() => run(() => uninstallLinear(installation.id))}
                    />
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Section>
      <Section
        title="Linear connections"
        description="Per-project Linear teams. Connect one with /manfrod connect in a project channel."
        empty="No Linear connections yet."
        isEmpty={data.linearConnections.length === 0}
      >
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Project</TableHead>
              <TableHead>Workspace</TableHead>
              <TableHead>Team</TableHead>
              <TableHead>Auth</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Connected</TableHead>
              <TableHead />
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.linearConnections.map((connection) => (
              <TableRow key={connection.id}>
                <TableCell className="font-medium">{connection.project_slug ?? "–"}</TableCell>
                <TableCell>{connection.workspace ?? "–"}</TableCell>
                <TableCell>{connection.linear_team_name ?? "–"}</TableCell>
                <TableCell>
                  <Badge variant={connection.auth === "app" ? "default" : "secondary"}>
                    {connection.auth === "app" ? "App" : connection.auth === "key" ? "API key (read-only)" : "None"}
                  </Badge>
                </TableCell>
                <TableCell>
                  <Badge variant={connection.status === "connected" ? "default" : "secondary"}>{connection.status}</Badge>
                </TableCell>
                <TableCell className="text-muted-foreground">{formatStamp(connection.inserted_at)}</TableCell>
                <TableCell>
                  <div className="flex justify-end">
                    {connection.status === "connected" && (
                      <ConfirmAction
                        label="Revoke"
                        title="Revoke this Linear connection?"
                        confirmLabel="Revoke"
                        onConfirm={() => run(() => revokeLinear(connection.id))}
                      />
                    )}
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Section>
      <Section
        title="Kaneo connections"
        description="Projects tracked in Kaneo instead of Linear. Connect one with /manfrod connect in a project channel."
        empty="No Kaneo connections yet."
        isEmpty={data.kaneoConnections.length === 0}
      >
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Project</TableHead>
              <TableHead>Workspace</TableHead>
              <TableHead>Kaneo project</TableHead>
              <TableHead>Connected</TableHead>
              <TableHead />
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.kaneoConnections.map((connection) => (
              <TableRow key={connection.id}>
                <TableCell className="font-medium">{connection.project_slug}</TableCell>
                <TableCell>{connection.workspace}</TableCell>
                <TableCell>{connection.kaneo_project}</TableCell>
                <TableCell className="text-muted-foreground">{formatStamp(connection.inserted_at)}</TableCell>
                <TableCell>
                  <div className="flex justify-end">
                    <ConfirmAction
                      label="Revoke"
                      title="Revoke this Kaneo connection?"
                      confirmLabel="Revoke"
                      onConfirm={() => run(() => revokeKaneo(connection.project_id))}
                    />
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Section>
    </>
  );
}

export function AccessClient({
  tab,
  data,
  github,
  flash,
  currentUserId,
}: {
  tab: Tab;
  data: AccessData;
  github?: GithubData;
  flash: { error?: string; info?: string };
  currentUserId: string;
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
    <div className="flex flex-col gap-4 p-4 lg:p-6">
      {flash.error && (
        <Alert variant="destructive">
          <AlertDescription>{flash.error}</AlertDescription>
        </Alert>
      )}
      {flash.info && (
        <Alert>
          <AlertDescription>{flash.info}</AlertDescription>
        </Alert>
      )}
      {tab === "agent" && <AgentTab data={data} run={run} pending={pending} />}
      {tab === "channels" && <ChannelsTab data={data} run={run} />}
      {tab === "projects" && <ProjectsTab data={data} run={run} pending={pending} />}
      {tab === "members" && <MembersTab data={data} run={run} currentUserId={currentUserId} />}
      {tab === "vacations" && <VacationsTab data={data} run={run} pending={pending} />}
      {tab === "cron" && <CronTab data={data} run={run} />}
      {tab === "reminders" && <RemindersTab data={data} run={run} />}
      {tab === "linear" && <TrackersTab data={data} run={run} />}
      {tab === "github" && github && <GithubTab data={github} run={run} pending={pending} />}
    </div>
  );
}
