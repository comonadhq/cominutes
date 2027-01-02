import { pageMetadata } from "../../../metadata";
import { SitePage } from "../../../Pages";
import { incidentPage } from "../../../site";

export const metadata = pageMetadata(incidentPage);

export default function Page() {
  return <SitePage page={incidentPage} />;
}
