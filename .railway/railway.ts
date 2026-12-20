import { defineRailway, project, service } from "railway/iac";

export default defineRailway(() => {
  const web = service("web", { healthcheck: "/health" });
  return project("xrebeliounz-chess-arena", { resources: [web] });
});
