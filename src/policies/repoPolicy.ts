export type RepoAction =
  | "repo:view"
  | "repo:push"
  | "repo:settings"
  | "repo:delete"
  | "issue:create"
  | "issue:edit_any"
  | "issue:edit_own";

export type RepoRole = "owner" | "write" | "read" | "none";

export interface PolicyUser {
  id: string;
  role?: "user" | "admin";
}

export interface PolicyCollaborator {
  user: string | { toString(): string };
  role: "read" | "write";
}

export interface PolicyRepo {
  owner: string | { toString(): string };
  visibility: "public" | "private";
  collaborators?: PolicyCollaborator[];
}

export interface PolicyIssue {
  author: string | { toString(): string };
}

export function getRepoRole(
  user: PolicyUser | null | undefined,
  repo: PolicyRepo
): RepoRole {
  if (!user) return "none";
  if (String(repo.owner) === user.id) {
    return "owner";
  }

  const collaborator = repo.collaborators?.find(
    (entry) => String(entry.user) === user.id
  );
  return collaborator ? collaborator.role : "none";
}

export function can(
  user: PolicyUser | null | undefined,
  action: RepoAction,
  repo: PolicyRepo,
  resource?: PolicyIssue | null
): boolean {
  const role = getRepoRole(user, repo);
  const isPublic = repo.visibility === "public";
  const isMember = role === "owner" || role === "write" || role === "read";
  const canView = isPublic || isMember;

  switch (action) {
    case "repo:view":
      return canView;
    case "repo:push":
    case "issue:edit_any":
      return role === "owner" || role === "write";
    case "repo:settings":
    case "repo:delete":
      return role === "owner";
    case "issue:create":
      return Boolean(user) && canView;
    case "issue:edit_own": {
      if (!user || !canView) return false;
      if (role === "owner" || role === "write") return true;
      return Boolean(resource && String(resource.author) === user.id);
    }
    default:
      return false;
  }
}
