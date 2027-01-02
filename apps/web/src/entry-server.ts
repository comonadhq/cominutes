import { home } from "./home";
import { renderPage, renderSite } from "./prerender";

export const renderAll = (template: string) => renderSite(template, home);
export const renderOne = (path: string, template: string) =>
  renderPage(path, template, home);
