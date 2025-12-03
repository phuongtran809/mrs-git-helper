import { Gitlab } from "@gitbeaker/node";
import {
  IssueSchema,
  MergeRequestSchema,
  UserSchema,
  BranchSchema,
} from "@gitbeaker/core/dist/types/types";

export function getGitlabClient(host: string, token: string) {
  if (!host || !token) {
    throw new Error("GitLab host and token are required.");
  }
  return new Gitlab({ host, token, requestTimeout: 60000 });
}

export async function gitlabGetCurrentUser(
  client: InstanceType<typeof Gitlab>
): Promise<UserSchema> {
  return client.Users.current();
}

export async function gitlabCreateIssue(
  client: InstanceType<typeof Gitlab>,
  projectId: number,
  title: string,
  description: string,
  assigneeId?: number,
  dueDate?: string
): Promise<IssueSchema> {
  return client.Issues.create(projectId, {
    title,
    description,
    assignee_ids: [assigneeId],
    due_date: dueDate,
  });
}
export async function gitlabGetBranches(
  client: InstanceType<typeof Gitlab>,
  projectId: number,
  search?: string
): Promise<string[]> {
  const branches = await client.Branches.all(projectId, {
    search,
    perPage: 20,
    maxPages: 1,
  });
  return branches.map((b: BranchSchema) => b.name);
}

type ListedIssueSchema = Omit<IssueSchema, "epic">;

export async function gitlabListIssues(
  client: InstanceType<typeof Gitlab>,
  params: {
    projectIds: string[] | number[];
    state?: "opened" | "closed";
    search?: string;
    assigneeId?: number;
    dueDate?: string;
  }
): Promise<ListedIssueSchema[]> {
  const commonOptions = {
    state: params.state,
    search: params.search,
    assigneeId: params.assigneeId,
    dueDate: params.dueDate,
    page: 1,
    perPage: 100,
    orderBy: "created_at",
    sort: "desc",
    scope: "all",
  };
  if (!params.projectIds.length) {
    return client.Issues.all({
      ...commonOptions,
    });
  } else {
    const allIssues: IssueSchema[] = [];
    const promises = params.projectIds.map((projectId) =>
      client.Issues.all({
        ...commonOptions,
        projectId,
      })
    );

    const results = await Promise.all(promises);
    for (const issues of results) {
      allIssues.push(...(issues as IssueSchema[]));
    }
    return allIssues;
  }
}

export async function gitlabListIssueMRs(
  client: InstanceType<typeof Gitlab>,
  projectId: string,
  issueIid: number
): Promise<MergeRequestSchema[]> {
  return client.Issues.relatedMergeRequests(projectId, issueIid);
}

export async function gitlabCreateBranch(
  client: InstanceType<typeof Gitlab>,
  projectId: number,
  branch: string,
  ref: string
): Promise<void> {
  await client.Branches.create(projectId, branch, ref);
}

export async function gitlabCreateMR(
  client: InstanceType<typeof Gitlab>,
  params: {
    projectId: number;
    sourceBranch: string;
    targetBranch: string;
    title: string;
    description: string;
    reviewerId?: number | string;
    removeSourceBranch?: boolean;
    assigneeId?: number;
  }
): Promise<MergeRequestSchema> {
  return client.MergeRequests.create(
    params.projectId,
    params.sourceBranch,
    params.targetBranch,
    params.title,
    {
      description: params.description,
      reviewer_ids: params.reviewerId ? [params.reviewerId] : undefined,
      remove_source_branch: params.removeSourceBranch ?? true,
      assignee_id: params?.assigneeId,
    }
  );
}

export async function gitlabGetIssues(
  client: InstanceType<typeof Gitlab>,
  projectId: number,
  search?: string
): Promise<IssueSchema[]> {
  return client.Issues.all({
    projectId,
    page: 1,
    search: search,
    perPage: 20,
  }) as Promise<IssueSchema[]>;
}

type ListedMergeRequestSchema = Omit<MergeRequestSchema, "epic">;

export async function gitlabListMRs(
  client: InstanceType<typeof Gitlab>,
  params: {
    projectIds: string[] | number[];
    state?: "opened" | "closed" | "merged" | "locked";
    search?: string;
    assigneeId?: number;
    authorId?: number;
    targetBranch?: string;
  }
): Promise<ListedMergeRequestSchema[]> {
  const commonOptions = {
    state: params.state,
    search: params.search,
    assigneeId: params.assigneeId,
    authorId: params.authorId,
    targetBranch: params.targetBranch,
    page: 1,
    perPage: 50,
  };

  if (!params.projectIds.length) {
    return client.MergeRequests.all({
      ...commonOptions,
      orderBy: "created_at",
      sort: "desc" as const,
    });
  } else {
    const allMRs: ListedMergeRequestSchema[] = [];
    const promises = params.projectIds.map((projectId) =>
      client.MergeRequests.all({
        ...commonOptions,
        projectId,
        orderBy: "created_at",
        sort: "desc" as const,
      })
    );

    const results = await Promise.all(promises);

    for (const mrs of results) {
      allMRs.push(...mrs);
    }
    return allMRs;
  }
}

export async function gitlabBranchExists(
  client: InstanceType<typeof Gitlab>,
  projectId: number,
  branch: string
): Promise<boolean> {
  try {
    await client.Branches.show(projectId, branch);
    return true;
  } catch (error: any) {
    if (error?.response?.status === 404) {
      return false;
    }
    throw error;
  }
}

export async function gitlabCloseIssue(
  client: InstanceType<typeof Gitlab>,
  projectId: string,
  issueIid: number
) {
  return client.Issues.edit(projectId, issueIid, { state_event: "close" });
}

export async function gitlabCloseMR(
  client: InstanceType<typeof Gitlab>,
  projectId: string,
  mergeRequestIid: number
) {
  return client.MergeRequests.edit(projectId, mergeRequestIid, {
    state_event: "close",
  });
}

export async function gitlabReopenIssue(
  client: InstanceType<typeof Gitlab>,
  projectId: string,
  issueIid: number
) {
  return client.Issues.edit(projectId, issueIid, { state_event: "reopen" });
}
