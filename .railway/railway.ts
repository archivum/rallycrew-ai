import { defineRailway, github, project, service } from "railway/iac";
// This repository manages only its own resources in the environment. Other
// repositories export their own partial name.
// See https://docs.railway.com/infrastructure-as-code#multi-repo-projects
export const partial = "rallycrew-ai";
export default defineRailway(() => {
  const rallycrewAi = service("rallycrew-ai", {
    source: github("archivum/rallycrew-ai", { branch: "main", checkSuites: false }),
    build: { buildCommand: "npm run build", buildEnvironment: "V3", builder: "RAILPACK" },
    start: "npm run migrate:prod && npm start",
    healthcheck: "/health",
    replicas: { "iad": 1 },
  });

  return project("rallycrew-ai", {
    variables: { managed: false },
    resources: [rallycrewAi],
  });
});
