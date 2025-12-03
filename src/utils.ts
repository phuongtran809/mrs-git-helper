export function stringToSlug(str: string) {
  return String(str)
    .toLowerCase()
    .replaceAll(/[^\w\s-]/g, "")
    .replaceAll(/\s+/g, " ")
    .trim()
    .replaceAll(/\s+/g, "-")
    .replaceAll(/-+/g, "-")
    .replaceAll(/(^-+)|(-+$)/g, "");
}

export function getBranchNameFromIssue(
  issueIId: number,
  ticketTitle: string,
  suffix?: string
): string {
  const sluggedTitle = stringToSlug(ticketTitle);
  const truncatedTitle = sluggedTitle.substring(0, 30);
  const cleanTruncatedTitle = truncatedTitle.replace(/-+$/, "");
  let branchName = `${issueIId}-${cleanTruncatedTitle}`;
  if (suffix) {
    branchName += `-${suffix}`;
  }
  return branchName.toLowerCase();
}

export function getPrefixTitle(env: string): string {
  switch (env) {
    case "staging":
      return "[STAG] -";
    case "uat":
      return "[UAT] -";
    case "production":
      return "[PROD] -";
    default:
      return `[${env.toUpperCase()}] -`;
  }
}
export function isPowerAutomateUrl(url: string): boolean {
  try {
    const parsedUrl = new URL(url);
    const hostname = parsedUrl.hostname;

    return (
      hostname.endsWith("powerplatform.com") ||
      hostname.endsWith("logic.azure.com")
    );
  } catch (e) {
    console.error(e);
    return false;
  }
}
