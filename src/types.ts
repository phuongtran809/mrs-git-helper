export interface IFlattenedProject {
  id: string;
  name: string;
  projectId: number;
  productionBranch: string;
  stagingBranch?: string;
  uatBranch?: string;
  isMultipleIssueBranch: boolean;
  gitlapHost: string;
  gitlabUsername: string;
  gitlabToken: string;
  reviewerId?: number;
  userId?: number;
  isValidated?: boolean;
}

export interface ISetting {
  gitlapHost: string;
  gitlabUsername: string;
  gitlabToken: string;
  userId?: number;
  isValidated?: boolean;
  teamsWebhookUrl?: string;
  userEmail: unknown;
}

export interface IProject {
  id: string;
  name: string;
  projectId: number;
  productionBranch: string;
  stagingBranch?: string;
  uatBranch?: string;
  isMultipleIssueBranch: boolean;
  reviewerId?: number;
  gitlabUrl?: string;
  useSparseCheckout?: boolean;
  sparseCheckoutPaths?: string;
}

export interface IHost {
  id: string;
  setting: ISetting;
  projects: IProject[];
}

export interface ISettings {
  hosts: IHost[];
}

export interface IProjectResult {
  projectName: string;
  projectId: string;
  issueUrl?: string;
  issueTitle?: string;
  createdBranches: { name: string; env: string }[];
  createdMRs: {
    sourceBranch: string;
    targetBranch: string;
    url: string;
  }[];
}
export interface ListedMRSchema {
  id: number;
  iid: number;
  project_id: number;
  title: string;
  state: "opened" | "closed" | "merged" | "locked";
  author: { id: number; username: string; name: string };
  created_at: string;
  web_url: string;
  source_branch: string;
  target_branch: string;
}
