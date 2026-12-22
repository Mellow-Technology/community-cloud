# GitLab tokens

A namespace that deploys from GitLab gives the cluster one access token,
as a GitLab connection in Meteorologist (the Forges tab) or as the
`tokenSecret` of a WebApplication. GitLab has several kinds of token,
and each decides what it may do differently. This page says which to
use, and the exact settings for each.

The short version: the token needs the **`api` scope**, and the user
behind it needs the **Maintainer role** on the projects that deploy.
GitLab checks both, separately.

## Which token

| Where the code is | Use |
|---|---|
| gitlab.com, Free tier | [A user made for deployments](#a-user-made-for-deployments) |
| gitlab.com, Premium or Ultimate | [A group access token](#a-group-access-token) |
| A GitLab you run (any licence) | [A group access token](#a-group-access-token) |
| One project only, where project tokens are offered | [A project access token](#a-project-access-token) |
| Access has to be as narrow as it can be | [A fine-grained personal access token](#a-fine-grained-personal-access-token), on GitLab 19.2 or later |

Avoid a person's own classic token. It reaches everything that person
can, on every group they belong to, and it stops working when they
leave.

## What the token is used for

Two components use the same token, and they ask for different things.

**Cirrus** only makes requests that name a project:

- pipelines: `GET /projects/:id/pipelines` and one pipeline
- the registry: `GET /projects/:id/registry/repositories` and its tags
- the webhook: `GET`, `POST`, `PUT` and `DELETE` on
  `/projects/:id/hooks`. This is what needs `api` rather than
  `read_api`, and the Maintainer role.

**Meteorologist** lists projects so one can be chosen rather than typed:

- `GET /projects?membership=true`, which names no project or group.
  That matters for a fine-grained token, below.
- `GET /projects/:id` and `GET /projects/:id/registry/repositories`

Pulling images is separate. That uses the namespace's registry
credentials, which only need `read_registry`.

With only `read_api`, projects are listed and images are found, but
Cirrus can't register its webhook. It then only notices a new image
when it checks, every ten minutes.

## A user made for deployments

A separate GitLab user, with a token of its own. It costs nothing, it
isn't tied to anyone's account, and revoking it affects nobody else.
This is the choice on gitlab.com's Free tier, where group and project
access tokens aren't offered.

1. Register a new GitLab user, named for what it does, such as
   `example-deploy`. Give it an address the team reads, and keep its
   password and second factor where the team keeps shared credentials.
2. Add it to the group as **Maintainer**, or to only the projects that
   deploy.
3. Signed in as that user: avatar → Edit profile → Access → Personal
   access tokens → Generate token. Give it the **`api`** scope and an
   expiry date.
4. Paste the token into Meteorologist: the namespace's Forges tab → Add
   a GitLab connection.

What the token reaches is exactly what the user is a member of, so
membership is the limit to keep narrow.

The user counts towards the five users a private top-level group may
have on gitlab.com's Free tier.

## A group access token

A token that belongs to the group. GitLab makes a bot user for it,
which is a member of the group with the role chosen. It reaches every
project in the group, and keeps working whoever leaves.

On gitlab.com it needs Premium or Ultimate, and isn't offered during a
trial. On a GitLab you run it's there with any licence. Its bot user
doesn't use a licensed seat.

1. In the group: Settings → Access tokens → Add new token.
2. Role: **Maintainer**. Scope: **`api`**.
3. Create group access token, and paste it into Meteorologist.

## A project access token

The same as a group access token, for one project: the project's
Settings → Access tokens → Add new token, with the **Maintainer** role
and the **`api`** scope. Making one takes the Maintainer or Owner role
on the project.

Meteorologist lists only that project with it, so it suits a namespace
that deploys one project. The same tiers apply as for a group access
token, except that a trial on gitlab.com allows one.

## A fine-grained personal access token

A personal token limited to chosen groups or projects and to chosen
permissions. Generally available from GitLab 19.2, on every tier.

Its permissions are set out by what a request names:

- **Group and project**: requests that name a project or group, such as
  `/projects/:id/hooks`, for the groups and projects chosen.
- **User**: requests about the token's user, which includes listing
  projects with `GET /projects`.

Make it from avatar → Edit profile → Access → Personal access tokens →
Generate token → Fine-grained token, with these permissions:

| Under | Permission | Who needs it |
|---|---|---|
| User | Project: Read | Meteorologist, to list projects |
| Group and project | Project: Read | Meteorologist |
| Group and project | Container Repository: Read | Both |
| Group and project | Pipeline: Read | Cirrus |
| Group and project | Webhook: Read, Create, Update and Delete | Cirrus |

Two things catch people out:

- **Project: Read appears twice.** The one under User is what lists
  projects. With only the one under Group and project, adding the
  connection is refused.
- **Every request passes two checks**: the token's permission, then
  what its user may do. The user still has to be a Maintainer of the
  projects, and being an Owner of the group doesn't make up for a
  permission the token lacks.

A fine-grained token made by a [user for
deployments](#a-user-made-for-deployments) is the narrowest of all.

## When it's refused

GitLab answers 403 for three different mistakes. Cirrus and
Meteorologist both read GitLab's answer and say which it was.

| GitLab says | What's wrong | Put right by |
|---|---|---|
| `insufficient_scope` | A classic, group or project token without the scope | Making a token with `api` |
| `insufficient_granular_scope`, naming a permission | A fine-grained token without that permission | Adding the permission. For listing projects, under User |
| `403 Forbidden` and nothing more | The token allows it and its user doesn't | Making the user, or the token's role, Maintainer |
| `401 Unauthorized` | The token expired or was revoked | A new token |

Cirrus's message is on the application, in its `ReleaseChecked`
condition. Meteorologist's appear when a connection is added and when
the application form lists projects.

## Expiry

Every kind expires. With no date given it's a year, which is also the
longest allowed unless the GitLab's administrators have changed that.
Before then, add a new connection in the namespace, choose it on each
application, and remove the old one.

## Not yet checked

- Listing projects with a fine-grained token that has Project: Read
  only under Group and project hasn't been tried against a GitLab.
  GitLab's permission tables put `GET /projects` under User, which is
  what the advice above goes by.
- GitLab's page on the Free tier's user limit doesn't say whether the
  bot users behind group and project tokens count towards it. They're
  only available on paid tiers on gitlab.com, so it rarely matters.

GitLab's own pages:
[fine-grained tokens](https://docs.gitlab.com/auth/tokens/fine_grained_access_tokens/),
[their REST permissions](https://docs.gitlab.com/auth/tokens/fine_grained_access_tokens_rest/),
[group access tokens](https://docs.gitlab.com/user/group/settings/group_access_tokens/),
[project access tokens](https://docs.gitlab.com/user/project/settings/project_access_tokens/)
and [the Free tier's user limit](https://docs.gitlab.com/user/free_user_limit/).
