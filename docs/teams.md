# Teams

People who share one Supabase project can form a team. They see the
sessions in the projects they share and those someone shared one by one, and nothing else. If you don't make a team,
nothing changes: your sessions stay yours.

## Set up a team

```sh
sf team put team acme                            # make a team; you are its Owner
sf team invite dan@example.com                   # invite someone, for 7 days
sf team join acme                                # Dan runs this, to accept
sf team put project payments --repo 'payments*'  # share sessions in these folders
sf team grant dan@example.com Member --on project:payments
```

`sf team` shows who has what. `sf team log` shows every change
and every refusal.

Sign-up to your Supabase project is closed to addresses you didn't let in. An
invite lets its address make an account there, for the same 7 days, so invite only people you mean to.

**A project decides what is shared.** Each member's sessions in a matching folder
belong to the team. All their other sessions stay private, unless their owner shares one. A pattern without a slash
matches the folder's own name, and one with a slash matches the whole path. It must
contain part of a name, so `*` alone or `*/*` is refused.

**Or share one session**, whatever its folder:

```sh
sf team put session <id>   # the id sf ls shows
sf team rm session <id>    # yours alone again
```

The Share button on the session's page in the web app does the same. Only the session's
owner can, and it takes no role. Everyone with a role on the whole team sees
it, which is every member unless the base role is `none`, with what is said in it later too.
What they may do with it is what their role allows, as in a project. A session is
in one team at a time, and one whose folder or machine is a team's stays there.
What an [add-on](addons.md) brought, such as a chat, can't be shared.
Leaving the team ends it. `sf team` lists the sessions you shared this way.

Owners and Admins choose the folders, for everyone and at any time, and nobody is
asked again when they change. So join a team only if you trust them with that. Every
member sees the folders in `sf team`, and leaving takes your sessions with you.

Teammates' sessions then show up in `sf ls`, `sf search` and `sf show`, with
whose they are. You can read them, and `sf fork` makes your own copy to go on
with. Only the owner can change or delete a session.

## Roles

Give a role to a person or a group, on the whole team, one project or one group.

| Role | What it allows |
| --- | --- |
| Viewer | sessions, their messages, search and machines |
| Member | the same, and transcripts and documents |
| GroupAdmin | the people and grants in one group and the groups under it |
| Billing | billing |
| Admin | everything except billing |
| Owner | everything |

Every member starts as a Viewer of the team's projects. To give new members
nothing, use `sf team put team acme --base none`.

```sh
sf team put group backend --member dan@example.com                     # people who get the same access
sf team grant group:backend Member --on project:payments
sf team grant fay@example.com Member --on project:payments --until 7d  # ends by itself
sf team check --as dan@example.com ReadTranscript project/payments     # would this be allowed?
sf team --unused 90                                                    # who hasn't used it in 90 days
sf team rm member dan@example.com                                      # takes everything away at once
```

Nobody can give more than they have, give it for longer than they have it, or
change their own access. The last Owner can't leave, and their account can't be
deleted while others are in the team. When someone leaves, their machines leave the
team too, and stop taking teammates' commands. Groups can hold other groups, up to
five deep.

Being in a group gives what the group was granted. So only someone who holds as
much decides who is in it, and nobody puts themselves in or out of one. An Admin
can't take an Owner out of a group of Owners, and a GroupAdmin who fills a group
that reads `payments` needs to read `payments` too.

A role or grant names people by the address they joined with, even if they change
their account's address later. Someone who may not read the team's permissions sees
only their own part of them, and the names of people whose sessions they can see.

## Working in a teammate's session

To let teammates send to your sessions on one of your machines, all of these
must be true:

1. You may put machines in the team. That takes the action `sf:ManageMachine`,
   which Owners and Admins have. Taking your own machine out again takes nothing.
2. The machine agreed to it: `sf team put machine mini --commands on`,
   run on that machine or on another of yours. Its sessions then belong to the
   team. Add `--start on` to let teammates start sessions there too. A flag you
   leave out is off. Machine names must be unambiguous even when ignoring
   case. Use `sf machines rename <name>` on one of the machines if needed.
3. `sf remote on` is set on that machine.
4. The teammate has a role with the action: `sf:SendMessage`, `sf:Approve`,
   `sf:StopSession`, `sf:AttachSession` or `sf:StartSession`.

They then use `sf send`, `approve`, `deny`, `stop`, `attach` and `new --on` as
they would on their own machines. Commands and replies are encrypted for the
machine they go to, and every command is checked when it is sent and again when
it arrives. A message answers a question the session asks only from a teammate
who has `sf:Approve` as well; otherwise the session reads it after its owner
has answered.

**The machine agrees itself.** The database keeps what you offer the team, so
it can refuse a teammate early and say why. Whether a machine takes a
teammate's command is the machine's own decision. It keeps it in a file of its
own, which is written only with your keys: by the command above when you run
it on that machine, or by another of your machines, which sends it there
encrypted and signed (`sf replies` shows the answer). So nobody with only your
Supabase login can make a machine take a team's commands.

- `sf remote` on the machine shows what it agreed to.
- Each change is a new offer, and the machine agreed to the one before. After a
  change in the web app, which can offer but not agree, run the command again.
- `sf team rm machine mini` takes the machine out of the team and ends it.
- A machine that agreed trusts the team's Owners and Admins: whoever they let
  in, with the roles they give, can send to it.

## Your own roles

A role is a JSON file. This one is a Member who may also send messages:

```json
{ "Role": "lead", "Extends": ["Member"], "Actions": ["sf:SendMessage"] }
```

```sh
sf team put role lead lead.json
```

For finer rules, add a `Statement` list, written as in AWS IAM: `Effect` (`Allow`
or `Deny`), `Action`, `Resource` and `Condition`. A Deny always wins, but one in a role
doesn't reach an Owner of the whole team. The base role can't deny: use a guardrail to
forbid something for everyone. Whoever has `sf:ManagePolicies` can change any guardrail,
and any role that gives no more than they have, those that bind them included. They can
change what a project covers only if they have every role that someone was given on one.

A role with `sf:ListSessions` and not `sf:ReadSession` still shows something of what
was said: a session is listed with the start of its last message and its latest step.

- **Resources** look like `sfn:acme:project/pay*` or `sfn:acme:session/<id>`.
- **Conditions on the session:** `sf:Owner`, `sf:Project`, `sf:Repo` (the
  folder's name), `sf:Path`, `sf:Machine`, `sf:Agent`, `sf:Account`. Of a session that
  isn't started yet (`sf:StartSession`) only the machine and its owner are known.
- **Conditions on the request:** `sf:Principal`, `sf:CurrentTime`,
  `sf:MultiFactorAuth`, `sf:SourceIp`.
- **Operators:** `StringEquals`, `StringNotEquals`, `StringEqualsIgnoreCase`, `StringLike`,
  `StringNotLike`, `Bool`, `DateLessThan`, `DateGreaterThan`, `IpAddress`,
  `NotIpAddress`.

`sf:SourceIp` is where a request reaches Supabase from. For most of what `sf` does on
a machine, that is the person's own address. A search, the API, MCP, the web app, and reading a
teammate's transcript or documents go through a server, and there it is the
server's. So a rule can only name the addresses you trust: `Allow` with `IpAddress`,
or `Deny` with `NotIpAddress`. What goes through a server is then refused too. So are
commands to a teammate's machine, which asks again when one arrives, from its own
address and without the sender's second factor: the same goes for `sf:MultiFactorAuth`.

## Guardrails

A guardrail is a rule that forbids something for everyone in the team, Owners
included, such as reading transcripts from `secret-*` folders:

```json
{
  "Policy": "no-secrets",
  "Statement": [
    { "Effect": "Deny", "Action": "sf:ReadTranscript", "Resource": "*", "Condition": { "StringLike": { "sf:Repo": "secret-*" } } }
  ]
}
```

```sh
sf team put policy no-secrets guard.json
```

Neither a guardrail nor a role can forbid managing the team's rules, so nobody gets
locked out.

## Tokens that can do less

An agent that needs only one project can have a token for just that:

```sh
sf trust token ci --project payments --action sf:ReadSession
```

It lists that project's sessions and reads their messages, and nothing else: a
token that may read sessions may always list them. It narrows your own sessions
too. A token that may only list them (`--action sf:ListSessions`) gets each
session's title, folder, branch and state, and not its last message or its plan,
which are part of what was said in it.

Machines and saved skills are in no project. A narrowed token sees them only if
its actions name `sf:ListMachines` or `sf:ReadSkill`; without the first, a
session's machine shows as an id. It saves chats only with `sf:SaveSession`,
and a token made with just `--action sf:SaveSession` can only save, for
[cloud sessions](agents.md#chats-and-cloud-sessions). An action sf doesn't know
is refused, with the ones it does.

Every check on this page is made in the database, so sf, the API and MCP follow
the same rules. The one thing more is a machine's own yes to teammates' commands,
which the database can't give.
