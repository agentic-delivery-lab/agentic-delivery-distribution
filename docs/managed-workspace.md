# Managed consumer workspaces

The optional Linux workspace profile installs the `branch:start` and
`lint:branch` aliases and a thin launcher. The pinned Control Plane owns
workspace creation, leases, execution and guarded cleanup. Its pinned
Primitive owns the workspace guard. Distribution verifies the source
identities and hashes before generating the projection.

The Distribution release records the separately merged workspace source and
its exact files in `manifests/managed-workspace-source.json`. This source
role is checked alongside the existing release graph. It does not change the
Control Plane runtime or workflow pins or claim a Control Plane release.

## Installation

Use a released Distribution checkout and the explicit source roots required
by the normal bootstrap. The consumer must be a canonical Git worktree root
with a matching native GitHub repository identity and a supported local Git
configuration. The tools must be canonical, owner- or root-owned executable
files. The profile records their exact paths and hashes.

Create a private configuration file outside the consumer with mode `0600`.
Supply the actual repository name, numeric GitHub ID and canonical tool paths.

```json
{
  "repository": "example/consumer",
  "repositoryId": 123456,
  "tools": {
    "node": "/usr/bin/node",
    "git": "/usr/bin/git",
    "gh": "/usr/bin/gh",
    "python": "/usr/bin/python3.14",
    "findmnt": "/usr/bin/findmnt"
  }
}
```

Set `AGENTIC_DELIVERY_WORKSPACE_CONFIG` to that file's absolute path. Set
`AGENTIC_DELIVERY_CONTROL_PLANE_ROOT`, `AGENTIC_DELIVERY_ARCHITECTURE_ROOT`,
`AGENTIC_DELIVERY_CUSTOMIZATIONS_ROOT` and, when different,
`AGENTIC_DELIVERY_VALIDATION_TOOL_ROOT` as for bootstrap. From the consumer,
review the plan before applying.

```sh
node /path/to/distribution/bootstrap/src/bootstrap.mjs --plan --managed-workspace
node /path/to/distribution/bootstrap/src/bootstrap.mjs --apply --managed-workspace
```

Review and commit the launcher and aliases in the consumer's PR. The private
root-bound profile and rollback journal live in the primary Git directory and
must be installed locally on each host. An existing worktree journal must be
explicitly rolled back before installing this profile. Revalidate it after
moving the checkout or changing tools. Existing
conflicting aliases or changed managed files hold installation. The regular
bootstrap rollback restores the exact previous files and modes. Recovery and
rollback do not need the producer checkouts.

## Use

Run from the clean, synchronized primary checkout. Set a distinct
`AGENTIC_DELIVERY_WORKSPACE_OWNER` for the task and retain it through cleanup.

```sh
pnpm branch:start fix 123 short-summary
pnpm lint:branch fix/issue-123-short-summary
node .agentic-delivery/workspace.mjs run fix/issue-123-short-summary -- command arg
node .agentic-delivery/workspace.mjs finish fix/issue-123-short-summary --pull-request 456
node .agentic-delivery/workspace.mjs check
```

Run the launcher from the primary checkout. The Control Plane holds the
workspace lease for the command and passes its descriptor to the child.
Commands must retain the descriptor or settle their descendants before exit.
The profile's verified tools take precedence on the command PATH. Use an
absolute path for other required executables.
Finish requires the exact merged PR tip, absent remote branch, clean owned
worktree and complete consumer inspection. Unknown consumers hold cleanup.
An operator may supply an owner-private file of exact service identities and
reasons through `AGENTIC_DELIVERY_WORKSPACE_SERVICE_MONITORS` as documented by
the workspace guard. There are no default service exceptions.

The profile does not authorize model execution, install a production runtime
or change GitHub settings. The stock client must be invoked through an
explicitly admitted execution profile before autonomous use.
