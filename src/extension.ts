import * as vscode from "vscode";
import * as path from "path";
import * as fs from "fs/promises";
import fetch from "node-fetch";
import { IssueSchema } from "@gitbeaker/core/dist/types/types";
import {
  getGitlabClient,
  gitlabGetCurrentUser,
  gitlabCreateIssue,
  gitlabGetBranches,
  gitlabListIssues,
  gitlabListIssueMRs,
  gitlabCreateBranch,
  gitlabCreateMR,
  gitlabGetIssues,
  gitlabListMRs,
  gitlabCloseIssue,
  gitlabCloseMR,
  gitlabReopenIssue,
} from "./gitlabApi";
import simpleGit, { SimpleGit } from "simple-git";
import {
  IFlattenedProject,
  IProject,
  IHost,
  ISettings,
  IProjectResult,
  ListedMRSchema,
} from "./types";
import {
  getBranchNameFromIssue,
  getPrefixTitle,
  isPowerAutomateUrl,
} from "./utils";

let isGitOperationInProgress = false;
let currentPanel: vscode.WebviewPanel | undefined = undefined;

const repoPathCache = new Map<string, string>();

async function findRepoPathForProject(
  project: IProject
): Promise<string | undefined> {
  if (repoPathCache.has(project.id)) {
    return repoPathCache.get(project.id);
  }

  const workspaceFolders = vscode.workspace.workspaceFolders;
  if (!workspaceFolders || !project.name) {
    return undefined;
  }

  for (const folder of workspaceFolders) {
    const basePath = folder.uri.fsPath;

    const baseFolderName = path.basename(basePath);
    if (baseFolderName.toLowerCase() === project.name.toLowerCase()) {
      console.log(
        `Matched project "${project.name}" at top level: "${basePath}"`
      );
      repoPathCache.set(project.id, basePath);
      return basePath;
    }

    try {
      const subItems = await fs.readdir(basePath, { withFileTypes: true });

      for (const item of subItems) {
        if (item.isDirectory()) {
          if (item.name.toLowerCase() === project.name.toLowerCase()) {
            const fullPath = path.join(basePath, item.name);
            console.log(
              `Matched project "${project.name}" in nested folder: "${fullPath}"`
            );
            repoPathCache.set(project.id, fullPath);
            return fullPath;
          }
        }
      }
    } catch (error) {
      console.warn(`Could not read subdirectories of ${basePath}:`, error);
    }
  }

  console.log(
    `Could not find a matching folder for project "${project.name}" in any workspace folder.`
  );
  return undefined;
}

async function postToTeams(
  webhookUrl: string,
  issueTitle: string,
  customMessage: string,
  mrsToReview: (ListedMRSchema & { projectName: string })[],
  email: unknown
) {
  let payload: object;

  console.log("mrsToReview", mrsToReview);
  const isPowerAutomate = isPowerAutomateUrl(webhookUrl);
  if (isPowerAutomate) {
    const mrsByProject = mrsToReview.reduce((acc, mr) => {
      if (!acc[mr.projectName]) {
        acc[mr.projectName] = [];
      }
      acc[mr.projectName].push(mr);
      return acc;
    }, {} as Record<string, typeof mrsToReview>);
    let descriptionString = "";
    for (const projectName in mrsByProject) {
      descriptionString += `${projectName}:\n\n`;
      const mrsInProject = mrsByProject[projectName];
      mrsInProject.forEach((mr) => {
        descriptionString += `* ${mr.target_branch} : ${mr.web_url} \n\n`;
      });
    }
    payload = {
      title: issueTitle,
      desc: descriptionString.trim(),
      email: email,
    };
  } else {
    const title = `Code Review Request: ${issueTitle}`;
    payload = {
      type: "message",
      attachments: [
        {
          contentType: "application/vnd.microsoft.card.adaptive",
          content: {
            type: "AdaptiveCard",
            body: [
              {
                type: "TextBlock",
                size: "Medium",
                weight: "Bolder",
                text: title,
              },
              { type: "TextBlock", text: customMessage, wrap: true },
              ...mrsToReview.map((mr) => ({
                type: "TextBlock",
                text: `[${mr.title}](${mr.web_url})`,
                wrap: true,
              })),
            ],
            $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
            version: "1.2",
          },
        },
      ],
    };
  }

  const response = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    throw new Error(
      `Failed to send Teams notification: ${response.statusText}`
    );
  }
}

async function executeSmartCheckout(
  repoPath: string,
  branchName: string,
  projectConfig: IProject,
  progress: vscode.Progress<{ message?: string; increment?: number }>
) {
  const git: SimpleGit = simpleGit(repoPath, { timeout: { block: 120000 } });

  if (projectConfig.useSparseCheckout && projectConfig.sparseCheckoutPaths) {
    progress.report({ message: "Configuring sparse-checkout..." });

    await git.raw("sparse-checkout", "init", "--cone");

    const paths = projectConfig.sparseCheckoutPaths.split(" ").filter(Boolean);
    await git.raw("sparse-checkout", "set", ...paths);

    progress.report({
      message: `Fetching and checking out ${branchName} (sparse)...`,
    });
    await git.fetch();
    await git.checkout(branchName);
  } else {
    progress.report({ message: "Fetching from remote..." });
    await git.fetch();
    progress.report({ message: `Checking out ${branchName}...` });
    await git.checkout(branchName);
  }
}

class SettingsHelper {
  constructor(private readonly settings: ISettings | undefined) {}

  findHostAndProject(
    projectId: string
  ): { host: IHost; project: IProject } | null {
    if (!this.settings?.hosts) {
      return null;
    }
    for (const host of this.settings.hosts) {
      const project = host.projects.find((p) => p.id === projectId);

      console.log("projectId", projectId);
      if (project) {
        return { host, project };
      }
    }
    return null;
  }

  findHost(hostId: string): IHost | undefined {
    return this.settings?.hosts.find((h) => h.id === hostId);
  }
}

async function handleMessage(
  message: any,
  context: vscode.ExtensionContext,
  webview: vscode.Webview
) {
  const settings = context.globalState.get<ISettings>("gitHelperSettings");
  const settingsHelper = new SettingsHelper(settings);

  const postMessage = ({
    command,
    payload,
  }: {
    command: string;
    payload: any;
  }) => webview.postMessage({ command, payload });

  const handleError = (command: string, error: any, customPayload = {}) => {
    const errorMessage =
      error.description || error.message || "An unknown error occurred";
    vscode.window.showErrorMessage(errorMessage);
    postMessage({
      command,
      payload: { message: errorMessage, ...customPayload },
    });
  };

  const handleSaveSettings = async (payload: any) => {
    let updatedHosts = payload.hosts as IHost[];
    const originalHosts = payload.hosts as IHost[];
    console.log("message.payload.hosts", payload.hosts);

    try {
      const validatedHosts: IHost[] = [];
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: "Validating and Saving Settings...",
        },
        async (progress) => {
          for (const host of originalHosts) {
            progress.report({
              message: `Validating ${host.setting.gitlapHost}...`,
            });
            try {
              const client = getGitlabClient(
                host.setting.gitlapHost,
                host.setting.gitlabToken
              );
              const user = await gitlabGetCurrentUser(client);

              validatedHosts.push({
                ...host,
                setting: {
                  ...host.setting,
                  userId: user.id,
                  userEmail: user.email,
                  isValidated: true,
                },
              });
            } catch (e) {
              console.error("Host validation error:", e);
              validatedHosts.push({
                ...host,
                setting: {
                  ...host.setting,
                  userId: undefined,
                  userEmail: undefined,
                  isValidated: false,
                },
              });
              return handleError(
                "saveSettingsError",
                new Error(
                  `Validation failed for host "${host.setting.gitlapHost}". Please check the Host URL and Token.`
                )
              );
            }
          }
        }
      );
      await context.globalState.update("gitHelperSettings", {
        hosts: validatedHosts,
      });
      postMessage({
        command: "loadSettings",
        payload: {
          hosts: updatedHosts,
        },
      });
      postMessage({
        command: "saveSettingsSuccess",
        payload: { message: "Settings saved and validated successfully!" },
      });
      vscode.window.showInformationMessage(
        "Settings saved and validated successfully!"
      );
    } catch (error: any) {
      return handleError(
        "saveSettingsError",
        new Error(`Failed to save settings: ${error.message}`)
      );
    }
  };
  const handleSearchMRs = async (
    settingsHelper: SettingsHelper,
    payload: any
  ) => {
    const {
      hostId,
      projectIds,
      status,
      mrTitle,
      assigneeToMe,
      authorIsMe,
      filterEnvs,
    } = payload;

    console.log("searchMRs payload", payload);
    const targetHost = settingsHelper.findHost(hostId);
    if (!targetHost) {
      return handleError(
        "searchMRsError",
        new Error(`Configuration for host ID "${hostId}" not found.`)
      );
    }

    try {
      const client = getGitlabClient(
        targetHost.setting.gitlapHost,
        targetHost.setting.gitlabToken
      );
      let currentUserId: number | undefined = undefined;

      if (assigneeToMe || authorIsMe) {
        if (!targetHost.setting.isValidated || !targetHost.setting.userId) {
          return handleError(
            "searchMRsError",
            new Error(
              `Host "${targetHost.setting.gitlapHost}" has not been validated. Please save settings to enable filtering by user.`
            )
          );
        }
        currentUserId = targetHost.setting.userId;
      }
      const projectIdsToSearch = (payload.projectIds || [])
        .map(
          (id: string) =>
            targetHost.projects.find((p) => p.id === id)?.projectId
        )
        .filter((id: string): id is string => !!id);

      const projectsToSearchInConfig: IProject[] =
        projectIds && projectIds.length > 0
          ? targetHost.projects.filter((p) => projectIds.includes(p.id))
          : targetHost.projects;

      const mrs = await gitlabListMRs(client, {
        projectIds: projectIdsToSearch,
        state: status,
        search: mrTitle,
        assigneeId: assigneeToMe ? currentUserId : undefined,
        authorId: authorIsMe ? currentUserId : undefined,
      });
      console.log("filterEnvs", filterEnvs);
      if (!filterEnvs || filterEnvs.length === 0) {
        return postMessage({
          command: "searchMRsResult",
          payload: { mrs },
        });
      }
      console.log("projectIdsToSearch", projectIdsToSearch);
      const filteredMRs = mrs.filter((mr: any) => {
        const projectConfig = projectsToSearchInConfig.find(
          (p) => String(p.projectId) === String(mr.project_id)
        );

        if (!projectConfig) {
          return false;
        }

        const validTargetBranches: string[] = [];
        if (filterEnvs.includes("staging") && projectConfig.stagingBranch) {
          validTargetBranches.push(projectConfig.stagingBranch);
        }
        if (filterEnvs.includes("uat") && projectConfig.uatBranch) {
          validTargetBranches.push(projectConfig.uatBranch);
        }
        if (filterEnvs.includes("prod") && projectConfig.productionBranch) {
          validTargetBranches.push(projectConfig.productionBranch);
        }

        return new Set(validTargetBranches).has(mr.target_branch);
      });
      postMessage({
        command: "searchMRsResult",
        payload: { mrs: filteredMRs },
      });
    } catch (error: any) {
      handleError("searchMRsError", error);
    }
  };
  const handleSearchIssues = async (
    settingsHelper: SettingsHelper,
    payload: any
  ) => {
    const { hostId, projectIds, status, issueTitle, assigneeToMe, dueDate } =
      payload;
    const targetHost = settingsHelper.findHost(hostId);

    if (!targetHost) {
      return handleError(
        "searchIssuesError",
        new Error(`Configuration for host ID "${hostId}" not found.`)
      );
    }

    try {
      let assigneeId: number | undefined = undefined;
      if (assigneeToMe) {
        if (!targetHost.setting.isValidated || !targetHost.setting.userId) {
          return handleError(
            "searchIssuesError",
            new Error(
              `Host "${targetHost.setting.gitlapHost}" has not been validated. Please save settings to validate the token and enable filtering by assignee.`
            )
          );
        }
        assigneeId = targetHost.setting.userId;
      }

      const projectIdsToSearch = (projectIds || [])
        .map(
          (id: string) =>
            targetHost.projects.find((p) => p.id === id)?.projectId
        )
        .filter((id: string): id is string => !!id);

      const client = getGitlabClient(
        targetHost.setting.gitlapHost,
        targetHost.setting.gitlabToken
      );
      const issues = await gitlabListIssues(client, {
        projectIds: projectIdsToSearch,
        state: status,
        search: issueTitle,
        assigneeId: assigneeId,
        dueDate: dueDate,
      });
      console.log("handleSearchIssues", payload);
      postMessage({
        command: "searchIssuesResult",
        payload: { issues },
      });
    } catch (error: any) {
      handleError("searchIssuesError", error);
    }
  };
  const handleFetchIssueMRs = async (
    settingsHelper: SettingsHelper,
    payload: any
  ) => {
    console.log("handleFetchIssueMRs", payload);
    const { hostId, projectId, issueIid } = payload;
    const targetHost = settingsHelper.findHost(hostId);
    if (!targetHost) {
      return handleError(
        "fetchIssueMRsError",
        new Error(`Configuration for host ID "${hostId}" not found.`)
      );
    }

    try {
      const client = getGitlabClient(
        targetHost.setting.gitlapHost,
        targetHost.setting.gitlabToken
      );
      const mrs = await gitlabListIssueMRs(client, projectId, issueIid);

      postMessage({
        command: "fetchIssueMRsResult",
        payload: { issueIid, mrs },
      });
    } catch (error: any) {
      handleError("fetchIssueMRsError", error);
    }
  };
  const handleFetchDynamicIssues = async (
    settingsHelper: SettingsHelper,
    payload: { projectId: string; search?: string }
  ) => {
    const { projectId, search } = payload;
    if (!projectId) {
      return handleError(
        "fetchIssuesError",
        new Error("Project ID is required to fetch issues.")
      );
    }
    const result = settingsHelper.findHostAndProject(projectId);
    if (!result) {
      return handleError(
        "fetchIssuesError",
        new Error(`Project with ID "${projectId}" not found in settings.`)
      );
    }
    const { host, project } = result;
    try {
      const client = getGitlabClient(
        host.setting.gitlapHost,
        host.setting.gitlabToken
      );
      const issues = await gitlabGetIssues(client, project.projectId, search);

      const issueData = issues.map((i) => ({
        iid: i.iid,
        title: i.title,
      }));

      postMessage({
        command: "fetchIssuesResult",
        payload: { issues: issueData },
      });
    } catch (error: any) {
      handleError("fetchIssuesError", error);
    }
  };
  const handleFetchBranches = async (
    settingsHelper: SettingsHelper,
    payload: { projectId: string; search?: string }
  ) => {
    const { projectId, search } = payload;
    if (!projectId) {
      return handleError(
        "fetchBranchesError",
        new Error("Project ID is required to fetch branches.")
      );
    }
    const result = settingsHelper.findHostAndProject(projectId);
    if (!result) {
      return handleError(
        "fetchBranchesError",
        new Error(`Project with ID "${projectId}" not found in settings.`)
      );
    }
    const { host, project } = result;

    try {
      const client = getGitlabClient(
        host.setting.gitlapHost,
        host.setting.gitlabToken
      );
      const branches = await gitlabGetBranches(
        client,
        project.projectId,
        search
      );
      postMessage({
        command: "fetchBranchesResult",
        payload: { branches },
      });
    } catch (error: any) {
      console.error("Fetch Branch error:", error);
      handleError("fetchBranchesError", error);
    }
  };
  const handleCreateMergeRequest = async (
    settingsHelper: SettingsHelper,
    payload: any
  ) => {
    const {
      projectId,
      sourceBranch,
      targetBranches,
      title,
      issueIid,
      isNewBranch,
      newBranchRef,
      isDraft,
    } = payload;

    console.log("create MR payload", payload);
    const result = settingsHelper.findHostAndProject(projectId);
    if (!result) {
      return handleError(
        "createMRError",
        new Error(`Project with ID "${projectId}" not found in settings.`)
      );
    }
    const { host, project } = result;
    vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Creating Merge Request`,
      },
      async (progress) => {
        try {
          const client = getGitlabClient(
            host.setting.gitlapHost,
            host.setting.gitlabToken
          );
          let currentUserId: number | undefined;
          if (host.setting.isValidated && host.setting.userId) {
            currentUserId = host.setting.userId;
          } else {
            vscode.window.showWarningMessage(
              `Host "${host.setting.gitlapHost}" is not validated. Merge Request will be created without an assignee.`
            );
          }
          let finalSourceBranch = sourceBranch;
          if (isNewBranch) {
            if (!newBranchRef) {
              throw new Error(
                "A 'Create from' branch (Ref) is required to create a new branch."
              );
            }
            progress.report({
              message: `Creating new branch ${sourceBranch}...`,
            });
            await gitlabCreateBranch(
              client,
              project.projectId,
              sourceBranch,
              newBranchRef
            );
            finalSourceBranch = sourceBranch;
          }
          const createdMRs = [];
          for (const targetBranch of targetBranches) {
            progress.report({
              message: `Creating MR: ${finalSourceBranch} -> ${targetBranch}`,
            });

            // Tạo title và description riêng cho mỗi MR
            let envPrefix = "";
            if (targetBranch === project.stagingBranch) {
              envPrefix = "[STAG] - ";
            } else if (targetBranch === project.uatBranch) {
              envPrefix = "[UAT] - ";
            } else if (targetBranch === project.productionBranch) {
              envPrefix = "[PROD] - ";
            }
            const finalTitle = `${
              isDraft ? "Draft: " : ""
            }${envPrefix}${title}`;
            const mrDescription =
              targetBranch === project.productionBranch && issueIid
                ? `Close #${issueIid}`
                : `MR for issue #${issueIid}`;

            const mr = await gitlabCreateMR(client, {
              projectId: project.projectId,
              sourceBranch: finalSourceBranch,
              targetBranch,
              title: finalTitle,
              description: mrDescription,
              reviewerId: project.reviewerId,
              assigneeId: currentUserId,
            });
            createdMRs.push(mr);
          }
          // const isTargetingProduction =
          //   targetBranch === project.productionBranch;
          // const mrDescription = isTargetingProduction
          //   ? `Close #${issueIid}`
          //   : `MR for issue #${issueIid}`;

          // const res = await gitlabCreateMR(client, {
          //   projectId: project.projectId,
          //   sourceBranch: finalSourceBranch,
          //   targetBranch,
          //   title,
          //   description: mrDescription,
          //   reviewerId: project.reviewerId,
          //   assigneeId: currentUserId,
          // });

          // if (res.web_url) {
          //   vscode.env.openExternal(vscode.Uri.parse(res.web_url));
          // }
          if (createdMRs.length > 0 && createdMRs[0].web_url) {
            vscode.env.openExternal(vscode.Uri.parse(createdMRs[0].web_url));
          }
          postMessage({
            command: "createMRSuccess",
            payload: { res: createdMRs[0] },
          });
          console.log("createMRSuccess", createdMRs);
        } catch (error: any) {
          handleError("createMRError", error);
        }
      }
    );
  };
  const handleStartNewFeature = async (payload: any) => {
    const { projects, ticketId, options, dueDate, description } = payload as {
      projects: IFlattenedProject[];
      ticketId: string;
      options: { [key: string]: boolean };
      dueDate?: string;
      description?: string;
    };
    try {
      vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Git Helper: Starting feature ${ticketId}`,
          cancellable: false,
        },
        async (progress) => {
          const finalResults: IProjectResult[] = [];
          for (const project of projects) {
            const projectResult: IProjectResult = {
              projectName: project.name,
              projectId: project.id,
              createdBranches: [],
              createdMRs: [],
            };
            try {
              progress.report({
                message: `Processing project: ${project.name}`,
              });

              const client = getGitlabClient(
                project.gitlapHost,
                project.gitlabToken
              );

              const currentUserId = project.userId;
              let issue: IssueSchema | null = null;
              const title = `${ticketId}`;

              const uniqueEnvsMap = new Map<
                string,
                { name: string; branch: string }
              >();
              if (project.stagingBranch) {
                uniqueEnvsMap.set(project.stagingBranch, {
                  name: "staging",
                  branch: project.stagingBranch,
                });
              }
              if (project.uatBranch) {
                uniqueEnvsMap.set(project.uatBranch, {
                  name: "uat",
                  branch: project.uatBranch,
                });
              }
              if (project.productionBranch) {
                uniqueEnvsMap.set(project.productionBranch, {
                  name: "production",
                  branch: project.productionBranch,
                });
              }

              const environments = Array.from(uniqueEnvsMap.values());

              // 1. CREATE GITLAB ISSUE
              progress.report({
                message: `${project.name}: Creating issue...`,
              });

              const issueDescription =
                description || `Work for ticket ${ticketId}`;
              issue = await gitlabCreateIssue(
                client,
                project.projectId,
                title,
                issueDescription,
                currentUserId,
                dueDate
              );
              projectResult.issueUrl = issue.web_url;
              projectResult.issueTitle = issue.title;
              vscode.window.showInformationMessage(
                `[${project.name}] Created issue #${issue.iid}`
              );

              // 2. CREATE BRANCH & MR(ES)
              if (project.isMultipleIssueBranch) {
                for (const env of environments) {
                  let shouldProcess = false;
                  if (env.name === "staging" && options.allowCreateStagMR) {
                    shouldProcess = true;
                  }
                  if (env.name === "uat" && options.allowCreateUatMR) {
                    shouldProcess = true;
                  }
                  if (env.name === "production" && options.allowCreateProdMR) {
                    shouldProcess = true;
                  }
                  if (shouldProcess) {
                    const newBranchName = getBranchNameFromIssue(
                      issue.iid,
                      ticketId,
                      env.name
                    );
                    progress.report({
                      message: `${project.name}: Creating branch ${newBranchName}...`,
                    });
                    await gitlabCreateBranch(
                      client,
                      project.projectId,
                      newBranchName,
                      env.branch
                    );
                    projectResult.createdBranches.push({
                      name: newBranchName,
                      env: env.name,
                    });
                    const mrTitle =
                      env.name === "production"
                        ? `Draft: ${getPrefixTitle(env.name)} ${title}`
                        : `${getPrefixTitle(env.name)} ${title}`;
                    const mrDescription =
                      env.name === "production" && issue
                        ? `Close #${issue.iid}`
                        : `#${issue.iid}`;
                    progress.report({
                      message: `${project.name}: Creating MR for ${newBranchName}...`,
                    });

                    const mr = await gitlabCreateMR(client, {
                      projectId: project.projectId,
                      sourceBranch: newBranchName,
                      targetBranch: env.branch,
                      title: mrTitle,
                      description: mrDescription,
                      reviewerId: project.reviewerId,
                      assigneeId: currentUserId,
                    });
                    projectResult.createdMRs.push({
                      sourceBranch: newBranchName,
                      targetBranch: env.branch,
                      url: mr.web_url,
                    });
                  }
                }
              } else {
                const newBranchName = getBranchNameFromIssue(
                  issue.iid,
                  ticketId
                );
                progress.report({
                  message: `${project.name}: Creating branch ${newBranchName}...`,
                });
                await gitlabCreateBranch(
                  client,
                  project.projectId,
                  newBranchName,
                  project.productionBranch
                );

                for (const env of environments) {
                  let shouldCreateMR = false;
                  if (env.name === "staging" && options.allowCreateStagMR) {
                    shouldCreateMR = true;
                  }
                  if (env.name === "uat" && options.allowCreateUatMR) {
                    shouldCreateMR = true;
                  }
                  if (env.name === "production" && options.allowCreateProdMR) {
                    shouldCreateMR = true;
                  }

                  if (shouldCreateMR) {
                    const mrTitle =
                      env.name === "production"
                        ? `Draft: ${getPrefixTitle(env.name)} ${title}`
                        : `${getPrefixTitle(env.name)} ${title}`;
                    const mrDescription =
                      env.name === "production" && issue
                        ? `Close #${issue.iid}`
                        : `#${issue.iid}`;
                    progress.report({
                      message: `${project.name}: Creating MR for ${newBranchName} -> ${env.branch}...`,
                    });
                    projectResult.createdBranches.push({
                      name: newBranchName,
                      env: env.name,
                    });
                    const mr = await gitlabCreateMR(client, {
                      projectId: project.projectId,
                      sourceBranch: newBranchName,
                      targetBranch: env.branch,
                      title: mrTitle,
                      description: mrDescription,
                      reviewerId: project.reviewerId,
                      assigneeId: currentUserId,
                    });
                    projectResult.createdMRs.push({
                      sourceBranch: newBranchName,
                      targetBranch: env.branch,
                      url: mr.web_url,
                    });
                  }
                }
              }
              finalResults.push(projectResult);
              vscode.window.showInformationMessage(
                `[${project.name}] Successfully created branches and MRs.`
              );
              console.log("finalResults", finalResults);
            } catch (error: any) {
              const errorMessage =
                error.description ||
                error.message ||
                "An unknown error occurred";
              vscode.window.showErrorMessage(
                `Failed on project ${project.name}: ${errorMessage}`
              );
            }
          }

          postMessage({
            command: "featureStartSuccess",
            payload: {
              message: "All selected projects processed!",
              results: finalResults,
            },
          });
        }
      );
    } catch (error: any) {
      const errorMessage = error.message || "An unknown error occurred.";
      vscode.window.showErrorMessage(errorMessage);

      postMessage({
        command: "featureStartError",
        payload: {
          message: error.message,
        },
      });
    }
  };
  const handleGitCheckout = async (
    settingsHelper: SettingsHelper,
    command: string,
    payload: any
  ) => {
    if (isGitOperationInProgress) {
      vscode.window.showWarningMessage(
        "Another Git operation is already in progress. Please wait."
      );
      return handleError(
        "checkoutBranchError",
        new Error("Another Git operation is in progress.")
      );
    }
    try {
      isGitOperationInProgress = true;
      const { branchName, projectId } = payload;
      console.log("checkoutBranch", branchName, projectId);
      const result = settingsHelper.findHostAndProject(projectId);
      if (!result) {
        throw new Error(`Project with ID "${projectId}" not found.`);
      }
      const { project } = result;
      const repoPath = await findRepoPathForProject(project);
      console.log("repoPath", repoPath, project);
      if (!repoPath) {
        throw new Error(
          `Could not find a matching local repository for project "${project.name}".`
        );
      }
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Checking out branch in ${project.name}`,
        },
        async (progress) =>
          executeSmartCheckout(repoPath, branchName, project, progress)
      );
      vscode.window.showInformationMessage(
        `Successfully checked out to branch: ${branchName}`
      );
      postMessage({
        command: "checkoutBranchSuccess",
        payload: { branchName },
      });
    } catch (error: any) {
      const errorMessage = error.message || "An unknown error occurred.";
      vscode.window.showErrorMessage(errorMessage);

      postMessage({
        command: "checkoutBranchError",
        payload: {
          branchName: payload.branchName,
          message: error.message,
        },
      });
    } finally {
      console.log("Finnaly checkout branch");
      isGitOperationInProgress = false;
    }
  };
  const handleCloseIssue = async (
    settingsHelper: SettingsHelper,
    payload: any
  ) => {
    const { hostId, projectId, issueIid } = payload;
    const targetHost = settingsHelper.findHost(hostId);
    if (!targetHost) {
      return handleError("closeIssueError", new Error("Host not found."), {
        issueIid,
      });
    }

    try {
      const client = getGitlabClient(
        targetHost.setting.gitlapHost,
        targetHost.setting.gitlabToken
      );
      await gitlabCloseIssue(client, String(projectId), issueIid);

      postMessage({
        command: "closeIssueSuccess",
        payload: {
          issueIid,
          message: `Successfully closed issue #${issueIid}`,
        },
      });
    } catch (error) {
      handleError("closeIssueError", error, { issueIid });
    }
  };
  const handleReOpenIssue = async (
    settingsHelper: SettingsHelper,
    payload: any
  ) => {
    const { hostId, projectId, issueIid } = payload;
    const targetHost = settingsHelper.findHost(hostId);
    if (!targetHost) {
      return handleError("closeIssueError", new Error("Host not found."), {
        issueIid,
      });
    }

    try {
      const client = getGitlabClient(
        targetHost.setting.gitlapHost,
        targetHost.setting.gitlabToken
      );
      await gitlabReopenIssue(client, String(projectId), issueIid);

      postMessage({
        command: "reopenIssueSuccess",
        payload: {
          issueIid,
          message: `Successfully reopened  issue #${issueIid}`,
        },
      });
    } catch (error) {
      handleError("reopenIssueError", error, { issueIid });
    }
  };
  const handleCloseMR = async (
    settingsHelper: SettingsHelper,
    payload: any
  ) => {
    const { hostId, projectId, mrIid } = payload;
    const targetHost = settingsHelper.findHost(hostId);
    if (!targetHost) {
      return handleError("closeMRError", new Error("Host not found."), {
        mrIid,
      });
    }

    try {
      const client = getGitlabClient(
        targetHost.setting.gitlapHost,
        targetHost.setting.gitlabToken
      );
      await gitlabCloseMR(client, String(projectId), mrIid);
      postMessage({
        command: "closeMRSuccess",
        payload: {
          mrIid,
          message: `Successfully closed MR !${mrIid}`,
        },
      });
    } catch (error) {
      handleError("closeMRError", error, { mrIid });
    }
  };
  const handleRequestReview = async (
    settingsHelper: SettingsHelper,
    payload: any
  ) => {
    const { hostId, issueTitle, customMessage, mrsToReview } = payload;
    console.log("handleRequestReview", payload);
    const targetHost = settingsHelper.findHost(hostId);

    if (!targetHost?.setting?.teamsWebhookUrl) {
      return handleError(
        "requestReviewError",
        new Error("MS Teams Webhook URL is not configured for this host.")
      );
    }

    const mrsWithProjectName = mrsToReview.map((mr: ListedMRSchema) => {
      const project = targetHost.projects.find(
        (p) => String(p.projectId) === String(mr.project_id)
      );

      return {
        ...mr,
        projectName: project ? project.name : "Unknown Project",
      };
    });
    try {
      await postToTeams(
        targetHost.setting.teamsWebhookUrl,
        issueTitle,
        customMessage,
        mrsWithProjectName,
        targetHost.setting.userEmail
      );

      postMessage({
        command: "requestReviewSuccess",
        payload: {
          message: "Review request sent to Teams successfully!",
        },
      });
    } catch (error) {
      handleError("requestReviewError", error);
    }
  };
  const handleExportHostSettings = async (payload: any) => {
    const { hostToExport } = payload;
    if (!hostToExport) {
      vscode.window.showErrorMessage("No data provided to export.");
      return handleError(
        "exportHostSettingsError",
        new Error(`No data provided to export.`)
      );
    }

    try {
      const uri = await vscode.window.showSaveDialog({
        defaultUri: vscode.Uri.file(
          `git-helper-host-${hostToExport.setting.gitlapHost.replaceAll(
            /[^a-z0-9]/gi,
            "_"
          )}.json`
        ),
        filters: {
          "JSON Files": ["json"],
        },
      });

      if (uri) {
        const jsonString = JSON.stringify(hostToExport, null, 2);

        await fs.writeFile(uri.fsPath, jsonString, "utf-8");
        vscode.window.showInformationMessage(
          `Settings exported successfully to: ${uri.fsPath}`
        );
      }
    } catch (error: any) {
      vscode.window.showErrorMessage(
        `Failed to export settings: ${error.message}`
      );
    }
  };

  try {
    switch (message.command) {
      case "requestSettings":
        postMessage({ command: "loadSettings", payload: settings });
        break;

      case "saveSettings":
        await handleSaveSettings(message.payload);
        break;

      case "searchMRs":
        await handleSearchMRs(settingsHelper, message.payload);
        break;

      case "searchIssues":
        await handleSearchIssues(settingsHelper, message.payload);
        break;

      case "fetchIssueMRs":
        await handleFetchIssueMRs(settingsHelper, message.payload);
        break;

      case "fetchIssues":
        await handleFetchDynamicIssues(settingsHelper, message.payload);
        break;

      case "fetchBranches":
        await handleFetchBranches(settingsHelper, message.payload);
        break;

      case "createMergeRequest":
        await handleCreateMergeRequest(settingsHelper, message.payload);
        break;

      case "startNewFeature":
        await handleStartNewFeature(message.payload);
        break;
      case "closeIssue":
        await handleCloseIssue(settingsHelper, message.payload);
        break;
      case "reopenIssue":
        await handleReOpenIssue(settingsHelper, message.payload);
        break;
      case "closeMergeRequest":
        await handleCloseMR(settingsHelper, message.payload);
        break;
      case "checkoutBranch":
        await handleGitCheckout(
          settingsHelper,
          message.command,
          message.payload
        );
        break;
      case "requestReview":
        await handleRequestReview(settingsHelper, message.payload);
        break;
      case "exportHostSettings":
        await handleExportHostSettings(message.payload);
        break;
    }
  } catch (error) {
    console.error(
      `Unhandled error in handleMessage for command ${message.command}:`,
      error
    );
    vscode.window.showErrorMessage(
      "An unexpected error occurred in the extension."
    );
  }
}

function getNonce() {
  let text = "";
  const possible =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  for (let i = 0; i < 32; i++) {
    text += possible.charAt(Math.floor(Math.random() * possible.length));
  }
  return text;
}

function getWebviewContent(
  webview: vscode.Webview,
  extensionUri: vscode.Uri
): string {
  const scriptUri = webview.asWebviewUri(
    vscode.Uri.joinPath(extensionUri, "out", "webview", "index.js")
  );
  const styleUri = webview.asWebviewUri(
    vscode.Uri.joinPath(extensionUri, "out", "webview", "index.css")
  );
  const nonce = getNonce();

  // Với `retainContextWhenHidden`, không cần `getState`/`setState`
  return `
        <!DOCTYPE html>
        <html lang="en">
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
             <meta http-equiv="Content-Security-Policy" content="
                default-src 'none'; 
                style-src ${webview.cspSource} 'unsafe-inline'; 
                script-src 'nonce-${nonce}';
            ">
            <link rel="stylesheet" type="text/css" href="${styleUri}">
            <title>Git Helper</title>
        </head>
        <body>
            <div id="root"></div>
            <script nonce="${nonce}" src="${scriptUri}"></script>
        </body>
        </html>
    `;
}
function createOrShowPanel(context: vscode.ExtensionContext) {
  const column =
    vscode.window.activeTextEditor?.viewColumn || vscode.ViewColumn.One;

  if (currentPanel) {
    currentPanel.reveal(column);
    return;
  }

  const panel = vscode.window.createWebviewPanel(
    "mrsGitHelper",
    "Mrs. Git Helper",
    column,
    {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [
        vscode.Uri.joinPath(context.extensionUri, "out"),
        vscode.Uri.joinPath(context.extensionUri, "dist"),
        vscode.Uri.joinPath(context.extensionUri, "resources"),
      ],
    }
  );

  currentPanel = panel;
  panel.iconPath = vscode.Uri.joinPath(
    context.extensionUri,
    "resources",
    "icon.png"
  );
  panel.webview.html = getWebviewContent(panel.webview, context.extensionUri);

  panel.onDidDispose(
    () => {
      currentPanel = undefined;
    },
    null,
    context.subscriptions
  );

  panel.webview.onDidReceiveMessage(
    (message) => handleMessage(message, context, panel.webview),
    null,
    context.subscriptions
  );
}

// --- EXTENSION ACTIVATION ---

export function activate(context: vscode.ExtensionContext) {
  console.log("🚀 Mrs. Git Helper is now active!");

  context.subscriptions.push(
    vscode.commands.registerCommand("mrs-git-helper.open", () => {
      createOrShowPanel(context);
    })
  );
}

export function deactivate() {
  console.log("🛑 Git Helper extension deactivated");
}
